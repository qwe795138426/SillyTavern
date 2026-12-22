// Compare only against the integrated PRs. See PERF-CANDIDATES.md for snapshots.
import assert from 'node:assert/strict';
import { load } from './scan-fixture.mjs';

export const baseline = process.env.T1_SNAPSHOT ?? 'integrated';
export const candidate = process.env.T2_SNAPSHOT ?? 'worktree';

// Count actual depth slices in a separate, untimed pass.
export function countSlices(version) {
    let count = 0;
    const { BufferClass } = load(version);
    class Messages extends Array {
        slice(...args) {
            count++;
            return super.slice(...args);
        }
    }
    // The buffer makes a private copy, so instrument that copy, not the input.
    const source = BufferClass.toString().replace('#depthBuffer = [];', '#depthBuffer = new Messages();');
    assert(source.includes('new Messages()'));
    const Instrumented = Function('Messages', `const MAX_SCAN_DEPTH = 1000; return ${source}`)(Messages);
    return { Instrumented, count: () => count };
}

// Probe only: replaces two membership checks in memory. Keep query multiplicity,
// the original entity values, filtering, sorting and scoring. Valid string tags only.
export function tagSets(source, file) {
    if (file !== 'bm25_engine.js') return source;
    const proposal = source.replace('const sliceTags = res.tags || [];', 'const sliceTags = new Set((res.tags || []).map(t => t.toLowerCase()));')
        .replace(/sliceTags\.some\(\s*\(tag\) => tag\.toLowerCase\(\) === lowerIndex,\s*\)/, 'sliceTags.has(lowerIndex)')
        .replace('const docTags = res.tags || [];', 'const docTags = new Set((res.tags || []).map(t => t.toLowerCase()));')
        .replace('docTags.some((t) => t.toLowerCase() === e.toLowerCase())', 'docTags.has(e.toLowerCase())');
    assert(proposal.includes('sliceTags.has(lowerIndex)') && proposal.includes('docTags.has(e.toLowerCase())'));
    return proposal;
}

async function measure(name, scale, tasks) {
    const ms = [[], []];
    for (let i = 0; i < 12; i++) {
        const outputs = [];
        for (const j of [i % 2, 1 - i % 2]) {
            const start = performance.now();
            outputs[j] = await tasks[j]();
            if (i >= 3) ms[j].push(performance.now() - start);
        }
        assert.deepEqual(outputs[0], outputs[1]);
    }
    console.log(JSON.stringify({ name, ...scale, ms, median: ms.map(row => row.toSorted((a, b) => a - b)[4]) }));
}

async function run() {
    console.log(process.version, { baseline, candidate, warmup: 3, samples: 9 });
    const pair = [load(baseline), load(candidate)];
    for (const [size, repeats, alternate, length] of [[8, 100, false, 12], [2000, 1, false, 500], [2000, 1, true, 500]]) {
        const messages = Array.from({ length: 3 }, (_, i) => `Alpha MiXeD 跨语言 Café ΙΣ İ ${i} `.repeat(length));
        const entries = Array.from({ length: size }, (_, i) => ({ scanDepth: 2 + (alternate ? i % 2 : 0), key: ['alpha', `absent${i}`, '尾'] }));
        const slices = [baseline, candidate].map(version => {
            const { Instrumented, count } = countSlices(version);
            const buffer = new Instrumented(messages, {});
            for (const entry of entries) buffer.get(entry, 1);
            return count();
        });
        const scale = { size, repeats, alternate, charsPerMessage: messages[0].length, slicesPerScan: slices };
        for (const mode of ['get', 'getScore']) await measure(mode, scale, pair.map(({ BufferClass }) => () => {
            let sum = 0;
            for (let i = 0; i < repeats; i++) {
                const buffer = new BufferClass(messages, {});
                for (const entry of entries) sum += mode === 'get' ? buffer.get(entry, 1).length : buffer.getScore(entry, 1);
            }
            return sum;
        }));
    }
    const engines = [pair[0].engine, load(baseline, tagSets).engine];
    for (const [size, tags, terms, repeats] of [[8, 2, 1, 100], [1000, 4, 2, 1], [1000, 24, 16, 1]]) {
        const rows = Array.from({ length: size }, (_, i) => ({ id: i, index: `1_${i}`, timestamp: i + 1, score: 1,
            tags: Array.from({ length: tags }, (_, j) => `Tag${(i + j) % (tags * 2)}`) }));
        const words = Array.from({ length: terms }, (_, i) => `TAG${i}`);
        const configs = [{ dbId: 'a', dictionary: [{ triggers: ['alpha'], indexWords: words }] }];
        for (const engine of engines) engine.activeIndexes.set('a', { search: () => rows.map(row => ({ ...row })) });
        for (const mode of ['searchPipeline', 'temporalIntentSearch']) await measure(mode, { size, tags, terms, repeats }, engines.map(engine => async () => {
            let result;
            for (let i = 0; i < repeats; i++) result = mode === 'searchPipeline'
                ? await engine.searchPipeline('alpha', configs, 10, 'kb')
                : await engine.temporalIntentSearch(words, configs, 'first');
            return result;
        }));
    }
}

if (import.meta.main) await run();
