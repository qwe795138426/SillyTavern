// node --test tests/background-recovery.test.mjs (isolated source copy)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { effectInput } from '../public/scripts/util/background-effect-input.js';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const meta = { avatar: 'Card.png', file: 'test', count: 1, date: 'today', integrity: 'original-token', id: 'test-id',
    name: 'Card', api: 'synthetic', model: 'private-model', promptHash: hash('private-question'), effects: ['anima.status', 'private-option'] };
const initial = [{ chat_metadata: { integrity: meta.integrity } }, { send_date: meta.date, is_user: true, mes: 'private-question' }];
const api = '/api/background-generation';
const target = { avatar_url: meta.avatar, file_name: meta.file };

for (const mode of ['running', 'ready', 'saved', 'before-jsonl', 'after-jsonl', 'foreground', 'receipt-failure']) test(`process restart at ${mode}`, { timeout: 20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-restart-'));
    const file = account => path.join(root, account, 'chats', 'Card', 'test.jsonl');
    for (const account of ['one', 'two']) {
        fs.mkdirSync(path.dirname(file(account)), { recursive: true });
        fs.writeFileSync(file(account), initial.map(x => JSON.stringify(x)).join('\n'));
    }
    let calls = 0, effects = 0, child, url;
    const contacted = Promise.withResolvers();
    const provider = createServer((req, res) => {
        if (req.url === '/effect') { effects++; return res.end('ok'); }
        calls++;
        contacted.resolve();
        if (mode !== 'running') res.end(JSON.stringify({ choices: [{ message: { content: 'private-answer' } }] }));
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const port = provider.address().port;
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
        fs.rmSync(root, { recursive: true, force: true });
    });
    async function boot(fault = '') {
        await stop();
        child = fork(new URL('./fixtures/background-service.mjs', import.meta.url), [root, String(port), fault], { execArgv: [] });
        const [listening] = await once(child, 'message', { signal: AbortSignal.timeout(6000) });
        url = `http://127.0.0.1:${listening}`;
    }
    const post = (route, data, headers = {}) => fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
    const status = async (account = 'one', id = meta.id) => (await post(api, { ...meta, action: 'status', id }, { account })).json();
    const start = () => post('/generate', { key: 'private-key' }, { 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)), Authorization: 'Bearer private-secret' });
    const read = async () => {
        const response = await post('/api/chats/get', target);
        return { version: response.headers.get('X-ST-Chat-Version'), chat: await response.json() };
    };
    async function compensate() {
        const { chat, version } = await read();
        const reply = hash(effectInput(chat.slice(1), chat[0].chat_metadata.integrity));
        const rpc = async (action, token) => (await post(api + '/effects', { ...meta, version, reply, token, action, op: 'anima.status' })).json();
        const claim = await rpc('claim');
        if (claim.state === 'done') return;
        assert.equal(claim.state, 'reserved');
        assert.equal((await rpc('start', claim.token)).state, 'running');
        await (await fetch(`http://127.0.0.1:${port}/effect`)).text();
        assert.equal((await rpc('done', claim.token)).state, 'done');
    }
    await boot(mode);
    const request = start().catch(() => null);
    await contacted.promise;
    if (mode !== 'running') {
        assert.equal((await request).status, 200);
        if (mode === 'saved' || mode === 'receipt-failure' || mode.endsWith('-jsonl')) {
            const exit = once(child, 'exit');
            await post(api, { ...meta, action: 'detach' });
            if (mode.endsWith('-jsonl')) assert.equal((await exit)[0], mode === 'before-jsonl' ? 72 : 73);
            else {
                for (let i = 0; i < 100 && (await status()).state !== 'saved'; i++) await sleep(10);
                assert.equal((await status()).state, 'saved');
                await compensate();
            }
        } else if (mode === 'foreground') {
            const current = await read();
            current.chat.push({ mes: 'private-answer', is_user: false, extra: { background_id: meta.id } });
            assert.equal((await post('/api/chats/save', { ...target, ...current })).status, 200);
        } else assert.equal((await status()).state, 'ready');
    } else assert.equal((await status()).state, 'running');
    const dir = path.join(root, 'one', '.background-jobs');
    const [name] = fs.readdirSync(dir).filter(file => file.endsWith('.json'));
    if (mode === 'receipt-failure') {
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, name))).state, 'saving');
        fs.writeFileSync(path.join(dir, 'e'.repeat(64) + '.json'), '{');
    }
    await boot();
    await request;
    const record = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(record, /private-|original-token|Authorization|Bearer/);
    assert.equal((await status('two')).state, 'none');
    assert.equal((await status('one', 'wrong')).state, 'none');
    const interrupted = ['running', 'ready', 'before-jsonl'].includes(mode);
    const expected = interrupted ? 'interrupted' : 'saved';
    assert.equal(JSON.parse(record).state, expected);
    assert.equal((await status()).state, expected);
    const result = await read();
    if (interrupted) {
        assert.deepEqual(result.chat, initial);
        assert.equal((await start()).status, 409);
        const late = [...initial, { mes: 'late', extra: { background_id: meta.id } }];
        assert.equal((await post('/api/chats/save', { ...target, chat: late, version: result.version })).status, 409);
    } else {
        assert.equal((await status()).replyVersion, result.version);
        assert.equal(result.chat.length, 3);
        assert.equal(result.chat.at(-1).mes, 'private-answer');
        assert.equal(result.chat.at(-1).extra.background_id, meta.id);
        await compensate();
    }
    await boot();
    assert.equal((await status()).state, expected);
    assert.deepEqual(await read(), result);
    if (!interrupted) await compensate();
    assert.equal(effects, interrupted ? 0 : 1);
    assert.equal(calls, 1);
});
