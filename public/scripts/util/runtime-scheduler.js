/** An opt-in, process-local scheduler. Accounts come from the host, never payloads. */
export function createRuntimeScheduler({ limits = {}, queueLimit = 16, ageMs = 1000, now = Date.now } = {}) {
    const capacity = { cpu: 1, disk: 2, model: 2, interactive: 2, ...limits };
    if (![queueLimit, ...Object.values(capacity)].every(value => Number.isSafeInteger(value) && value > 0) || !Number.isFinite(ageMs) || ageMs <= 0) {
        throw new RangeError('Invalid scheduler limits');
    }
    const accounts = new Map();
    const tasks = new WeakMap();
    const error = code => Object.assign(new Error(code), { code });
    let sequence = 0;

    // A valid submission may fail before admission. Keep its ownership for
    // waitFor() without reserving a slot or retaining the callback and signal.
    function rejectBeforeQueue(account, reason) {
        const promise = Promise.reject(reason);
        tasks.set(promise, { account, done: true, completed: now() });
        return promise;
    }

    function boost(task, priority) {
        if (task.done || task.priority >= priority) return;
        task.priority = priority;
        for (const dep of task.dependencies) boost(dep, priority);
    }

    // Both successful values and rejection reasons can be falsy.
    function finish(task, outcome, value) {
        if (task.done) return;
        task.done = true;
        task.state = outcome;
        task.completed = now();
        // A retained dependency promise needs only ownership and freshness.
        tasks.set(task.promise, { account: task.account, completed: task.completed, done: true });
        task.signal?.removeEventListener('abort', task.cancel);
        if (task.resumeTimer !== undefined) clearTimeout(task.resumeTimer);
        task.stop.abort();
        task.group.delete(task);
        if (!task.group.size) accounts.delete(task.account);
        if (outcome === 'succeeded') task.resolve(value);
        else task.reject(value);
        pump(task.group);
    }

    // Keep ordered transforms and writes on the same target FIFO, including while
    // yielded. A model request never occupies a write slot or holds a chat lock.
    function eligible(task, group) {
        if (task.done || task.state !== 'queued') return false;
        let running = 0;
        for (const other of group) {
            if (task.key && other.key === task.key && other.id < task.id) return false;
            if (other.state !== 'running' || task.lane !== other.lane) continue;
            if (task.lane === 'model' && task.channel === other.channel) return false;
            running++;
        }
        return running < capacity[task.lane];
    }

    function pump(group) {
        const score = task => task.priority + Math.floor((now() - task.queued) / ageMs);
        const waiting = [...group].filter(t => t.state === 'queued').sort((a, b) => score(b) - score(a) || a.order - b.order);
        for (const task of waiting) {
            if (!eligible(task, group)) continue;
            task.state = 'running';
            void execute(task);
        }
    }

    async function execute(task) {
        try {
            task.signal?.throwIfAborted();
            const values = task.values.map(({ value, dep, maxAge, optional }) => {
                if (now() - dep.completed <= maxAge) return value;
                if (!optional) throw error('STALE_DEPENDENCY');
            });
            const result = await task.run(values, task.signal);
            task.signal?.throwIfAborted();
            if (task.lane === 'cpu' && typeof result?.resume === 'function') {
                task.run = result.resume;
                task.state = 'yielded';
                task.resumeTimer = setTimeout(() => {
                    task.resumeTimer = undefined;
                    if (task.done) return;
                    task.state = 'queued';
                    task.queued = now();
                    task.order = ++sequence;
                    pump(task.group);
                }, 0);
                pump(task.group);
                return;
            }
            finish(task, 'succeeded', result);
        } catch (err) {
            finish(task, task.signal?.aborted ? 'cancelled' : 'failed', err);
        }
    }

    async function waitFor(task, { promise, timeout, optional, maxAge }) {
        const dep = tasks.get(promise);
        if (!dep || dep.account !== task.account) throw error('INVALID_DEPENDENCY');
        task.dependencies.push(dep);
        boost(dep, task.priority);
        let timer;
        let cancel;
        try {
            const deadline = new Promise((_, reject) => {
                cancel = () => reject(error('CANCELLED'));
                timer = setTimeout(() => reject(error('DEPENDENCY_TIMEOUT')), timeout);
                task.stop.signal.addEventListener('abort', cancel, { once: true });
            });
            return { dep, value: await Promise.race([promise, deadline]), maxAge, optional };
        } catch (err) {
            if (!optional) throw err;
            return { dep, optional };
        } finally {
            clearTimeout(timer);
            task.stop.signal.removeEventListener('abort', cancel);
        }
    }

    function run(account, spec, fn) {
        const { kind, lane, channel, target, priority = 0, signal, depends = [], refresh: request } = spec;
        if (!Array.isArray(depends) || typeof fn !== 'function') return Promise.reject(error('INVALID_TASK'));
        const refresh = request && { key: request.key, version: request.version, fields: request.fields };
        if (refresh && Array.isArray(refresh.fields)) refresh.fields = [...refresh.fields];
        const ordered = kind === 'write' || kind === 'transform';
        if (!account || !['read', 'transform', 'write', 'charge'].includes(kind) || !Object.hasOwn(capacity, lane)
            || (ordered && !target) || (kind === 'charge' && (lane !== 'model' || !channel))
            || (refresh && (kind !== 'read' || !Array.isArray(refresh.fields))) || !Number.isInteger(priority) || priority < 0 || priority > 3) {
            return Promise.reject(error('INVALID_TASK'));
        }
        // A getter can abort this submission or submit an ordered predecessor on the same target.
        let inputs;
        try {
            inputs = Array.from(depends, ({ promise, timeout = 5000, optional = false, maxAge = Infinity }) =>
                ({ promise, timeout, optional, maxAge }));
        } catch (err) {
            return rejectBeforeQueue(account, err);
        }
        if (signal?.aborted) return rejectBeforeQueue(account, signal.reason);
        const group = accounts.get(account) ?? new Set();
        const waiting = [...group].filter(t => t.lane === lane && t.state !== 'running');
        const obsolete = refresh?.key && refresh.version && refresh.fields?.length && !inputs.length ? waiting.filter(t =>
            t.state === 'queued' && t.refresh?.key === refresh.key && t.refresh.version === refresh.version
            && !t.dependencies.length && t.refresh.fields.every(field => refresh.fields.includes(field))) : [];
        if (waiting.length - obsolete.length >= queueLimit) return rejectBeforeQueue(account, error('QUEUE_FULL'));
        const task = { account, group, lane, channel, priority, signal, refresh, run: fn, key: ordered ? target : undefined,
            state: 'waiting', queued: now(), id: ++sequence, order: sequence, dependencies: [], stop: new AbortController() };
        const promise = new Promise((resolve, reject) => Object.assign(task, { resolve, reject }));
        task.promise = promise;
        tasks.set(promise, task);
        accounts.set(account, group);
        group.add(task);
        for (const previous of obsolete) finish(previous, 'cancelled', error('SUPERSEDED'));
        task.cancel = () => {
            if (task.state !== 'running') finish(task, 'cancelled', signal.reason);
        };
        signal?.addEventListener('abort', task.cancel, { once: true });
        const ready = values => {
            if (task.done) return;
            task.values = values;
            task.state = 'queued';
            pump(group);
        };
        if (inputs.length) Promise.all(inputs.map(dep => waitFor(task, dep))).then(ready, err => finish(task, 'failed', err));
        else ready([]);
        return promise;
    }

    return {
        run,
        size: () => [...accounts.values()].reduce((sum, group) => sum + group.size, 0),
    };
}
