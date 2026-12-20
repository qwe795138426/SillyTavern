import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const dbId = 'sample';
const root = join(import.meta.dirname, 'index');
assert.equal(process.env.ANIMA_BM25_ROOT, root, 'Use the isolated run.sh launcher');
const file = join(root, `${dbId}.json`);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const rounds = 6, warmups = 2, repeats = 6;
// Suppress plugin progress messages. Child stdout carries only timings and digests.
console.log = () => {};

function fixture(count, rules) {
    const dictionary = Array.from({ length: rules - 1 }, (_, i) => ({ trigger: `空站${i}`, index: `别名${i}` }));
    dictionary.push({ triggers: ['极光'], indexWords: ['北辰', '北辰'] });
    const chunks = Array.from({ length: count }, (_, i) => ({
        id: `d${i}`, index: `1_${i}`, timestamp: 1700000000000 + i,
        text: `${i % 32 ? '星空' : '极光'.repeat(1 + (i % 3))} ${i} 观测记录 𠮷 👩‍🚀 e\u0301 ${'风向稳定，云层稀薄。'.repeat(4)}`,
    }));
    return { chunks, dictionary };
}

async function measure(engine, count, rules) {
    const { dictionary } = fixture(count, rules);
    const input = readFileSync('seed.json');
    let host, selector, last, calls = 0;
    let expected;
    async function run() {
        writeFileSync(file, input);
        calls = 0;
        const start = performance.now();
        if (!host) {
            const { openSelector } = await import('./selector.mjs');
            const api = require('./rag/dictionary_reindex.js');
            selector = engine === 'missing' ? openSelector('wasm', { file: './missing.wasm' }) : openSelector(engine);
            // Interpose before the copied engine destructures its CommonJS imports.
            api.findAffectedDocuments = (fields, terms) => {
                const begin = performance.now();
                const result = selector(fields, terms);
                last = { ...result, ms: performance.now() - begin };
                calls++;
                return result.rows;
            };
            host = require('./rag/bm25_engine.js');
        }
        const ready = performance.now();
        const terms = require('./rag/dictionary_reindex.js').getDictionaryAffectedTerms([], dictionary);
        const report = await host.createEngine(root).rebuildAffectedDocuments(dbId, terms, dictionary);
        const end = performance.now();
        assert.equal(terms.length, rules * 2);
        assert.equal(calls, 1);
        assert.equal(last.engine, engine === 'missing' ? 'js' : engine);
        assert.equal(last.fallback, engine === 'missing' ? 'ENOENT' : undefined);
        assert.deepEqual(report, { collectionId: dbId, scanned: count, matched: count / 32, rebuilt: count / 32, missing: false });
        assert.deepEqual(last.rows.map(doc => doc.id), Array.from({ length: count / 32 }, (_, i) => `d${32 * i}`));

        // Outside timing, reload through the plugin and verify the exact weighted scores.
        const reader = host.createEngine(root);
        const config = [{ dbId, dictionary }];
        const ranked = await reader.searchPipeline('极光', config, 8, 'kb');
        const timeline = await reader.searchPipeline('极光', config, 8, 'chat');
        const raw = reader.activeIndexes.get(dbId).search('极光 北辰 北辰', { prefix: false, combineWith: 'OR' });
        const scores = new Map(raw.map(hit => [hit.id, hit.score]));
        assert.equal(ranked.length, 8);
        for (const hit of ranked) {
            assert.deepEqual(hit.tags, ['北辰']);
            assert.equal(hit.score, scores.get(hit.id) * 2);
        }
        assert.deepEqual(timeline, ranked.toSorted((a, b) => a.timestamp - b.timestamp));
        const hashes = { index: digest(readFileSync(file)), hits: digest(JSON.stringify([last.rows, ranked, timeline])) };
        expected ??= hashes;
        assert.deepEqual(hashes, expected);
        return { init: ready - start, select: last.ms, total: end - start };
    }
    const cold = await run();
    const warm = [];
    if (engine !== 'missing') {
        for (let i = 0; i < warmups; i++) await run();
        for (let i = 0; i < repeats; i++) warm.push(await run());
    }
    return { cold, warm, hashes: expected };
}

function stats(rows) {
    return Object.fromEntries(Object.keys(rows[0]).map(key => {
        const values = rows.map(row => row[key]).sort((a, b) => a - b);
        return [key, [0.5, 0.95].map(p => +values[Math.ceil(values.length * p) - 1].toFixed(3))];
    }));
}

async function group(count, rules) {
    const { chunks } = fixture(count, rules);
    await require('./rag/bm25_engine.js').buildIndex(dbId, chunks);
    const seed = readFileSync(file);
    writeFileSync('seed.json', seed);
    const runs = { js: [], wasm: [] };
    let expected;
    function sample(engine) {
        const child = spawnSync(process.execPath, ['bench.mjs', engine, count, rules], { encoding: 'utf8', timeout: 30000 });
        assert.equal(child.status, 0, child.stderr || String(child.error));
        const data = JSON.parse(child.stdout);
        expected ??= data.hashes;
        assert.deepEqual(data.hashes, expected);
        return data;
    }
    if (process.argv[2] === '--js') {
        sample('js');
        sample('missing');
        return { count, rules, ...expected, fallback: 'ENOENT' };
    }
    for (let i = 0; i < rounds; i++) {
        for (const engine of i % 2 ? ['wasm', 'js'] : ['js', 'wasm']) runs[engine].push(sample(engine));
    }
    sample('missing');
    const paths = {};
    for (const [engine, samples] of Object.entries(runs)) {
        paths[engine] = { cold: stats(samples.map(s => s.cold)), warm: stats(samples.flatMap(s => s.warm)) };
    }
    return { count, rules, bytes: seed.length, seed: digest(seed), ...expected, paths };
}

if (['js', 'wasm', 'missing'].includes(process.argv[2])) {
    process.stdout.write(JSON.stringify(await measure(process.argv[2], Number(process.argv[3]), Number(process.argv[4]))));
} else {
    const settings = process.argv[2] === '--js' ? { mode: 'fallback check' } : { rounds, warmups, repeats };
    process.stdout.write(JSON.stringify({ node: process.version, ...settings }) + '\n');
    for (const [count, rules] of [[256, 8], [4096, 128]]) {
        process.stdout.write(JSON.stringify(await group(count, rules)) + '\n');
    }
}
