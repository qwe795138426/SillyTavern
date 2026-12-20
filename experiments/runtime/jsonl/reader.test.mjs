import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { host, identity, rangeKey, sample } from './fixture.mjs';
import { openReader, parseBatch } from './reader.mjs';

const rust = process.env.M6_RUST === '1';
const engines = rust ? ['js', 'scan', 'worker', 'wasm', 'native'] : ['js', 'scan', 'worker'];
const old = Buffer.from('\ufeff{"chat_metadata":{"integrity":"a"}}\r\n\r\n' +
    '{"is_user":true,"mes":"中文👨‍👧 é \\n𠀀","send_date":1,"name":"甲"}\r\n' +
    '{"name":"乙","swipe_id":1,"swipes":["1","2"],"mes":"2\\n\\n{{ANIMA_STATUS::1}}","extra":{"x":12}}\r\n');

function sandbox(t) {
    const root = mkdtempSync(join(tmpdir(), 'jsonl-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

async function compare(reader, bytes, engine) {
    const expected = parseBatch(bytes);
    const result = await reader.read(bytes);
    assert.equal(result.engine, engine, result.fallback);
    assert.deepEqual(result.rows, expected);
    assert.ok(Buffer.from(JSON.stringify(result.rows)).equals(Buffer.from(JSON.stringify(expected))));
    return result;
}

for (const engine of engines) {
    test(`${engine} preserves JSON bytes and host receipts`, async t => {
        const reader = await openReader(engine);
        t.after(() => reader.close());
        const owner = host(sandbox(t), old, parseBatch(old));
        const { key } = owner.reserve(0, 1);
        const { rows } = await compare(reader, readFileSync(owner.file), engine);
        assert.equal(identity(rows), owner.reply);
        assert.equal(rangeKey(rows, 0, 1), key);
        assert.deepEqual(readFileSync(owner.file), old);
        for (const bytes of [
            Buffer.alloc(0), Buffer.from('\ufeff\r\n \n'),
            Buffer.from('{"x":-0,"y":9007199254740993,"a":0.1,"a":2,"__proto__":{},"z":1.2345678901234567}'),
            Buffer.from(JSON.stringify({ mes: '中😄'.repeat(524288) })), sample(16384),
        ]) await compare(reader, bytes, engine);
    });
    test(`${engine} rejects incomplete histories and recovers for the next batch`, async t => {
        const reader = await openReader(engine);
        t.after(() => reader.close());
        for (const text of ['{}\n{"mes":', '{x}\n{}', '{}\n \n{}', '{}\n{}\n[] []', '{}\n\u0085{}', '{}\nnull,{}']) {
            await assert.rejects(reader.read(Buffer.from(text)), SyntaxError);
        }
        const strict = ['wasm', 'native'].includes(engine);
        for (const bytes of [Buffer.from('{"mes":"\\ud800"}'), Buffer.from('{"x":1e400}'),
            Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125])]) {
            const result = await compare(reader, bytes, strict ? 'js' : engine);
            if (strict) assert.ok(result.fallback);
        }
        await compare(reader, old, engine);
    });
}

test('in-flight Worker termination retains original bytes, including on the next request', async () => {
    const reader = await openReader('worker');
    await compare(reader, old, 'worker');
    const bytes = sample(16384);
    const pending = reader.read(bytes);
    await reader.close();
    const result = await pending;
    assert.equal(result.fallback, 'exit');
    assert.deepEqual(result.rows, parseBatch(bytes));
    assert.equal((await compare(reader, old, 'js')).fallback, 'exit');
});

test('incompatible host ABI falls back before invoking the Rust kernel', { skip: !rust }, async () => {
    for (const engine of ['native', 'wasm']) {
        const reader = await openReader(engine, 2);
        assert.equal((await compare(reader, old, 'js')).fallback, 'abi');
    }
});

test('fresh installation without binaries, then removal of all accelerator code', async t => {
    const root = sandbox(t);
    const owner = host(root, old, parseBatch(old));
    const { key } = owner.reserve(0, 1);
    function copy(name) {
        copyFileSync(new URL(name, import.meta.url), join(root, name));
    }
    copy('reader.mjs');
    copy('accelerators.mjs');
    const url = pathToFileURL(join(root, 'reader.mjs'));
    const portable = await import(url);
    const reader = await portable.openReader('native');
    assert.equal((await compare(reader, readFileSync(owner.file), 'js')).fallback, 'MODULE_NOT_FOUND');
    rmSync(join(root, 'accelerators.mjs'));
    // Another installation URL avoids successful dynamic imports cached above.
    const bare = sandbox(t);
    copyFileSync(join(root, 'reader.mjs'), join(bare, 'reader.mjs'));
    const { openReader: openBare } = await import(pathToFileURL(join(bare, 'reader.mjs')));
    for (const mode of [undefined, 'worker', 'wasm', 'native']) {
        const next = await openBare(mode);
        const { rows, fallback } = await compare(next, readFileSync(owner.file), 'js');
        assert.equal(fallback, mode ? 'ERR_MODULE_NOT_FOUND' : undefined);
        assert.equal(rangeKey(rows, 0, 1), key);
        assert.equal(identity(rows), owner.reply);
        await compare(next, sample(16384), 'js');
    }
    assert.deepEqual(readFileSync(owner.file), old);
});
