import * as diagnostics from '../public/scripts/runtime-errors.js';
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
const groupDeclarations = parse(groupSource, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n);
const groupCode = groupDeclarations.filter(n => ['captureGroupSession', 'getGroupSaveSession', 'saveGroupChat', 'writeGroupChat'].includes(n.id?.name))
    .map(n => groupSource.slice(n.start, n.end)).join('\n');
const dispatchGuard = declarations.find(n => n.id?.name === 'Generate').body.body.find(n => n.id?.name === 'assertDispatch');
const userSaveBlock = declarations.find(n => n.id?.name === 'Generate').body.body
    .find(n => n.type === 'TryStatement' && script.slice(n.start, n.end).includes('await saveUserMessage('));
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
        ...diagnostics,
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
        'getChatVersion', 'hasChatSaveConflict', 'GenerationRefusal', 'ChatSaveDeadline', 'writeChatSnapshot', 'writeConditionalChat', 'saveChatConditional',
        'saveChat', 'captureDispatchChat', 'fetchGeneration', 'saveUserMessage', 'UserMessageSaveError', 'saveGenerationResult', 'GenerationSaveError'];
    const api = Function(...Object.keys(scope), `'use strict';\n${source}\n${methods.map(declaration).join('\n')}\n${groupCode}
        function getCurrentChatId() { return groups[0].chat_id; }
        if (selected_group) getGroupSaveSession().loading = false; // fixture starts with an installed chat
        function groupSender() {
            const ownsScope = captureRuntimeScope(), single = false, groupSave = ChatSaveDeadline.current(), groupFailure = groupSave.saveFailure;
            function assertTarget() { if (!groupSave.owns()) throw Error('stale target'); }
            ${script.slice(dispatchGuard.start, dispatchGuard.end)}
            const headers = { 'X-ST-Generation': encodeURIComponent(JSON.stringify({ mode: 'group' })) };
            return () => fetchGeneration('/generate', { headers, body: '{}', assertTarget: assertDispatch });
        }
        async function generateInput(textareaText, unblockGeneration, showSwipeButtons, sendMessageAsUser) {
            const type = 'normal', ownsInput = () => true, dryRun = false, automatic_trigger = false, depth = 0;
            const messageBias = sendMessageAsUser ? '' : 'bias', removeMacros = () => '', sendSystemMessage = () => {}, system_message_types = {};
            const ownsScope = captureRuntimeScope();
            ${script.slice(script.indexOf('let draftFailure;', declarations.find(n => n.id?.name === 'Generate').start), userSaveBlock.end)}
        }
        return { generateInput, ChatSaveDeadline, current: () => ChatSaveDeadline.current(), hasUnconfirmedGeneration, groupSender, saveGroupChat, initBackgroundGeneration, cancelBackground, interruptedBackground, saveChat,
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
        const code = ['GenerationRefusal', 'ChatSaveDeadline', 'chatSnapshot', 'captureDispatchChat', 'fetchGeneration'].map(declaration).join('\n');
        const api = Function('captureRuntimeScope', 'loadedChat', 'chat', 'chat_metadata', 'sha256', 'fetch', code + '\n' +
            'const selected_group = null, getChatVersion = () => loadedChat.version, hasChatSaveConflict = () => loadedChat.conflict;' +
            'return { check: captureDispatchChat(), fetchGeneration, reload: () => { loadedChat = { ...loadedChat }; } };',
        )(diagnostics.captureRuntimeScope, session, c.chat, c.chat_metadata, sha256, async (url, options) => {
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

test('single chat save distinguishes confirmed rejection, bad ACK and transport loss without changing the save barrier', async () => {
    for (const [mode, reason, outcome] of [[409, 'conflict', 'rejected'], [524, 'http', 'unconfirmed'], [200, 'format', 'unconfirmed'], [0, 'network', 'unconfirmed']]) {
        const notices = [];
        const notify = text => notices.push(text);
        let calls = 0;
        const c = client([], { toastr: { error: notify, warning: notify }, fetch: async () => {
            calls++;
            if (!mode) throw Error('private-header');
            return Response.json({ error: '<img private-body>' }, { status: mode });
        } });
        if (mode === 409) assert.equal(await c.saveChat({ throwOnFailure: true }), false);
        else await assert.rejects(c.saveChat({ throwOnFailure: true }), { code: 'save_result_unknown' });
        const item = diagnostics.recentRuntimeErrors()[0];
        assert.deepEqual([item.component, item.status, item.reason, item.outcome], ['save', mode || undefined, reason, outcome]);
        assert.ok(notices[0].includes(item.text));
        assert.doesNotMatch(notices.join(), /private|<img|Bob|已计费/);
        assert.equal(c.session.version, 'v1');
        assert.equal(calls, 1);
    }
});

// Use the real guard on both the save and its nested ping. Only the wire is synthetic.
const guardSource = readFileSync(new URL('../public/scripts/util/generation-guard.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
function guardedClient(t, { ping = 'open', write = 200, broken = false, group = false, draft = '', compression } = {}) {
    const location = new URL('http://127.0.0.1:12345');
    const requests = [], notices = [], downloads = [], records = [];
    const poison = '<img private> https://private/';
    const notify = level => (text, title, options) => {
        notices.push({ level, text, title, options });
        if (broken) throw Error(poison);
    };
    const window = { fetch: async url => {
        requests.push(url);
        if (url === 'api/ping') {
            const mode = typeof ping === 'function' ? await ping() : ping;
            if (mode === 'network') throw Error(poison);
            return new Response(poison, { status: ['maintenance', 'unknown'].includes(mode) ? 503 : 200,
                headers: { 'X-ST-Generation-Protocol': mode === 'protocol' ? 'other' : 'local',
                    'X-ST-Generation-State': mode.startsWith('maintenance') ? 'maintenance' : 'open' } });
        }
        if (typeof write === 'function') return write();
        if (!write) throw Error(poison);
        return Response.json(write === 200 ? { ok: true, version: 'v2' } : { error: 'version_conflict', message: poison }, { status: write });
    } };
    const scope = { readErrorBody: diagnostics.readErrorBody, captureRuntimeScope: diagnostics.captureRuntimeScope, window, location, generationProtocol: 'local', getRequestHeaders: () => ({}),
        document: { baseURI: location.href, getElementById: () => ({ value: draft }) },
        fetch: (...args) => window.fetch(...args), toastr: { warning: notify('warning'), error: notify('error') },
        download: (...args) => downloads.push(args), selected_group: group ? 'g' : null };
    Object.assign(scope, Function(...Object.keys(scope), `'use strict';\n${guardSource}\n${declaration('pingServer')}\n${declaration('generationNotice')}
        installGenerationGuard({ check: (writing, handled) => pingServer(true, writing, handled), notice: generationNotice }); return { generationNotice, pingServer };`)(...Object.values(scope)));
    if (compression) scope.compressRequest = async request => { await compression; return request; };
    const unsubscribe = diagnostics.subscribeRuntimeErrors(() => records.push(diagnostics.recentRuntimeErrors()[0]));
    t.after(unsubscribe);
    return { ...client([], scope), pingServer: scope.pingServer, toastr: scope.toastr, requests, notices, downloads, records, fetch: scope.fetch };
}

for (const [ping, hint] of [['network', /检查网络/], ['protocol', /保留草稿并刷新/], ['maintenance', /等待维护解除/], ['unknown', /核对|检查/]]) {
    test(`guarded save: ${ping} preflight, one notice and record, zero writes or generation`, async t => {
        const c = guardedClient(t, { ping });
        assert.equal(await c.saveChat({ throwOnFailure: true }), false);
        assert.deepEqual(c.requests, ['api/ping']);
        assert.deepEqual([c.records.length, c.notices.length, c.session.pending], [1, 1, undefined]);
        const [item] = c.records;
        assert.deepEqual([item.component, item.stage, item.reason, item.outcome, item.status, item.requestId], ['save', 'check', ping, 'not_sent', undefined, undefined]);
        assert.match(item.text, hint);
        assert.match(item.text, /本次写入未发送/);
        assert.ok(c.notices[0].text.includes(item.text));
        assert.doesNotMatch(JSON.stringify([item, c.notices]), /private|<img|HTTP|冲突|拒绝|已计费|Bob/);
        assert.ok(c.hasChatSaveConflict(), 'retain the write barrier');
        assert.ok(!c.session.conflict && !c.session.saveUnknown);
        c.notices[0].options.onclick();
        assert.match(c.downloads[0][1], /local.jsonl$/);
        t.diagnostic(JSON.stringify({ item, requests: c.requests, notices: c.notices.length }));
    });
}

for (const [write, level] of [[409, 'warning'], [0, 'error'], [524, 'error']]) {
    test(`guarded save: real write ${write}, throwing ${level} preserves lock, result and one notice`, async t => {
        const c = guardedClient(t, { write, broken: true });
        if (write === 409) assert.equal(await c.saveChat({ throwOnFailure: true }), false);
        else await assert.rejects(c.saveChat({ throwOnFailure: true }), { code: 'save_result_unknown' });
        assert.deepEqual(c.requests, ['api/ping', '/api/chats/save']);
        assert.deepEqual([c.session.pending, c.session.version, c.hasChatSaveConflict()], [undefined, 'v1', true]);
        assert.deepEqual([c.notices.map(n => n.level), c.records.length], [[level], 1]);
        const [item] = c.records;
        assert.deepEqual([item.stage, item.status, item.outcome], ['save', write || undefined, write === 409 ? 'rejected' : 'unconfirmed']);
        assert.equal(write === 409 ? c.session.conflict : c.session.saveUnknown, true);
        assert.doesNotMatch(JSON.stringify([item, c.notices]), /private|<img|Bob/);
        t.diagnostic(JSON.stringify({ item, requests: c.requests, notices: c.notices.length }));
    });
}

test('guarded save: historical unknown survives throwing deadline notice; no ping or write', async t => {
    const c = guardedClient(t, { broken: true });
    c.session.saveUnknown = true;
    assert.equal(await c.saveChat(), false);
    await assert.rejects(c.saveChat({ throwOnFailure: true }), { code: 'save_result_unknown' });
    assert.deepEqual([c.session.saveUnknown, c.requests, c.notices.length], [true, [], 1]);
    assert.deepEqual(c.records.map(r => [r.reason, r.outcome]), Array(2).fill(['save_unknown', 'not_sent']));
    assert.ok(c.notices[0].text.includes(c.records[0].text));
});

test('guarded save: group preflight stops before writing, successful maintenance ping still permits in-flight saves', async t => {
    const c = guardedClient(t, { group: true, ping: 'network', broken: true });
    assert.equal(await c.saveGroupChat('g', true), false);
    assert.deepEqual([c.requests, c.records.map(r => r.reason), c.notices.length], [['api/ping'], ['network'], 1]);
    const ok = guardedClient(t, { group: true, ping: 'maintenance-open' });
    assert.notEqual(await ok.saveGroupChat('g', true), false);
    assert.deepEqual([ok.requests, ok.records, ok.notices], [['api/ping', '/api/chats/group/save'], [], []]);
});

test('guarded save: concurrent branches retain their own check and actual 409, JSONL remains available', async t => {
    const first = Promise.withResolvers();
    let calls = 0;
    const c = guardedClient(t, { ping: () => ++calls === 1 ? first.promise : 'open', write: 409 });
    const pending = c.saveChat({ chatName: 'branch' });
    await tick();
    assert.equal(await c.saveChat(), false);
    first.resolve('protocol');
    assert.equal(await pending, false);
    assert.deepEqual(c.requests, ['api/ping', 'api/ping', '/api/chats/save']);
    assert.deepEqual(c.records.map(r => [r.reason, r.status]), [['conflict', 409], ['protocol', undefined]]);
    assert.equal(c.notices.length, 2);
    c.notices[0].options.onclick();
    assert.equal(c.downloads[0][1], 'A - local.jsonl');
    assert.equal(JSON.parse(c.downloads[0][0].split('\n')[1]).mes, 'hi');
});

test('guarded save: direct fetch retains compatibility response, fallback guard notice and draft', async t => {
    const c = guardedClient(t, { ping: 'network', draft: 'private input' });
    const response = await c.fetch('/api/chats/save', { method: 'POST', onGuardFailure() { throw Error('private'); } });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'version_conflict' });
    assert.deepEqual([c.requests, c.notices.length, c.records], [['api/ping'], 1, []]);
    c.notices[0].options.onclick();
    assert.equal(c.downloads[0][0], 'private input');
    assert.doesNotMatch(c.notices[0].text, /private|HTTP|冲突/);
});

test('guarded save: generation result stops after one failing toast, retaining the save error', async t => {
    const c = guardedClient(t, { write: 0, broken: true });
    await assert.rejects(c.saveGenerationResult(c.chat[0]), e => e.name === 'GenerationSaveError' && e.cause?.code === 'save_result_unknown');
    assert.deepEqual([c.requests, c.notices.length, c.records.length, c.session.pending, c.saving()], [['api/ping', '/api/chats/save'], 1, 1, undefined, false]);
});

test('guarded save: group write 409 survives a broken error toast and remains distinct from the guard', async t => {
    const c = guardedClient(t, { group: true, write: 409, broken: true });
    assert.equal(await c.saveGroupChat('g', true), false);
    assert.deepEqual(c.requests, ['api/ping', '/api/chats/group/save']);
    assert.deepEqual(c.records.map(r => [r.stage, r.reason, r.status, r.outcome]), [['save', 'conflict', 409, 'rejected']]);
    assert.deepEqual(c.notices.map(n => n.level), ['error']);
});

test('guarded save: blocked user message keeps the precise notice and stops the turn despite toast failure', async t => {
    const c = guardedClient(t, { ping: 'network', broken: true });
    await assert.rejects(c.saveUserMessage(c.chat[0]), e => e.name === 'UserMessageSaveError' && e.saveNotified);
    assert.deepEqual([c.requests, c.notices.length, c.records.map(r => r.reason), c.saving()], [['api/ping'], 1, ['network'], false]);
    assert.equal(c.session.pending, undefined);
});

test('guarded save: timeout preserves pending and unknown until the writer exits, late loss cannot notify twice', async t => {
    const transport = Promise.withResolvers();
    const c = guardedClient(t, { write: () => transport.promise, broken: true });
    const observer = c.saveChatConditional();
    await tick();
    const pending = c.session.pending;
    c.fire(30000);
    assert.equal(await observer, false);
    assert.ok(c.session.saveUnknown && c.saving() && pending && pending === c.session.pending);
    transport.reject(Error('private'));
    await pending;
    await tick();
    assert.deepEqual([c.session.pending, c.session.saveUnknown, c.saving()], [undefined, true, false]);
    assert.deepEqual([c.requests, c.notices.length, c.records.map(r => [r.reason, r.outcome])],
        [['api/ping', '/api/chats/save'], 1, [['timeout', 'unconfirmed'], ['network', 'unconfirmed']]]);
    assert.ok(c.notices[0].text.includes(c.records[0].text));
});

test('guarded save: single success remains quiet and advances the version exactly once', async t => {
    const c = guardedClient(t);
    assert.equal(await c.saveChat(), true);
    assert.deepEqual([c.session.version, c.session.pending, c.hasChatSaveConflict()], ['v2', undefined, false]);
    assert.deepEqual([c.requests, c.notices, c.records], [['api/ping', '/api/chats/save'], [], []]);
});

test('guarded save: broken error toast does not turn a known 400 rejection into an exception or unknown result', async t => {
    const c = guardedClient(t, { write: () => Response.json({ error: 'private' }, { status: 400 }), broken: true });
    assert.equal(await c.saveChat({ throwOnFailure: true }), false);
    assert.deepEqual([c.requests, c.session.pending, c.session.saveUnknown], [['api/ping', '/api/chats/save'], undefined, false]);
    assert.deepEqual(c.records.map(r => [r.reason, r.status, r.outcome]), [['http', 400, 'rejected']]);
    assert.deepEqual(c.notices.map(n => n.level), ['error']);
    assert.doesNotMatch(JSON.stringify([c.notices, c.records]), /private/);
});

test('guarded save: non-JSON 409 keeps the real conflict and the local download', async t => {
    const c = guardedClient(t, { write: () => new Response('<img private>', { status: 409 }) });
    assert.equal(await c.saveChat(), false);
    assert.deepEqual(c.requests, ['api/ping', '/api/chats/save']);
    assert.equal(c.session.conflict, true);
    assert.deepEqual(c.records.map(r => [r.reason, r.status, r.outcome]), [['conflict', 409, 'rejected']]);
    assert.equal(c.notices.length, 1);
    c.notices[0].options.onclick();
    assert.equal(c.downloads[0][1], 'A - local.jsonl');
    assert.doesNotMatch(JSON.stringify([c.notices, c.records]), /private/);
});

for (const group of [false, true]) for (const late of ['network', 'open']) {
    test(`guarded save: ${group ? 'group' : 'solo'} deadline during ping, late ${late} cannot write`, async t => {
        const compression = Promise.withResolvers(), ping = Promise.withResolvers();
        const c = guardedClient(t, { group, compression: compression.promise, ping: () => ping.promise });
        const session = c.current();
        const observer = group ? c.saveGroupChat('g', true) : c.saveChat();
        const pending = session.pending;
        assert.ok(pending);
        assert.deepEqual(c.requests, []);
        compression.resolve();
        await tick();
        assert.deepEqual(c.requests, ['api/ping']);
        c.fire(30000);
        assert.equal(await observer, false);
        assert.equal(session.pending, pending);
        assert.ok(!session.saveUnknown);
        ping.resolve(late);
        await pending;
        assert.equal(session.saveFailure.code, 'save_wait_timeout');
        assert.ok(!session.saveUnknown && !session.conflict && !session.pending);
        assert.equal(Boolean(session.blockedSave), !group && late === 'network');
        assert.deepEqual(c.requests, ['api/ping']);
        assert.deepEqual(c.records.map(r => [r.reason, r.outcome, r.status]), [['timeout', 'not_sent', undefined],
            ...(late === 'network' ? [['network', 'not_sent', undefined]] : [])]);
        assert.ok(c.notices[0].text.includes(c.records[0].text));
        assert.equal(c.notices.length, 1);
        assert.match(c.notices[0].text, /尚未写入/);
        assert.doesNotMatch(JSON.stringify([c.notices, c.records]), /已提交|结果未知|HTTP 409|private/);
        t.diagnostic(JSON.stringify({ requests: c.requests, failure: session.saveFailure, notices: c.notices.length, records: c.records }));
    });
}

for (const input of [true, false]) for (const broken of [false, true]) for (const late of ['network', '409']) {
    test(`guarded save: ${input ? 'Generate input' : 'saveGenerationResult'} timeout then ${late}, broken toast=${broken}`, async t => {
        const transport = Promise.withResolvers(), steps = [];
        const c = guardedClient(t, { write: () => transport.promise, broken, draft: 'private draft' });
        const observer = input ? c.generateInput('private draft', () => steps.push('unblock'), () => steps.push('swipes')) : c.saveGenerationResult(c.chat[0]);
        await tick();
        const pending = c.session.pending;
        assert.ok(pending && c.saving());
        c.fire(30000);
        await assert.rejects(observer, e => e.name === (input ? 'UserMessageSaveError' : 'GenerationSaveError') && e.cause?.code === 'save_result_unknown');
        assert.deepEqual(steps, input ? ['unblock', 'swipes'] : []);
        assert.ok(c.session.pending === pending && c.session.saveUnknown && c.saving());
        assert.equal(c.notices.length, 1);
        if (!broken) {
            c.notices[0].options.onclick();
            assert.deepEqual(c.downloads[0].slice(0, 2), input ? ['private draft', 'draft.txt'] : [JSON.stringify(c.chat[0]), 'generation-result.json']);
        }
        if (late === 'network') transport.reject(Error('private'));
        else transport.resolve(Response.json({ error: 'private' }, { status: 409 }));
        await pending;
        await tick();
        assert.ok(!c.session.pending && !c.saving() && c.hasUnconfirmedGeneration());
        assert.equal(c.session.saveUnknown, late === 'network');
        assert.equal(Boolean(c.session.conflict), late === '409');
        assert.deepEqual(c.requests, ['api/ping', '/api/chats/save']);
        assert.deepEqual(c.records.map(r => [r.reason, r.outcome, r.status]), [['timeout', 'unconfirmed', undefined],
            late === 'network' ? ['network', 'unconfirmed', undefined] : ['conflict', 'rejected', 409]]);
        assert.ok(c.notices[0].text.includes(c.records[0].text));
        assert.doesNotMatch(JSON.stringify([c.notices, c.records]), /private/);
        assert.equal(c.notices.length, 1);
        t.diagnostic(JSON.stringify({ requests: c.requests, notices: c.notices.length, unknown: c.session.saveUnknown, conflict: Boolean(c.session.conflict), steps, records: c.records }));
    });
}

test('guarded save: historical group unknown blocks both conditional and direct writes before ping', async t => {
    const c = guardedClient(t, { group: true, broken: true });
    const session = c.current();
    session.saveUnknown = true;
    await assert.rejects(c.saveChatConditional({ throwOnFailure: true }), { code: 'save_result_unknown' });
    assert.equal(await c.saveGroupChat('g', true), false);
    assert.deepEqual([session.saveUnknown, session.pending, c.requests, c.notices], [true, undefined, [], []]);
    assert.deepEqual(c.records.map(r => [r.reason, r.outcome]), Array(2).fill(['save_unknown', 'not_sent']));
});

// Exercise both entry points: member Generate and direct send with no activated member.
function groupBatch(c, direct) {
    const noop = () => {}, members = [], controller = new AbortController();
    const scope = {
        ...c, captureRuntimeScope: diagnostics.captureRuntimeScope, selected_group: 'g', online_status: 'online', menu_type: 'group_edit', this_chid: undefined,
        groups: [{ id: 'g', members: ['Bob.png', 'Sue.png'], disabled_members: [] }], groupChatLoadGeneration: 1,
        characters: [...c.characters, { name: 'Sue', avatar: 'Sue.png' }], group_activation_strategy: { NATURAL: 0 },
        activateNaturalOrder: () => direct ? [] : [0, 1], groupAutoModeAbortController: controller,
        is_group_automode_enabled: true, is_group_generating: false, groupChatQueueOrder: new Map(), group_generation_id: null,
        autoModeWorker: 1, clearInterval: noop, $: () => ({ prop: noop }), setSendButtonState: noop,
        hideSwipeButtons: noop, showSwipeButtons: noop, setCharacterName: noop, unshallowGroupMembers: noop,
        activateSendButtons: noop, deactivateSendButtons: noop, printGroupMembers: noop, eventSource: { emit: noop }, event_types: {},
        power_user: { show_group_chat_queue: true, personas: {} }, getBiasStrings: () => ({}), name1: 'User', user_avatar: '',
        chatLoadGeneration: 1, getCurrentChatId: () => 'A', unconfirmedMessages: new WeakSet(), getMessageTimeStamp: noop,
        getRegexedString: x => x, regex_placement: {}, substituteParams: x => x, populateFileAttachment: noop, statMesProcess: noop,
        members, noop,
    };
    const code = groupDeclarations.filter(n => ['generateGroupWrapper', 'captureGroupSession', 'stopAutoModeGeneration', 'setAutoModeWorker'].includes(n.id?.name))
        .map(n => groupSource.slice(n.start, n.end)).join('\n');
    return Function(...Object.keys(scope), `'use strict';\n${code}\n${declaration('sendMessageAsUser')}
        function setCharacterId(id) { this_chid = id; }
        function Generate(type, params) {
            members.push(this_chid);
            return generateInput(params.groupInput, noop, showSwipeButtons, sendMessageAsUser);
        }
        return { run: () => generateGroupWrapper(false, 'normal', { groupInput: 'private draft' }),
            state: () => ({ members, running: is_group_generating, queue: groupChatQueueOrder.size, auto: is_group_automode_enabled,
                aborted: groupAutoModeAbortController.signal.aborted, worker: autoModeWorker }) };`)(...Object.values(scope));
}

for (const direct of [false, true]) for (const broken of [false, true]) {
    test(`guarded save: group batch transport loss, direct=${direct}, broken warning=${broken}`, async t => {
        const transport = Promise.withResolvers();
        const c = guardedClient(t, { group: true, write: () => transport.promise, broken, draft: 'private draft' });
        let original, cause;
        const batch = groupBatch({ ...c, async saveUserMessage(message) {
            try { return await c.saveUserMessage(message); } catch (error) {
                original = error;
                cause = error.cause;
                throw error;
            }
        } }, direct);
        const result = batch.run();
        await tick();
        const session = c.current();
        assert.ok(session.pending && c.saving());
        if (!direct) assert.equal(batch.state().queue, 2);
        transport.reject(Error('private network'));
        await assert.rejects(result, error => error === original && error.name === 'UserMessageSaveError' && error.cause === cause && cause.code === 'save_result_unknown');
        await tick();
        assert.deepEqual(batch.state(), { members: direct ? [] : [0], running: false, queue: 0, auto: false, aborted: true, worker: null });
        assert.ok(session.saveUnknown && !session.pending && !c.saving() && c.hasUnconfirmedGeneration());
        assert.deepEqual(c.requests, ['api/ping', 'api/ping', '/api/chats/group/save']);
        t.diagnostic(JSON.stringify({ ...batch.state(), requests: c.requests, unknown: session.saveUnknown, pending: !!session.pending, cause: cause.code, attempts: c.notices.length }));
        assert.deepEqual(c.notices.map(n => n.level), ['warning']);
        assert.equal(c.records.length, 1);
        assert.match(c.notices[0].text, /聊天保存 连接异常，结果未知，勿重复提交。#E\d+/);
        assert.ok(c.notices[0].text.includes(c.records[0].text));
        assert.match(c.notices[0].text, direct ? /已停止群聊队列和自动模式/ : /未请求模型/);
        assert.doesNotMatch(c.notices[0].text, /计费/);
        assert.doesNotMatch(JSON.stringify([c.notices, c.records]), /private/);
        if (!direct && !broken) {
            c.notices[0].options.onclick();
            assert.deepEqual(c.downloads[0].slice(0, 2), ['private draft', 'draft.txt']);
        }
    });
}
