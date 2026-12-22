import assert from 'node:assert/strict';
import { createRuntimeBus } from '../../public/scripts/util/runtime-bus.js';
import { loadScans } from './scan-fixture.mjs';

const messages = Array.from({ length: 3 }, (_, i) => `Alpha MiXeD 跨语言 Café ΙΣ İ ${i} `.repeat(500));
const entries = Array.from({ length: 2000 }, (_, i) => ({
    group: '', decorators: [], scanDepth: 2 + i % 2, key: ['alpha', `absent${i}`, '尾'],
}));
const pair = [loadScans({ bus: { api: {} } }), loadScans({ bus: createRuntimeBus() })];
console.log(JSON.stringify({ node: process.version, order: ['independent', 'shared'], warmup: 3, samples: 9 }));

async function measure(name, repeats, task) {
    const ms = [[], []];
    for (let round = 0; round < 12; round++) {
        const sums = [0, 0];
        for (const j of [round % 2, 1 - round % 2]) {
            const start = performance.now();
            for (let i = 0; i < repeats; i++) {
                sums[j] += task(pair[j]);
                await Promise.resolve(); // no cross-pair hits
            }
            if (round >= 3) ms[j].push(performance.now() - start);
        }
        assert.equal(sums[0], sums[1]);
    }
    console.log(JSON.stringify({ name, repeats, ms, median: ms.map(row => row.toSorted((a, b) => a - b)[4]) }));
}
for (const mode of ['equal', 'different separator', 'short']) {
    const input = mode === 'short' ? ['Alpha'] : messages;
    await measure(mode, 40, ({ BufferClass, select }) => {
        const host = new BufferClass(input, {});
        const text = mode === 'different separator' ? input.slice(0, 2) : host.get(entries[0], 1);
        return host.getScore(entries[0], 1) + select([entries[0]], text).length;
    });
}
await measure('2000 host scores, depths 2/3', 1, ({ BufferClass }) => {
    const host = new BufferClass(messages, {});
    return entries.reduce((sum, entry) => sum + host.getScore(entry, 1), 0);
});
