import * as diagnostics from '../public/scripts/runtime-errors.js';
import { apiEvidence, reportAnimaFailure } from '../public/scripts/extensions/third-party/Anima-Memory-System/scripts/api.js';
// Synthetic page: only these two extension sources are read. No app bootstrap,
// extension discovery, service registration, HTTP server or external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';
import { sha256 } from 'js-sha256';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import * as utils from '../public/scripts/extensions/third-party/Anima-Memory-System/scripts/utils.js';
import { createStatusPilot } from '../public/scripts/extensions/third-party/Anima-Memory-System/scripts/status_pilot.js';

const read = path => readFileSync(new URL('../public/' + path, import.meta.url), 'utf8');
const third = 'scripts/extensions/third-party/';
function extract(path, names) {
    const source = read(path);
    const declarations = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(node => node.declaration ?? node);
    return names.map(name => {
        const node = declarations.find(node => node.id?.name === name);
        assert.ok(node, name);
        return source.slice(node.start, node.end);
    }).join('\n');
}
const core = extract('script.js', ['captureDispatchChat', 'getChatVersion', 'chatSnapshot', 'captureChatSession', 'hasChatSaveConflict', 'hasUnconfirmedGeneration', 'GenerationRefusal', 'ChatSaveDeadline']);
const bg = read('scripts/background-generation.js').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const status = extract(third + 'Anima-Memory-System/scripts/status_logic.js', ['triggerStatusUpdate', 'saveStatusToMessage']);
const web = extract(third + 'Extension-WebSearch/index.js', ['onWebSearchPrompt', 'visitLinksAndAttachToMessage']);
const hash = extract('scripts/utils.js', ['getStringHash']);
const interceptor = extract('scripts/extensions.js', ['runGenerationInterceptors'])
    .replace("import('./extensions/third-party/Extension-WebSearch/index.js')", 'loadActiveModule()');
const noop = () => {};
function evaluate(env, code, names) {
    return Function(...Object.keys(env), `'use strict';\n${code}\nreturn { ${names} };`)(...Object.values(env));
}
test('Anima registers only its global prompt hider, without a delayed helper rerender or chat write', async () => {
    const engine = read('scripts/extensions/regex/engine.js').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    const code = extract(third + 'Anima-Memory-System/scripts/status_logic.js', ['registerAnimaHidingRegex']);
    const other = Object.freeze({ id: 'other', scriptName: 'Other', placement: [], substituteRegex: 2 });
    const extension_settings = { regex: [other], disabledExtensions: [] };
    let writes = 0, refreshes = 0;
    const { registerAnimaHidingRegex, getRegexedString, regex_placement } = evaluate({
        extension_settings, getPresetManager: noop, characters: [], this_chid: undefined,
        saveSettingsDebounced: () => writes++, substituteParams: value => value,
        window: { TavernHelper: { updateTavernRegexesWith() { refreshes++; } } },
        writeExtensionField: () => assert.fail('must not touch character regexes'),
    }, engine + '\n' + extract('scripts/utils.js', ['regexFromString']) + '\n' + code,
    'registerAnimaHidingRegex, getRegexedString, regex_placement');
    await registerAnimaHidingRegex();
    await registerAnimaHidingRegex();
    assert.deepEqual([refreshes, writes, extension_settings.regex.length], [0, 1, 2]);
    assert.equal(extension_settings.regex[0], other);
    const rule = extension_settings.regex[1];
    for (const placement of [regex_placement.USER_INPUT, regex_placement.AI_OUTPUT]) {
        for (const macro of ['{{ANIMA_STATUS::12}}', '{{ANIMA_BASE_STATUS}}', '{{ANIMA_BASE_STATUS::abc}}']) {
            const text = 'before' + macro + 'after';
            assert.equal(getRegexedString(text, placement, { isPrompt: true }), 'beforeafter');
            assert.equal(getRegexedString(text, placement, { isMarkdown: true }), text);
            assert.equal(getRegexedString(text, placement), text);
            assert.equal(getRegexedString(text, regex_placement.WORLD_INFO, { isPrompt: true }), text);
        }
    }
    const prior = Object.freeze({ ...rule, findRegex: 'obsolete', minDepth: 2, placement: [regex_placement.REASONING] });
    extension_settings.regex[1] = prior;
    await registerAnimaHidingRegex();
    await registerAnimaHidingRegex();
    assert.deepEqual([refreshes, writes, extension_settings.regex.length], [0, 2, 2]);
    assert.equal(extension_settings.regex[0], other);
    assert.deepEqual(extension_settings.regex[1], { ...rule, minDepth: 2, placement: [regex_placement.REASONING, ...rule.placement] });
});

function page(chat) {
    const loadedChat = { avatar: 'A.png', fileName: 'test', integrity: 'abc', version: 'v1' };
    const chat_metadata = { integrity: 'abc' };
    let saves = 0;
    const ack = () => {
        loadedChat.version = 'v' + (1 + saves++);
        loadedChat.baseline = sha256(JSON.stringify([{ ...chat_metadata, integrity: undefined }, chat]));
        return true;
    };
    ack();
    const ctx = { chat, chatId: 'test', characterId: 0, saveChat: ack };
    const env = { ...diagnostics, apiEvidence, reportAnimaFailure, chat, chat_metadata, loadedChat, selected_group: null, chatLoadGeneration: 1, this_chid: 0,
        unknownTurns: new WeakSet(), unconfirmedMessages: new WeakSet(),
        characters: [{ avatar: 'A.png', chat: 'test' }], sha256, effectInput, saveChat: ack,
        setTimeout: () => 1, clearTimeout: noop, isGenerating: () => false, getRequestHeaders: () => ({}),
        console: { log: noop, debug: noop, error: noop, warn: noop }, toastr: { warning: noop, info: noop },
        fetch: (...args) => ctx.rpc(...args), getContext: () => ctx };
    const api = evaluate(env, core + hash + bg,
        'captureDispatchChat, captureChatSession, registerBackgroundEffect, schedulePluginEffects, processBackgroundEffects, installBackgroundScheduling, reload: () => chatLoadGeneration++');
    Object.assign(ctx, api);
    return { ctx, env, ack, saves: () => saves - 1 };
}

for (const mode of ['ok', 'fake global', 'direct call', 'inactive', 'wrong row', 'previous question', 'prompt edit', 'edit in flight', 'other extra', 'forged upload', 'late switch']) {
    test('WebSearch interceptor → staged upload → exact host ACK: ' + mode, async () => {
        const last = { is_user: true, mes: 'query', send_date: 't1', extra: { nested: { keep: true } } };
        const previous = { is_user: true, mes: 'query', send_date: 't0', extra: {} };
        const { ctx, env, saves } = page([previous, { is_system: true }, last]);
        const prompt = { ...last, index: 1 };
        const check = ctx.captureDispatchChat();
        if (typeof check.rememberPrompt === 'function') check.rememberPrompt(prompt, mode === 'wrong row' ? previous : last);
        let grants = 0, imports = 0;
        const settings = { enabled: true, visit_enabled: true, include_images: true, insertionTemplate: '{{text}}' };
        const { onWebSearchPrompt } = evaluate({ ...env, extension_settings: { websearch: settings },
            isSearchAvailable: () => true, isBreakCondition: () => false, extractSearchQuery: s => s,
            performSearchRequest: () => ({ text: 'result', images: ['mock'], links: ['mock'] }),
            visitImages: () => ['/user/images/Test/search-result-123.png'], visitLinks: () => 'body',
            VISIT_TARGETS: { NONE: 2, DATA_BANK: 1 }, supportsMediaArrays: true, window: { btoa }, $: () => ({ length: 0 }),
            uploadFileAttachment: async name => {
                assert.equal(last.extra.media, undefined);
                if (mode === 'edit in flight') last.mes = 'edit';
                if (mode === 'other extra') last.extra.nested.keep = false;
                if (mode === 'late switch') ctx.chatId = 'other';
                return mode === 'forged upload' ? '/user/files/other.txt' : '/user/files/' + name;
            },
            setExtensionPrompt: noop, substituteParamsExtended: () => 'result', extensionPromptMarker: 'search',
            appendFileContent: (_, s) => 'body\n\n' + s,
        }, hash + '\nlet promptGeneration = 0; const invalidatePrompt = () => promptGeneration++;\n' + web, 'onWebSearchPrompt');
        if (mode === 'direct call') {
            await onWebSearchPrompt([prompt], 1000, noop, 'normal');
            assert.equal(saves(), 0);
            assert.deepEqual(last.extra, { nested: { keep: true } });
            return;
        }
        const name = 'third-party/Extension-WebSearch';
        const manifests = { [name]: { generate_interceptor: 'WebSearch_Intercept', js: 'index.js' } };
        const globalThis = { WebSearch_Intercept: mode === 'fake global' ? (...args) => { if (args[4]) grants++; } : onWebSearchPrompt };
        const { runGenerationInterceptors } = evaluate({ ...env, manifests, globalThis,
            extension_settings: { disabledExtensions: [] }, activeExtensions: new Set(mode === 'inactive' ? [] : [name]),
            loadActiveModule: async () => { imports++; return { onWebSearchPrompt }; },
        }, interceptor, 'runGenerationInterceptors');
        if (mode === 'prompt edit') prompt.mes = 'foreign query';
        const row = mode === 'previous question' ? { ...previous } : prompt;
        const aborted = await runGenerationInterceptors([row], 1000, 'normal', (...args) => {
            grants++;
            return check.attachPrompt(...args);
        });
        // Old WebSearch mutates the shared extra and dispatch rejects the
        // legitimate change. This must be an acknowledged, admissible save.
        if (mode === 'ok') assert.doesNotThrow(() => check({ 'X-ST-Generation': encodeURIComponent(JSON.stringify({
            mode: 'chat', avatar: 'A.png', file: 'test', version: env.loadedChat.version,
        })) }));
        assert.equal(imports, mode === 'inactive' ? 0 : 1);
        assert.deepEqual(previous.extra, {});
        if (mode === 'ok') {
            assert.equal(aborted, false);
            assert.equal(saves(), 1);
            assert.equal(grants, 1);
            assert.equal(check(undefined, true), 'v2');
            assert.equal(prompt.mes, 'body\n\nquery');
            assert.equal(last.mes, 'query');
            assert.equal(last.extra.files.length, 1);
            assert.equal(last.extra.media.length, 1);
            assert.equal(last.extra.fileLength, 6);
            assert.equal(last.extra.nested.keep, true);
        } else {
            if (mode !== 'inactive') assert.equal(aborted, true);
            if (mode === 'fake global') assert.equal(grants, 0);
            assert.equal(saves(), 0);
            assert.equal(last.extra.media, undefined);
            assert.equal(last.extra.files, undefined);
        }
    });
}

for (const mode of ['metadata', 'unsaved variables', 'old candidate', 'history', 'reload']) {
    test('Anima pre-queue delay validates the original prompt: ' + mode, () => {
        const first = { mes: 'first', swipes: ['first', 'inactive'], swipe_id: 0 };
        const { ctx, ack } = page([first, { mes: 'last' }]);
        const current = utils.captureMessageRange(() => ctx, 1, 1, { prompt: true });
        if (mode === 'history') first.mes = 'edited';
        if (mode === 'old candidate') first.swipes[1] = 'changed';
        if (mode === 'reload') ctx.reload();
        first.variables = [{ template: true }];
        if (mode !== 'unsaved variables') ack();
        assert.equal(current(), mode === 'metadata');
    });
}

for (const mode of ['metadata', 'account', 'disposal', 'candidate', 'pending', 'unknown', 'provider unknown', 'expired']) {
    test('queued status rechecks the grant and issues at most one ticket: ' + mode, async () => {
        const last = { mes: 'reply', is_user: false, swipes: ['reply', 'other'], swipe_id: 0 };
        const { ctx, env, ack } = page([last]);
        let account = 'one', task, tickets = 0, starts = 0;
        const dispose = ctx.installBackgroundScheduling({ getAccount: () => account, scheduler: {
            async run(owner, options, run) {
                assert.equal(owner, 'one');
                assert.equal(options.kind, 'charge');
                if (mode === 'disposal') dispose();
                if (mode === 'account') account = 'new';
                if (mode === 'candidate') last.swipes[1] = 'changed';
                if (mode === 'pending') env.loadedChat.pending = Promise.resolve();
                if (mode === 'provider unknown') env.unknownTurns.add(last);
                if (mode === 'unknown') env.loadedChat.saveUnknown = true;
                env.chat_metadata.template = 1;
                ack();
                return run();
            },
        } });
        ctx.rpc = async (_, { body }) => {
            const { action, version } = JSON.parse(body);
            if (action === 'claim') return Response.json({ state: 'reserved', token: 'grant' });
            if (action === 'progress') return Response.json({ state: 'reserved' });
            if (action === 'start') {
                starts++;
                assert.equal(version, 'v2');
                return Response.json({ state: mode === 'expired' ? 'stale' : 'running' });
            }
            return Response.json({ state: action });
        };
        ctx.registerBackgroundEffect('anima.status', () => true, effect => {
            task = effect;
            return effect.schedule(new AbortController().signal, async () => {
                await effect.begin();
                const ticket = effect.dispatchTicket();
                tickets++;
                assert.equal(ticket.version, 'v2');
                assert.equal(ticket.token, 'grant');
                assert.throws(() => effect.dispatchTicket());
                return true;
            });
        });
        ctx.schedulePluginEffects(last, ['anima.status']);
        await ctx.processBackgroundEffects();
        assert.equal(starts, ['metadata', 'expired'].includes(mode) ? 1 : 0);
        assert.equal(tickets, mode === 'metadata' ? 1 : 0);
        assert.equal(task.current(), false);
        assert.throws(() => task.dispatchTicket());
        await assert.rejects(task.begin());
    });
}

for (const mode of ['metadata', 'pending metadata', 'pending swipe', 'unknown claim', 'lost start', 'stale check', 'edit', 'candidate', 'swipe', 'other extra', 'reload', 'unknown save', 'unconfirmed', 'new status', 'unregister', 'lost commit', 'late edit']) {
    test('Anima status → host receipt and commit: ' + mode, async () => {
        const last = { mes: 'reply.', swipes: ['reply.', 'other'], swipe_id: 0, is_user: false, extra: {} };
        const { ctx, env, ack } = page([{ mes: 'question', is_user: true }, last]);
        const actions = [];
        let models = 0, writes = 0, worlds = 0, state = 'pending', task;
        ctx.rpc = async (_, { body }) => {
            const { action, token, version } = JSON.parse(body);
            actions.push(action);
            assert.equal(version, env.loadedChat.version);
            if (action === 'claim') {
                if (mode === 'unknown claim') return Response.json({ state: 'unknown' });
                if (state !== 'pending') return Response.json({ state });
                state = 'reserved';
                return Response.json({ state, token: 'unique' });
            }
            assert.equal(token, 'unique');
            if (action === 'start') {
                assert.equal(state, 'reserved');
                state = 'running';
                if (mode === 'lost start') throw Error('lost receipt');
            } else if (action === 'check' && mode === 'stale check') return Response.json({ state: 'stale' });
            else if (action === 'unknown' || action === 'done') state = action;
            return Response.json({ state });
        };
        ctx.saveChat = () => { if (mode !== 'lost commit') ack(); };
        ctx.updateMessageBlock = noop;
        const helper = {
            getChatMessages: () => [{ message_id: 1, message: last.mes, role: 'assistant', swipe_id: last.swipe_id }],
            getVariables: () => structuredClone(last.variables?.[0] ?? {}),
            updateVariablesWith: fn => { writes++; last.variables = [fn({})]; },
            setChatMessages: async ([row]) => {
                if (row.message === undefined) return;
                writes++;
                last.mes = last.swipes[0] = row.message;
                last.variables = [row.data];
                if (mode === 'late edit') last.mes = 'keep local';
            },
        };
        const { triggerStatusUpdate } = evaluate({ ...env, ...utils, activeStatusUpdates: new Set(),
            SillyTavern: { getContext: () => ctx }, window: { TavernHelper: helper, dispatchEvent: noop, Zod: { z: {} }, _: {} },
            getStatusSettings: noop, getContextData: noop, throwIfStatusSyncAborted: noop, showStatusChangeToast: noop,
            showStatusErrorToast: noop, isStatusAbortError: () => false, validateStatusData: data => data,
            constructStatusPrompt: async () => ({ messages: ['prompt'], baseStatus: { data: {} } }),
            generateText: async () => {
                models++;
                if (mode === 'metadata') { env.chat_metadata.plugin = true; last.variables = [{ unrelated: true }]; ack(); }
                if (mode.startsWith('pending ')) {
                    env.chat_metadata.plugin = true;
                    env.loadedChat.pending = new Promise(resolve => setImmediate(() => {
                        if (mode === 'pending swipe') last.swipe_id++;
                        ack();
                        env.loadedChat.pending = undefined;
                        resolve();
                    }));
                }
                if (mode === 'edit') { last.mes = 'edited'; ack(); }
                if (mode === 'candidate') { last.swipes[1] = 'new'; ack(); }
                if (mode === 'swipe') last.swipe_id++;
                if (mode === 'other extra') { last.extra.nested = true; ack(); }
                if (mode === 'reload') ctx.reload();
                if (mode === 'unknown save') env.loadedChat.saveUnknown = true;
                if (mode === 'unconfirmed') last.variables = [{ unsaved: true }];
                if (mode === 'new status') { last.variables = [{ anima_data: { hp: 5 } }]; ack(); }
                if (mode === 'unregister') pilot.setMode('disabled');
                return '{"updates":{"hp":7}}';
            },
            syncStatusToWorldBook: () => worlds++,
        }, status, 'triggerStatusUpdate');
        const pilot = createStatusPilot({ context: () => ctx, configured: () => true, eligible: () => true,
            recover: () => assert.fail('never auto-recover'),
            execute: effect => { task = effect; return triggerStatusUpdate(1, { effect, signal: effect.signal }); } });
        const run = async () => { ctx.schedulePluginEffects(last, ['anima.status']); await ctx.processBackgroundEffects(); };
        await run();
        assert.equal(models, ['unknown claim', 'lost start'].includes(mode) ? 0 : 1);
        assert.equal(writes, ['metadata', 'pending metadata', 'late edit', 'lost commit'].includes(mode) ? 1 : 0);
        const success = ['metadata', 'pending metadata'].includes(mode);
        assert.equal(worlds, success ? 1 : 0);
        if (success) assert.equal(actions.filter(a => a === 'checkpoint').length, 1);
        assert.equal(actions.includes('done'), success);
        if (mode === 'metadata') {
            assert.deepEqual(last.variables, [{ unrelated: true, anima_data: { hp: 7 } }]);
            assert.deepEqual(last.swipes, ['reply.\n\n{{ANIMA_STATUS::1}}', 'other']);
        }
        if (mode === 'late edit') assert.equal(last.mes, 'keep local');
        if (mode === 'new status') assert.equal(last.variables[0].anima_data.hp, 5);
        if (mode === 'lost start') assert.deepEqual(actions, ['claim', 'start', 'unknown']);
        if (task) assert.equal(task.current(), false);
        if (['metadata', 'lost start', 'unknown claim', 'lost commit'].includes(mode)) await run();
        assert.equal(actions.filter(a => a === 'start').length, mode === 'unknown claim' ? 0 : 1);
        assert.equal(pilot.inspect().pending, 0);
    });
}
