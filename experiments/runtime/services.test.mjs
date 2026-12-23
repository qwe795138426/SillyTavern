import test from 'node:test';
import { readFileSync } from 'node:fs';
import { captureRuntimeScope, recentRuntimeErrors, reportRuntimeError } from '../../public/scripts/runtime-errors.js';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { EventEmitter } from '../../public/lib/eventemitter.js';
import { createExtensionServices } from '../../public/scripts/extension-services.js';

const identity = x => x;
const provider = { id: 'words', version: 2 };
const consumer = { id: 'format', version: 1, required: { words: [1, 2] }, optional: { color: 1 } };

function resources(t) {
    const bus = new EventEmitter();
    const timers = new Set();
    const counts = { events: 0, delayed: 0, disposed: 0 };
    t.mock.method(globalThis, 'setTimeout', fn => { timers.add(fn); return fn; });
    t.mock.method(globalThis, 'clearTimeout', fn => timers.delete(fn));
    function track(scope) {
        scope.listen(bus, 'changed', () => counts.events++);
        scope.later(() => counts.delayed++, 10);
        scope.dispose(() => counts.disposed++);
    }
    return { bus, track, counts, timers, sizes: () => [bus.events.changed.length, timers.size] };
}

test('two extensions: lazy shared activation, lifecycle, admission and revocation', async t => {
    const host = createExtensionServices();
    const { api } = host;
    const f = resources(t);
    const remove = api.register('source', provider, scope => {
        f.track(scope);
        return text => text.toUpperCase();
    });
    api.register('writer', consumer, scope => {
        f.track(scope);
        assert.equal(scope.optional.size, 0);
        return async text => `[${await scope.required.get('words').call(text)}]`;
    });
    assert.equal(api.version, 1);
    assert.deepEqual(api.list().map(s => s.state), ['idle', 'idle']);
    for (let i = 0; i < 20; i++) {
        const [a, b] = await Promise.all([api.resolve('format', 1), api.resolve('format', 1)]);
        assert.equal(a, b);
        assert.equal(await a.call('abc'), '[ABC]');
        assert.deepEqual(f.sizes(), [2, 2]);
        const listeners = [...f.bus.events.changed];
        listeners.forEach(fn => fn());
        const queued = [...f.timers];
        host.disable('source');
        assert.deepEqual(f.sizes(), [0, 0]);
        [...queued, ...listeners].forEach(fn => fn());
        await assert.rejects(api.resolve('format', 1), { code: 'DISABLED', path: ['format', 'words'] });
        assert.throws(() => api.register('source', provider, identity), { code: 'DISABLED' });
        host.enable('source');
        await assert.rejects(a.call('old'), { code: 'REVOKED' });
    }
    assert.deepEqual(f.counts, { events: 40, delayed: 0, disposed: 40 });
    remove();
    await assert.rejects(api.resolve('format', 1), { code: 'MISSING', path: ['format', 'words'] });
    api.register('source', provider, () => identity);
    remove();
    assert.equal(await (await api.resolve('format', 1)).call('abc'), '[abc]');
    host.unload('writer');
    assert.deepEqual(f.sizes(), [0, 0]);
    assert.deepEqual(api.list().map(s => s.id), ['words']);
    host.close();
    await assert.rejects(api.resolve('words', 2), { code: 'CLOSED' });
});

test('invalid and conflicting versions, duplicate IDs and cycles fail before activation', async () => {
    const { api } = createExtensionServices();
    let attempts = 0;
    const activate = () => { attempts++; return identity; };
    assert.throws(() => api.register('source', { id: 'words' }, activate), { code: 'INVALID_VERSION', path: ['words'] });
    assert.throws(() => api.register('writer', { ...consumer, required: { words: [] } }, activate), { code: 'INVALID_VERSION', path: ['format', 'words'] });
    api.register('source', provider, activate);
    assert.throws(() => api.register('other', provider, activate), { code: 'DUPLICATE', path: ['words'] });
    await assert.rejects(api.resolve('words'), { code: 'INVALID_VERSION' });
    api.register('writer', { ...consumer, required: { words: 3 } }, activate);
    await assert.rejects(api.resolve('format', 1), /VERSION: format -> words .*requested 3, available 2/);
    for (const [id, dep] of [['a', 'b'], ['b', 'c'], ['c', 'a']]) {
        api.register('writer', { id, version: 1, required: { [dep]: 1 } }, activate);
    }
    await assert.rejects(api.resolve('a', 1), { code: 'CYCLE', path: ['a', 'b', 'c', 'a'] });
    assert.equal(attempts, 0);
});

test('after orders selected services only, optional handles require an active compatible provider', async () => {
    const host = createExtensionServices();
    const { api } = host;
    const calls = [];
    for (const id of ['red', 'blue', 'green']) {
        api.register(id, { id, version: 1, after: id === 'red' ? ['blue', 'green'] : [] }, () => {
            calls.push(id);
            return identity;
        });
    }
    api.register('writer', { ...consumer, required: { red: 1, blue: 1 }, optional: { blue2: 1, green: 1 } }, ({ optional }) => probe => probe ? optional.get('green').call(probe) : [...optional.keys()]);
    assert.deepEqual(await (await api.resolve('format', 1)).call(), []);
    assert.deepEqual(calls, ['blue', 'red']);
    host.disable('writer');
    host.enable('writer');
    await api.resolve('green', 1);
    api.register('colors', { id: 'blue2', version: 2 }, () => identity);
    await api.resolve('blue2', 2);
    const current = await api.resolve('format', 1);
    assert.deepEqual(await current.call(), ['green']);
    assert.equal(await current.call('ok'), 'ok');
    host.disable('green');
    await assert.rejects(current.call('stale'), { code: 'REVOKED' });
    assert.equal(await api.resolve('format', 1), current);
    api.register('writer', { id: 'x', version: 1, required: { y: 1 } }, () => identity);
    api.register('writer', { id: 'y', version: 1, after: ['x'] }, () => identity);
    await assert.rejects(api.resolve('x', 1), { code: 'CYCLE', path: ['x', 'y', 'x'] });
});

test('partial startup rolls back, concurrent retries share one attempt, restart budget resets on enable', async t => {
    const host = createExtensionServices();
    const f = resources(t);
    let attempts = 0;
    host.api.register('source', provider, async scope => {
        f.track(scope);
        if (++attempts <= 3) throw Error('startup');
        return identity;
    });
    const request = () => host.api.resolve('words', 2);
    for (let i = 0; i < 3; i++) {
        await Promise.all([request(), request()].map(p => assert.rejects(p, { code: 'ACTIVATION' })));
        assert.deepEqual(f.sizes(), [0, 0]);
    }
    await assert.rejects(request(), { code: 'RESTART_LIMIT' });
    assert.equal(attempts, 3);
    host.disable('source');
    host.enable('source');
    assert.equal(await (await request()).call('ok'), 'ok');
    host.close();
    assert.deepEqual(f.sizes(), [0, 0]);
    assert.equal(f.counts.disposed, 4);
});

test('a transient activation failure can recover on demand, close revokes active handles', async t => {
    const host = createExtensionServices();
    const f = resources(t);
    let attempts = 0;
    host.api.register('source', provider, scope => {
        f.track(scope);
        if (++attempts === 1) throw Error('transient');
        return identity;
    });
    await assert.rejects(host.api.resolve('words', 2), { code: 'ACTIVATION' });
    assert.deepEqual(f.sizes(), [0, 0]);
    const handle = await host.api.resolve('words', 2);
    assert.equal(host.api.list()[0].failures, 0);
    assert.equal(await handle.call('ok'), 'ok');
    host.close();
    assert.deepEqual(f.sizes(), [0, 0]);
    await assert.rejects(handle.call('late'), { code: 'REVOKED' });
});

test('a disabled consumer detaches while a shared provider continues, a hung start times out cleanly', async t => {
    const host = createExtensionServices();
    const gate = Promise.withResolvers();
    const f = resources(t);
    let starts = 0;
    host.api.register('source', provider, async scope => {
        if (++starts === 1) return gate.promise;
        f.track(scope);
        return new Promise(() => {});
    });
    host.api.register('writer', consumer, () => identity);
    const writer = host.api.resolve('format', 1);
    const shared = host.api.resolve('words', 2);
    await tick();
    host.disable('writer');
    await assert.rejects(writer, { code: 'REVOKED' });
    gate.resolve(identity);
    assert.equal(await (await shared).call('alive'), 'alive');
    host.disable('source');
    host.enable('source');
    const stalled = host.api.resolve('words', 2);
    await tick();
    const [deadline] = f.timers;
    deadline();
    await assert.rejects(stalled, { code: 'ACTIVATION_TIMEOUT' });
    assert.equal(starts, 2);
    assert.deepEqual(f.sizes(), [0, 0]);
    assert.equal(f.counts.disposed, 1);
});

test('disabling during startup or a call cannot revive stale work after re-enable', async t => {
    const host = createExtensionServices();
    const gate = Promise.withResolvers();
    const f = resources(t);
    let first = true;
    host.api.register('source', provider, async scope => {
        f.track(scope);
        if (first) {
            first = false;
            await gate.promise;
            f.track(scope);
        }
        return identity;
    });
    host.api.register('writer', consumer, () => identity);
    const pending = host.api.resolve('format', 1);
    await tick();
    host.disable('source');
    host.enable('source');
    await assert.rejects(pending, { code: 'REVOKED' });
    const current = await host.api.resolve('format', 1);
    const result = current.call(gate.promise);
    host.unload('source');
    gate.resolve('late');
    await assert.rejects(result, { code: 'REVOKED' });
    await tick();
    assert.deepEqual(f.sizes(), [0, 0]);
    assert.equal(f.counts.disposed, 2);
    await assert.rejects(host.api.resolve('format', 1), { code: 'MISSING' });
});

test('management distinguishes waiting, denial, revocation and mismatched versions without trusting exception properties', async () => {
    const host = createExtensionServices();
    host.api.register('third-party/Anima-Memory-System', { id: 'anima.status', version: 1, approval: 'status' }, () => identity);
    host.api.register('private', { id: 'private', version: 1, required: { 'anima.status': 2 } }, () => identity);
    const [{ key }, child] = host.diagnostics();
    async function expectFailure(code, reason) {
        await assert.rejects(host.manage(child.key, 'start'), error => {
            assert.equal(error.code, code);
            error.code = 'private';
            assert.equal(host.failureReason(error), reason);
            return true;
        });
    }
    await expectFailure('DENIED', 'pending');
    await host.manage(key, 'deny');
    await expectFailure('DENIED', 'denied');
    await host.manage(key, 'allow');
    await expectFailure('VERSION', 'version');
    await host.manage(key, 'revoke');
    await expectFailure('DENIED', 'revoked');
    assert.equal(host.failureReason({ get code() { throw Error('private'); } }), undefined);
    host.close();
});

test('hosted bootstrap keeps inactive and pending silent; failures release scheduling and expose a safe correlated reason', async () => {
    const source = readFileSync(new URL('../../public/scripts/extensions.js', import.meta.url), 'utf8');
    const start = source.slice(source.indexOf('let hostingStarted'), source.indexOf('export function getExtensionServices'))
        .replaceAll('await import(', 'await load(');
    const owner = 'third-party/Anima-Memory-System';
    async function run(mode) {
        const serviceHost = createExtensionServices();
        let releases = 0, connected = false;
        const warnings = [];
        const plugin = {
            inspectStatusPilot: () => ({ connected, pending: mode === 'pending' ? 1 : 0 }),
            setStatusPilot() {
                if (mode === 'pending') return false;
                if (mode === 'missing') return true;
                if (mode === 'conflict') {
                    serviceHost.api.register('private', { id: 'anima.status', version: 1 }, () => identity);
                    return false;
                }
                serviceHost.api.register(owner, { id: 'anima.status', version: 1, approval: 'status' }, () => {
                    if (mode === 'activation') throw { get message() { throw Error('private'); }, code: 'VERSION' };
                    connected = true;
                    return identity;
                });
                return true;
            },
        };
        const env = {
            serviceHost, captureRuntimeScope, reportRuntimeError, activeExtensions: new Set([owner]), extension_settings: { disabledExtensions: [] },
            getContext: () => ({}), setExtensionServicesEnabled: async () => {}, toastr: { warning: text => warnings.push(text) },
            fetch: async () => mode === 'http' ? new Response('private', { status: 403 }) : Response.json({ active: mode !== 'legacy' }),
            load: async path => path.endsWith('index.js') ? (mode === 'version' ? {} : plugin) : {
                createRuntimeScheduler: () => ({}), installBackgroundScheduling: () => () => releases++,
            },
        };
        const bootstrap = new Function(...Object.keys(env), `${start}\nreturn startHostedStatus;`)(...Object.values(env));
        const before = recentRuntimeErrors()[0];
        await bootstrap();
        await bootstrap();
        if (['legacy', 'pending', 'active'].includes(mode)) {
            assert.equal(recentRuntimeErrors()[0], before);
            assert.deepEqual(warnings, []);
        } else {
            const [item] = recentRuntimeErrors();
            assert.equal(item.reason, mode);
            assert.equal(item.component, 'hosting');
            assert.deepEqual(warnings, [item.text]);
            assert.doesNotMatch(item.text, /private|VERSION|anima.status/);
            if (mode === 'http') assert.equal(item.status, 403);
        }
        assert.equal(connected, mode === 'active');
        assert.equal(releases, Number(['pending', 'missing', 'conflict', 'activation'].includes(mode)));
        serviceHost.close();
    }
    for (const mode of ['legacy', 'pending', 'active', 'missing', 'version', 'conflict', 'activation', 'http']) await run(mode);
});
