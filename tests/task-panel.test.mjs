// ST_TASK_BROWSER=/path/to/chrome node --test tests/task-panel.test.mjs
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { chatFileVersion } from '../src/background-generation.js';
import { jobLocation } from '../src/background-jobs.js';
import { listTasks } from '../src/background-tasks.js';

test('task pages retain current jobs, omit corrupt or mismatched records and read legacy receipts without changing them', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-panel-page-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const user = { profile: { handle: 'one' }, directories: { root, chats: path.join(root, 'chats') } };
    const dir = path.join(root, '.background-jobs');
    const effects = path.join(root, '.background-effects');
    const target = (user, meta) => meta && path.join(user.directories.chats, 'A', meta.file + '.jsonl');
    for (const folder of [dir, effects, path.join(user.directories.chats, 'A')]) fs.mkdirSync(folder, { recursive: true });
    const jobs = new Map();
    for (let i = 0; i < 32; i++) {
        const meta = { avatar: 'A.png', file: 'chat' + i };
        const file = target(user, meta);
        fs.writeFileSync(file, '{}');
        const name = jobLocation(user, file);
        fs.writeFileSync(name, JSON.stringify({ ...meta, state: 'saved' }));
        if (i === 0) {
            jobs.set(file, { user, file, meta, state: 'running', started: new Date().toISOString() });
            const receipt = { version: chatFileVersion(file), allowed: ['memory.table'], tasks: { 'memory.table': { state: 'running', time: 1, token: 'secret' } } };
            fs.writeFileSync(path.join(effects, path.basename(name)), JSON.stringify(receipt));
        }
    }
    fs.writeFileSync(path.join(dir, 'a'.repeat(64) + '.json'), '{');
    fs.writeFileSync(path.join(dir, 'b'.repeat(64) + '.json'), JSON.stringify({ avatar: 'A.png', file: 'chat1', state: 'failed' }));
    const page = number => listTasks(user, jobs, target, chatFileVersion, number);
    const first = await page(0), last = await page(1);
    assert.equal(first.more, true);
    assert.equal(last.more, false);
    assert.equal(first.tasks[0].file, 'chat0');
    assert.deepEqual(first.tasks[0].plugins, [{ op: 'memory.table', state: 'unknown' }]);
    const all = [...first.tasks, ...last.tasks];
    assert.equal(all.length, 32);
    assert.equal(new Set(all.map(row => row.file)).size, 32);
    assert.doesNotMatch(JSON.stringify(all), /secret|failed/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(effects, fs.readdirSync(effects)[0]))).tasks['memory.table'].state, 'running');
});

// Run in the isolated browser. Only the entry markup and panel module come
// from the application. The surrounding page controls a synthetic service.
async function browser(initTaskPanel, token) {
    const headers = () => ({ 'Content-Type': 'application/json', 'X-Test': token });
    const step = async name => {
        const response = await fetch('/step/' + name, { method: 'POST', headers: headers() });
        if (!response.ok) throw Error(name);
    };
    const panel = () => document.querySelector('#task_panel');
    const button = name => [...panel().querySelectorAll('button')].find(node => node.textContent === name);
    const waitFor = async text => {
        for (let i = 0; i < 150; i++) {
            if (panel()?.innerText.includes(text) && !button('刷新').disabled) return;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error(text + ' missing: ' + panel()?.innerText);
    };
    const open = () => document.querySelector('#option_tasks').click();
    const close = async () => {
        const dialog = panel();
        const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
        button('关闭').click();
        await closed;
    };
    try {
        initTaskPanel(headers);
        await step('start');
        open();
        await waitFor('已接收');
        if (!panel().open || !panel().innerText.includes('Card / test')) throw Error('Missing chat');
        window.confirm = () => false;
        button('取消生成').click();
        await step('deny');
        window.confirm = () => true;
        const cancel = button('取消生成');
        cancel.click();
        cancel.click();
        await waitFor('后台生成 · 已取消');
        const review = async () => {
            await waitFor('结果不明');
            const confirm = button('已核对用量');
            confirm.click();
            confirm.click();
            await waitFor('已人工核对，未重发请求');
        };
        await review();
        await step('again');
        button('刷新').click();
        await waitFor('执行中');
        await step('restart');
        await waitFor('服务重启'); // automatic refresh without pressing a button
        await review();
        await close();
        await step('disconnect');
        open();
        await waitFor('尚未认领');
        await step('claim');
        button('刷新').click();
        await waitFor('Anima 状态 · 执行中');
        await step('done');
        button('刷新').click();
        await waitFor('Anima 状态 · 已完成');
        if (button('取消生成') || /private-|secret/.test(panel().innerText)) throw Error('Unsafe summary');
        await close();
        await step('finish');
    } catch (error) {
        await fetch('/error', { method: 'POST', headers: headers(), body: JSON.stringify({ message: error.message }) });
    }
}

test('task dialog tracks disconnected jobs, isolated restart, cancellation and plugin claims', { skip: !process.env.ST_TASK_BROWSER, timeout: 40000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-panel-'));
    const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const meta = { avatar: 'Card.png', file: 'test', count: 1, name: 'Card', date: 'today', api: 'mock', model: 'private-model',
        integrity: 'private-integrity', promptHash: hash('private-question'), effects: ['anima.status'] };
    const base = path.join(root, 'one');
    const file = path.join(base, 'chats/Card/test.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ chat_metadata: { integrity: meta.integrity } }) + '\n' + JSON.stringify({ mes: 'private-question', send_date: 'today', is_user: true }));
    const app = express();
    const result = Promise.withResolvers();
    const token = randomUUID();
    const endpoint = '/api/background-generation';
    let child, chrome, url, upstream, cancelKey, effect, calls = 0, cancels = 0, reviews = 0;
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const post = (route, body, headers) => fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const list = async () => (await (await post(endpoint + '/tasks', { action: 'list' })).json()).tasks;
    const status = async () => (await (await post(endpoint, { ...meta, action: 'status' })).json()).state;
    async function stop(proc) {
        if (!proc || proc.exitCode !== null || proc.signalCode) return;
        const stopped = once(proc, 'exit');
        proc.kill();
        await stopped;
    }
    t.after(async () => {
        await stop(chrome);
        await stop(child);
        server.closeAllConnections();
        server.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    });
    async function boot() {
        await stop(child);
        child = fork(new URL('./fixtures/background-service.mjs', import.meta.url), [root, String(port)], { execArgv: [] });
        const [listening] = await once(child, 'message', { signal: AbortSignal.timeout(6000) });
        url = `http://127.0.0.1:${listening}`;
    }
    async function start(id) {
        meta.id = id;
        upstream = null;
        const controller = new AbortController();
        const request = fetch(url + '/generate', { method: 'POST', signal: controller.signal, headers: { 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) } }).catch(() => null);
        for (let i = 0; i < 200 && !upstream; i++) await sleep(10);
        assert.ok(upstream);
        controller.abort();
        await request;
    }
    const durable = () => {
        const dir = path.join(base, '.background-jobs');
        return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]))).state;
    };
    const steps = {
        async start() {
            await start('private-first');
            const [row] = await list();
            cancelKey = row.generation.cancelKey;
            assert.ok(cancelKey);
            const other = { account: 'two' };
            assert.deepEqual((await (await post(endpoint + '/tasks', { action: 'list', account: 'one' }, other)).json()).tasks, []);
            assert.equal((await post(endpoint + '/tasks', { action: 'cancel', cancelKey }, other)).status, 409);
            assert.equal((await post(endpoint + '/tasks', { action: 'retry' })).status, 400);
        },
        async deny() { assert.equal(cancels, 0); assert.equal(await status(), 'running'); },
        async again() {
            assert.equal(cancels, 1);
            assert.equal(reviews, 1);
            assert.equal(calls, 1);
            assert.equal(durable(), 'cancelled');
            assert.equal(await status(), 'cancelled');
            assert.equal((await post(endpoint + '/tasks', { action: 'cancel', cancelKey })).status, 409);
            upstream.end('{}');
            await start('private-second');
            assert.equal((await post(endpoint + '/tasks', { action: 'cancel', cancelKey })).status, 409);
            assert.equal(await status(), 'running');
        },
        async restart() {
            await boot();
            assert.equal(durable(), 'interrupted');
            assert.equal(await status(), 'interrupted');
            assert.equal(calls, 2);
        },
        async disconnect() {
            assert.equal(reviews, 2);
            assert.equal(calls, 2);
            await start('private-third');
            upstream.json({ choices: [{ message: { content: 'private-answer' } }] });
            for (let i = 0; i < 200 && await status() !== 'saved'; i++) await sleep(10);
            assert.equal(durable(), 'saved');
        },
        async claim() {
            const response = await post('/api/chats/get', { avatar_url: meta.avatar, file_name: meta.file });
            const history = await response.json();
            const reply = hash(effectInput(history.slice(1), history[0].chat_metadata.integrity));
            const rpc = async (action, token) => (await post(endpoint + '/effects', { ...meta, action, token, version: response.headers.get('X-ST-Chat-Version'), reply, op: 'anima.status' })).json();
            const claim = await rpc('claim');
            effect = action => rpc(action, claim.token);
            assert.equal((await effect('start')).state, 'running');
        },
        async done() {
            assert.equal((await effect('done')).state, 'done');
            assert.equal((await effect('claim')).state, 'done');
            await boot();
        },
        async finish() {
            assert.equal(calls, 3);
            assert.equal(cancels, 1);
            assert.equal(await status(), 'saved');
            assert.deepEqual((await list())[0].plugins, [{ op: 'anima.status', state: 'done' }]);
            result.resolve();
        },
    };
    await boot();
    const read = file => fs.readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
    const entry = read('index.html').match(/<a id="option_tasks"[^>]*>[\s\S]*?<\/a>/)[0];
    assert.match(read('script.js'), /initTaskPanel\(getRequestHeaders, pageBus\.api\)/);
    app.get('/', (req, res) => res.send(`<!doctype html><meta charset="utf-8"><style>${read('css/popup.css').replace(/^@import.*$/gm, '')}</style>${entry}<script type="module">import { initTaskPanel } from '/panel.js'; (${browser})(initTaskPanel,'${token}');</script>`));
    app.get('/util/background-polling.js', (req, res) => res.type('js').send(read('scripts/util/background-polling.js')));
    app.get('/panel.js', (req, res) => res.type('js').send(read('scripts/task-panel.js')));
    app.post('/model', (req, res) => { calls++; upstream = res; });
    app.use(express.json(), (req, res, next) => req.get('X-Test') === token ? next() : res.sendStatus(403));
    app.post(endpoint + '/tasks', async (req, res) => {
        try {
            if (req.body.action === 'cancel') cancels++;
            if (req.body.action === 'review') reviews++;
            const response = await post(endpoint + '/tasks', req.body);
            assert.equal(response.headers.get('Cache-Control'), 'no-store');
            const data = await response.text();
            assert.doesNotMatch(data, /private-|integrity|promptHash|\.jsonl|version|"token"|"reply"/i);
            res.status(response.status).send(data);
        } catch (error) { result.reject(error); res.sendStatus(500); }
    });
    app.post('/step/:name', async (req, res) => {
        try { await steps[req.params.name](); res.sendStatus(200); }
        catch (error) { result.reject(error); res.sendStatus(500); }
    });
    app.post('/error', (req, res) => { result.reject(Error(req.body.message)); res.end(); });
    chrome = spawn(process.env.ST_TASK_BROWSER, ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--no-pings', '--proxy-server=http://127.0.0.1:1',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${root}/chrome`, `http://127.0.0.1:${port}/`],
    { env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, stdio: 'ignore' });
    chrome.on('error', result.reject);
    chrome.on('exit', code => result.reject(Error(`Browser exited: ${code}`)));
    await result.promise;
});
