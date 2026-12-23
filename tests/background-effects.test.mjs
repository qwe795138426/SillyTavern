import { apiEvidence, reportAnimaFailure } from '../public/scripts/extensions/third-party/Anima-Memory-System/scripts/api.js';
import * as diagnostics from '../public/scripts/runtime-errors.js';
// Isolated source copy only. node --test tests/background-effects.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { sha256 } from 'js-sha256';
import { parse } from 'acorn';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { backgroundRouter, withBackgroundGeneration } from '../src/background-generation.js';
import * as utils from '../public/scripts/extensions/third-party/Anima-Memory-System/scripts/utils.js';

Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
    SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
const { router } = await import('../src/endpoints/chats.js');
const read = file => fs.readFileSync(new URL('../public/scripts/' + file + '.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const third = name => read('extensions/third-party/' + name);
const anima = name => third('Anima-Memory-System/' + name);
const memory = third('ST-Memory-Context/index');
const pick = (text, a, b) => {
    const start = text.indexOf(a), end = text.indexOf(b, start + a.length);
    assert.ok(start >= 0 && end > start, `${a} ... ${b}`);
    return text.slice(start, end);
};
function functions(src, names) {
    return parse(src, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
        .filter(n => names.includes(n.id?.name)).map(n => src.slice(n.start, n.end)).join('\n');
}
const clientCode = read('background-generation').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const statusCode = functions(anima('scripts/status_logic'), ['handleStatusUpdate', 'triggerStatusUpdate', 'saveStatusToMessage', 'cancelStatusTimer', 'checkReplyIntegrity']);
const summaryCode = functions(anima('scripts/summary_logic'), ['runSummarizationTask', 'requestSummaryFromAPI']);
const register = pick(anima('index'), 'const managedReply =', 'let debounceTimer =');
const tables = pick(memory, '    function prs(tx)', '    function extractPhoneSignal') + pick(memory, '    function registerMemoryEffects', '    function omsg(id)');
const tavernAPI = pick(memory, '    async function callTavernAPI(', '    function shtm()');
const summaryManager = third('ST-Memory-Context/summary_manager');
const memorySummary = pick(summaryManager, '        async callAIForSummary(', '        showSummaryPreview(') + pick(summaryManager, '        async runBigSummary(', '        async runBatchSummary(');
const memoryBackfill = pick(third('ST-Memory-Context/backfill_manager'), '        async autoRunBackfill(', '        async handleTableOptimization(');
const noop = () => {};
const run = (scope, code) => Function(...Object.keys(scope), `'use strict';\n${code}`)(...Object.values(scope));
const answer = 'finished reply <Memory>insertRow(0,{"0":"memory-value"})</Memory>';
const headers = { 'Content-Type': 'application/json' };
const target = { avatar_url: 'A.png', file_name: 'chat' };

async function setup(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'effects-'));
    const app = express();
    const calls = [], writes = [], errors = [], events = [];
    const f = { calls, writes, errors, events, root };
    app.use(express.json(), (req, res, next) => {
        const handle = req.get('account') === 'other' ? 'other' : 'user';
        req.user = { profile: { handle }, directories: { root, chats: path.join(root, 'chats'), backups: root } };
        next();
    });
    app.use('/api/chats', router);
    app.use('/api/background-generation', backgroundRouter);
    app.post('/generate', withBackgroundGeneration((req, res) => res.json(f.failed ? { error: 'failed' } : { choices: [{ message: { content: answer } }] })));
    app.post('/model', async (req, res) => {
        const op = req.body.op;
        calls.push(op);
        if (f.beforeResponse) await f.beforeResponse(op);
        if (f.drop === op) return res.destroy();
        res.json({ text: op === 'backfill' ? answer : op === 'status' ? '{"updates":{"state":"saved"}}' : op === 'llm' ? '{"summaries":[{"summary":"stored"}]}' : 'synthetic table summary' });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
    f.url = `http://127.0.0.1:${server.address().port}`;
    f.post = (route, data, extra) => fetch(f.url + route, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) });
    f.tasks = async (account = 'user') => (await (await f.post('/api/background-generation/tasks', { action: 'list' }, { account })).json()).tasks;
    f.model = async op => (await (await f.post('/model', { op })).json()).text;
    f.load = async () => {
        const res = await f.post('/api/chats/get', target);
        return { history: await res.json(), version: res.headers.get('X-ST-Chat-Version') };
    };
    const history = [{ chat_metadata: { integrity: 'initial' } }, { name: 'A', is_user: false, mes: 'hello' },
        { name: 'U', is_user: true, mes: 'question', send_date: 'today' }];
    await f.post('/api/chats/save', { ...target, chat: history });
    f.generate = async (online, options = {}) => {
        const owner = await tab(f, options);
        const job = owner.beginBackground('normal', 0, null, new AbortController().signal);
        const meta = JSON.parse(decodeURIComponent(job.headers['X-ST-Background']));
        f.meta = meta;
        const result = await f.post('/generate', {}, job.headers);
        assert.equal(result.status, 200);
        await result.json();
        if (f.failed) return owner;
        if (online) {
            owner.ctx.chat.push({ name: 'A', is_user: false, mes: answer, swipes: [answer], swipe_id: 0, extra: { background_id: meta.id } });
            await owner.processBackgroundEffects(); // render before save is ineligible
            assert.deepEqual(f.calls, []);
            assert.equal(await owner.ctx.saveChat(), true);
            owner.finishBackground(meta.id);
        } else {
            await f.post('/api/background-generation', { ...meta, action: 'detach' });
            for (let n = 0; n < 100 && (await f.load()).history.length < 4; n++) await sleep(5);
            assert.equal((await f.load()).history.at(-1).mes, answer);
        }
        return owner;
    };
    return f;
}

async function tab(f, opts = {}) {
    const loaded = await f.load();
    const chatMetadata = loaded.history.shift().chat_metadata;
    const ctx = { chat: loaded.history, chatId: 'chat', characterId: 0, characters: [{ name: 'A', chat: 'chat', avatar: 'A.png' }], chatMetadata,
        eventSource: { emit: name => f.events.push(name) }, async saveChat() {
            const res = await f.post('/api/chats/save', { ...target, version: loaded.version, chat: [{ chat_metadata: chatMetadata }, ...ctx.chat] });
            if (!res.ok) return false;
            const data = await res.json();
            loaded.version = data.version;
            if (data.integrity) chatMetadata.integrity = data.integrity;
            return true;
        } };
    const prompts = [];
    const warnings = [], timers = [], rpc = [];
    const C = { masterSwitch: true, enabled: true, cloudSync: true, autoSummary: true, autoSummaryFloor: 3, autoSummarySilent: true, autoSummaryPrompt: true, ...opts };
    const client = run({ ...diagnostics, chat: ctx.chat, chat_metadata: chatMetadata, characters: ctx.characters, this_chid: 0, selected_group: null,
        accountStorage: { getItem: () => opts.background }, isGenerating: () => false, effectInput, sha256, uuidv4: () => 'job', getChatVersion: () => loaded.version,
        hasChatSaveConflict: () => false, main_api: 'openai', getGeneratingApi: () => 'test', getGeneratingModel: () => 'mock',
        toastr: { info: noop, warning: text => warnings.push(text) }, setTimeout: fn => timers.push(fn), clearTimeout: noop, getRequestHeaders: () => headers,
        fetch: async (url, options) => {
            const body = JSON.parse(options.body);
            rpc.push(body);
            const res = await fetch(f.url + url, options);
            if (body.action === C.loseRange && body.op === 'anima.summary') throw Error('lost range acknowledgement');
            if (body.action === C.loseAck && body.op === 'anima.status') throw Error('lost acknowledgement');
            return res;
        } }, clientCode + '\nreturn { beginBackground, finishBackground, processBackgroundEffects, registerBackgroundEffect, schedulePluginEffects };');
    ctx.registerBackgroundEffect = client.registerBackgroundEffect;
    const sheet = { r: [], txt: () => 'table', c: ['name'], ins(data) { this.r.push(data); f.writes.push('table'); } };
    const m = { id: 'chat', gid: () => ctx.chatId, ctx: () => ctx, load: noop, get: () => sheet, all: () => [sheet, {}], s: [sheet, {}],
        sm: { save(text) { chatMetadata.small = text; f.writes.push('small'); } }, save() { chatMetadata.table = sheet.r; } };
    const helper = {
        getChatMessages(range, opt) {
            if (opt?.hide_state) return [];
            const all = ctx.chat.map((msg, i) => ({ ...msg, role: msg.is_user ? 'user' : 'assistant', message_id: i, message: msg.mes }));
            if (range === -1) return all.slice(-1);
            if (typeof range === 'number') return [all[range]];
            if (range.includes('{{')) return all;
            const [start, end] = range.split('-').map(Number);
            return all.slice(start, end + 1);
        },
        getVariables: () => ({}), updateVariablesWith(fn) { ctx.chat.at(-1).variables = fn({}); f.writes.push('status'); },
        setChatMessages([change]) { const last = ctx.chat.at(-1); last.mes = last.swipes[0] = change.message; },
    };
    const SillyTavern = { getContext: () => ctx };
    const API_CONFIG = { summarySource: 'chat' };
    const window = { SillyTavern, TavernHelper: helper, dispatchEvent: noop, Gaigai: { m, config: API_CONFIG, config_obj: C,
        cleanMemoryTags: x => x, PromptManager: { get: () => 'test', resolveVariables: x => x }, syncToWorldInfo: noop,
        updateCurrentSnapshot: noop, WI: { syncToWorldInfo: noop },
        tools: { filterContentByTags: x => x } } };
    ctx.generateRaw = async params => {
        assert.equal(params.skip_save, true);
        assert.equal(params.quiet, true);
        return f.model(C.autoBackfill ? 'backfill' : C.autoBigSummary ? 'big' : 'small');
    };
    const scope = { ...utils, apiEvidence, reportAnimaFailure, context: ctx, window, SillyTavern, C, m, API_CONFIG, AK: 'mem', localStorage: { setItem: noop },
        $: () => ({ length: 0 }), saveSnapshot: noop, unesc: text => text, clearTimeout: noop, setTimeout: fn => fn(),
        document: { dispatchEvent: noop }, console: { debug: noop, log: noop, warn: noop, error: (...args) => f.errors.push(args) },
        getStatusSettings: () => ({ status_enabled: C.status !== false, update_management: { panel_enabled: C.panel } }),
        getSummarySettings: () => ({ auto_run: C.summary !== false, trigger_interval: C.interval ?? 2 }), getIsSummarizing: () => false,
        createCountdownUI: (_n, confirm, cancel) => C.cancel ? cancel() : confirm(),
        getContextData: () => ({}), activeStatusUpdates: new Set(), throwIfStatusSyncAborted: noop, isStatusAbortError: () => false,
        constructStatusPrompt: async () => ({ messages: ['prompt'], baseStatus: { data: {} } }), showStatusErrorToast: noop,
        validateStatusData: x => x, showStatusChangeToast: noop, generateText: (_msgs, purpose) => f.model(purpose), syncStatusToWorldBook: noop,
        getLastSummarizedId: () => chatMetadata.last ?? -1, getLastSummarizedIndex: () => 0, getLatestSummaryInfo: noop,
        processMessagesWithRegex: msgs => msgs, summaryPrompts: () => [{ content: '{{context}}' }], extractDictUpdates: () => [],
        saveSummaryBatchToWorldbook: batch => { f.writes.push('summary'); chatMetadata.summary = batch[0].content; },
        handlePostSummary: async (_start, end) => { chatMetadata.last = end; await ctx.saveChat(); },
        cleanSummaryOutput: x => x, applyNativeHiding: noop,
        showAutoTaskConfirm: async kind => { prompts.push(kind); return { action: C.confirm ?? 'cancel' }; },
    };
    run(scope, `let isSummarizing = false, removeUIOverlay, updateTimer, finishCountdown, isChatSwitching = false, saveChatDebounceTimer;
        ${statusCode}\n${summaryCode}\n${register}\n${tables}
        window.Gaigai.SummaryManager = new class { ${memorySummary} }();
        window.Gaigai.BackfillManager = new class { ${memoryBackfill} }();
        ${tavernAPI}
        Object.assign(window.Gaigai.tools, { prs, exe, callTavernAPI });
        registerMemoryEffects(context);`);
    return { ...client, ctx, C, prompts, warnings, timers, rpc, window };
}

for (const online of [true, false]) test(`${online ? 'online' : 'disconnected'}: real handlers run once, persist results and never emit generic events`, async t => {
    const f = await setup(t);
    const original = await f.generate(online);
    const a = online ? original : await tab(f);
    const b = await tab(f);
    assert.ok(a.timers.length);
    await Promise.all([a.timers.at(-1)(), b.timers.at(-1)(), a.processBackgroundEffects()]);
    for (let i = 0; i < 2; i++) await (await tab(f)).processBackgroundEffects();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(a.warnings, []);
    assert.deepEqual(f.calls, ['status', 'llm', 'small']);
    assert.deepEqual(f.writes, ['status', 'summary', 'table', 'small']);
    const { history } = await f.load();
    assert.deepEqual(history.at(-1).variables, { anima_data: { state: 'saved' } });
    assert.equal(history[0].chat_metadata.summary, 'stored');
    assert.equal(history[0].chat_metadata.small, 'synthetic table summary');
    assert.equal(history[0].chat_metadata.table.length, 1);
    assert.deepEqual(f.events, ['ANIMA_VARIABLE_UPDATE_ENDED']);
    const [row] = await f.tasks();
    assert.equal(row.generation.state, 'saved');
    assert.equal(row.historical, false);
    assert.deepEqual(row.plugins.filter(task => task.state === 'done').map(task => task.op), ['anima.status', 'anima.summary', 'memory.table', 'memory.summary']);
    assert.deepEqual(await f.tasks('other'), []);
});

async function ordinaryTab(f) {
    const a = await tab(f, { background: 'false' });
    if (a.ctx.chat.at(-1).is_user) {
        a.ctx.chat.push({ name: 'A', is_user: false, mes: answer, swipes: [answer], swipe_id: 0, extra: {} });
        assert.equal(await a.ctx.saveChat(), true);
    }
    a.schedule = (...ops) => a.schedulePluginEffects(a.ctx.chat.at(-1), ops);
    return a;
}

test('a live status trigger before the chat save retries only its claim and runs once after saving', async t => {
    const f = await setup(t);
    const a = await ordinaryTab(f);
    a.ctx.chat.at(-1).mes += ' unsaved.';
    a.schedule('anima.status');
    await a.processBackgroundEffects();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(a.warnings, []);
    assert.equal(await a.ctx.saveChat(), true);
    await a.timers.at(-1)();
    assert.deepEqual(f.calls, ['status']);
    assert.deepEqual(a.warnings, []);
});

test('a persistently mismatched reply gives a preflight message and never starts the model', async t => {
    const f = await setup(t);
    const a = await ordinaryTab(f);
    a.ctx.chat.at(-1).mes += ' unsaved';
    a.schedule('anima.status');
    for (let i = 0; i < 6; i++) await a.processBackgroundEffects();
    assert.deepEqual(f.calls, []);
    assert.equal(a.warnings.length, 1);
    assert.match(a.warnings[0], /未启动/);
    assert.ok(a.rpc.length <= 4 && a.rpc.every(r => r.action === 'claim'));
});

test('ordinary render, debounce and end share durable claims across tabs, including with background disabled', async t => {
    const f = await setup(t);
    const a = await ordinaryTab(f);
    const b = await ordinaryTab(f);
    const schedule = c => {
        c.schedule('anima.summary');
        c.schedule('anima.status', 'anima.summary');
        c.schedule('memory.table', 'memory.summary');
    };
    for (const c of [a, b]) for (let i = 0; i < 4; i++) schedule(c);
    await Promise.all([a.processBackgroundEffects(), b.processBackgroundEffects(), a.processBackgroundEffects()]);
    const reopened = await ordinaryTab(f);
    schedule(reopened);
    await reopened.processBackgroundEffects();
    const [item] = await f.tasks();
    assert.equal(item.generation, undefined);
    assert.equal(item.file, 'chat');
    assert.equal(item.ordinary, true);
    assert.equal(item.plugins.filter(task => task.state === 'done').length, 4);
    assert.deepEqual(await f.tasks('other'), []);
    assert.deepEqual(f.calls, ['status', 'llm', 'small']);
    assert.deepEqual(f.writes, ['status', 'summary', 'table', 'small']);
    assert.deepEqual(f.errors, []);
});

test('ordinary cancellation before dispatch releases reservation, unregister fences a late result and edited input runs', async t => {
    const f = await setup(t);
    const a = await ordinaryTab(f);
    const op = 'anima.status';
    const runOnce = () => { a.schedule(op); return a.processBackgroundEffects(); };
    let calls = 0, writes = 0;
    a.registerBackgroundEffect(op, () => true, async () => 'pending');
    await runOnce();
    const unregister = a.registerBackgroundEffect(op, () => true, async effect => {
        await effect.begin();
        calls++;
        unregister();
        await effect.check();
        writes++;
        return true;
    });
    await runOnce();
    a.registerBackgroundEffect(op, () => true, async effect => {
        await effect.begin();
        calls++;
        await effect.check();
        writes++;
        return true;
    });
    await runOnce();
    assert.deepEqual([calls, writes], [1, 0]);
    a.ctx.chat.at(-1).mes = 'edited';
    assert.equal(await a.ctx.saveChat(), true);
    await runOnce();
    await runOnce();
    a.ctx.chat.at(-1).mes = answer;
    assert.equal(await a.ctx.saveChat(), true);
    await runOnce();
    assert.deepEqual([calls, writes], [2, 1]);
});

test('ordinary non-streaming render before swipe initialization survives final save', async t => {
    const f = await setup(t);
    const a = await tab(f);
    const last = { name: 'A', is_user: false, mes: answer, extra: {} };
    a.ctx.chat.push(last);
    a.schedulePluginEffects(last, ['memory.table']);
    Object.assign(last, { swipe_id: 0, swipes: [answer] });
    assert.equal(await a.ctx.saveChat(), true);
    await a.timers.at(-1)();
    assert.deepEqual(f.writes, ['table']);
});

test('ordinary concurrent chats and input versions have independent execution rights', async t => {
    const f = await setup(t);
    await ordinaryTab(f);
    const { history, version } = await f.load();
    const second = await (await f.post('/api/chats/save', { ...target, file_name: 'different', chat: history })).json();
    const claim = async (file, version, action = 'claim', token) => (await f.post('/api/background-generation/effects', {
        avatar: 'A.png', file, version, action, token, op: 'anima.status', ordinary: true,
        reply: sha256(JSON.stringify(effectInput(history.slice(1), history[0].chat_metadata.integrity))),
    })).json();
    const [one, two] = await Promise.all([claim('chat', version), claim('different', second.version)]);
    assert.equal(one.state, 'reserved');
    assert.equal(two.state, 'reserved');
    assert.notEqual(one.token, two.token);
    assert.equal((await claim('chat', version, 'start', one.token)).state, 'running');
    history.at(-1).mes = 'new reply';
    const changed = await (await f.post('/api/chats/save', { ...target, chat: history, version })).json();
    assert.equal((await claim('chat', changed.version)).state, 'reserved');
    assert.equal((await claim('chat', version, 'check', one.token)).state, 'stale');
});

test('switching between paid and ordinary swipes keeps the original allowlist and revokes late tokens', async t => {
    const f = await setup(t);
    await f.generate(false, { summary: false, masterSwitch: false });
    const a = await tab(f);
    const last = a.ctx.chat.at(-1);
    const original = structuredClone(last);
    const rpc = async (action, token, op = 'anima.status') => {
        const { history, version } = await f.load();
        return (await f.post('/api/background-generation/effects', { avatar: 'A.png', file: 'chat', op, action, token, version,
            ordinary: !history.at(-1).extra.background_id, reply: sha256(JSON.stringify(effectInput(history.slice(1), history[0].chat_metadata.integrity))) })).json();
    };
    const { token } = await rpc('claim');
    assert.equal((await rpc('start', token)).state, 'running');
    await f.model('status');
    Object.assign(last, { swipe_id: 1, mes: 'ordinary', swipes: [answer, 'ordinary'], extra: {} });
    assert.equal(await a.ctx.saveChat(), true);
    const next = await rpc('claim');
    assert.equal(next.state, 'reserved');
    assert.equal((await rpc('done', token)).state, 'stale');
    assert.equal((await rpc('start', next.token)).state, 'running');
    await f.model('status');
    assert.equal((await rpc('done', next.token)).state, 'done');
    Object.assign(last, { swipe_id: 0, mes: 'edited', extra: original.extra });
    assert.equal(await a.ctx.saveChat(), true);
    assert.notEqual((await rpc('claim')).state, 'reserved');
    last.mes = original.mes;
    assert.equal(await a.ctx.saveChat(), true);
    assert.equal((await rpc('done', token)).state, 'stale');
    assert.equal((await rpc('claim')).state, 'unknown');
    assert.equal((await rpc('claim', undefined, 'anima.summary')).state, 'unavailable');
    await (await tab(f)).processBackgroundEffects();
    Object.assign(last, { swipe_id: 1, mes: 'ordinary', extra: {} });
    assert.equal(await a.ctx.saveChat(), true);
    assert.equal((await rpc('claim')).state, 'done');
    assert.deepEqual(f.calls, ['status', 'status']);
    assert.deepEqual(f.writes, []);
});

for (const failure of ['range', 'model', 'switch']) test(`user-tail summary survives ${failure} loss without charging again after a background reply`, async t => {
    const f = await setup(t);
    const options = { masterSwitch: false, status: false, loseRange: failure === 'range' ? 'range' : undefined };
    const a = await tab(f, options);
    if (failure === 'model') f.drop = 'llm';
    if (failure === 'switch') f.beforeResponse = () => { a.ctx.characters[0].chat = 'other'; };
    for (let i = 0; i < 3; i++) a.schedulePluginEffects(a.ctx.chat.at(-1), ['anima.summary', 'anima.status']);
    await a.processBackgroundEffects();
    const expected = failure === 'range' ? [] : ['llm'];
    assert.deepEqual(f.calls, expected);
    assert.deepEqual(f.writes, []);
    f.drop = f.beforeResponse = undefined;
    await f.generate(false, options);
    const b = await tab(f, { masterSwitch: false, status: false });
    await b.processBackgroundEffects();
    assert.deepEqual(f.calls, expected);
    assert.deepEqual(f.writes, []);
    assert.equal(b.warnings.length, 1);
    const file = path.join(f.root, '.background-effects');
    const entry = JSON.parse(fs.readFileSync(path.join(file, fs.readdirSync(file)[0])));
    assert.deepEqual(Object.values(entry.ranges), ['unknown']);
    assert.equal(entry.tasks['anima.summary'].state, 'unknown');
});

test('partial work plus dropped done acknowledgement recovers only missing operations', async t => {
    const f = await setup(t);
    await f.generate(false);
    const a = await tab(f, { summary: false, masterSwitch: false, loseAck: 'done' });
    await a.processBackgroundEffects();
    assert.deepEqual(f.calls, ['status']);
    assert.equal(a.warnings.length, 1);
    await (await tab(f)).processBackgroundEffects();
    assert.deepEqual(f.calls, ['status', 'llm', 'small']);
    assert.deepEqual(f.writes, ['status', 'summary', 'table', 'small']);
});

test('missing start acknowledgement never sends the model request, even after expiry', async t => {
    const f = await setup(t);
    const opts = { masterSwitch: false, summary: false };
    await f.generate(true, opts);
    const a = await tab(f, { ...opts, loseAck: 'start' });
    await a.timers.at(-1)();
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 301000);
    const b = await tab(f, opts);
    await b.timers.at(-1)();
    assert.equal(a.warnings.length, 1);
    assert.equal(b.warnings.length, 1);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
});

test('a possibly charged request with no response is unknown, never resent', async t => {
    const f = await setup(t);
    await f.generate(false);
    f.drop = 'status';
    const a = await tab(f);
    await a.processBackgroundEffects();
    assert.equal(a.warnings.length, 1);
    const b = await tab(f);
    await b.processBackgroundEffects();
    assert.equal(b.warnings.length, 1);
    assert.deepEqual(f.calls, ['status', 'llm', 'small']);
    assert.deepEqual(f.writes, ['summary', 'table', 'small']);
    const [file] = fs.readdirSync(path.join(f.root, '.background-effects'));
    const record = fs.readFileSync(path.join(f.root, '.background-effects', file), 'utf8');
    assert.equal(JSON.parse(record).tasks['anima.status'].state, 'unknown');
    assert.doesNotMatch(record, /memory-value|question|finished reply/);
    const [item] = await f.tasks();
    assert.equal(item.plugins.find(task => task.op === 'anima.status').state, 'unknown');
    assert.equal(fs.readFileSync(path.join(f.root, '.background-effects', file), 'utf8'), record);
});

for (const started of [false, true]) test(`abandoned ${started ? 'running operation stops' : 'reservation recovers'} on reconnect`, async t => {
    const f = await setup(t);
    const opts = { masterSwitch: false, summary: false };
    await f.generate(false, opts);
    const { history, version } = await f.load();
    const reply = sha256(JSON.stringify(effectInput(history.slice(1), history[0].chat_metadata.integrity)));
    const rpc = async (action, token) => (await f.post('/api/background-generation/effects', {
        avatar: 'A.png', file: 'chat', version, reply, op: 'anima.status', action, token,
    })).json();
    const claim = await rpc('claim');
    assert.equal(claim.state, 'reserved');
    assert.equal((await rpc('start', 'wrong token')).state, 'stale');
    if (started) {
        assert.equal((await rpc('start', claim.token)).state, 'running');
        await f.model('status'); // tab closes before a local write or acknowledgement
    }
    const other = await tab(f, opts);
    const timers = other.timers.length;
    await other.processBackgroundEffects();
    assert.equal(other.timers.length, timers + 1);
    assert.deepEqual(f.writes, []);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 301000);
    await other.processBackgroundEffects();
    await (await tab(f, opts)).processBackgroundEffects();
    assert.deepEqual(f.calls, ['status']);
    assert.deepEqual(f.writes, started ? [] : ['status']);
    assert.equal(other.warnings.length, Number(started));
    assert.notEqual((await rpc('check', claim.token)).state, 'running');
});

test('Anima countdown cancellation is final across reconnects', async t => {
    const f = await setup(t);
    const opts = { panel: true, summary: false, masterSwitch: false };
    await f.generate(false, opts);
    await (await tab(f, { ...opts, cancel: true })).processBackgroundEffects();
    await (await tab(f, opts)).processBackgroundEffects();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
    const file = fs.readdirSync(path.join(f.root, '.background-effects'))[0];
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, '.background-effects', file))).tasks['anima.status'].state, 'skipped');
});

for (const change of ['switch', 'replace', 'remote', 'disable']) test(`reject results after ${change}`, async t => {
    const f = await setup(t);
    await f.generate(false);
    const a = await tab(f, { summary: false, masterSwitch: false });
    f.beforeResponse = async () => {
        if (change === 'disable') a.C.status = false;
        if (change === 'switch') a.ctx.characters[0].chat = 'other';
        if (change === 'replace') a.ctx.chat[2] = structuredClone(a.ctx.chat[2]);
        if (change === 'remote') {
            const b = await tab(f);
            b.ctx.chat[2].mes = 'new reply';
            await b.ctx.saveChat();
        }
    };
    await a.processBackgroundEffects();
    assert.deepEqual(f.calls, ['status']);
    assert.deepEqual(f.writes, []);
    assert.ok(a.warnings.length);
});

test('switches at generation and recovery, thresholds, missing job and untrusted tags', async t => {
    const f = await setup(t);
    await f.generate(false, { status: false, masterSwitch: false });
    assert.deepEqual(f.meta.effects, ['anima.summary']);
    const a = await tab(f, { interval: 3 }); // target assistant still needs the next user turn
    await a.processBackgroundEffects();
    await (await tab(f)).processBackgroundEffects();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
    const claim = a.rpc.find(x => x.action === 'claim');
    const other = await f.post('/api/background-generation/effects', claim, { account: 'other' });
    assert.equal((await other.json()).state, 'unavailable');
    a.ctx.chat.at(-1).extra.background_id = 'copied';
    await a.ctx.saveChat();
    await (await tab(f)).processBackgroundEffects();
    assert.deepEqual(f.calls, []);
});

test('a lost Memory Context model response suppresses retry and releases the manager lock', async t => {
    const f = await setup(t);
    const opts = { status: false, summary: false, enabled: false };
    await f.generate(false, opts);
    f.drop = 'small';
    const a = await tab(f, opts);
    await a.processBackgroundEffects();
    assert.equal(a.window.isSummarizing, false);
    assert.equal(a.warnings.length, 1);
    await (await tab(f, opts)).processBackgroundEffects();
    assert.deepEqual(f.calls, ['small']);
    assert.deepEqual(f.writes, []);
});

test('confirmation cancellation and delayed thresholds do not start models', async t => {
    const f = await setup(t);
    await f.generate(false, { autoBackfill: true });
    const c = await tab(f, { status: false, summary: false, enabled: false, autoBackfill: true, autoBackfillFloor: 3,
        autoBackfillPrompt: false, autoSummaryDelay: true, autoSummaryDelayCount: 1 });
    await c.processBackgroundEffects();
    assert.deepEqual(c.prompts, ['backfill']);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
});

for (const op of ['backfill', 'big']) test(`managed Memory Context ${op} uses its own threshold and receipt`, async t => {
    const f = await setup(t);
    const opts = { status: false, summary: false, enabled: false, autoBackfill: op === 'backfill', autoBackfillFloor: 3,
        autoBackfillPrompt: true, autoBackfillSilent: true, autoBigSummary: op === 'big', autoBigSummaryFloor: 3, autoSummary: op === 'big' };
    await f.generate(false, opts);
    const c = await tab(f, opts);
    await c.processBackgroundEffects();
    await (await tab(f, opts)).processBackgroundEffects();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.calls, [op]);
    assert.deepEqual(f.writes, op === 'backfill' ? ['table'] : ['small']);
    assert.deepEqual(c.warnings, []);
});

test('failed generation and drafts cannot trigger effects', async t => {
    const f = await setup(t);
    f.failed = true;
    await f.generate(false);
    const c = await tab(f);
    await c.processBackgroundEffects();
    c.ctx.chat.push({ mes: answer, extra: { background_id: 'job', background_draft: 'job' } });
    await c.processBackgroundEffects();
    assert.deepEqual(c.rpc, []);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
});
