import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createRuntimeScheduler } from '../public/scripts/util/runtime-scheduler.js';
import { createExtensionServices } from '../public/scripts/extension-services.js';
import { createRuntimeBus } from '../public/scripts/util/runtime-bus.js';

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
