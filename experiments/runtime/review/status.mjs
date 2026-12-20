import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import lodash from 'lodash';

// This test is copied to the root of a source-only Anima archive.
globalThis.window = globalThis;
globalThis._ = lodash;
globalThis.SillyTavern = { getContext: () => ({ name1: 'Player', characterId: 0, characters: [{ name: 'Actor' }] }) };
runInThisContext(readFileSync('lib/zod.min.js', 'utf8'));
const { validateStatusData } = await import('./scripts/status_zod.js');
const original = { hp: 150, Player: { hp: 120 }, Actor: { hp: 90 } };
const fixed = { hp: 100, Player: { hp: 100 }, Actor: { hp: 90 } };
const old = { hp: 90, Player: { hp: 90 }, Actor: { hp: 90 } };
const validate = input => validateStatusData(input, old);

test('global alias and real shallow render context clamp root and nested fields', () => {
    window.z = window.Zod.z;
    const copy = structuredClone(original);
    assert.deepEqual(validate(copy), fixed);
    assert.deepEqual(copy, original);
    assert.throws(() => validate({ hp: 'invalid' }), /校验失败/);
    assert.deepEqual(validate({ hp: '7' }), { hp: 7 });
    assert.deepEqual(validate({ hp: 1, _user: 'stored', _char: 'stored' }), { hp: 1, _user: 'stored', _char: 'stored' });
});

test('bundled Zod without the optional global alias', () => {
    delete window.z;
    assert.deepEqual(validate(original), fixed);
});

test('measure only the validator, with the global alias', () => {
    window.z = window.Zod.z;
    const samples = [];
    const out = [console.warn, console.log];
    try {
        console.warn = console.log = () => {};
        for (let i = 0; i < 22; i++) {
            const begin = performance.now();
            for (let j = 0; j < 100; j++) validate(original);
            if (i >= 2) samples.push(performance.now() - begin);
        }
    } finally {
        [console.warn, console.log] = out;
    }
    samples.sort((a, b) => a - b);
    console.log({ p50: samples[9], p95: samples[18] });
});
