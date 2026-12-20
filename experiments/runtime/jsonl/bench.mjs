import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { host, identity, rangeKey, sample } from './fixture.mjs';
import { openReader, parseBatch } from './reader.mjs';

const now = () => performance.now();
const rounds = 5;
const warmups = 2;
const repeats = 7;
const hashes = bytes => createHash('sha256').update(bytes).digest('hex');

// The parent generates and profiles the dataset. New child processes isolate
// each implementation's startup and high-water RSS from that preparation.
async function measure(engine, file, reply, key) {
    let reader;
    async function run() {
        let tick = now();
        let lag = 0;
        const timer = setInterval(() => {
            const time = now();
            lag = Math.max(lag, time - tick - 1);
            tick = time;
        }, 1);
        try {
            await sleep(3);
            lag = 0;
            const begin = now();
            reader ??= await openReader(engine);
            const opened = now();
            const bytes = readFileSync(file);
            const loaded = now();
            const result = await reader.read(bytes);
            const parsed = now();
            assert.equal(result.engine, engine, result.fallback);
            assert.equal(identity(result.rows), reply);
            assert.equal(rangeKey(result.rows, 0, 15), key);
            const end = now();
            await sleep(3);
            return {
                startup: opened - begin, read: loaded - opened, transfer: result.transfer,
                compute: result.compute, convert: result.convert, parseTotal: parsed - loaded,
                hashes: end - parsed, total: end - begin, lag,
            };
        } finally {
            clearInterval(timer);
        }
    }
    try {
        const cold = await run();
        for (let i = 0; i < warmups; i++) await run();
        const warm = [];
        for (let i = 0; i < repeats; i++) warm.push(await run());
        // On Linux getrusage can include the parent's pre-exec high water mark.
        const peakKiB = process.platform === 'linux'
            ? Number(readFileSync('/proc/self/status', 'utf8').match(/VmHWM:\s+(\d+)/)[1])
            : process.resourceUsage().maxRSS;
        return { cold, warm, peakKiB };
    } finally {
        await reader?.close();
    }
}

function stats(samples) {
    const sorted = samples.toSorted((a, b) => a - b);
    const q = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
    return [q(0.5), q(0.95)];
}

function summary(rows) {
    return Object.fromEntries(Object.keys(rows[0]).map(k => [k, stats(rows.map(row => row[k]))]));
}

function group(count, engines, root) {
    const bytes = sample(count);
    const owner = host(root, bytes, parseBatch(bytes));
    const actual = Array.from({ length: warmups + rounds * repeats }, (_, i) => owner.reserve(i, i + 15));
    const results = Object.fromEntries(engines.map(e => [e, []]));
    for (let i = 0; i < rounds; i++) {
        for (const engine of [...engines.slice(i % engines.length), ...engines.slice(0, i % engines.length)]) {
            const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', engine, owner.file, owner.reply, actual[0].key],
                { encoding: 'utf8', timeout: 60000 });
            assert.equal(child.status, 0, child.stderr || String(child.error));
            results[engine].push(JSON.parse(child.stdout));
        }
    }
    assert.deepEqual(readFileSync(owner.file), bytes);
    const paths = {};
    for (const [engine, runs] of Object.entries(results)) {
        paths[engine] = {
            cold: summary(runs.map(x => x.cold)), warm: summary(runs.flatMap(x => x.warm)),
            peakKiB: runs.map(x => x.peakKiB),
        };
    }
    return {
        count, bytes: bytes.length, sha256: hashes(bytes), reply: owner.reply, range: actual[0].key,
        hostRange: stats(actual.slice(warmups).map(x => x.ms)), paths,
    };
}

if (process.argv[2] === '--child') {
    console.log(JSON.stringify(await measure(...process.argv.slice(3))));
} else {
    const engines = ['js', 'scan', 'worker'];
    if (process.env.M6_RUST === '1') engines.push('wasm', 'native');
    const datasets = [];
    for (const count of [1024, 16384]) {
        const root = mkdtempSync(join(tmpdir(), 'jsonl-profile-'));
        try {
            datasets.push(group(count, engines, root));
        } finally {
            rmSync(root, { force: true, recursive: true });
        }
    }
    console.log(JSON.stringify({
        node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0].model,
        rounds, warmups, repeats, metrics: '[p50,p95] milliseconds; peakKiB per process', datasets,
    }, null, 2));
}
