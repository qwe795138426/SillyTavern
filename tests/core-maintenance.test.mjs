// node --test tests/core-maintenance.test.mjs
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as diagnostics from '../public/scripts/runtime-errors.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { parse } from 'acorn';
import { StructuredCloneMap } from '../public/scripts/util/StructuredCloneMap.js';
import { EventEmitter } from '../public/lib/eventemitter.js';
import { createStreamCheck } from '../public/scripts/util/stream-completion.js';

// Evaluate real declarations without starting the browser app, its network calls or DOM initializers.
const sources = new Map();
function fixture(file, names, mocks = {}, exports = names) {
    if (!sources.has(file)) {
        const source = fs.readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
        const declarations = new Map();
        for (const node of parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body) {
            const d = node.declaration ?? node;
            const name = d.id?.name ?? d.declarations?.[0]?.id.name;
            if (name) declarations.set(name, source.slice(d.start, d.end));
        }
        sources.set(file, declarations);
    }
    const code = names.split(' ').map(name => sources.get(file).get(name)).join('\n');
    const scope = { console: { debug() {}, log() {}, error() {}, warn() {} }, fetch: () => assert.fail('Unexpected fetch'), ...mocks };
    return Function(...Object.keys(scope), `'use strict';\n${code}\nreturn {${exports.split(' ').join(',')}};`)(...Object.values(scope));
}
const events = new Proxy({}, { get: (_, name) => name });
const reply = data => ({ ok: true, json: async () => data });
const noop = () => {};
const identity = x => x;
const timers = fixture('scripts/utils.js', 'debounceMap debounce cancelDebounce', {}, 'debounce cancelDebounce');
const waitTimers = () => new Promise(resolve => setTimeout(resolve, 20));

function streamFixture() {
    return fixture('scripts/sse-stream.js', 'NOT_PRIMARY EventSourceStream getDelay parseStreamData SmoothEventSourceStream getEventSourceStream readEventSource', {
        power_user: {}, createStreamCheck, providerReason: diagnostics.providerReason, document: { hasFocus: () => false },
    }, 'EventSourceStream SmoothEventSourceStream read:()=>readEventSource');
}

test('SSE: UTF-8 byte splits, mixed CRLF/LF/CR, comments, multiline and event count', async () => {
    const { EventSourceStream } = streamFixture();
    const text = 'id: x\r\n:data: ignored\r\ndata: 一🙂\r\ndata: 二\r\n\ndata: 三\n\r\ndata: [DONE]\r\r';
    const body = new ReadableStream({ start(c) {
        for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte));
        c.close();
    } });
    const result = [];
    for await (const event of body.pipeThrough(new EventSourceStream())) result.push([event.lastEventId, event.data]);
    assert.deepEqual(result, [['x', '一🙂\n二'], ['x', '三'], ['x', '[DONE]']]);
});

test('SSE: required terminals survive smoothing, only native token streams allow bare EOF', async () => {
    const read = streamFixture().read();
    const frames = { 'token-eof': { token: 'piece' }, claude: { delta: { text: 'piece' } }, cohere: { delta: { message: { content: { text: 'piece' } } } },
        vertexai: { candidates: [{ content: { parts: [{ text: 'piece' }] } }] }, llamacpp: { content: 'piece' } };
    for (const smooth of [false, true]) {
        const consume = async (protocol, tail) => {
            const prefix = `data: ${JSON.stringify(frames[protocol] ?? { choices: [{ text: 'piece' }] })}\n\n`;
            for await (const ignored of read(new Response(prefix + tail).body, protocol, smooth)) void ignored;
        };
        for (const [protocol, marker] of Object.entries({ custom: '[DONE]', generic: '[DONE]', ollama: '[DONE]',
            claude: '{"type":"message_stop"}', cohere: '{"type":"message-end"}',
            vertexai: '{"candidates":[{"finishReason":"STOP"}]}', llamacpp: '{"stop":true}' })) {
            await assert.rejects(consume(protocol, ''), /Incomplete/);
            await consume(protocol, `data: ${marker}\n\n`);
        }
        await consume('token-eof', '');
        await assert.rejects(consume('token-eof', 'data: {"token":'), /Incomplete/);
        await assert.rejects(consume('token-eof', 'data: {"error":true}\n\n'), /error/);
    }
});

test('SSE: an actual primary result and complete tool arguments are required before termination', async () => {
    const read = streamFixture().read();
    for (const smooth of [false, true]) {
        const consume = async (frames, protocol = 'custom', terminal = true) => {
            const data = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + (terminal ? 'data: [DONE]\n\n' : '');
            for await (const ignored of read(new Response(data).body, protocol, smooth)) void ignored;
        };
        const choice = delta => ({ choices: [{ index: 0, delta }] });
        const call = args => choice({ tool_calls: [{ index: 0, function: { name: 'demo', arguments: args } }] });
        for (const frames of [[], [choice({ content: ' ' })], [{ choices: [] }], [{ choices: [{ index: 1, text: 'other' }] }],
            [call('{')], [call('null')], [call('[]')], [choice({ content: 'answer' }), call('{')]]) {
            await assert.rejects(consume(frames), /Incomplete/);
        }
        await consume([call('{'), call('}')]);
        await consume([choice({ reasoning_content: 'thought' })]);
        await consume([choice({ images: [{ image_url: { url: 'data:image/png;base64,AA==' } }] })]);
        await consume([choice({ content: [{ type: 'text', text: 'answer' }] })]);
        const image = { inlineData: { mimeType: 'image/png', data: 'AA==' } };
        await consume([{ candidates: [{ content: { parts: [image] }, finishReason: 'STOP' }] }], 'vertexai', false);
        await assert.rejects(consume([{ candidates: [{ index: 1, content: { parts: [image] }, finishReason: 'STOP' }] }], 'vertexai', false), /Incomplete/);
        await assert.rejects(consume([{ delta: { text: 'answer' } }], 'claude'), /Incomplete/);
        await assert.rejects(consume([{ token: ' ' }], 'token-eof', false), /Incomplete/);
    }
});

test('SSE: release reader on DONE and on early consumer exit', async () => {
    const read = streamFixture().read();
    for (const early of [true, false]) {
        let cancelled = 0;
        const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: hi\n\ndata: [DONE]\n\n')); }, cancel() { cancelled++; } });
        const seen = [];
        for await (const data of read(body)) {
            seen.push(data);
            if (early) break;
        }
        await tick();
        assert.deepEqual([seen, cancelled, body.locked], [['hi'], 1, false]);
    }
});

test('Vertex: collect all text and thought parts even with inline data', () => {
    const { getStreamingReply } = fixture('scripts/openai.js', 'getStreamingReply', {
        chat_completion_sources: { VERTEXAI: 'vertex' }, oai_settings: { chat_completion_source: 'vertex', show_thoughts: true }, isDataURL: () => true,
    });
    const state = { images: [], reasoning: '' };
    const parts = [{ text: 'a', thought: true }, { text: 'b', thought: true }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }, { text: 'one' }, { text: 'two', thoughtSignature: 'sig' }];
    const text = getStreamingReply({ candidates: [{ content: { parts } }] }, state);
    assert.deepEqual([text, state.reasoning, state.signature, state.images.length], ['onetwo', 'ab', 'sig', 1]);
});

test('stream: reply and tool save failures reject and preserve the downloadable result', async () => {
    for (const failure of [false, new Error('interrupted')]) {
        const message = { mes: 'answer', extra: failure ? { tool_invocations: [{ result: 'ok' }] } : {} };
        const snapshot = JSON.stringify(message);
        let click, downloaded;
        const api = fixture('script.js', 'unconfirmedMessages GenerationSaveError ChatSaveDeadline saveGenerationResult', {
            ...diagnostics,
            chat: [message], toastr: { warning: (_text, _title, options) => { click = options.onclick; } },
            download: data => { downloaded = data; },
            saveChatConditional: async ({ beforeGeneration }) => {
                assert.equal(beforeGeneration, true);
                if (failure) throw failure;
                return false;
            },
        });
        await assert.rejects(api.saveGenerationResult(message), e => e instanceof api.GenerationSaveError && e.cause === (failure || undefined));
        assert.ok(api.unconfirmedMessages.has(message));
        message.mes = 'later edit';
        click();
        assert.equal(downloaded, snapshot);
    }
});

function processorFixture(type, eventsSeen, options = {}) {
    const chat = [{ mes: 'old', extra: {}, swipes: ['old'], swipe_id: 0, swipe_info: [{}] }];
    let clones = 0;
    const { StreamingProcessor } = fixture('script.js', 'StreamingProcessor syncMesToSwipe', {
        unknownGeneration: options.unknownGeneration ?? noop, generationNotice: options.generationNotice ?? noop,
        chat, chat_metadata: { tainted: true }, document: { querySelector: () => null }, HTMLElement: class {},
        ReasoningHandler: class { reasoning = ''; updateReasoning() {} updateDom() {} process() {} finish() {} getDuration() {} },
        power_user: { streaming_fps: 20 }, getStoppingStrings: noop, main_api: 'openai', scrollLock: true,
        Stopwatch: class { tick(fn) { if (!options.throttled) return fn(); } }, getCurrentChatId: () => 'A',
        eventSource: { emit: async event => { eventsSeen.push(event); await options.onEvent?.(event, chat); } }, event_types: events,
        unblockGeneration: () => eventsSeen.push('unlock'), cleanUpMessage: ({ getMessage }) => getMessage, countOccurrences: () => 0,
        isOdd: () => false, messageFormatting: identity, formatGenerationTimer: noop, chatElement: { find: noop }, addCopyToCodeBlocks: noop,
        updateSwipeCounter: noop, saveLogprobsForActiveMessage: noop, saveGenerationResult: () => eventsSeen.push('save'), playMessageSound: noop,
        structuredClone: x => { clones++; return structuredClone(x); },
    }, 'StreamingProcessor');
    const processor = new StreamingProcessor(type, false, new Date(), 'prefix', {});
    processor.messageId = 0;
    return { processor, chat, clones: () => clones };
}

test('integration: simulated Kobold fetch → SSE → stream processor, completion and abort', async () => {
    for (const cancel of [false, true]) {
        const seen = [];
        let upstreamCancelled = 0;
        const { processor, chat } = processorFixture('normal', seen, { throttled: true, onEvent(event) {
            if (cancel && event === 'STREAM_TOKEN_RECEIVED') processor.onStopStreaming();
        } });
        const { generateKoboldWithStreaming } = fixture('scripts/kai-settings.js', 'generateKoboldWithStreaming', {
            ...diagnostics, getRequestHeaders: noop, readEventSource: streamFixture().read(),
            fetchGeneration: async (_url, { signal }) => {
                assert.equal(signal, processor.abortController.signal);
                return new Response(new ReadableStream({ start(controller) {
                    const bytes = new TextEncoder().encode('data: {"token":"合"}\r\n\r\ndata: {"token":"成🙂"}\n\ndata: [DONE]\n\n');
                    for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2));
                }, cancel() { upstreamCancelled++; } }));
            },
        });
        processor.generator = await generateKoboldWithStreaming({}, processor.abortController.signal);
        const result = await processor.generate();
        assert.equal(processor.isFinished, true);
        await processor.onFinishStreaming(0, result);
        await tick();
        assert.equal(upstreamCancelled, 1);
        assert.equal(chat[0].mes, cancel ? '合' : '合成🙂');
        assert.equal(chat[0].swipes[0], chat[0].mes);
        assert.deepEqual(seen, [...Array(cancel ? 1 : 2).fill('STREAM_TOKEN_RECEIVED'), 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'save', 'unlock']);
    }
});

test('stream: normal final content, one pair of events and bounded swipe copies', async t => {
    const seen = [];
    const { processor, chat, clones } = processorFixture('normal', seen);
    processor.generator = async function* () {
        for (let n = 1; n <= 20; n++) yield { text: '字'.repeat(n) };
    };
    const result = await processor.generate();
    await processor.onFinishStreaming(0, result);
    t.diagnostic(`20 frames: ${clones()} metadata clones`);
    assert.equal(chat[0].swipes[0], '字'.repeat(20));
    assert.deepEqual(seen, [...Array(20).fill('STREAM_TOKEN_RECEIVED'), 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'save', 'unlock']);
    assert.ok(clones() <= 2);
});

test('stream: transport failure flushes throttled continue, releases UI and syncs swipe', async () => {
    const seen = [];
    let warnings = 0;
    const { processor, chat } = processorFixture('continue', seen, { throttled: true, unknownGeneration: () => warnings++ });
    processor.generator = async function* () { yield { text: ' partial' }; throw new Error('socket closed'); };
    await processor.generate();
    assert.equal(warnings, 1);
    assert.deepEqual([chat[0].mes, chat[0].swipes[0], processor.isStopped, processor.abortController.signal.aborted], ['prefix partial', 'prefix partial', true, true]);
    assert.deepEqual(seen, ['STREAM_TOKEN_RECEIVED', 'unlock']);
});

test('stream: stop ignores late tokens and never invokes a partial tool call', async () => {
    const seen = [];
    const { processor } = processorFixture('swipe', seen);
    processor.generator = async function* () {
        yield { text: 'first', toolCalls: [{ name: 'incomplete' }] };
        processor.onStopStreaming();
        yield { text: 'late' };
    };
    assert.equal(await processor.generate(), 'first');
    assert.deepEqual(seen, ['STREAM_TOKEN_RECEIVED']);
    assert.equal(processor.isFinished, true);
    assert.equal(processor.abortController.signal.aborted, true);
    assert.deepEqual(processor.toolCalls, []);
});

test('stream: editing the original question in a token listener stops updates and closes the iterator', async () => {
    const seen = [];
    let closed = 0;
    const { processor, chat } = processorFixture('normal', seen, { onEvent(event, chat) {
        if (event === 'STREAM_TOKEN_RECEIVED') chat[0].mes = 'changed question';
    } });
    chat.unshift({ is_user: true, mes: 'question' });
    processor.messageId = 1;
    processor.ownsPrompt = () => chat[0].mes === 'question';
    processor.generator = async function* () {
        try { yield { text: 'wrong answer' }; } finally { closed++; }
    };
    await processor.generate();
    assert.deepEqual([chat[1].mes, processor.isStopped, seen, closed], ['old', true, ['STREAM_TOKEN_RECEIVED', 'unlock'], 1]);
});

test('stream: asynchronous token listener replacing chat cannot write to the new message', async () => {
    const seen = [];
    const { processor, chat } = processorFixture('normal', seen, { onEvent(event, chat) {
        if (event === 'STREAM_TOKEN_RECEIVED') chat[0] = { mes: 'other chat', extra: {} };
    } });
    processor.generator = async function* () { yield { text: 'wrong chat' }; };
    await processor.generate();
    assert.deepEqual([chat[0].mes, processor.isStopped, seen], ['other chat', true, ['STREAM_TOKEN_RECEIVED', 'unlock']]);
});

test('expressions: generation without settings event or rejected generation leaves no listener', async () => {
    const eventSource = new EventEmitter();
    const { getExpressionLabel } = fixture('scripts/extensions/expressions/index.js', 'inApiCall getExpressionLabel onTextGenSettingsReady', {
        extension_settings: { expressions: { api: 'llm', promptType: 'raw', fallback_expression: 'fallback' } },
        EXPRESSION_API: { llm: 'llm' }, PROMPT_TYPE: { raw: 'raw' }, eventSource, event_types: events, modules: [],
        t: String.raw, sampleClassifyText: identity, waitUntilCondition: noop, getExpressionsList: () => ['smile'], substituteParamsExtended: () => 'prompt',
        generateRaw: async ({ prompt }) => { if (prompt === 'error') throw Error('rejected'); return 'smile'; }, parseLlmResponse: identity, toastr: { error: noop },
    }, 'getExpressionLabel');
    assert.equal(await getExpressionLabel('ok'), 'smile');
    assert.equal(await getExpressionLabel('error'), 'fallback');
    assert.equal(eventSource.events.TEXT_COMPLETION_SETTINGS_READY?.length ?? 0, 0);
});

function memoryFixture() {
    const injections = [], waits = [], saved = [];
    const chat = [{ mes: 'intro' }, { mes: 'A' }];
    let id = 'A';
    const memory = fixture('scripts/extensions/memory/index.js', 'MODULE_NAME lastMessageHash lastMessageId inApiCall summaryGeneration activeSummary getSummaryContext summary_sources prompt_builders formatMemoryValue saveChatDebounced getLatestMemoryFromChat isContextChanged onChatChanged onChatEvent summarizeChat summarizeChatMain getSummaryPromptForNow setMemoryContext getSourceContextSize', {
        ...timers, debounce_timeout: { relaxed: 1 }, getContext: () => ({ chatId: id, characterId: 1, chat, saveChat: () => saved.push(id) }),
        extension_settings: { memory: { source: 'main', promptInterval: 1, prompt: 'summarize', prompt_builder: 0 } },
        streamingProcessor: null, getStringHash: identity, selected_group: null, waitUntilCondition: noop, extractAllWords: () => [],
        substituteParamsExtended: identity, setExtensionPrompt: (_, value) => injections.push(value), $: () => ({ val: noop }),
        generateQuietPrompt: () => { const gate = Promise.withResolvers(); waits.push(gate); return gate.promise; },
    }, 'onChatEvent onChatChanged setMemoryContext');
    return { ...memory, chat, injections, waits, saved, switchTo(name) {
        id = name;
        chat.splice(0, chat.length, { mes: 'intro' }, { mes: id });
        memory.onChatChanged();
    } };
}

test('memory: duplicate events during prompt preparation share one summary', async () => {
    const m = memoryFixture();
    await Promise.all([m.onChatEvent(), m.onChatEvent()]);
    await tick();
    for (const gate of m.waits) gate.resolve('one');
    await tick();
    assert.equal(m.waits.length, 1);
    assert.deepEqual(m.injections, ['Summary: one']);
});

test('memory: A → B → A discards obsolete summary and pending save never targets B', async () => {
    const m = memoryFixture();
    await m.onChatEvent();
    await tick();
    m.switchTo('B');
    m.switchTo('A');
    m.waits[0].resolve('obsolete');
    await tick();
    assert.deepEqual(m.injections, ['', '']);
    m.setMemoryContext('manual', true);
    m.switchTo('B');
    await waitTimers();
    assert.deepEqual(m.saved, []);
});

test('memory: changed message invalidates pending summary and clears stale injection on empty chat', async () => {
    const m = memoryFixture();
    await m.onChatEvent();
    await tick();
    m.chat[1].mes = 'edited';
    m.waits[0].resolve('obsolete');
    await tick();
    assert.equal(m.injections.length, 0);
    m.setMemoryContext('manual', false);
    m.chat.length = 0;
    await m.onChatEvent();
    assert.equal(m.injections.at(-1), '');
});

test('raw character cards: replaced avatar object cannot inherit an old request', async () => {
    const characters = [{ avatar: 'same.png' }];
    const gate = Promise.withResolvers();
    let calls = 0;
    const { ensureCharacterJsonData } = fixture('script.js', 'characterJsonDataRequests ensureCharacterJsonData', {
        characters, getRequestHeaders: noop, fetch: async () => ++calls === 1 ? gate.promise : reply({ json_data: '{"new":true}' }),
    }, 'ensureCharacterJsonData');
    const first = ensureCharacterJsonData(0);
    characters[0] = { avatar: 'same.png' };
    const current = Promise.all([ensureCharacterJsonData(0), ensureCharacterJsonData(0)]);
    gate.resolve(reply({ json_data: '{"old":true}' }));
    await first;
    await current;
    assert.deepEqual([calls, characters[0].json_data], [2, '{"new":true}']);
});

test('editor: removing an embedded lorebook preserves extension fields at FormData capture', async () => {
    const characters = [{ avatar: 'test.png', json_data: JSON.stringify({ data: { character_book: {}, extensions: { keep: 5 } } }) }];
    const values = { '#character_world': 'book', '#avatar_url_pole': 'test.png' };
    const $ = key => ({ val: (...args) => args.length ? values[key] = args[0] : values[key], html: noop, attr: () => 'editcharacter', get: noop });
    let captured;
    const mocks = { $, characters, this_chid: 0, settingsReady: true, menu_type: 'edit', toastr: { info: noop, error: noop }, t: identity };
    const editor = fixture('script.js', 'characterJsonDataRequests ensureCharacterJsonData createOrEditCharacter', {
        ...mocks, FormData: class { constructor() { captured = JSON.parse(values['#character_json_data']); throw Error('form captured'); } },
    }, 'ensureCharacterJsonData createOrEditCharacter');
    const { charUpdatePrimaryWorld } = fixture('scripts/world-info.js', 'charUpdatePrimaryWorld', { ...mocks, ...editor });
    await assert.rejects(charUpdatePrimaryWorld(''), /form captured/);
    assert.deepEqual(captured, { data: { extensions: { keep: 5 } } });
});

test('chat: out-of-order returns and HTTP failures cannot replace messages or start a fresh chat', async () => {
    const chat = [], characters = [{ name: 'Test', avatar: 'test.png', chat: 'A' }], loads = [];
    const gate = Promise.withResolvers();
    const { getChat } = fixture('script.js', 'chatLoadCount startChatLoad watchChatLoads chatLoadGeneration loadedChat chatSnapshot ensureSwipes syncMesToSwipe installChat getChat', {
        invalidateRuntimeScope: noop, isChatLoading: false, reloadAfterChatLoadError: error => { throw error; },
        sha256: identity, chat, characters, this_chid: 0, selected_group: null, unshallowCharacter: noop, getRequestHeaders: noop, chat_metadata: {},
        ensureMessageMediaIsArray: noop, uuidv4: () => 'test', getChatResult: async () => loads.push(chat[0]?.mes),
        eventSource: { emit: noop }, event_types: events, delay: () => new Promise(noop), debounce_timeout: {},
        fetch: async (_, { body }) => {
            const id = JSON.parse(body).file_name;
            return id === 'A' ? gate.promise : id === 'B' ? { ...reply([{}, { mes: id }]), headers: { get: () => 'v1' } } : { ok: false };
        },
        toastr: { error: noop }, t: identity,
    }, 'getChat');
    const old = getChat();
    await tick();
    characters[0].chat = 'B';
    await getChat();
    gate.resolve(reply([{}, { mes: 'A' }]));
    await old;
    characters[0].chat = 'failed';
    await assert.rejects(getChat(), /Chat could not be loaded/);
    assert.deepEqual([chat[0].mes, loads], ['B', ['B']]);
});

test('group chat: failed or obsolete load must not trigger fresh chat save', async () => {
    const group = { id: 'g', chat_id: 'A', members: [] };
    const gate = Promise.withResolvers(), saves = [];
    const { startChatLoad } = fixture('script.js', 'chatLoadCount startChatLoad watchChatLoads', { invalidateRuntimeScope: noop }, 'startChatLoad');
    const { getGroupChat } = fixture('scripts/group-chats.js', 'groupChatLoadGeneration groupSaveSession captureGroupSession getGroupSaveSession loadGroupChat getGroupChat', {
        startChatLoad, setChatLoading: noop, reloadAfterChatLoadError: error => { throw error; },
        groups: [group], selected_group: 'g', getCurrentChatId: () => group.chat_id, chat: [], getRequestHeaders: noop,
        fetch: (_, { body }) => JSON.parse(body).id === 'A' ? gate.promise : { ok: false }, validateGroup: noop, unshallowGroupMembers: noop,
        uuidv4: noop, loadItemizedPrompts: noop, chatElement: { find: () => ({ remove: noop }) }, saveGroupChat: () => saves.push('save'),
        updateChatMetadata: noop, eventSource: { emit: noop }, event_types: events, toastr: { error: noop }, t: identity,
    }, 'getGroupChat');
    const pending = getGroupChat('g');
    await tick();
    group.chat_id = 'B';
    await assert.rejects(getGroupChat('g'), /Could not load group chat/);
    gate.resolve(reply([]));
    await pending;
    assert.deepEqual(saves, []);
});

function world(fetch, updated = noop) {
    return fixture('scripts/world-info.js', 'worldInfoCache worldInfoLoads worldInfoWrites saveWorldDebounced cancelWorldSave queueWorldWrite loadWorldInfo _save saveWorldInfo deleteWorldInfo', {
        migrateWorldInfoData: noop, ...timers, debounce_timeout: { relaxed: 1 }, StructuredCloneMap, fetch, getRequestHeaders: noop,
        event_types: events, eventSource: { emit: updated }, world_names: ['A'], selected_world_info: [],
        updateWorldInfoList: noop, $: () => ({ trigger: noop, val: noop }), power_user: {},
    }, 'worldInfoCache loadWorldInfo saveWorldInfo deleteWorldInfo');
}

test('world info: concurrent cold reads, warm reads, invalidation and independent clones', async t => {
    let calls = 0;
    const w = world(async () => reply({ entries: { id: ++calls } }));
    const copies = await Promise.all(Array.from({ length: 12 }, () => w.loadWorldInfo('A')));
    const cold = calls;
    copies.at(-1).entries.id = 99;
    const warm = await w.loadWorldInfo('A');
    const hot = calls - cold;
    w.worldInfoCache.delete('A');
    await w.loadWorldInfo('A');
    t.diagnostic(`world GET cold/hot/invalidated: ${cold}/${hot}/${calls - hot - cold}`);
    assert.deepEqual([cold, hot, calls, warm.entries.id, copies[0].entries.id], [1, 0, 2, 1, 1]);
});

test('world info: pending GET cannot undo a save or resurrect a deletion', async () => {
    for (const deleting of [false, true]) {
        const gate = Promise.withResolvers();
        const w = world(async url => url.endsWith('/get') ? gate.promise : reply({}));
        const reading = w.loadWorldInfo('A');
        if (deleting) await w.deleteWorldInfo('A');
        else await w.saveWorldInfo('A', { id: 2 }, true);
        gate.resolve(reply({ id: 1 }));
        assert.deepEqual(await reading, deleting ? null : { id: 2 });
        assert.deepEqual(w.worldInfoCache.get('A'), deleting ? undefined : { id: 2 });
    }
});

test('world info: debounce by book, cancel obsolete saves on delete, reject failed edit', async () => {
    const writes = [], emitted = [];
    const w = world(async (url, { body }) => {
        const { name, data } = JSON.parse(body);
        if (url.endsWith('/edit')) writes.push(name + data.id);
        return { ok: name !== 'X', status: 500 };
    }, (_, name) => emitted.push(name));
    for (const name of ['A', 'B', 'B', 'C']) await w.saveWorldInfo(name, { id: writes.length });
    await w.deleteWorldInfo('A');
    await waitTimers();
    assert.deepEqual(writes, ['B0', 'C0']);
    await assert.rejects(w.saveWorldInfo('X', { id: 1 }, true));
    assert.deepEqual(emitted, ['B', 'C']);
});

test('world info: serialize edits of the same book and allow reentrant listeners', async () => {
    const gate = Promise.withResolvers();
    const writes = [];
    const w = world(async (_, { body }) => {
        const { data } = JSON.parse(body);
        writes.push(data.id);
        if (data.id === 1) await gate.promise;
        return reply({});
    }, async (_, name, data) => {
        if (data.id === 2) await w.saveWorldInfo(name, { id: 3 }, true);
    });
    const first = w.saveWorldInfo('A', { id: 1 }, true);
    const second = w.saveWorldInfo('A', { id: 2 }, true);
    await tick();
    assert.deepEqual(writes, [1]);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(writes, [1, 2, 3]);
});

function prompts(storage, emitted) {
    return fixture('scripts/itemized-prompts.js', 'promptStorage itemizedPrompts itemizedPromptsDirty itemizedPromptsGeneration itemizedPromptsChatId itemizedPromptLoad itemizedPromptWrites markItemizedPromptsDirty loadItemizedPrompts saveItemizedPrompts deleteItemizedPrompts replaceItemizedPromptText', {
        localforage: { createInstance: () => storage }, getCurrentChatId: () => 'B', event_types: events,
        eventSource: { emit: (type, { chatId }) => emitted.push([type, chatId]) },
    }, 'loadItemizedPrompts saveItemizedPrompts deleteItemizedPrompts replaceItemizedPromptText get:()=>itemizedPrompts');
}

test('itemized prompts: switch flush targets owner and deletion survives subsequent saves', async () => {
    const writes = [];
    const p = prompts({ getItem: () => [{ mesId: 1, rawPrompt: 'initial' }], setItem: key => writes.push(key), removeItem: noop }, []);
    await p.loadItemizedPrompts('A');
    await p.replaceItemizedPromptText(1, 'edited');
    await p.saveItemizedPrompts();
    assert.deepEqual(writes, ['A']);
    await p.deleteItemizedPrompts('A');
    await p.saveItemizedPrompts('A');
    assert.deepEqual([writes, p.get()], [['A'], []]);
});

test('itemized prompts: late load success/failure and pagehide during load', async () => {
    for (const fails of [false, true]) {
        const a = Promise.withResolvers(), b = Promise.withResolvers(), emitted = [], writes = [];
        const p = prompts({ getItem: key => (key === 'A' ? a : b).promise, setItem: key => writes.push(key) }, emitted);
        const old = p.loadItemizedPrompts('A');
        const current = p.loadItemizedPrompts('B');
        await p.saveItemizedPrompts('B');
        b.resolve([{ mesId: 1, rawPrompt: 'B' }]);
        await current;
        if (fails) a.reject(new Error('disconnected'));
        else a.resolve([{ mesId: 1, rawPrompt: 'A' }]);
        await old;
        assert.equal(p.get()[0].rawPrompt, 'B');
        assert.deepEqual(writes, []);
        assert.deepEqual(emitted.filter(([type]) => type.endsWith('LOADED')), [['ITEMIZED_PROMPTS_LOADED', 'B']]);
    }
});

test('itemized prompts: clean skips writes, branch copies preserve dirty state and in-flight snapshots', async () => {
    const gate = Promise.withResolvers(), writes = [], emitted = [];
    const p = prompts({ getItem: () => [{ mesId: 1, rawPrompt: 0 }], setItem: async (key, data) => {
        if (key === 'B' && data[0].rawPrompt === 1) await gate.promise;
        writes.push([key, data[0].rawPrompt]);
    } }, emitted);
    await p.loadItemizedPrompts('B');
    await p.saveItemizedPrompts('B');
    await p.replaceItemizedPromptText(1, 1);
    await p.saveItemizedPrompts('branch');
    const first = p.saveItemizedPrompts('B');
    await p.replaceItemizedPromptText(1, 2);
    const second = p.saveItemizedPrompts('B');
    gate.resolve();
    await Promise.all([first, second]);
    await p.saveItemizedPrompts('B');
    assert.deepEqual(writes, [['branch', 1], ['B', 1], ['B', 2]]);
    assert.equal(emitted.filter(([type]) => type.endsWith('SAVED')).length, 5);
});

test('world scan: dry runs evaluate delay without creating or pruning live timed effects', () => {
    const entry = { world: 'fixture', uid: 1, hash: 42, delay: 2, sticky: 3 };
    for (const chat_metadata of [{}, { timedWorldInfo: { sticky: { invalid: null } } }]) {
        const { WorldInfoTimedEffects } = fixture('scripts/world-info.js', 'WorldInfoTimedEffects', { chat_metadata });
        const before = structuredClone(chat_metadata);
        const preview = new WorldInfoTimedEffects(['hi'], [entry], true);
        preview.checkTimedEffects();
        preview.setTimedEffects([entry]);
        assert.equal(preview.isEffectActive('delay', entry), true);
        assert.deepEqual(chat_metadata, before);
        const live = new WorldInfoTimedEffects(['hi'], [entry]);
        live.checkTimedEffects();
        live.setTimedEffects([entry]);
        assert.deepEqual(chat_metadata.timedWorldInfo, {
            sticky: { 'fixture.1': { hash: 42, start: 1, end: 4, protected: false } }, cooldown: {},
        });
    }
});

test('world scan: failing earlier request cannot clear a newer temporary prompt', async () => {
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const extension_prompts = {};
    const { scanWorldInfo } = fixture('script.js', 'setExtensionPrompt scanWorldInfo', {
        extension_prompts, inject_ids: { QUIET_PROMPT: 'quiet' }, extension_prompt_types: { IN_PROMPT: 1 }, extension_prompt_roles: { SYSTEM: 0 },
        getWorldInfoPrompt: index => gates[index].promise,
    }, 'scanWorldInfo');
    const old = scanWorldInfo('first', 0);
    const current = scanWorldInfo('second', 1);
    gates[0].reject(Error('failed'));
    await assert.rejects(old);
    assert.equal(extension_prompts.quiet.value, 'second');
    gates[1].reject(Error('failed'));
    await assert.rejects(current);
    assert.equal(extension_prompts.quiet.value, '');
});

test('tokenizer: share pending counts, pin model across await, retry rejection', async t => {
    let calls = 0, model = 'old';
    const gate = Promise.withResolvers();
    const cache = {};
    const { countTokensOpenAIAsync } = fixture('scripts/tokenizers.js', 'pendingTokenCounts getCachedTokenCount countTokensOpenAIAsync', {
        getTokenCacheObject: () => cache, getTokenizerModel: () => model, getStringHash: identity, markTokenCacheDirty: noop,
        jQuery: { ajax: async ({ url, data }) => {
            calls++;
            if (data.includes('fail')) throw Error('failed');
            await gate.promise;
            return { token_count: url.endsWith('old') ? 3 : 7 };
        } },
    }, 'countTokensOpenAIAsync');
    const batch = Promise.all(Array.from({ length: 12 }, () => countTokensOpenAIAsync(['a', 'b'], true)));
    model = 'new';
    gate.resolve();
    assert.deepEqual(await batch, Array(12).fill(6));
    const cold = calls;
    model = 'old';
    await countTokensOpenAIAsync(['a', 'b'], true);
    const warm = calls - cold;
    model = 'new';
    const fresh = await countTokensOpenAIAsync(['a', 'b'], true);
    t.diagnostic(`tokenizer requests cold/hot/model change: ${cold}/${warm}/${calls - cold - warm}`);
    assert.deepEqual([cold, warm, calls, fresh], [2, 0, 4, 14]);
    await assert.rejects(countTokensOpenAIAsync('fail'));
    await assert.rejects(countTokensOpenAIAsync('fail'));
    assert.equal(calls, 6);
});

test('world info server: list and content reflect equal-size replacements with preserved mtime', async t => {
    const { router } = await import('../src/endpoints/worldinfo.js');
    const worlds = fs.mkdtempSync(path.join(os.tmpdir(), 'st-world-'));
    t.after(() => fs.rmSync(worlds, { recursive: true, force: true }));
    const request = { user: { directories: { worlds } }, body: { name: 'book' } };
    const response = { send: identity, type() { return this; } };
    const call = endpoint => router.stack.find(layer => layer.route?.path === endpoint).route.stack.at(-1).handle(request, response);
    const file = path.join(worlds, 'book.json');
    for (const name of ['one', 'two']) {
        fs.writeFileSync(file + '.new', JSON.stringify({ name, entries: {} }));
        fs.utimesSync(file + '.new', 1000000000, 1000000000);
        fs.renameSync(file + '.new', file);
        assert.deepEqual([JSON.parse(await call('/get')).name, (await call('/list'))[0].name], [name, name]);
    }
});

test('chat preview: cold, warm, same-size atomic replacement with restored mtime', async t => {
    Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1', SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
    const { getChatInfo, getChatData, router } = await import('../src/endpoints/chats.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-preview-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'test.jsonl');
    const get = router.stack.find(layer => layer.route?.path === '/get').route.stack.at(-1).handle;
    const responseHeaders = {};
    const firstReply = await get({ body: { avatar_url: 'new.png', file_name: 'abc' }, user: { directories: { chats: dir } } }, {
        set(key, value) { responseHeaders[key] = value; return this; }, send: identity,
    });
    assert.deepEqual(responseHeaders, { 'X-ST-Chat-Version': 'new', 'X-ST-Chat-Delta': 'splice-v1' });
    assert.deepEqual(firstReply, []);
    assert.throws(() => getChatData(dir));
    assert.deepEqual(await getChatData(file), []);
    function replace(mes) {
        fs.writeFileSync(file + '.new', '{"chat_metadata":{"note":"test"}}\n' + JSON.stringify({ name: 'A', mes }));
        fs.utimesSync(file + '.new', 1000000000, 1000000000);
        fs.renameSync(file + '.new', file);
    }
    replace('one');
    const open = t.mock.method(fs.promises, 'open');
    const cold = await Promise.all(Array.from({ length: 12 }, (_, i) => getChatInfo(file, { group: i })));
    const first = open.mock.callCount();
    const hot = await getChatInfo(file);
    const warm = open.mock.callCount() - first;
    const meta = await getChatInfo(file, {}, true);
    meta.chat_metadata.note = 'local';
    const reread = await getChatInfo(file, {}, true);
    replace('two');
    const fresh = await getChatInfo(file);
    t.diagnostic(`preview file opens cold/hot/invalidated: ${first}/${warm}/${open.mock.callCount() - first - warm}`);
    assert.deepEqual(cold.map(item => item.group), Array.from({ length: 12 }, (_, i) => i));
    assert.deepEqual([first, warm, hot.group, hot.mes, fresh.mes, reread.chat_metadata.note], [1, 0, undefined, 'one', 'two', 'test']);
});

test('groups: a pending import stays attached to the originating group', async () => {
    const groups = ['A', 'B'].map(id => ({ id, chats: [] }));
    const updates = [];
    const api = fixture('scripts/group-chats.js', 'importGroupChat', {
        selected_group: 'A', groups, getRequestHeaders: noop, fetch: async () => reply({ res: 'imported' }),
        editGroup: id => updates.push(id), displayPastChats: () => updates.push('refresh'),
    }, 'importGroupChat switchGroup:()=>selected_group="B"');
    const pending = api.importGroupChat({});
    api.switchGroup();
    assert.deepEqual(await pending, ['imported']);
    assert.deepEqual(groups.map(g => g.chats), [['imported'], []]);
    assert.deepEqual(updates, ['A']);
});

test('groups: stale overwrite confirmation cannot send another chat and normal retry updates once', async () => {
    for (const switchChat of [true, false]) {
        const group = { id: 'A', chat_id: 'one' };
        const chat = [{ mes: 'first' }];
        const posted = [], updates = [];
        const { ChatSaveDeadline } = fixture('script.js', 'ChatSaveDeadline', {
            ...diagnostics,
            fetch: async (_, options) => {
                posted.push(JSON.parse(options.body));
                return posted.length === 1 ? { ok: false, status: 400, json: async () => ({ error: 'integrity' }) } : reply({ ok: true });
            },
        });
        const { saveGroupChat, getGroupSaveSession } = fixture('scripts/group-chats.js', 'groupSaveSession captureGroupSession getGroupSaveSession saveGroupChat writeGroupChat', {
            ChatSaveDeadline, chatLoadFailed: false, isChatLoading: false, watchChatLoads: () => () => false, groups: [group], selected_group: 'A', groupChatLoadGeneration: 1, getCurrentChatId: () => group.chat_id, chat, chat_metadata: { integrity: 'one' },
            getRequestHeaders: noop, compressRequest: identity, t: String.raw, editGroup: id => updates.push(id),
            Popup: { show: { input: async () => {
                if (switchChat) { group.chat_id = 'two'; chat[0] = { mes: 'second' }; }
                return 'OVERWRITE';
            } } },
        });
        getGroupSaveSession().loading = false;
        await saveGroupChat('A', true);
        assert.deepEqual(posted.map(p => [p.id, p.force]), switchChat ? [['one', false]] : [['one', false], ['one', true]]);
        assert.deepEqual(updates, switchChat ? [] : ['A']);
    }
});

function translationFixture() {
    const chat = [{ mes: 'original', extra: { reasoning: 'reason' } }];
    const pending = [], events = [];
    const api = fixture('scripts/extensions/translate/index.js', 'translationTarget translateIncomingMessage translateIncomingMessageReasoning translateOutgoingMessage translateChatExecuting onTranslateChatClick', {
        getContext: () => ({ chat, chatId: 'same', saveChat: () => events.push('save') }),
        isGeneratingSwipe: () => false, substituteParams: identity, translate: text => new Promise(resolve => pending.push({ text, resolve })),
        updateMessageBlock: () => events.push('render'), updateReasoningUI: () => events.push('reason'),
        extension_settings: { translate: {} }, toastr: { info: noop, error: noop },
    }, 'translateIncomingMessage translateIncomingMessageReasoning translateOutgoingMessage onTranslateChatClick');
    return { chat, pending, events, ...api };
}

test('translate: provider failure and intervening edits preserve outgoing text', async () => {
    for (const edit of [false, true]) {
        const f = translationFixture();
        const pending = f.translateOutgoingMessage(0);
        if (edit) f.chat[0].mes = 'edited';
        f.pending[0].resolve(edit ? 'late' : undefined);
        await pending;
        assert.equal(f.chat[0].mes, edit ? 'edited' : 'original');
        assert.equal(f.chat[0].extra.display_text, undefined);
        assert.deepEqual(f.events, []);
    }
});

test('translate: late chat batch must not render, translate or save replacement messages', async () => {
    const f = translationFixture();
    const pending = f.onTranslateChatClick();
    f.chat[0] = { mes: 'replacement', extra: {} };
    f.pending[0].resolve('late');
    await tick();
    f.pending[1]?.resolve('wrong');
    await pending;
    assert.deepEqual(f.pending.map(x => x.text), ['reason']);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.chat[0].extra, {});
});

test('translate: swipe change discards an incoming result and normal translation still renders', async () => {
    const f = translationFixture();
    const first = f.translateIncomingMessage(0);
    f.chat[0].swipe_id = 1;
    f.pending[0].resolve('obsolete');
    await first;
    assert.equal(f.chat[0].extra.display_text, undefined);
    const second = f.translateIncomingMessage(0);
    f.pending[1].resolve('fresh');
    await second;
    assert.equal(f.chat[0].extra.display_text, 'fresh');
    assert.deepEqual(f.events, ['render']);
});

test('vectors: one macro expansion per visible message, matching hash and linear index work', async t => {
    const chat = Array.from({ length: 300 }, (_, i) => ({ mes: String(i), is_system: i % 10 === 0 }));
    let expanded = 0, lookups = 0;
    const inserted = [], deleted = [];
    chat.indexOf = function (message) { lookups++; return Array.prototype.indexOf.call(this, message); };
    const { synchronizeChat } = fixture('scripts/extensions/vectors/index.js', 'syncBlocked skippedHashes synchronizeChat', {
        getCurrentChatId: () => 'A', getContext: () => ({ chat }), settings: { enabled_chats: true }, waitUntilCondition: noop,
        getStringHash: identity, substituteParams: text => `${text}-${++expanded}`, splitByChunks: identity,
        getSavedHashes: async () => ['obsolete'], insertVectorItems: (_, batch) => inserted.push(...batch), deleteVectorItems: (_, hashes) => deleted.push(...hashes),
    }, 'synchronizeChat');
    await synchronizeChat(300);
    t.diagnostic(`300 messages, 270 visible: ${expanded} macro expansions, ${lookups} indexOf calls`);
    assert.deepEqual([expanded, lookups, inserted.length], [270, 0, 270]);
    assert.ok(inserted.every(item => item.text === item.hash && item.text.startsWith(`${item.index}-`)));
    assert.deepEqual(deleted, ['obsolete']);
});

test('vectors: a changed summary prompt or endpoint cannot return an old cached result', async () => {
    let calls = 0;
    const settings = { summary_prompt: 'first' };
    const { summarize } = fixture('scripts/extensions/vectors/index.js', 'cachedSummaries summarize', {
        settings, summarizeOne: async element => { element.text = `summary-${++calls}`; return true; },
    }, 'summarize');
    const run = async source => (await summarize([{ text: 'body', hash: 1 }], source))[0].text;
    assert.equal(await run('main'), 'summary-1');
    assert.equal(await run('main'), 'summary-1');
    settings.summary_prompt = 'second';
    assert.equal(await run('main'), 'summary-2');
    assert.equal(await run('webllm'), 'summary-3');
});

test('gallery: repeated manual removal releases chat and resize listeners', async t => {
    const eventSource = new EventEmitter();
    let destroyed = 0;
    const gallery = { addClass: noop, nanogallery2: noop, closest: () => ({ remove: noop }), parent() { return this; }, css: noop };
    const { initGallery } = fixture('scripts/extensions/gallery/index.js', 'CUSTOM_GALLERY_REMOVED_EVENT initGallery', {
        eventSource, event_types: events, window: { innerHeight: 700 }, clamp: identity, $: () => gallery, delay: noop, viewWithDragbox: noop,
        DragAndDropHandler: class { destroy() { destroyed++; } },
    }, 'initGallery');
    for (let i = 0; i < 12; i++) {
        await initGallery([], 'demo');
        for (const listener of [...eventSource.events.galleryRemoved]) listener.call(eventSource);
    }
    const remaining = Object.values(eventSource.events).reduce((sum, list) => sum + list.length, 0);
    t.diagnostic(`12 gallery opens/removals: ${remaining} listeners left`);
    assert.deepEqual([destroyed, remaining], [12, 0]);
});

function emitterFixture() {
    const errors = [];
    const source = fs.readFileSync(new URL('../public/lib/eventemitter.js', import.meta.url), 'utf8');
    const Emitter = Function('localStorage', 'console', source.replace('export { EventEmitter }', 'return EventEmitter;'))(
        { getItem: noop }, { debug: noop, error: err => errors.push(err.message), trace: noop });
    return { emitter: new Emitter(['ready']), errors };
}

test('events: removing a pending once by original callback works', async () => {
    const { emitter } = emitterFixture();
    let calls = 0;
    const handler = () => calls++;
    emitter.once('settings', handler);
    emitter.removeListener('settings', handler);
    await emitter.emit('settings');
    assert.equal(calls, 0);
});

test('events: overlapping emits await a once callback exactly once and handle async failures', async () => {
    const { emitter, errors } = emitterFixture();
    const order = [];
    emitter.on('save', async () => await tick());
    emitter.once('save', async () => { await tick(); order.push('once'); throw new Error('once failed'); });
    emitter.on('save', () => order.push('next'));
    await Promise.all([emitter.emit('save'), emitter.emit('save')]);
    await tick();
    assert.deepEqual(errors, ['once failed']);
    assert.equal(order.filter(x => x === 'once').length, 1);
    assert.equal(order.at(-1), 'next');
    assert.equal(order.length, 3);
});

test('events: late ready listeners and synchronous dispatch observe rejected promises', async () => {
    const { emitter, errors } = emitterFixture();
    await emitter.emit('ready');
    emitter.once('ready', async () => { throw new Error('ready failed'); });
    emitter.on('status', async () => { throw new Error('status failed'); });
    emitter.emitAndWait('status');
    await tick();
    assert.deepEqual(errors, ['ready failed', 'status failed']);
});

function audioFixture(options = {}) {
    const audio = new EventTarget();
    let plays = 0;
    audio.play = async () => { plays++; if (options.failPlay) throw new Error('playback denied'); };
    const queue = [];
    const api = fixture('scripts/extensions/tts/index.js', 'audioPlaybackController playAudioData processAudioJobQueue resetTtsPlayback completeCurrentAudioJob', {
        audioElement: audio, audioJobQueue: queue, ttsJobQueue: [], currentAudioJob: null, currentTtsJob: null,
        audioQueueProcessorReady: true, audioPaused: false, extension_settings: { tts: { playback_rate: 1 } },
        getBase64Async: options.read, cancelTtsPlay: noop, toastr: { error: noop }, wrapper: { update: noop },
    }, 'processAudioJobQueue resetTtsPlayback ready:()=>audioQueueProcessorReady active:()=>currentAudioJob');
    return { ...api, audio, plays: () => plays, play(audioBlob) { queue.push({ audioBlob }); return api.processAudioJobQueue(); } };
}

test('TTS: repeated playback has one canplay handler per job and reset cancels pending audio', async t => {
    const f = audioFixture();
    for (let i = 0; i < 12; i++) {
        await f.play(`track-${i}`);
        f.audio.dispatchEvent(new Event('canplay'));
        f.audio.dispatchEvent(new Event('ended'));
    }
    t.diagnostic(`12 TTS jobs, ${f.plays()} play calls`);
    assert.equal(f.plays(), 12);
    await f.play('cancelled');
    f.resetTtsPlayback();
    f.audio.dispatchEvent(new Event('canplay'));
    assert.equal(f.plays(), 12);
});

test('TTS: reset during blob decoding cannot replace the next track', async () => {
    let resolve;
    const f = audioFixture({ read: () => new Promise(done => { resolve = done; }) });
    const old = f.play(new Blob(['synthetic']));
    f.resetTtsPlayback();
    await f.play('next');
    resolve('late');
    await old;
    await tick();
    assert.equal(f.audio.src, 'next');
});

test('TTS: asynchronous conversion and playback errors release the queue', async () => {
    for (const failPlay of [true, false]) {
        const f = audioFixture({ failPlay, read: async () => { throw new Error('decode failed'); } });
        await f.play(failPlay ? 'track' : new Blob(['bad']));
        f.audio.dispatchEvent(new Event('canplay'));
        await tick();
        assert.equal(f.ready(), true);
        assert.equal(f.active(), null);
    }
});

const unsafe = '<img src=x> private-key https://private/ at stack:429';
const latestFailure = () => diagnostics.recentRuntimeErrors()[0];

// Keep both the synchronous target checks and the guarded POST in the fixture.
function completion(transport, { stream = false, check = async () => true, source = 'vertexai', location = new URL('http://127.0.0.1:12345') } = {}) {
    const messages = [], turn = {}, unknownTurns = new WeakSet();
    const notify = text => messages.push(text);
    let count = 0;
    const window = { fetch(url, init) {
        count++;
        assert.equal(url, '/api/backends/chat-completions/generate');
        assert.equal(init.method, 'POST');
        assert.equal(JSON.parse(init.body).chat_completion_source, source);
        return transport(url, init);
    } };
    const { installGenerationGuard } = fixture('scripts/util/generation-guard.js', 'paid status save installGenerationGuard', {
        readErrorBody: diagnostics.readErrorBody, window, location, document: { baseURI: location.href },
    }, 'installGenerationGuard');
    installGenerationGuard({ check, notice: notify, unknown: () => notify('unknown') });
    const { fetchGeneration } = fixture('script.js', 'fetchGeneration', {
        ...diagnostics, fetch: window.fetch, chat: [turn], unknownTurns, ChatSaveDeadline: { current: noop }, unknownGeneration: () => notify('unknown'),
    });
    const { ToolManager } = fixture('scripts/tool-calling.js', 'ToolManager');
    ToolManager.isToolCallingSupported = () => true;
    const { sendOpenAIRequest } = fixture('scripts/openai.js', 'sendOpenAIRequest getStreamingReply', {
        ...diagnostics, fetchGeneration, ToolManager, readEventSource: streamFixture().read(), parseChatCompletionLogprobs: noop,
        oai_settings: { chat_completion_source: source }, chat_completion_sources: { VERTEXAI: 'vertexai' },
        getChatCompletionModel: noop, eventSource: { emit: noop }, event_types: events,
        getRequestHeaders: () => ({ 'X-ST-Generation': encodeURIComponent(JSON.stringify({ mode: 'chat' })) }),
        createGenerationParameters: () => ({ generate_data: { chat_completion_source: source }, stream }),
        toastr: { warning: notify, error: notify, info: notify },
    }, 'sendOpenAIRequest');
    return { messages, calls: () => count, blocked: () => unknownTurns.has(turn),
        send: (options = {}, signal) => sendOpenAIRequest('quiet', [], signal, { assertTarget: noop, ...options }) };
}

function oneNotice(p, cause, expectedDetail, advice = '可能已计费，勿重复提交', calls = 1) {
    const item = latestFailure();
    assert.deepEqual(p.messages, [item.text]);
    assert.match(item.id, /^E\d+$/);
    assert.equal(item.text, `生成 ${cause}，${advice}。#${item.id}`);
    assert.match(item.detail, /生成.*任务管理 #E\d+/);
    assert.match(item.detail, expectedDetail);
    assert.ok(item.detail.includes(`任务管理 #${item.id} · 不自动重发`));
    assert.doesNotMatch(JSON.stringify([p.messages, diagnostics.recentRuntimeErrors()]), /private|<img|https?:|stack:|requires moderation/);
    assert.equal(p.calls(), calls);
    return item;
}

test('Chat Completion: native same-origin Vertex evidence, proxy remapping, Retry-After and no reflected details', async t => {
    let status, headers;
    const server = createServer((req, res) => res.writeHead(status, headers).end(status === 409 ? JSON.stringify({ error: { code: 'generation_protocol', message: unsafe } }) : unsafe));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const location = new URL(`http://127.0.0.1:${server.address().port}`);
    globalThis.location = location;
    t.after(async () => { delete globalThis.location; await new Promise(resolve => server.close(resolve)); });
    const now = Date.UTC(2030, 0, 1);
    t.mock.method(Date, 'now', () => now);
    let previous;
    for (const [local, upstream, retry, expected, code, source] of [
        [400, '401', '12', /HTTP 400 · Vertex AI HTTP 401/, 401],
        [400, '429', '12', /Vertex AI HTTP 429.*Retry-After：12 秒.*不自动重发/, 429],
        [409, '409', '12', /Vertex AI HTTP 409.*可能已计费/, 409],
        [429, null, new Date(now + 23000).toUTCString(), /Retry-After：23 秒/],
        [429, '401', '12', /HTTP 429 · Vertex AI HTTP 401/, 401],
        [400, '429', new Date(now - 1000).toUTCString(), /未取得可核实的上游原因/, 429],
        [400, '429', '0', /Retry-After：0 秒/, 429],
        [400, '429', '-5', /未取得可核实的上游原因/, 429],
        [400, '429', '99999999999999999999', /未取得可核实的上游原因/, 429],
        [400, '429', '2029-01-01', /未取得可核实的上游原因/, 429],
        [400, '429', 'private 2040', /未取得可核实的上游原因/, 429],
        [400, '429 private', '12', /HTTP 400 · #/],
        [400, '999', '12', /HTTP 400 · #/],
        [400, '429', '12', /HTTP 400 · #/, undefined, 'openai'],
    ]) {
        status = local;
        headers = { 'X-ST-Request-Id': 'deadbeef-123', 'Retry-After': retry };
        if (upstream) headers['X-SillyTavern-Vertex-Status'] = upstream;
        const p = completion((url, init) => fetch(new URL(url, location), init), { location, source });
        await assert.rejects(p.send(), err => err.message === latestFailure().text);
        const effective = code ?? local;
        const item = oneNotice(p, `HTTP ${effective} 接口返回错误`, expected);
        assert.doesNotMatch(item.text + item.detail, /限流|配额|身份验证失败/);
        assert.ok(item.detail.includes(`HTTP ${local} · ${code ? `Vertex AI HTTP ${code} · ` : ''}#deadbeef-123`));
        if (effective === 429) {
            assert.match(item.detail, /未取得可核实的上游原因.*不自动重发/);
            assert.equal(item.retry, ['0', '12'].includes(retry) ? Number(retry) : retry === new Date(now + 23000).toUTCString() ? 23 : undefined);
        }
        assert.deepEqual([item.status, item.upstreamStatus, item.requestId], [local, code, 'deadbeef-123']);
        if (previous && previous.upstreamStatus !== code) assert.notEqual(previous.id, item.id);
        if (effective !== 429) assert.doesNotMatch(item.text + item.detail, /限流|等待|配额/);
        previous = item;
    }
});

const completionCauses = { failed: '操作失败', unknown: '未收到确认', format: '响应格式错误' };

test('Chat Completion: 200 error, quota, malformed JSON and wrapped unknown are not successful replies', async () => {
    const data = { choices: [{ message: { content: 'ok' } }] };
    const before = latestFailure();
    const ok = completion(() => Response.json(data));
    assert.deepEqual(await ok.send(), data);
    const cohere = { message: { content: [{ text: 'ok' }] } };
    assert.deepEqual(await completion(() => Response.json(cohere), { source: 'cohere' }).send(), cohere);
    assert.equal(latestFailure(), before);
    for (const [body, reason, marker] of [
        [{ error: { code: 429, message: 'requires moderation ' + unsafe, metadata: { flagged_input: unsafe } } }, 'failed'],
        [{ quota_error: true, message: unsafe }, 'failed'], [{ error: true }, 'unknown', true], [unsafe, 'format'],
    ]) {
        const p = completion(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            headers: { 'X-SillyTavern-Vertex-Status': '429', ...(marker && { 'X-ST-Generation-Result': 'unknown' }) },
        }));
        await assert.rejects(p.send(), reason === 'format' ? SyntaxError : Error);
        const item = oneNotice(p, completionCauses[reason], /HTTP 200.*可能已计费/);
        assert.deepEqual([item.reason, item.upstreamStatus, p.blocked()], [reason, undefined, !!marker]);
        assert.doesNotMatch(item.text + item.detail, /429|配额/);
    }
});

test('Chat Completion: guard owns preflight, rejection, replay and network failures; checks and cancellation retain identity', async () => {
    const causes = { protocol: '页面版本不兼容', maintenance: '服务器维护中', network: '连接异常' };
    const fixes = { protocol: '请保留草稿并刷新', maintenance: '请等待维护解除', network: '请检查网络' };
    for (const reason of ['protocol', 'maintenance', 'network']) {
        const p = completion(assert.fail, { check: async (_, handled) => { assert.equal(handled(reason, true), true); return false; } });
        await assert.rejects(p.send(), /Generation unavailable/);
        oneNotice(p, causes[reason], /检查.*尚未派发/, `尚未派发，${fixes[reason]}`, 0);
        assert.deepEqual([p.calls(), p.messages.length, latestFailure().reason, latestFailure().stage, latestFailure().outcome], [0, 1, reason, 'check', 'not_sent']);
    }
    for (const [status, code, outcome] of [[503, 'maintenance', 'rejected'], [409, 'protocol', 'rejected'], [409, 'replay', 'unknown'], [409, 'unconfirmed', 'unknown']]) {
        const p = completion(() => Response.json({ error: { code: 'generation_' + code, message: unsafe } }, { status }));
        await assert.rejects(p.send());
        const cause = outcome === 'rejected' ? causes[code] : '接口返回错误';
        const detail = outcome === 'rejected' ? /已拒绝/ : /可能已计费/;
        const advice = outcome === 'rejected' ? `已拒绝，${fixes[code]}` : '可能已计费，勿重复提交';
        assert.equal(oneNotice(p, `HTTP ${status} ${cause}`, detail, advice).outcome, outcome);
    }
    const network = new TypeError(unsafe);
    const p = completion(() => { throw network; });
    await assert.rejects(p.send(), err => err === network);
    assert.equal(oneNotice(p, '连接异常', /派发.*连接异常.*可能已计费/).status, undefined);
    assert.equal(p.blocked(), true);
    const before = latestFailure();
    for (const error of [{ error: { message: unsafe } }, new TypeError(unsafe)]) {
        let checks = 0;
        const refused = completion(assert.fail);
        await assert.rejects(refused.send({ assertTarget() { if (++checks === 2) throw error; } }), e => e === error);
        assert.deepEqual([refused.calls(), refused.messages.length], [0, 0]);
    }
    const controller = new AbortController();
    const abort = new DOMException(unsafe, 'AbortError');
    const cancelled = completion(() => { controller.abort(); throw abort; });
    await assert.rejects(cancelled.send({}, controller.signal), e => e === abort);
    assert.deepEqual(cancelled.messages, []);
    assert.equal(latestFailure(), before);
});

test('Vertex streaming: actual SSE errors reach the processor once; tool-only finish and terminal checks stay intact', async () => {
    const frame = value => `data: ${JSON.stringify(value)}\n\n`;
    const chunk = (parts, finishReason) => frame({ candidates: [{ content: { parts }, finishReason }] });
    const part = chunk([{ text: 'ok' }]);
    for (const [wire, reason] of [[frame({ error: { message: unsafe } }), 'failed'], [`event: error\ndata: ${unsafe}\n\n`, 'failed'],
        [`data: ${unsafe}\n\n`, 'format'], [part, 'failed'], [part + 'data: [DONE]\n\n', 'failed']]) {
        const p = completion(() => new Response(wire), { stream: true });
        const seen = [];
        const { processor } = processorFixture('normal', seen, { generationNotice: text => p.messages.push(text), unknownGeneration: () => p.messages.push('unknown') });
        processor.generator = await p.send({ onChatFailure: text => { processor.chatFailure = text; } }, processor.abortController.signal);
        await processor.generate();
        assert.equal(processor.interrupted, true);
        assert.equal(oneNotice(p, completionCauses[reason], /HTTP 200.*可能已计费/).reason, reason);
        assert.deepEqual(seen.slice(-1), ['unlock']);
    }
    const before = latestFailure();
    for (const block of [{ text: 'ok' }, { functionCall: { name: 'example', args: { n: 1 } } }]) {
        const p = completion(() => new Response(chunk([block], 'STOP')), { stream: true });
        const generate = await p.send();
        const frames = [];
        for await (const frame of generate()) frames.push(frame);
        assert.equal(frames.length, 1);
        if (block.text) assert.equal(frames[0].text, block.text);
        else assert.deepEqual(frames[0].toolCalls[0][0], block.functionCall);
        assert.deepEqual(p.messages, []);
    }
    assert.equal(latestFailure(), before);
});
