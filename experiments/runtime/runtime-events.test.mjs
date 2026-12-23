import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { backgroundRouter, chatFileVersion, installBackgroundRuntime, withBackgroundGeneration } from '../../src/background-generation.js';
import { createBackgroundRuntime } from '../../src/background-runtime.js';
import { checkpointJob, markDispatched, readJob, trackJob } from '../../src/background-jobs.js';

const browser = process.env.ST_RUNTIME_BROWSER;
const read = file => fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const userRows = [{ chat_metadata:{ integrity:'token' } }, { mes:'question', name:'U', is_user:true, send_date:'now', swipe_id:0 }];
const page = `<!doctype html><meta charset="utf-8"><input id="background_generation"><button id="option_tasks"></button><div id="send_form"></div>
<script src="/sha.js"></script><script>
window.onerror = text => fetch('/error', {method:'POST',body:text});
window.onunhandledrejection = e => window.onerror(String(e.reason));
</script><script type="module">
import { installBackgroundScheduling, initBackgroundGeneration, captureBackgroundTurn, beginBackground, finishBackground } from '/scripts/background-generation.js';
import { initTaskPanel } from '/scripts/task-panel.js';
import { shareBackgroundEvents } from '/scripts/util/background-events.js';
import { createRuntimeScheduler } from '/scripts/util/runtime-scheduler.js';
import { createExtensionServices } from '/scripts/extension-services.js';
import { chat, getRequestHeaders } from '/script.js';
const params = new URLSearchParams(location.search);
const mode = params.get('mode');
const first = params.get('tab') === 'A';
const peer = first && window.open('/?tab=B&mode=' + mode);
let sleeping = false, account = 'owner';
Object.defineProperty(document, 'hidden', { get: () => sleeping });
window.sleeping = value => { sleeping = value; document.dispatchEvent(new Event('visibilitychange')); };
const host = createExtensionServices();
host.api.register('browser', {id:'schedule',version:1}, scope => {
    scope.dispose(installBackgroundScheduling({ scheduler:createRuntimeScheduler(), getAccount:() => account, subscribe:mode === 'sse' ? shareBackgroundEvents : undefined }));
    return () => true;
});
await host.api.resolve('schedule', 1);
const signal = new AbortController().signal;
for (const change of ['account', 'candidate']) {
    const turn = captureBackgroundTurn();
    if (change === 'account') account = 'other'; else chat[0].swipe_id++;
    let rejected = false;
    try { beginBackground('normal', 0, null, signal, turn); } catch { rejected = true; }
    if (!rejected) throw Error('stale ' + change);
    account = 'owner'; chat[0].swipe_id = 0;
}
const job = beginBackground('normal', 0, null, signal);
if (JSON.parse(decodeURIComponent(job.headers['X-ST-Background'])).runtime !== 1) throw Error('no scheduler header');
finishBackground(job.id);
initBackgroundGeneration();
initTaskPanel(getRequestHeaders);
window.submit = async () => {
    const attempt = beginBackground('normal', 0, null, signal);
    const response = await fetch('/generate', {method:'POST', headers:{...getRequestHeaders(), ...attempt.headers}, body:'{}'});
    await response.text();
    finishBackground(attempt.id);
    if (response.ok) await fetch('/api/background-generation', {method:'POST', headers:getRequestHeaders(),
        body:JSON.stringify({action:'detach', avatar:'Card.png', file:'test', id:attempt.id})});
    return response.status;
};
if (first) {
    while (true) {
        const command = await (await fetch('/command')).text();
        if (command === 'generate') {
            const codes = await Promise.all([window.submit(), peer.submit()]);
            if (codes.sort().join(',') !== '200,409') throw Error('duplicate generation: ' + codes);
        } else if (command === 'review') {
            document.getElementById('option_tasks').click();
            let button;
            for (let i = 0; i < 100 && !button; i++) {
                await new Promise(resolve => setTimeout(resolve, 10));
                button = [...document.querySelectorAll('button')].find(b => b.textContent === '已核对用量');
            }
            window.confirm = () => false;
            button.click();
            window.confirm = () => true;
            button.click(); button.click();
        } else {
            window.sleeping(command === 'sleep');
            peer.sleeping(command === 'sleep');
        }
        await fetch('/ack');
    }
}
</script>`;

async function run(t, mode, runtime, save) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-watch-'));
    const user = { profile:{ handle:mode }, directories:{ root, chats:path.join(root, 'chats'), backups:root } };
    const file = path.join(user.directories.chats, 'Card', 'test.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(file, userRows.map(r => JSON.stringify(r)).join('\n'));
    const modules = new Map([
        ['/sha.js', read('node_modules/js-sha256/build/sha256.min.js')],
        ['/scripts/group-chats.js', 'export const selected_group = null;'],
        ['/scripts/events.js', 'export const event_types={}, eventSource={ on(){} };'],
        ['/scripts/util/AccountStorage.js', 'export const accountStorage={ getItem() {} };'],
        ['/scripts/utils.js', 'export const uuidv4=()=>crypto.randomUUID();'],
        ['/lib.js', 'export const sha256 = window.sha256;'],
        ['/script.js', `export const characters=[{avatar:'Card.png',chat:'test',name:'Card'}], this_chid=0, chat=${JSON.stringify(userRows.slice(1))}, chat_metadata={integrity:'token'}, main_api='mock';
          let version='${chatFileVersion(file)}';
          export const getChatVersion=()=>version, hasChatSaveConflict=()=>false, getGeneratingApi=()=>main_api, getGeneratingModel=()=>main_api,
              getRequestHeaders=()=>({'Content-Type':'application/json'}), isGenerating=()=>false, captureChatSession=()=>()=>true;
          export async function syncRemoteChat(next, valid) {
              if (valid()) { version=next; await fetch('/seen/'+new URLSearchParams(location.search).get('tab')+'/'+version); }
          }`],
    ]);
    for (const name of ['background-generation', 'runtime-errors', 'task-panel', 'util/provider-reason', 'util/background-polling', 'util/runtime-bus', 'extension-services', 'util/runtime-scheduler', 'util/background-events', 'util/background-effect-input']) {
        modules.set(`/scripts/${name}.js`, read(`public/scripts/${name}.js`));
    }
    const app = express();
    const sockets = new Set(), streams = new Set(), seen = new Map(), notifications = [];
    const stats = { polls:0, streams:0, peak:0, requestBytes:0, responseBytes:0 };
    let command, ack, failure, drop = false, reviews = 0, generations = 0;
    app.post('/generate', express.json(), (req, res, next) => { req.user = user; next(); }, withBackgroundGeneration(async (req, res) => {
        generations++;
        await sleep(60);
        res.json({ choices:[{ message:{ content:'one reply' } }] });
    }));
    app.get('/', (_, res) => res.type('html').send(page));
    for (const [url, code] of modules) app.get(url, (_, res) => res.type('js').send(code));
    app.get('/command', (_, res) => { command = res; });
    app.get('/ack', (_, res) => { ack = true; res.end(); });
    app.get('/seen/:tab/:version', (req, res) => { seen.set(req.params.tab, req.params.version); res.end(); });
    app.post('/error', express.text(), (req, res) => { failure = req.body; res.end(); });
    app.use('/api/background-generation', express.json(), (req, res, next) => {
        req.user = user;
        if (req.body?.action === 'review') reviews++;
        if (req.path === '/tasks') return next();
        sockets.add(req.socket);
        const start = req.socket.bytesWritten;
        const headers = req.rawHeaders.reduce((sum, h) => sum + Buffer.byteLength(h) + 2, 0);
        stats.requestBytes += headers + Buffer.byteLength(`${req.method} ${req.originalUrl} HTTP/1.1\r\n\r\n`) + Number(req.get('content-length') || 0);
        if (req.path === '/events') {
            stats.streams++;
            streams.add(res);
            stats.peak = Math.max(stats.peak, streams.size);
            res.once('close', () => streams.delete(res));
            const write = res.write.bind(res);
            res.write = chunk => {
                if (chunk.startsWith('data:')) {
                    notifications.push(chunk);
                    if (drop) return true;
                }
                // Node can buffer writes until the next tick. Count the generated HTTP/1.1
                // header once and add each chunk with its hex length and two CRLFs.
                const initial = !res.headersSent;
                const sent = write(chunk);
                const size = Buffer.byteLength(chunk);
                if (initial) stats.responseBytes += Buffer.byteLength(res._header);
                stats.responseBytes += size + size.toString(16).length + 4;
                return sent;
            };
        } else {
            stats.polls++;
            res.once('finish', () => { stats.responseBytes += req.socket.bytesWritten - start; });
        }
        next();
    }, backgroundRouter);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const chrome = spawn(browser, ['--headless', '--no-first-run', '--disable-component-update', '--disable-extensions', '--disable-background-networking', '--disable-popup-blocking',
        '--disable-background-timer-throttling', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${root}/profile`, `http://127.0.0.1:${server.address().port}/?tab=A&mode=${mode}`], { stdio:'ignore' });
    const wait = async (check, timeout = 5000) => {
        const end = performance.now() + timeout;
        while (!check()) {
            if (failure) throw Error(failure);
            if (performance.now() > end) throw Error(`timeout ${mode}, ${JSON.stringify(stats)}, ${seen.size} tabs`);
            await sleep(5);
        }
    };
    async function send(text) {
        await wait(() => command);
        ack = false;
        command.end(text);
        command = undefined;
        await wait(() => ack);
    }
    let seq = 0;
    const change = async () => {
        const data = structuredClone(userRows);
        data[0].chat_metadata.revision = ++seq;
        await save(data, file, false, mode, 'Card', root, undefined, { user, version:chatFileVersion(file) });
    };
    const synced = () => seen.size === 2 && [...seen.values()].every(v => v === chatFileVersion(file));
    const measure = async (name, trigger) => {
        const start = performance.now();
        await trigger();
        await wait(synced, 22000);
        t.diagnostic(`${mode} ${name} ${(performance.now() - start).toFixed(1)} ms ${JSON.stringify(stats)}, sockets=${sockets.size}`);
    };
    try {
        await wait(() => synced() && (mode === 'poll' || streams.size === 1));
        await sleep(125);
        const baseline = { ...stats };
        await measure('update', change);
        t.diagnostic(`${mode} first update Δ polls=${stats.polls - baseline.polls} HTTP bytes=${stats.requestBytes + stats.responseBytes - baseline.requestBytes - baseline.responseBytes}`);
        if (mode === 'sse') {
            assert.equal(stats.peak, 1);
            const count = notifications.length;
            runtime.notify({ profile:{ handle:'other' }, directories:user.directories });
            assert.equal(notifications.length, count);
            await measure('proxy cut', async () => {
                [...streams][0].destroy();
                await wait(() => !streams.size);
                await change();
            });
            drop = true;
            await measure('missed event', change);
            drop = false;
            assert.ok(notifications.length >= 2 && notifications.every(chunk => chunk === 'data: 1\n\n'));
        }
        await send('sleep');
        await wait(() => !streams.size);
        await change();
        await sleep(50);
        assert.equal(synced(), false);
        await measure('resume', () => send('resume'));
        if (mode === 'sse') {
            const job = { user, file, runtime, meta:{ id:'review', avatar:'Card.png', file:'test', count:1 }, started:new Date().toISOString(), version:chatFileVersion(file) };
            trackJob(job);
            markDispatched(job);
            checkpointJob(job, 'failed');
            await send('review');
            await wait(() => readJob(user, file)?.reviewed);
            assert.equal(reviews, 1);
            assert.equal(generations, 0);
            await send('generate');
            await wait(() => readJob(user, file)?.phase === 'done');
            assert.equal(generations, 1);
            const history = fs.readFileSync(file, 'utf8').split('\n').map(line => JSON.parse(line));
            assert.deepEqual(history.slice(2).map(row => row.mes), ['one reply']);
        }
        assert.equal(stats.peak, mode === 'sse' ? 1 : 0);
        assert.equal(failure, undefined);
    } finally {
        if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            const exit = once(chrome, 'exit');
            chrome.kill();
            await exit;
        }
        server.closeAllConnections();
        server.close();
        fs.rmSync(root, { recursive:true, force:true, maxRetries:4 });
    }
}

test('Chrome: two tabs share invalidation, reconcile after disconnect or a lost event and resume polling', { skip:!browser, timeout:65000 }, async t => {
    Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
        SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
    const { trySaveChat } = await import('../../src/endpoints/chats.js');
    const runtime = createBackgroundRuntime();
    const control = installBackgroundRuntime(runtime);
    const results = await Promise.allSettled(['poll', 'sse'].map(mode => run(t, mode, runtime, trySaveChat)));
    control.pause();
    assert.ok(control.rollback());
    for (const result of results) if (result.status === 'rejected') throw result.reason;
});
