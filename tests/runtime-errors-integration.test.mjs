// Unified source layout: host/ and Anima-Memory-System/ are sibling worktrees.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'acorn';
import { calibration } from './util/anima-calibration.mjs';
import { sha256 } from 'js-sha256';
import * as diagnostics from '../public/scripts/runtime-errors.js';
import { createRuntimeBus } from '../public/scripts/util/runtime-bus.js';
import { createExtensionServices } from '../public/scripts/extension-services.js';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import * as utils from '../../Anima-Memory-System/scripts/utils.js';
import { createStatusPilot } from '../../Anima-Memory-System/scripts/status_pilot.js';

const read = file => readFileSync(new URL(file + '.js', import.meta.url), 'utf8');
const anima = name => read('../../Anima-Memory-System/' + name);
const host = name => read('../public/scripts/' + name);
const evaluate = (scope, code) => Function(...Object.keys(scope), `'use strict';\n${code}`)(...Object.values(scope));
const body = source => source.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const declarations = (source, names) => parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body
    .map(n => n.declaration ?? n).filter(n => names.includes(n.id?.name)).map(n => source.slice(n.start, n.end)).join('\n');
const statusCode = declarations(anima('scripts/status_logic'), ['triggerStatusUpdate', 'isStatusAbortError']);
const summaryCode = declarations(anima('scripts/summary_logic'), ['requestSummaryFromAPI', 'runSummarizationTask']);
const noop = () => {};
const poison = '<img src=x>private-key https://private/';
const latest = () => diagnostics.recentRuntimeErrors()[0];
const op = 'anima.status';

function page(respond) {
    const chat = [{ mes: 'private-question', is_user: true }, { mes: 'private-answer', swipe_id: 0, swipes: ['private-answer'] }];
    const messages = [], actions = [];
    const context = { chat, characterId: 0, chatId: 'private-file', runtimeErrors: diagnostics.runtimeErrors, extensionSettings: {} };
    const notify = text => messages.push(text);
    const toastr = { warning: notify, error: notify, info: noop };
    const window = { toastr, XMLHttpRequest: EventTarget, SillyTavern: { getContext: () => context }, dispatchEvent: noop,
        TavernHelper: { getChatMessages: () => chat }, _: {}, z: {} };
    const scope = { ...diagnostics, chat, chat_metadata: {}, characters: [{ avatar: 'A.png', chat: context.chatId }], selected_group: null,
        this_chid: 0, getChatVersion: () => 'v1', hasChatSaveConflict: () => false, captureChatSession: () => () => true,
        getRequestHeaders: () => ({}), isGenerating: () => false, sha256, effectInput, setTimeout: noop, clearTimeout: noop,
        console: { warn: noop, error: noop, log: noop, info: noop }, toastr, window,
        fetch: async (_, { body }) => {
            const { action } = JSON.parse(body);
            actions.push(action);
            const result = respond?.(action);
            if (result) return result;
            return Response.json(action === 'claim' ? { state: 'reserved', token: 'private-token' } : { state: action === 'start' ? 'running' : action });
        } };
    const client = evaluate(scope, body(host('background-generation')) + '\nreturn { installBackgroundScheduling, registerBackgroundEffect, processBackgroundEffects, schedulePluginEffects, recoverAnimaStatus };');
    Object.assign(context, client);
    const api = evaluate({ window }, body(anima('scripts/api')) + '\nreturn { apiEvidence, reportAnimaFailure, generateText };');
    let calls = 0, writes = 0;
    const routes = [];
    const config = { source: 'openai', url: 'https://private.invalid', key: 'private-key' };
    context.extensionSettings.anima_memory_system = { api: { status: config, llm: config } };
    const reply = (code, content = poison) => {
        window.$ = { ajax(options) {
            calls++;
            routes.push(options.url);
            options.xhr();
            if (code === 200) options.success({ choices: [{ message: { content } }] });
            else options.error({ status: code, responseText: JSON.stringify({ error: { message: poison } }) }, 'error');
            return { abort: noop };
        } };
    };
    const logic = evaluate({ ...utils, ...api, console: scope.console, $: () => ({ trigger: noop }), SillyTavern: window.SillyTavern, window, toastr,
        activeStatusUpdates: new Set(), getContextData: () => ({}), showStatusErrorToast: notify, getStatusSettings: noop,
        constructStatusPrompt: async () => ({ messages: ['private-prompt'], baseStatus: { data: {} } }), throwIfStatusSyncAborted: noop,
        validateStatusData: () => { throw Error(poison); }, saveStatusToMessage: () => writes++, getSummarySettings: () => ({}),
        setTimeout: fn => fn(), getLastSummarizedId: () => -1, getLastSummarizedIndex: () => 0, getIndexConflictInfo: noop,
        processMessagesWithRegex: msgs => msgs, summaryPrompts: () => [{ content: '{{context}}' }], extractDictUpdates: () => [],
        saveSummaryBatchToWorldbook: () => writes++, document: { dispatchEvent: noop },
    }, `let isSummarizing = false;\n${statusCode}\n${summaryCode}\nreturn { triggerStatusUpdate, runSummarizationTask };`);
    const run = async () => { client.schedulePluginEffects(chat.at(-1), [op]); await client.processBackgroundEffects(); };
    return { ...client, ...logic, ...api, routes, actions, context, messages, reply, config, run, calls: () => calls, writes: () => writes };
}

for (const code of [404, 429, 524]) test(`claim HTTP ${code}: no start, no plugin request and no raw payload`, async () => {
    const p = page(() => new Response(poison, { status: code }));
    p.registerBackgroundEffect(op, () => true, () => assert.fail('not granted'));
    await p.run();
    assert.deepEqual(p.actions, ['claim']);
    assert.deepEqual([latest().stage, latest().status, latest().outcome], ['claim', code, 'not_sent']);
    assert.match(p.messages[0], new RegExp(`HTTP ${code}.*#${latest().id}`));
    assert.doesNotMatch(p.messages[0], /private|<img/);
});

test('configuration exceptions are opaque; busy and already completed claims are silent', async () => {
    const p = page(() => Response.json({ state: 'busy', retryAfter: 500 }));
    p.registerBackgroundEffect(op, () => { throw { get message() { throw Error(poison); } }; }, noop);
    await p.run();
    assert.equal(latest().stage, 'check');
    assert.deepEqual(p.actions, []);
    assert.doesNotMatch(p.messages.join(), /private|<img/);
    for (const state of ['busy', 'done', 'skipped']) {
        const q = page(() => Response.json({ state, retryAfter: 1 }));
        q.registerBackgroundEffect(op, () => true, () => assert.fail('not granted'));
        await q.run();
        assert.deepEqual(q.messages, []);
    }
});

for (const failure of ['lost', 'malformed', 'http']) test(`legacy pilot catches ${failure} start ACK without hiding it or replaying`, async () => {
    let settled = false;
    const p = page(action => {
        if (action === 'start') {
            if (failure === 'lost') throw Error(poison);
            return new Response(poison, { status: failure === 'http' ? 524 : 200 });
        }
        if (action === 'unknown') settled = true;
        if (action === 'claim' && settled) return Response.json({ state: 'unknown' });
    });
    const pilot = createStatusPilot({ context: () => p.context, configured: () => true, eligible: () => true,
        execute: effect => p.triggerStatusUpdate(1, { effect, signal: effect.signal }) });
    await p.run();
    const item = latest();
    assert.deepEqual([item.stage, item.reason, item.outcome], ['start', { lost: 'network', malformed: 'format', http: 'http' }[failure], 'unknown']);
    assert.equal(p.messages.length, 1);
    assert.ok(p.messages[0].includes(item.text));
    assert.doesNotMatch(p.messages[0], /private|<img|重试|尚未派发/);
    await p.run();
    assert.deepEqual(p.actions, ['claim', 'start', 'unknown', 'claim']);
    assert.equal(p.calls(), 0);
    assert.equal(pilot.inspect().pending, 0);
});

for (const [code, content, reason] of [[429, '', 'http'], [0, '', 'network'], [200, poison, 'format'], [200, '', 'empty'], [200, '{"updates":{"hp":5}}', 'invalid']]) {
    test(`managed status ${reason}: original evidence survives unknown settlement`, async () => {
        const p = page();
        p.reply(code, content);
        p.registerBackgroundEffect(op, () => true, effect => p.triggerStatusUpdate(1, { effect }));
        await p.run();
        assert.equal(p.calls(), 1);
        assert.equal(p.writes(), 0);
        assert.deepEqual(p.actions, ['claim', 'start', 'unknown']);
        assert.deepEqual([latest().stage, latest().reason, latest().outcome], ['status', reason, 'unknown']);
        assert.equal(p.messages.length, 1);
        assert.ok(p.messages[0].includes(latest().text));
        assert.doesNotMatch(p.messages[0], /private|<img|重试|尚未派发/);
    });
}

test('summary and status use separate records; old and broken hosts retain the safe local cause', async () => {
    const p = page();
    p.reply(404);
    await p.runSummarizationTask({ force: true, manualIndex: 1, customRange: { start: 0, end: 1 } });
    const summary = latest();
    assert.deepEqual([summary.stage, summary.reason, summary.outcome], ['summary', 'http', 'unknown']);
    assert.equal(p.messages[0], summary.text);
    assert.equal(p.calls(), 1);
    assert.equal(p.writes(), 0);
    p.config.key = '';
    await p.triggerStatusUpdate(1);
    assert.deepEqual([latest().stage, latest().reason, latest().outcome], ['status', 'key', 'not_sent']);
    assert.notEqual(latest().id, summary.id);
    for (const bridge of [undefined, { report() { throw Error(poison); } }]) {
        p.context.runtimeErrors = bridge;
        await p.triggerStatusUpdate(1);
        assert.match(p.messages.at(-1), /缺少接口密钥/);
    }
    assert.equal(p.calls(), 1);
    assert.doesNotMatch(p.messages.join(), /private|<img/);
});

test('recovery is local only, success and cancellation stay silent; a failed restore never clears the result', async () => {
    const prior = latest();
    for (const ok of [true, false]) {
        const p = page(action => action === 'recover' ? Response.json({ state: 'running', token: 'private-token', data: { hp: 5 } }) : undefined);
        p.registerBackgroundEffect(op, () => true, () => assert.fail('paid handler'), async effect => {
            assert.equal(effect.begin, undefined);
            assert.equal(effect.dispatchTicket, undefined);
            return ok;
        });
        assert.equal(await p.recoverAnimaStatus({ avatar: 'A.png', file: p.context.chatId }), ok);
        assert.deepEqual(p.actions, ['recover', ok ? 'done' : 'unknown']);
        assert.equal(await p.triggerStatusUpdate(1, { signal: AbortSignal.abort() }), false);
        assert.equal(p.calls(), 0);
        assert.deepEqual(p.messages, []);
        if (ok) assert.equal(latest(), prior);
        else assert.deepEqual([latest().stage, latest().reason], ['recover', 'storage']);
    }
    const p = page(() => new Response(poison, { status: 524 }));
    p.registerBackgroundEffect(op, () => true, noop, noop);
    await assert.rejects(p.recoverAnimaStatus({ avatar: 'A.png', file: p.context.chatId }, { onFailure() { throw Error(poison); } }), /Receipt unavailable/);
    assert.deepEqual([latest().stage, latest().status, latest().outcome], ['recover', 524, 'unconfirmed']);
    assert.deepEqual(p.actions, ['recover']);
});

test('the real task list bus preserves the original HTTP evidence across HANDLER_FAILED', async () => {
    const pageBus = createRuntimeBus();
    const source = host('st-context');
    evaluate({ pageBus, ...diagnostics, getRequestHeaders: () => ({}), fetch: async () => new Response(poison, { status: 429 }) },
        source.slice(source.indexOf("pageBus.expose('st.server'"), source.indexOf('\n});', source.indexOf("pageBus.expose('st.server'")) + 4));
    await assert.rejects(pageBus.api.call('st.server', 'tasks', { page: 0 }), error => {
        const item = diagnostics.reportTaskFailure({ stage: 'list', error });
        assert.equal(item, latest());
        assert.deepEqual([item.stage, item.status, item.reason], ['list', 429, 'http']);
        return error.code === 'HANDLER_FAILED';
    });
    assert.doesNotMatch(JSON.stringify(diagnostics.recentRuntimeErrors()), /private|<img|https?:/);
});

test('active pilot waits for approval, issues one status ticket and retains HTTP stage on failure', async t => {
    let started = false;
    const p = page(action => {
        if (action === 'start') started = true;
        if (action === 'progress') return Response.json({ state: started ? 'running' : 'reserved' });
    });
    const host = createExtensionServices();
    t.after(() => host.close());
    const dispose = p.installBackgroundScheduling({ scheduler: { run: (_account, _options, fn) => fn() }, getAccount: () => 'synthetic' });
    t.after(dispose);
    Object.assign(p.context, { services: host.api, eventSource: { on: noop, removeListener: noop } });
    const pilot = createStatusPilot({ context: () => p.context, configured: () => true, complete: () => true,
        message: () => ({ message_id: 1, is_user: false, message: p.context.chat[1].mes }),
        execute: effect => p.triggerStatusUpdate(1, { effect, signal: effect.signal }), recover: () => assert.fail('no implicit recovery') });
    assert.equal(pilot.setMode('active'), true);
    await p.run();
    assert.deepEqual([p.actions, p.messages], [[], []]);
    await host.manage(host.diagnostics()[0].key, 'allow');
    p.reply(524);
    await p.run();
    assert.deepEqual(p.routes, ['/api/plugins/anima-rag/proxy/status']);
    assert.deepEqual(p.actions, ['claim', 'progress', 'start', 'progress', 'unknown']);
    assert.deepEqual([latest().stage, latest().reason, latest().outcome], ['status', 'http', 'unknown']);
    assert.equal(p.messages.length, 1);
    assert.equal(p.writes(), 0);
    assert.equal(pilot.inspect().pending, 0);
});

test('dependency polling stays silent until the actual limit; a late helper starts without a failure', () => {
    const source = declarationsFromIndex();
    function declarationsFromIndex() {
        const text = anima('index');
        return text.slice(text.indexOf('function waitForTavernHelper('), text.indexOf('// 入口点', text.indexOf('function waitForTavernHelper(')));
    }
    for (const late of [false, true]) {
        const window = {}, pending = [];
        let starts = 0;
        const p = page();
        evaluate({ window, startAnima: () => starts++, setTimeout: fn => pending.push(fn), console: { log: noop }, reportAnimaFailure: p.reportAnimaFailure }, `${source}\nwaitForTavernHelper();`);
        for (let i = 0; i < 29; i++) pending.shift()();
        assert.deepEqual(p.messages, []);
        if (late) window.TavernHelper = {};
        pending.shift()();
        assert.equal(starts, Number(late));
        assert.equal(p.messages.length, Number(!late));
        if (!late) assert.match(p.messages[0], /等待助手超时.*任务管理 #E/);
        assert.equal(pending.length, 0);
    }
});

function gcPage(messages = [{ role: 'user', content: poison }], save = async () => { throw Error(poison); }) {
    const p = page();
    const callbacks = new Map();
    const $ = selector => ({
        off() { return this; },
        on(event, callback) { callbacks.set(selector + event, callback); },
        html(value) { return value === undefined ? '执行' : this; },
        prop() { return this; },
        val() { return poison; },
    });
    evaluate({ $, ...utils, generateText: p.generateText, reportAnimaFailure: p.reportAnimaFailure,
        console: { log: noop, warn: noop, error: noop }, window: { TavernHelper: { getVariables: noop }, toastr: { error: noop } },
        SillyTavern: { getContext: () => p.context }, toastr: { error: text => p.messages.push(text), success: () => p.messages.push('unexpected success') },
        buildGCPayload: async () => ({ messages }), yamlToObject: () => ({ hp: 1 }),
        getTargetAIFloor: () => ({ message_id: 1 }), saveStatusToMessage: save,
    }, declarations(anima('scripts/status_logic'), ['saveRealtimeStatusVariables']) + '\n' + calibration);
    return { ...p, click: name => callbacks.get(`#btn-gc-${name}click`)({ preventDefault: noop }) };
}

test('calibration distinguishes an empty prompt from an unreadable paid reply', async () => {
    for (const [messages, reason, outcome, calls] of [[[], 'prompt', 'not_sent', 0], [undefined, 'format', 'unknown', 1]]) {
        const p = gcPage(messages);
        p.reply(200);
        await p.click('execute');
        assert.equal(p.calls(), calls);
        assert.deepEqual([latest().stage, latest().reason, latest().outcome], ['calibration', reason, outcome]);
        assert.deepEqual(p.messages, [latest().text]);
        assert.doesNotMatch(p.messages.join(), /private|<img/);
    }
});

test('legacy calibration retains HTTP evidence without a bridge or replay', async () => {
    for (const code of [429, 404, 524]) {
        const p = gcPage();
        p.context.runtimeErrors = undefined;
        p.reply(code);
        await p.click('execute');
        assert.equal(p.calls(), 1);
        assert.equal(p.messages.length, 1);
        assert.match(p.messages[0], new RegExp(`状态校准 HTTP ${code}.*可能已计费.*勿重复提交`));
        assert.doesNotMatch(p.messages[0], /private|<img|重试|尚未派发/);
    }
});

test('calibration write handles both malicious exceptions and explicit false without claiming success', async () => {
    for (const save of [undefined, async () => false]) {
        const p = gcPage(undefined, save);
        await p.click('apply');
        assert.equal(p.calls(), 0);
        assert.deepEqual([latest().stage, latest().reason, latest().outcome], ['calibration', 'storage', 'unconfirmed']);
        assert.deepEqual(p.messages, [latest().text]);
        assert.doesNotMatch(JSON.stringify([p.messages, diagnostics.recentRuntimeErrors()]), /private|<img|https?:/);
    }
});

test('registered status macro never exposes malicious exceptions in HTML or diagnostics', () => {
    const callbacks = [];
    const window = { TavernHelper: { registerMacroLike: (_, fn) => callbacks.push(fn), getVariables: () => ({ anima_data: { hp: 1 } }) } };
    evaluate({ window, console: { log: noop, error: noop }, customMacroReplacers: [], registerAnimaHidingRegex: async () => {},
        getStatusSettings: () => ({ beautify_settings: { enabled: true } }), createRenderContext: data => data,
        renderAnimaTemplate: () => '{{status}}', objectToYaml: () => { throw Error(poison); },
    }, declarations(anima('scripts/status_logic'), ['initStatusMacro']) + '\ninitStatusMacro();');
    const html = callbacks[0]({}, '', '1');
    assert.match(html, /状态渲染失败/);
    assert.doesNotMatch(JSON.stringify([html, diagnostics.recentRuntimeErrors()]), /private|<img|https?:/);
});

// Exercise the real nested handlers, including the draft recovery and cleanup branches.
const script = read('../public/script');
const generate = parse(script, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n).find(n => n.id?.name === 'Generate');
const handlers = generate.body.body.filter(n => ['notifyFailure', 'onError', 'onChatFailure'].includes(n.id?.name)).map(n => script.slice(n.start, n.end)).join('\n');
const generationCode = declarations(script, ['GenerationRefusal', 'GenerationTargetError', 'GenerationSaveError', 'generationFailureFlags',
    'ChatSaveDeadline', 'sendGenerationRequest', 'sendStreamingRequest', 'generationNotice']) + '\n' + declarations(host('openai'), ['sendOpenAIRequest']);
function generationPage(overrides = {}) {
    const messages = [], downloads = [], steps = [];
    const controller = new AbortController();
    const scope = { ...diagnostics, type: 'normal', main_api: 'kobold', generationController: controller, abortController: controller,
        textareaText: 'private-input', chatFailure: undefined, ownerProcessor: null, streamingProcessor: null, modelResponse: undefined, guardReason: undefined,
        responseReason: undefined, preflightFailed: false, background: { id: 'synthetic' }, getGenerateUrl: noop, getRequestHeaders: noop,
        finishBackground: () => steps.push('finish'), interruptedBackground: () => steps.push('interrupted'), unblockGeneration: () => steps.push('unblock'),
        toastr: { warning(text, _, options) { messages.push(text); options.onclick(); } }, download: text => downloads.push(text), ...overrides };
    const api = evaluate(scope, `${generationCode}\n${handlers}\nreturn { onError, onChatFailure, sendGenerationRequest, sendStreamingRequest, ChatSaveDeadline, GenerationTargetError };`);
    return { ...api, messages, downloads, steps, controller };
}

test('generation: opaque rejections do not forge a save refusal or replace the exception or draft', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const error of [proxy, null, poison, { get name() { throw Error(poison); } },
        { code: 'save_result_unknown', error: { message: poison }, status: 429, requestId: 'deadbeef-123' }]) {
        const p = generationPage();
        assert.throws(() => p.onError(error), e => Object.is(e, error));
        assert.deepEqual(p.steps, ['unblock']);
        assert.deepEqual(p.downloads, ['private-input']);
        assert.equal(p.messages.length, 1);
        assert.match(p.messages[0], /生成.*结果未知.*勿重复提交.*任务管理 #E/);
        assert.doesNotMatch(p.messages[0], /private|<img|429|deadbeef|尚未派发|已拒绝/);
    }
    const p = generationPage();
    const refusal = p.ChatSaveDeadline.refusal('save_wait_timeout');
    refusal.error.message = poison;
    assert.throws(() => p.onError(refusal), e => e === refusal);
    assert.deepEqual(p.steps, ['finish', 'unblock']);
    assert.match(p.messages[0], /等待保存超时/);
    assert.doesNotMatch(p.messages[0], /private/);
});

test('generation: aborted and stale turns do not add failures; toast exceptions cannot block cleanup', () => {
    const before = latest();
    const stale = generationPage({ abortController: new AbortController() });
    const stopped = generationPage();
    stopped.controller.abort();
    const error = Error(poison);
    for (const p of [stale, stopped]) assert.throws(() => p.onError(error), e => e === error);
    assert.deepEqual(stale.steps, []);
    assert.deepEqual(stopped.steps, ['unblock']);
    assert.deepEqual(stopped.downloads, ['private-input']);
    assert.equal(latest(), before);
    const broken = generationPage({ toastr: { warning() { throw Error(poison); } } });
    assert.throws(() => broken.onError(error), e => e === error);
    assert.deepEqual(broken.steps, ['unblock']);
});

test('non-streaming transport keeps HTTP evidence even for non-JSON bodies, and preserves the thrown value', async () => {
    for (const body of [poison, JSON.stringify({ error: { message: poison }, code: 'save_wait_timeout', name: 'TypeError', generationUnknown: true })]) {
        const response = new Response(body, { status: 429, headers: { 'X-ST-Request-Id': 'deadbeef-123' } });
        let calls = 0, observed;
        const p = generationPage({ fetchGeneration: async () => { calls++; return response; } });
        await assert.rejects(p.sendGenerationRequest('normal', {}, { onResponse: r => { observed = r; throw Error(poison); } }), error => {
            if (body === poison) assert(error instanceof SyntaxError);
            else assert.deepEqual(error, JSON.parse(body));
            const ui = generationPage({ modelResponse: observed, responseReason: 'http' });
            assert.throws(() => ui.onError(error), e => e === error);
            assert.deepEqual(ui.steps, ['unblock']);
            assert.match(ui.messages[0], /HTTP 429.*核对配额和频率.*可能已计费/);
            assert.doesNotMatch(ui.messages[0], /private|<img|deadbeef|尚未派发/);
            return true;
        });
        assert.equal(calls, 1);
    }
});

function dbPage(bridge, mode) {
    let calls = 0, reads = 0;
    const messages = [];
    const window = { SillyTavern: { getContext: () => ({ runtimeErrors: bridge }) }, toastr: { error: message => messages.push(message) },
        XMLHttpRequest: class { status = 404; } };
    const api = evaluate({ window }, body(anima('scripts/api')) + '\nreturn { reportAnimaFailure };');
    const $ = { ajax(options) {
        calls++;
        if (mode === 'throw') throw { get message() { reads++; throw Error(poison); } };
        options.xhr();
        if (mode === 'business') return options.success({ success: false, message: poison });
        options.error({ get responseText() { reads++; throw Error(poison); }, get statusText() { reads++; throw Error(poison); } }, mode, poison);
    } };
    const db = evaluate({ ...api, $, window, getEffectiveSettings: () => ({}), getAnimaConfig: () => ({ rag: { key: poison, model: poison } }) },
        body(anima('scripts/db_api')) + '\nreturn { callBackend, deleteCollection, reportDatabaseFailure };');
    return { ...db, messages, calls: () => calls, reads: () => reads };
}

test('vector operations: no response text reads, once-only notices, old-host and broken-bridge fallbacks', async () => {
    for (const bridge of [diagnostics.runtimeErrors, undefined, { report() { throw Error(poison); } }]) {
        const p = dbPage(bridge, 'error');
        await assert.rejects(p.callBackend('/insert', {}), /向量请求未确认/);
        assert.match(p.messages[0], /向量接口.*接口.*可能已计费/);
        assert.deepEqual(await p.deleteCollection(poison), { success: false });
        assert.match(p.messages[1], /向量删除/);
        await assert.rejects(p.callBackend('/query', {}), { retryable: false });
        assert.deepEqual([p.calls(), p.reads(), p.messages.length], [3, 0, 2]);
        assert.doesNotMatch(p.messages.join(), /生成|private|<img|404|重试/);
        for (const mode of ['throw', 'timeout', 'business']) {
            const failure = dbPage(bridge, mode);
            assert.equal((await failure.deleteCollection(poison)).success, false);
            assert.deepEqual([failure.calls(), failure.reads(), failure.messages.length], [1, 0, 1]);
            assert.match(failure.messages[0], mode === 'timeout' ? /向量删除.*超时/ : /向量删除/);
            assert.doesNotMatch(failure.messages[0], /private|<img|可能已计费/);
        }
    }
});

test('generation guard delegates a single notice only to its owner, keeping legacy guards intact', async () => {
    const location = new URL('http://127.0.0.1:12345');
    for (const [status, code, expected] of [[503, 'generation_maintenance', 'maintenance'], [409, 'generation_protocol', 'protocol'],
        [409, 'generation_replay', 'unknown'], [502, poison, 'unknown'], [0, '', 'network']]) {
        const notices = [];
        let calls = 0;
        const failure = Error(poison);
        const window = { fetch: async () => {
            calls++;
            if (!status) throw failure;
            return Response.json({ error: { code, message: poison } }, { status });
        } };
        const install = evaluate({ window, location, document: { baseURI: location.href } }, body(host('util/generation-guard')) + '\nreturn installGenerationGuard;');
        install({ check: async () => true, notice: text => notices.push(text), unknown: () => notices.push('unknown') });
        for (const owned of [true, false]) {
            const request = window.fetch('/api/backends/kobold/generate', { method: 'POST',
                onGuardFailure: owned ? reason => { notices.push(reason); return true; } : undefined });
            if (status) assert.equal((await request).status, status);
            else await assert.rejects(request, e => e === failure);
        }
        assert.equal(calls, 2);
        assert.equal(notices.length, 2);
        assert.equal(notices[0], expected);
        assert.match(notices[1], /维护|版本|unknown/);
        assert.doesNotMatch(notices.join(), /private|<img/);
    }
});

test('vector insert and single/batch delete callers never echo or re-notify a database failure', async () => {
    const commands = ['insertMemory', 'deleteMemory', 'deleteBatchMemory'];
    const code = declarations(anima('scripts/rag_logic'), commands);
    for (const mode of ['throw', 'error']) {
        const p = dbPage(diagnostics.runtimeErrors, mode);
        const rag = evaluate({ ...p, getEffectiveSettings: noop, processMacros: value => value, getBm25BackendConfig: noop,
            SillyTavern: { getContext: () => ({}) }, console: { log: noop } }, `${code}\nreturn { ${commands} };`);
        const result = await rag.insertMemory('synthetic', [], 1, 'synthetic');
        assert.equal(result.success, false);
        await rag.deleteMemory('synthetic', 1);
        await rag.deleteBatchMemory('synthetic', 1);
        assert.deepEqual([p.calls(), p.reads(), p.messages.length], [3, 0, 3]);
        assert.match(p.messages[0], /向量接口/);
        assert.match(p.messages[1], /向量删除/);
        assert.doesNotMatch(JSON.stringify([result, p.messages]), /private|<img|https?:/);
    }
});

test('a second guard ping can refuse dispatch without a duplicate or an unknown billing claim', async () => {
    const location = new URL('http://127.0.0.1:12345');
    for (const reason of ['protocol', 'maintenance', 'network']) {
        let calls = 0, p;
        const notices = [];
        const window = { fetch: () => { calls++; } };
        const code = body(host('util/generation-guard')) + '\n' + declarations(script, ['pingServer']);
        const api = evaluate({ window, location, document: { baseURI: location.href }, generationProtocol: 'local', getRequestHeaders: noop,
            console: { error: noop }, generationNotice: text => notices.push(text), fetch: async () => {
                if (reason === 'network') throw Error(poison);
                return new Response(poison, { headers: { 'X-ST-Generation-State': reason, 'X-ST-Generation-Protocol': 'different' } });
            } }, code + '\nreturn { installGenerationGuard, pingServer };');
        api.installGenerationGuard({ check: (writing, handled) => api.pingServer(true, writing, handled) });
        await assert.rejects(window.fetch('/api/backends/kobold/generate', { method: 'POST', onGuardFailure(guardReason, preflightFailed) {
            p = generationPage({ guardReason, preflightFailed });
            return true;
        } }), error => {
            assert.throws(() => p.onError(error), e => e === error);
            return true;
        });
        assert.deepEqual([calls, notices.length, p.messages.length], [0, 0, 1]);
        assert.deepEqual([latest().reason, latest().stage, latest().outcome], [reason, 'check', 'not_sent']);
        assert.doesNotMatch(p.messages[0], /private|可能已计费/);
    }
});

test('Generate: both Chat Completion entry points hand one safe notice to the owner with draft recovery', async () => {
    for (const stream of [false, true]) {
        let calls = 0, records = 0;
        const ownerProcessor = stream ? { abortController: new AbortController() } : null;
        const p = generationPage({ main_api: 'openai', ownerProcessor, streamingProcessor: ownerProcessor,
            oai_settings: {}, chat_completion_sources: { VERTEXAI: 'vertexai' }, getChatCompletionModel: noop,
            getRequestHeaders: noop, eventSource: { emit: noop }, event_types: {},
            createGenerationParameters: () => ({ stream, generate_data: { chat_completion_source: 'vertexai' } }),
            fetchGeneration: async () => { calls++; return new Response(poison, { status: 502 }); },
        });
        const remove = diagnostics.subscribeRuntimeErrors(() => records++);
        try {
            const send = stream ? p.sendStreamingRequest : p.sendGenerationRequest;
            await assert.rejects(send('normal', { prompt: [] }, { onChatFailure: p.onChatFailure }), error => {
                const item = latest();
                assert.equal(error.message, item.text);
                assert.throws(() => p.onError(error), e => e === error);
                assert.deepEqual(p.messages, [item.text + ' 点击此提示下载本次输入的文本副本。']);
                assert.match(item.text, /生成.*HTTP 502.*可能已计费.*任务管理 #E/);
                assert.doesNotMatch(item.text, /private|<img|https?:/);
                assert.equal(diagnostics.reportRuntimeError({ component: 'generation', stage: 'check', reason: 'failed', outcome: 'failed', error }), item);
                return true;
            });
            assert.deepEqual([calls, records, p.steps, p.downloads], [1, 1, ['unblock'], ['private-input']]);
        } finally { remove(); }
    }
});

test('Chat Completion: local save refusal and target version exception bypass transport diagnostics', async () => {
    const before = latest();
    for (const save of [false, true]) {
        const p = generationPage({ main_api: 'openai', oai_settings: {}, chat_completion_sources: { VERTEXAI: 'vertexai' },
            getChatCompletionModel: noop, getRequestHeaders: noop, eventSource: { emit: noop }, event_types: {},
            createGenerationParameters: () => ({ generate_data: { chat_completion_source: 'vertexai' } }),
            fetchGeneration: async (_, options) => options.assertTarget(),
        });
        const error = save ? p.ChatSaveDeadline.refusal('save_result_unknown') : new p.GenerationTargetError();
        await assert.rejects(p.sendGenerationRequest('normal', {}, {
            assertTarget() { throw error; }, onChatFailure: p.onChatFailure,
        }), e => e === error);
        assert.throws(() => p.onError(error), e => e === error);
        assert.equal(latest(), before);
        if (save) {
            assert.deepEqual(p.steps, ['finish', 'unblock']);
            assert.equal(p.messages.length, 1);
            assert.match(p.messages[0], /未发送生成请求/);
        } else assert.deepEqual(p.messages, []);
    }
});

// Only skip prompt assembly: run the command catches, quiet/raw wrappers, Generate's
// rejection handlers, Chat Completion adapter and guarded fetch from the page.
const commandCode = declarations(host('slash-commands'), ['generateRawCallback', 'generateCallback']);
const quietCode = declarations(script, ['generateQuietPrompt', 'generateRaw', 'generateRawData', 'fetchGeneration']);
for (const command of ['generateRawCallback', 'generateCallback']) {
    test(`${command}: Chat Completion owns the notice through the final command catch`, async () => {
        for (const mode of ['format', 'preflight', 'network']) {
            const messages = [], steps = [], logs = [];
            const notify = (...args) => messages.push(args);
            const location = new URL('http://127.0.0.1:12345');
            const controller = new AbortController();
            const networkError = new TypeError(poison);
            let posts = 0, checks = 0, records = 0;
            const window = { fetch: async () => {
                posts++;
                if (mode === 'network') throw networkError;
                return new Response(poison);
            } };
            const document = { baseURI: location.href, getElementById: () => ({ value: '' }) };
            const install = evaluate({ window, location, document }, body(host('util/generation-guard')) + '\nreturn installGenerationGuard;');
            install({ notice: notify, unknown: notify, check: async (_, handled) => {
                checks++;
                if (mode !== 'preflight') return true;
                if (!handled('protocol', true)) notify('guard');
                return false;
            } });
            const scope = {
                ...diagnostics, document, fetch: window.fetch, main_api: 'openai', oai_settings: {},
                type: 'quiet', generationController: controller, abortController: controller, chatFailure: undefined,
                ownerProcessor: null, streamingProcessor: null, background: null, textareaText: '', responseReason: undefined,
                unblockGeneration: () => steps.push('unblock'), createRawPrompt: () => [], getRequestHeaders: noop,
                eventSource: { emit: noop, on: noop, removeListener: () => steps.push('remove') }, event_types: {},
                TempResponseLength: { setupEventHook: noop }, chat_completion_sources: { VERTEXAI: 'vertexai' },
                getChatCompletionModel: noop, createGenerationParameters: () => ({ generate_data: { chat_completion_source: 'vertexai' } }),
                toastr: { warning: notify, error: notify }, console: { error: (...args) => logs.push(args) }, t: String.raw,
                $: () => ({ val: () => [{ dispatchEvent: noop }] }), resolveVariable: x => x, isTrueBoolean: Boolean, isFalseBoolean: () => false,
                deactivateSendButtons: () => steps.push('lock'), activateSendButtons: () => steps.push('unlock'),
                setEphemeralStopStrings: noop, flushEphemeralStoppingStrings: () => steps.push('flush'),
            };
            const run = evaluate(scope, `${generationCode}\n${handlers}\n${quietCode}\n${commandCode}
                function Generate(type) { return sendGenerationRequest(type, { prompt: [] }, { onChatFailure }).catch(onError); }
                return ${command};`);
            const remove = diagnostics.subscribeRuntimeErrors(() => records++);
            try {
                assert.equal(await run({ lock: 'true' }, 'synthetic'), '');
                assert.deepEqual(steps, ['lock', command === 'generateRawCallback' ? 'remove' : 'unblock', 'unlock', 'flush']);
                assert.deepEqual([checks, posts, records, messages.length], [1, mode === 'preflight' ? 0 : 1, 1, 1]);
                assert.equal(messages[0][0], latest().text);
                assert.match(latest().text, /任务管理 #E/);
                assert.equal(latest().reason, mode === 'preflight' ? 'protocol' : mode);
                assert.doesNotMatch(JSON.stringify([messages, diagnostics.recentRuntimeErrors()]), /private|<img|https?:|SyntaxError|TypeError|Generation unavailable/);
                assert.deepEqual(logs, []);
                if (mode === 'network') {
                    assert.equal(diagnostics.hasChatCompletionNotice(networkError), true);
                    assert.equal(diagnostics.hasChatCompletionNotice(new TypeError(poison)), false);
                }
            } finally { remove(); }
        }
    });
}

test('generation commands retain the legacy notice for other failures with identical messages', async () => {
    const original = new Error('Generation unavailable');
    const other = new Error(original.message);
    const evidence = { component: 'generation', stage: 'check', reason: 'protocol', outcome: 'not_sent' };
    diagnostics.reportRuntimeError({ ...evidence, error: original, chatCompletion: true });
    diagnostics.reportRuntimeError({ ...evidence, error: other });
    const messages = [];
    const reject = async () => { throw other; };
    const commands = evaluate({ ...diagnostics, generateRaw: reject, generateQuietPrompt: reject,
        $: () => ({ val: () => [{ dispatchEvent: noop }] }), resolveVariable: noop, isTrueBoolean: noop, isFalseBoolean: noop,
        setEphemeralStopStrings: noop, flushEphemeralStoppingStrings: noop, console: { error: noop },
        toastr: { error: text => messages.push(text) }, t: String.raw,
    }, commandCode + '\nreturn [generateRawCallback, generateCallback];');
    for (const run of commands) assert.equal(await run({}, 'synthetic'), '');
    assert.deepEqual(messages, [other.message, other.message]);
});
