// node --test tests/background-generation.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import { backgroundRouter, chatFileVersion, decodeBackgroundReply, prepareForegroundSave, withBackgroundGeneration } from '../src/background-generation.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
const { router: chats, trySaveChat } = await import('../src/endpoints/chats.js');
const { forwardFetchResponse } = await import('../src/util.js');

async function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-async-'));
    const file = path.join(dir, '角色', '问答.jsonl');
    const meta = { avatar: '角色.png', file: '问答', count: 1, integrity: 'abc', date: 'today', name: '角色', api: 'custom', id: 'job1' };
    const history = [{ chat_metadata: { integrity: meta.integrity } }, { mes: 'Hi', send_date: meta.date, is_user: true }];
    meta.promptHash = createHash('sha256').update(JSON.stringify(history[1].mes)).digest('hex');
    const save = data => trySaveChat(data, file, false, 'a', '角色', dir, undefined, { version: chatFileVersion(file) ?? 'new' });
    await save(history);
    const app = express();
    app.use(express.json(), (req, res, next) => {
        req.user = { directories: { chats: dir, backups: dir }, profile: { handle: `${dir}:${req.get('account') ?? 'a'}` } };
        next();
    });
    let generate, calls = 0, cancelled = false;
    app.use('/api/chats', chats);
    app.use('/jobs', backgroundRouter);
    app.post('/generate', withBackgroundGeneration((req, res) => {
        calls++;
        req.socket.on('close', () => { cancelled = true; });
        generate = res;
        if (req.body.stream) res.write('data: {"choices":[{"delta":{"content":"一"}}]}\r\n\r\n');
        else res.json({ choices: [{ message: { content: '非流式' } }] });
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const start = (stream = true, m = meta) => fetch(url + '/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ST-Background': encodeURIComponent(JSON.stringify(m)) }, body: JSON.stringify({ stream }) });
    const status = async (action = 'status', account = 'a', id = meta.id) => (await fetch(url + '/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', account }, body: JSON.stringify({ ...meta, id, action }) })).json();
    const until = async state => {
        for (let i = 0; i < 100; i++) {
            const job = await status();
            if (job.state === state) return job;
            await wait(10);
        }
        assert.fail(`Expected ${state}, got ${(await status()).state}`);
    };
    const postSave = (chat, progressId) => fetch(url + '/api/chats/save', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar_url: meta.avatar, file_name: meta.file, chat, progressId, version: chatFileVersion(file) ?? 'new' }) });
    const tasks = async () => (await (await fetch(url + '/jobs/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'list' }) })).json()).tasks;
    const review = async () => {
        const [{ generation: { reviewKey } }] = await tasks();
        assert.ok(reviewKey);
        const response = await fetch(url + '/jobs/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...meta, action: 'review', reviewKey }) });
        assert.equal(response.status, 200);
    };
    return { file, start, meta, history, save, postSave, status, until, tasks, review, sink: () => generate, calls: () => calls, cancelled: () => cancelled,
        read: () => fs.readFileSync(file, 'utf8').split('\n').map(x => JSON.parse(x)),
        finish: () => generate.end('data: {"choices":[{"delta":{"content":"二🙂"}}]}\n\ndata: [DONE]\n\n') };
}

test('task list shows stream progress, suppresses conflict content and reports failure without response data', async t => {
    const f = await fixture(t);
    const stream = await f.start();
    const [active] = await f.tasks();
    assert.ok(active.generation.received > 0);
    assert.ok(active.generation.cancelKey);
    assert.doesNotMatch(JSON.stringify(active), /一|abc|job1|Hi|promptHash/);
    f.sink().end('event: error\ndata: {"error":"sensitive"}\n\n');
    await stream.text();
    const [failed] = await f.tasks();
    assert.equal(failed.generation.state, 'failed');
    assert.equal(failed.generation.reason, 'response');
    assert.equal(failed.generation.cancelKey, undefined);
    assert.doesNotMatch(JSON.stringify(failed), /sensitive/);
    await f.review();
    f.meta.id = 'job2';
    await (await f.start(false)).text();
    assert.equal((await f.tasks())[0].generation.cancelKey, undefined);
    await f.save([f.history[0], { ...f.history[1], mes: 'changed' }]);
    await f.status('detach');
    await f.until('conflict');
    const [conflict] = await f.tasks();
    assert.equal(conflict.generation.state, 'conflict');
    assert.doesNotMatch(JSON.stringify(conflict), /非流式|changed|cancelKey/);
    assert.equal((await f.status()).text, '非流式');
});

test('closing the client preserves the provider stream and appends once, protecting against stale saves', async t => {
    const f = await fixture(t);
    const response = await f.start();
    assert.equal(response.status, 200);
    assert.equal((await f.start()).status, 409);
    assert.equal(f.calls(), 1);
    assert.equal((await f.status('cancel', 'other')).state, 'none');
    await response.body.cancel();
    await wait(50);
    assert.equal(f.cancelled(), false);
    f.finish();
    await f.until('saved');
    await f.status('detach');
    const rows = f.read();
    assert.equal(rows.length, 3);
    assert.equal(rows[2].mes, '一二🙂');
    assert.equal(rows[2].swipes[0], rows[2].mes);
    assert.notEqual(rows[0].chat_metadata.integrity, f.meta.integrity);
    await assert.rejects(f.save(f.history), /integrity check failed/i);
});

test('an overlapping ordinary save cannot undo an atomic replacement during header validation', async t => {
    const f = await fixture(t);
    const newer = structuredClone(f.history);
    newer[1].mes = 'newer edit';
    const original = fs.createReadStream;
    t.mock.method(fs, 'createReadStream', function (file, options) {
        const stream = original(file, options);
        if (file === f.file) stream.once('open', () => {
            fs.writeFileSync(file + '.new', newer.map(m => JSON.stringify(m)).join('\n'));
            fs.renameSync(file + '.new', file);
        });
        return stream;
    });
    await assert.rejects(f.save(f.history), /integrity check failed/i);
    assert.deepEqual(f.read(), newer);
});

test('a saved job remains discoverable after the short job lifetime without retaining response text', async t => {
    const f = await fixture(t);
    const original = global.setTimeout;
    let expire;
    t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
        if (ms === 60000) expire = fn;
        return original(fn, ms, ...args);
    });
    await f.start(false);
    await f.status('detach');
    await f.until('saved');
    expire();
    const receipt = await f.status();
    assert.equal(receipt.state, 'saved');
    assert.equal(receipt.promptHash, f.meta.promptHash);
    assert.equal(receipt.text, undefined);
    assert.equal((await f.status('status', 'b')).state, 'none');
    assert.equal((await f.status('status', 'a', 'other')).state, 'none');
    fs.unlinkSync(f.file);
    assert.equal((await f.status()).state, 'none');
});

test('a delayed progress save cannot revert a newer streaming draft', async t => {
    const f = await fixture(t);
    await f.start();
    const draft = tagged(f, 'background_draft');
    draft.at(-1).mes = '一二';
    assert.equal((await f.postSave(draft, f.meta.id)).status, 200);
    draft.at(-1).mes = '一';
    assert.equal((await f.postSave(draft, f.meta.id)).status, 409);
    assert.equal(f.read().at(-1).mes, '一二');
    await f.status('cancel');
});

test('non-streaming reply survives closing between response and save', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    await f.status('detach');
    await f.until('saved');
    assert.equal(f.read().at(-1).mes, '非流式');
});

test('foreground save wins and a later pagehide cannot duplicate it', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    await f.save([...f.history, { is_user: false, mes: 'rendered by plugin', extra: { background_id: f.meta.id } }]);
    await f.status('detach');
    await f.until('saved');
    assert.equal(f.read().at(-1).mes, 'rendered by plugin');
    assert.equal(f.read().length, 3);
});

test('concurrent changes survive, with the orphaned reply available for manual recovery', async t => {
    const f = await fixture(t);
    const response = await f.start();
    await f.status('detach');
    await f.save([f.history[0], { ...f.history[1], mes: 'another device' }]);
    f.finish();
    await response.text();
    assert.equal((await f.until('conflict')).text, '一二🙂');
    assert.equal(f.read().at(-1).mes, 'another device');
});

test('metadata saved on reconnect survives the background append', async t => {
    const f = await fixture(t);
    const response = await f.start();
    assert.equal((await f.status()).preview, '一');
    await f.status('detach');
    const metadata = { ...f.history[0].chat_metadata, plugin: { counter: 2 } };
    await f.save([{ chat_metadata: metadata }, f.history[1]]);
    f.finish();
    await response.text();
    await f.until('saved');
    assert.deepEqual(f.read()[0].chat_metadata.plugin, metadata.plugin);
    assert.equal(f.read()[2].mes, '一二🙂');
});

for (const edited of [false, true]) {
    test(`only an unchanged draft of the same generation is replaced (edited=${edited})`, async t => {
        const f = await fixture(t);
        const response = await f.start();
        const draft = { is_user: false, mes: edited ? 'manual edit' : '一', extra: { background_draft: f.meta.id } };
        await f.save([...f.history, draft]);
        await f.status('detach');
        f.finish();
        await response.text();
        await f.until(edited ? 'conflict' : 'saved');
        assert.equal(f.read().length, 3);
        assert.equal(f.read()[2].mes, edited ? draft.mes : '一二🙂');
    });
}

test('a delayed plugin draft arriving after EOF does not acknowledge a finished reply', async t => {
    const f = await fixture(t);
    const response = await f.start();
    f.finish();
    await response.text();
    await f.save([...f.history, { is_user: false, mes: '一', extra: { background_draft: f.meta.id } }]);
    await f.status('detach');
    await f.until('saved');
    assert.equal(f.read().at(-1).mes, '一二🙂');
});

test('a different tab replying on the same turn leaves a recoverable copy', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    await f.save([...f.history, { is_user: false, mes: 'other reply' }]);
    await f.status('detach');
    assert.equal((await f.until('conflict')).text, '非流式');
    assert.equal(f.read().at(-1).mes, 'other reply');
});

test('foreground completion protects against both delayed drafts and stale metadata-only saves', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const reply = { is_user: false, mes: 'plugin reply', extra: { background_id: f.meta.id } };
    const integrity = await f.save([...f.history, reply]);
    await assert.rejects(f.save(f.history), /integrity check failed/i);
    await assert.rejects(f.save([...f.history, { ...reply, mes: '...', extra: { background_draft: f.meta.id } }]), /integrity check failed/i);
    assert.equal(f.read().at(-1).mes, 'plugin reply');
    assert.ok(integrity && integrity !== f.meta.integrity);
    await f.save([{ chat_metadata: { integrity } }, f.history[1], { ...reply, mes: 'edited' }]);
    assert.equal(f.read().at(-1).mes, 'edited');
});

test('duplicate foreground upload after a lost acknowledgement returns its receipt without writing twice', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const history = [...f.history, { is_user: false, mes: 'rendered', extra: { background_id: f.meta.id } }];
    const integrity = await f.save(history);
    const ino = fs.statSync(f.file).ino;
    assert.equal(await f.save(history), integrity);
    assert.equal(fs.statSync(f.file).ino, ino);
    const next = [{ chat_metadata: { integrity } }, history[1], { ...history[2], mes: 'newer edit' }];
    await f.save(next);
    await assert.rejects(f.save(history), /integrity check failed/i);
    assert.equal(f.read().at(-1).mes, 'newer edit');
});

test('an older foreground response cannot revert an edit from another tab', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    await f.save([f.history[0], { ...f.history[1], mes: 'new prompt' }]);
    const reply = { is_user: false, mes: 'old prompt reply', extra: { background_id: f.meta.id } };
    await assert.rejects(f.save([...f.history, reply]), /integrity check failed/i);
    await f.status('detach');
    assert.equal((await f.until('conflict')).text, '非流式');
    assert.equal(f.read().at(-1).mes, 'new prompt');
});

function tagged(f, tag, history = f.history, id = f.meta.id) {
    return [...history, { is_user: false, mes: tag === 'background_draft' ? '非' : '非流式', extra: { [tag]: id } }];
}

async function rejectsReplay(f, data) {
    const before = f.read();
    const guard = prepareForegroundSave(f.file, data);
    const result = await f.save(data).catch(error => error);
    assert.deepEqual(f.read(), before);
    assert.match(result?.message ?? '', /integrity check failed/i);
    assert.equal(guard?.stale, true);
}

for (const tag of ['background_id', 'background_draft']) {
    for (const editPrompt of [false, true]) {
        test(`late ${tag} cannot undo ${editPrompt ? 'a prompt edit' : 'another reply'} before or after conflict`, async t => {
            const f = await fixture(t);
            await (await f.start(false)).json();
            const changed = editPrompt ? [f.history[0], { ...f.history[1], mes: 'new question' }]
                : [...f.history, { is_user: false, mes: 'new answer' }];
            await f.save(changed);
            assert.deepEqual(f.read(), changed);
            assert.equal((await f.status()).state, 'ready');
            await rejectsReplay(f, tagged(f, tag));
            await f.status('detach');
            assert.equal((await f.until('conflict')).text, '非流式');
            await rejectsReplay(f, tagged(f, tag));
            await f.status('retry');
            assert.equal((await f.until('conflict')).text, '非流式');
            await rejectsReplay(f, tagged(f, tag));
            changed.at(-1).mes += ' edited again';
            await f.save(changed);
            assert.deepEqual(f.read(), changed);
            assert.equal((await f.status()).text, '非流式');
            await f.status('dismiss');
            await rejectsReplay(f, tagged(f, tag));
        });
    }

    test(`late ${tag} cannot attach an old reply to a rewritten question in the same POST`, async t => {
        const f = await fixture(t);
        await (await f.start(false)).json();
        const changed = [f.history[0], { ...f.history[1], mes: 'new question' }];
        await rejectsReplay(f, tagged(f, tag, changed));
        await f.save(changed);
        await f.status('detach');
        assert.equal((await f.until('conflict')).text, '非流式');
        assert.deepEqual(f.read(), changed);
    });
}

for (const state of ['failed', 'cancelled']) {
    test(`${state} job and its replacement reject late writes from the old owner`, async t => {
        const f = await fixture(t);
        const response = await f.start();
        if (state === 'failed') f.sink().destroy();
        else await f.status('cancel');
        await assert.rejects(response.text());
        await f.until(state);
        const changed = [f.history[0], { ...f.history[1], mes: 'replacement' }];
        await f.save(changed);
        for (const tag of ['background_id', 'background_draft']) await rejectsReplay(f, tagged(f, tag));
        const next = { ...f.meta, id: 'job2', promptHash: createHash('sha256').update(JSON.stringify(changed[1].mes)).digest('hex') };
        assert.equal((await f.start(false, next)).status, 409);
        assert.equal(f.calls(), 1);
        await f.review();
        assert.equal((await f.start(false, next)).status, 200);
        for (const tag of ['background_id', 'background_draft']) await rejectsReplay(f, tagged(f, tag));
        await f.save(tagged(f, 'background_draft', changed, next.id));
        const final = tagged(f, 'background_id', changed, next.id);
        const token = await f.save(final);
        assert.ok(token && token !== next.integrity);
        assert.equal(await f.save(final), token);
        assert.deepEqual(f.read().slice(1), final.slice(1));
    });
}

test('replacing the job on the exact same question does not authorize retired tags', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    await f.status('cancel');
    await (await f.start(false, { ...f.meta, id: 'next' })).json();
    for (const tag of ['background_id', 'background_draft']) await rejectsReplay(f, tagged(f, tag));
    await f.save(tagged(f, 'background_id', f.history, 'next'));
    assert.equal(f.read().at(-1).extra.background_id, 'next');
});

test('a rewritten question with the same date, count and integrity is rejected before generation', async t => {
    const f = await fixture(t);
    const edited = [f.history[0], { ...f.history[1], mes: 'new question' }];
    await f.save(edited);
    assert.equal((await f.start(false)).status, 409);
    assert.equal(f.calls(), 0);
    assert.deepEqual(f.read(), edited);
});

for (const state of ['running', 'ready']) {
    test(`HTTP save protects a second tab's edited draft while ${state}`, async t => {
        const f = await fixture(t);
        const response = await f.start();
        const draft = tagged(f, 'background_draft');
        draft.at(-1).mes = '一';
        assert.equal((await f.postSave(draft, f.meta.id)).status, 200);
        if (state === 'ready') { f.finish(); await response.text(); }
        const edited = f.read();
        edited.at(-1).mes = 'manual rewrite';
        assert.equal((await f.postSave(edited)).status, 200);
        assert.equal((await f.postSave(tagged(f, 'background_id'))).status, 409);
        assert.equal((await f.postSave(draft, f.meta.id)).status, 409);
        if (state === 'running') { f.finish(); await response.text(); }
        await f.status('detach');
        assert.equal((await f.until('conflict')).text, '一二🙂');
        await f.status('retry');
        await f.until('conflict');
        assert.deepEqual(f.read(), edited);
    });
}

test('HTTP save permits draft progression, metadata sync and plugin-formatted final text', async t => {
    const f = await fixture(t);
    const response = await f.start();
    const draft = tagged(f, 'background_draft');
    for (const text of ['...', '一']) {
        draft.at(-1).mes = text;
        assert.equal((await f.postSave(draft, f.meta.id)).status, 200);
    }
    draft[0].chat_metadata.plugin = 3;
    assert.equal((await f.postSave(draft)).status, 200);
    f.finish(); await response.text();
    const final = tagged(f, 'background_id');
    final.at(-1).mes = 'formatted';
    assert.equal((await f.postSave(final)).status, 200);
    assert.equal(f.read().at(-1).mes, 'formatted');
});

test('an edited draft that caused conflict survives later posts from the generating tab', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const manual = tagged(f, 'background_draft');
    manual.at(-1).mes = 'my edited answer';
    await f.save(manual);
    await f.status('detach');
    assert.equal((await f.until('conflict')).text, '非流式');
    for (const tag of ['background_draft', 'background_id']) await rejectsReplay(f, tagged(f, tag));
    assert.deepEqual(f.read(), manual);
    assert.equal((await f.status()).text, '非流式');
});

test('a question rewritten during initial file read invalidates a captured request', async t => {
    const f = await fixture(t);
    const read = fs.promises.readFile;
    const changed = [f.history[0], { ...f.history[1], mes: 'rewritten while reading' }];
    t.mock.method(fs.promises, 'readFile', async (file, options) => {
        const raw = await read(file, options);
        if (file === f.file) await f.save(changed);
        return raw;
    });
    assert.equal((await f.start(false)).status, 409);
    assert.equal(f.calls(), 0);
    await rejectsReplay(f, tagged(f, 'background_id'));
    assert.deepEqual(f.read(), changed);
});

test('HTTP save distinguishes obsolete background writes from a saved reply during an in-flight retry', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const edit = [f.history[0], { ...f.history[1], mes: 'new question' }];
    assert.equal((await f.postSave(edit)).status, 200);
    await f.status('detach');
    await f.until('conflict');
    const read = fs.promises.readFile;
    const gate = Promise.withResolvers();
    t.mock.method(fs.promises, 'readFile', (file, options) => file === f.file ? gate.promise : read(file, options));
    await f.status('retry');
    assert.equal((await f.status()).state, 'saving');
    for (const tag of ['background_id', 'background_draft']) {
        const result = await f.postSave(tagged(f, tag));
        assert.equal(result.status, 409);
        assert.deepEqual(await result.json(), { error: 'background_conflict' });
    }
    gate.resolve(fs.readFileSync(f.file, 'utf8'));
    assert.equal((await f.until('conflict')).text, '非流式');
    assert.deepEqual(f.read(), edit);
});

test('failed foreground write does not consume the version or create a receipt', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const final = tagged(f, 'background_id');
    const write = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === f.file) throw new Error('foreground disk failure');
        return write(from, to);
    });
    await assert.rejects(f.save(final), /foreground disk failure/);
    fault.mock.restore();
    assert.equal((await f.status()).state, 'ready');
    assert.deepEqual(f.read(), f.history);
    const token = await f.save(final);
    assert.ok(token);
    const ino = fs.statSync(f.file).ino;
    assert.equal(await f.save(final), token);
    assert.equal(fs.statSync(f.file).ino, ino);
    assert.equal(f.read().length, 3);
});

test('failed write keeps text available and an explicit retry appends it once', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const write = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === f.file) throw new Error('simulated disk failure');
        return write(from, to);
    });
    await f.status('detach');
    assert.equal((await f.until('conflict')).text, '非流式');
    fault.mock.restore();
    assert.equal(f.read().length, 2);
    await Promise.all([f.status('retry'), f.status('retry')]);
    await f.until('saved');
    assert.equal(f.read().length, 3);
});

test('stalled save expires to a recoverable copy and late I/O cannot take over its retry', async t => {
    const f = await fixture(t);
    await (await f.start(false)).json();
    const reads = [];
    const read = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', (file, options) => {
        if (file !== f.file) return read(file, options);
        return new Promise((resolve, reject) => reads.push({ resolve, reject }));
    });
    const schedule = globalThis.setTimeout;
    let expire;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        if (ms !== 60000) return schedule(fn, ms, ...args);
        expire = fn;
        return { unref() { return this; } };
    });
    await f.status('detach');
    assert.equal(reads.length, 1);
    assert.ok(expire, 'saving should have a deadline');
    expire();
    assert.equal((await f.status()).text, '非流式');
    await f.status('retry');
    assert.equal(reads.length, 2);
    reads[0].reject(new Error('obsolete read'));
    await wait(0);
    assert.equal((await f.status()).state, 'saving');
    reads[1].resolve(fs.readFileSync(f.file, 'utf8'));
    await f.until('saved');
    assert.equal(f.read().length, 3);
});

test('cancel and late completion of an old job do not stop a replacement', async t => {
    const f = await fixture(t);
    const first = await f.start();
    const old = f.sink();
    await first.body.cancel();
    await f.status('cancel');
    await f.review();
    const next = await f.start(true, { ...f.meta, id: 'next' });
    old.end('late');
    assert.equal((await f.status('cancel')).state, 'none');
    assert.equal((await f.status('status', 'a', 'next')).state, 'running');
    f.finish();
    await next.text();
    assert.equal(old.socket.listenerCount('close'), 0);
    assert.equal(f.sink().socket.listenerCount('close'), 0);
});

test('a destroyed sink without an error cannot stay running until timeout', async t => {
    const f = await fixture(t);
    const response = await f.start();
    const closed = once(f.sink(), 'close');
    f.sink().destroy();
    await closed;
    assert.equal((await f.status()).state, 'failed');
    await assert.rejects(response.text());
    assert.equal(f.read().length, 2);
});

test('SSE forwarding releases socket listeners on EOF and propagates premature close', async () => {
    const socket = new EventEmitter();
    for (const early of [false, false, true]) {
        const body = new PassThrough();
        const dest = new PassThrough();
        dest.socket = socket;
        dest.resume();
        dest.on('error', () => {});
        await forwardFetchResponse({ status: 200, ok: true, body }, dest);
        const closed = once(dest, 'close');
        if (early) body.destroy();
        else body.end('data: [DONE]\n\n');
        await closed;
        assert.equal(socket.listenerCount('close'), 0);
        assert.equal(dest.destroyed, true);
        assert.equal(dest.writableFinished, !early);
    }
});

test('a terminal SSE error event cannot turn partial text into a successful reply', () => {
    const data = 'data: {"token":"partial"}\n\nevent: error\ndata: {"message":"unavailable"}\n\n';
    assert.equal(decodeBackgroundReply(Buffer.from(data)), '');
});

test('repeated timeouts release listeners and timers but preserve cancellation receipts', async t => {
    const f = await fixture(t);
    const timers = new Set();
    const schedule = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        if (![1800000, 60000].includes(ms)) return schedule(fn, ms, ...args);
        const timer = { ms, unref() { return this; }, run() { timers.delete(timer); fn(...args); } };
        timers.add(timer);
        return timer;
    });
    t.mock.method(globalThis, 'clearTimeout', timer => { if (!timers.delete(timer)) clear(timer); });
    for (let attempt = 0; attempt < 3; attempt++) {
        f.meta.id = `timeout-${attempt}`;
        const response = await f.start();
        await response.body.cancel();
        const running = [...timers].find(timer => timer.ms === 1800000);
        assert.ok(running);
        running.run();
        assert.equal((await f.status()).state, 'cancelled');
        assert.equal(f.sink().socket.listenerCount('close'), 0);
        const expiry = [...timers].find(timer => timer.ms === 60000);
        assert.ok(expiry);
        expiry.run();
        assert.equal((await f.status()).state, 'cancelled');
        assert.equal(timers.size, 0);
        await f.review();
    }
    assert.equal(f.read().length, 2);
});

test('an owner save during the last SSE frame wins even when provider EOF is late', async t => {
    const f = await fixture(t);
    const response = await f.start();
    await f.save([...f.history, { mes: 'plugin final', is_user: false, extra: { background_id: f.meta.id } }]);
    await f.status('detach');
    f.finish();
    await response.text();
    await f.until('saved');
    assert.equal(f.read().at(-1).mes, 'plugin final');
    assert.equal(f.read().length, 3);
});

test('stale turns are rejected before contacting the provider', async t => {
    const f = await fixture(t);
    assert.equal((await f.start(false, { ...f.meta, date: 'different' })).status, 409);
    assert.equal(f.calls(), 0);
});

test('a deleted chat is never recreated by a late response', async t => {
    const f = await fixture(t);
    const response = await f.start();
    await f.status('detach');
    fs.unlinkSync(f.file);
    f.finish();
    await response.text();
    assert.equal((await f.until('conflict')).text, '一二🙂');
    assert.equal(fs.existsSync(f.file), false);
});

test('explicit cancellation stops the provider without appending', async t => {
    const f = await fixture(t);
    const response = await f.start();
    await response.body.cancel();
    assert.equal((await f.status('cancel')).state, 'cancelled');
    assert.equal(f.cancelled(), true);
    assert.equal(f.read().length, 2);
});

test('invalid path components cannot select a chat', async t => {
    const f = await fixture(t);
    for (const bad of [{ avatar: '../角色.png' }, { file: '../问答' }]) assert.equal((await f.start(false, { ...f.meta, ...bad })).status, 400);
    assert.equal(f.calls(), 0);
});

test('recover primary text only, skipping reasoning and declining tool calls and errors', () => {
    const decode = obj => decodeBackgroundReply(Buffer.from(JSON.stringify(obj)));
    assert.equal(decode({ candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text: 'shown' }] } }] }), 'shown');
    assert.equal(decode({ choices: [{ message: { tool_calls: [{}], content: 'invoking' } }] }), '');
    assert.equal(decode({ error: 'failure' }), '');
    assert.equal(decode({ token: 'Kobold' }), 'Kobold');
    assert.equal(decode({ output: 'Novel' }), 'Novel');
    assert.equal(decode({ delta: { text: 'Claude' } }), 'Claude');
});
