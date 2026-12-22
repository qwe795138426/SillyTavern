// Run from host with Node 24+ and sibling checkouts. Each argument is original, integrated, HEAD,
// worktree or a directory of three source snapshots (flat, original basenames).
import assert from 'node:assert/strict';
import { load } from './scan-fixture.mjs';

const text = 'Alpha MiXeD 跨语言测试 Café ΙΣ İ '.repeat(500) + 'TAIL';
const keys = ['mixed', 'mixed', 'MiXeD', 'café', 'i̇', 'bravo', 'persona', 'recurse', 'inject', '/MiXeD/', '/mixed/', 'ixe', '/BRAVO/i', 'absent', ''];
function scores({ BufferClass }) {
    const buffer = new BufferClass(['MiXeD café İ', 'BRAVO'], { personaDescription: 'Persona' });
    assert.equal(buffer.getScore({ key: ['mixed', 'mixed'] }, 1), 2);
    const output = [];
    for (const phase of [0, 1, 2]) {
        if (phase === 1) buffer.addRecurse('Recurse');
        if (phase === 2) buffer.addInject('Inject');
        for (const scanDepth of [1, 2, 0, 2]) for (const state of [1, 2, 3]) {
            for (const caseSensitive of [false, true, null]) for (const matchWholeWords of [false, true]) {
                const entry = { key: keys, keysecondary: ['café', 'bravo'], selectiveLogic: phase,
                    scanDepth, matchWholeWords, caseSensitive, matchPersonaDescription: phase === 1 };
                const raw = buffer.get(entry, state);
                output.push(raw, buffer.getScore(entry, state), ...keys.map(key => buffer.matchKeys(raw, key, entry)));
            }
        }
    }
    return output;
}

function activated({ select }) {
    const entries = keys.flatMap(key => [true, false].flatMap(caseSensitive => [true, false].map(matchWholeWords =>
        ({ key: [key], decorators: [], group: '', caseSensitive, matchWholeWords }))));
    entries.push(entries[0]);
    for (const selectiveLogic of [0, 1, 2, 3]) entries.push({ key: ['alpha'], group: '', decorators: [],
        keysecondary: ['café', 'absent'], selective: true, selectiveLogic });
    for (const key of [['alpha'], ['alpha', 'mixed', 'mixed']]) entries.push({ key, group: 'g', decorators: [], useGroupScoring: true });
    const results = [text, '', [], ['alpha', 'MiXeD'], 'absent!', 'nothing', 'bravo', text].map(query =>
        select(entries, query).map(entry => entries.indexOf(entry)));
    assert(results[0].includes(entries.length - 1));
    assert.deepEqual(results[5], []);
    return results;
}

async function retrieved({ engine, queries }) {
    const configs = ['a', 'b'].map(dbId => ({ dbId, dictionary: [
        { trigger: ' ALPHA，É', index: 'RED|RED' }, { triggers: ['mixed'], indexWords: ['blue'] },
        { triggers: [null, ' ', ''], indexWords: [] },
    ] }));
    const results = [];
    for (const query of ['alpha', 'MiXeD', 'none', 'é', '', 'RED', 'alpha']) {
        for (const type of ['kb', 'chat']) results.push(await engine.searchPipeline(query, configs, 4, type));
    }
    results.push(await engine.searchPipeline('alpha', configs, 4, 'kb', ['1_0'], 'a'));
    results.push(await engine.searchPipeline('alpha', configs, 0));
    results.push(await engine.searchPipeline('alpha', [{ dbId: 'a', dictionary: [] }]));
    assert.equal(queries[0][1], 'alpha RED RED');
    assert.deepEqual(results[0].map(row => row.id), ['a0', 'b0', 'a1', 'a2']);
    assert.deepEqual(results[1].map(row => row.id), ['a2', 'a1', 'a0', 'b0']);
    assert.deepEqual(results[4], []);
    assert.equal(results[14][0].id, 'b0');
    assert.deepEqual(results[15], []);
    return { queries, results };
}

const [before = 'original', after = 'worktree'] = process.argv.slice(2);
console.log(process.version, { before, after });
const pair = [before, after].map(version => load(version));
for (const check of [scores, activated, retrieved]) {
    const [left, right] = await Promise.all(pair.map(check));
    assert.deepEqual(right, left);
    console.log('PASS', check.name, left.length ?? left.results.length, 'comparisons');
}

const entries = Array.from({ length: 2000 }, (_, i) => ({ key: [`absent${i}`, `unseen${i}`, `missing${i}`], decorators: [], group: '' }));
const dictionary = entries.slice(0, 500).map(e => ({ triggers: e.key.slice(0, 2), indexWords: e.key.slice(2) }));
const configs = ['a', 'b'].map(dbId => ({ dbId, dictionary }));
const runs = {
    host({ BufferClass }) {
        const buffer = new BufferClass([text.slice(0, 7000), text.slice(7000)], {});
        return entries.reduce((sum, entry) => sum + buffer.getScore(entry, 1), 0);
    },
    template: ({ select }) => select(entries, text).length,
    rag: async ({ engine }) => (await engine.searchPipeline(text, configs)).length,
};
for (const [name, run] of Object.entries(runs)) {
    const ms = [[], []];
    for (let i = 0; i < 10; i++) for (const j of [i % 2, 1 - i % 2]) {
        const start = performance.now();
        const result = await run(pair[j]);
        const elapsed = performance.now() - start;
        assert.equal(result, 0);
        if (i >= 3) ms[j].push(elapsed);
    }
    console.log(JSON.stringify({ name, chars: text.length, ms, median: ms.map(a => a.toSorted((x, y) => x - y)[3]) }));
}
