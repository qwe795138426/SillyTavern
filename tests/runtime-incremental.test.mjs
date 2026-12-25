import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeBus } from '../public/scripts/util/runtime-bus.js';

const raw = '中文 α İ a'.repeat(200);
const native = values => '\x01' + values.join('\n\x01');

test('prefix projection compares the entire input including sparse slots, edits, truncation and boundaries', () => {
    const { api } = createRuntimeBus();
    const parts = [raw, , 'C'];
    for (const last of ['C', 'D', 'C', '', undefined, '\x01', 'new']) {
        parts[2] = last;
        for (const n of [1, 3, 2, 3, 1]) {
            const slice = parts.slice(0, n);
            assert.equal(api.compute.scanPrefix(slice), native(slice));
        }
    }
    assert.equal(api.compute.scanPrefix(['small']), undefined);
    assert.equal(api.compute.scanPrefix(['a'.repeat(65536)]), undefined);
    assert.equal(api.compute.scanPrefix(Array(257).fill(raw)), undefined);
    assert.throws(() => api.compute.scanPrefix([raw, {}]), { code: 'INVALID_BODY' });
    assert(!JSON.stringify(api.diagnostics()).includes('中文'));
});

test('two consumers share bounded prefix work for one turn only', async t => {
    const bus = createRuntimeBus();
    const compute = bus.api.compute;
    const join = Array.prototype.join;
    let joins = 0;
    t.after(() => { Array.prototype.join = join; });
    Array.prototype.join = function (separator) {
        if (separator === '\n\x01') joins++;
        return join.call(this, separator);
    };
    for (let i = 0; i < 1000; i++) {
        compute.scanPrefix([raw]);
        bus.api.compute.scanPrefix([raw, 'second']);
    }
    assert.equal(joins, 2);
    await Promise.resolve();
    compute.scanPrefix([raw]);
    assert.equal(joins, 3);
    bus.resetCompute();
    assert.equal(compute.scanPrefix([raw]), undefined);
    bus.api.compute.scanPrefix([raw]);
    assert.equal(joins, 4);
});
