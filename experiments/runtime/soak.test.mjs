// Sustained synthetic runtime soak. Isolated source copy only: loopback
// provider, synthetic accounts/chats, empty config, no real data or plugins.
// Run: node --expose-gc --test experiments/runtime/soak.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { effectInput } from '../../public/scripts/util/background-effect-input.js';
import { chatFileVersion, installBackgroundRuntime, withBackgroundGeneration, backgroundRouter } from '../../src/background-generation.js';
import { createBackgroundRuntime } from '../../src/background-runtime.js';
import { readJob } from '../../src/background-jobs.js';

Object.assign(process.env, {
    SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false',
    SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
    SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0',
    SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true',
});

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const api = '/api/background-generation';
const durationSeconds = Math.max(5, Math.min(300, Number(process.env.ST_SOAK_SECONDS || 40)));

async function until(fn, timeout = 6000, interval = 10) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const result = await fn();
        if (result) return result;
        if (Date.now() >= deadline) assert.fail('Condition timed out');
        await sleep(interval);
    }
}

function releaseHeld(response) {
    if (!response || response.destroyed || response.writableEnded) return;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'synthetic-answer' } }] }));
}

test('sustained synthetic runtime soak: lifecycle, bounds, backpressure cancellation and account isolation', { timeout: (durationSeconds + 90) * 1000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-soak-'));
    const accounts = ['a', 'b', 'c'];
    const chatCount = { a: 32, b: 8, c: 8 };
    const users = {};
    for (const handle of accounts) {
        const base = path.join(root, handle);
        users[handle] = { profile: { handle }, directories: { root: base, chats: path.join(base, 'chats'), backups: base } };
    }
    const chatFile = (handle, id) => path.join(users[handle].directories.chats, 'Card', id + '.jsonl');
    const initialRows = () => [{ chat_metadata: { integrity: 'test' } },
        { name: 'Card', is_user: false, mes: 'hello', swipe_id: 0, swipes: ['hello'] },
        { name: 'U', is_user: true, mes: 'synthetic-question', send_date: 'today' }];
    for (const handle of accounts) {
        for (let i = 0; i < chatCount[handle]; i++) {
            const file = chatFile(handle, 'c' + i);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, initialRows().map(row => JSON.stringify(row)).join('\n'));
        }
    }
    const rowsOf = (handle, id) => fs.readFileSync(chatFile(handle, id), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const chatCountArray = handle => Array.from({ length: chatCount[handle] }, (_, i) => 'c' + i);

    // Loopback mock provider. 'hold' parks the response for cancellation tests;
    // 'huge' exceeds the 8 MiB response sink limit; 'slowstream' feeds preview polls.
    const calls = [];
    const held = [];
    let hugeCalls = 0;
    const provider = createServer((req, res) => {
        const url = new URL(req.url, 'http://loopback');
        const mode = url.searchParams.get('mode') || 'ok';
        calls.push(mode);
        if (mode === 'hold') {
            held.push({ res, jobId: url.searchParams.get('job') });
            return;
        }
        if (mode === 'huge') {
            hugeCalls++;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: 'z'.repeat(1024) } }] })}\n\n`;
            for (let i = 0; i < 8300; i++) res.write(frame);
            res.end('data: [DONE]\n\n');
            return;
        }
        if (mode === 'slowstream') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            void (async () => {
                for (let i = 0; i < 6; i++) {
                    if (res.destroyed) return;
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `chunk-${i}-` + 'y'.repeat(800) } }] })}\n\n`);
                    await sleep(45);
                }
                if (!res.destroyed) res.end('data: [DONE]\n\n');
            })();
            return;
        }
        setTimeout(() => {
            if (res.destroyed) return;
            if (mode === 'stream') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'synthetic-answer' } }] })}\n\ndata: [DONE]\n\n`);
            } else {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { content: 'synthetic-answer' } }] }));
            }
        }, 8 + (calls.length % 17));
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerPort = provider.address().port;

    const { router: chatsRouter } = await import('../../src/endpoints/chats.js');
    const app = express();
    app.use(express.json({ limit: '1mb' }), (req, res, next) => {
        req.user = users[req.get('account') || 'a'];
        next();
    });
    app.use('/api/chats', chatsRouter);
    app.use(api, backgroundRouter);
    app.post('/generate', withBackgroundGeneration(async (req, res) => {
        const mode = req.body?.mode || 'ok';
        let jobId = '';
        try { jobId = JSON.parse(decodeURIComponent(req.get('X-ST-Background') || '{}')).id || ''; } catch { /* synthetic */ }
        const response = await fetch(`http://127.0.0.1:${providerPort}/model?mode=${mode}&job=${encodeURIComponent(jobId)}`, { method: 'POST' });
        if (mode === 'ok' || !response.body) {
            const text = await response.text();
            res.type(response.headers.get('content-type') || 'application/json');
            res.status(response.status).send(text);
            return;
        }
        // Forward streaming bytes progressively so preview tails and the bounded
        // response sink are exercised instead of a single buffered send.
        const reader = response.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
            await new Promise(resolve => setImmediate(resolve));
        }
        res.end();
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;

    let runtime = createBackgroundRuntime({ queueLimit: 6 });
    let control = installBackgroundRuntime(runtime);
    const sseStreams = new Set();
    const children = [];
    t.after(async () => {
        for (const s of sseStreams) s.abort();
        for (const entry of held) if (!entry.res.destroyed) entry.res.destroy();
        for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        try { control?.pause(); control?.rollback(); } catch { /* already closed */ }
        server.closeAllConnections();
        server.close();
        provider.closeAllConnections();
        provider.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const post = (route, body, handle = 'a', headers = {}, signal) => fetch(url + route, {
        method: 'POST', signal, headers: { account: handle, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    let idSeq = 0;
    const currentMeta = (handle, id, extra = {}) => {
        const file = chatFile(handle, id);
        const rows = rowsOf(handle, id);
        const integrity = rows[0].chat_metadata?.integrity;
        const last = rows.at(-1);
        return { id: `job-${++idSeq}-${randomUUID().slice(0, 8)}`, avatar: 'Card.png', file: id, api: 'mock', name: 'Card',
            count: rows.length - 1, date: last.send_date, integrity, promptHash: digest(last.mes),
            version: chatFileVersion(file), runtime: 1, turn: digest(effectInput(rows.slice(1), integrity)),
            effects: ['anima.status'], ...extra };
    };
    const startGeneration = (handle, id, mode = 'ok', extra = {}) => {
        const meta = currentMeta(handle, id, extra);
        const streaming = ['stream', 'slowstream', 'huge'].includes(mode);
        const request = post('/generate', { mode, ...(streaming ? { stream: true } : {}) }, handle,
            { 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) });
        // Awaiting callers observe the real rejection; an abandoned request must
        // not become an unhandled rejection when the test aborts mid-scenario.
        request.catch(() => {});
        return { meta, request };
    };
    const listTasks = async (handle, page = 0) => (await (await post('/api/background-generation/tasks', { action: 'list', page }, handle)).json());
    const reviewIfNeeded = async (handle, id) => {
        const { tasks } = await listTasks(handle);
        const row = tasks.find(item => item.file === id);
        if (!row?.generation?.reviewKey) return false;
        const confirmed = await post('/api/background-generation/tasks',
            { avatar: 'Card.png', file: id, action: 'review', reviewKey: row.generation.reviewKey }, handle);
        assert.equal(confirmed.status, 200);
        await confirmed.body?.cancel?.();
        return true;
    };
    const detachAndWaitSaved = async (handle, id, meta, expectedRows) => {
        const detach = await post(api, { ...meta, action: 'detach' }, handle);
        assert.equal(detach.status, 200);
        await detach.body?.cancel?.();
        await until(() => {
            try { return rowsOf(handle, id).length === expectedRows; } catch { return false; }
        }, 8000, 12);
        await until(async () => {
            const status = await (await post(api, { ...meta, action: 'status' }, handle)).json();
            return status.state === 'saved';
        }, 8000, 12);
        const record = readJob(users[handle], chatFile(handle, id));
        assert.equal(record.state, 'saved');
        assert.equal(record.phase, 'done');
    };
    const appendUserTurn = async (handle, id) => {
        const get = await post('/api/chats/get', { avatar_url: 'Card.png', file_name: id }, handle);
        assert.equal(get.status, 200);
        const version = get.headers.get('X-ST-Chat-Version');
        const chat = await get.json();
        const turn = chat.length;
        chat.push({ name: 'U', is_user: true, mes: `synthetic-question-${turn}`, send_date: `turn-${turn}` });
        const save = await post('/api/chats/save', { avatar_url: 'Card.png', file_name: id, version, chat }, handle);
        assert.equal(save.status, 200);
        await save.body?.cancel?.();
    };
    const runToSave = async (handle, id, mode = 'ok') => {
        await reviewIfNeeded(handle, id);
        const before = rowsOf(handle, id).length;
        const generation = startGeneration(handle, id, mode);
        const response = await generation.request;
        assert.equal(response.status, 200);
        await response.body?.cancel?.();
        await detachAndWaitSaved(handle, id, generation.meta, before + 1);
        await appendUserTurn(handle, id);
        return generation.meta;
    };
    const effectRound = async (handle, id, mode = 'done') => {
        const get = await post('/api/chats/get', { avatar_url: 'Card.png', file_name: id }, handle);
        assert.equal(get.status, 200);
        const version = get.headers.get('X-ST-Chat-Version');
        const chat = await get.json();
        const reply = digest(effectInput(chat.slice(1), chat[0].chat_metadata.integrity));
        const rpc = async (action, token) => {
            const response = await post(api + '/effects', { avatar: 'Card.png', file: id, op: 'anima.status', action, version, reply, token }, handle);
            assert.equal(response.status, 200);
            return response.json();
        };
        const claim = await rpc('claim');
        if (claim.state !== 'reserved') return claim;
        if (mode === 'release') {
            assert.equal((await rpc('release', claim.token)).state, 'pending');
            return claim;
        }
        assert.equal((await rpc('start', claim.token)).state, 'running');
        if (mode === 'unknown') {
            assert.equal((await rpc('unknown', claim.token)).state, 'unknown');
            return claim;
        }
        assert.equal((await rpc('done', claim.token)).state, 'done');
        return claim;
    };

    // Resource metrics: process memory, active resource types, runtime size.
    const startTime = Date.now();
    const baseline = (() => {
        if (global.gc) global.gc();
        const resources = process.getActiveResourcesInfo();
        const counts = {};
        for (const name of resources) counts[name] = (counts[name] ?? 0) + 1;
        const mem = process.memoryUsage();
        return { rssMB: +(mem.rss / 1048576).toFixed(1), heapMB: +(mem.heapUsed / 1048576).toFixed(1), counts };
    })();
    const metrics = [];
    const sample = label => {
        if (global.gc) global.gc();
        const mem = process.memoryUsage();
        const resources = process.getActiveResourcesInfo();
        const counts = {};
        for (const name of resources) counts[name] = (counts[name] ?? 0) + 1;
        const entry = { label, t: Date.now() - startTime, rssMB: +(mem.rss / 1048576).toFixed(1),
            heapMB: +(mem.heapUsed / 1048576).toFixed(1), runtimeSize: runtime?.size() ?? 0, counts };
        metrics.push(entry);
        return entry;
    };
    sample('baseline');

    const work = { iterations: 0, generations: 0, saved: 0, streams: 0, slowStreams: 0, huge: 0, cancelledQueued: 0,
        cancelledRunning: 0, backpressure429: 0, effectsDone: 0, effectsReleased: 0, effectsUnknown: 0, reviews: 0,
        sseCycles: 0, pauseRollbacks: 0, isolationRequests: 0 };
    let cancelBase = 0;
    let previewMax = 0;
    let pauseDone = 0;

    async function sseCycle(handle) {
        const open = async () => {
            const controller = new AbortController();
            const response = await fetch(url + api + '/events', { headers: { account: handle }, signal: controller.signal });
            return { controller, response };
        };
        const opened = [];
        for (let i = 0; i < 4; i++) {
            const stream = await open();
            assert.equal(stream.response.status, 200);
            const reader = stream.response.body.getReader();
            const first = await reader.read();
            assert.match(new TextDecoder().decode(first.value), /retry: 1000/);
            opened.push(stream);
            sseStreams.add(stream.controller);
        }
        const fifth = await open();
        assert.equal(fifth.response.status, 503);
        await fifth.response.body?.cancel?.();
        for (const stream of opened) {
            stream.controller.abort();
            sseStreams.delete(stream.controller);
        }
        await sleep(60);
        for (let i = 0; i < 4; i++) {
            const stream = await open();
            assert.equal(stream.response.status, 200);
            stream.controller.abort();
        }
        await sleep(60);
        work.sseCycles++;
    }

    async function cancelBackpressureCycle(handle) {
        const other = accounts.find(name => name !== handle);
        cancelBase += 5;
        const ids = [0, 1, 2, 3].map(i => 'c' + ((cancelBase + i) % chatCount[handle]));
        for (const id of ids) {
            if (await reviewIfNeeded(handle, id)) work.reviews++;
        }
        const started = ids.map(id => ({ id, before: rowsOf(handle, id).length, ...startGeneration(handle, id, 'hold') }));
        await until(async () => {
            const { tasks } = await listTasks(handle);
            let running = 0, queued = 0;
            for (const item of started) {
                const state = tasks.find(row => row.file === item.id)?.generation?.state;
                if (state === 'running') running++;
                if (state === 'queued') queued++;
            }
            return running === 1 && queued === 3;
        }, 6000);
        work.generations += 4;
        // Fifth active job on this account is rejected by the per-account limit.
        const fifthId = 'c' + ((cancelBase + 4) % chatCount[handle]);
        await reviewIfNeeded(handle, fifthId);
        const fifth = startGeneration(handle, fifthId, 'ok');
        const fifthResponse = await fifth.request;
        assert.equal(fifthResponse.status, 429);
        await fifthResponse.body?.cancel?.();
        work.backpressure429++;
        // Saturated account does not block another account's scheduling or storage.
        const otherBefore = rowsOf(other, 'c0').length;
        await runToSave(other, 'c0', 'ok');
        work.isolationRequests++;
        assert.equal(rowsOf(other, 'c0').length, otherBefore + 2);
        // A foreign account cannot cancel this account's queued job.
        const { tasks } = await listTasks(handle);
        const queuedId = started.map(item => item.id).find(id =>
            tasks.find(row => row.file === id)?.generation?.state === 'queued');
        assert.ok(queuedId);
        const cancelKey = tasks.find(row => row.file === queuedId).generation.cancelKey;
        assert.ok(cancelKey);
        const foreign = await post(api + '/tasks', { action: 'cancel', cancelKey }, other);
        assert.equal(foreign.status, 409);
        await foreign.body?.cancel?.();
        const owner = await post(api + '/tasks', { action: 'cancel', cancelKey }, handle);
        assert.equal(owner.status, 200);
        await owner.body?.cancel?.();
        const cancelled = await started.find(item => item.id === queuedId).request;
        assert.equal(cancelled.status, 409);
        await cancelled.body?.cancel?.();
        work.cancelledQueued++;
        const skip = new Set([queuedId]);
        // Occasionally cancel the running job too: its durable receipt must become
        // unknown, keep its charge gate and require explicit review before reuse.
        if (work.cancelledRunning < 3) {
            const fresh = await listTasks(handle);
            const row = fresh.tasks.find(item => item.generation?.state === 'running' && started.some(one => one.id === item.file));
            if (row?.generation?.cancelKey) {
                const runningItem = started.find(item => item.id === row.file);
                const foreignRunning = await post(api + '/tasks', { action: 'cancel', cancelKey: row.generation.cancelKey }, other);
                assert.equal(foreignRunning.status, 409);
                await foreignRunning.body?.cancel?.();
                const ownerRunning = await post(api + '/tasks', { action: 'cancel', cancelKey: row.generation.cancelKey }, handle);
                assert.equal(ownerRunning.status, 200);
                await ownerRunning.body?.cancel?.();
                const outcome = await runningItem.request.then(() => 'resolved', error => error.name);
                assert.ok(['resolved', 'TypeError', 'AbortError', 'Error'].includes(outcome), outcome);
                const index = held.findIndex(entry => entry.jobId === runningItem.meta.id);
                if (index >= 0) {
                    const entry = held.splice(index, 1)[0];
                    if (!entry.res.destroyed) entry.res.destroy();
                }
                skip.add(runningItem.id);
                work.cancelledRunning++;
            }
        }
        // Release held provider responses in dispatch order; queued jobs start after each slot frees.
        const pending = new Map(started.filter(item => !skip.has(item.id)).map(item => [item.meta.id, item]));
        while (pending.size) {
            await until(() => held.length > 0, 6000);
            const entry = held.shift();
            const item = pending.get(entry.jobId);
            if (!item) {
                // A cancelled running job's provider response can still arrive late.
                if (!entry.res.destroyed) entry.res.destroy();
                continue;
            }
            releaseHeld(entry.res);
            pending.delete(entry.jobId);
            const response = await item.request;
            assert.equal(response.status, 200);
            await response.body?.cancel?.();
            await detachAndWaitSaved(handle, item.id, item.meta, item.before + 1);
            work.saved++;
        }
        for (const id of skip) if (await reviewIfNeeded(handle, id)) work.reviews++;
        await effectRound(handle, started[0].id, 'done');
        work.effectsDone++;
        for (const item of started) if (item.id !== queuedId) await appendUserTurn(handle, item.id);
    }

    async function pauseRollbackCycle(handle) {
        await until(() => runtime.size() === 0, 6000);
        control.pause();
        assert.equal(runtime.paused, true);
        const id = 'c0';
        await reviewIfNeeded(handle, id);
        const blocked = startGeneration(handle, id, 'ok');
        const blockedResponse = await blocked.request;
        assert.equal(blockedResponse.status, 503);
        await blockedResponse.body?.cancel?.();
        const claim = await post(api + '/effects', { avatar: 'Card.png', file: id, op: 'anima.status', action: 'claim' }, handle);
        assert.equal(claim.status, 503);
        const sse = await fetch(url + api + '/events', { headers: { account: handle } });
        assert.equal(sse.status, 503);
        await sse.body?.cancel?.();
        assert.equal(control.rollback(), true);
        assert.equal(runtime.size(), 0);
        const gone = await fetch(url + api + '/events', { headers: { account: handle } });
        assert.equal(gone.status, 404);
        await gone.body?.cancel?.();
        runtime = createBackgroundRuntime({ queueLimit: 6 });
        control = installBackgroundRuntime(runtime);
        await runToSave(handle, id, 'ok');
        work.pauseRollbacks++;
    }

    const deadline = startTime + durationSeconds * 1000;
    let nextSample = startTime + 4000;
    let lastTasksCheck = 0;
    try {
        while (Date.now() < deadline) {
            const iteration = work.iterations++;
            const handle = accounts[iteration % accounts.length];
            const id = 'c' + (iteration % chatCount[handle]);
            const remaining = deadline - Date.now();
            if (iteration > 0 && iteration % 9 === 4 && remaining > 4000) {
                await cancelBackpressureCycle(handle);
            } else if (iteration > 0 && iteration % 11 === 6 && pauseDone < 2 && remaining > 3500) {
                await pauseRollbackCycle(handle);
                pauseDone++;
            } else if (iteration > 0 && iteration % 13 === 7) {
                await sseCycle(handle);
            } else {
                if (await reviewIfNeeded(handle, id)) work.reviews++;
                const mode = iteration % 17 === 3 ? 'slowstream' : iteration % 4 === 0 ? 'stream' : 'ok';
                const before = rowsOf(handle, id).length;
                const generation = startGeneration(handle, id, mode);
                work.generations++;
                if (mode === 'slowstream') {
                    work.slowStreams++;
                    for (let poll = 0; poll < 12; poll++) {
                        const status = await (await post(api, { ...generation.meta, action: 'status' }, handle)).json();
                        if (typeof status.preview === 'string') previewMax = Math.max(previewMax, status.preview.length);
                        if (poll > 0 && status.state !== 'running') break;
                        await sleep(20);
                    }
                }
                const response = await generation.request;
                assert.equal(response.status, 200);
                await response.body?.cancel?.();
                if (mode === 'stream') work.streams++;
                await detachAndWaitSaved(handle, id, generation.meta, before + 1);
                work.saved++;
                const effectMode = iteration % 8 === 5 ? 'release' : iteration % 11 === 8 ? 'unknown' : 'done';
                const effect = await effectRound(handle, id, effectMode);
                if (effectMode === 'release' && effect.state === 'reserved') work.effectsReleased++;
                else if (effectMode === 'unknown' && effect.state === 'reserved') work.effectsUnknown++;
                else if (effect.state === 'done' || effectMode === 'done') work.effectsDone++;
                await appendUserTurn(handle, id);
                // One oversized streaming response per soak must fail closed without unbounded buffering.
                if (hugeCalls === 0 && iteration === 2) {
                    const hugeBefore = rowsOf(handle, id).length;
                    const huge = startGeneration(handle, id, 'huge');
                    const hugeResponse = await huge.request;
                    assert.equal(hugeResponse.status, 200);
                    await hugeResponse.body?.cancel?.();
                    work.huge++;
                    await until(() => readJob(users[handle], chatFile(handle, id))?.state === 'failed', 6000, 12);
                    const record = readJob(users[handle], chatFile(handle, id));
                    assert.equal(record.phase, 'unknown');
                    assert.equal(rowsOf(handle, id).length, hugeBefore);
                    if (await reviewIfNeeded(handle, id)) work.reviews++;
                }
            }
            // Periodic task-list ownership/isolation check.
            if (Date.now() - lastTasksCheck > 1500) {
                lastTasksCheck = Date.now();
                for (const name of accounts) {
                    const first = await listTasks(name, 0);
                    const second = await listTasks(name, 1);
                    assert.ok(first.tasks.length <= 30);
                    const names = new Set();
                    for (const row of [...first.tasks, ...second.tasks]) {
                        assert.equal(row.avatar, 'Card.png');
                        assert.ok(/^c\d+$/.test(row.file) && Number(row.file.slice(1)) < chatCount[name], `foreign task ${name}:${row.file}`);
                        names.add(row.file);
                    }
                    for (const row of second.tasks) assert.ok(!first.tasks.some(one => one.file === row.file));
                }
            }
            if (Date.now() >= nextSample) {
                const entry = sample('loop');
                assert.ok(entry.rssMB < 700, `rss bound ${entry.rssMB}`);
                assert.ok(entry.runtimeSize <= 40, `runtime bound ${entry.runtimeSize}`);
                assert.ok((entry.counts.Timeout ?? 0) <= (baseline.counts.Timeout ?? 0) + 90, `timer bound ${JSON.stringify(entry.counts)}`);
                nextSample += 4000;
            }
            await sleep(1);
        }
        // Fill coverage so the paged task list can be compared against disk truth.
        for (let i = 0; i < chatCount.a; i++) {
            const id = 'c' + i;
            if (!readJob(users.a, chatFile('a', id))) await runToSave('a', id, 'ok');
        }
        sample('drained');
        // Paged task list matches the durable record set for the largest account.
        const withRecords = chatCountArray('a').filter(id => readJob(users.a, chatFile('a', id))).length;
        const pageA = await listTasks('a', 0);
        const pageA2 = await listTasks('a', 1);
        const union = new Set([...pageA.tasks, ...pageA2.tasks].map(row => row.file));
        assert.equal(union.size, withRecords);
        assert.ok(union.size > 30, `pagination coverage ${union.size}`);
        assert.equal(pageA.tasks.length, 30);
        assert.equal(pageA.more, true);
        assert.ok(pageA2.tasks.length > 0);
        assert.equal(pageA.more, union.size > 30);
        // End-of-run teardown: drain and roll back runtime, verify disk receipts are terminal and clean.
        await until(() => runtime.size() === 0, 8000);
        control.pause();
        assert.equal(control.rollback(), true);
        assert.equal(runtime.size(), 0);
        runtime = undefined;
        server.closeAllConnections();
        await once(server.close(), 'close');
        provider.closeAllConnections();
        await once(provider.close(), 'close');
        await sleep(150);
        const final = sample('final');
        assert.ok(final.heapMB < baseline.heapMB + 40, `heap retained ${baseline.heapMB} -> ${final.heapMB}`);
        assert.ok((final.counts.TCPSocketWrap ?? 0) <= 12, `sockets left ${JSON.stringify(final.counts)}`);

        let jobRecords = 0;
        let effectReceipts = 0;
        const locks = [];
        const leftover = [];
        for (const handle of accounts) {
            for (const dirName of ['.background-jobs', '.background-effects']) {
                const dir = path.join(root, handle, dirName);
                if (!fs.existsSync(dir)) continue;
                for (const name of fs.readdirSync(dir)) {
                    const full = path.join(dir, name);
                    if (/\.lock|\.reclaim/.test(name)) {
                        locks.push(`${handle}/${dirName}/${name}`);
                        continue;
                    }
                    if (!/^[a-f0-9]{64}\.json$/.test(name)) {
                        leftover.push(`${handle}/${dirName}/${name}`);
                        continue;
                    }
                    const raw = fs.readFileSync(full, 'utf8');
                    const data = JSON.parse(raw);
                    if (dirName === '.background-jobs') {
                        jobRecords++;
                        const terminal = ['saved', 'failed', 'cancelled'].includes(data.state) || data.reviewed === true
                            || data.phase === 'pending';
                        if (!terminal) leftover.push(`${handle}/job:${data.state}/${data.phase}`);
                    } else {
                        effectReceipts++;
                        for (const [op, task] of Object.entries(data.tasks ?? {})) {
                            if (['reserved', 'running'].includes(task.state)) leftover.push(`${handle}/effect:${op}:${task.state}`);
                        }
                        if (/synthetic-question|synthetic-answer/.test(raw)) leftover.push(`${handle}/effect-content`);
                    }
                }
            }
        }
        assert.deepEqual(locks, []);
        assert.deepEqual(leftover, []);
        assert.ok(jobRecords > 0 && effectReceipts > 0);
        assert.equal(hugeCalls, 1);
        assert.ok(work.cancelledQueued >= 1 && work.backpressure429 >= 1);
        assert.ok(work.pauseRollbacks >= 1 && work.sseCycles >= 1);
        assert.ok(work.cancelledRunning >= 1, `running cancellation ${work.cancelledRunning}`);
        assert.ok(previewMax === 500, `preview bound ${previewMax}`);

        const diag = {
            seconds: ((Date.now() - startTime) / 1000).toFixed(1), iterations: work.iterations, work,
            peakRssMB: Math.max(...metrics.map(m => m.rssMB)), peakHeapMB: Math.max(...metrics.map(m => m.heapMB)),
            baseline, final: { rssMB: final.rssMB, heapMB: final.heapMB, counts: final.counts },
            samples: metrics.length, previewMax, jobRecords, effectReceipts, locks: locks.length, leftover: leftover.length,
        };
        t.diagnostic(JSON.stringify(diag));
    } finally {
        for (const entry of held) if (!entry.res.destroyed) entry.res.destroy();
        held.length = 0;
    }
});
