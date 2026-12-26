import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRuntimeScheduler } from '../../public/scripts/util/runtime-scheduler.js';

const cpu = { lane: 'cpu', kind: 'read' };
const disk = { lane: 'disk', kind: 'write', target: 'one' };
const model = { lane: 'model', kind: 'charge', channel: 'a' };
const ui = { lane: 'interactive', kind: 'read', priority: 3 };

test('per-account concurrency, channel separation, saturation, stop, save and cancellation', async t => {
    const pool = createRuntimeScheduler({ queueLimit: 3 });
    const gate = Promise.withResolvers();
    const order = [], waits = [], completed = [];
    const hold = name => {
        const queued = performance.now();
        return async () => {
            waits.push(`${name}=${(performance.now() - queued).toFixed(2)}`);
            order.push(name);
            await gate.promise;
            completed.push(name);
        };
    };
    const start = performance.now();
    const a = pool.run('A', model, hold('A1'));
    const b = pool.run('A', { ...model, channel:'b' }, hold('A2'));
    const other = pool.run('B', model, hold('B1'));
    const abort = new AbortController();
    const queued = pool.run('A', { ...model, signal: abort.signal }, hold('cancelled'));
    const waiting = [3, 4].map(i => pool.run('A', model, hold('A' + i)));
    const overflow = await Promise.allSettled(Array.from({ length: 64 }, () => pool.run('A', model, hold('extra'))));
    assert.ok(overflow.every(x => x.reason?.code === 'QUEUE_FULL'));
    await pool.run('A', ui, () => { order.push('stop'); abort.abort(); });
    await assert.rejects(queued, { name: 'AbortError' });
    const next = pool.run('A', model, hold('A5'));
    await pool.run('A', disk, () => order.push('save'));
    assert.deepEqual(order, ['A1', 'A2', 'B1', 'stop', 'save']);
    gate.resolve();
    await Promise.all([a, b, other, next, ...waiting]);
    assert.deepEqual(order.slice(5), ['A3', 'A4', 'A5']);
    assert.equal(pool.size(), 0);
    t.diagnostic(`${order.join('→')} in ${(performance.now() - start).toFixed(2)} ms, 64 rejected`);
    t.diagnostic(`model wait ms ${waits.join(', ')}, completed ${completed.join('→')}`);
});

test('dependencies inherit priority, bound freshness and degrade optional reads', async () => {
    let now = 10;
    const pool = createRuntimeScheduler({ now: () => now });
    const order = [];
    const gate = Promise.withResolvers();
    const held = pool.run('A', cpu, () => gate.promise);
    const medium = pool.run('A', { ...cpu, priority: 1 }, () => order.push('medium'));
    const dep = pool.run('A', cpu, () => { order.push('required'); return 42; });
    const foreground = pool.run('A', { ...ui, depends:[{ promise:dep }] }, ([value]) => value);
    await assert.rejects(pool.run('B', { ...ui, depends:[{ promise:dep }] }, assert.fail), { code:'INVALID_DEPENDENCY' });
    await assert.rejects(pool.run('A', { ...disk, depends:[{ promise:dep, timeout:5 }] }, assert.fail), { code:'DEPENDENCY_TIMEOUT' });
    const optional = pool.run('A', { ...ui, depends:[{ promise:dep, optional:true, timeout:5 }] }, ([value]) => value ?? 'skip');
    assert.equal(await optional, 'skip');
    gate.resolve();
    assert.equal(await foreground, 42);
    await Promise.all([held, medium]);
    assert.deepEqual(order, ['required', 'medium']);
    now += 20;
    await assert.rejects(pool.run('A', { ...disk, depends:[{ promise:dep, maxAge:10 }] }, assert.fail), { code:'STALE_DEPENDENCY' });
    assert.equal(await pool.run('A', { ...ui, depends:[{ promise:dep, maxAge:10, optional:true }] }, ([value]) => value), undefined);
});

// The same payload can be a result, a thrown value or an abort reason.
for (const value of [false, 0, '', null, undefined, NaN, 0n]) {
    const label = typeof value === 'string' ? JSON.stringify(value) : `${value}${typeof value === 'bigint' ? 'n' : ''}`;
    for (const outcome of ['throw', 'abort', 'return']) {
        test(`required read: ${outcome} ${label} gates writes and charges`, async t => {
            const pool = createRuntimeScheduler({ limits: { cpu: 1 }, queueLimit: 1 });
            const controller = new AbortController();
            const gate = Promise.withResolvers();
            const calls = { read: 0, write: 0, charge: 0, followUp: 0 };
            const held = outcome === 'abort' && pool.run('A', cpu, () => gate.promise);
            const read = pool.run('A', { ...cpu, signal: controller.signal }, () => {
                calls.read++;
                if (outcome === 'throw') throw value;
                return value;
            });
            if (held) {
                assert.equal(pool.size(), 2);
                assert.equal(calls.read, 0);
            }
            const required = (spec, promise, key) => pool.run('A', { ...spec, depends: [{ promise }] }, ([input]) => {
                calls[key]++;
                return input;
            });
            const write = required(disk, read, 'write');
            const charge = required(model, read, 'charge');
            const followUp = required(ui, write, 'followUp');
            const settled = Promise.allSettled([read, write, charge, followUp]);
            if (held) {
                controller.abort(value);
                // The cancelled read must release the only waiting place before the holder exits.
                const next = pool.run('A', cpu, () => 'next');
                gate.resolve();
                await held;
                assert.equal(await next, 'next');
            }
            const results = await settled;
            t.diagnostic(`${results.map(r => r.status).join('/')} ${JSON.stringify(calls)}`);
            const success = outcome === 'return';
            const count = success ? 1 : 0;
            assert.deepEqual(calls, { read: held ? 0 : 1, write: count, charge: count, followUp: count });
            for (const result of results) {
                if (success) assert.deepEqual(result, { status: 'fulfilled', value });
                else assert.deepEqual(result, { status: 'rejected', reason: held ? controller.signal.reason : value });
            }
            const optional = await pool.run('A', { ...ui, depends: [{ promise: read, optional: true }] }, values => values);
            assert.deepEqual(optional, [success ? value : undefined]);
            assert.equal(pool.size(), 0);
            assert.deepEqual(await Promise.all([cpu, disk, model].map(spec => pool.run('A', spec, () => spec.lane))), ['cpu', 'disk', 'model']);
            assert.equal(pool.size(), 0);
        });
    }
}

for (const cause of ['QUEUE_FULL', 'abort(null)']) {
    test(`pre-admission ${cause} preserves ownership and gates required effects`, async t => {
        const pool = createRuntimeScheduler({ queueLimit: 1 });
        const gate = Promise.withResolvers();
        const controller = new AbortController();
        const blockers = [];
        if (cause === 'QUEUE_FULL') {
            blockers.push(pool.run('A', cpu, () => gate.promise), pool.run('A', cpu, () => 'queued'));
        } else {
            controller.abort(null);
        }
        const calls = { read: 0, write: 0, charge: 0, optional: 0 };
        const read = pool.run('A', { ...cpu, signal: controller.signal }, () => ++calls.read);
        assert.equal(pool.size(), blockers.length);
        // Each consumer has a free waiting place, even when CPU is saturated.
        const write = pool.run('A', { ...disk, depends: [{ promise: read }] }, () => ++calls.write);
        const charge = pool.run('A', { ...model, depends: [{ promise: write }] }, () => ++calls.charge);
        const optional = pool.run('A', { ...ui, depends: [{ promise: read, optional: true }] }, values => {
            calls.optional++;
            return values;
        });
        assert.equal(pool.size(), blockers.length + 3);
        const results = await Promise.allSettled([read, write, charge, optional]);
        assert.equal(pool.size(), blockers.length);
        gate.resolve();
        await Promise.all(blockers);
        t.diagnostic(`${results.map(r => r.reason?.code ?? (r.status === 'fulfilled' ? 'fulfilled' : String(r.reason))).join('/')} ${JSON.stringify(calls)}`);
        const [source, ...consumers] = results;
        assert.equal(source.status, 'rejected');
        if (cause === 'QUEUE_FULL') assert.equal(source.reason.code, cause);
        else assert.equal(source.reason, null);
        for (const required of consumers.slice(0, 2)) {
            assert.equal(required.status, 'rejected');
            assert.equal(required.reason, source.reason);
        }
        assert.deepEqual(consumers[2], { status: 'fulfilled', value: [undefined] });
        assert.deepEqual(calls, { read: 0, write: 0, charge: 0, optional: 1 });
        for (const [account, promise] of [['B', read], ['A', Promise.resolve('external')]]) {
            for (const optional of [false, true]) {
                await assert.rejects(pool.run(account, { ...ui, depends: [{ promise, optional }] }, assert.fail), { code: 'INVALID_DEPENDENCY' });
            }
        }
        assert.equal(pool.size(), 0);
        assert.deepEqual(await Promise.all([cpu, disk, model, ui].map(spec => pool.run('A', spec, () => spec.lane))), ['cpu', 'disk', 'model', 'interactive']);
        assert.equal(pool.size(), 0);
    });

    for (const mode of ['required', 'optional']) {
        test(`strict rejection handling: ${cause}, ${mode} consumer only`, () => {
            const scheduler = new URL('../../public/scripts/util/runtime-scheduler.js', import.meta.url);
            const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '--eval', `
                import assert from 'node:assert/strict';
                import { createRuntimeScheduler } from '${scheduler.href}';
                const [, cause, mode] = process.argv;
                const pool = createRuntimeScheduler({ queueLimit: 1 });
                const cpu = { kind: 'read', lane: 'cpu' };
                const gate = Promise.withResolvers();
                const controller = new AbortController();
                if (cause === 'QUEUE_FULL') {
                    pool.run('A', cpu, () => gate.promise);
                    pool.run('A', cpu, () => 'queued');
                } else {
                    controller.abort(null);
                }
                let reads = 0, calls = 0;
                const promise = pool.run('A', { ...cpu, signal: controller.signal }, () => ++reads);
                const optional = mode === 'optional';
                const consumer = pool.run('A', { kind: 'read', lane: 'interactive', depends: [{ promise, optional }] }, values => {
                    calls++;
                    return values;
                });
                const [result] = await Promise.allSettled([consumer]);
                gate.resolve();
                // Cross a turn before asserting so an unobserved source rejection fails independently.
                await new Promise(resolve => setImmediate(resolve));
                if (optional) assert.deepEqual(result, { status: 'fulfilled', value: [undefined] });
                else {
                    assert.equal(result.status, 'rejected');
                    if (cause === 'QUEUE_FULL') assert.equal(result.reason.code, cause);
                    else assert.equal(result.reason, null);
                }
                assert.equal(reads, 0);
                assert.equal(calls, Number(optional));
                assert.equal(pool.size(), 0);
            `, cause, mode], { encoding: 'utf8', timeout: 10000 });
            assert.ifError(child.error);
            assert.equal(child.status, 0, child.stderr);
        });
    }
}

test('running read keeps its slot until settlement and discards the result after abort(false)', async () => {
    const pool = createRuntimeScheduler();
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const read = pool.run('A', { ...cpu, signal: controller.signal }, () => gate.promise);
    const write = pool.run('A', { ...disk, depends: [{ promise: read }] }, assert.fail);
    controller.abort(false);
    let starts = 0;
    const next = pool.run('A', cpu, () => ++starts);
    assert.equal(starts, 0);
    gate.resolve('late');
    assert.deepEqual(await Promise.allSettled([read, write]), Array(2).fill({ status: 'rejected', reason: false }));
    assert.equal(await next, 1);
    assert.equal(pool.size(), 0);
});

test('age promotes background work, continuation yields to peers, transforms and writes preserve target order', async t => {
    let now = 0;
    const pool = createRuntimeScheduler({ now: () => now });
    const order = [];
    const gate = Promise.withResolvers();
    const held = pool.run('A', cpu, () => gate.promise);
    const low = pool.run('A', cpu, () => order.push('aged'));
    now = 4000;
    const high = Array.from({ length: 6 }, () => pool.run('A', { ...cpu, priority:3 }, () => order.push('high')));
    gate.resolve();
    await Promise.all([held, low, ...high]);
    assert.equal(order[0], 'aged');
    const transform = pool.run('A', { ...cpu, kind:'transform', target:'one' }, () => {
        order.push('start');
        return { resume: () => order.push('end') };
    });
    const save = pool.run('A', { ...disk, priority:3 }, () => order.push('save'));
    const peer = pool.run('A', cpu, () => order.push('peer'));
    await Promise.all([transform, save, peer]);
    assert.deepEqual(order.slice(-4), ['start', 'peer', 'end', 'save']);
    t.diagnostic(order.join('→'));
});

test('only a queued read of the same version with all fields may replace a refresh', async () => {
    const pool = createRuntimeScheduler();
    const gate = Promise.withResolvers();
    const running = pool.run('a', cpu, () => gate.promise);
    const hits = [];
    const read = (fields, version = 'v1') => pool.run('a', { ...cpu, refresh:{ key:'chat', version, fields } }, () => hits.push([version, fields]));
    const pending = read(['a', 'b']);
    const independent = [read(['b'], 'v2'), read(['c']), read(['a'])];
    const full = read(['a', 'b', 'd']);
    await Promise.all([pending, independent.pop()].map(p => assert.rejects(p, { code:'SUPERSEDED' })));
    await assert.rejects(pool.run('a', { ...model, refresh:{ key:'chat' } }, assert.fail), { code:'INVALID_TASK' });
    await sleep(1);
    gate.resolve();
    await Promise.all([running, full, ...independent]);
    assert.deepEqual(hits, [['v2', ['b']], ['v1', ['c']], ['v1', ['a', 'b', 'd']]]);
});

test('ordered child submitted by a dependency getter runs before its same-target parent', async () => {
    const pool = createRuntimeScheduler();
    const order = [];
    const controller = new AbortController();
    let child;
    const input = {
        get promise() {
            child = pool.run('A', { ...cpu, kind: 'transform', target: disk.target }, () => {
                order.push('child');
                return 42;
            });
            return child;
        },
    };
    const parent = pool.run('A', { ...disk, depends: [input], signal: controller.signal }, ([value]) => {
        order.push('parent');
        return value;
    });
    const result = Promise.allSettled([child, parent]);
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(order, ['child', 'parent']);
        assert.deepEqual(await result, Array(2).fill({ status: 'fulfilled', value: 42 }));
        assert.equal(pool.size(), 0);
    } finally {
        controller.abort();
    }
});

test('descriptor getters run once before the last waiting place is assigned', async () => {
    const pool = createRuntimeScheduler({ queueLimit: 1 });
    const gate = Promise.withResolvers();
    const held = pool.run('A', cpu, () => gate.promise);
    const dep = pool.run('A', ui, () => 1);
    const reads = [], calls = [];
    let nested;
    const input = {
        get promise() { reads.push('promise'); return dep; },
        get timeout() { reads.push('timeout'); return undefined; },
        get optional() { reads.push('optional'); return undefined; },
        get maxAge() {
            reads.push('maxAge');
            nested = pool.run('A', cpu, () => calls.push('nested'));
            return undefined;
        },
    };
    const outer = pool.run('A', { ...cpu, depends: [input] }, () => calls.push('outer'));
    gate.resolve();
    const [first, second] = await Promise.allSettled([nested, outer, held, dep]);
    assert.deepEqual(reads, ['promise', 'timeout', 'optional', 'maxAge']);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.reason?.code, 'QUEUE_FULL');
    assert.deepEqual(calls, ['nested']);
    assert.equal(pool.size(), 0);
});

test('throwing dependency getter returns an owned rejection without admitting the task', async () => {
    const pool = createRuntimeScheduler();
    const depends = [{ get promise() { throw false; } }];
    const rejected = pool.run('A', { ...disk, depends }, assert.fail);
    const size = pool.size();
    const consumer = pool.run('A', { ...ui, depends: [{ promise: rejected }] }, assert.fail);
    assert.deepEqual(await Promise.allSettled([rejected, consumer]), Array(2).fill({ status: 'rejected', reason: false }));
    assert.equal(size, 0);
    assert.equal(pool.size(), 0);
});

for (const phase of ['descriptor', 'waiting', 'yielded']) {
    test(`abort during ${phase} releases timers, listeners and capacity`, async t => {
        const timers = new Set(), listeners = new Set();
        t.mock.method(globalThis, 'setTimeout', callback => {
            timers.add(callback);
            return callback;
        });
        t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
        const { addEventListener, removeEventListener } = AbortSignal.prototype;
        t.mock.method(AbortSignal.prototype, 'addEventListener', function (type, fn, options) {
            if (type === 'abort') listeners.add(fn);
            return addEventListener.call(this, type, fn, options);
        });
        t.mock.method(AbortSignal.prototype, 'removeEventListener', function (type, fn, options) {
            if (type === 'abort') listeners.delete(fn);
            return removeEventListener.call(this, type, fn, options);
        });
        const pool = createRuntimeScheduler({ queueLimit: 1 });
        const controller = new AbortController();
        const gate = Promise.withResolvers();
        const dep = pool.run('A', disk, () => gate.promise);
        const depends = phase === 'yielded' ? [] : [{ promise: dep }, {
            promise: dep,
            get optional() {
                if (phase === 'descriptor') controller.abort(null);
                return true;
            },
        }];
        let calls = 0;
        const cancelled = pool.run('A', { ...cpu, depends, signal: controller.signal }, () => {
            if (phase === 'yielded') return { resume: () => ++calls };
            calls++;
        });
        const result = Promise.allSettled([cancelled]);
        if (phase === 'yielded') await Promise.resolve();
        if (phase !== 'descriptor') {
            assert.equal(timers.size, phase === 'yielded' ? 1 : 2);
            assert.equal(listeners.size, phase === 'yielded' ? 1 : 3);
            controller.abort(null);
        }
        assert.deepEqual(await result, [{ status: 'rejected', reason: null }]);
        assert.equal(timers.size, 0);
        assert.equal(listeners.size, 0);
        assert.equal(pool.size(), 1);
        assert.equal(await pool.run('A', cpu, () => 'next'), 'next');
        gate.resolve();
        await dep;
        assert.equal(calls, 0);
        assert.equal(pool.size(), 0);
    });
}

test('only an admitted covering refresh replaces a queued read at saturation', async () => {
    const pool = createRuntimeScheduler({ queueLimit: 1 });
    const gate = Promise.withResolvers();
    const held = pool.run('A', cpu, () => gate.promise);
    const calls = [];
    const submit = (fields, signal) => pool.run('A', {
        ...cpu, signal, refresh: { key: 'chat', version: 'v1', fields },
    }, () => calls.push(fields));
    const original = submit(['a']);
    const superseded = assert.rejects(original, { code: 'SUPERSEDED' });
    await assert.rejects(submit(['b']), { code: 'QUEUE_FULL' });
    assert.deepEqual(await Promise.allSettled([submit(['a', 'b'], AbortSignal.abort(false))]), [{ status: 'rejected', reason: false }]);
    assert.equal(pool.size(), 2);
    const replacement = submit(['a', 'b']);
    await superseded;
    assert.equal(pool.size(), 2);
    await assert.rejects(submit(['c']), { code: 'QUEUE_FULL' });
    gate.resolve();
    await Promise.all([held, replacement]);
    assert.deepEqual(calls, [['a', 'b']]);
    assert.equal(pool.size(), 0);
});
