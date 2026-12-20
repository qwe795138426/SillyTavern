import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { parse } from 'acorn';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { get_encoding } from 'tiktoken';
import { createTokenScope } from './token-scope.mjs';

const upstream = '2dd24ca016dc0753bcc618dc8ee954a52c6694e4';
const root = new URL('../../', import.meta.url);
const read = (file, ref) => ref ? execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8' }) : readFileSync(new URL(file, root), 'utf8');
const sha = data => createHash('sha256').update(data).digest('hex');
const files = ['public/script.js', 'public/scripts/tokenizers.js', 'public/scripts/utils.js', 'public/scripts/background-generation.js', 'public/scripts/extensions.js', 'public/scripts/st-context.js', 'public/lib/eventemitter.js', 'src/background-generation.js', 'src/background-effects.js', 'src/endpoints/chats.js', 'src/endpoints/tokenizers.js'];
const hashes = Object.fromEntries(files.map(file => [file, sha(read(file))]));

// Load the checked-out counting functions without executing the UI boot sequence.
function extract(source, names) {
    const nodes = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body.map(node => node.declaration ?? node);
    return names.map(name => {
        const node = nodes.find(item => item.id?.name === name || item.declarations?.[0]?.id?.name === name);
        assert.ok(node, name);
        return source.slice(node.start, node.end);
    }).join('\n');
}
function compile(ref) {
    const names = ['getTokenCountAsync', 'callTokenizerAsync', 'countTokensFromServer', 'counterWrapperOpenAIAsync', 'countTokensOpenAIAsync'];
    if (!ref) names.push('pendingTokenCounts', 'getCachedTokenCount');
    const source = extract(read('public/scripts/tokenizers.js', ref), names) + '\n' + extract(read('public/scripts/utils.js', ref), ['getStringHash']);
    return Function('jQuery', 'main_api', 'getTokenizerModel', `'use strict';
        const tokenizers = { NONE: 0, BEST_MATCH: -1 }, power_user = { tokenizer: 1, token_padding: 64 };
        const TOKENIZER_URLS = { 1: { count: '/text' } }, bucket = Object.create(null);
        const getTokenCacheObject = () => bucket, markTokenCacheDirty = () => {};
        ${source}
        return getTokenCountAsync;`);
}
const factories = { upstream: compile(upstream), local: compile() };
const encoder = get_encoding('cl100k_base');
const samples = 20;
const rows = [];
const loopback = [];
let expectedBody;
const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!Buffer.concat(chunks).equals(expectedBody)) res.writeHead(400);
    res.end('首');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
async function firstToken(texts, expected, count) {
    expectedBody = Buffer.from(JSON.stringify({ prompt: texts.join('\n'), budget: expected.reduce((a,b) => a+b, 0) }));
    const start = performance.now();
    const counts = await Promise.all(texts.map(text => count(text, 3)));
    const body = JSON.stringify({ prompt: texts.join('\n'), budget: counts.reduce((a,b) => a+b, 0) });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '首');
    return performance.now() - start;
}
const percentile = (durations, p) => +durations.toSorted((a, b) => a - b)[Math.ceil(durations.length * p) - 1].toFixed(3);

// Identical synthetic transport for all three implementations. Only one content field per message.
function session(variant, api) {
    const metrics = { calls: 0, bytes: 0 };
    async function dispatch(endpoint, payload, signal) {
        await tick();
        signal?.throwIfAborted();
        metrics.calls++;
        metrics.bytes += Buffer.byteLength(payload);
        const body = JSON.parse(payload);
        if (endpoint === '/text') return encoder.encode(body.text).length;
        assert.equal(endpoint, '/api/tokenizers/openai/count?model=gpt-4');
        return encoder.encode(body[0].content).length + 6;
    }
    const scope = createTokenScope(dispatch);
    const ajax = async ({ url, data, success }) => {
        const n = await dispatch(url, data);
        success?.({ count: n });
        return { token_count: n };
    };
    const count = variant === 'scope' ? (text, padding) => {
        const openai = api === 'openai';
        return scope.count({
            endpoint: openai ? '/api/tokenizers/openai/count?model=gpt-4' : '/text',
            payload: JSON.stringify(openai ? [{ content: text }] : { text }),
            padding: openai ? 0 : padding,
        });
    } : factories[variant]({ ajax }, api, () => 'gpt-4');
    return { count, metrics, close: scope.close };
}

async function measure(api, size, distinct) {
    const texts = Array.from({ length: size }, (_, i) => `合成文本 🌲 ${'A short test. '.repeat(24)}${distinct ? i : 0}`);
    const expected = texts.map(text => encoder.encode(text).length + (api === 'openai' ? 6 : 3));
    const variants = ['upstream', 'local', 'scope'];
    const first = new Map();
    const timings = new Map();
    for (let round = -2; round < samples; round++) {
        variants.push(variants.shift());
        for (const variant of variants) {
            if (size === 20) {
                const client = session(variant, api);
                const ms = await firstToken(texts, expected, client.count);
                client.close();
                if (!first.has(variant)) first.set(variant, []);
                if (round >= 0) first.get(variant).push(ms);
            }
            const { count, metrics, close } = session(variant, api);
            for (const phase of ['cold', 'warm']) {
                metrics.calls = metrics.bytes = 0;
                const start = performance.now();
                const counts = await Promise.all(texts.map(text => count(text, 3)));
                const elapsed = performance.now() - start;
                assert.deepEqual(counts, expected);
                assert.equal(metrics.calls, phase === 'warm' ? 0 : distinct || variant === 'upstream' ? size : 1);
                if (round < 0) continue;
                const key = `${variant}-${phase}`;
                if (!timings.has(key)) timings.set(key, { variant, phase, ...metrics, times: [] });
                timings.get(key).times.push(elapsed);
            }
            close();
        }
    }
    for (const [variant, times] of first) {
        loopback.push({ api, distinct, variant, p50ms: percentile(times, .5), p95ms: percentile(times, .95), bodyDigest: sha(expectedBody) });
    }
    for (const { times, ...values } of timings.values()) {
        rows.push({ api, size, distinct, ...values, p50ms: percentile(times, .5), p95ms: percentile(times, .95) });
    }
}
try {
    for (const api of ['text', 'openai']) {
        for (const n of [1, 2, 20]) {
            await measure(api, n, false);
            if (n > 1) await measure(api, n, true);
        }
    }
    const dependencies = Object.fromEntries(['tiktoken', 'acorn'].map(pkg => [pkg, JSON.parse(read(`node_modules/${pkg}/package.json`)).version]));
    console.log(JSON.stringify({ upstream, local: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), hashes, node: process.version, dependencies, samples, peakProcessKiB: process.resourceUsage().maxRSS, rows, loopback }, null, 2));
} finally {
    server.close();
    encoder.free();
}
