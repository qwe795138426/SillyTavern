// Per-page bus for trusted extensions. No message replay or payload logging.
const valid = name => typeof name === 'string' && /^[A-Za-z][\w.-]{0,95}$/.test(name);
const failure = (code, id) => Object.assign(new Error(code), { code, id });
function copy(value) {
    if (value === undefined) return;
    const text = JSON.stringify(value);
    if (!text || text.length > 262144) throw failure('INVALID_BODY');
    return JSON.parse(text);
}

// Synchronous companion to the async bus. Only the primitive input determines
// the result; no callbacks, mutable results or lookups by chat/message id.
function createTextCompute() {
    const minLength = 1024, maxLength = 65536;
    const slots = [];
    const prefixes = [];
    let revoked = false;
    function clear() {
        slots.length = 0;
        prefixes.length = 0;
    }
    // Project already trimmed message parts, never mutable chat objects. Only
    // exact values are reusable; the final dynamic WI suffix stays caller-owned.
    function scanPrefix(parts) {
        if (!Array.isArray(parts)) throw failure('INVALID_BODY');
        const count = parts.length;
        if (revoked || !Number.isSafeInteger(count) || count < 1 || count > 256) return;
        let length = count * 2 - 1;
        const snapshot = [];
        for (let i = 0; i < count; ++i) {
            const part = parts[i];
            if (part !== undefined && typeof part !== 'string') throw failure('INVALID_BODY');
            const text = part ?? '';
            length += text.length;
            if (length > maxLength) return;
            snapshot.push(text);
        }
        if (revoked || length < minLength) return;
        let base;
        for (const slot of prefixes) {
            const n = slot.parts.length;
            if (n > count || !slot.parts.every((value, i) => value === snapshot[i])) continue;
            if (n === count) return slot.text;
            if (!base || n > base.parts.length) base = slot;
        }
        const joiner = '\n\x01';
        const text = base ? base.text + joiner + snapshot.slice(base.parts.length).join(joiner)
            : '\x01' + snapshot.join(joiner);
        if (!prefixes.length && !slots.length) queueMicrotask(clear);
        if (prefixes.length === 2) prefixes.shift();
        prefixes.push({ parts: snapshot, text });
        return text;
    }
    function lower(text) {
        if (typeof text !== 'string') throw failure('INVALID_BODY');
        if (revoked || text.length < minLength || text.length > maxLength) return text.toLowerCase();
        for (const slot of slots) {
            if (slot.text === text) return slot.result;
        }
        const result = text.toLowerCase();
        if (!revoked && result.length <= maxLength) {
            if (!slots.length && !prefixes.length) queueMicrotask(clear);
            // Alternating scan depths are common; don't retain a book's worth of variants.
            if (slots.length === 2) slots.shift();
            slots.push({ text, result });
        }
        return result;
    }
    return {
        api: Object.freeze({ version: 1, lower, scanPrefix }),
        revoke() {
            revoked = true;
            clear();
        },
    };
}

export function createRuntimeBus() {
    let compute = createTextCompute();
    const names = new Map(), listeners = new Set(), pending = new Map(), trace = [];
    let serial = 0, active = 0, dropped = 0, faults = 0;
    function publish(name, member, body, version = 1) {
        const id = ++serial;
        for (const sub of listeners) {
            if (sub.name !== name || sub.member !== member || sub.version !== version) continue;
            if (sub.queue.length >= 32) { dropped++; continue; }
            sub.queue.push({ id, name, member, version, body: structuredClone(body) });
            if (sub.running) continue;
            sub.running = true;
            queueMicrotask(async () => {
                while (listeners.has(sub) && sub.queue.length) {
                    try { await sub.handler(sub.queue.shift()); } catch { faults++; }
                }
                sub.running = false;
            });
        }
        return id;
    }
    function subscribe(name, member, handler, { signal, version = 1 } = {}) {
        if (!valid(name) || !valid(member) || typeof handler !== 'function') throw failure('INVALID');
        if (listeners.size >= 128) throw failure('BUSY');
        signal?.throwIfAborted();
        const sub = { name, member, handler, version, queue: [], running: false };
        const off = () => {
            listeners.delete(sub);
            sub.queue.length = 0;
            signal?.removeEventListener('abort', off);
        };
        listeners.add(sub);
        signal?.addEventListener('abort', off, { once: true });
        return off;
    }
    function expose(name, version, methods, { signal, signals = [] } = {}) {
        if (!valid(name) || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(signals) || !signals.every(valid)) throw failure('INVALID');
        if (names.has(name)) throw failure('NAME_TAKEN');
        const table = new Map(Object.entries(methods));
        if (table.size > 32 || signals.length > 32) throw failure('BUSY');
        for (const [key, fn] of table) if (!valid(key) || typeof fn !== 'function') throw failure('INVALID');
        const owner = { name, version, table, signals: new Set(signals), active: 0 };
        // Enumerating extension methods or signals may have registered another owner.
        if (names.has(name)) throw failure('NAME_TAKEN');
        if (names.size >= 64) throw failure('BUSY');
        signal?.throwIfAborted();
        names.set(name, owner);
        const dispose = () => {
            if (names.get(name) !== owner) return;
            names.delete(name);
            // Queued notifications belong to this publisher, not a successor
            // with the same name. Leave subscriptions and discovery events intact.
            for (const sub of listeners) {
                if (sub.name === name && sub.version === version) sub.queue.length = 0;
            }
            // Aborting a handler can register its replacement synchronously.
            publish('st.bus', 'ownerChanged', { name, version, available: false });
            signal?.removeEventListener('abort', dispose);
            for (const call of pending.values()) if (call.owner === owner) call.cancel('REVOKED');
        };
        signal?.addEventListener('abort', dispose, { once: true });
        publish('st.bus', 'ownerChanged', { name, version, available: true });
        return Object.freeze({ dispose, emit(member, payload) {
            if (names.get(name) !== owner) throw failure('REVOKED');
            if (!owner.signals.has(member)) throw failure('NO_SIGNAL');
            const body = copy(payload);
            if (names.get(name) !== owner) throw failure('REVOKED');
            return publish(name, member, body, version);
        } });
    }
    async function call(name, member, payload, { signal, timeout = 15000, version = 1 } = {}) {
        const id = ++serial;
        const owner = names.get(name);
        if (!owner) throw failure('NO_SERVICE', id);
        if (owner.version !== version) throw failure('VERSION', id);
        const handler = owner.table.get(member);
        if (!handler) throw failure('NO_METHOD', id);
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000) throw failure('INVALID', id);
        if (signal?.aborted) throw failure('CANCELLED', id);
        if (active >= 64 || owner.active >= 16) throw failure('BUSY', id);
        let body;
        try { body = copy(payload); } catch { throw failure('INVALID_BODY', id); }
        // JSON getters and toJSON can synchronously cancel, revoke or submit work.
        if (signal?.aborted) throw failure('CANCELLED', id);
        if (names.get(name) !== owner) throw failure('REVOKED', id);
        if (active >= 64 || owner.active >= 16) throw failure('BUSY', id);
        const controller = new AbortController();
        const started = performance.now();
        let cancel;
        const cancelled = new Promise((_, reject) => {
            cancel = code => {
                const error = failure(code, id);
                reject(error);
                controller.abort(error);
            };
        });
        pending.set(id, { owner, cancel });
        const abort = () => cancel('CANCELLED');
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => cancel('TIMEOUT'), timeout);
        let outcome = 'OK';
        active++;
        owner.active++;
        const work = Promise.resolve().then(async () => {
            controller.signal.throwIfAborted();
            if (names.get(name) !== owner) throw failure('REVOKED', id);
            // Only the built-in task reader needs the panel's request identity, never the copied payload.
            const context = { id, signal: controller.signal };
            if (name === 'st.server' && member === 'tasks') context.callerSignal = signal;
            const result = await handler(body, context);
            controller.signal.throwIfAborted();
            return copy(result);
        }).catch(() => { throw failure('HANDLER_FAILED', id); }).finally(() => {
            // A timed-out handler still consumes capacity until it actually settles.
            active--;
            owner.active--;
        });
        try {
            return await Promise.race([work, cancelled]);
        } catch (error) {
            outcome = error.code;
            throw error;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            pending.delete(id);
            trace.push({ id, outcome, ms: Math.round(performance.now() - started) });
            if (trace.length > 64) trace.shift();
        }
    }
    const api = Object.freeze({ version: 1, call, subscribe,
        get compute() { return compute.api; },
        expose(name, ...args) {
            if (typeof name !== 'string' || name.startsWith('st.')) throw failure('RESERVED');
            return expose(name, ...args);
        },
        list: () => [...names.values()].map(({ name, version, signals, table }) => ({ name, version, signals: [...signals], methods: [...table.keys()] })),
        diagnostics: () => ({ active, pending: pending.size, subscriptions: listeners.size, dropped, faults, trace: structuredClone(trace) }),
    });
    expose('st.bus', 1, { list: api.list, diagnostics: api.diagnostics }, { signals: ['ownerChanged'] });
    return { api, expose, resetCompute() {
        compute.revoke();
        compute = createTextCompute();
    } };
}

export const pageBus = createRuntimeBus();
export const runtimeEvents = pageBus.expose('st.generation', 1, {}, { signals: ['effect', 'save', 'provider'] });
