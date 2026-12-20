import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createRuntimeBus } from '../public/scripts/util/runtime-bus.js';
import { createExtensionServices } from '../public/scripts/extension-services.js';

test('discovery, reserved names, schema, request and reply isolation', async () => {
    const { api } = createRuntimeBus();
    assert.throws(() => api.expose('st.fake', 1, {}), { code: 'RESERVED' });
    const source = { n: 2 };
    const ids = new Set();
    api.expose('demo', 2, { add: (x, { id }) => { ids.add(id); x.n++; return x; } });
    assert.throws(() => api.expose('demo', 2, {}), { code: 'NAME_TAKEN' });
    assert.equal((await api.call('st.bus', 'list')).at(-1).version, 2);
    await assert.rejects(api.call('demo', 'add', source), { code: 'VERSION' });
    await assert.rejects(api.call('demo', 'add', 'x'.repeat(262145), { version: 2 }), { code: 'INVALID_BODY' });
    const results = await Promise.all([1,2].map(() => api.call('demo', 'add', source, { version: 2 })));
    assert.deepEqual(results, [{ n: 3 }, { n: 3 }]);
    assert.equal(ids.size, 2);
    assert.equal(source.n, 2);
});

test('timeout detaches, retains real capacity and never repeats a handler', async () => {
    const { api } = createRuntimeBus();
    let calls = 0;
    const gate = Promise.withResolvers();
    api.expose('demo', 1, { wait() { calls++; return gate.promise; } });
    await Promise.all(Array.from({ length: 16 }, () => assert.rejects(api.call('demo', 'wait', {}, { timeout: 10 }), { code: 'TIMEOUT' })));
    assert.equal(api.diagnostics().active, 16);
    await assert.rejects(api.call('demo', 'wait'), { code: 'BUSY' });
    gate.resolve('old');
    await tick();
    assert.equal(calls, 16);
    assert.equal(api.diagnostics().active, 0);
});

test('service revocation closes endpoints and listeners, replacement gets no stale response', async () => {
    const { api } = createRuntimeBus();
    const host = createExtensionServices(() => true, api);
    const gate = Promise.withResolvers();
    let signal, count = 0;
    host.api.register('ext', { id: 'demo', version: 1 }, ({ bus }) => {
        bus.subscribe('st.bus', 'ownerChanged', () => count++);
        bus.expose({ wait: (_, context) => { signal = context.signal; return gate.promise; } });
        return () => true;
    });
    await host.api.resolve('demo', 1);
    const result = api.call('demo', 'wait');
    await tick();
    host.disable('ext');
    await assert.rejects(result, { code: 'REVOKED' });
    assert.equal(signal.aborted, true);
    assert.equal(api.diagnostics().subscriptions, 0);
    api.expose('demo', 1, { wait: () => 42 });
    gate.resolve('old');
    assert.equal(await api.call('demo', 'wait'), 42);
    assert.equal(count, 1);
});

test('signals stay ordered and bounded, diagnostics exclude handler secrets', async () => {
    const { api } = createRuntimeBus();
    const source = api.expose('demo', 1, { fail() { throw Error('secret'); } }, { signals: ['progress'] });
    const received = [];
    api.subscribe('demo', 'progress', () => { throw Error('secret'); });
    const off = api.subscribe('demo', 'progress', async event => received.push(event.body));
    for (let i = 0; i < 35; i++) source.emit('progress', i);
    await tick();
    off();
    assert.deepEqual(received, Array.from({length:32}, (_, i) => i));
    assert.equal(api.diagnostics().dropped, 6);
    assert.equal(api.diagnostics().faults, 32);
    for (let i = 0; i < 66; i++) await assert.rejects(api.call('demo', 'fail', 'secret'), { code: 'HANDLER_FAILED' });
    assert.equal(api.diagnostics().trace.length, 64);
    assert.ok(!JSON.stringify(api.diagnostics()).includes('secret'));
    const controller = new AbortController();
    const pending = api.call('demo', 'fail', {}, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { code: 'CANCELLED' });
});

test('payload serialization cannot bypass cancellation, owner replacement or admission limits', async () => {
    const { api } = createRuntimeBus();
    let calls = 0;
    const methods = { run: () => ++calls };
    const owner = api.expose('demo', 1, methods, { signals: ['change'] });
    const abort = new AbortController();
    await assert.rejects(api.call('demo', 'run', { toJSON() { abort.abort(); return {}; } }, { signal: abort.signal }), { code: 'CANCELLED' });
    const batch = [];
    await assert.rejects(api.call('demo', 'run', { toJSON() {
        for (let i = 0; i < 16; i++) batch.push(api.call('demo', 'run'));
        return {};
    } }), { code: 'BUSY' });
    await Promise.all(batch);
    const received = [];
    api.subscribe('demo', 'change', event => received.push(event.body));
    let replacement;
    assert.throws(() => owner.emit('change', { toJSON() {
        owner.dispose();
        replacement = api.expose('demo', 1, methods, { signals: ['change'] });
        return 'obsolete';
    } }), { code: 'REVOKED' });
    replacement.emit('change', 'current');
    await tick();
    assert.deepEqual(received, ['current']);
    assert.equal(calls, 16);
    assert.equal(api.diagnostics().pending, 0);
});

test('task menu replacement releases subscriptions and DOM handlers', async t => {
    const { initTaskPanel } = await import('../public/scripts/task-panel.js');
    const { getEventListeners } = await import('node:events');
    const { api } = createRuntimeBus();
    const previous = globalThis.document;
    t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
    let entry;
    globalThis.document = { getElementById: id => id === 'option_tasks' ? entry : null };
    const items = [];
    let dispose;
    for (let i = 0; i < 40; i++) {
        entry = new EventTarget();
        items.push(entry);
        dispose = initTaskPanel(() => ({}), api);
        initTaskPanel(() => ({}), api);
    }
    const counts = () => [api.diagnostics().subscriptions, ...['click', 'keydown'].map(type => items.reduce((sum, el) => sum + getEventListeners(el, type).length, 0))];
    t.diagnostic(`subscriptions, clicks, keydowns after 40 menus = ${counts()}`);
    assert.deepEqual(counts(), [3, 1, 1]);
    dispose();
    dispose();
    assert.deepEqual(counts(), [0, 0, 0]);
});

test('a methods getter cannot overwrite a nested registration', async () => {
    const { api } = createRuntimeBus();
    assert.throws(() => api.expose('demo', 1, {
        get run() {
            api.expose('demo', 1, { run: () => 'first' });
            return () => 'second';
        },
    }), { code: 'NAME_TAKEN' });
    assert.equal(await api.call('demo', 'run'), 'first');
});
