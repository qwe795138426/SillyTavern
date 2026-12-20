// node --test experiments/runtime/persistence.test.mjs (isolated source copy)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { effectInput } from '../../public/scripts/util/background-effect-input.js';
import { chatFileVersion } from '../../src/background-generation.js';
import { recordEffects, updateEffect } from '../../src/background-effects.js';
import { checkpointJob, confirmReview, jobLocation, markDispatched, prepareJobCommit, readJob, reconcileJobs, reviewKey, trackJob } from '../../src/background-jobs.js';
import { withRecordLock, writeAtomicRecord } from '../../src/background-store.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const api = '/api/background-generation';

function account(root, handle = 'one') {
    const base = path.join(root, handle);
    return { profile: { handle }, directories: { root: base, chats: path.join(base, 'chats'), backups: base } };
}

function chatFixture(root, rows) {
    const file = path.join(root, 'one', 'chats', 'Card', 'test.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    return file;
}

function jobMeta(file, overrides = {}) {
    return { avatar: 'Card.png', file: 'test', api: 'mock', name: 'Card', count: 2, date: 'today', integrity: 'test',
        promptHash: digest('question'), version: chatFileVersion(file), effects: ['anima.status'], ...overrides };
}

function collect(child) {
    const messages = [];
    const waiters = [];
    child.on('message', message => {
        messages.push(message);
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].predicate(message)) {
                const [{ resolve }] = waiters.splice(i, 1);
                resolve(message);
            }
        }
    });
    const waitFor = (predicate, ms = 8000) => {
        const found = messages.find(predicate);
        if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out waiting for child message')), ms);
            waiters.push({ predicate, resolve: message => { clearTimeout(timer); resolve(message); } });
        });
    };
    return { messages, waitFor };
}

function worker(children, ...args) {
    const child = fork(new URL('../../tests/fixtures/persistence-child.mjs', import.meta.url), args, { execArgv: [] });
    children.push(child);
    return { child, inbox: collect(child) };
}

async function bootServer(root, providerPort, barrier = '', fault = '') {
    const child = fork(new URL('../../tests/fixtures/persistence-child.mjs', import.meta.url),
        ['server', root, String(providerPort), barrier, fault], { execArgv: [] });
    const inbox = collect(child);
    const listening = await inbox.waitFor(message => message?.type === 'listening');
    return { child, inbox, protocol: listening.protocol, url: `http://127.0.0.1:${listening.port}` };
}

async function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
}

async function providerServer(handle) {
    const server = createServer(handle);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
}

function cleanup(t, root, provider, children = []) {
    t.after(async () => {
        for (const child of children) await stopChild(child);
        provider?.closeAllConnections?.();
        provider?.close?.();
        fs.rmSync(root, { recursive: true, force: true });
    });
}

test('two processes cannot both claim and dispatch one background generation', { timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-dispatch-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'Card', is_user: false, mes: 'hello', swipe_id: 0, swipes: ['hello'] },
        { name: 'U', is_user: true, mes: 'question', send_date: 'today' }];
    const file = chatFixture(root, rows);
    let calls = 0;
    const provider = await providerServer((req, res) => {
        calls++;
        setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: 'reply' } }] })), 30);
    });
    const children = [];
    cleanup(t, root, provider, children);
    const barrier = path.join(root, 'dispatch-barrier');
    const a = await bootServer(root, provider.address().port, barrier);
    children.push(a.child);
    const b = await bootServer(root, provider.address().port, barrier);
    children.push(b.child);
    const meta = jobMeta(file);
    const start = (url, id) => fetch(url + '/generate', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ST-Background': encodeURIComponent(JSON.stringify({ ...meta, id })) }, body: '{}' });
    const first = start(a.url, 'first');
    const second = start(b.url, 'second');
    await Promise.all([a.inbox.waitFor(message => message?.type === 'read'), b.inbox.waitFor(message => message?.type === 'read')]);
    fs.writeFileSync(barrier + '.release', 'go');
    const responses = await Promise.all([first, second]);
    const statuses = responses.map(response => response.status).sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(calls, 1);
    const dir = path.join(root, 'one', '.background-jobs');
    const records = fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
        .map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    assert.equal(records.length, 1);
    assert.ok(['first', 'second'].includes(records[0].id));
});

test('two processes cannot obtain two reservations for the same effect claim', { timeout: 20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-claim-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: ['anima.status'] } });
    const barrier = path.join(root, 'claim-barrier');
    const children = [];
    cleanup(t, root, null, children);
    const spawn = () => {
        const child = fork(new URL('../../tests/fixtures/persistence-child.mjs', import.meta.url),
            ['effect-claim', path.join(root, 'one'), 'one', file, version, reply, barrier], { execArgv: [] });
        const inbox = collect(child);
        children.push(child);
        return { child, inbox };
    };
    const a = spawn();
    const b = spawn();
    // The loser must respond without reading protected data or waiting for
    // the owner to release it. A second reader is a mutual exclusion failure.
    const initial = await Promise.all([a, b].map(({ inbox }) => inbox.waitFor(message => ['read', 'done'].includes(message?.type))));
    assert.equal(initial.filter(message => message.type === 'read').length, 1);
    assert.equal(initial.find(message => message.type === 'done').result.state, 'busy');
    fs.writeFileSync(barrier + '.release', 'go');
    const results = await Promise.all([
        a.inbox.waitFor(message => message?.type === 'done'),
        b.inbox.waitFor(message => message?.type === 'done'),
    ]);
    const states = results.map(message => message.result.state).sort();
    assert.deepEqual(states, ['busy', 'reserved']);
    const winner = results.find(message => message.result.state === 'reserved').result;
    assert.ok(winner.token);
    const { token } = winner;
    assert.equal(updateEffect(user, file, version, { op: 'anima.status', action: 'start', version, reply, token }).state, 'running');
    const receipt = JSON.parse(fs.readFileSync(path.join(root, 'one', '.background-effects', fs.readdirSync(path.join(root, 'one', '.background-effects')).find(name => name.endsWith('.json'))), 'utf8'));
    assert.equal(receipt.tasks['anima.status'].state, 'running');
    assert.equal(receipt.tasks['anima.status'].token, token);
    assert.equal([a, b].flatMap(item => item.inbox.messages).filter(message => message.type === 'read').length, 1);
});

test('a stale process checkpoint cannot overwrite a newer durable job record', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-stale-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const children = [];
    cleanup(t, root, null, children);
    const oldJob = { user, file, meta: { avatar: 'Card.png', file: 'test', id: 'old', count: 1, promptHash: digest('question') } };
    const old = worker(children, 'late-checkpoint', JSON.stringify(oldJob));
    oldJob.record = (await old.inbox.waitFor(message => message.type === 'sent')).record;
    assert.equal(oldJob.record.phase, 'sent');
    await reconcileJobs(user, (u, meta) => path.join(u.directories.chats, meta.avatar.slice(0, -4), meta.file + '.jsonl'), () => 'v1');
    const reconciled = readJob(user, file);
    assert.equal(reconciled.phase, 'unknown');
    const key = reviewKey(user, file, reconciled);
    assert.ok(key);
    assert.equal(confirmReview(user, file, key), true);
    const nextJob = { user, file, meta: { avatar: 'Card.png', file: 'test', id: 'new', count: 1, promptHash: digest('question') } };
    trackJob(nextJob);
    markDispatched(nextJob);
    checkpointJob(nextJob, 'saved', 'v2');
    const current = readJob(user, file);
    assert.equal(current.id, 'new');
    assert.equal(current.state, 'saved');
    old.child.send('resume');
    assert.deepEqual(await old.inbox.waitFor(message => message.type === 'done'),
        { type: 'done', checkpoint: false, commitError: 'BACKGROUND_STALE' });
    assert.equal(checkpointJob(oldJob, 'failed'), false);
    const preserved = readJob(user, file);
    assert.equal(preserved.id, 'new');
    assert.equal(preserved.state, 'saved');
    assert.equal(preserved.version, 'v2');
});

test('a lock left by a crashed process is reclaimed without duplicating claims', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-lock-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: ['anima.status'] } });
    cleanup(t, root, null);
    const dead = spawn(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let pid = '';
    dead.stdout.on('data', chunk => { pid += chunk; });
    await once(dead, 'exit');
    const receipt = path.join(root, 'one', '.background-effects', digest(['one', path.resolve(file)]) + '.json');
    const lock = receipt + '.lock';
    fs.writeFileSync(lock, JSON.stringify({ pid: Number(pid), at: Date.now() }));
    const claim = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply });
    assert.equal(claim.state, 'reserved');
    assert.equal(fs.existsSync(lock), false);
});

test('unknown effect receipt is never re-reserved after expiry or reconnect', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-unknown-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: ['anima.status'] } });
    cleanup(t, root, null);
    const claim = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply });
    assert.equal(claim.state, 'reserved');
    assert.equal(updateEffect(user, file, version, { op: 'anima.status', action: 'start', version, reply, token: claim.token }).state, 'running');
    const realNow = Date.now;
    Date.now = () => realNow() + 301000;
    try {
        const expired = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply });
        assert.equal(expired.state, 'unknown');
        const replay = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply });
        assert.equal(replay.state, 'unknown');
        assert.equal(replay.token, undefined);
    } finally {
        Date.now = realNow;
    }
    const dir = path.join(root, 'one', '.background-effects');
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json'))), 'utf8'));
    assert.equal(receipt.tasks['anima.status'].state, 'unknown');
    assert.doesNotMatch(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json'))), 'utf8'), /question|answer/);
});

test('crash after sent blocks a new generation until explicit review', { timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-crash-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'Card', is_user: false, mes: 'hello', swipe_id: 0, swipes: ['hello'] },
        { name: 'U', is_user: true, mes: 'question', send_date: 'today' }];
    const file = chatFixture(root, rows);
    let calls = 0;
    const held = [];
    const provider = await providerServer((req, res) => {
        calls++;
        if (calls === 1) held.push(res);
        else res.end(JSON.stringify({ choices: [{ message: { content: 'reply' } }] }));
    });
    const children = [];
    cleanup(t, root, provider, children);
    const meta = jobMeta(file);
    const start = (url, id = 'crash') => fetch(url + '/generate', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ST-Background': encodeURIComponent(JSON.stringify({ ...meta, id })) }, body: '{}' });
    const first = await bootServer(root, provider.address().port);
    children.push(first.child);
    void start(first.url).catch(() => null);
    for (let i = 0; i < 200 && calls < 1; i++) await sleep(10);
    assert.equal(calls, 1);
    const user = account(root);
    for (let i = 0; i < 200; i++) {
        const record = readJob(user, file);
        if (record?.phase === 'sent') break;
        await sleep(10);
    }
    assert.equal(readJob(user, file).phase, 'sent');
    await stopChild(first.child);
    const second = await bootServer(root, provider.address().port);
    children.push(second.child);
    await sleep(100);
    const denied = await fetch(second.url + '/generate', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ST-Background': encodeURIComponent(JSON.stringify({ ...meta, id: 'retry' })) }, body: '{}' });
    assert.equal(denied.status, 409);
    assert.equal(calls, 1);
    const list = await (await fetch(second.url + api + '/tasks', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'list' }) })).json();
    const generation = list.tasks.find(row => row.file === 'test').generation;
    assert.equal(generation.phase, 'unknown');
    assert.ok(generation.reviewKey);
    const confirmed = await fetch(second.url + api + '/tasks', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...meta, action: 'review', reviewKey: generation.reviewKey }) });
    assert.equal(confirmed.status, 200);
    const allowed = await start(second.url, 'after-review');
    assert.equal(allowed.status, 200);
    assert.equal(calls, 2);
    for (const response of held) response.destroy();
});

test('a live owner with an old mtime fails contenders immediately without delaying the event loop', { timeout: 20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-timeout-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: ['anima.status'] } });
    const children = [];
    cleanup(t, root, null, children);
    const dir = path.join(root, 'one', '.background-effects');
    const target = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
    const barrier = path.join(root, 'hold-barrier');
    const child = fork(new URL('../../tests/fixtures/persistence-child.mjs', import.meta.url),
        ['hold-lock', target, barrier], { execArgv: [] });
    const inbox = collect(child);
    children.push(child);
    await inbox.waitFor(message => message?.type === 'locked');
    const lock = target + '.lock';
    const [marker] = fs.readdirSync(lock);
    assert.ok(marker.startsWith(`${child.pid}.`));
    const past = new Date(Date.now() - 11000);
    fs.utimesSync(lock, past, past);
    fs.utimesSync(path.join(lock, marker), past, past);
    const started = performance.now();
    const timer = sleep(10).then(() => performance.now() - started);
    const rpc = action => updateEffect(user, file, version, { op: 'anima.status', action, version, reply }, undefined, true);
    const busy = error => error.code === 'BACKGROUND_LOCK_BUSY' && /Background record lock unavailable/.test(error.message);
    for (let i = 0; i < 32; i++) assert.throws(() => withRecordLock(target, () => assert.fail('live lock stolen')), busy);
    assert.deepEqual(rpc('claim'), { state: 'busy', retryAfter: 1000 });
    assert.throws(() => rpc('start'), busy);
    assert.equal(rpc('dispatch').state, 'unavailable');
    const elapsed = performance.now() - started;
    const fired = await timer;
    t.diagnostic(`35 contested operations: ${elapsed.toFixed(2)} ms; 10 ms timer fired at ${fired.toFixed(2)} ms`);
    assert.ok(elapsed < 300 && fired < 300, `blocked for ${elapsed} / ${fired} ms`);
    assert.deepEqual(fs.readdirSync(lock), [marker]);
    const held = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.deepEqual(held.tasks, {});
    fs.writeFileSync(barrier + '.release', 'go');
    await inbox.waitFor(message => message?.type === 'done');
    const claim = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply });
    assert.equal(claim.state, 'reserved');
});

for (const legacy of [false, true]) test(`delayed dead-lock observation cannot displace another owner: ${legacy ? 'legacy file' : 'killed holder'}`, { timeout: 20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-reclaim-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: ['anima.status'] } });
    const children = [];
    cleanup(t, root, null, children);
    const dir = path.join(root, 'one', '.background-effects');
    const receiptPath = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
    const lock = receiptPath + '.lock';
    if (legacy) {
        const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
        await once(dead, 'exit');
        fs.writeFileSync(lock, JSON.stringify({ pid: dead.pid, at: Date.now() }));
    } else {
        const holder = worker(children, 'hold-lock', receiptPath, path.join(root, 'killed'));
        await holder.inbox.waitFor(message => message.type === 'locked');
        await stopChild(holder.child);
        assert.ok(fs.readdirSync(lock)[0].startsWith(`${holder.child.pid}.`));
    }
    const spawnClaim = (pauseMode, barrier) => {
        const child = fork(new URL('../../tests/fixtures/persistence-child.mjs', import.meta.url),
            ['reclaim-race', path.join(root, 'one'), 'one', file, version, reply, barrier, pauseMode], { execArgv: [] });
        const inbox = collect(child);
        children.push(child);
        return inbox;
    };
    const barrierB = path.join(root, 'race-b');
    const barrierA = path.join(root, 'race-a');
    const b = spawnClaim('stale-lock', barrierB);
    await b.waitFor(message => message?.type === 'saw-stale');
    const a = spawnClaim('receipt', barrierA);
    await a.waitFor(message => message?.type === 'read');
    const owner = fs.readdirSync(lock);
    fs.writeFileSync(barrierB + '.release', 'go');
    const loser = await b.waitFor(message => message?.type === 'done', 1500);
    assert.equal(loser.result.state, 'busy');
    assert.deepEqual(fs.readdirSync(lock), owner);
    assert.throws(() => withRecordLock(receiptPath, () => assert.fail('third entrant')), { code: 'BACKGROUND_LOCK_BUSY' });
    fs.writeFileSync(barrierA + '.release', 'go');
    const results = await Promise.all([
        b.waitFor(message => message?.type === 'done'),
        a.waitFor(message => message?.type === 'done'),
    ]);
    const states = results.map(message => message.result.state).sort();
    assert.deepEqual(states, ['busy', 'reserved']);
    const winner = results.find(message => message.result.state === 'reserved').result;
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.tasks['anima.status'].token, winner.token);
    assert.equal(receipt.tasks['anima.status'].state, 'reserved');
});

test('expired reservation loses its token; contention never grants status dispatch or extends a lease', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-lease-'));
    cleanup(t, root, null);
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question' },
        { name: 'Card', mes: 'answer', extra: { background_id: 'job' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    const version = chatFileVersion(file);
    const reply = digest(effectInput(rows.slice(1), 'test'));
    const target = path.join(user.directories.root, '.background-effects', digest(['one', path.resolve(file)]) + '.json');
    const op = 'anima.status';
    recordEffects(user, file, rows, null, version, { meta: { id: 'job', count: 1, effects: [op] } });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const leases = [];
    const rpc = (action, token, phase) => updateEffect(user, file, version, { op, action, version, reply, token, phase },
        (owner, expires) => leases.push({ owner, expires }), action === 'dispatch');
    const old = rpc('claim');
    assert.equal(old.until, now + 60000);
    assert.equal(rpc('claim').state, 'busy');
    now = old.until;
    const next = rpc('claim');
    assert.equal(next.state, 'reserved');
    assert.notEqual(old.token, next.token);
    assert.equal(rpc('start', old.token).state, 'stale');
    assert.equal(rpc('progress', next.token, 'queue').state, 'reserved');
    assert.equal(rpc('start', next.token).state, 'running');
    const before = fs.readFileSync(target, 'utf8');
    const count = leases.length;
    let upstream = 0;
    const consume = token => { if (rpc('dispatch', token).state === 'running') upstream++; };
    withRecordLock(target, () => consume(next.token));
    assert.equal(upstream, 0);
    assert.equal(leases.length, count);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    consume(old.token);
    consume(next.token);
    consume(next.token);
    assert.equal(upstream, 1);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).tasks[op].sent, true);
    assert.deepEqual(leases.at(-1), { owner: next.token, expires: now + 300000 });
    now += 300001;
    assert.equal(rpc('claim').state, 'unknown');
    consume(next.token);
    assert.equal(upstream, 1);
});

test('legacy live PID and malformed ownership stay closed even beyond the old age limit', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-legacy-'));
    cleanup(t, root, null);
    const file = path.join(root, 'record.json');
    const lock = file + '.lock';
    const past = new Date(Date.now() - 20000);
    for (const text of [JSON.stringify({ pid: process.pid, token: 'live' }), '{', '{"pid":-1}']) {
        fs.writeFileSync(lock, text);
        fs.utimesSync(lock, past, past);
        assert.throws(() => withRecordLock(file, () => assert.fail('unknown owner was evicted')), { code: 'BACKGROUND_LOCK_BUSY' });
        assert.equal(fs.readFileSync(lock, 'utf8'), text);
    }
    fs.writeFileSync(lock, '');
    assert.throws(() => withRecordLock(file, () => assert.fail('creator lost lock')), { code: 'BACKGROUND_LOCK_BUSY' });
    fs.utimesSync(lock, past, past);
    assert.equal(withRecordLock(file, () => 'recovered'), 'recovered');
    assert.equal(fs.existsSync(lock), false);
});

test('four independent writers publish 100 complete revisions with no overlapping critical section', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-counter-'));
    const target = path.join(root, 'counter.json');
    const children = [];
    cleanup(t, root, null, children);
    writeAtomicRecord(target, { revision: 0, writers: [] });
    const writers = Array.from({ length: 4 }, () => worker(children, 'increment', target));
    await Promise.all(writers.map(({ inbox }) => inbox.waitFor(message => message.type === 'ready')));
    const read = () => {
        const record = JSON.parse(fs.readFileSync(target, 'utf8'));
        assert.equal(record.revision, record.writers.length);
        return record;
    };
    const samples = [];
    for (const { child } of writers) child.send('go');
    const sampling = setInterval(() => samples.push(read().revision), 1);
    let results;
    try {
        results = await Promise.all(writers.map(({ inbox }) => inbox.waitFor(message => message.type === 'done')));
    } finally {
        clearInterval(sampling);
    }
    const record = read();
    assert.equal(record.revision, 100);
    assert.ok(samples.length > 0 && samples.every((value, index) => !index || value >= samples[index - 1]));
    for (const { child } of writers) assert.equal(record.writers.filter(pid => pid === child.pid).length, 25);
    assert.deepEqual(fs.readdirSync(root), ['counter.json']);
    t.diagnostic(`${samples.length} concurrent reads; ${results.reduce((sum, value) => sum + value.busy, 0)} busy attempts`);
});

for (const fault of ['before-sent', 'after-sent']) test(`contention and ${fault} prevent any provider call`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-barrier-'));
    const file = chatFixture(root, [{ chat_metadata: { integrity: 'test' } }, { name: 'Card', mes: 'hello' },
        { name: 'U', is_user: true, mes: 'question', send_date: 'today' }]);
    const user = account(root);
    const target = jobLocation(user, file);
    let calls = 0;
    const provider = await providerServer((_req, res) => { calls++; res.end('{}'); });
    const children = [];
    cleanup(t, root, provider, children);
    const server = await bootServer(root, provider.address().port, '', fault);
    children.push(server.child);
    const hold = worker(children, 'hold-lock', target, path.join(root, 'hold'));
    await hold.inbox.waitFor(message => message.type === 'locked');
    const start = (horde = false) => {
        const meta = jobMeta(file, { id: randomUUID(), protocol: server.protocol, time: Date.now(), mode: 'chat' });
        const key = horde ? 'X-ST-Generation' : 'X-ST-Background';
        return fetch(server.url + (horde ? '/generate-text' : '/generate'), { method: 'POST',
            headers: { 'Content-Type': 'application/json', [key]: encodeURIComponent(JSON.stringify(meta)) }, body: '{}' });
    };
    for (const horde of [false, true]) {
        const denied = await start(horde);
        assert.equal(denied.status, 409);
        assert.equal((await denied.json()).error.code, 'generation_busy');
        assert.equal(readJob(user, file), undefined);
    }
    await stopChild(hold.child);
    assert.equal((await start()).status, 503);
    const receipt = readJob(user, file);
    assert.equal(receipt.revision, 2);
    if (fault === 'after-sent') {
        assert.equal(receipt.phase, 'sent');
        assert.equal((await start()).status, 409);
        assert.equal((await start(true)).status, 409);
        assert.deepEqual(readJob(user, file), receipt);
    } else {
        assert.equal(receipt.state, 'failed');
        assert.equal(receipt.phase, 'pending');
    }
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
});

test('startup reconcile never overwrites a newer durable job record or writes its effects receipt', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-reconcile-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' },
        { name: 'Card', is_user: false, mes: 'answer', extra: { background_id: 'old' } }];
    const file = chatFixture(root, rows);
    const user = account(root);
    cleanup(t, root, null);
    const meta = { avatar: 'Card.png', file: 'test', api: 'mock', name: 'Card', count: 1, date: 'today', integrity: 'test',
        promptHash: digest('question'), version: chatFileVersion(file), effects: ['anima.status'] };
    const oldJob = { user, file, meta: { ...meta, id: 'old' } };
    trackJob(oldJob);
    markDispatched(oldJob);
    prepareJobCommit(oldJob, fs.readFileSync(file, 'utf8'));
    assert.equal(readJob(user, file).state, 'saving');
    const version = chatFileVersion(file);
    const originalReadFile = fs.promises.readFile;
    let injected = false;
    fs.promises.readFile = async function (name, ...rest) {
        const result = await originalReadFile.call(this, name, ...rest);
        if (!injected && typeof name === 'string' && path.resolve(name) === path.resolve(file)) {
            injected = true;
            // Simulate another live process completing the save and starting a new job.
            checkpointJob(oldJob, 'saved', version);
            const nextJob = { user, file, meta: { ...meta, id: 'next' } };
            trackJob(nextJob);
            markDispatched(nextJob);
        }
        return result;
    };
    try {
        await reconcileJobs(user, (u, record) => path.join(u.directories.chats, record.avatar.slice(0, -4), record.file + '.jsonl'), () => version);
    } finally {
        fs.promises.readFile = originalReadFile;
    }
    assert.equal(injected, true);
    const current = readJob(user, file);
    assert.equal(current.id, 'next');
    assert.equal(current.state, 'running');
    assert.equal(current.phase, 'sent');
    const effectsDir = path.join(root, 'one', '.background-effects');
    assert.equal(fs.existsSync(effectsDir), false);
});

test('a stale prepareJobCommit fails closed before the chat save can proceed', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persist-prepare-'));
    const rows = [{ chat_metadata: { integrity: 'test' } }, { name: 'U', is_user: true, mes: 'question', send_date: 'today' }];
    const file = chatFixture(root, rows);
    const user = account(root);
    cleanup(t, root, null);
    const meta = { avatar: 'Card.png', file: 'test', api: 'mock', name: 'Card', count: 1, date: 'today', integrity: 'test',
        promptHash: digest('question'), version: chatFileVersion(file), effects: ['anima.status'] };
    const oldJob = { user, file, meta: { ...meta, id: 'old' } };
    trackJob(oldJob);
    markDispatched(oldJob);
    await reconcileJobs(user, (u, record) => path.join(u.directories.chats, record.avatar.slice(0, -4), record.file + '.jsonl'), () => 'v1');
    // A new generation replaces the interrupted record after explicit review.
    const key = reviewKey(user, file, readJob(user, file));
    assert.ok(key);
    assert.equal(confirmReview(user, file, key), true);
    const nextJob = { user, file, meta: { ...meta, id: 'next' } };
    trackJob(nextJob);
    markDispatched(nextJob);
    const chatBefore = fs.readFileSync(file, 'utf8');
    const recordBefore = readJob(user, file);
    assert.throws(() => prepareJobCommit(oldJob, chatBefore), error => error.code === 'BACKGROUND_STALE');
    assert.deepEqual(readJob(user, file), recordBefore);
    assert.equal(fs.readFileSync(file, 'utf8'), chatBefore);
});
