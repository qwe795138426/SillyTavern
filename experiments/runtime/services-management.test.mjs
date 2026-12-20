import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createExtensionServices, serviceLimits } from '../../public/scripts/extension-services.js';

const owner = 'third-party/Anima-Memory-System';
const status = { id: 'anima.status', version: 1, approval: 'status' };

test('service grant binds one registration, required graph and active handlers, never revives on owner enable', async () => {
    const host = createExtensionServices();
    let calls = 0, stops = 0;
    const activate = ({ dispose }) => {
        dispose(() => stops++);
        return () => ++calls;
    };
    const remove = host.api.register(owner, status, activate);
    const [{ key }] = host.diagnostics();
    host.api.register('private-marker', { id: 'private-marker', version: 1, required: { 'anima.status': 1 } }, ({ required }) => () => required.get('anima.status').call());
    const consumer = () => host.api.resolve('private-marker', 1);
    assert.doesNotMatch(JSON.stringify(host.diagnostics()), /private-marker/);
    await assert.rejects(consumer(), { code: 'DENIED' });
    await host.manage(key, 'deny');
    await assert.rejects(host.api.resolve(status.id, 1), { code: 'DENIED' });
    await host.manage(key, 'allow');
    const handle = await consumer();
    assert.equal(await handle.call(), 1);
    await host.manage(key, 'revoke');
    await assert.rejects(handle.call(), { code: 'REVOKED' });
    await assert.rejects(consumer(), { code: 'DENIED' });
    await host.manage(key, 'allow');
    host.disable(owner);
    host.enable(owner);
    await assert.rejects(consumer(), { code: 'DENIED' });
    remove();
    host.api.register(owner, status, activate);
    await assert.rejects(host.manage(key, 'allow'), { code: 'DISABLED' });
    await assert.rejects(consumer(), { code: 'DENIED' });
    assert.deepEqual([calls, stops], [1, 2]);
    host.close();
});

test('registration, waiter, active call, timer and cleanup limits reject overflow and release resources', async t => {
    const host = createExtensionServices();
    const { resources, registrations, calls, waiters } = serviceLimits;
    const ready = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let cleanups = 0;
    const warning = t.mock.method(console, 'warn', () => {});
    host.api.register('private-marker', { id: 'private-marker', version: 1 }, async scope => {
        for (let i = 0; i < resources; i++) scope.later(() => assert.fail('late timer'), 60000);
        assert.throws(() => scope.later(() => assert.fail('overflow timer'), 1), { code: 'LIMIT' });
        assert.throws(() => scope.dispose(() => { cleanups++; throw Error('private-marker'); }), { code: 'LIMIT' });
        await ready.promise;
        return () => finish.promise;
    });
    for (let i = 1; i < registrations; i++) host.api.register('test', { id: String(i), version: 1 }, () => () => {});
    assert.throws(() => host.api.register('test', { id: 'overflow', version: 1 }, () => () => {}), { code: 'LIMIT' });
    const resolve = () => host.api.resolve('private-marker', 1);
    const group = Array.from({ length: waiters }, resolve);
    await assert.rejects(resolve(), { code: 'LIMIT' });
    assert.equal(host.diagnostics()[0].waiting, waiters);
    assert.equal(host.diagnostics()[0].resources, resources);
    assert.equal(cleanups, 1);
    assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(call => call.arguments)), /private-marker/);
    ready.resolve();
    const [handle] = await Promise.all(group);
    const active = Array.from({ length: calls }, () => handle.call());
    await assert.rejects(handle.call(), { code: 'LIMIT' });
    assert.equal(host.diagnostics()[0].calls, calls);
    await host.manage(host.diagnostics()[0].key, 'stop');
    finish.resolve();
    await Promise.all(active.map(p => assert.rejects(p, { code: 'REVOKED' })));
    await tick();
    const row = host.diagnostics()[0];
    assert.deepEqual([row.waiting, row.resources, row.calls], [0, 0, 0]);
    host.close();
});
