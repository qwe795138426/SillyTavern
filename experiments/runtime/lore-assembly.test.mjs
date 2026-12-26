// Synthetic data only. Run from the host beside ST-Prompt-Template.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { loadScans } from './scan-fixture.mjs';
import { reconstruct } from './scan-controls.mjs';

function extract(file, name, previous) {
    const template = file.endsWith('.ts');
    let text = readFileSync(template ? '../ST-Prompt-Template/' + file : file, 'utf8');
    if (previous) text = reconstruct(text, file, 'integrated');
    const start = text.indexOf('async function ' + name + '(');
    assert.notEqual(start, -1);
    const source = text.slice(start, text.indexOf('\n}', start) + 2);
    return template ? stripTypeScriptTypes(source) : source;
}

const names = ['B', 'A', 'empty', 'missing', 'B'];
const shared = { uid: 5, priority: 1 };
const entries = { A: [shared], B: [{ uid: 3, priority: 0 }, shared], empty: [] };
for (const name of ['getGlobalLore', 'getCharacterLore', 'getEnabledWorldInfoEntries']) test(`${name}: preserve order, source, exclusions and duplicates`, async () => {
    const template = name === 'getEnabledWorldInfoEntries';
    const runs = [];
    for (const previous of [true, false]) {
        const calls = [];
        const read = async key => {
            calls.push(key);
            return template ? entries[key] ?? [] : entries[key] && { entries: entries[key] };
        };
        const env = { loadWorldInfo: read, getEnabledLoreBooks: () => names, getWorldInfoEntries: read,
            selected_world_info: name === 'getGlobalLore' ? names : ['A'], characters: [{ name: 'X', data: { extensions: { world: 'B' } } }],
            getCharaFilename: () => 'X', this_chid: 0, world_info: { charLore: [{ name: 'X', extraBooks: names }] },
            METADATA_KEY: 'book', chat_metadata: {}, power_user: {}, console: { debug() {} },
            getWorldInfoSorter: () => (a, b) => a.priority - b.priority };
        const source = extract(template ? 'src/function/worldinfo.ts' : 'public/scripts/world-info.js', name, previous);
        const rows = await Function(...Object.keys(env), `return (${source})()`)(...Object.values(env));
        if (template) assert.equal(rows.filter(row => row === shared).length, 3);
        assert.equal(rows.length, name === 'getCharacterLore' ? 2 : 5);
        runs.push({ calls, rows });
    }
    assert.deepEqual(runs[1], runs[0]);
});

test('whole-word branch preserves whitespace, regex, punctuation and case semantics in both consumers', () => {
    const pair = [true, false].map(previous => loadScans({ read(repo, file) {
        const text = readFileSync(repo + '/' + file, 'utf8');
        return previous ? reconstruct(text, file, 'integrated') : text;
    } }));
    for (const token of ['', '!', ' Alpha', 'Alpha ', 'beta\tZ', 'A\u00a0B', '甲\u3000乙', 'a\nB', 'A\ufeffB', 'foo.bar', '/Alpha/i']) {
        for (const caseSensitive of [false, true]) {
            const entry = { key: [token], matchWholeWords: true, caseSensitive, decorators: [], group: '' };
            const results = pair.map(({ BufferClass, select }) => {
                const text = 'xx' + token + 'zz ' + token.toUpperCase();
                return [new BufferClass([text], {}).getScore(entry, 1), select([entry], text).length];
            });
            assert.deepEqual(results[1], results[0]);
        }
    }
});
