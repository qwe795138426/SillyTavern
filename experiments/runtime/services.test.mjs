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

const statusOwner = 'third-party/Anima-Memory-System';
const statusService = { id: 'anima.status', version: 1, approval: 'status' };

function section(file, start, end) {
    const source = readFileSync(new URL(`../../public/scripts/${file}.js`, import.meta.url), 'utf8');
    const first = source.indexOf(start), last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, `Missing ${file} section: ${start}`);
    return source.slice(first, last).replace(/^import .*;$/gm, '').replace(/^export /gm, '').replaceAll('import(', 'load(');
}

const hostCode = section('extensions', 'let serviceHost;', 'const extensionLoadErrors');
const schedulingCode = section('background-generation', 'let current;', '// These hooks');
const finishCode = section('background-generation', 'export function finishBackground', 'function target(');

function hostedPage(mode = 'active') {
    // One isolated copy of the real installer. No polling, DOM, generation or transport.
    const bg = new Function('chat', `'use strict';\n${schedulingCode}\n${finishCode}
        return { install: installBackgroundScheduling, binding: () => scheduling, receipt: () => current,
            setReceipt: value => { current = value; }, finishBackground };`)([]);
    const hosts = [], installed = [], released = [], warnings = [];
    const pilot = { ready: true, connected: false, starts: 0, registrations: 0 };
    const gates = {}, loads = [], requests = [];
    function register() {
        page.api().register(statusOwner, statusService, async scope => {
            pilot.starts++;
            if (mode === 'activation') throw { get message() { throw Error('private'); }, code: 'VERSION' };
            await gates.activation;
            scope.signal.throwIfAborted();
            pilot.connected = true;
            scope.dispose(() => { pilot.connected = false; });
            return () => {
                const binding = bg.binding();
                return binding.scheduler.run(binding.account, { kind: 'read', lane: 'interactive' }, () => binding);
            };
        });
    }
    const plugin = {
        inspectStatusPilot: () => pilot.ready ? { connected: pilot.connected, pending: Number(mode === 'pending') } : undefined,
        setStatusPilot(value) {
            assert.equal(value, 'active');
            pilot.registrations++;
            if (mode === 'pending') return false;
            if (mode === 'missing') return true;
            if (mode === 'conflict') {
                page.api().register('private', { id: statusService.id, version: 1 }, () => identity);
                return false;
            }
            if (!page.api().list().some(item => item.id === statusService.id)) register();
            return true;
        },
    };
    const env = {
        captureRuntimeScope, reportRuntimeError, pageBus: {}, activeExtensions: new Set([statusOwner, 'private']),
        extension_settings: { disabledExtensions: mode === 'disabled' ? [statusOwner] : [] },
        getContext: () => ({ getCurrentUserHandle: () => 'synthetic' }), toastr: { warning: text => warnings.push(text) },
        async fetch(path) {
            requests.push(path);
            assert.equal(path, '/api/background-generation/hosting');
            await gates.config;
            return mode === 'http' ? new Response('private', { status: 403 }) : Response.json({ active: mode !== 'legacy' });
        },
        async load(path) {
            loads.push(path);
            if (path === `/scripts/extensions/${statusOwner}/index.js`) return mode === 'version' ? {} : plugin;
            if (path === './util/runtime-scheduler.js') return { createRuntimeScheduler: () => ({ run: (_account, _spec, read) => read() }) };
            if (path === './extension-services.js') {
                await gates.hostImport;
                return { createExtensionServices, mountServiceCenter: host => {
                    hosts.push(host);
                    return () => { if (mode === 'unmount') throw Error('fixture unmount'); };
                } };
            }
            assert.equal(path, './background-generation.js');
            return { installBackgroundScheduling(options) {
                const release = bg.install(options);
                const binding = bg.binding();
                installed.push(binding);
                return () => { released.push(binding); release(); };
            } };
        },
    };
    const page = new Function(...Object.keys(env), `'use strict';\n${hostCode}
        return { start: startHostedStatus, toggle: setExtensionServicesEnabled, api: getExtensionServices };`)(...Object.values(env));
    return { ...page, bg, hosts, installed, released, warnings, pilot, gates, loads, requests, register };
}

test('hosted bootstrap keeps inactive and pending silent; failures release scheduling and expose a safe correlated reason', async t => {
    resources(t);
    for (const mode of ['legacy', 'disabled', 'pending', 'active', 'missing', 'version', 'conflict', 'activation', 'denied', 'revoked', 'http']) {
        const p = hostedPage(mode);
        if (['denied', 'revoked'].includes(mode)) {
            await p.toggle(true);
            p.register();
            const host = p.hosts[0];
            await host.manage(host.diagnostics()[0].key, mode === 'denied' ? 'deny' : 'revoke');
        }
        const before = recentRuntimeErrors()[0];
        await p.start();
        await p.start();
        assert.equal(p.requests.length, Number(mode !== 'disabled'));
        if (['legacy', 'disabled'].includes(mode)) assert.deepEqual(p.loads, []);
        if (['legacy', 'disabled', 'pending', 'active'].includes(mode)) {
            assert.equal(recentRuntimeErrors()[0], before);
            assert.deepEqual(p.warnings, []);
        } else {
            const [item] = recentRuntimeErrors();
            assert.equal(item.reason, mode);
            assert.equal(item.component, 'hosting');
            assert.deepEqual(p.warnings, [item.text]);
            assert.doesNotMatch(item.text, /private|VERSION|anima.status/);
            if (mode === 'http') assert.equal(item.status, 403);
        }
        if (['denied', 'revoked'].includes(mode)) {
            assert.equal(p.hosts[0].diagnostics()[0].decision, mode);
            assert.equal(p.pilot.starts, 0);
        }
        assert.equal(p.pilot.connected, mode === 'active');
        assert.equal(p.released.length, Number(['pending', 'missing', 'conflict', 'activation', 'denied', 'revoked'].includes(mode)));
        if (mode !== 'active') assert.equal(p.bg.binding(), undefined);
        await p.toggle(false);
    }
});

test('a failing panel unmount cannot leave a hosted service connected', async () => {
    const p = hostedPage('unmount');
    await p.start();
    assert.equal(p.pilot.connected, true);
    await assert.rejects(p.toggle(false), /fixture unmount/);
    assert.equal(p.pilot.connected, false);
    assert.equal(p.released.length, 1);
    await p.toggle(false);
    assert.equal(p.released.length, 1);
});

test('only host teardown releases successful status scheduling, without clearing a live generation receipt', async t => {
    resources(t);
    const p = hostedPage();
    await p.start();
    const [host] = p.hosts, [binding] = p.installed;
    const [{ key }] = host.diagnostics();
    assert.equal(binding.statusOnly, true);
    assert.equal(binding.account, 'synthetic');
    const resolve = () => host.api.resolve(statusService.id, 1);
    const first = await resolve();
    assert.equal(await first.call(), binding);
    await host.manage(key, 'stop');
    await assert.rejects(first.call(), { code: 'REVOKED' });
    await host.manage(key, 'enable');
    await assert.rejects(resolve(), { code: 'DENIED' });
    assert.equal(p.pilot.starts, 1);
    await host.manage(key, 'allow');
    assert.equal(await (await resolve()).call(), binding);
    assert.deepEqual(p.released, []);

    const receipt = Object.freeze({ id: 'in-flight' });
    p.bg.setReceipt(receipt);
    await p.toggle(false);
    await p.toggle(false);
    assert.deepEqual(p.released, [binding]);
    assert.equal(p.bg.binding(), undefined);
    assert.equal(p.bg.receipt(), receipt);
    const replace = () => p.bg.install({ getAccount: () => 'replacement', scheduler: {} });
    assert.throws(replace, /Cannot change background scheduling/);
    p.bg.finishBackground(receipt.id);
    await p.toggle(true);
    await p.start();
    assert.deepEqual(p.api().list(), []); // Re-enabling is not another bootstrap or grant.
    const release = replace();
    assert.notEqual(p.bg.binding(), binding);
    release();
    await p.toggle(false);
    assert.deepEqual(p.released, [binding]);
});

test('shutdown before the hosting response cannot recreate a disabled host', async t => {
    resources(t);
    const p = hostedPage(), config = Promise.withResolvers();
    p.gates.config = config.promise;
    const boot = p.start();
    await p.toggle(false);
    config.resolve();
    await boot;
    assert.equal(p.api(), undefined);
    assert.deepEqual(p.hosts, []);
    assert.deepEqual(p.installed, []);
});

for (const wait of ['host import', 'pilot readiness', 'activation']) {
    test(`shutdown and replacement during ${wait} cannot inherit a stale bootstrap`, async t => {
        const { timers } = resources(t);
        const p = hostedPage(), gate = Promise.withResolvers();
        if (wait === 'host import') p.gates.hostImport = gate.promise;
        if (wait === 'pilot readiness') p.pilot.ready = false;
        if (wait === 'activation') p.gates.activation = gate.promise;
        const boot = p.start();
        await tick();
        assert.equal(p.loads.at(-1), './extension-services.js');
        assert.equal(p.hosts.length, Number(wait !== 'host import'));
        assert.equal(timers.size, Number(wait !== 'host import'));
        assert.equal(p.pilot.starts, Number(wait === 'activation'));
        const [wake] = timers;
        const closing = p.toggle(false);
        assert.equal(p.bg.binding(), undefined, 'teardown must not wait for activation to settle');
        assert.equal(timers.size, 0, 'teardown clears a pending readiness or activation deadline');
        // Leave the slot free during the delayed host import: only ownership, not
        // an installer conflict, can keep that continuation from granting the new entry.
        const release = wait === 'host import' ? undefined : p.bg.install({ getAccount: () => 'replacement', scheduler: {} });
        const replacement = p.bg.binding();
        delete p.gates.hostImport;
        await closing;
        await p.toggle(true);
        p.register();
        if (wait === 'pilot readiness') { timers.delete(wake); wake(); }
        gate.resolve();
        await tick();
        assert.equal(timers.size, 0, 'a stale readiness poll must not rearm');
        await boot;
        assert.equal(p.pilot.registrations, Number(wait === 'activation'));
        assert.equal(p.hosts.at(-1).diagnostics()[0].decision, 'pending');
        await assert.rejects(p.api().resolve(statusService.id, 1), { code: 'DENIED' });
        assert.equal(p.bg.binding(), replacement);
        assert.deepEqual(p.released, p.installed);
        await p.toggle(false);
        assert.equal(p.bg.binding(), replacement);
        release?.();
    });
}
