import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';
import { get_encoding } from 'tiktoken';

// Exercise the actual upstream functions without booting the site's UI.
function source(file, names) {
    const text = readFileSync(`public/scripts/${file}.js`, 'utf8');
    return parse(text, { ecmaVersion: 'latest', sourceType: 'module' }).body.map(n => n.declaration ?? n)
        .filter(n => names.includes(n.id?.name ?? n.declarations?.[0]?.id?.name))
        .map(n => text.slice(n.start, n.end)).join('\n');
}
const compile = Function('jQuery', 'getTokenCacheObject', `
    const main_api = 'mock', power_user = { tokenizer: 1 }, tokenizers = { NONE:0, BEST_MATCH:-1 };
    const TOKENIZER_URLS = { 1:{ count:'/synthetic' } };
    ${source('tokenizers', ['pendingCounts', 'getTokenCountAsync', 'callTokenizerAsync', 'countTokensFromServer'])}
    ${source('utils', ['getStringHash'])}
    return getTokenCountAsync;`);
const encoder = get_encoding('cl100k_base');
const text = '合成样本 🌲 '.repeat(60);
const expected = encoder.encode(text).length;
function fixture() {
    let bucket = {}, calls = 0, fail = false;
    const count = compile({ ajax({ data, success, error }) {
        calls++;
        setImmediate(() => fail ? error?.() : success({ count: encoder.encode(JSON.parse(data).text).length }));
    } }, () => bucket);
    return { count, reset: () => { bucket = {}; }, calls: () => calls, fail: value => { fail = value; } };
}

test('equal cold callers share one encoder call and a warm hit remains free', async () => {
    const durations = [];
    let calls;
    for (let i = 0; i < 22; i++) {
        const f = fixture();
        const start = performance.now();
        const result = await Promise.all(Array.from({ length: 20 }, () => f.count(text, 3)));
        if (i >= 2) durations.push(performance.now() - start);
        assert.deepEqual(result, Array(20).fill(expected + 3));
        calls = f.calls();
        await f.count(text, 3);
        assert.equal(f.calls(), calls);
    }
    durations.sort((a, b) => a - b);
    console.log({ calls, p50: durations[9], p95: durations[18] });
    assert.equal(calls, 1);
});

test('cache reset, padding, and different text are independent', async () => {
    const f = fixture();
    const before = f.count(text, 3);
    f.reset();
    const result = await Promise.all([before, f.count(text, 3), f.count(text, 4), f.count('B', 3)]);
    assert.deepEqual(result, [expected + 3, expected + 3, expected + 4, encoder.encode('B').length + 3]);
    assert.equal(f.calls(), 4);
});

test('transport error releases both callers, a new call retries', async () => {
    const f = fixture();
    f.fail(true);
    const failures = Promise.allSettled([f.count(text), f.count(text)]);
    const deadline = AbortSignal.timeout(250);
    const timeout = new Promise(resolve => deadline.addEventListener('abort', () => resolve([])));
    const keepAlive = setTimeout(() => {}, 300);
    const results = await Promise.race([failures, timeout]);
    clearTimeout(keepAlive);
    assert.deepEqual(results.map(x => x.status), ['rejected', 'rejected']);
    f.fail(false);
    assert.equal(await f.count(text), expected);
    assert.equal(f.calls(), 2);
});
