import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'acorn';
import express from 'express';
import { createChatDelta, serializeChatRows } from '../../../public/scripts/util/chat-delta.js';
import { effectInput } from '../../../public/scripts/util/background-effect-input.js';
import { backgroundRouter, installBackgroundRuntime, withBackgroundGeneration } from '../../../src/background-generation.js';
import { createBackgroundRuntime } from '../../../src/background-runtime.js';

// Run with matrix.sh, using the two isolated source trees in its temporary cwd.
const sha256 = text => createHash('sha256').update(text).digest('hex');
const digest = value => sha256(JSON.stringify(value));
const headers = { 'Content-Type': 'application/json' };
const address = { avatar_url: 'Demo.png', file_name: 'sample' };
const job = { avatar: 'Demo.png', file: 'sample', id: 'turn1', integrity: 'v0', date: 'now', name: 'Demo', api: 'mock', count: 1 };
const initial = [{ chat_metadata: { integrity: job.integrity } }, { name: 'U', is_user: true, send_date: 'now', mes: 'question' }];
Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
    SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
const hosts = {};
for (const label of ['old', 'new']) {
    const prefix = label === 'old' ? '../../../upstream/' : '../../../';
    const util = await import(prefix + 'src/util.js');
    util.setConfigFilePath(join(process.cwd(), 'config.yaml'));
    const { router } = await import(prefix + 'src/endpoints/chats.js');
    const source = readFileSync(new URL(prefix + 'public/script.js', import.meta.url), 'utf8');
    const names = ['getChat', 'saveChat', 'sendGenerationRequest', ...(label === 'new'
        ? ['ChatSaveDeadline', 'writeChatSnapshot', 'installChat', 'getChatVersion', 'ensureSwipes', 'syncMesToSwipe', 'chatSnapshot', 'captureChatSession', 'syncRemoteChat']
        : ['startChatLoad', 'watchChatLoads'])];
    const code = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
        .filter(n => names.includes(n.id?.name)).map(n => source.slice(n.start, n.end)).join('\n');
    hosts[label] = { router, code: `${code}\nreturn { ${names.join(',')}, metadata: () => chat_metadata };` };
}

// As in chat-version.test.mjs, each tab executes the actual functions in a
// separate lexical scope. Only the editor, DOM, compression and clocks are stubbed.
function openTab(label, base) {
    const noop = () => {};
    const requests = [], errors = [], warnings = [], downloads = [];
    const draft = { id: 'send_textarea', value: 'local unsent' };
    const controller = new AbortController();
    const scope = {
        chatLoadCount: 0, isChatLoading: true, chatLoadFailed: false, areChatSavesPaused: false,
        createChatDelta, serializeChatRows, sha256, finishBackground: noop, interruptedBackground: noop,
        document: { querySelector: noop, getElementById: () => draft, querySelectorAll: () => [draft] },
        this_edit_mes_id: undefined, is_delete_mode: false, isGenerating: () => false, resetChatView: noop, refreshSwipeButtons: noop,
        loadedChat: undefined, chatLoadGeneration: 0, isChatSaving: false, selected_group: null, this_chid: 0,
        characters: [{ name: 'Demo', avatar: job.avatar, chat: job.file }], chat: [], chat_metadata: {}, streamingProcessor: null,
        unshallowCharacter: noop, getChatResult: noop, getRequestHeaders: () => headers, ensureMessageMediaIsArray: noop,
        uuidv4: () => 'generated', t: String.raw, eventSource: { emit: noop }, event_types: {}, debounce_timeout: {},
        delay: () => new Promise(noop), console: { error: e => errors.push(e), warn: noop }, compressRequest: async x => x,
        getCurrentChatId: () => job.file, download: text => downloads.push(text),
        toastr: { warning: (...args) => warnings.push(args), error: noop }, abortController: controller,
        // This historical matrix intentionally targets a fixture-only /generate.
        fetchGeneration: (...args) => scope.fetch(...args),
        main_api: 'mock', getGenerateUrl: () => '/generate',
        async fetch(url, init) {
            const response = await fetch(base + url, init);
            requests.push({ url, status: response.status, version: response.headers.get('X-ST-Chat-Version'),
                delta: response.headers.get('X-ST-Chat-Delta') });
            return response;
        },
    };
    const api = Function(...Object.keys(scope), `'use strict';\n${hosts[label].code}`)(...Object.values(scope));
    return { ...api, draft, requests, errors, downloads, warnings, controller, chat: scope.chat };
}

async function fixture(t, label, requireVersion = false) {
    const root = mkdtempSync(join(tmpdir(), 'matrix-'));
    const chats = join(root, 'chats');
    mkdirSync(join(chats, 'Demo'), { recursive: true });
    const file = join(chats, 'Demo', 'sample.jsonl');
    writeFileSync(file, initial.map(row => JSON.stringify(row)).join('\n'));
    const app = express();
    app.use(express.json(), (req, _res, next) => {
        req.user = { profile: { handle: 'synthetic' }, directories: { root, chats, backups: join(root, 'backups') } };
        next();
    });
    app.use('/api/chats', hosts[label].router);
    app.use('/rollback', hosts.old.router);
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    let calls = 0;
    const model = async (_req, res) => {
        calls++;
        ready.resolve();
        await release.promise;
        res.json({ choices: [{ message: { content: 'synthetic reply' } }] });
    };
    if (label === 'new') app.use('/jobs', backgroundRouter);
    // Optional maintenance window: the regular wrapper passes untagged requests
    // directly to the provider. Restrict just this experimental generation route
    // to versioned background jobs until all old tabs have been drained.
    if (requireVersion) app.post('/generate', (req, res, next) => {
        let meta;
        try { meta = JSON.parse(decodeURIComponent(req.get('X-ST-Background'))); } catch { /* unversioned */ }
        if (meta?.runtime !== 1 || !meta.version) return res.status(409).json({ error: 'reload_required' });
        next(); // The owner still validates the version, input and account.
    });
    app.post('/generate', label === 'new' ? withBackgroundGeneration(model) : model);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        release.resolve();
        server.closeAllConnections();
        server.close();
        rmSync(root, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (route, body) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    return { base, ready, release, calls: () => calls, post,
        status: () => post('/jobs', { ...job, action: 'status' }),
        rows: () => readFileSync(file, 'utf8').split('\n').map(s => JSON.parse(s)) };
}

async function tabAfterRollback(base, background) {
    const tab = openTab('new', base);
    await tab.getChat();
    await assert.rejects(tab.sendGenerationRequest('normal', { prompt: 'question' }, { background }));
    assert.equal(tab.requests.at(-1).status, 503);
}

for (const front of ['old', 'new']) for (const back of ['old', 'new']) {
    test(`client ${front}, server ${back}`, { timeout: 10000 }, async t => {
        const f = await fixture(t, back);
        const tab = openTab(front, f.base);
        const peer = openTab(front, f.base);
        await Promise.all([tab.getChat(), peer.getChat()]);
        assert.equal(tab.requests[0].delta, back === 'new' ? 'splice-v1' : null);
        assert.equal(!!tab.requests[0].version, back === 'new');
        const managed = front === 'new' && back === 'new';
        const control = managed && installBackgroundRuntime(createBackgroundRuntime());
        if (front === 'new' && back === 'old') {
            assert.equal(tab.errors[0].message, 'Missing chat version');
            assert.equal(tab.chat.length, 0);
            assert.equal(await tab.saveChat(), false);
            assert.equal(tab.requests.length, 1);
        } else {
            assert.equal(tab.errors.length, 0);
            assert.equal(tab.chat[0].mes, 'question');
            const meta = managed && { ...job, version: tab.getChatVersion(), runtime: 1,
                turn: digest(effectInput(tab.chat, job.integrity)), promptHash: digest(tab.chat[0].mes) };
            const background = meta ? { 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) } : {};
            const request = tab.sendGenerationRequest('normal', { prompt: 'question' }, { background });
            request.catch(() => {});
            await Promise.race([f.ready.promise, request.then(() => assert.fail('premature result'))]);
            const live = await f.status();
            if (managed) {
                assert.equal((await live.json()).state, 'running');
                await assert.rejects(peer.sendGenerationRequest('normal', {}, { background }));
                assert.equal(peer.requests.at(-1).status, 409);
                control.pause();
                assert.equal(control.rollback(), false);
                tab.controller.abort();
                await assert.rejects(request, { name: 'AbortError' });
                f.release.resolve();
                let status;
                for (let i = 0; i < 100; i++) {
                    status = await f.status();
                    if ((await status.json()).state === 'saved') break;
                    await sleep(15);
                }
                assert.equal(f.rows().at(-1).mes, 'synthetic reply');
                await tab.syncRemoteChat(status.headers.get('X-ST-Chat-Version'), tab.captureChatSession());
                assert.equal(tab.chat.length, 1);
                assert.equal(tab.warnings.length, 1);
                tab.warnings[0][2].onclick();
                assert.match(tab.downloads[0], /local unsent/);
                peer.chat[0].mes = 'stale edit';
                assert.equal(await peer.saveChat(), false);
                assert.equal(peer.requests.at(-1).status, 409);
                assert.equal(control.rollback(), true);
                await tabAfterRollback(f.base, background);
                assert.equal((await (await f.status()).json()).state, 'saved');
                const fresh = openTab('new', f.base);
                await fresh.getChat();
                assert.equal(fresh.chat.at(-1).mes, 'synthetic reply');
            } else {
                if (back === 'old') assert.equal(live.status, 404);
                else assert.equal((await live.json()).state, 'none');
                f.release.resolve();
                const answer = await request;
                tab.chat.push({ name: 'Demo', is_user: false, mes: answer.choices[0].message.content });
                await tab.saveChat();
                assert.equal(tab.requests.at(-1).status, back === 'new' ? 409 : 200);
                assert.equal(tab.chat.at(-1).mes, 'synthetic reply');
                assert.equal(tab.errors.length, back === 'new' ? 1 : 0);
            }
        }
        const status = await f.status();
        if (back === 'old') assert.equal(status.status, 404);
        else assert.equal((await status.json()).state, managed ? 'saved' : 'none');
        const rollback = await f.post('/rollback/get', address);
        assert.equal(rollback.status, 200);
        assert.deepEqual(await rollback.json(), f.rows());
        assert.equal(f.rows().length, front === back ? 3 : 2);
        assert.equal(f.rows()[1].mes, 'question');
        assert.equal(tab.draft.value, 'local unsent');
        assert.equal(f.calls(), front === 'new' && back === 'old' ? 0 : 1);
        console.log({ front, back, calls: f.calls(), diskMessages: f.rows().length - 1, status: tab.requests.map(r => r.status) });
    });
}

test('during a guarded rollout, refuse unversioned generation before the provider sees it', { timeout: 8000 }, async t => {
    const f = await fixture(t, 'new', true);
    const tab = openTab('old', f.base);
    await tab.getChat();
    f.release.resolve();
    await assert.rejects(tab.sendGenerationRequest('normal', { prompt: 'question' }), { error: 'reload_required' });
    assert.equal(tab.requests.at(-1).status, 409);
    assert.equal(tab.draft.value, 'local unsent');
    assert.equal(f.calls(), 0);
    assert.equal((await (await f.status()).json()).state, 'none');
    assert.deepEqual(f.rows(), initial);
    const current = openTab('new', f.base);
    await current.getChat();
    const meta = { ...job, runtime: 1, version: current.getChatVersion(), turn: digest(effectInput(current.chat, job.integrity)), promptHash: digest('question') };
    const control = installBackgroundRuntime(createBackgroundRuntime());
    const send = data => current.sendGenerationRequest('normal', {}, { background: { 'X-ST-Background': encodeURIComponent(JSON.stringify(data)) } });
    await assert.rejects(send({ ...meta, version: 'obsolete' }));
    assert.equal(current.requests.at(-1).status, 409);
    assert.equal(f.calls(), 0);
    const answer = await send(meta);
    assert.equal(answer.choices[0].message.content, 'synthetic reply');
    assert.equal(f.calls(), 1);
    await f.post('/jobs', { ...job, action: 'detach' });
    for (let i = 0; i < 100 && (await (await f.status()).json()).state !== 'saved'; i++) await sleep(15);
    assert.equal((await (await f.status()).json()).state, 'saved');
    control.pause();
    assert.equal(control.rollback(), true);
    assert.equal((await (await f.post('/rollback/get', address)).json()).at(-1).mes, 'synthetic reply');
});

for (const back of ['old', 'new']) {
    test(`upstream foreground reply lost before delivery, server ${back}`, { timeout: 8000 }, async t => {
        const f = await fixture(t, back);
        const tab = openTab('old', f.base);
        await tab.getChat();
        const request = tab.sendGenerationRequest('normal', { prompt: 'question' });
        const disconnected = assert.rejects(request, { name: 'AbortError' });
        await f.ready.promise;
        tab.controller.abort();
        await disconnected;
        f.release.resolve();
        // Re-open via the original getChat function. A foreground response
        // that was never delivered cannot be recovered from either server.
        await tab.getChat();
        assert.equal(tab.draft.value, 'local unsent');
        assert.deepEqual(tab.chat, initial.slice(1));
        assert.deepEqual(f.rows(), initial);
        const status = await f.status();
        if (back === 'new') assert.equal((await status.json()).state, 'none');
        else assert.equal(status.status, 404);
        assert.equal(f.calls(), 1);
        assert.deepEqual(await (await f.post('/rollback/get', address)).json(), initial);
    });
}
