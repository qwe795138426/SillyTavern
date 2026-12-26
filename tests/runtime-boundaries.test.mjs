import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, getEventListeners } from 'node:events';
import { createRuntimeScheduler } from '../public/scripts/util/runtime-scheduler.js';
import { createExtensionServices } from '../public/scripts/extension-services.js';
import { createRuntimeBus } from '../public/scripts/util/runtime-bus.js';

test('repeated service replacement drains page subscriptions, signals, timers and queued events', async () => {
    const bus = createRuntimeBus();
    const host = createExtensionServices(() => true, bus.api);
    const source = new EventEmitter();
    let stale = 0, cleanups = 0;
    for (let i = 0; i < 1000; i++) {
        let signal;
        const remove = host.api.register('fixture', { id: 'probe', version: 1 }, scope => {
            signal = scope.signal;
            scope.dispose(() => cleanups++);
            scope.later(() => stale++, 60000);
            scope.listen(source, 'event', () => stale++);
            scope.bus.subscribe('probe', 'change', () => stale++);
            const owner = scope.bus.expose({ read: () => i }, ['change']);
            return () => owner.emit('change', i);
        });
        const handle = await host.api.resolve('probe', 1);
        assert.equal(await bus.api.call('probe', 'read', null), i);
        const pending = handle.call();
        remove();
        await assert.rejects(pending, { code: 'REVOKED' });
        assert.equal(source.listenerCount('event'), 0);
        assert.equal(getEventListeners(signal, 'abort').length, 0);
    }
    const stats = bus.api.diagnostics();
    assert.deepEqual([cleanups, stale, stats.pending, stats.active, stats.subscriptions, stats.faults], [1000, 0, 0, 0, 0, 0]);
    assert.equal(host.diagnostics().length, 0);
    assert.deepEqual(bus.api.list().map(item => item.name), ['st.bus']);
    host.close();
});

test('synchronous replacement during abort leaves discovery in the available state', async () => {
    const { api } = createRuntimeBus();
    const events = [];
    api.subscribe('st.bus', 'ownerChanged', ({ body }) => events.push(body.available));
    const started = Promise.withResolvers();
    const owner = api.expose('reader', 1, { async load(_, { signal }) {
        signal.addEventListener('abort', () => api.expose('reader', 1, {}));
        started.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve));
    } });
    const request = api.call('reader', 'load', {});
    await started.promise;
    owner.dispose();
    await assert.rejects(request, { code: 'REVOKED' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [true, false, true]);
});

const service = { id: 'reader', version: 1 };
const read = { kind: 'read', lane: 'cpu' };

test('invalid dependencies never hold a slot or execute an unordered task', async () => {
    const q = createRuntimeScheduler();
    for (const depends of [{}, { length: 1 }, 'other', null]) {
        await assert.rejects(q.run('a', { ...read, depends }, assert.fail), { code: 'INVALID_TASK' });
        assert.equal(q.size(), 0);
    }
});

test('refresh input is snapshotted before queue accounting, including synchronous reentry', async () => {
    const q = createRuntimeScheduler({ queueLimit: 1 });
    const gate = Promise.withResolvers();
    const held = q.run('a', read, () => gate.promise);
    let nested;
    const fields = [1];
    Object.defineProperty(fields, '0', { get() { nested ??= q.run('a', read, () => 1); return 'a'; } });
    const outer = q.run('a', { ...read, refresh: { key: 'k', version: 'v', fields } }, assert.fail);
    assert.equal(q.size(), 2);
    await assert.rejects(outer, { code: 'QUEUE_FULL' });
    gate.resolve();
    await held;
    assert.equal(await nested, 1);
    assert.equal(q.size(), 0);
});

test('a nested registration cannot be overwritten while dependencies are normalized', async () => {
    const host = createExtensionServices();
    const required = { get other() { host.api.register('first', service, () => () => 1); return 1; } };
    assert.throws(() => host.api.register('second', { ...service, required }, assert.fail), { code: 'DUPLICATE' });
    assert.equal(await (await host.api.resolve('reader', 1)).call(), 1);
    host.close();
});

test('unload during registration cannot leave a dormant service for the next enable', () => {
    const host = createExtensionServices();
    const required = { get other() { host.unload('extension'); return 1; } };
    assert.throws(() => host.api.register('extension', { ...service, required }, assert.fail), { code: 'DISABLED' });
    host.enable('extension');
    assert.deepEqual(host.api.list(), []);
});

test('successful activation releases only its own abort listener before service revocation', async () => {
    const host = createExtensionServices();
    const events = [];
    const onAbort = () => events.push('abort');
    let signal;
    host.api.register('extension', service, resources => {
        signal = resources.signal;
        signal.addEventListener('abort', onAbort, { once: true });
        resources.dispose(() => events.push('first'));
        resources.dispose(() => events.push('second'));
        return () => 42;
    });
    const handle = await host.api.resolve('reader', 1);
    assert.deepEqual(getEventListeners(signal, 'abort'), [onAbort]);
    assert.equal(await handle.call(), 42);
    host.disable('extension');
    assert.equal(signal.aborted, true);
    assert.deepEqual(events, ['abort', 'second', 'first']);
    await assert.rejects(handle.call(), { code: 'REVOKED' });
});

for (const code of ['ACTIVATION', 'ACTIVATION_TIMEOUT', 'REVOKED']) {
    test(`activation releases its abort listener on ${code}`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const host = createExtensionServices();
        const started = Promise.withResolvers();
        host.api.register('extension', service, ({ signal }) => {
            started.resolve(signal);
            if (code === 'ACTIVATION') throw Error('synthetic');
            return new Promise(() => {});
        });
        const rejected = assert.rejects(host.api.resolve('reader', 1), { code });
        const signal = await started.promise;
        if (code === 'REVOKED') host.disable('extension');
        if (code === 'ACTIVATION_TIMEOUT') t.mock.timers.runAll();
        await rejected;
        assert.equal(signal.aborted, true);
        assert.deepEqual(getEventListeners(signal, 'abort'), []);
    });
}

test('auto-fire before listener insertion cannot leak an already revoked service', async () => {
    const host = createExtensionServices();
    const bus = new EventEmitter();
    bus.on = function (event, fn) { fn(); return this.addListener(event, fn); };
    host.api.register('extension', service, ({ listen }) => {
        listen(bus, 'ready', () => host.unload('extension'));
        return assert.fail;
    });
    await assert.rejects(host.api.resolve('reader', 1), { code: 'REVOKED' });
    assert.equal(bus.listenerCount('ready'), 0);
});

test('queued signals from a disposed publisher never reach a replacement generation', async () => {
    const { api } = createRuntimeBus();
    const seen = [];
    const publish = () => api.expose('reader', 1, {}, { signals: ['change'] });
    const old = publish();
    const off = api.subscribe('reader', 'change', ({ body }) => seen.push(body));
    old.emit('change', 1);
    old.dispose();
    const next = publish();
    next.emit('change', 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen, [2]);
    off();
    next.dispose();
});
