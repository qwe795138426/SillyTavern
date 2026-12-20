import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { findAffectedDocuments } from './rag/dictionary_reindex.js';
import { openSelector } from './selector.mjs';

const built = existsSync(new URL('./select.wasm', import.meta.url));
const fields = {
    end: { id: 'same', text: 'e\u0301中文👩‍🚀' },
    10: { id: 'same', text: '中文\0𠮷' },
    3: { text: 'É ABC abc 34' },
    invalid: { text: 34 },
    empty: { text: '' },
    missing: null,
};

function check(selector, docs, terms, engine, fallback) {
    const expected = findAffectedDocuments(docs, terms);
    const result = selector(docs, terms);
    assert.equal(result.engine, engine);
    assert.equal(result.fallback, fallback);
    assert.deepEqual(result.rows, expected);
    result.rows.forEach((doc, i) => assert.equal(doc, expected[i]));
}

test('default stays JS, absent module returns the original ordered objects', () => {
    check(openSelector(), fields, ['中文'], 'js');
    check(openSelector('wasm', { file: './missing.wasm' }), fields, ['中文'], 'js', 'ENOENT');
    if (!built) check(openSelector('wasm'), fields, ['中文'], 'js', 'ENOENT');
});

test('literal matches preserve property order, case, whitespace, duplicates and Unicode', { skip: !built }, () => {
    const select = openSelector('wasm');
    for (const terms of [null, [], [' ', ''], [' 中文 ', '中文', 'ABC'], ['👩‍🚀'], ['\0𠮷'], ['é'], ['e\u0301'], ['AbC'], [34]]) {
        check(select, fields, terms, 'wasm');
    }
    check(select, null, ['x'], 'wasm');
    check(select, [{ text: '雪'.repeat(1024 * 1024) + '尾' }], ['尾'], 'wasm');
    check(select, fields, ['ABC'], 'wasm');
});

test('incompatible ABI, malformed UTF-16 and oversize batches fall back without poisoning later calls', { skip: !built }, () => {
    check(openSelector('wasm', { abi: 2 }), fields, ['中文'], 'js', 'abi');
    const select = openSelector('wasm');
    check(select, fields, ['\ud83d'], 'js', 'utf16');
    check(select, [{ text: '\udc00' }], ['�'], 'js', 'utf16');
    check(select, [{ text: 'x'.repeat(16 * 1024 * 1024) }], ['x'], 'js', 'limit');
    check(select, fields, ['𠮷'], 'wasm');
});
