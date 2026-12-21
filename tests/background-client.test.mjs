// node --test tests/background-client.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { sha256 } from 'js-sha256';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { effectInput } from '../public/scripts/util/background-effect-input.js';

const source = (readFileSync(new URL('../public/scripts/util/background-polling.js', import.meta.url), 'utf8') + '\n' +
    readFileSync(new URL('../public/scripts/background-generation.js', import.meta.url), 'utf8'))
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const script = readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
const declarations = parse(script, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n);
const groupSource = readFileSync(new URL('../public/scripts/group-chats.js', import.meta.url), 'utf8');
const groupCode = parse(groupSource, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
    .filter(n => ['captureGroupSession', 'getGroupSaveSession', 'saveGroupChat', 'writeGroupChat'].includes(n.id?.name))
    .map(n => groupSource.slice(n.start, n.end)).join('\n');
const dispatchGuard = declarations.find(n => n.id?.name === 'Generate').body.body.find(n => n.id?.name === 'assertDispatch');
function declaration(name) {
    const node = declarations.find(n => n.id?.name === name);
    return script.slice(node.start, node.end);
}

function client(remote = [{ chat_metadata: { integrity: 'new' } }, { mes: 'remote' }], overrides = {}) {
    const handlers = {}, timers = new Map(), calls = [], panels = new Set(), warnings = [];
    const chat = [{ is_user: true, send_date: 'today', mes: 'hi' }];
    const characters = [{ name: 'Bob', avatar: 'Bob.png', chat: 'A' }];
    const chat_metadata = { integrity: 'abc' };
    let reloads = 0, seq = 0, generating = false, now = 0;
    const on = (event, fn) => { handlers[event] = fn; };
    const noop = () => {};
    const scope = {
        loadedChat: { avatar: 'Bob.png', fileName: 'A', version: 'v1', integrity: 'abc', baseline: sha256(JSON.stringify([{}, chat])) },
        this_edit_mes_id: undefined, is_delete_mode: false, isChatSaving: false, areChatSavesPaused: false, chatLoadFailed: false, isChatLoading: false, chatLoadCount: 0, unconfirmedMessages: new WeakSet(), unknownTurns: new WeakSet(),
        groups: [{ id: 'g', chat_id: 'A' }], groupChatLoadGeneration: 1, groupSaveSession: undefined, editGroup: noop,
        cancelDebouncedChatSave: noop, saveTokenCache: noop, DEFAULT_SAVE_EDIT_TIMEOUT: 1000,
        waitUntilCondition: async test => { if (!test()) throw Error('busy'); },
        resetChatView: noop, getChatResult: () => { reloads++; }, refreshSwipeButtons: noop, saveItemizedPrompts: noop, ensureMessageMediaIsArray: noop,
        sha256, effectInput, getStringHash: () => 42, characters, this_chid: 0, chat, chat_metadata, chatLoadGeneration: 0, selected_group: null, main_api: 'openai',
        getGeneratingApi: () => 'test', getGeneratingModel: () => 'test', getRequestHeaders: () => ({}),
        isGenerating: () => generating,
        accountStorage: { getItem: noop }, eventSource: { on, emit: noop }, event_types: { CHAT_CHANGED: 'change' },
        window: { addEventListener: on }, toastr: { warning: text => warnings.push(text), info: noop, error: noop }, uuidv4: () => `id${++seq}`,
        performance: { now: () => now },
        setTimeout(fn, delay) { timers.set(fn, delay); return fn; }, clearTimeout: fn => timers.delete(fn),
        document: {
            addEventListener: on, querySelector: noop,
            createElement: () => ({ style: {}, append(...children) { (this.children ??= []).push(...children); }, remove() { panels.delete(this); } }),
            getElementById(id) {
                if (id === 'send_form') return { before(panel) { panel.isConnected = true; panels.add(panel); } };
                if (id === 'background_generation') return { addEventListener: noop };
                return [...panels].find(panel => panel.id === id);
            },
        },
        fetch(url, options) {
            if (url === '/api/chats/get') return Promise.resolve({ ok: true, headers: { get: () => 'v2' },
                json: async () => remote });
            return new Promise((resolve, reject) => {
                calls.push({ url, ...JSON.parse(options.body), signal: options.signal, reject,
                    answer: (data, ok = true, status = ok ? 200 : 409) => resolve({ ok, status, headers: { get: () => 'v2' }, json: async () => data }) });
            });
        },
        streamingProcessor: null, t: String.raw, compressRequest: async x => x, console: { error: noop }, ...overrides,
    };
    const methods = ['startChatLoad', 'watchChatLoads', 'captureChatSession', 'hasUnconfirmedGeneration', 'chatSnapshot', 'ensureSwipes', 'syncMesToSwipe', 'installChat', 'syncRemoteChat',
        'getChatVersion', 'hasChatSaveConflict', 'ChatSaveDeadline', 'writeChatSnapshot', 'writeConditionalChat', 'saveChatConditional',
        'saveChat', 'captureDispatchChat', 'fetchGeneration', 'saveUserMessage', 'UserMessageSaveError', 'saveGenerationResult', 'GenerationSaveError'];
    const api = Function(...Object.keys(scope), `'use strict';\n${source}\n${methods.map(declaration).join('\n')}\n${groupCode}
        function getCurrentChatId() { return groups[0].chat_id; }
        if (selected_group) getGroupSaveSession().loading = false; // fixture starts with an installed chat
        function groupSender() {
            const single = false, groupSave = ChatSaveDeadline.current(), groupFailure = groupSave.saveFailure;
            function assertTarget() { if (!groupSave.owns()) throw Error('stale target'); }
            ${script.slice(dispatchGuard.start, dispatchGuard.end)}
            const headers = { 'X-ST-Generation': encodeURIComponent(JSON.stringify({ mode: 'group' })) };
            return () => fetchGeneration('/generate', { headers, body: '{}', assertTarget: assertDispatch });
        }
        return { groupSender, saveGroupChat, initBackgroundGeneration, cancelBackground, interruptedBackground, saveChat,
        saveChatConditional, saveUserMessage, saveGenerationResult, captureDispatchChat, fetchGeneration, hasChatSaveConflict, saving: () => isChatSaving,
        capture: captureBackgroundTurn, installBackgroundScheduling, captureChatSession, finishBackground, registerBackgroundEffect, schedulePluginEffects, processBackgroundEffects,
        metadata: () => chat_metadata, updateMetadata: patch => { chat_metadata = { ...chat_metadata, ...patch }; }, begin: beginBackground };`)(...Object.values(scope));
    return { ...api, session: scope.loadedChat, chat, chat_metadata, characters, handlers, calls, panels, timers, warnings, reloads: () => reloads,
        generating: value => { generating = value; },
        fire(delay) { for (const [fn, ms] of timers) if (ms === delay) { timers.delete(fn); now += delay; fn(); return; } assert.fail(`No timer for ${delay}`); } };
}

function webUpload() {
    return { fileContent: 'body', file: { name: 'websearch - hi - 123.txt', size: 4, url: '/user/files/456_42.txt' } };
}

const imagePath = '/user/images/Synthetic/search-result-123.png';
const encodeHeader = data => encodeURIComponent(JSON.stringify(data));
const generationHeaders = version => ({ 'X-ST-Generation': encodeHeader({ mode: 'chat', avatar: 'Bob.png', file: 'A', version }) });

for (const mode of ['file', 'media', 'both', 'late edit', 'lost', 'changed file', 'changed extra']) {
    test(`WebSearch commit and dispatch: ${mode}`, async () => {
        const c = client();
        const last = c.chat[0];
        last.extra = { untouched: { value: 1 } };
        const check = c.captureDispatchChat();
        const attach = () => check.attachWebSearch(last, 'hi', mode === 'file' ? [] : [imagePath], mode === 'media' ? undefined : webUpload());
        const commit = attach();
        await tick();
        assert.equal(c.calls.length, 1);
        assert.equal(c.calls[0].url, '/api/chats/save');
        assert.throws(() => check(generationHeaders('v1')));
        if (mode === 'late edit') last.mes = 'late edit';
        if (mode === 'lost') c.calls[0].reject(Error('lost'));
        else c.calls[0].answer({ version: 'v2' });
        if (mode === 'late edit' || mode === 'lost') {
            await assert.rejects(commit);
            assert.equal(last.mes, mode === 'late edit' ? 'late edit' : 'hi');
            assert.throws(() => check(generationHeaders('v1')));
        } else {
            const extra = await commit;
            assert.deepEqual(extra.untouched, { value: 1 });
            if (mode !== 'media') {
                assert.deepEqual(extra.files, [webUpload().file]);
                assert.equal(extra.fileLength, 6);
            }
            if (mode !== 'file') assert.deepEqual(extra.media, [{ url: imagePath, type: 'image', title: 'hi' }]);
            await assert.rejects(attach());
            if (mode === 'changed extra') extra.untouched.value++;
            if (mode === 'changed file') extra.files[0].url = '/user/files/other.txt';
            if (mode.startsWith('changed')) assert.throws(() => check(generationHeaders('v2')));
            else assert.equal(check(generationHeaders('v2')), 'v2');
        }
        assert.equal(c.calls.length, 1);
    });
}

for (const mode of ['foreign row', 'wrong query', 'previous', 'bad url', 'bad size', 'extra field', 'remote image', 'traversal', 'pre-existing', 'forged']) {
    test(`WebSearch rejects ${mode} before saving`, async () => {
        const c = client();
        const last = c.chat[0];
        const previous = { ...last };
        c.chat.unshift(previous);
        if (mode === 'pre-existing') last.extra = { files: [{ name: 'existing' }] };
        const check = c.captureDispatchChat();
        const file = webUpload();
        if (mode === 'bad url') file.file.url = '/user/files/456_41.txt';
        if (mode === 'bad size') file.file.size++;
        if (mode === 'extra field') file.file.text = 'injected';
        if (mode === 'forged') last.extra = { files: [file.file] };
        const images = mode === 'remote image' ? ['https://invalid.test/search-result-123.png'] : mode === 'traversal' ? ['/user/images/../search-result-123.png'] : [];
        const before = structuredClone(c.chat);
        const message = mode === 'foreign row' ? { ...last } : mode === 'previous' ? previous : last;
        await assert.rejects(check.attachWebSearch(message, mode === 'wrong query' ? 'other' : 'hi', images, file));
        assert.deepEqual(c.chat, before);
        assert.equal(c.calls.length, 0);
    });
}

for (const mode of ['metadata', 'variables', 'attachment', 'stale job', 'wrong turn', 'missing header', 'account', 'candidate', 'extra', 'unknown', 'unconfirmed']) {
    test(`scheduled prompt and adapter ownership: ${mode}`, async () => {
        let account = 'one', models = 0;
        const c = client(undefined, { fetch: async (url, init) => {
            if (url === '/api/chats/save') return Response.json({ version: JSON.parse(init.body).version === 'v1' ? 'v2' : 'v3' });
            await init.beforeGeneration();
            init.assertTarget(init.headers);
            models++;
            return new Response();
        } });
        c.installBackgroundScheduling({ getAccount: () => account, scheduler: {} });
        const strict = c.captureChatSession();
        const check = c.captureDispatchChat();
        const turn = c.capture(check);
        if (mode === 'attachment') await check.attachWebSearch(c.chat[0], 'hi', [imagePath], webUpload());
        else {
            c.chat_metadata.plugin = 'confirmed';
            assert.equal(await c.saveChat(), true);
        }
        assert.equal(strict(), false);
        const job = c.begin('normal', 0, null, new AbortController().signal, turn);
        const headers = { ...generationHeaders('v2'), ...job.headers };
        if (mode === 'stale job') c.finishBackground(job.id);
        if (mode === 'account') account = 'two';
        if (mode === 'candidate') c.chat[0].swipes = ['hi', 'new'];
        if (mode === 'extra') c.chat[0].extra = { data: true };
        if (mode === 'variables') c.chat[0].variables = [{ template: 2 }];
        if (mode === 'unknown') c.session.saveUnknown = true;
        if (mode === 'missing header') delete headers['X-ST-Background'];
        if (mode === 'wrong turn') headers['X-ST-Background'] = encodeHeader({ ...JSON.parse(decodeURIComponent(headers['X-ST-Background'])), turn: 'forged' });
        c.chat_metadata.late = true;
        if (!['unknown', 'unconfirmed'].includes(mode)) assert.equal(await c.saveChat(), true);
        const send = () => c.fetchGeneration('/generate', { headers, assertTarget: check });
        if (['metadata', 'variables', 'attachment'].includes(mode)) {
            await send();
            for (const value of Object.values(headers)) assert.equal(JSON.parse(decodeURIComponent(value)).version, 'v3');
            assert.equal(models, 1);
        } else {
            await assert.rejects(send());
            assert.equal(models, 0);
        }
    });
}

test('scheduled turn is single use, superseded preparation and late edits cannot take ownership', async () => {
    const c = client();
    c.installBackgroundScheduling({ getAccount: () => 'one', scheduler: {} });
    const stale = c.capture();
    const fresh = c.capture();
    const begin = turn => c.begin('normal', 0, null, new AbortController().signal, turn);
    assert.throws(() => begin(stale));
    const job = begin(fresh);
    assert.equal(job.ownsTurn(), true);
    c.chat[0].swipes = ['hi', 'other'];
    const save = c.saveChat();
    await tick();
    c.calls[0].answer({ version: 'v2' });
    await save;
    assert.equal(job.ownsTurn(), false);
    c.chat.push({ mes: 'draft' });
    assert.equal(job.ownsPrompt(), false);
    c.finishBackground(job.id);
    c.chat.pop();
    delete c.chat[0].swipes;
    const restore = c.saveChat();
    await tick();
    c.calls[1].answer({ version: 'v3' });
    await restore;
    assert.throws(() => begin(fresh));
});

function sender(c) {
    const assertTarget = c.captureDispatchChat();
    const intent = { mode: 'chat', avatar: 'Bob.png', file: 'A', version: c.session.version };
    const headers = { 'X-ST-Generation': encodeURIComponent(JSON.stringify(intent)) };
    return () => c.fetchGeneration('/generate', { headers, body: '{}', assertTarget });
}

test('a queued plugin times out without owning or replaying the in-flight write', async () => {
    const c = client();
    const owner = c.saveChatConditional();
    const lock = c.session.pending;
    await tick();
    assert.ok(lock && c.saving());
    assert.ok(c.calls[0].signal instanceof AbortSignal);
    await assert.rejects(c.saveChatConditional({ throwOnFailure: true }), { code: 'save_wait_timeout' });
    const waiting = c.saveChat({ throwOnFailure: true });
    const [ownerTimer, waiterTimer] = c.timers.keys();
    waiterTimer();
    await assert.rejects(waiting, { code: 'save_wait_timeout' });
    assert.equal(c.hasChatSaveConflict(), false);
    assert.equal(c.session.pending, lock);
    assert.ok(c.saving() && c.timers.has(ownerTimer));
    c.chat[0].mes = 'local edit';
    c.calls[0].answer({ version: 'v2' });
    assert.notEqual(await owner, false);
    await tick();
    assert.equal(c.saving(), false);
    assert.equal(c.chat[0].mes, 'local edit');
    assert.equal(c.calls.length, 1);
    assert.equal(c.timers.size, 0);
});

test('compression timeout expires before POST and cannot start a write later', async () => {
    const gate = Promise.withResolvers();
    const c = client(undefined, { compressRequest: () => gate.promise });
    const saving = c.saveChatConditional({ throwOnFailure: true });
    c.fire(30000);
    await assert.rejects(saving, { code: 'save_wait_timeout' });
    gate.resolve({ body: '{}' });
    await tick();
    assert.equal(c.session.pending, undefined);
    assert.equal(c.saving(), false);
    assert.equal(c.calls.length, 0);
    assert.equal(c.hasChatSaveConflict(), false);
});

for (const stage of ['before ping', 'after ping']) test(`dispatch wait is bounded ${stage}, late ACK never resumes the POST`, async () => {
    let writes = 0, models = 0, save;
    const gate = Promise.withResolvers();
    const c = client(undefined, { fetch: async (url, init) => {
        if (url === '/api/chats/save') { writes++; return gate.promise; }
        if (stage === 'after ping') save = c.saveChat();
        await init.beforeGeneration();
        init.assertTarget(init.headers);
        models++;
        return new Response();
    } });
    const send = sender(c);
    if (stage === 'before ping') save = c.saveChat();
    const post = send();
    await tick();
    const lock = c.session.pending;
    const wait = [...c.timers].find(([, ms]) => ms > 0 && ms <= 15000);
    assert.ok(lock && wait);
    wait[0]();
    await assert.rejects(post, error => error.code === 'save_wait_timeout' && error.error.message.includes('未发送生成请求'));
    assert.equal(c.session.pending, lock);
    gate.resolve(Response.json({ version: 'v2' }));
    assert.equal(await save, true);
    await tick();
    assert.deepEqual([writes, models, c.timers.size], [1, 0, 0]);
});

for (const late of ['success', 'edit', 'switch', 'lost', 'invalid']) test('unknown plugin save keeps real ownership and quarantines old dispatch: ' + late, async () => {
    const c = client();
    const send = sender(c);
    c.chat_metadata.plugin = 'submitted';
    const owner = c.saveChatConditional();
    const lock = c.session.pending;
    await tick();
    const queued = c.saveChat();
    c.fire(30000);
    assert.equal(await owner, false);
    assert.match(c.warnings[0], /结果未知/);
    assert.ok(c.saving() && c.hasChatSaveConflict());
    assert.equal(c.session.pending, lock);
    assert.equal(c.calls[0].signal.aborted, false);
    assert.equal(c.session.version, 'v1');
    await assert.rejects(c.saveChat({ throwOnFailure: true }), { code: 'save_result_unknown' });
    if (late === 'edit') { c.chat[0].mes = 'new edit'; c.updateMetadata({ plugin: 'newer' }); }
    if (late === 'switch') c.characters[0].avatar = 'Other.png';
    if (late === 'lost') c.calls[0].reject(new TypeError('lost ACK'));
    else c.calls[0].answer(late === 'invalid' ? {} : { version: 'v2' });
    await lock;
    assert.equal(await queued, false);
    await tick();
    assert.equal(c.saving(), false);
    assert.equal(c.session.pending, undefined);
    assert.equal(c.session.version, ['success', 'edit'].includes(late) ? 'v2' : 'v1');
    await assert.rejects(send(), e => e.error.message.includes('未发送生成请求'));
    assert.equal(c.calls.length, 1);
    if (late === 'edit') {
        assert.equal(c.chat[0].mes, 'new edit');
        assert.equal(c.metadata().plugin, 'newer');
        const next = c.saveChat();
        await tick();
        assert.equal(c.calls[1].version, 'v2');
        assert.equal(c.calls[1].chat[1].mes, 'new edit');
        c.calls[1].answer({ version: 'v3' });
        assert.equal(await next, true);
    } else if (late === 'success') {
        const fresh = sender(c)();
        assert.equal(c.calls[1].url, '/generate');
        c.calls[1].answer({});
        await fresh;
        assert.equal(c.calls.length, 2);
    } else if (late !== 'switch') {
        assert.equal(await c.saveChat(), false);
        await assert.rejects(sender(c)(), e => e.code === 'save_result_unknown');
        assert.equal(c.calls.length, 1);
    }
    assert.equal(c.timers.size, 0);
});

test('a manual group 500 cannot offer force or bypass plugin quarantine', async () => {
    const c = client(undefined, { selected_group: 'g' });
    const save = c.saveGroupChat('g', true);
    await tick();
    assert.equal(await c.saveChatConditional(), false);
    c.calls[0].answer({ error: 'integrity' }, false, 500);
    assert.equal(await save, false);
    assert.match(c.warnings[0], /结果未知/);
    await assert.rejects(c.saveChatConditional({ throwOnFailure: true }), { code: 'save_result_unknown' });
    assert.equal(await c.saveGroupChat('g', true, true), false);
    await assert.rejects(c.groupSender()(), { code: 'save_result_unknown' });
    assert.equal(c.calls.length, 1);
});

for (const group of [false, true]) {
    for (const scenario of ['400', '409', '500', '503', 'late success', 'late rejection', 'late 500', 'switch']) {
        test(`${group ? 'group' : 'single'} plugin save and pending dispatch: ${scenario}`, async () => {
            const groups = [{ id: 'g', chat_id: 'A' }];
            const c = client(undefined, { selected_group: group ? 'g' : null, groups });
            const prepare = () => group ? c.groupSender() : sender(c);
            const send = prepare();
            const save = c.saveChatConditional({ throwOnFailure: true });
            await tick();
            const request = c.calls[0];
            assert.equal(request.url, group ? '/api/chats/group/save' : '/api/chats/save');
            const late = scenario.startsWith('late') || scenario === 'switch';
            const status = ({ 'late success': 200, 'late rejection': 400, 'late 500': 500, switch: 200 })[scenario] ?? Number(scenario);
            const waiting = late || status >= 500 ? assert.rejects(send()) : undefined;
            if (late) {
                c.fire(30000);
                await assert.rejects(save, { code: 'save_result_unknown' });
                assert.ok(c.saving());
                await assert.rejects(prepare()(), { code: 'save_result_unknown' });
                if (group) assert.equal(await c.saveGroupChat('g', true), false);
                if (scenario === 'switch') {
                    groups[0].chat_id = 'B';
                    c.characters[0].chat = 'B';
                }
                c.chat[0].mes = 'new edit';
            }
            // A 5xx is not an integrity rejection even if the body says it is.
            request.answer(status === 200 ? { ok: true, version: 'v2' } : { error: status === 409 ? 'version_conflict' : 'integrity' }, status === 200, status);
            if (!late) {
                if (status >= 500) await assert.rejects(save, { code: 'save_result_unknown' });
                else assert.equal(await save, false);
            }
            await waiting;
            await tick();
            assert.equal(c.saving(), false);
            assert.equal(c.chat[0].mes, late ? 'new edit' : 'hi');
            assert.equal(c.calls.length, 1);
            assert.equal(c.timers.size, 0);
            if (status >= 500) {
                await assert.rejects(prepare()(), { code: 'save_result_unknown' });
                assert.equal(await c.saveChatConditional(), false);
                assert.equal(c.calls.length, 1);
            } else if (scenario !== 'switch') {
                if (group || status === 200) {
                    const next = c.saveChatConditional();
                    await tick();
                    assert.equal(c.calls[1].chat[1].mes, c.chat[0].mes);
                    c.calls[1].answer({ ok: true, version: 'v3' });
                    assert.notEqual(await next, false);
                } else {
                    assert.equal(c.session.conflict, true);
                    assert.equal(c.session.saveUnknown, false);
                }
            }
        });
    }
}

for (const group of [false, true]) test(`generation save refuses a concurrent edit: ${group ? 'group' : 'single'}`, async () => {
    const c = client(undefined, { selected_group: group ? 'g' : null });
    const save = c.saveChatConditional({ beforeGeneration: true });
    await tick();
    c.chat[0].mes = 'concurrent edit';
    c.calls[0].answer({ ok: true, version: 'v2' });
    assert.equal(await save, false);
    assert.equal(c.chat[0].mes, 'concurrent edit');
    assert.equal(c.calls[0].chat[1].mes, 'hi');
    assert.equal(c.calls.length, 1);
});

for (const caller of ['saveUserMessage', 'saveGenerationResult']) test(`${caller} rejects a snapshot edited before the ACK`, async () => {
    const c = client();
    const saving = c[caller](c.chat[0]);
    await tick();
    c.chat[0].mes = 'changed after submit';
    c.calls[0].answer({ ok: true, version: 'v2' });
    await assert.rejects(saving, /save was not confirmed/);
    assert.equal(c.session.version, 'v2');
    assert.equal(c.chat[0].mes, 'changed after submit');
    assert.equal(c.calls[0].chat[1].mes, 'hi');
    assert.equal(await c.saveChatConditional(), false);
    assert.equal(c.calls.length, 1);
});

for (const caller of ['saveUserMessage', 'saveGenerationResult']) test(`${caller} retains unknown ACK cause and blocks the next save`, async () => {
    const c = client();
    const saving = c[caller](c.chat[0]);
    await tick();
    c.calls[0].reject(new TypeError('lost ACK'));
    await assert.rejects(saving, e => e.cause?.code === 'save_result_unknown');
    assert.equal(await c.saveChatConditional(), false);
    assert.equal(c.calls.length, 1);
});

const saved = { state: 'saved', id: 'id1', date: 'today', count: 1 };

test('SSE error event rejects partial streams and releases the reader', async () => {
    const source = readFileSync(new URL('../public/scripts/sse-stream.js', import.meta.url), 'utf8');
    const code = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body
        .map(n => n.declaration ?? n).filter(n => ['EventSourceStream', 'getEventSourceStream', 'readEventSource'].includes(n.id?.name))
        .map(n => source.slice(n.start, n.end)).join('\n');
    const read = Function('power_user', `${code}\nreturn readEventSource;`)({});
    const body = new Response('data: first\n\nevent: error\ndata: {"message":"failed"}\n\n').body;
    const iterator = read(body);
    assert.equal((await iterator.next()).value, 'first');
    await assert.rejects(iterator.next(), /stream/i);
    await tick();
    assert.equal(body.locked, false);
});

test('late stop and interruption from an old owner cannot act on the next request', () => {
    const c = client();
    const old = new AbortController(), next = new AbortController();
    c.begin('normal', 0, null, old.signal);
    c.begin('normal', 0, null, next.signal);
    c.interruptedBackground('id1');
    c.cancelBackground(old.signal);
    assert.equal(c.calls.length, 0);
    assert.equal(c.timers.size, 0);
    c.cancelBackground(next.signal);
    assert.deepEqual(c.calls.map(x => [x.id, x.action]), [['id2', 'cancel']]);
});

test('repeated reconnect cancels obsolete polls and never reloads over an edited user message', async () => {
    const c = client();
    c.initBackgroundGeneration();
    c.handlers.online();
    c.calls[0].answer(saved);
    c.chat[0].mes = 'unsaved edit';
    c.calls[1].answer(saved);
    await tick();
    assert.equal(c.reloads(), 0);
    assert.equal(c.calls[0].signal.aborted, true);
    assert.deepEqual([...c.timers.values()], [15000]);
});

test('reconnecting after an offline question edit never reloads the answer to the old question', async () => {
    const c = client();
    c.chat[0].mes = 'edited while offline';
    c.initBackgroundGeneration();
    c.calls[0].answer({ ...saved, promptHash: sha256(JSON.stringify('hi')) });
    await tick();
    assert.equal(c.reloads(), 0);
});

test('idle version polling and reconnect refresh a clean device, ignoring an obsolete response', async () => {
    const c = client();
    c.initBackgroundGeneration();
    c.calls[0].reject(new Error('offline'));
    await tick();
    c.fire(4000);
    c.handlers.online();
    c.calls[2].answer({ state: 'none' });
    await tick();
    assert.equal(c.reloads(), 1);
    assert.equal(c.chat[0].mes, 'remote');
    c.calls[1].answer({ state: 'running', id: 'obsolete' });
    await tick();
    assert.equal(c.panels.size, 0);
    c.fire(15000);
    c.calls[3].answer({ state: 'none' });
    await tick();
    assert.equal(c.reloads(), 1);
    c.handlers.pagehide();
    assert.equal(c.timers.size, 0);
});

test('interrupted tasks warn once per watcher and never issue model or retry requests', async () => {
    const c = client();
    c.initBackgroundGeneration();
    c.calls[0].answer({ state: 'interrupted', id: 'old' });
    await tick();
    c.fire(15000);
    c.calls[1].answer({ state: 'interrupted', id: 'old' });
    await tick();
    assert.deepEqual(c.calls.map(r => r.action), ['status', 'status']);
    assert.equal(c.warnings.length, 1);
    assert.match(c.warnings[0], /未自动重发/);
});

test('an interruption retries status discovery even after a prolonged outage', async () => {
    const c = client();
    c.begin('normal', 0, null, new AbortController().signal);
    c.interruptedBackground('id1');
    c.fire(250);
    for (let i = 0; i < 5; i++) {
        c.calls.at(-1).reject(new TypeError('offline'));
        await tick();
        c.fire(4000);
    }
    assert.equal(c.calls.at(-1).id, 'id1');
    c.calls.at(-1).answer(saved);
    await tick();
    assert.equal(c.reloads(), 1);
});

test('pagehide clears polling and an initial transient status failure can recover', async () => {
    const c = client();
    c.initBackgroundGeneration();
    c.calls[0].reject(new TypeError('offline'));
    await tick();
    c.fire(4000);
    c.calls[1].answer({ ...saved, state: 'running' });
    await tick();
    assert.equal(c.panels.size, 1);
    c.handlers.pagehide();
    assert.equal(c.timers.size, 0);
    c.handlers.pageshow({ persisted: true });
    c.calls.at(-1).answer(saved);
    await tick();
    assert.equal(c.reloads(), 1);
});

for (const change of ['none', 'edited', 'other task', 'wrong prompt', 'other reply', 'pending', 'metadata', 'replaced', 'version']) {
    test(`interrupted stream waits for cleanup and recovers only the owned draft: ${change}`, async () => {
        const c = client([{ chat_metadata: { integrity: 'new' } }, { is_user: true, send_date: 'today', mes: 'hi' },
            { mes: 'complete', extra: { background_id: change === 'other reply' ? 'id2' : 'id1' } }]);
        c.begin('normal', 0, null, new AbortController().signal);
        const message = { mes: 'partial', extra: { background_draft: 'id1' } };
        c.chat.push(message);
        c.session.interruptedDraft = { id: 'id1', message, baseline: sha256(JSON.stringify([{}, c.chat])), version: 'v1' };
        c.generating(true);
        c.interruptedBackground('id1');
        c.fire(250);
        c.calls[0].answer(saved);
        await tick();
        if (change === 'edited') message.mes = 'local edit';
        if (change === 'pending') c.session.pending = Promise.resolve();
        if (change === 'metadata') c.updateMetadata({ unsaved: true });
        if (change === 'replaced') c.chat[1] = structuredClone(message);
        if (change === 'version') c.session.version = 'v-other';
        c.generating(false);
        c.fire(1500);
        c.calls[1].answer({ ...saved, id: change === 'other task' ? 'id2' : 'id1', integrity: 'abc',
            promptHash: sha256(JSON.stringify(change === 'wrong prompt' ? 'other' : 'hi')) });
        await tick();
        assert.equal(c.reloads(), Number(change === 'none'));
        assert.equal(c.chat.at(-1).mes, change === 'none' ? 'complete' : message.mes);
        assert.equal(c.warnings.length, Number(change !== 'none'));
        assert.deepEqual([...c.timers.values()], [15000]);
    });
}

test('a partial local draft with no stream provenance stays protected after cleanup', async () => {
    const c = client();
    c.begin('normal', 0, null, new AbortController().signal);
    c.chat.push({ mes: 'partial' });
    c.generating(true);
    c.interruptedBackground('id1');
    c.fire(250);
    c.calls[0].answer(saved);
    await tick();
    c.generating(false);
    c.fire(1500);
    c.calls[1].answer(saved);
    await tick();
    assert.equal(c.reloads(), 0);
    assert.equal(c.chat.at(-1).mes, 'partial');
    assert.equal(c.warnings.length, 1);
    assert.deepEqual([...c.timers.values()], [15000]);
});

test('plugin metadata replacement while saving preserves the acknowledgement and plugin state', async () => {
    const c = client();
    c.chat.push({ mes: 'rendered', extra: { background_id: 'id1' } });
    const save = c.saveChat();
    await tick();
    c.updateMetadata({ plugin: true });
    c.calls.at(-1).answer({ ok: true, version: 'v2', integrity: 'rotated' });
    await save;
    assert.deepEqual(c.metadata(), { integrity: 'rotated', plugin: true });
});

test('background header binds the original question without sending it in plaintext', () => {
    const c = client();
    c.chat[0].mes = '🙂 合成问题\n'.repeat(5000);
    const owner = c.begin('normal', 0, null, new AbortController().signal);
    const encoded = owner.headers['X-ST-Background'];
    const meta = JSON.parse(decodeURIComponent(encoded));
    assert.equal(meta.promptHash, createHash('sha256').update(JSON.stringify(c.chat[0].mes)).digest('hex'));
    assert.ok(encoded.length < 1024);
    c.chat.push({ mes: 'partial' });
    assert.equal(owner.ownsPrompt(), true);
    c.chat[0].mes = 'changed during streaming';
    assert.equal(owner.ownsPrompt(), false);
});

test('prompt editing during asynchronous assembly invalidates dispatch without cancelling the next owner', () => {
    const c = client();
    const turn = c.capture();
    c.chat[0].mes = 'changed before sending';
    const current = new AbortController();
    c.begin('normal', 0, null, current.signal);
    assert.throws(() => c.begin('normal', 0, null, new AbortController().signal, turn), /聊天已变化/);
    c.cancelBackground(current.signal);
    assert.deepEqual(c.calls.map(x => [x.id, x.action]), [['id1', 'cancel']]);
});

test('a late non-streaming reply no longer owns an edited, replaced or switched turn', () => {
    const c = client();
    const owner = c.begin('normal', 0, null, new AbortController().signal);
    assert.equal(owner.ownsTurn(), true);
    c.characters[0].chat = 'B';
    assert.equal(owner.ownsTurn(), false);
    c.characters[0].chat = 'A';
    c.chat[0].mes = 'changed';
    assert.equal(owner.ownsTurn(), false);
    c.chat[0] = { ...c.chat[0], mes: 'hi' };
    assert.equal(owner.ownsTurn(), false);
});

test('background conflict keeps unsaved edits visible and never triggers forced overwrite or reload', async () => {
    const c = client();
    c.chat.push({ mes: 'my reply', extra: { background_id: 'id1' } });
    const save = c.saveChat();
    await tick();
    c.chat[0].mes = 'unsaved';
    c.calls[0].answer({ error: 'background_conflict' }, false);
    await save;
    assert.equal(c.warnings.length, 1);
    assert.equal(c.reloads(), 0);
    assert.equal(c.calls.length, 1);
    assert.deepEqual(c.chat.map(m => m.mes), ['unsaved', 'my reply']);
});

test('save acknowledgement updates only its originating chat and stale 409 does not reload another avatar', async () => {
    const c = client();
    c.chat.push({ mes: 'rendered', extra: { background_id: 'id1' } });
    const first = c.saveChat();
    await tick();
    c.calls[0].answer({ ok: true, version: 'v2', integrity: 'rotated' });
    await first;
    assert.equal(c.chat_metadata.integrity, 'rotated');
    const next = c.saveChat();
    await tick();
    c.characters[0].avatar = 'Other.png';
    c.calls[1].answer({ error: 'background_saved' }, false);
    await next;
    assert.equal(c.reloads(), 0);
});

for (const change of ['context marker', 'world timers', 'other metadata', 'timer and variables', 'metadata', 'edit', 'saved edit', 'conflict', 'reload', 'integrity', 'foreign header', 'runtime', 'pending', 'foreground', 'long edit', 'late edit', 'swipe', 'variables', 'unsaved variables', 'nested variables']) {
    test('dispatch across prompt and adapter saves: ' + change, async () => {
        const c = client();
        const session = c.session;
        if (change === 'long edit') c.chat.unshift({ mes: 'x'.repeat(1024 * 1024) });
        const encode = value => encodeURIComponent(JSON.stringify(value));
        const decode = value => JSON.parse(decodeURIComponent(value));
        const requests = [];
        const code = ['ChatSaveDeadline', 'chatSnapshot', 'captureDispatchChat', 'fetchGeneration'].map(declaration).join('\n');
        const api = Function('loadedChat', 'chat', 'chat_metadata', 'sha256', 'fetch', code + '\n' +
            'const selected_group = null, getChatVersion = () => loadedChat.version, hasChatSaveConflict = () => loadedChat.conflict;' +
            'return { check: captureDispatchChat(), fetchGeneration, reload: () => { loadedChat = { ...loadedChat }; } };',
        )(session, c.chat, c.chat_metadata, sha256, async (url, options) => {
            requests.push(options.headers);
            return new Response();
        });
        const target = { avatar: session.avatar, file: session.fileName, version: api.check() };
        const headers = { 'X-ST-Generation': encode({ ...target, mode: 'chat' }) };
        if (change !== 'foreground') headers['X-ST-Background'] = encode({ ...target, integrity: 'abc',
            runtime: change === 'runtime', file: change === 'foreign header' ? 'B' : 'A' });
        if (change === 'saved edit') c.chat[0].mes = 'changed';
        if (change === 'swipe') c.chat[0].swipe_id = 1;
        if (change === 'variables') c.chat[0].variables = [{ count: 1 }];
        if (change === 'nested variables') c.chat[0].extra = { variables: 'changed' };
        c.chat_metadata.plugin = true;
        const save = c.saveChat();
        await tick();
        const send = () => api.fetchGeneration('/generate', { headers, assertTarget: api.check });
        const pending = change === 'pending' && send();
        assert.equal(requests.length, 0);
        c.calls[0].answer({ version: 'v2' });
        assert.equal(await save, true);
        if (change === 'context marker') c.chat_metadata.lastInContextMessageId = 7;
        if (change === 'other metadata') c.chat_metadata.variables = { count: 2 };
        if (['world timers', 'timer and variables'].includes(change)) c.chat_metadata.timedWorldInfo = { sticky: { key: 1 } };
        if (change === 'timer and variables') c.chat[0].variables = [{ unsaved: true }];
        if (['late edit', 'unsaved variables'].includes(change)) api.check(headers);
        if (change === 'unsaved variables') c.chat[0].variables = [{ count: 2 }];
        if (['edit', 'long edit', 'late edit'].includes(change)) c.chat[0].mes = 'changed';
        if (change === 'conflict') session.conflict = true;
        if (change === 'reload') api.reload();
        if (change === 'integrity') c.chat_metadata.integrity = 'other';
        if (['context marker', 'world timers', 'metadata', 'pending', 'foreground', 'variables'].includes(change)) {
            await (pending || send());
            assert.equal(requests.length, 1);
            for (const value of Object.values(requests[0])) assert.equal(decode(value).version, 'v2');
        } else {
            await assert.rejects(send(), e => e.error?.message.includes('未发送生成请求'));
            assert.equal(requests.length, 0);
        }
    });
}

const variableSource = readFileSync(new URL('../public/scripts/variables.js', import.meta.url), 'utf8');
const variableFunctions = parse(variableSource, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
    .filter(n => ['getLocalVariable', 'listVariablesCallback'].includes(n.id?.name))
    .map(n => variableSource.slice(n.start, n.end)).join('\n');

for (const mode of ['read', 'list', 'reorder', 'late metadata', 'array order', 'missing key', 'insert', 'delete', 'candidate', 'switch', 'unchanged']) {
    test('dispatch save barrier: ' + mode, async () => {
        const c = client();
        c.chat.unshift({ mes: 'old', swipe_id: 0, swipes: ['old', 'new'] });
        const check = c.captureDispatchChat();
        c.updateMetadata({ plugin: { a: 1, b: ['one', 'two'] } });
        const save = c.saveChat();
        await tick();
        assert.equal(c.calls.length, 1);
        assert.equal(c.calls[0].file_name, 'A');
        assert.equal(c.calls[0].url, '/api/chats/save');
        const stored = c.calls[0].chat[0].chat_metadata;
        if (mode === 'read' || mode === 'list') {
            const variables = Function('chat_metadata', 'extension_settings', 'slashCommandReturnHelper',
                variableFunctions + '\nreturn { getLocalVariable, listVariablesCallback };')(
                c.metadata(), { variables: { global: {} } }, { doReturn: (_, rows) => rows });
            if (mode === 'read') assert.equal(variables.getLocalVariable('missing'), '');
            else assert.deepEqual(await variables.listVariablesCallback({ scope: 'local' }), []);
        }
        if (mode === 'reorder') c.updateMetadata({ plugin: { b: ['one', 'two'], a: 1 } });
        if (mode === 'array order') c.metadata().plugin.b.reverse();
        if (mode === 'missing key') delete c.metadata().plugin.a;
        if (mode === 'insert') c.chat.unshift({ mes: 'new' });
        if (mode === 'delete') c.chat.shift();
        if (mode === 'candidate') c.chat[0].swipes[1] = 'edited';
        if (mode === 'switch') c.characters[0].chat = 'B';
        c.calls[0].answer({ version: 'v2' });
        assert.equal(await save, mode !== 'switch');
        if (mode === 'late metadata') {
            assert.equal(check(), 'v2'); // dispatchHeaders before the adapter yields
            await tick();
            c.metadata().plugin.a++;
        }
        const headers = generationHeaders(mode === 'late metadata' ? 'v2' : 'v1');
        const send = c.fetchGeneration('/generate', { headers, body: '{}', assertTarget: check });
        const accepted = ['read', 'list', 'reorder', 'unchanged'].includes(mode);
        if (c.calls.length === 2) c.calls[1].answer({});
        if (accepted) {
            await send;
            assert.deepEqual(c.metadata(), stored);
            assert.equal(c.calls.length, 2);
            assert.equal(c.calls[1].url, '/generate');
            assert.equal(JSON.parse(decodeURIComponent(headers['X-ST-Generation'])).version, 'v2');
        } else {
            await assert.rejects(send, e => e.error?.message.includes('未发送生成请求'));
            assert.equal(c.calls.length, 1);
        }
    });
}

for (const group of [false, true]) {
    test(`dispatch after pending save targets one ${group ? 'group' : 'single'} chat`, async () => {
        const c = client(undefined, { selected_group: group ? 'g' : null });
        const send = group ? c.groupSender() : sender(c);
        const save = c.saveChatConditional({ throwOnFailure: true });
        await tick();
        const result = send();
        await tick();
        assert.equal(c.calls.length, 1);
        const request = c.calls[0];
        assert.equal(request.url, group ? '/api/chats/group/save' : '/api/chats/save');
        assert.equal(group ? request.id : request.file_name, 'A');
        request.answer({ ok: true, version: 'v2' });
        assert.notEqual(await save, false);
        await tick();
        assert.equal(c.calls.length, 2);
        assert.equal(c.calls[1].url, '/generate');
        c.calls[1].answer({});
        await result;
        assert.equal(c.calls.length, 2);
    });
}
