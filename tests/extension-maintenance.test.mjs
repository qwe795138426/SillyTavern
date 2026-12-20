import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import _ from 'lodash';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const third = name => read('public/scripts/extensions/third-party/' + name);
const ap = name => read('data/default-user/extensions/advanced-preset/src/' + name + '.ts');
const runner = file => third('JS-Slash-Runner/src/' + file + '.ts');
const template = file => third('ST-Prompt-Template/src/' + file + '.ts');
const anima = file => third('Anima-Memory-System/scripts/' + file + '.js');
const memory = third('ST-Memory-Context/index.js');
const noop = () => {};
const quiet = { log: noop, warn: noop, debug: noop, error: (...args) => assert.fail(args.join(' ')), trace: noop };
function part(text, start, end) {
    const i = text.indexOf(start);
    const j = end ? text.indexOf(end, i + start.length) : text.length;
    assert.ok(i >= 0 && j > i, `missing ${start} / ${end}`);
    return text.slice(i, j);
}
function load(source, env, names) {
    const js = stripTypeScriptTypes(source.replace(/^export /gm, ''));
    return Function('console', ...Object.keys(env), `${js}\nreturn {${names}}`)(quiet, ...Object.values(env));
}
const { EventEmitter } = load(part(read('public/lib/eventemitter.js'), 'var indexOf;', 'export {'), { localStorage: { getItem: noop } }, 'EventEmitter');
const { event_types } = load(part(read('public/scripts/events.js'), 'export const event_types', 'export const eventSource'), {}, 'event_types');
const listeners = bus => Object.values(bus.events).flat().length;

function promptHandler(chat, eventSource) {
    const source = part(template('modules/handler'), 'async function handleSwipeDeleted');
    const handlers = Object.fromEntries([...source.matchAll(/\bhandle\w+/g)].map(([name]) => [name, noop]));
    delete handlers.handleSwipeDeleted;
    return load(source, { chat, eventSource, settings: { enabled: true }, event_types, ...handlers }, 'init,exit');
}
for (const order of ['runner', 'template', 'both', 'reversed']) {
    test(`swipe removal preserves shared variables and false flags (${order})`, async () => {
        const chat = [{ swipes: ['a', 'c'], variables: [{ v: 1 }, { v: 2 }, { v: 3 }], variables_initialized: [true, false, true], is_ejs_processed: [false, true, false] }];
        const eventSource = new EventEmitter();
        const { registerSwipeEvent } = load(part(runner('swipe'), 'export function registerSwipeEvent'), { chat, eventSource, event_types, _, version: '1.14.0', compare: () => true }, 'registerSwipeEvent');
        if (order === 'runner' || order === 'both') registerSwipeEvent();
        if (order !== 'runner') await promptHandler(chat, eventSource).init();
        if (order === 'reversed') registerSwipeEvent();
        await eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId: 0, swipeId: 1, newSwipeId: 1 });
        assert.deepEqual(chat[0].variables, [{ v: 1 }, { v: 3 }]);
        if (order !== 'runner') {
            assert.deepEqual(chat[0].variables_initialized, [true, true]);
            assert.deepEqual(chat[0].is_ejs_processed, [false, false]);
        }
    });
}

test('Prompt Template concurrent init and exit release generation and editor listeners', async () => {
    const eventSource = new EventEmitter();
    const handler = promptHandler([], eventSource);
    const editor = load(part(template('modules/code-editor'), 'let monaco:', 'async function setupEditor'), {
        eventSource, event_types, settings: {}, reloadWorldInfoPage: noop, EVENT_SETTINGS_CHANGED: 'settings', window: { clearTimeout }, $: () => ({ off: noop }),
    }, 'init,exit');
    const plugin = load(part(template('index'), 'interface PluginInfo', 'export const info'), {
        finit: handler.init, fexit: handler.exit, cinit: editor.init, cexit: editor.exit, vinit: noop, vexit: noop, uinit: noop, uexit: noop, einit: noop, eexit: noop,
    }, 'init,exit');
    await Promise.all([plugin.init(), plugin.init()]);
    const counts = [eventSource.events.js_generation_before_end.length];
    await plugin.exit();
    counts.push(listeners(eventSource));
    await plugin.init(); await plugin.exit();
    counts.push(listeners(eventSource));
    assert.deepEqual(counts, [1, 0, 0]);
});

test('Runner once injection cleans every sibling listener and only its own prompt', async () => {
    const eventSource = new EventEmitter();
    const page = new EventEmitter();
    page.off = page.removeListener;
    const extension_prompts = {};
    const { injectPrompts } = load(part(runner('function/inject'), 'export type InjectionPrompt'), {
        eventSource, extension_prompts, setExtensionPrompt: (id, value) => extension_prompts[id] = { value }, uuidv4: () => 'auto',
        iframe_events: { GENERATION_ENDED: 'js_generation_ended' }, tavern_events: event_types, _, window: {}, $: () => page,
    }, 'injectPrompts');
    for (let i = 0; i < 12; i++) {
        injectPrompts([{ id: 'x', content: 'old' }], { once: true });
        await eventSource.emit(event_types.GENERATION_STOPPED);
    }
    assert.deepEqual([listeners(eventSource), listeners(page)], [0, 0]);
    const old = injectPrompts([{ id: 'x', content: 'old' }, { content: 'auto' }], { once: true });
    const next = injectPrompts([{ id: 'x', content: 'new' }]);
    old.uninject();
    assert.deepEqual(extension_prompts, { x: { value: 'new' } });
    next.uninject();
    assert.equal(listeners(eventSource) + listeners(page), 0);
});

test('Runner raw generation awaits async listeners and consumes replacement chat', async () => {
    const eventSource = new EventEmitter();
    const { handleCustomPath } = load(part(runner('function/generate/generateRaw'), 'export async function handleCustomPath'), {
        eventSource, event_types, oai_settings: {}, ChatCompletion: class { setTokenBudget() {} reserveBudget() {} freeBudget() {} getChat() { return [{ content: 'raw' }]; } },
        convertSystemPromptsToCollection: () => ({}), Message: { createAsync: noop }, processChatHistoryAndInject: noop,
    }, 'handleCustomPath');
    eventSource.makeFirst(event_types.CHAT_COMPLETION_PROMPT_READY, async data => { await tick(); data.chat[0].content = 'preset'; });
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, data => { data.chat = [...data.chat, { content: 'memory' }]; });
    const { prompt } = await handleCustomPath({}, { order: [] }, 'x');
    assert.deepEqual(prompt.map(m => m.content), ['preset', 'memory']);
});

function responseFixture() {
    const eventSource = new EventEmitter();
    const response = runner('function/generate/responseGenerator');
    const code = part(response, 'class StreamingProcessor', 'function resolveProxyPreset') + part(response, 'async function handleResponse(', '/**') + part(response, 'export async function generateResponse(');
    const api = load(code, { eventSource, event_types, power_user: { streaming_fps: 30 }, Stopwatch: class { tick(fn) { return fn(); } },
        cleanUpMessage: x => x, isOdd: noop, countOccurrences: noop, extractMessageFromData: x => x, extractReasoningFromData: noop, createGenerateResult: x => x,
        saveChatConditionalDebounced: noop, clearInjectionPrompts: noop, resolveEffectiveToolCallOptions: () => ({}), oai_settings: {}, $: () => ({ is: noop }),
        sendOpenAIRequest: async () => { throw new Error('before settings'); },
    }, 'StreamingProcessor,handleResponse,generateResponse');
    return { ...api, eventSource };
}
for (const stream of [true, false]) {
    test(`Prompt Template custom rendering is delivered once to Runner callers and ended listeners (stream=${stream})`, async () => {
        const f = responseFixture();
        const { handleCustomGenerated } = load('let runID = 1;\n' + part(template('modules/handler'), 'async function handleCustomGenerated', 'async function handleSwipeDeleted'), {
            settings: { enabled: true }, prepareContext: async () => ({}), applyRegex: (_, m) => m, escapeReasoningBlocks: x => x,
            getCurrentChatId: () => 'A', evalTemplateHandler: async text => { await tick(); return text.replace('<%=name%>', 'Alice'); },
        }, 'handleCustomGenerated');
        const ended = [];
        f.eventSource.on('js_generation_before_end', handleCustomGenerated);
        f.eventSource.on('js_generation_ended', text => ended.push(text));
        const processor = new f.StreamingProcessor('test', new AbortController());
        processor.generator = async function* () { yield { text: 'Hi' }; yield { text: 'Hi <%=name%>' }; };
        const result = stream ? await processor.generate() : await f.handleResponse('Hi <%=name%>', 'test', false);
        assert.deepEqual([result, ended], ['Hi Alice', ['Hi Alice']]);
    });
}

test('Runner stream cancelled while a template resolves never publishes ended', async () => {
    const f = responseFixture();
    const controller = new AbortController();
    let ends = 0;
    f.eventSource.on('js_generation_before_end', async () => { await tick(); controller.abort(); });
    f.eventSource.on('js_generation_ended', () => ends++);
    const processor = new f.StreamingProcessor('stop', controller);
    processor.generator = async function* () { yield { text: 'part' }; };
    await assert.rejects(processor.generate(), /AbortError/);
    assert.equal(ends, 0);
});

test('Runner failure before settings leaves no tool or reasoning injector', async () => {
    const f = responseFixture();
    await assert.rejects(f.generateResponse({ prompt: [] }, false, 'test', undefined, new AbortController()), /before settings/);
    assert.equal(listeners(f.eventSource), 0);
});

test('Runner early streaming return cancels the upstream reader', async () => {
    const source = runner('function/generate/responseGenerator');
    const eventSource = new EventEmitter();
    let cancelled = 0;
    const body = new ReadableStream({ start(controller) { controller.enqueue({ data: '{"text":"first"}' }); }, cancel() { cancelled++; } });
    const { sendChatCompletionRequestStreaming } = load(part(source, 'async function* sendChatCompletionRequestStreaming', 'async function sendCustomApiRequestNonStreaming'), {
        eventSource, event_types, getEventSourceStream: () => new TransformStream(), oai_settings: {}, getChatCompletionModel: noop, getChatCompletionModelCompat: noop,
        getRequestHeaders: noop, isSupportedToolCallSource: noop, createGenerationParameters: () => ({ generate_data: {} }), fetch: async () => ({ ok: true, body }),
        getStreamingReply: p => p.text, tryParseStreamingError: noop,
    }, 'sendChatCompletionRequestStreaming');
    for await (const entry of sendChatCompletionRequestStreaming([], new AbortController().signal)) {
        assert.equal(entry.text, 'first');
        break;
    }
    await tick();
    assert.equal(cancelled, 1);
});

test('Vertex repeated initialization on the same select mounts one editor and listener', () => {
    const code = third('Vertex-Custom-Models/index.js');
    const mount = Function('document', 'extension_settings', 'saveSettingsDebounced', part(code, 'const providers', '// old popups') + part(code, 'for (const provider of providers)'));
    const counts = [0, 0, 0, 0];
    const select = { dataset: {}, children: [], parentElement: { querySelector: () => ({ append() { counts[0]++; } }) }, insertBefore() { counts[1]++; }, addEventListener() { counts[2]++; } };
    const doc = { querySelector: s => s === '#model_vertexai_select' ? select : null, createElement: tag => { if (tag === 'option') counts[3]++; return { classList: { add: noop }, append: noop, addEventListener: noop }; } };
    const settings = { customModels: { provider: { vertexai: Array.from({ length: 500 }, (_, i) => String(i)) } } };
    for (let i = 0; i < 2; i++) mount(doc, settings, noop);
    assert.deepEqual(counts, [1, 1, 1, 500]);
});

function presetFixture() {
    const eventSource = new EventEmitter();
    const { registry } = load(part(ap('core/context'), 'let counter'), {}, 'registry');
    const { onSettingsReady } = load(part(ap('core/fetch-gate'), 'export function onSettingsReady'), { registry, MARKER: '__ap_gen_id' }, 'onSettingsReady');
    load(part(ap('index'), '  const first =', '  const pull ='), { registry, eventSource, E: event_types, installMemorySync: noop, installVariableGuard: noop, onSettingsReady }, '');
    return { eventSource, registry };
}
for (const event of ['GENERATION_STOPPED', 'CHAT_CHANGED', 'OAI_PRESET_CHANGED_AFTER']) {
    test(`Advanced Preset ${event} drops pending and unclaimed context before settings`, async () => {
        const { registry, eventSource } = presetFixture();
        const ctx = { id: 'old', createdAt: Date.now() };
        registry.arm(ctx); registry.setPending(ctx);
        await eventSource.emit(event_types[event]);
        const body = {};
        await eventSource.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, body);
        assert.deepEqual([body, registry.peekPending(), registry.get(ctx.id)], [{}, null, undefined]);
    });
}

test('Advanced Preset maps duplicate timestamps and filtered history in linear work', async () => {
    const real = Array.from({ length: 300 }, (_, i) => ({ send_date: i >> 1, name: 'U', is_user: true, mes: String(i), extra: {} }));
    const chat = real.map(m => ({ ...m }));
    real.unshift({ is_system: true, send_date: 0, name: 'U', is_user: true });
    let reads = 0;
    for (const m of real) { const d = m.send_date; Object.defineProperty(m, 'send_date', { get() { reads++; return d; } }); }
    const { realIndexOf } = load(part(ap('core/interceptor'), '  const real = st().chat;', '  // Storylines'), { chat, st: () => ({ chat: real }) }, 'realIndexOf');
    assert.deepEqual([realIndexOf[0], realIndexOf[1], realIndexOf[299], reads], [1, 2, 300, 301]);
});

function vectorFixture() {
    const active = new Set();
    const ctx = { chatId: 'A', chat: [{ is_user: true, mes: 'question' }] };
    const C = { vectorEnabled: true, masterSwitch: true, vectorUrl: 'mock', vectorKey: 'mock' };
    const VM = { search: async () => [{ text: 'A-memory', score: 1 }] };
    const env = { C, SillyTavern: { getContext: () => ctx }, window: { Gaigai: { VM, config_obj: C, cleanMemoryTags: s => s, m: { ctx: () => ctx } } },
        setTimeout(fn) { active.add(fn); return fn; }, clearTimeout: fn => active.delete(fn) };
    return { ctx, VM, active, ...load(part(memory, '    function createVectorInjectionMeta', '    async function opmt('), env, 'executeVectorSearch,injectVectorIntoRequestBody') };
}

test('Memory Context: draft render and delayed summary retry cannot process a replacement turn', () => {
    const timers = new Map();
    const pendingTimers = {};
    let loads = 0;
    const ctx = { chatId: 'A', chat: [{ mes: 'partial', extra: { background_draft: 'job' } }] };
    const window = { isSummarizing: false };
    const { omsg } = load(part(memory, '    function omsg(id)', '    async function ochat()'), {
        C: { masterSwitch: true }, m: { ctx: () => ctx, gid: () => ctx.chatId, load: () => loads++ },
        pendingTimers, window, setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn),
    }, 'omsg');
    const fire = ms => {
        const fn = [...timers.keys()].find(fn => timers.get(fn) === ms);
        assert.ok(fn); timers.delete(fn); fn();
    };
    omsg(0);
    assert.equal(timers.size, 0);
    ctx.chat[0] = { mes: 'complete', extra: { background_id: 'job' } };
    window.isSummarizing = true;
    omsg(0); fire(1000);
    assert.equal(timers.size, 1);
    ctx.chatId = 'B';
    ctx.chat[0] = { mes: 'replacement' };
    window.isSummarizing = false;
    fire(2000);
    assert.equal(timers.size, 0);
    assert.equal(loads, 0);
    assert.deepEqual(pendingTimers, {});
});

test('Memory Context: managed render and an earlier untagged render timer leave execution to the receipt', () => {
    const message = { mes: 'streaming', extra: {} };
    const ctx = { chatId: 'A', chat: [message], registerBackgroundEffect: noop };
    let loads = 0;
    const timers = [];
    const { omsg } = load(part(memory, '    function omsg(id)', '    async function ochat()'), {
        C: { masterSwitch: true }, m: { ctx: () => ctx, gid: () => ctx.chatId, load: () => loads++ },
        pendingTimers: {}, window: {}, setTimeout(fn) { timers.push(fn); return fn; }, clearTimeout: noop,
    }, 'omsg');
    omsg(0);
    message.extra.background_id = 'job';
    omsg(0);
    assert.equal(timers.length, 1);
    timers[0]();
    assert.equal(loads, 0);
});

test('Memory Context: re-ranking does not mutate shared results across repeated recall', async () => {
    const f = vectorFixture();
    const results = [{ text: 'Name: question', score: 0.5 }];
    f.VM.search = async () => results;
    for (let i = 0; i < 12; i++) assert.ok(await f.executeVectorSearch(f.ctx.chat));
    assert.equal(results[0].score, 0.5);
    assert.equal(f.active.size, 0);
});

test('Memory Context vector timeouts released and stale recall ignored', async () => {
    const f = vectorFixture();
    for (let i = 0; i < 12; i++) assert.equal(await f.executeVectorSearch(f.ctx.chat), 'A-memory');
    const pending = f.executeVectorSearch(f.ctx.chat);
    f.ctx.chatId = 'B';
    assert.equal(await pending, '');
    assert.equal(f.active.size, 0);
});

test('Memory Context abort ends the wait even if the vector service hangs', async () => {
    const f = vectorFixture();
    const controller = new AbortController();
    f.VM.search = () => new Promise(noop);
    const pending = f.executeVectorSearch(f.ctx.chat, controller.signal);
    controller.abort();
    assert.equal(await Promise.race([pending, tick().then(() => 'late')]), '');
    assert.equal(f.active.size, 0);
});

test('Memory Context injects a literal result only once in a multimodal request', () => {
    const f = vectorFixture();
    const body = { messages: [{ role: 'system', content: [{ text: 'M={{VECTOR_MEMORY}}' }] }, { role: 'user', content: 'q' }] };
    const value = 'cost $& $$';
    f.injectVectorIntoRequestBody(body, value);
    f.injectVectorIntoRequestBody(body, value);
    assert.equal(body.messages[0].content[0].text, `M=${value}`);
    assert.equal(body.messages.length, 2);
});

async function ragFixture() {
    const ctx = { chatId: 'A', chat: [{ mes: 'question', is_user: true }], eventSource: new EventEmitter(), event_types,
        extensionSettings: { anima_memory_system: { kb_settings: { knowledge_injection: { template: 'K={{knowledge}}' } } } } };
    const books = { A: [], B: [] };
    const helper = {
        getChatWorldbookName: () => ctx.chatId, getWorldbook: name => books[name],
        createWorldbookEntries: (name, entries) => books[name].push(...entries.map(e => ({ ...e, uid: books[name].length }))),
        updateWorldbookWith: (name, fn) => { books[name] = fn(books[name]); },
    };
    const settings = { vector_prompt: [{ type: 'context' }], injection_settings: { recent_count: 0, role: 'assistant', template: 'R={{chatHistory}}' } };
    const result = text => ({ merged_chat_results: [{ text }], merged_kb_results: [{ text, doc_name: 'doc' }] });
    const f = { ctx, books, helper, settings, result, query: () => result('answer'), globalThis: {}, aborts: 0 };
    const env = { globalThis: f.globalThis, SillyTavern: { getContext: () => ({ ...ctx }) }, window: { TavernHelper: helper },
        getEffectiveSettings: () => settings, getChatRagFiles: () => f.binding, clearLastRetrievalResult: noop, getSmartCollectionId: () => ctx.chatId,
        getKbSearchPayload: () => ({}), getBm25BackendConfig: () => ({}), queryDual: options => f.query(options) };
    const api = anima('worldbook_api');
    const { initInterceptor } = load(part(api, 'const RAG_KNOWLEDGE_ENTRY_NAME', 'export async function getIndexConflictInfo') + part(api, 'export async function updateRagEntry', 'export async function getLatestSummaryInfo') + part(anima('interceptor'), 'function formatMergedChat'), env, 'initInterceptor');
    await initInterceptor(); await initInterceptor();
    f.run = () => f.globalThis.Anima_RAG_Interceptor(ctx.chat, 2048, () => f.aborts++, 'normal');
    return f;
}
for (const reason of ['switch', 'stop', 'superseded', 'edited']) {
    test(`Anima late retrieval after ${reason} cannot change either book`, async () => {
        const f = await ragFixture();
        const delay = Promise.withResolvers();
        f.query = () => delay.promise;
        const run = f.run(); await tick();
        if (reason === 'switch') f.ctx.chatId = 'B';
        if (reason === 'edited') f.ctx.chat[0].mes = 'edited';
        if (reason === 'stop') await f.ctx.eventSource.emit(event_types.GENERATION_STOPPED);
        if (reason === 'superseded') { f.query = () => f.result('new'); await f.run(); }
        const snapshot = structuredClone(f.books);
        delay.resolve(f.result('late'));
        await run;
        assert.deepEqual(f.books, snapshot);
        assert.equal(f.aborts, 1);
    });
}

test('Memory Context prompt event preserves the array held by ST and leaves nested originals alone', async () => {
    const eventSource = new EventEmitter();
    const old = { content: 'initial', extra: { value: 'old' } };
    const chat = [old];
    const handler = part(memory, '                    x.eventSource.on(x.event_types.CHAT_COMPLETION_PROMPT_READY', '                    // 🔥 劫持 window.fetch');
    load(handler, { C: { masterSwitch: true }, x: { eventSource, event_types }, safeDeepClone: structuredClone, opmt: async e => {
        await tick(); e.chat[0].extra.value = 'injected'; e.chat.push({ content: 'table' });
    } }, '');
    await eventSource.emit(event_types.CHAT_COMPLETION_PROMPT_READY, { chat, dryRun: false });
    assert.deepEqual([old.extra.value, chat[0].extra.value, chat[1]?.content], ['old', 'injected', 'table']);
});

test('Anima empty binding and unconfigured binding remain distinct', async () => {
    const f = await ragFixture();
    const inputs = [];
    f.query = opts => { inputs.push(opts.extraChatFiles); return f.result('ok'); };
    await f.run();
    f.binding = [];
    await f.run();
    assert.deepEqual(inputs, [undefined, []]);
});

test('Anima switch during worldbook lookup avoids stale writes', async () => {
    const f = await ragFixture();
    f.helper.getWorldbook = name => { f.ctx.chatId = 'B'; return f.books[name]; };
    await f.run();
    assert.deepEqual(f.books, { A: [], B: [] });
});

test('Anima: duplicate end notifications for a background reply trigger one status update', async () => {
    const eventSource = new EventEmitter();
    const ctx = { chatId: 'A', chat: [{ mes: 'complete', extra: { background_id: 'id' } }] };
    const calls = [];
    const code = part(third('Anima-Memory-System/index.js'), '      context.eventSource.on("generation_ended"', '      context.eventSource.on("message_edited"');
    load('let chatGeneration = 1, isGenerationActive = true, wasGenerationStopped = false, generationRevision = 1, preSwipeContent = null, completedBackgroundId;\n' + code,
        { context: { eventSource }, SillyTavern: { getContext: () => ctx }, setTimeout: fn => setImmediate(fn),
            window: { TavernHelper: { getChatMessages: () => [{ role: 'assistant', message: 'complete', message_id: 0 }], getVariables: () => ({}) } },
            clearRagEntry: () => calls.push('rag'), clearKnowledgeEntry: () => calls.push('knowledge'), checkReplyIntegrity: () => true,
            triggerAutomationCheck: () => calls.push('summary'), handleStatusUpdate: () => calls.push('status') }, '');
    await Promise.all([eventSource.emit(event_types.GENERATION_ENDED), eventSource.emit(event_types.GENERATION_ENDED)]);
    await eventSource.emit(event_types.GENERATION_ENDED);
    assert.deepEqual(calls, ['rag', 'knowledge', 'summary', 'status']);
});

for (const reason of ['draft', 'replaced', 'edited']) {
    test(`Anima generation end ignores ${reason} during delayed completion`, async () => {
        const eventSource = new EventEmitter();
        const ctx = { chatId: 'A', chat: [{ mes: 'partial', extra: reason === 'draft' ? { background_draft: 'task' } : {} }] };
        let reads = 0;
        const code = part(third('Anima-Memory-System/index.js'), '      context.eventSource.on("generation_ended"', '      context.eventSource.on("message_edited"');
        load('let chatGeneration = 1, isGenerationActive = true, wasGenerationStopped = false, generationRevision = 1;\n' + code,
            { context: { eventSource }, SillyTavern: { getContext: () => ctx }, window: { TavernHelper: { getChatMessages() { reads++; return []; } } }, setTimeout: fn => setImmediate(fn) }, '');
        const pending = eventSource.emit(event_types.GENERATION_ENDED);
        if (reason === 'replaced') ctx.chat[0] = { mes: 'reloaded', extra: { background_id: 'task' } };
        if (reason === 'edited') ctx.chat[0].mes = 'edited';
        await pending;
        assert.equal(reads, 0);
    });
}

test('Anima generation end cannot touch a different chat during the post-stream delay', async () => {
    const eventSource = new EventEmitter();
    const ctx = { chatId: 'A', chat: [] };
    let reads = 0;
    const code = part(third('Anima-Memory-System/index.js'), '      context.eventSource.on("generation_ended"', '      context.eventSource.on("message_edited"');
    load('let chatGeneration = 1, isGenerationActive = true, wasGenerationStopped = false, generationRevision = 1;\n' + code,
        { context: { eventSource }, SillyTavern: { getContext: () => ctx }, window: { TavernHelper: { getChatMessages() { reads++; return []; } } }, setTimeout: fn => setImmediate(fn) }, '');
    const pending = eventSource.emit(event_types.GENERATION_ENDED);
    ctx.chatId = 'B';
    await pending;
    assert.equal(reads, 0);
});

test('Anima character 0 uses card overrides and inherits global settings', () => {
    const context = { characterId: 0, characters: [{ data: { extensions: { anima_rag_settings: { rag_enabled: false } } } }], extensionSettings: { anima_memory_system: { rag: { base_count: 3, rag_enabled: true } } } };
    const { getEffectiveSettings } = load(part(anima('rag_logic'), 'export function getEffectiveSettings()', 'function getAnimaStatusData'), { SillyTavern: { getContext: () => context } }, 'getEffectiveSettings');
    const config = getEffectiveSettings();
    assert.deepEqual([config.rag_enabled, config.base_count], [false, 3]);
});

test('stale WebSearch must stop downstream preset and memory interceptors', async () => {
    const web = third('Extension-WebSearch/index.js');
    const eventSource = new EventEmitter();
    const ctx = { chatId: 'A', chat: [{ is_user: true, mes: 'ask' }], eventSource, eventTypes: event_types };
    const { onWebSearchPrompt } = load(part(web, 'const pendingSearches', 'function isBreakCondition'), {
        getContext: () => ctx, extension_settings: { websearch: { enabled: true } }, extensionPromptMarker: 'search',
        setExtensionPrompt: noop, isSearchAvailable: () => true, isBreakCondition: noop, extractSearchQuery: text => text,
        performSearchRequest: async () => {
            ctx.chatId = 'B';
            await eventSource.emit(event_types.CHAT_CHANGED);
            return { text: 'old' };
        },
    }, 'onWebSearchPrompt');
    const aborts = [];
    await onWebSearchPrompt(ctx.chat, 4096, immediately => aborts.push(immediately), 'normal');
    assert.deepEqual(aborts, [true]);
});

test('core dispatch orders search, preset and retrieval, then assembles a single scoped prompt', async () => {
    const f = await ragFixture();
    const ctx = f.ctx;
    ctx.eventTypes = event_types;
    f.helper.getChatMessages = () => ctx.chat;
    const { registry } = presetFixture();
    const order = [];
    const { advancedPresetInterceptor } = load(part(ap('core/interceptor'), 'export async function advancedPresetInterceptor'), {
        registry, st: () => ctx, settings: () => ({ enabled: true }), activeCarrierPresetId: () => 'story', getPreset: () => ({ id: 'story', meta: {} }),
        activeConfiguration: () => ({}), storylinesOn: noop, keywordTexts: noop, classify: () => ({ origin: 'story' }), multiModelTurn: noop,
        firstBinding: () => ({ target: { type: 'current' } }), buildVarsAndData: () => ({}), pickWorkflow: noop, metaTrigger: noop, synopsisOptions: noop,
        historyEchoes: noop, currentRecap: noop, storylineViewOf: noop, annotationHistory: noop, speechHistory: noop, newGenId: () => 'id', beginTurn: noop,
        rewriteHistoryIndexed: chat => { order.push('preset'); return chat.map((m, index) => ({ item: { ...m, mes: `story/${m.mes}` }, index })); },
    }, 'advancedPresetInterceptor');
    const web = third('Extension-WebSearch/index.js');
    let search;
    const { onWebSearchPrompt } = load(part(web, 'const pendingSearches', 'function isBreakCondition'), {
        getContext: () => ctx, extension_settings: { websearch: { enabled: true, insertionTemplate: '{{text}}' } }, extensionPromptMarker: 'search',
        setExtensionPrompt: (_, text) => search = text, isSearchAvailable: () => true, isBreakCondition: noop, extractSearchQuery: text => text,
        performSearchRequest: query => { order.push('search'); return { text: `web/${query}` }; }, substituteParamsExtended: (_, p) => p.text,
    }, 'onWebSearchPrompt');
    const requests = [];
    const { queryDual, getLastRetrievalPayload } = load(part(anima('rag_logic'), 'let _isSwipeMode', 'export function setSwipeState') + part(anima('rag_logic'), 'export async function queryDual', 'export async function deleteMemory'), {
        window: {}, SillyTavern: { getContext: () => ctx }, getEffectiveSettings: () => f.settings, getAnimaConfig: () => ({}), getSmartCollectionId: () => ctx.chatId,
        getAnimaStatusData: noop, getSimulationDate: noop, detectActiveStatus: () => [], evaluateStatusRules: () => [], processMacros: text => text,
        callBackend: (_, request) => { order.push('rag'); requests.push(request); return f.result(request.sessionId); },
    }, 'queryDual,getLastRetrievalPayload');
    f.query = queryDual;
    const manifests = ['Anima-Memory-System', 'Extension-WebSearch'].map(name => JSON.parse(third(`${name}/manifest.json`)));
    manifests.push(JSON.parse(read('data/default-user/extensions/advanced-preset/manifest.json')));
    const core = read('public/scripts/extensions.js');
    const { runGenerationInterceptors } = load(part(core, 'const sortManifestsByOrder', 'const sortManifestsByName') + part(core, 'export async function runGenerationInterceptors', '\n/**'), {
        manifests, globalThis: { ...f.globalThis, advancedPresetInterceptor, WebSearch_Intercept: onWebSearchPrompt },
    }, 'runGenerationInterceptors');
    const chat = structuredClone(ctx.chat);
    assert.equal(await runGenerationInterceptors(chat, 2048, 'normal'), false);
    assert.deepEqual(order, ['search', 'preset', 'rag']);
    assert.equal(registry.takePending().inputIndex, 0);
    assert.deepEqual(requests[0].chatContext.ids, ['A']);
    assert.equal(requests[0].searchText, 'user: question');
    assert.equal(getLastRetrievalPayload().merged_chat_results[0].text, 'A');
    const body = { messages: [search, ...f.books.A.map(e => e.content), '{{VECTOR_MEMORY}}', chat[0].mes].map(content => ({ content })) };
    const vectors = vectorFixture();
    for (let i = 0; i < 2; i++) vectors.injectVectorIntoRequestBody(body, 'table/A');
    assert.deepEqual(body.messages.map(m => m.content), ['web/question', 'R=A', 'K=[Source: doc]\nA', 'table/A', 'story/question']);
    assert.equal(ctx.chat[0].mes, 'question');
    assert.equal(listeners(ctx.eventSource), 2, 'only permanent WebSearch listeners remain');
});

test('Anima preserves literal recall and role through Runner worldbook conversion', async () => {
    const f = await ragFixture();
    f.query = () => f.result('$& $$ {{rag}}');
    await f.run();
    const { fromWorldbookEntry } = load(part(runner('function/worldbook'), 'function fromWorldbookEntry(', 'function handleWorldbookEntriesCollision'), { _, _default_implicit_keys: {} }, 'fromWorldbookEntry');
    const [r, k] = f.books.A.map(fromWorldbookEntry);
    assert.deepEqual([r.role, r.content, k.content], [2, 'R=$& $$ {{rag}}', 'K=[Source: doc]\n$& $$ {{rag}}']);
});
