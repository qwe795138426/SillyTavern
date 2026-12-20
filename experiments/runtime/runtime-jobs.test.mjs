import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { effectInput } from '../../public/scripts/util/background-effect-input.js';
import { chatFileVersion } from '../../src/background-generation.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const api = '/api/background-generation';
const rows = [{ chat_metadata:{ integrity:'test' } }, { name:'Card', is_user:false, mes:'first', swipe_id:0, swipes:['first', 'other'] },
    { name:'U', mes:'hello', is_user:true, send_date:'now' }];
const encoded = data => data.map(row => JSON.stringify(row)).join('\n');
async function until(fn) {
    for (let i = 0; i < 150; i++) {
        const result = await fn();
        if (result) return result;
        await sleep(12);
    }
    assert.fail('Condition timed out');
}

async function fixture(t, fault = '') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-jobs-'));
    const calls = [];
    const provider = createServer((req, res) => calls.push(res));
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    let url, child;
    const file = (id, account = 'one') => path.join(root, account, 'chats', 'Card', id + '.jsonl');
    for (const account of ['one', 'two']) {
        fs.mkdirSync(path.dirname(file('test', account)), { recursive:true });
        for (const id of ['test', 'q', 'b', 'c', 'd']) fs.writeFileSync(file(id, account), encoded(rows));
    }
    async function stop() {
        if (!child || child.exitCode !== null || child.signalCode) return;
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
    }
    t.after(async () => {
        await stop();
        provider.closeAllConnections();
        provider.close();
        fs.rmSync(root, { recursive:true, force:true });
    });
    async function boot(mode = '') {
        await stop();
        child = fork(new URL('./runtime-child.mjs', import.meta.url), [root, String(provider.address().port), mode], { execArgv:[] });
        const [port] = await once(child, 'message', { signal:AbortSignal.timeout(8000) });
        url = `http://127.0.0.1:${port}`;
    }
    await boot(fault);
    const control = async action => {
        child.send(action);
        return (await once(child, 'message', { signal:AbortSignal.timeout(3000) }))[0];
    };
    const meta = (id = 'test', account = 'one') => ({ id, avatar:'Card.png', file:id, api:'mock', name:'Card', count:2, date:'now', integrity:'test',
        promptHash:digest('hello'), version:chatFileVersion(file(id, account)), runtime:1, turn:digest(effectInput(rows.slice(1), 'test')), effects:['anima.status'] });
    const post = (route, body, account = 'one', headers = {}, signal) => fetch(url + route, { method:'POST', signal,
        headers:{ account, 'Content-Type':'application/json', ...headers }, body:JSON.stringify(body) });
    const start = (m = meta(), account, signal) => post('/generate', {}, account, { 'X-ST-Background':encodeURIComponent(JSON.stringify(m)) }, signal);
    const status = async (id = 'test', action = 'status', account) => (await post(api, { ...meta(id), action }, account)).json();
    const state = async (id, value) => until(async () => { const s = await status(id); return s.state === value && s; });
    const answer = index => calls[index].end(JSON.stringify({ choices:[{ message:{ content:'reply' } }] }));
    const tasks = async () => (await (await post(api + '/tasks', { action:'list' })).json()).tasks;
    const save = (m, chat) => post('/api/chats/save', { avatar_url:m.avatar, file_name:m.file, version:m.version, chat });
    return { file, calls, start, post, status, state, meta, answer, tasks, save, control, boot, exit:() => once(child, 'exit'),
        read: id => fs.readFileSync(file(id), 'utf8').split('\n').map(line => JSON.parse(line)) };
}

test('queue, two accounts, stale tab, cancellation, provider detach, in-flight save and rollback', { timeout:20000 }, async t => {
    const f = await fixture(t);
    const first = f.start();
    await until(() => f.calls.length === 1);
    assert.equal((await f.start()).status, 409);
    assert.equal((await f.start(f.meta(), 'two')).status, 409);
    const second = f.start(f.meta('test', 'two'), 'two');
    await until(() => f.calls.length === 2);
    const controller = new AbortController();
    const disconnected = f.start(f.meta('q'), 'one', controller.signal).catch(err => err.name);
    await f.state('q', 'queued');
    controller.abort();
    assert.equal(await disconnected, 'AbortError');
    await f.state('q', 'cancelled');
    const pending = f.start(f.meta('b'));
    await until(async () => (await f.status('b')).phase === 'pending');
    const queued = f.start(f.meta('c'));
    await until(async () => (await f.status('c')).phase === 'pending');
    assert.equal((await f.start(f.meta('d'))).status, 429);
    const cancelKey = (await f.tasks()).find(row => row.file === 'c').generation.cancelKey;
    assert.ok(cancelKey);
    assert.equal((await f.post(api + '/tasks', { action:'cancel', cancelKey }, 'two')).status, 409);
    assert.equal((await f.post(api + '/tasks', { action:'cancel', cancelKey })).status, 200);
    assert.equal((await queued).status, 409);
    const changed = structuredClone(rows);
    changed[1].swipe_id = 1;
    changed[1].mes = 'other';
    const old = f.meta('b');
    const saveTime = performance.now();
    assert.equal((await f.save(old, changed)).status, 200);
    t.diagnostic(`Save while provider held: ${(performance.now() - saveTime).toFixed(2)} ms`);
    assert.equal((await f.save(old, rows)).status, 409);
    f.answer(0);
    assert.equal((await first).status, 200);
    assert.equal((await pending).status, 409);
    assert.equal((await f.status('test')).phase, 'result');
    assert.equal(f.read('b')[1].swipe_id, 1);
    assert.equal(f.calls.length, 2);
    await f.status('test', 'detach');
    await f.state('test', 'saved');
    assert.equal(f.read('test').length, 4);
    assert.equal(f.read('test').at(-1).mes, 'reply');
    assert.equal((await f.start({ ...f.meta('b'), id:'wrong-swipe' })).status, 409);
    const committed = f.read('test');
    const effect = (action, token) => f.post(api + '/effects', { ...f.meta(), op:'anima.status', action, token,
        reply:digest(effectInput(committed.slice(1), committed[0].chat_metadata.integrity)) }).then(res => res.json());
    const lease = await effect('claim');
    assert.equal(lease.state, 'reserved');
    assert.equal((await effect('start', lease.token)).state, 'running');
    await f.control('pause');
    assert.equal(await f.control('rollback'), false);
    assert.equal((await f.start({ ...f.meta('d'), id:'paused' })).status, 503);
    assert.equal((await f.post(api + '/effects', { ...f.meta(), action:'claim', op:'anima.status' })).status, 503);
    f.answer(1);
    assert.equal((await second).status, 200);
    await f.status('test', 'detach', 'two');
    await until(async () => (await f.status('test', 'status', 'two')).state === 'saved');
    assert.equal(await f.control('rollback'), false);
    assert.equal((await effect('done', lease.token)).state, 'done');
    assert.equal(await f.control('rollback'), true);
    assert.equal((await effect('claim')).state, 'done');
    assert.equal((await f.status()).phase, 'done');
    const legacy = f.start({ ...f.meta('q'), runtime:undefined, id:'legacy' });
    await until(() => f.calls.length === 3);
    f.answer(2);
    assert.equal((await legacy).status, 200);
    assert.equal(f.calls.length, 3);
});

test('disconnect after dispatch saves exactly once, then rejects late writes and duplicate requests', async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const m = f.meta();
    const active = f.start(m, 'one', controller.signal).catch(err => err.name);
    await until(() => f.calls.length === 1);
    controller.abort();
    assert.equal(await active, 'AbortError');
    f.answer(0);
    assert.equal((await f.state('test', 'saved')).phase, 'done');
    assert.equal((await f.start(m)).status, 409);
    assert.equal((await f.save(m, rows)).status, 409);
    assert.equal(f.read('test').length, 4);
    assert.equal(f.calls.length, 1);
});

test('a byte-identical file replacement after dispatch rejects automatic commit, Stop rejects late foreground saves', async t => {
    const f = await fixture(t);
    const active = f.start();
    await until(() => f.calls.length === 1);
    const original = f.file('test');
    fs.writeFileSync(original + '.next', encoded(rows));
    fs.renameSync(original + '.next', original);
    f.answer(0);
    await active;
    await f.status('test', 'detach');
    assert.equal((await f.state('test', 'conflict')).phase, 'conflict');
    assert.deepEqual(f.read('test'), rows);
    const m = f.meta('q');
    const stop = f.start(m).catch(() => null);
    await until(() => f.calls.length === 2);
    assert.equal((await f.status('q', 'cancel')).phase, 'unknown');
    f.answer(1);
    await stop;
    const late = [...rows, { mes:'late', extra:{ background_id:m.id } }];
    assert.equal((await f.save(m, late)).status, 409);
    assert.deepEqual(f.read('q'), rows);
    assert.equal(f.calls.length, 2);
});

test('restart after acceptance and before queued dispatch preserves unknown and requires owner review even on fallback', { timeout:20000 }, async t => {
    const f = await fixture(t);
    const active = f.start().catch(() => null);
    await until(() => f.calls.length === 1);
    const queued = f.start(f.meta('q')).catch(() => null);
    await until(async () => (await f.status('q')).phase === 'pending');
    assert.equal((await f.status()).phase, 'sent');
    await f.boot();
    await Promise.all([active, queued]);
    assert.equal((await f.status()).phase, 'unknown');
    assert.equal((await f.status('q')).phase, 'pending');
    await f.boot();
    assert.equal((await f.start()).status, 409);
    assert.equal((await f.start({ ...f.meta(), runtime:undefined, id:'new' })).status, 409);
    const { reviewKey } = (await f.tasks()).find(row => row.file === 'test').generation;
    assert.ok(reviewKey);
    const confirm = { ...f.meta(), action:'review', reviewKey };
    assert.equal((await f.post(api + '/tasks', confirm, 'two')).status, 409);
    assert.equal((await f.post(api + '/tasks', confirm)).status, 200);
    assert.equal((await f.post(api + '/tasks', confirm)).status, 409);
    assert.equal((await f.start()).status, 409);
    assert.deepEqual(f.read('test'), rows);
    assert.equal(f.calls.length, 1);
});

test('restart with result but before commit never regenerates or guesses the missing text', { timeout:15000 }, async t => {
    const f = await fixture(t);
    const request = f.start();
    await until(() => f.calls.length === 1);
    f.answer(0);
    assert.equal((await request).status, 200);
    assert.equal((await f.state('test', 'ready')).phase, 'result');
    await f.boot();
    const record = await f.status();
    assert.equal(record.state, 'interrupted');
    assert.equal(record.phase, 'result');
    assert.deepEqual(f.read('test'), rows);
    assert.equal((await f.start()).status, 409);
    assert.equal(f.calls.length, 1);
});

for (const fault of ['after-jsonl', 'before-jsonl', 'receipt-failure']) {
    test(`reconcile ${fault}, no automatic retry, one provider request`, { timeout:20000 }, async t => {
        const f = await fixture(t, fault);
        const active = f.start();
        await until(() => f.calls.length === 1);
        f.answer(0);
        await active;
        const exited = f.exit();
        await f.status('test', 'detach');
        if (fault === 'receipt-failure') await f.state('test', 'saved');
        else assert.equal((await exited)[0], fault === 'after-jsonl' ? 73 : 72);
        await f.boot();
        await f.boot();
        const result = await f.status();
        if (fault === 'before-jsonl') {
            assert.equal(result.phase, 'conflict');
            assert.deepEqual(f.read('test'), rows);
        } else {
            assert.equal(result.phase, 'done');
            assert.equal(result.replyVersion, chatFileVersion(f.file('test')));
            assert.deepEqual(f.read('test').slice(3).map(row => row.mes), ['reply']);
            const chat = f.read('test');
            const rpc = (action, token) => f.post(api + '/effects', { ...f.meta(), op:'anima.status', action, token,
                reply:digest(effectInput(chat.slice(1), chat[0].chat_metadata.integrity)) }).then(res => res.json());
            const claim = await rpc('claim');
            assert.equal(claim.state, 'reserved');
            assert.equal((await rpc('start', claim.token)).state, 'running');
            assert.equal((await rpc('done', claim.token)).state, 'done');
            assert.equal((await rpc('claim')).state, 'done');
        }
        assert.equal((await f.start()).status, 409);
        assert.equal(f.calls.length, 1);
    });
}
