// Synthetic ST shell. The service registry, queues, event bus, panel, Anima and HTTP routes are real.
import { EventEmitter } from '/lib/eventemitter.js';
import { createExtensionServices, mountServiceCenter } from '/scripts/extension-services.js';
import { createRuntimeScheduler } from '/scripts/util/runtime-scheduler.js';
import { initTaskPanel } from '/scripts/task-panel.js';

export const characters = [{ avatar: 'Card.png', chat: 'test', name: 'Card', data: { extensions: {
    anima_zod_config: { mode: 'ui', rules: [{ path: 'hp', type: 'number', max: 100 }] },
} } }];
export const this_chid = 0, chat = [], chat_metadata = {}, main_api = 'mock';
let version;
export const getChatVersion = () => version, hasChatSaveConflict = () => false, getGeneratingApi = () => main_api,
    getGeneratingModel = () => main_api, getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    isGenerating = () => false, captureChatSession = () => () => true, syncRemoteChat = () => load();
const params = new URLSearchParams(location.search);
const mode = params.get('mode');
const peer = params.has('peer');
const post = (url, body = {}, headers = {}) => fetch(url, { method: 'POST', headers: { ...getRequestHeaders(), ...headers }, body: JSON.stringify(body) });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
    for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await wait(20);
    }
    throw Error('Timeout ' + label);
}
const target = { avatar_url: 'Card.png', file_name: 'test' };
async function load() {
    const response = await post('/api/chats/get', target);
    version = response.headers.get('X-ST-Chat-Version');
    const [head, ...messages] = await response.json();
    Object.assign(chat_metadata, head.chat_metadata);
    chat.splice(0, chat.length, ...messages);
}
async function saveChat() {
    const response = await post('/api/chats/save', { ...target, version, chat: [{ chat_metadata }, ...chat] });
    if (!response.ok) return false;
    version = (await response.json()).version;
    return true;
}
const error = e => post('/failure', { error: String(e?.stack ?? e).slice(0, 800) });
window.onerror = (text, url, line, col, cause) => error(cause ?? text);
window.onunhandledrejection = event => error(event.reason);
const privacy = /private-question|private-integrity|synthetic-only|synthetic reply|mock-status|invalid-number|private-marker|https?:\/\/127\.0\.0\.1\/\?key/;
let leaks = 0;
let listenerErrors = '';
function inspect(...values) {
    for (const value of values) {
        if (value instanceof Error) listenerErrors ||= value.stack?.match(/[\w-]+\.js:\d+:\d+/)?.[0] ?? 'error';
    }
    try { if (privacy.test(JSON.stringify(values, (_, v) => v instanceof Error ? [v.name, v.message, v.stack, v.cause] : v))) leaks++; } catch { leaks++; }
}
for (const method of ['log', 'debug', 'info', 'warn', 'error', 'trace']) console[method] = inspect;
// No drag-and-drop settings editor in this fixture.
$.fn.sortable = function () { return this; };
const bus = new EventEmitter();
const host = createExtensionServices(owner => owner === 'third-party/Anima-Memory-System');
const extensionSettings = { anima_memory_system: {
    status: { status_enabled: true, update_management: { panel_enabled: ['cancel', 'revokeCountdown'].includes(mode) } },
    summary: { trigger_interval: 2, skip_layer_zero: false },
    api: Object.fromEntries(['status', 'llm'].map(purpose => [purpose, {
        key: 'synthetic-only', url: location.origin + '/mock', source: 'openai', model: 'mock-' + purpose, stream: false,
    }])),
} };
const context = { chat, chatMetadata: chat_metadata, chatId: 'test', characters, characterId: 0, userName: 'U', name1: 'U', name2: 'Card',
    extensionSettings, saveChat, saveMetadata: saveChat, saveSettingsDebounced() {}, eventSource: bus, eventTypes: {}, services: host.api,
    event_types: { CHAT_CHANGED: 'chat_id_changed', GENERATION_STOPPED: 'generation_stopped' },
    writeExtensionField(id, key, value) { characters[id].data.extensions[key] = structuredClone(value); },
    getRequestHeaders, getCurrentChatId: () => context.chatId, getCurrentUserHandle: () => 'one', substituteParams: s => s, registerMacro() {} };
window.SillyTavern = { getContext: () => context };
window.toastr = { warning: inspect, error: inspect, info: inspect, success: inspect, clear() {} };
let entries = [];
window.TavernHelper = {
    getChatMessages(id, options = {}) {
        if (options.hide_state === 'hidden') return [];
        const rows = chat.map((m, i) => ({ ...m, message_id: i, message: m.mes, role: m.is_user ? 'user' : 'assistant' }));
        if (typeof id === 'string' && id.includes('-')) {
            const [start, end] = id.split('-');
            return rows.slice(Number(start), end === '{{lastMessageId}}' ? undefined : Number(end) + 1);
        }
        return [rows.at(Number(id))].filter(Boolean);
    },
    getVariables: ({ message_id }) => chat[message_id]?.variables ?? {},
    updateVariablesWith: async (fn, { message_id }) => {
        const m = chat[message_id];
        m.variables = await fn(structuredClone(m.variables ?? {}));
    },
    setChatMessages: async rows => {
        for (const row of rows) {
            const message = chat[row.message_id];
            if (row.message !== undefined) {
                message.mes = row.message;
                if (message.swipes) message.swipes[message.swipe_id ?? 0] = row.message;
            }
            if (row.data !== undefined) message.variables = structuredClone(row.data);
        }
    },
    getCharData: () => characters[0], getChatWorldbookName: () => 'synthetic', getWorldbook: () => structuredClone(entries),
    getOrCreateChatWorldbook: () => 'synthetic', getWorldbookNames: () => ['synthetic'], getCharWorldbookNames: () => ({ primary: '', additional: [] }),
    updateWorldbookWith: async (_name, fn) => { entries = await fn(structuredClone(entries)); },
    createWorldbookEntries: async (_name, added) => {
        entries.push(...added.map(entry => ({ ...entry, uid: entries.length + 1 })));
        await post('/world', { entries });
    },
    replaceVariables() {},
};
async function run() {
    const bg = await import('/scripts/background-generation.js');
    Object.assign(context, { schedulePluginEffects: bg.schedulePluginEffects, registerBackgroundEffect: bg.registerBackgroundEffect });
    const scheduler = createRuntimeScheduler();
    bg.installBackgroundScheduling({ scheduler, getAccount: context.getCurrentUserHandle });
    initTaskPanel(getRequestHeaders);
    await load();
    const anima = await import('/scripts/extensions/third-party/Anima-Memory-System/index.js');
    await until(() => anima.inspectStatusPilot(), 'plugin init');
    if (anima.inspectStatusPilot().mode !== 'legacy') throw Error('default');
    if (mode === 'summary') {
        extensionSettings.anima_memory_system.rag = { auto_vectorize: false };
        extensionSettings.anima_memory_system.bm25 = { auto_build: false };
    }
    const change = value => { if (!anima.setStatusPilot(value)) throw Error('mode ' + value); };
    const selectedMode = mode.replace(/Unknown$/, '');
    change(mode === 'summary' ? 'disabled' : ['legacy', 'shadow', 'disabled'].includes(selectedMode) ? selectedMode : 'active');
    const unmount = mountServiceCenter(host);
    const dialog = document.querySelector('#runtime_services');
    const click = action => {
        inspect(dialog.outerHTML, host.diagnostics());
        const control = dialog.querySelector(`[data-action="${action}"]`);
        if (!control || control.disabled) throw Error('control ' + action);
        control.click();
    };
    const allow = async () => {
        click('allow');
        await until(() => host.diagnostics()[0]?.state === 'active', 'grant');
        click('refresh');
        if (!dialog.textContent.includes('已授权')) throw Error('grant UI');
    };
    document.querySelector('[data-action="services"]').click();
    if (mode === 'retrieval') {
        const rag = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/rag_logic.js');
        const settings = extensionSettings.anima_memory_system;
        settings.api.rag = { key: 'synthetic-only', model: 'mock-status' };
        Object.assign(settings.rag ??= {}, { rag_enabled: true, skip_layer_zero: false, vector_prompt: [{ type: 'context', count: 1 }], injection_settings: { recent_count: 0 } });
        const query = () => rag.queryDual({ searchText: 'private-question', currentChatId: 'test', extraChatFiles: ['private-marker'] });
        if (!(await query())._is_critical_failure) throw Error('retrieval replay');
        const large = await query();
        if (large.merged_chat_results[0].text.length !== 270000 || rag.getLastRetrievalPayload()) throw Error('preview limit');
        await query();
        if (!rag.getLastRetrievalPayload()) throw Error('preview missing');
        let cancelled = 0;
        const interceptor = window.Anima_RAG_Interceptor;
        const pending = interceptor(chat, 1024, () => cancelled++, 'normal');
        await until(async () => (await (await fetch('/calls')).json()).queries === 4, 'automatic retrieval');
        anima.disableAutomation();
        await pending;
        const leftovers = [Boolean(window.Anima_RAG_Interceptor), Object.values(bus.events).flat().length, Boolean(rag.getLastRetrievalPayload())];
        if (leftovers.some(Boolean)) throw Error('retained retrieval ' + JSON.stringify(leftovers));
        await interceptor(chat, 1024, () => cancelled++, 'normal');
        await post('/release');
        await wait(100);
        inspect(dialog.outerHTML, document.getElementById('anima-global-log-content').textContent);
        await post('/result', { leaks, stats: { cancelled, limit: rag.retrievalPreviewLimit } });
        return;
    }
    if (mode === 'soak') {
        const { exercise } = await import('/soak.js');
        const stats = await exercise({ host, bus, bg, scheduler, context, anima, change, allow, click, wait, inspect, listenerErrors: () => listenerErrors });
        unmount();
        await post('/result', { stats, leaks });
        return;
    }
    if (host.diagnostics().length && mode !== 'deny') await allow();
    if (mode === 'deny') {
        // The real event bus used to log the original rejection, including its message.
        const remove = host.api.register('third-party/Anima-Memory-System', { id: 'private-marker', version: 1 }, scope => {
            scope.listen(bus, 'fixture-sync', () => { throw Error('private-marker'); });
            scope.listen(bus, 'fixture-async', async () => { throw Error('private-marker'); });
            return () => {};
        });
        await host.api.resolve('private-marker', 1);
        bus.emitAndWait('fixture-sync');
        await bus.emit('fixture-async');
        click('refresh');
        inspect(dialog.outerHTML);
        if (leaks || !dialog.textContent.includes('回调失败 2')) throw Error('listener diagnostics');
        remove();
        click('refresh');
        click('deny');
        if (!dialog.textContent.includes('已拒绝')) throw Error('denial UI');
    }
    click('close');
    const emit = async () => {
        await bus.emit('generation_ended');
        await bus.emit('generation_ended');
        await bg.processBackgroundEffects();
    };
    if (peer) {
        window.dispatchPilot = emit;
        return;
    }
    const endpoint = '/api/background-generation';
    if (mode === 'recovery') {
        const remove = bg.registerBackgroundEffect('private-marker', () => { throw Error('private-question'); }, () => {});
        const job = bg.beginBackground('normal', 0, null, new AbortController().signal);
        remove();
        const response = await post('/generate', {}, job.headers);
        if (!response.ok) throw Error('background ' + response.status);
        await response.text();
        await post(endpoint, { action: 'detach', id: job.id, avatar: 'Card.png', file: 'test' });
        await until(async () => { await load(); return chat.at(-1).extra?.background_id === job.id; }, 'background save');
        await bg.processBackgroundEffects();
    } else {
        const reply = (await (await post('/generate')).json()).choices[0].message.content;
        chat.push({ name: 'Card', is_user: false, mes: reply, send_date: 'now', swipe_id: 0, swipes: [reply, 'alternative.'], extra: {} });
        if (!await saveChat()) throw Error('first save');
        if (mode === 'summary') {
            // Anima waits for the user to confirm the last assistant reply before summarizing it.
            await emit();
            chat.push({ name: 'U', is_user: true, mes: 'follow-up', send_date: 'q2', swipe_id: 0 });
            if (!await saveChat()) throw Error('follow-up save');
            await bus.emit('user_message_rendered', 2);
            bg.schedulePluginEffects(chat.at(-1), ['anima.summary']);
            await bg.processBackgroundEffects();
        } else if (mode === 'regrant') {
            // Pause inside Anima's generation_ended handler, before ordinary effect registration.
            const running = bus.emit('generation_ended');
            document.querySelector('[data-action="services"]').click();
            click('revoke');
            await allow();
            click('close');
            await running;
            await bg.processBackgroundEffects();
        } else if (mode === 'dual') {
            const other = window.open('/?mode=dual&peer=1');
            await until(() => other.dispatchPilot, 'second tab');
            await Promise.all([emit(), other.dispatchPilot()]);
            other.close();
            await load();
        } else {
            const running = emit();
            if (mode === 'cancel') {
                await until(() => document.querySelector('#anima-btn-cancel'), 'countdown');
                document.querySelector('#anima-btn-cancel').click();
            }
            if (mode === 'revokeCountdown') {
                await until(() => document.querySelector('#anima-btn-cancel'), 'countdown');
                document.querySelector('[data-action="services"]').click();
                click('revoke');
                if (document.querySelector('#anima-btn-cancel') || !dialog.textContent.includes('已撤销')) throw Error('countdown cleanup');
                click('close');
            }
            if (['swipe', 'rollback', 'stop', 'revoke'].includes(mode)) {
                await until(async () => (await (await fetch('/calls')).json()).count > 0, 'dispatch');
                document.querySelector('#option_tasks').click();
                await until(() => document.querySelector('#task_panel')?.innerText.includes('等待外部响应'), 'provider diagnostics');
                document.querySelector('#task_panel').close();
                await until(() => !document.querySelector('#task_panel'), 'dialog close');
                if (anima.setStatusPilot('legacy')) throw Error('premature rollback');
                if (mode === 'stop') change('disabled');
                if (mode === 'revoke') {
                    document.querySelector('[data-action="services"]').click();
                    click('revoke');
                    click('close');
                    await until(() => !anima.inspectStatusPilot().pending, 'settlement before provider reply');
                }
                if (mode === 'swipe') {
                    const last = chat.at(-1);
                    last.swipe_id = 1;
                    last.mes = last.swipes[1];
                    if (!await saveChat()) throw Error('swipe save');
                }
                await post('/release');
            }
            await running;
            if (mode === 'swipe') {
                const last = chat.at(-1);
                last.swipe_id = 0;
                last.mes = last.swipes[0];
                if (!await saveChat()) throw Error('restore save');
            }
            if (mode === 'rollback') {
                const tasks = await (await post(endpoint + '/tasks', { action: 'list', page: 0 })).json();
                if (tasks.tasks[0]?.plugins[0]?.state !== 'done') throw Error('unconfirmed rollback');
                change('legacy');
                await emit();
                if ((await (await fetch('/calls')).json()).count !== 1) throw Error('duplicate after rollback');
                chat.push({ name: 'U', is_user: true, mes: 'second turn', send_date: 'q2' },
                    { name: 'Card', is_user: false, mes: 'second reply.', send_date: 'a2', extra: {} });
                if (!await saveChat()) throw Error('legacy turn save');
            }
        }
    }
    if (mode !== 'regrant') await emit();
    document.querySelector('#option_tasks').click();
    await until(() => document.querySelector('#task_panel')?.innerText && !document.querySelector('#task_panel').innerText.includes('正在查询'), 'panel');
    inspect(dialog.outerHTML, host.diagnostics());
    unmount();
    await post('/result', { panel: document.querySelector('#task_panel').innerText, pilot: anima.inspectStatusPilot(), leaks });
}
// Allow the synthetic script.js module to finish evaluating before its consumers import it.
run().catch(error);
