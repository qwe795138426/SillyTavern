import * as diagnostics from '../public/scripts/runtime-errors.js';
// node --test tests/chat-version.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'acorn';
import express from 'express';
import { gzip } from 'fflate';
import { gunzipSync } from 'node:zlib';
import { createChatDelta, serializeChatRows } from '../public/scripts/util/chat-delta.js';
import { backgroundRouter, withBackgroundGeneration } from '../src/background-generation.js';

Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
    SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: process.env.ST_TEST_INTEGRITY ?? 'true' });
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'st-version-config-'));
const config = path.join(sandbox, 'config.yaml');
fs.writeFileSync(config, '{}');
const { setConfigFilePath } = await import('../src/util.js');
setConfigFilePath(config);
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const { router, trySaveChat } = await import('../src/endpoints/chats.js');
const { router: characters } = await import('../src/endpoints/characters.js');
const headers = { 'Content-Type': 'application/json' };
const target = { avatar_url: 'Bob.png', file_name: 'A' };
const rows = (mes = 'original') => [{ chat_metadata: { integrity: 'same' } }, { name: 'Alice', is_user: true, send_date: '2026-01-01T12:00:00Z', mes }];
const jsonl = chat => chat.map(x => JSON.stringify(x)).join('\n');

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-versions-'));
    const file = (account = 'a', name = 'A') => path.join(root, account, 'chats', 'Bob', name + '.jsonl');
    for (const account of ['a', 'b']) {
        fs.mkdirSync(path.dirname(file(account)), { recursive: true });
        fs.writeFileSync(file(account), jsonl(rows()));
    }
    const avatar = path.join(root, 'a', 'characters', 'Bob.png');
    fs.mkdirSync(path.dirname(avatar), { recursive: true });
    fs.writeFileSync(avatar, 'synthetic placeholder');
    let calls = 0;
    const app = express();
    app.use(express.json({ limit: '8mb' }), (req, res, next) => {
        const account = req.get('account') === 'b' ? 'b' : 'a';
        const directories = Object.fromEntries(['chats', 'backups', 'groupChats', 'characters', 'thumbnailsAvatar'].map(key => [key, path.join(root, account, key)]));
        req.user = { directories, profile: { handle: account } };
        next();
    });
    app.use('/api/chats', router);
    app.use('/api/characters', characters);
    app.use('/jobs', backgroundRouter);
    app.post('/generate', withBackgroundGeneration((req, res) => {
        calls++;
        res.json({ choices: [{ message: { content: 'simulated' } }] });
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { force: true, recursive: true }); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const post = (route, body, account = 'a') => fetch(url + '/api/chats/' + route, {
        method: 'POST', headers: { ...headers, account }, body: JSON.stringify({ ...target, ...body }),
    });
    const load = async (name = 'A', account) => {
        const result = await post('get', { file_name: name }, account);
        assert.equal(result.status, 200);
        return { version: result.headers.get('X-ST-Chat-Version'), chat: await result.json() };
    };
    return { app, file, avatar, url, post, load, calls: () => calls };
}

test('an acknowledged metadata save carries the original running status receipt across the header check', async t => {
    const f = await fixture(t);
    const { updateEffect } = await import('../src/background-effects.js');
    const { effectInput } = await import('../public/scripts/util/background-effect-input.js');
    const user = { directories: { root: path.resolve(f.file(), '../../..') }, profile: { handle: 'a' } };
    const chat = [...rows(), { mes: 'synthetic', is_user: false, swipe_id: 0 }];
    fs.writeFileSync(f.file(), jsonl(chat));
    const { version } = await f.load();
    const reply = createHash('sha256').update(JSON.stringify(effectInput(chat.slice(1), 'same'))).digest('hex');
    const body = { ordinary: true, op: 'anima.status', reply };
    const rpc = (action, current) => updateEffect(user, f.file(), current, { ...body, action, version: current });
    body.token = rpc('claim', version).token;
    assert.equal(rpc('start', version).state, 'running');
    chat[0].chat_metadata.note = 'metadata only';
    await trySaveChat(chat, f.file(), false, 'a', 'Bob', '', undefined, { version, user });
    const next = (await f.load()).version;
    assert.notEqual(next, version);
    assert.equal(rpc('check', next).state, 'running');
    assert.equal(rpc('done', next).state, 'done');
    assert.equal(rpc('claim', next).state, 'done');
    assert.equal(f.calls(), 0);
});

test('a missing chat target fails before creating a directory or returning a new version', async t => {
    const f = await fixture(t);
    for (const body of [undefined, {}, { avatar_url: 'Other.png' }, { file_name: 'missing' }]) {
        const response = await fetch(f.url + '/api/chats/get', { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(response.status, 400);
        assert.equal(response.headers.get('X-ST-Chat-Version'), null);
    }
    assert.equal(fs.existsSync(path.resolve(f.file(), '../../Other')), false);
});

// Run the actual host functions in independent scopes, with DOM effects captured
// and requests routed to the same temporary Express instance.
const source = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
const groupSource = fs.readFileSync(new URL('../public/scripts/group-chats.js', import.meta.url), 'utf8');
const groupCode = parse(groupSource, { ecmaVersion: 'latest', sourceType: 'module' }).body.map(n => n.declaration ?? n)
    .filter(n => ['captureGroupSession', 'loadGroupChat', 'getGroupChat', 'getGroupSaveSession', 'saveGroupChat', 'writeGroupChat'].includes(n.id?.name))
    .map(n => groupSource.slice(n.start, n.end)).join('\n');
const names = ['startChatLoad', 'watchChatLoads', 'startChatOpen', 'setChatLoading', 'fetchGeneration', 'captureDispatchChat', 'ensureSwipes', 'syncMesToSwipe', 'installChat', 'chatSnapshot', 'captureChatSession', 'syncRemoteChat', 'getChat', 'getChatVersion', 'hasChatSaveConflict', 'GenerationRefusal', 'ChatSaveDeadline', 'writeChatSnapshot', 'writeConditionalChat', 'saveChat', 'saveChatConditional', 'reloadCurrentChatUnsafe', 'renameGroupOrCharacterChat'];
const code = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body.map(n => n.declaration ?? n)
    .filter(n => names.includes(n.id?.name)).map(n => source.slice(n.start, n.end)).join('\n');
function tab(f, intercept = async (_url, result) => result, group = false) {
    const noop = () => {};
    const requests = [], warnings = [], downloads = [], errors = [];
    const draft = { id: 'send_textarea', value: '' };
    const scope = {
        ...diagnostics,
        createChatDelta, serializeChatRows, finishBackground: noop, interruptedBackground: noop,
        sha256: text => createHash('sha256').update(text).digest('hex'), this_edit_mes_id: undefined, is_delete_mode: false,
        isGenerating: () => false, document: { querySelector: noop, getElementById: () => draft, querySelectorAll: () => [draft] },
        resetChatView: noop, refreshSwipeButtons: noop,
        chatLoadCount: 0, chatOpenCount: 0, isChatLoading: false, areChatSavesPaused: false, chatLoadFailed: false, reloadAfterChatLoadError: error => { throw error; },
        loadedChat: undefined, chatLoadGeneration: 0, isChatSaving: false, selected_group: group ? 'g' : null, this_chid: 0, unconfirmedMessages: new WeakSet(),
        groupChatLoadGeneration: 0, groupSaveSession: undefined, groups: [{ id: 'g', chat_id: 'A', members: [] }], unknownTurns: new WeakSet(),
        validateGroup: noop, unshallowGroupMembers: noop, loadItemizedPrompts: noop, editGroup: noop, printMessages: noop,
        chatElement: { find: () => ({ remove: noop }) },
        characters: [{ name: 'Bob', avatar: 'Bob.png', chat: 'A' }], chat: [], chat_metadata: {}, streamingProcessor: null,
        unshallowCharacter: noop, getChatResult: noop, getRequestHeaders: () => headers, ensureMessageMediaIsArray: noop,
        uuidv4: () => 'upgraded', t: String.raw, eventSource: { emit: noop }, event_types: {}, debounce_timeout: {},
        delay: () => new Promise(noop), console: { warn: noop, error: error => errors.push(error) }, compressRequest: f.compress ?? (async x => x),
        waitUntilCondition: noop, DEFAULT_SAVE_EDIT_TIMEOUT: 10, cancelDebouncedChatSave: noop, saveItemizedPrompts: noop, saveTokenCache: noop,
        getCurrentChatId: () => group ? scope.groups[0].chat_id : scope.characters[0].chat, equalsIgnoreCaseAndAccents: () => false,
        $: () => ({ val: noop }), createOrEditCharacter: noop, download: (...args) => downloads.push(args),
        toastr: { warning: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
        async fetch(url, init) {
            // Inspect gzip and parse benchmark bodies only after timing ends.
            const request = f.compress ? { url, body: init.body } : { url, ...JSON.parse(init.body) };
            requests.push(request);
            const result = await fetch(f.url + url, init);
            request.status = result.status;
            return intercept(url, result);
        },
    };
    const api = Function(...Object.keys(scope), `'use strict';\n${code}\n${groupCode}
        function updateChatMetadata(value) { chat_metadata = value; }
        return { ${names.join(',')}, getGroupChat, saveGroupChat, captureGroupSession, metadata: () => chat_metadata };`)(...Object.values(scope));
    let notification = 0;
    return { ...api, draft, requests, warnings, errors, downloads, chat: scope.chat, groups: scope.groups,
        async sync() {
            const ticket = ++notification;
            const current = api.captureChatSession();
            const status = await scope.fetch('/jobs', { method: 'POST', headers, body: JSON.stringify({
                avatar: scope.characters[0].avatar, file: scope.characters[0].chat, action: 'status',
            }) });
            assert.equal(status.status, 200);
            await status.json();
            return api.syncRemoteChat(status.headers.get('X-ST-Chat-Version'), () => ticket === notification && current());
        },
        open(name = 'A') { scope.characters[0].chat = name; return api.getChat(); } };
}

function longHistory(count = 1024) {
    const history = [{ user_name: 'unused', character_name: 'unused', chat_metadata: { integrity: 'same', variable: [1] } }];
    for (let i = 0; i < count; i++) {
        const mes = `段落 ${i} 🙂\n` + Array.from({ length: 5 }, (_, part) => createHash('sha256').update(`${i}-${part}`).digest('hex')).join(' ');
        const send_date = `2026-01-01T12:00:00Z-${i}`;
        const is_user = i % 2 !== 0;
        history.push({ name: is_user ? 'Alice' : 'Bob', is_user, send_date, mes, extra: { plugin: { index: i } },
            ...is_user ? {} : { swipe_id: 0, swipes: [mes], swipe_info: [{ send_date, extra: {} }] } });
    }
    return history;
}

test('long chat: measure identical full and incremental operations with compression and compare each JSONL reload', async t => {
    const f = await fixture(t);
    const compression = fs.readFileSync(new URL('../public/scripts/request-compression.js', import.meta.url), 'utf8')
        .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    f.compress = Function('gzip', compression + `\nsetRequestCompressionConfig({ enabled: true, minPayloadSize: 262144, maxPayloadSize: 8388608, timeout: 4000 }); return compressRequest;`)(gzip);
    const seed = jsonl(longHistory());
    const full = tab(f, (url, response) => {
        if (!url.endsWith('/get')) return response;
        const headers = new Headers(response.headers);
        headers.delete('X-ST-Chat-Delta'); // older version-aware server / proxy
        return new Response(response.body, { headers });
    });
    const delta = tab(f);
    const rename = fs.renameSync;
    const writes = [];
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to.endsWith('.jsonl')) writes.push(fs.statSync(from).size);
        return rename(from, to);
    });
    const edits = {
        append: c => c.chat.push({ is_user: true, mes: 'append 中文🙂', extra: { plugin: 0 } }),
        edit: c => { c.chat[201].mes = 'earlier\nmessage'; c.chat[201].extra.plugin.index = 5; },
        delete: c => c.chat.splice(410, 2),
        metadata: c => { c.metadata().variable.push({ summary: 'synthetic' }); },
        fallback: c => { c.chat[1].mes += 'x'; c.chat[999].mes += 'y'; },
    };
    const times = new Map();
    for (let pass = 0; pass < 3; pass++) {
        for (const name of ['A', 'B']) fs.writeFileSync(f.file('a', name), seed);
        await Promise.all([full.open('A'), delta.open('B')]);
        for (const [op, edit] of Object.entries(edits)) {
            const stats = {};
            for (const c of pass % 2 ? [delta, full] : [full, delta]) {
                edit(c);
                const start = performance.now();
                const before = writes.length;
                assert.notEqual(await c.saveChatConditional(), false);
                const ms = performance.now() - start;
                assert.equal(writes.length, before + 1);
                const req = c.requests.at(-1);
                assert.equal(req.status, 200);
                const plain = typeof req.body === 'string' ? req.body : gunzipSync(req.body).toString();
                assert.equal(!!JSON.parse(plain).delta, c === delta && op !== 'fallback');
                const mode = c === full ? 'full' : 'delta';
                const key = `${op} ${mode}`;
                if (!times.has(key)) times.set(key, []);
                times.get(key).push(ms);
                stats[mode] = { raw: Buffer.byteLength(plain), wire: Buffer.byteLength(req.body), written: writes.at(-1) };
                if (pass === 2) t.diagnostic(`${key} ${JSON.stringify(stats[mode])} medianMs=${times.get(key).sort((a, b) => a - b)[1].toFixed(2)}`);
            }
            const [a, b] = await Promise.all([f.load('A'), f.load('B')]);
            assert.deepEqual(b.chat, a.chat);
            assert.deepEqual(b.chat.slice(1), JSON.parse(JSON.stringify(delta.chat)));
            assert.deepEqual(b.chat[0].chat_metadata, delta.metadata());
            assert.equal(stats.full.written, stats.delta.written);
            assert.equal(stats.delta.written, Buffer.byteLength(jsonl(b.chat)));
            if (op !== 'fallback') assert.ok(stats.delta.wire < stats.full.wire / 10);
        }
    }
});

for (const group of [false, true]) test(`post-commit 500 quarantines ${group ? 'group' : 'single'} saves and dispatch until a verified reload`, async t => {
    const f = await fixture(t);
    const file = group ? path.resolve(f.file(), '../../../groupChats/A.jsonl') : f.file();
    if (group) {
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, jsonl(rows()));
    }
    let switched = false;
    const c = tab(f, (url, response) => {
        if (switched && url.endsWith('/group/get')) c.groups[0].chat_id = 'B';
        return response;
    }, group);
    const open = () => group ? c.getGroupChat('g') : c.open();
    const send = () => c.fetchGeneration('/generate', { method: 'POST', body: '{}', assertTarget: group ? c.captureGroupSession() : c.captureDispatchChat(),
        headers: { ...headers, 'X-ST-Generation': encodeURIComponent(JSON.stringify(group ? { mode: 'group' }
            : { mode: 'chat', avatar: target.avatar_url, file: 'A', version: c.getChatVersion() })) } });
    await open();
    c.chat[0].mes = 'committed';
    const rename = fs.renameSync;
    let writes = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
        const result = rename(from, to);
        if (to === file && ++writes === 1) throw Error('synthetic failure AFTER rename');
        return result;
    });
    await assert.rejects(c.saveChatConditional({ throwOnFailure: true }), { code: 'save_result_unknown' });
    assert.equal(c.requests.at(-1).status, 500);
    const committed = fs.readFileSync(file, 'utf8');
    assert.equal(JSON.parse(committed.split('\n')[1]).mes, 'committed');
    c.chat[0].mes = 'new local edit';
    const blocked = async () => {
        const requests = c.requests.length;
        assert.equal(await c.saveChatConditional(), false);
        assert.equal(await (group ? c.saveGroupChat('g', true) : c.saveChat()), false);
        await assert.rejects(send());
        assert.equal(c.requests.length, requests);
        assert.equal(c.chat[0].mes, 'new local edit');
        assert.deepEqual([writes, f.calls()], [1, 0]);
        assert.equal(fs.readFileSync(file, 'utf8'), committed);
    };
    await blocked();
    // A different remote revision, or a failed group GET, isn't a receipt.
    if (group) {
        fs.writeFileSync(file, 'not-json');
        await assert.rejects(open(), /Could not load group chat: HTTP 500/);
        assert.equal(c.requests.at(-1).status, 500);
        fs.writeFileSync(file, committed);
        await blocked();
        switched = true;
        await open();
        assert.equal(c.requests.at(-1).status, 200);
        assert.equal(c.groups[0].chat_id, 'B');
        switched = false;
        c.groups[0].chat_id = 'A';
    } else {
        fs.writeFileSync(file, jsonl(rows('different revision')));
        await c.sync();
        fs.writeFileSync(file, committed);
    }
    await blocked();
    const draft = structuredClone(c.chat[0]);
    await open();
    assert.equal(c.chat[0].mes, 'committed');
    assert.deepEqual([writes, f.calls()], [1, 0]);
    c.chat[0] = draft;
    assert.notEqual(await c.saveChatConditional(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1]).mes, draft.mes);
    assert.equal((await send()).status, 200);
    assert.deepEqual([writes, f.calls()], [2, 1]);
});

test('long chat: failed atomic write keeps the old base and queued edits advance only on acknowledgement', async t => {
    const f = await fixture(t);
    fs.writeFileSync(f.file(), jsonl(longHistory(180)));
    const c = tab(f);
    await c.open();
    const old = await f.load();
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === f.file()) throw Error('synthetic write failure');
        return rename(from, to);
    });
    c.chat.push({ is_user: true, mes: 'queued' });
    assert.equal(await c.saveChat(), false);
    assert.equal(c.requests.at(-1).status, 500);
    assert.equal(c.getChatVersion(), old.version);
    assert.deepEqual(await f.load(), old);
    mock.mock.restore();
    const queued = c.chat.at(-1);
    assert.equal(await c.saveChat(), false, '500 cannot authorize a blind retry even if rename actually failed');
    assert.equal(c.requests.length, 2);
    await c.open();
    assert.equal(c.getChatVersion(), old.version);
    c.chat.push(queued);
    const retry = c.saveChat();
    c.chat[8].extra.plugin.index = 'later';
    assert.deepEqual(await Promise.all([retry, c.saveChat()]), [true, true]);
    assert.deepEqual(c.requests.map(r => r.url), ['get', 'save', 'get', 'save', 'save'].map(name => '/api/chats/' + name));
    assert.deepEqual(c.requests.filter(r => r.url.endsWith('/save')).map(r => [r.status, r.delta.baseCount, r.delta.start]), [[500, 180, 180], [200, 180, 180], [200, 181, 8]]);
    const disk = await f.load();
    assert.deepEqual(disk.chat.slice(1), c.chat);
});

test('long chat: legacy normalization falls back once, explicit snapshots and new branches remain full', async t => {
    const f = await fixture(t);
    const history = longHistory(180);
    for (const item of history.slice(1)) delete item.swipe_info;
    fs.writeFileSync(f.file(), '\uFEFF' + jsonl(history).replaceAll('\n', '\r\n') + '\r\n');
    const c = tab(f);
    await c.open();
    c.metadata().note = 'legacy';
    assert.equal(await c.saveChat(), true);
    assert.ok(c.requests.at(-1).chat);
    assert.deepEqual((await f.load()).chat, c.requests.at(-1).chat);
    c.metadata().note = 'updated';
    assert.equal(await c.saveChat(), true);
    assert.ok(c.requests.at(-1).delta);
    const version = c.getChatVersion();
    assert.equal(await c.saveChat({ chatName: 'branch' }), true);
    assert.equal(c.requests.at(-1).version, 'new');
    assert.equal(c.getChatVersion(), version);
    assert.deepEqual((await f.load('branch')).chat, c.requests.at(-1).chat);
    assert.equal(await c.saveChat({ chatData: c.chat }), true);
    assert.ok(c.requests.at(-1).chat);
    assert.equal(c.requests.at(-1).version, version);
});

test('long chat: malformed ranges, wrong digest, mixed protocols and cross-user versions cannot write', async t => {
    const f = await fixture(t);
    const history = longHistory(180);
    fs.writeFileSync(f.file(), jsonl(history));
    const initial = await f.load();
    const delta = { baseCount: 180, header: history[0], start: 180, remove: 0, insert: [], digest: '0'.repeat(64) };
    for (const change of [{ start: -1 }, { start: 1.1 }, { remove: 1 }, { start: 0, remove: 65 }, { insert: [null] }, { header: [] }, { digest: '' }]) {
        assert.equal((await f.post('save', { version: initial.version, delta: { ...delta, ...change } })).status, 400);
    }
    for (const change of [{ chat: history }, { force: true }, { progressId: 'job' }]) {
        assert.equal((await f.post('save', { version: initial.version, delta, ...change })).status, 400);
    }
    for (const version of [initial.version, undefined, 'new', (await f.load('A', 'b')).version]) {
        assert.equal((await f.post('save', { version, delta })).status, 409);
    }
    assert.equal((await f.post('save', { version: initial.version, delta: { ...delta, baseCount: 181 } })).status, 409);
    assert.deepEqual(await f.load(), initial);
});

test('long chat: dropped acknowledgement and exact replay cannot double append or overwrite later edits', async t => {
    const f = await fixture(t);
    fs.writeFileSync(f.file(), jsonl(longHistory(180)));
    const c = tab(f, (url, res) => {
        if (url.endsWith('/save') && res.ok) throw Error('lost acknowledgement');
        return res;
    });
    await c.open();
    c.chat.push({ mes: 'exactly once', is_user: true });
    assert.equal(await c.saveChat(), false);
    const sent = c.requests.at(-1);
    assert.equal(sent.delta.start, 180);
    const saved = await f.load();
    assert.equal(saved.chat.length, 182);
    assert.equal((await f.post('save', sent)).status, 409);
    const other = tab(f);
    await other.open();
    other.chat[11].mes = 'newer';
    assert.equal(await other.saveChat(), true);
    c.chat[20].mes = 'local';
    assert.equal(await c.saveChat(), false);
    assert.ok(c.hasChatSaveConflict());
    assert.equal(c.requests.length, 2, 'an unknown ACK must not trigger another POST');
    const disk = await f.load();
    assert.equal(disk.chat[12].mes, 'newer');
    assert.equal(disk.chat.filter(m => m.mes === 'exactly once').length, 1);
});

test('long chat: replacement during delta read returns conflict, no automatic full retry', async t => {
    const f = await fixture(t);
    const history = longHistory(180);
    fs.writeFileSync(f.file(), jsonl(history));
    const c = tab(f);
    await c.open();
    const original = fs.promises.readFile;
    let changed = false;
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
        const bytes = await original(file, ...args);
        if (!changed && file === f.file()) {
            changed = true;
            history[5].mes = 'remote';
            fs.writeFileSync(file + '.new', jsonl(history));
            fs.renameSync(file + '.new', file);
        }
        return bytes;
    });
    c.chat[2].mes = 'local';
    assert.equal(await c.saveChat(), false);
    assert.equal(c.requests.at(-1).status, 409);
    assert.ok(c.requests.at(-1).delta);
    assert.equal(c.requests.length, 2);
    assert.deepEqual((await f.load()).chat, history);
});

test('long chat: delta metadata survives concurrent background commit and stale editor cannot overwrite it', async t => {
    const f = await fixture(t);
    const history = longHistory(180);
    fs.writeFileSync(f.file(), jsonl(history));
    const c = tab(f);
    await c.open();
    const meta = { name: 'Bob', file: 'A', avatar: 'Bob.png', api: 'custom', id: 'delta-job', count: 180, date: history.at(-1).send_date,
        integrity: 'same', promptHash: createHash('sha256').update(JSON.stringify(history.at(-1).mes)).digest('hex'), version: c.getChatVersion() };
    const response = await fetch(f.url + '/generate', { method: 'POST', body: '{}', headers: { ...headers, 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) } });
    assert.equal(response.status, 200);
    await response.json();
    c.metadata().plugin = { x: 1 };
    assert.equal(await c.saveChat(), true);
    assert.equal(c.requests.at(-1).delta.remove, 0);
    const action = async action => (await fetch(f.url + '/jobs', { method: 'POST', headers, body: JSON.stringify({ ...meta, action }) })).json();
    await action('detach');
    for (let i = 0; i < 100 && (await action('status')).state !== 'saved'; i++) await sleep(5);
    const saved = await f.load();
    assert.deepEqual(saved.chat[0].chat_metadata.plugin, { x: 1 });
    assert.equal(saved.chat.at(-1).mes, 'simulated');
    c.chat[7].mes = 'stale';
    assert.equal(await c.saveChat(), false);
    assert.ok(c.requests.at(-1).delta);
    assert.equal(c.requests.at(-1).status, 409);
    assert.deepEqual(await f.load(), saved);
    assert.equal(f.calls(), 1);
    await c.open();
    c.metadata().plugin.x = 2;
    assert.equal(await c.saveChat(), true);
    assert.ok(c.requests.at(-1).delta);
    const refreshed = await f.load();
    assert.equal(refreshed.chat[0].chat_metadata.plugin.x, 2);
    assert.equal(refreshed.chat.at(-1).mes, 'simulated');
});

if (process.env.ST_TASK_RAG_TEST === '1') test('long chat: task panel follows a disconnected turn through competing saves, compensation and both indexes', async t => {
    const f = await fixture(t);
    const index = await (await import('./fixtures/task-index.mjs')).taskIndex(t, f);
    const history = longHistory(180);
    fs.writeFileSync(f.file(), jsonl(history));
    const a = tab(f), b = tab(f), device = tab(f);
    await Promise.all([a.open(), b.open(), device.open()]);
    device.chat[4].mes = 'local note';
    device.draft.value = 'unsubmitted draft';
    const meta = { name: 'Bob', file: 'A', avatar: 'Bob.png', api: 'custom', id: 'panel-job', count: 180, date: history.at(-1).send_date,
        integrity: 'same', promptHash: createHash('sha256').update(JSON.stringify(history.at(-1).mes)).digest('hex'), version: a.getChatVersion(), effects: ['anima.summary'] };
    const response = await fetch(f.url + '/generate', { method: 'POST', body: '{}', headers: { ...headers, 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) } });
    assert.equal(response.status, 200);
    await response.json();
    assert.equal((await index.tasks()).generation.state, 'ready');
    a.metadata().plugin = 'retained';
    assert.equal(await a.saveChat(), true);
    b.chat[5].mes = 'losing edit';
    assert.equal(await b.saveChat(), false);
    assert.ok(a.requests.at(-1).delta && b.requests.at(-1).delta);
    assert.equal(b.requests.at(-1).status, 409);
    assert.equal(b.chat[5].mes, 'losing edit');
    await fetch(f.url + '/jobs', { method: 'POST', headers, body: JSON.stringify({ ...meta, action: 'detach' }) });
    for (let i = 0; i < 100 && (await index.tasks()).generation.state !== 'saved'; i++) await sleep(10);
    assert.equal((await index.tasks()).plugins[0].state, 'pending');
    await Promise.all([a.sync(), b.open(), device.sync()]);
    const results = await Promise.all([index.compensate(a), index.compensate(b)]);
    assert.ok(results.includes('done'));
    const reopened = tab(f);
    await reopened.open();
    assert.equal(await index.compensate(reopened), 'done');
    await device.sync();
    assert.equal(device.chat[4].mes, 'local note');
    assert.equal(device.draft.value, 'unsubmitted draft');
    assert.ok(device.warnings.length);
    const saved = await f.load();
    assert.equal(saved.chat[0].chat_metadata.plugin, 'retained');
    assert.deepEqual(saved.chat.slice(1, -1), history.slice(1));
    assert.equal(saved.chat.at(-1).mes, 'simulated');
    assert.deepEqual(reopened.chat, saved.chat.slice(1));
    assert.equal(f.calls(), 1);
    assert.deepEqual((await index.tasks()).plugins, [{ op: 'anima.summary', state: 'done' }]);
    await index.verify(saved.chat[0].chat_metadata.summaryVersion);
});

test('render-time swipe normalization leaves legacy assistant messages clean', async t => {
    const f = await fixture(t);
    fs.appendFileSync(f.file(), '\n' + JSON.stringify({ mes: 'legacy', is_user: false }));
    const a = tab(f), b = tab(f);
    await Promise.all([a.open(), b.open()]);
    assert.equal(b.ensureSwipes(b.chat[1]), false);
    a.chat[0].mes = 'remote';
    await a.saveChat();
    await b.sync();
    assert.equal(b.chat[0].mes, 'remote');
    assert.equal(b.warnings.length, 0);
});

test('two devices refresh only changed revisions, including metadata and deletion', async t => {
    const f = await fixture(t);
    const a = tab(f), b = tab(f);
    await Promise.all([a.open(), b.open()]);
    await b.sync();
    assert.equal(b.requests.length, 2);
    a.chat[0].mes = 'remote message';
    a.metadata().plugin = { value: 123 };
    await a.saveChat();
    await b.sync();
    assert.deepEqual(b.chat, a.chat);
    assert.deepEqual(b.metadata(), a.metadata());
    assert.equal(b.getChatVersion(), a.getChatVersion());
    assert.equal(b.warnings.length, 0);
    await b.sync();
    assert.equal(b.requests.filter(r => r.url.endsWith('/get')).length, 2);
    fs.unlinkSync(f.file());
    await b.sync();
    assert.equal(b.warnings.length, 1);
    assert.equal(b.chat[0].mes, 'remote message');
    assert.ok(!fs.existsSync(f.file()));
});

for (const dirty of ['earlier message', 'metadata', 'input', 'persisted draft']) test(`remote changes preserve ${dirty} and allow export or explicit reopen`, async t => {
    const f = await fixture(t);
    const a = tab(f), b = tab(f);
    await a.open();
    a.chat.push({ mes: 'tail', extra: dirty === 'persisted draft' ? { background_draft: 'partial' } : {} });
    await a.saveChat();
    await b.open();
    if (dirty === 'earlier message') b.chat[0].mes = 'offline change';
    if (dirty === 'metadata') b.metadata().pending = { text: 'offline change' };
    if (dirty === 'input') b.draft.value = 'offline change';
    const snapshot = structuredClone([b.chat, b.metadata(), b.draft]);
    a.chat[0].mes = 'remote';
    await a.saveChat();
    await b.sync();
    await b.sync();
    assert.deepEqual([b.chat, b.metadata(), b.draft], snapshot);
    assert.equal(b.warnings.length, 1);
    b.warnings[0][2].onclick();
    assert.ok(b.downloads[0][0].includes(dirty === 'persisted draft' ? 'partial' : 'offline change'));
    await b.open();
    assert.equal(b.chat[0].mes, 'remote');
    assert.equal(b.getChatVersion(), a.getChatVersion());
});

for (const race of ['switch', 'edit', 'newer response', 'stale notification']) test(`remote refresh rechecks after ${race}`, async t => {
    const f = await fixture(t);
    const arrived = Promise.withResolvers(), gate = Promise.withResolvers();
    let wait = false;
    const a = tab(f), b = tab(f, async (url, res) => {
        if (wait && url === (race === 'stale notification' ? '/jobs' : '/api/chats/get')) {
            wait = false;
            arrived.resolve();
            await gate.promise;
        }
        return res;
    });
    await Promise.all([a.open(), b.open()]);
    a.chat[0].mes = 'remote';
    await a.saveChat();
    wait = true;
    const old = b.sync();
    await arrived.promise;
    if (race === 'switch') {
        await b.open('B');
        await b.open('A');
        b.chat[0].mes = 'reopened';
    } else if (race === 'edit') b.chat[0].mes = 'typing';
    else {
        a.chat[0].mes = 'latest';
        await a.saveChat();
        await b.sync();
    }
    gate.resolve();
    await old;
    assert.equal(b.chat[0].mes, race === 'switch' ? 'reopened' : race === 'edit' ? 'typing' : 'latest');
    assert.equal(b.warnings.length, Number(race === 'edit'));
});

test('a pending save and edits during the acknowledgement wait remain protected', async t => {
    const f = await fixture(t);
    const arrived = Promise.withResolvers(), gate = Promise.withResolvers();
    const a = tab(f), b = tab(f, async (url, res) => {
        if (url.endsWith('/save')) { arrived.resolve(); await gate.promise; }
        return res;
    });
    await b.open();
    const pending = b.saveChat();
    await arrived.promise;
    await b.sync();
    assert.equal(b.warnings.length, 1);
    b.chat[0].mes = 'edited while awaiting save';
    await a.open();
    a.chat[0].mes = 'remote';
    await a.saveChat();
    gate.resolve();
    assert.equal(await pending, true);
    await b.sync();
    assert.equal(b.warnings.length, 2);
    assert.equal(b.chat[0].mes, 'edited while awaiting save');
    assert.equal((await f.load()).chat[1].mes, 'remote');
});

test('two tabs race on the same revision, loser can export all local edits and reload explicitly', async t => {
    const f = await fixture(t);
    const tabs = [tab(f), tab(f)];
    await Promise.all(tabs.map(c => c.open()));
    const version = tabs[0].getChatVersion();
    assert.ok(version && version === tabs[1].getChatVersion());
    const results = await Promise.all(tabs.map((c, i) => {
        c.chat[0].mes = `edit-${i}`;
        c.metadata().note = i;
        return c.saveChatConditional();
    }));
    const [winner, loser] = tabs.sort((a, b) => a.requests[1].status - b.requests[1].status);
    assert.equal(results.filter(result => result === false).length, 1);
    assert.deepEqual(tabs.map(c => c.requests[1].status), [200, 409]);
    const disk = await f.load();
    assert.notEqual(disk.version, version);
    assert.equal(disk.version, winner.getChatVersion());
    assert.equal(disk.chat[1].mes, winner.chat[0].mes);
    assert.deepEqual(disk.chat[0].chat_metadata, winner.metadata());
    assert.equal(loser.getChatVersion(), version);
    assert.equal(loser.hasChatSaveConflict(), true);
    assert.match(loser.warnings[0][0], /下载.*重新打开/);
    loser.chat[0].mes += ' continued';
    loser.warnings[0][2].onclick();
    assert.deepEqual(loser.downloads[0][0].split('\n').map(JSON.parse).slice(1), loser.chat);
    assert.equal(await loser.saveChat({ force: true }), false);
    await loser.reloadCurrentChatUnsafe();
    assert.equal(loser.requests.length, 2);
    assert.deepEqual(await f.load(), disk);
    await loser.open();
    assert.equal(loser.hasChatSaveConflict(), false);
    assert.equal(loser.getChatVersion(), disk.version);
    assert.deepEqual(loser.chat, winner.chat);
    assert.deepEqual(tabs.flatMap(c => c.errors), []);
});

test('same-tab saves serialize, late success cannot advance a re-opened session or another chat', async t => {
    const f = await fixture(t);
    const gate = Promise.withResolvers(), arrived = Promise.withResolvers();
    let hold = false;
    const c = tab(f, async (url, result) => {
        if (hold && url.endsWith('/save')) { arrived.resolve(); await gate.promise; }
        return result;
    });
    await c.open();
    c.chat[0].mes = 'first';
    const first = c.saveChat();
    c.chat[0].mes = 'second';
    assert.deepEqual(await Promise.all([first, c.saveChat()]), [true, true]);
    assert.notEqual(c.requests[1].version, c.requests[2].version);
    assert.equal((await f.load()).chat[1].mes, 'second');
    hold = true;
    c.chat[0].mes = 'late';
    const late = c.saveChat();
    await arrived.promise;
    await c.open('B');
    assert.equal(c.getChatVersion(), 'new');
    assert.deepEqual(c.chat, []);
    const disk = await f.load();
    assert.equal((await f.post('save', { ...disk, chat: rows('other') })).status, 200);
    await c.open();
    const current = c.getChatVersion();
    gate.resolve();
    await late;
    assert.equal(c.getChatVersion(), current);
    assert.equal(c.chat[0].mes, 'other');
    assert.deepEqual(c.errors, []);
});

test('lost acknowledgement never authorizes a blind retry or a changed local snapshot', async t => {
    const f = await fixture(t);
    const c = tab(f, (url, result) => {
        if (url.endsWith('/save') && result.ok) throw new TypeError('dropped acknowledgement');
        return result;
    });
    await c.open();
    const initial = c.getChatVersion();
    c.chat[0].mes = 'sent';
    assert.equal(await c.saveChat(), false);
    assert.equal(c.getChatVersion(), initial);
    const persisted = await f.load();
    assert.equal(persisted.chat[1].mes, 'sent');
    assert.equal(c.hasChatSaveConflict(), true);
    const requestCount = c.requests.length;
    c.chat[0].mes = 'additional edits';
    assert.equal(await c.saveChat(), false);
    assert.equal(c.requests.length, requestCount);
    assert.equal((await f.post('save', { version: initial, chat: rows('additional edits') })).status, 409);
    assert.equal(c.hasChatSaveConflict(), true);
    assert.equal(c.chat[0].mes, 'additional edits');
    assert.deepEqual(await f.load(), persisted);
});

test('legacy header, missing or forged versions, force, account isolation and group compatibility', async t => {
    const f = await fixture(t);
    fs.writeFileSync(f.file(), jsonl([{ user_name: 'old' }, { mes: 'legacy' }]));
    const c = tab(f);
    await c.open();
    assert.equal(c.metadata().integrity, 'upgraded');
    assert.equal(await c.saveChat(), true);
    const disk = await f.load();
    assert.equal(disk.chat[0].chat_metadata.integrity, 'upgraded');
    for (const version of [undefined, 'new', null, false, (await f.load('A', 'b')).version]) {
        const result = await f.post('save', { chat: [{}, { mes: 'old client' }], force: true, version });
        assert.equal(result.status, 409);
        assert.equal((await result.json()).error, 'version_conflict');
    }
    await assert.rejects(trySaveChat(rows(), f.file(), true, 'a', 'Bob', ''), /version conflict/);
    assert.deepEqual(await f.load(), disk);
    assert.equal((await f.post('save', { file_name: 'B', chat: rows() })).status, 200);
    assert.equal(await c.saveChat({ chatName: 'B', mesId: 0 }), false);
    assert.equal(c.hasChatSaveConflict(), false);
    assert.equal(await c.saveChat({ chatName: 'C', mesId: 0 }), true);
    assert.equal(c.getChatVersion(), disk.version);
    for (const text of ['first', 'next']) {
        assert.equal((await f.post('group/save', { id: 'group', chat: rows(text) })).status, 200);
        assert.deepEqual(await (await f.post('group/get', { id: 'group' })).json(), rows(text));
    }
});

test('rename and delete require observed version, stale saves cannot resurrect files', async t => {
    const f = await fixture(t);
    const c = tab(f);
    await c.open();
    const old = (await (await f.post('search', { query: '' })).json())[0];
    assert.equal(old.version, c.getChatVersion());
    assert.equal(await c.saveChat(), true);
    const rename = { original_file: 'A.jsonl', renamed_file: 'B.jsonl' };
    for (const version of [undefined, old.version]) {
        assert.equal((await f.post('rename', { ...rename, version })).status, 409);
        assert.equal((await f.post('delete', { chatfile: 'A.jsonl', version })).status, 409);
    }
    const version = c.getChatVersion();
    assert.equal(await c.renameGroupOrCharacterChat({ characterId: '0', oldFileName: 'A', newFileName: 'B' }), true);
    assert.equal(c.getChatVersion(), (await f.load('B')).version);
    assert.notEqual(c.getChatVersion(), version);
    assert.equal((await f.post('save', { version, chat: rows() })).status, 409);
    assert.equal(fs.existsSync(f.file()), false);
    assert.equal(await c.saveChat(), true);
    const current = await f.load('B');
    assert.equal((await f.post('delete', { chatfile: 'B.jsonl', version: current.version })).status, 200);
    assert.equal(await c.saveChat(), false);
    assert.equal(fs.existsSync(f.file('a', 'B')), false);
});

test('character deletion compares the entire observed set before deleting any files', async t => {
    const f = await fixture(t);
    const request = (route, body) => fetch(`${f.url}/api/characters/${route}`, {
        method: 'POST', headers, body: JSON.stringify({ avatar_url: 'Bob.png', ...body }),
    });
    const versions = async () => (await (await request('chats')).json()).map(item => item.version);
    const remove = chat_versions => request('delete', { delete_chats: true, chat_versions });
    const old = await versions();
    assert.deepEqual(old, [(await f.load()).version]);
    assert.equal((await remove()).status, 409);
    assert.equal((await f.post('save', { version: old[0], chat: rows('changed') })).status, 200);
    assert.equal((await remove(old)).status, 409);
    const beforeNewFile = await versions();
    assert.equal((await f.post('save', { file_name: 'B', chat: rows() })).status, 200);
    assert.equal((await remove(beforeNewFile)).status, 409);
    assert.ok(fs.existsSync(f.avatar));
    assert.equal((await f.load()).chat[1].mes, 'changed');
    assert.equal((await remove(await versions())).status, 200);
    assert.equal(fs.existsSync(f.avatar), false);
    assert.equal(fs.existsSync(f.file()), false);
    assert.ok(fs.existsSync(f.file('b')));
});

test('read racing replacement returns a consistent snapshot and version', async t => {
    const f = await fixture(t);
    const original = fs.promises.readFile;
    let replace = true;
    t.mock.method(fs.promises, 'readFile', async function (file, ...args) {
        const raw = await original(file, ...args);
        if (replace && file === f.file()) {
            replace = false;
            fs.writeFileSync(file + '.new', jsonl(rows('new edit')));
            fs.renameSync(file + '.new', file);
        }
        return raw;
    });
    const result = await f.load();
    assert.deepEqual(result.chat, rows('new edit'));
    assert.deepEqual(result, await f.load());
});

test('background commit keeps newer metadata, advances version and rejects old foreground and model requests', async t => {
    const f = await fixture(t);
    const initial = await f.load();
    const meta = { name: 'Bob', file: 'A', avatar: 'Bob.png', api: 'custom', id: 'job', count: 1, date: initial.chat[1].send_date, integrity: 'same',
        promptHash: createHash('sha256').update(JSON.stringify('original')).digest('hex'), version: initial.version };
    const start = () => fetch(f.url + '/generate', { method: 'POST', headers: { ...headers, 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) }, body: '{}' });
    const action = async action => (await fetch(f.url + '/jobs', { method: 'POST', headers, body: JSON.stringify({ ...meta, action }) })).json();
    const version = meta.version;
    meta.version = 'obsolete';
    assert.equal((await start()).status, 409);
    assert.equal(f.calls(), 0);
    meta.version = version;
    assert.equal((await start()).status, 200);
    initial.chat[0].chat_metadata.plugin = 'keep';
    const updated = await (await f.post('save', initial)).json();
    assert.ok(updated.version);
    await action('detach');
    for (let i = 0; i < 100 && (await action('status')).state !== 'saved'; i++) await sleep(5);
    const disk = await f.load();
    assert.notEqual(disk.version, updated.version);
    assert.equal(disk.chat[0].chat_metadata.plugin, 'keep');
    assert.equal(disk.chat[2].mes, 'simulated');
    assert.equal((await f.post('save', { chat: rows('overwrite'), version: updated.version, force: true })).status, 409);
    assert.deepEqual(await f.load(), disk);
    meta.id = 'late';
    assert.equal((await start()).status, 409);
    assert.equal(f.calls(), 1);
});
