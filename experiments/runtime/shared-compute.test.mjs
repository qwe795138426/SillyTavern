import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeBus } from '../../public/scripts/util/runtime-bus.js';
import { loadScans } from './scan-fixture.mjs';

const raw = 'Alpha İ Café ΙΣ 中文 '.repeat(160);
const entry = { key: ['alpha', 'i̇', 'café'], group: '', decorators: [] };

// Count native transformations, not just calls to the public API. Never record text.
function countLong(t) {
    const original = String.prototype.toLowerCase;
    let calls = 0;
    t.mock.method(String.prototype, 'toLowerCase', function () {
        if (this.length >= 512) calls++;
        return original.call(this);
    });
    return () => calls;
}

test('without compute each consumer folds identical input once, not once per key', t => {
    const { BufferClass, select } = loadScans({ bus: { api: {} } });
    const host = new BufferClass([raw], {});
    const text = host.get(entry, 1);
    const count = countLong(t);
    assert.equal(host.getScore(entry, 1), 3);
    assert.equal(count(), 1);
    assert.deepEqual(select([entry], text), [entry]);
    assert.equal(count(), 2);
});

test('host getScore and template selection share only identical scan strings', async t => {
    const bus = createRuntimeBus();
    const { BufferClass, select } = loadScans({ bus });
    const host = new BufferClass([raw], {});
    const text = host.get(entry, 1);
    const count = countLong(t);
    assert.equal(host.getScore(entry, 1), 3);
    assert.equal(count(), 1);
    assert.deepEqual(select([entry], text), [entry]);
    assert.equal(count(), 1);
    assert.deepEqual(select([entry], raw), [entry]); // no host marker
    assert.equal(count(), 2);
    assert.deepEqual(select([entry], 'Z'.repeat(text.length)), []);
    assert.equal(count(), 3);
    assert.deepEqual(select([entry], text), [entry]); // FIFO eviction
    assert.equal(count(), 4);
    await Promise.resolve();
    assert.deepEqual(select([entry], text), [entry]);
    assert.equal(count(), 5);
    t.diagnostic('native lowercase calls: host 1, equal template +0, marker change +1, edit +1, evicted +1, next turn +1');
});

test('case-sensitive and regex bypass compute; groups, repeated keys and secondary selection stay local', t => {
    const { select, BufferClass } = loadScans({ bus: createRuntimeBus() });
    const host = new BufferClass([], {});
    const count = countLong(t);
    const regex = { ...entry, key: ['/Alpha/g'] };
    const exact = { ...entry, caseSensitive: true };
    assert.deepEqual(select([exact, regex], raw), [regex]);
    assert.equal(host.matchKeys(raw, 'alpha', exact), false);
    assert.equal(host.matchKeys(raw, regex.key[0], entry), true);
    assert.equal(count(), 0);
    const a = { ...entry, group: 'a', useGroupScoring: true, selective: true, keysecondary: ['café'] };
    const b = { ...a, key: ['alpha', 'alpha', 'alpha', 'alpha'] };
    assert.deepEqual(select([a, b], raw), [b]);
    assert.equal(host.matchKeys(raw, 'lph', { matchWholeWords: true }), false);
    assert.equal(host.matchKeys(raw, 'lph', entry), true);
    assert.equal(count(), 1);
});

test('old host, wrong versions, invalid results and throwing capabilities fall back locally', t => {
    let current;
    const { select, BufferClass } = loadScans({ bus: { api: {} }, context: () => current });
    const warn = t.mock.method(console, 'warn', () => {});
    const broken = { version: 1, lower() { throw Error('revoked'); } };
    const count = countLong(t);
    for (const bus of [undefined, {}, { version: 2, compute: broken }, { version: 1, compute: { ...broken, version: 2 } },
        { version: 1, compute: { version: 1, lower: () => ({}) } }, { version: 1, compute: broken }]) {
        current = { bus };
        assert.deepEqual(select([entry], raw), [entry]);
    }
    assert.equal(new BufferClass([raw], {}).getScore(entry, 1), 3);
    assert.equal(count(), 7);
    assert.equal(warn.mock.callCount(), 1);
});

test('reset revokes old handles, separate pages never share, output immutable and diagnostics clean', t => {
    const bus = createRuntimeBus();
    const old = bus.api.compute;
    const other = createRuntimeBus().api.compute;
    const expected = raw.toLowerCase();
    const count = countLong(t);
    assert.equal(old.lower(raw), expected);
    assert.equal(other.lower(raw), expected);
    bus.resetCompute();
    assert.notEqual(bus.api.compute, old);
    for (const handle of [old, old, bus.api.compute, bus.api.compute]) assert.equal(handle.lower(raw), expected);
    assert.equal(count(), 5);
    assert.throws(() => { old.lower = () => ''; }, TypeError);
    assert.throws(() => bus.api.compute.lower({}), { code: 'INVALID_BODY' });
    assert.equal(bus.api.diagnostics().trace.length, 0);
    assert(!JSON.stringify(bus.api.diagnostics()).includes('Alpha'));
});

test('short, oversized and expanding output bypass slots; exceptions cannot strand text', async t => {
    const { lower } = createRuntimeBus().api.compute;
    const count = countLong(t);
    for (const text of ['A'.repeat(1023), 'B'.repeat(65537), 'İ'.repeat(40000)]) assert.equal(lower(text), lower(text));
    assert.equal(count(), 6);
    assert.throws(() => { lower(raw); throw Error('interrupted'); }, /interrupted/);
    await Promise.resolve();
    lower(raw);
    assert.equal(count(), 8);
});

test('nested selections and overlapping async callers cannot confuse equal-length inputs', async () => {
    const bus = createRuntimeBus();
    const other = 'Z'.repeat(raw.length);
    let nested = false;
    const { select } = loadScans({ bus, context() {
        if (!nested) {
            nested = true;
            assert.deepEqual(select([entry], other), []);
        }
        return { bus: bus.api };
    } });
    await Promise.all([raw, other].map(async text => {
        for (let i = 0; i < 3; i++) {
            assert.deepEqual(select([entry], text), text === raw ? [entry] : []);
            await Promise.resolve();
        }
    }));
    assert(nested);
});

test('alternating depths: two native folds for 2000 scores, then one per changed source', t => {
    const { BufferClass } = loadScans({ bus: createRuntimeBus() });
    const buffer = new BufferClass([raw, raw, raw], {});
    const count = countLong(t);
    for (let i = 0; i < 2000; i++) assert.equal(buffer.getScore({ ...entry, scanDepth: 2 + i % 2 }, 1), 3);
    assert.equal(count(), 2);
    buffer.addInject('Injected');
    assert.equal(buffer.getScore({ key: ['injected'] }, 1), 1);
    assert.equal(count(), 3);
    buffer.addRecurse('Recurse');
    assert.equal(buffer.getScore({ key: ['recurse'] }, 2), 1);
    assert.equal(count(), 4);
});
