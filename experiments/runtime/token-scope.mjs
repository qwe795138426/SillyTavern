// One instance per account, tab and generation. Only synthetic clients import this module.
export function createTokenScope(dispatch) {
    const pending = new Map();
    const results = new Map();
    let closed = false;

    function settle(entry, error, count) {
        // An abandoned request can finish after a replacement has started.
        if (pending.get(entry.key) !== entry) return;
        pending.delete(entry.key);
        if (!error && !Number.isSafeInteger(count)) error = new TypeError('Invalid count');
        if (!error) results.set(entry.key, count);
        for (const waiter of entry.waiters) {
            waiter.cleanup();
            if (error) waiter.reject(error);
            else waiter.resolve(count);
        }
        entry.waiters.clear();
    }

    async function count({ endpoint, payload, padding = 0, revision = 0 }, signal) {
        if (closed) throw new DOMException('Generation closed', 'AbortError');
        signal?.throwIfAborted();
        if (typeof endpoint !== 'string' || typeof payload !== 'string' || !Number.isSafeInteger(padding) || !Number.isSafeInteger(revision)) {
            throw new TypeError('Expected a resolved endpoint, serialized payload and integer options');
        }
        const key = JSON.stringify([endpoint, payload, padding, revision]);
        if (results.has(key)) return results.get(key);
        let entry = pending.get(key);
        const fresh = !entry;
        if (fresh) {
            entry = { key, controller: new AbortController(), waiters: new Set() };
            pending.set(key, entry);
        }
        const result = new Promise((resolve, reject) => {
            const waiter = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', detach) };
            function detach() {
                entry.waiters.delete(waiter);
                reject(signal.reason);
                if (!entry.waiters.size && pending.get(key) === entry) {
                    pending.delete(key);
                    entry.controller.abort();
                }
            }
            entry.waiters.add(waiter);
            signal?.addEventListener('abort', detach, { once: true });
        });
        if (fresh) {
            const shared = entry.controller.signal;
            Promise.resolve().then(() => {
                shared.throwIfAborted();
                return dispatch(endpoint, payload, shared);
            }).then(value => {
                if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid count');
                settle(entry, null, value + padding);
            }).catch(error => settle(entry, error || new Error('Count failed')));
        }
        return result;
    }

    function close() {
        closed = true;
        results.clear();
        for (const entry of pending.values()) {
            settle(entry, new DOMException('Generation closed', 'AbortError'));
            entry.controller.abort();
        }
    }
    return { count, close };
}
