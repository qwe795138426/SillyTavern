import { captureRuntimeScope, reportRuntimeError } from './runtime-errors.js';

const failures = new WeakMap();
const serviceReasons = new Map(Object.entries({
    MISSING: 'missing', DISABLED: 'disabled', DENIED: 'denied', REVOKED: 'revoked', CLOSED: 'revoked', VERSION: 'version',
    INVALID_VERSION: 'version', DUPLICATE: 'conflict', LIMIT: 'limit', RESTART_LIMIT: 'restart', CYCLE: 'cycle',
    ACTIVATION_TIMEOUT: 'timeout', ACTIVATION: 'activation', INVALID_DEPENDENCIES: 'invalid', INVALID_SERVICE: 'invalid',
}));

/** Errors exposed by the experimental, page-local v1 service contract. */
export class ServiceError extends Error {
    constructor(code, path, detail = '') {
        super(`${code}: ${path.join(' -> ')}${detail ? ` (${detail})` : ''}`);
        this.name = 'ServiceError';
        this.code = code;
        this.path = path;
        failures.set(this, serviceReasons.get(code) ?? 'failed');
    }
}

export const serviceLimits = Object.freeze({ registrations: 64, resources: 64, waiters: 32, calls: 16, name: 128, versions: 16 });
const maxFailures = 3;
const activationTimeout = 5000;
const validVersion = value => Number.isSafeInteger(value) && value > 0;

function versions(value, path) {
    if (Array.isArray(value) && value.length > serviceLimits.versions) throw new ServiceError('LIMIT', path);
    const choices = Array.isArray(value) ? [...value] : [value];
    if (!choices.length || !choices.every(validVersion)) {
        throw new ServiceError('INVALID_VERSION', path);
    }
    return choices;
}

function dependencies(spec, id) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new ServiceError('INVALID_DEPENDENCIES', [id]);
    }
    const keys = Object.keys(spec);
    if (keys.length > serviceLimits.registrations || keys.some(key => !key || key.length > serviceLimits.name)) throw new ServiceError('LIMIT', [id]);
    return new Map(keys.map(key => [key, versions(spec[key], [id, key])]));
}

// Page-local resources only. Already running work must also check signal before committing.
function createScope(id, changed) {
    const controller = new AbortController();
    const { signal } = controller;
    const cleanup = new Set();
    let callbackFailures = 0;
    function warn() {
        changed();
        if (++callbackFailures === 1) console.warn('Extension service callback failed');
    }
    function safely(fn) {
        try {
            const result = fn();
            return typeof result?.then === 'function' ? Promise.resolve(result).catch(warn) : result;
        } catch {
            warn();
        }
    }
    function dispose(fn) {
        if (signal.aborted) {
            safely(fn);
        } else if (cleanup.size >= serviceLimits.resources && !cleanup.has(fn)) {
            safely(fn);
            throw new ServiceError('LIMIT', [id]);
        } else {
            cleanup.add(fn);
            changed();
        }
    }
    function listen(bus, event, fn) {
        signal.throwIfAborted();
        function listener(...args) {
            if (!signal.aborted) {
                // The shared event bus logs uncaught errors verbatim.
                return safely(() => fn.apply(this, args));
            }
        }
        // Auto-fire emitters can call the listener during registration.
        const off = () => bus.removeListener(event, listener);
        dispose(off);
        try {
            bus.on(event, listener);
        } catch (error) {
            cleanup.delete(off);
            safely(off);
            throw error;
        }
        // Some auto-fire emitters insert the listener only after the callback.
        if (signal.aborted) safely(off);
    }
    function later(fn, ms = 0) {
        signal.throwIfAborted();
        const handle = setTimeout(() => {
            cleanup.delete(cancel);
            changed();
            if (!signal.aborted) {
                safely(() => fn(signal));
            }
        }, ms);
        const cancel = () => clearTimeout(handle);
        dispose(cancel);
    }
    function stop() {
        controller.abort(new ServiceError('REVOKED', [id]));
        [...cleanup].reverse().forEach(safely);
        cleanup.clear();
    }
    return { resources: Object.freeze({ signal, dispose, listen, later }), stop, size: () => cleanup.size, failures: () => callbackFailures };
}

/**
 * Create one opt-in registry per page. Only `api` is shared through getContext().
 * Owner names denote lifecycle groups, not authenticated identities.
 * @param {(owner: string) => boolean} [canRegister] Host extension admission check
 */
export function createExtensionServices(canRegister = () => true, bus = undefined) {
    const entries = new Map();
    const disabled = new Set();
    let closed = false;
    let serial = 0;

    // Host-only invalidations. No service identifiers or payloads cross the boundary.
    const observers = new Set();
    let queued = false;
    function changed() {
        if (closed || queued || !observers.size) return;
        queued = true;
        queueMicrotask(() => {
            queued = false;
            for (const update of [...observers]) {
                if (!observers.has(update)) continue;
                try { update(); } catch { /* Rendering must not affect a service. */ }
            }
        });
    }
    function observe(update) {
        checkOpen();
        observers.add(update);
        return () => observers.delete(update);
    }

    function checkOpen() {
        if (closed) {
            throw new ServiceError('CLOSED', []);
        }
    }

    // Invalidate the whole required subtree before running any extension cleanup.
    function invalidate(roots) {
        const affected = new Set();
        function visit(entry) {
            if (affected.has(entry)) return;
            affected.add(entry);
            for (const child of entries.values()) {
                if (child.required.has(entry.id)) visit(child);
            }
        }
        roots.forEach(visit);
        changed();
        const scopes = [];
        for (const entry of affected) {
            entry.generation++;
            for (const reject of entry.waiters) reject(new ServiceError('REVOKED', [entry.id]));
            entry.waiters.clear();
            if (entry.scope) scopes.push(entry.scope);
            entry.scope = entry.pending = entry.handle = null;
        }
        for (const scope of scopes.reverse()) scope.stop();
    }

    function register(owner, { id, version, required = {}, optional = {}, after = [], approval }, activate) {
        checkOpen();
        if (typeof owner !== 'string' || !owner || disabled.has(owner) || !canRegister(owner)) {
            throw new ServiceError('DISABLED', [owner]);
        }
        if (typeof id !== 'string' || !id || typeof activate !== 'function' || !Array.isArray(after) || after.some(x => typeof x !== 'string' || !x)) {
            throw new ServiceError('INVALID_SERVICE', [id]);
        }
        if (entries.has(id)) throw new ServiceError('DUPLICATE', [id]);
        if (entries.size >= serviceLimits.registrations || owner.length > serviceLimits.name || id.length > serviceLimits.name
            || after.length > serviceLimits.registrations || after.some(name => name.length > serviceLimits.name)) throw new ServiceError('LIMIT', [id]);
        // Only host-defined permission descriptions can reach the management dialog.
        if (approval !== undefined && !(approval === 'status' && id === 'anima.status' && owner === 'third-party/Anima-Memory-System' && version === 1)) {
            throw new ServiceError('INVALID_SERVICE', [id]);
        }
        if (!validVersion(version)) throw new ServiceError('INVALID_VERSION', [id]);
        const entry = {
            id, owner, version, activate, after: [...after], generation: 0, failures: 0,
            required: dependencies(required, id), optional: dependencies(optional, id),
            key: ++serial, decision: approval ? 'pending' : 'trusted', stopped: false, calls: 0,
            scope: null, pending: null, handle: null, waiters: new Set(),
        };
        for (const key of entry.optional.keys()) {
            if (entry.required.has(key)) throw new ServiceError('INVALID_DEPENDENCIES', [id, key]);
        }
        // Dependency getters and iterators may synchronously close this host,
        // unload the extension or register another owner of this name.
        checkOpen();
        if (disabled.has(owner)) throw new ServiceError('DISABLED', [owner]);
        if (entries.has(id)) throw new ServiceError('DUPLICATE', [id]);
        if (entries.size >= serviceLimits.registrations) throw new ServiceError('LIMIT', [id]);
        entries.set(id, entry);
        changed();
        return () => {
            if (entries.get(id) !== entry) return;
            entries.delete(id);
            invalidate([entry]);
        };
    }

    // Compute the required closure first. `after` never wakes an unrelated service.
    function plan(id, requested) {
        const selected = new Set();
        function collect(key, choices, prefix) {
            const path = [...prefix, key];
            const entry = entries.get(key);
            if (!entry) throw new ServiceError('MISSING', path);
            if (disabled.has(entry.owner) || entry.stopped) throw new ServiceError('DISABLED', path);
            if (!['trusted', 'allowed'].includes(entry.decision)) {
                const error = new ServiceError('DENIED', path);
                // Preserve the public DENIED code even while waiting for the first decision.
                if (entry.decision === 'pending') failures.set(error, 'pending');
                if (entry.decision === 'revoked') failures.set(error, 'revoked');
                throw error;
            }
            if (!choices.includes(entry.version)) throw new ServiceError('VERSION', path, `requested ${choices}, available ${entry.version}`);
            if (entry.failures >= maxFailures) throw new ServiceError('RESTART_LIMIT', path);
            if (selected.has(key)) return;
            selected.add(key);
            for (const [dep, accepted] of entry.required) collect(dep, accepted, path);
        }
        collect(id, versions(requested, [id]), []);
        const ordered = new Map();
        const stack = [];
        function visit(key) {
            if (!selected.has(key) || ordered.has(key)) return;
            if (stack.includes(key)) throw new ServiceError('CYCLE', [...stack, key]);
            stack.push(key);
            const entry = entries.get(key);
            for (const dep of entry.required.keys()) visit(dep);
            entry.after.forEach(visit);
            stack.pop();
            ordered.set(key, { entry, generation: entry.generation });
        }
        visit(id);
        return ordered;
    }

    function start(entry) {
        if (entry.handle) return entry.handle;
        if (entry.pending) return entry.pending;
        const { id } = entry;
        // A different plan may have exhausted the budget while a dependency was starting.
        if (entry.failures >= maxFailures) throw new ServiceError('RESTART_LIMIT', [id]);
        const scope = entry.scope = createScope(id, changed);
        changed();
        const { signal } = scope.resources;
        const required = new Map();
        const optional = new Map();
        for (const key of entry.required.keys()) required.set(key, entries.get(key).handle);
        for (const [key, accepted] of entry.optional) {
            const other = entries.get(key);
            if (other?.handle && accepted.includes(other.version)) optional.set(key, other.handle);
        }
        let timer, onAbort;
        const timeout = new ServiceError('ACTIVATION_TIMEOUT', [id]);
        const cancelled = new Promise((_, reject) => {
            timer = setTimeout(() => reject(timeout), activationTimeout);
            onAbort = () => {
                clearTimeout(timer);
                reject(signal.reason);
            };
            signal.addEventListener('abort', onAbort, { once: true });
        });
        const activation = Promise.resolve().then(() => {
            signal.throwIfAborted();
            const messages = bus && Object.freeze({
                call: (name, member, body, options = {}) => bus.call(name, member, body, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal }),
                subscribe: (name, member, handler, options = {}) => bus.subscribe(name, member, handler, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal }),
                expose: (methods, signals = []) => bus.expose(entry.id, entry.version, methods, { signal, signals }),
            });
            return entry.activate({ ...scope.resources, required, optional, ...(messages && { bus: messages }) });
        });
        entry.pending = Promise.race([activation, cancelled]).then(handler => {
            signal.throwIfAborted();
            if (typeof handler !== 'function') throw new TypeError('Expected a service handler');
            entry.failures = 0;
            entry.handle = Object.freeze({
                id, version: entry.version,
                async call(...args) {
                    signal.throwIfAborted();
                    if (entry.calls >= serviceLimits.calls) throw new ServiceError('LIMIT', [id]);
                    entry.calls++;
                    changed();
                    try {
                        const result = await handler(...args);
                        signal.throwIfAborted();
                        return result;
                    } finally {
                        entry.calls--;
                        changed();
                    }
                },
            });
            entry.pending = null;
            changed();
            return entry.handle;
        }).catch(error => {
            signal.throwIfAborted();
            entry.failures++;
            changed();
            entry.scope = entry.pending = null;
            scope.stop();
            throw error === timeout ? timeout : new ServiceError('ACTIVATION', [id]);
        }).finally(() => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        });
        return entry.pending;
    }

    async function resolve(id, requested) {
        checkOpen();
        const ordered = plan(id, requested);
        const root = ordered.get(id);
        if (root.entry.waiters.size >= serviceLimits.waiters) throw new ServiceError('LIMIT', [id]);
        // A stopped consumer must detach immediately even if another owner is still starting.
        let detach;
        const cancelled = new Promise((_, reject) => {
            root.entry.waiters.add(reject);
            changed();
            detach = () => root.entry.waiters.delete(reject);
        });
        try {
            for (const { entry, generation } of ordered.values()) {
                if (entry.generation !== generation || root.entry.generation !== root.generation) {
                    throw new ServiceError('REVOKED', [id, entry.id]);
                }
                await Promise.race([start(entry), cancelled]);
            }
            if (root.entry.generation !== root.generation) throw new ServiceError('REVOKED', [id]);
            return root.entry.handle;
        } finally {
            detach();
            changed();
        }
    }

    const owned = owner => [...entries.values()].filter(entry => entry.owner === owner);
    function state(entry) {
        if (disabled.has(entry.owner)) return 'disabled';
        if (entry.stopped) return 'stopped';
        return entry.handle ? 'active' : entry.pending ? 'starting' : entry.failures ? 'failed' : 'idle';
    }
    function list() {
        checkOpen();
        return [...entries.values()].map(entry => ({
            id: entry.id, owner: entry.owner, version: entry.version, failures: entry.failures, state: state(entry),
        }));
    }
    // Host-only controls. The key identifies one registration, never its replacement.
    function diagnostics() {
        checkOpen();
        return [...entries.values()].map(entry => ({
            key: entry.key, state: state(entry), decision: entry.decision, failures: entry.failures,
            calls: entry.calls, waiting: entry.waiters.size, resources: entry.scope?.size() ?? 0, callbackFailures: entry.scope?.failures() ?? 0,
        }));
    }
    async function manage(key, action) {
        checkOpen();
        const entry = [...entries.values()].find(item => item.key === key);
        if (!entry || disabled.has(entry.owner)) throw new ServiceError('DISABLED', []);
        changed();
        if (action === 'stop') {
            entry.stopped = true;
            if (entry.decision === 'allowed') entry.decision = 'revoked';
            invalidate([entry]);
            return;
        }
        if (action === 'enable' && entry.stopped) {
            entry.stopped = false;
            entry.failures = 0;
            return;
        }
        if (entry.stopped) throw new ServiceError('DISABLED', []);
        if (action === 'start') {
            await resolve(entry.id, entry.version);
            return;
        }
        if (entry.decision === 'trusted' || !['allow', 'deny', 'revoke'].includes(action)) throw new ServiceError('DENIED', []);
        if (action === 'allow') {
            entry.decision = 'allowed';
            await resolve(entry.id, entry.version);
        } else {
            entry.decision = action === 'deny' ? 'denied' : 'revoked';
            invalidate([entry]);
        }
    }
    return {
        diagnostics, manage, observe, failureReason: error => failures.get(error),
        api: Object.freeze({ version: 1, list, register, resolve }),
        disable(owner) {
            disabled.add(owner);
            const group = owned(owner);
            for (const entry of group) {
                if (entry.decision === 'allowed') entry.decision = 'revoked';
            }
            invalidate(group);
        },
        enable(owner) {
            if (disabled.delete(owner)) {
                changed();
                for (const entry of owned(owner)) entry.failures = 0;
            }
        },
        unload(owner) {
            disabled.add(owner);
            const removed = owned(owner);
            for (const entry of removed) entries.delete(entry.id);
            invalidate(removed);
        },
        close() {
            closed = true;
            observers.clear();
            invalidate([...entries.values()]);
            entries.clear();
            disabled.clear();
        },
    };
}

/** Page-only management UI. Never render extension IDs, payloads, error strings or account identifiers. */
export function mountServiceCenter(host) {
    const states = { idle: '待启动', active: '运行中', starting: '启动中', disabled: '扩展已停用', stopped: '服务已停用', failed: '启动失败' };
    const decisions = { pending: '等待确认', trusted: '同页受信任', allowed: '已授权', denied: '已拒绝', revoked: '已撤销' };
    const actions = { allow: '授权并启动', deny: '拒绝', revoke: '撤销', stop: '停用', enable: '启用', start: '启动' };
    function element(tag, text) {
        const node = document.createElement(tag);
        node.textContent = text;
        return node;
    }
    function button(id, label, click) {
        const node = element('button', label);
        node.type = 'button';
        node.dataset.action = id;
        node.className = 'menu_button menu_button_icon';
        node.onclick = click;
        return node;
    }
    const dialog = element('dialog', '');
    dialog.id = 'runtime_services';
    dialog.setAttribute('aria-label', '运行时服务管理');
    dialog.addEventListener('keydown', event => event.stopPropagation());
    const rows = element('div', '');
    const summary = element('div', '');
    summary.className = 'rt-summary';
    let unsubscribe;
    let previous;
    const metrics = new Map();
    function updateMetrics(item) {
        const node = metrics.get(item.key);
        const text = `在途 ${item.calls} · 等待启动 ${item.waiting} · 登记资源 ${item.resources}/${serviceLimits.resources} · 连续启动失败 ${item.failures}/${maxFailures} · 本次运行回调失败 ${item.callbackFailures}`;
        if (node.textContent !== text) node.textContent = text;
    }
    let operationId = 0;
    const notice = element('p', '');
    notice.setAttribute('role', 'status');
    function render() {
        if (!dialog.isConnected) return;
        const services = host.diagnostics();
        // Call counters change frequently. Preserve focused controls and scroll
        // position unless the lifecycle actually changes the available actions.
        const signature = services.map(item => [item.key, item.state, item.decision].join(':')).join('|');
        const totals = '本页 ' + services.length + ' 项服务 · 运行中 ' + services.filter(item => item.state === 'active').length
            + ' · 在途 ' + services.reduce((sum, item) => sum + item.calls, 0);
        if (summary.textContent !== totals) summary.textContent = totals;
        if (signature === previous) return services.forEach(updateMetrics);
        metrics.clear();
        const focused = document.activeElement;
        const focusKey = rows.contains(focused) ? focused.dataset.service : undefined;
        const focusAction = focused?.dataset?.action;
        rows.replaceChildren();
        if (!services.length) rows.append('本页暂无已登记的服务。');
        for (const item of services) {
            const row = element('fieldset', '');
            const gated = item.decision !== 'trusted';
            const name = gated ? 'Anima 自动状态 v1' : `页内服务 #${item.key}`;
            const legend = element('legend', name + ' ');
            const badge = element('span', states[item.state]);
            badge.className = 'rt-state';
            badge.dataset.tone = item.state === 'failed' ? 'attention' : item.state === 'active' ? 'done' : 'active';
            legend.append(badge);
            row.append(legend, element('strong', decisions[item.decision]));
            if (gated) row.append(element('p', '允许本页自动读取当前聊天和角色状态，联网调用已配置的模型，写入聊天变量和世界书。切换聊天后授权仍有效，可能产生费用。'));
            const counts = element('p', '');
            counts.className = 'rt-metrics';
            metrics.set(item.key, counts);
            updateMetrics(item);
            row.append(counts);
            const controls = element('div', '');
            controls.className = 'flex-container rt-actions';
            function add(action) {
                const control = button(action, actions[action], async () => {
                    const current = ++operationId;
                    const ownsScope = captureRuntimeScope();
                    notice.textContent = '';
                    try {
                        const operation = host.manage(item.key, action);
                        render();
                        await operation;
                    } catch (error) {
                        if (!ownsScope()) return render();
                        const reason = host.failureReason(error) ?? 'failed';
                        if (current !== operationId && reason === 'revoked') return;
                        const failure = reason === 'pending' ? undefined : reportRuntimeError({ component: 'service', stage: 'activate', reason, outcome: 'failed', error });
                        if (current === operationId) notice.textContent = reason === 'pending' ? '等待依赖服务授权' : failure?.text ?? '操作失败';
                    }
                    render();
                });
                control.dataset.service = String(item.key);
                controls.append(control);
            }
            if (item.state === 'stopped') add('enable');
            else if (item.state !== 'disabled') {
                if (gated && item.decision !== 'allowed') {
                    add('allow');
                    add('deny');
                } else {
                    if (['failed', 'idle'].includes(item.state)) add('start');
                    if (gated) add('revoke');
                }
                add('stop');
            }
            row.append(controls);
            rows.append(row);
        }
        previous = signature;
        if (focusKey) {
            const buttons = [...rows.querySelectorAll('button')].filter(node => node.dataset.service === focusKey);
            (buttons.find(node => node.dataset.action === focusAction) ?? dialog.querySelector('[data-action="close"]'))?.focus({ preventScroll: true });
        }
    }
    const open = button('services', '运行时服务（实验）', () => {
        if (dialog.open || !dialog.isConnected) return;
        notice.textContent = '';
        render();
        dialog.showModal();
        unsubscribe?.();
        unsubscribe = host.observe?.(() => { if (dialog.open) render(); });
    });
    open.id = 'runtime_services_open';
    open.setAttribute('aria-haspopup', 'dialog');
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        unsubscribe?.();
        unsubscribe = undefined;
    });
    const tools = element('div', '');
    tools.className = 'rt-heading';
    tools.append(element('h3', '运行时服务管理'), button('refresh', '刷新状态', render), button('close', '关闭', () => dialog.close()));
    const note = element('p', '仅限本页。传统同页扩展可直接使用旧接口。撤销无法收回已发出的请求，请核对回执和用量。');
    note.className = 'rt-note';
    dialog.append(tools, summary, note, notice, rows);
    (document.getElementById('extensions_settings') ?? document.body).prepend(open);
    document.body.append(dialog);
    return () => {
        try {
            unsubscribe?.();
            unsubscribe = undefined;
            dialog.close();
        } finally {
            dialog.remove();
            open.remove();
        }
    };
}
