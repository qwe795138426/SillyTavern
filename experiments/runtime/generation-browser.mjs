import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

// Executed by Chrome on the complete local application, with no production profile.
async function probe(api, plugins, overlapPreview) {
    const host = await import('/script.js');
    const { TextCompletionService } = await import('/scripts/custom-request.js');
    const { kai_settings, kai_flags } = await import('/scripts/kai-settings.js');
    const { accountStorage } = await import('/scripts/util/AccountStorage.js');
    const post = (url, body, headers = host.getRequestHeaders()) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const legacy = host.getRequestHeaders();
    delete legacy['X-ST-Generation'];
    const payload = { prompt: 'hello', api_server: api, api_type: 'generic', stream: false };
    const path = '/api/backends/text-completions/generate';
    const rejected = await post(path, payload, legacy);
    if (rejected.status !== 409) throw Error('legacy ' + rejected.status);
    const plugin = await post(path, payload);
    if (!plugin.ok) throw Error('plugin ' + plugin.status);
    await TextCompletionService.sendRequest(payload, false);
    const name = 'Synthetic';
    host.characters.push({ name, avatar: name + '.png', chat: 'browser', description: '', personality: '', scenario: '', mes_example: '', first_mes: 'Hi', data: { name, extensions: {} } });
    host.setCharacterId(host.characters.length - 1);
    await host.getChat();
    if (!host.getChatVersion()) throw Error('no chat version');
    host.changeMainAPI('kobold');
    Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
    kai_flags.can_use_streaming = true;
    host.setOnlineStatus('fixture');
    accountStorage.setItem('background_generation', 'false');
    const events = [];
    const saves = [];
    const changes = [];
    const admission = { previews: 0, attempts: 0, stage: 'setup' };
    const onChange = id => changes.push(id);
    host.eventSource.on(host.event_types.CHAT_CHANGED, onChange);
    const original = window.fetch;
    window.fetch = async (url, options) => {
        const save = /^\/api\/chats\/(?:group\/)?save$/.test(String(url));
        const tool = save && !!host.chat.at(-1)?.extra?.tool_invocations;
        if (String(url).endsWith('/generate')) admission.attempts++;
        const result = await original(url, options);
        if (save) saves.push([tool ? 'tool' : 'chat', result.status]);
        if (String(url).endsWith('/generate')) {
            const intent = JSON.parse(decodeURIComponent(options.headers['X-ST-Generation']));
            events.push([intent.mode, Boolean(options.headers['X-ST-Background']), result.status]);
        }
        return result;
    };
    try {
        await host.Generate('quiet', { quiet_prompt: 'test' });
        document.getElementById('send_textarea').value = 'question';
        await host.Generate('normal');
        kai_settings.preset_settings = 'fixture';
        kai_settings.streaming_kobold = true;
        await host.Generate('regenerate');
        accountStorage.setItem('background_generation', 'true');
        document.getElementById('send_textarea').value = 'question2';
        // Run a preview after real prompt assembly, before background admission.
        admission.stage = 'background';
        // A late settings refresh in the hidden Chat Completion form must
        // not invalidate the selected Kobold connection.
        // Keep the selected option consistent with the mock tool provider
        // below, including when an extension replays the change event.
        $('#chat_completion_source').val('custom').trigger('change');
        const checkpoint = stage => () => { admission.stage = stage; };
        const steps = [
            [host.event_types.GENERATION_STARTED, checkpoint('started')],
            [host.event_types.GENERATION_AFTER_COMMANDS, checkpoint('commands')],
            [host.event_types.GENERATE_AFTER_DATA, checkpoint('assembled')],
        ];
        for (const [event, listener] of steps) host.eventSource.on(event, listener);
        const preview = async (_, dryRun) => {
            if (dryRun) return;
            host.eventSource.removeListener(host.event_types.GENERATE_AFTER_DATA, preview);
            const attempts = admission.attempts;
            await host.Generate('normal', {}, true);
            if (admission.attempts !== attempts) throw Error('Preview dispatched a request');
            admission.previews++;
        };
        if (overlapPreview) host.eventSource.on(host.event_types.GENERATE_AFTER_DATA, preview);
        const previous = events.length;
        const attempts = admission.attempts;
        try {
            await host.Generate('normal');
        } finally {
            for (const [event, listener] of steps) host.eventSource.removeListener(event, listener);
            admission.offline = host.online_status === 'no_connection';
            admission.canStream = kai_flags.can_use_streaming === true;
            admission.pending = Boolean(document.getElementById('background_generation_status'));
            admission.draft = document.getElementById('send_textarea').value === 'question2';
            host.eventSource.removeListener(host.event_types.GENERATE_AFTER_DATA, preview);
        }
        if (overlapPreview && admission.previews !== 1) throw Error('Expected exactly one nested preview');
        if (admission.attempts !== attempts + 1 || events.length !== previous + 1 || !events[previous][1]) throw Error('Background dispatch missing after prompt assembly');
        admission.stage = 'tools';
        const { ToolManager } = await import('/scripts/tool-calling.js');
        const { oai_settings } = await import('/scripts/openai.js');
        accountStorage.setItem('background_generation', 'false');
        host.changeMainAPI('openai');
        Object.assign(oai_settings, { chat_completion_source: 'custom', custom_url: api, custom_model: 'fixture-tool', stream_openai: false, function_calling: true });
        host.setOnlineStatus('fixture');
        let tools = 0;
        ToolManager.registerFunctionTool({ name: 'demo_test', displayName: 'test', description: 'demo', parameters: { type: 'object', properties: {} }, action: () => { tools++; return 'ok'; } });
        document.getElementById('send_textarea').value = 'question3';
        await host.Generate('normal');
        ToolManager.unregisterFunctionTool('demo_test');
        const rows = host.chat.map(x => x.mes);
        const { groups, openGroupById } = await import('/scripts/group-chats.js');
        const group = await (await post('/api/groups/create', { name: 'TestGroup', members: ['Synthetic.png'], disabled_members: [], activation_strategy: 1, generation_mode: 0, chats: ['group-test'], chat_id: 'group-test' })).json();
        groups.push(group);
        const member = host.characters.length - 1;
        if (!await openGroupById(group.id)) throw Error('group load');
        host.changeMainAPI('kobold');
        kai_settings.streaming_kobold = false;
        host.setOnlineStatus('fixture');
        document.getElementById('send_textarea').value = 'group question';
        await host.Generate('normal', { force_chid: member });
        const groupRows = host.chat.map(x => x.mes);
        // Simulate rollback to a server whose ping has no generation capability.
        const pageFetch = window.fetch;
        window.fetch = (url, init) => String(url).endsWith('api/ping') ? Promise.resolve(new Response(null, { status: 204 })) : pageFetch(url, init);
        const blocked = await TextCompletionService.sendRequest(payload, false).then(() => false, () => true);
        const { regenerateGroup } = await import('/scripts/group-chats.js');
        await regenerateGroup();
        if (JSON.stringify(groupRows) !== JSON.stringify(host.chat.map(x => x.mes))) throw Error('group reply lost');
        if (plugins) {
            const { getRegexedString, regex_placement } = await import('/scripts/extensions/regex/engine.js');
            const marker = 'visible{{ANIMA_STATUS::3}}';
            if (getRegexedString(marker, regex_placement.AI_OUTPUT, { isPrompt: true }) !== 'visible' ||
                getRegexedString(marker, regex_placement.AI_OUTPUT, { isMarkdown: true }) !== marker) throw Error('Anima prompt rule');
        }
        return { events, tools, blocked, rows, groupRows, saves, changes };
    } catch (error) {
        // Only synthetic event/receipt diagnostics; never dump prompts or model data.
        throw Error(JSON.stringify({ name: error?.name, code: error?.cause?.code ?? error?.error?.code, admission, events, saves, changes }));
    } finally {
        host.eventSource.removeListener(host.event_types.CHAT_CHANGED, onChange);
        window.fetch = original;
    }
}

export async function withChrome(base, callback) {
    const profile = '/tmp/chrome';
    const chrome = spawn('/opt/google/chrome/chrome', ['--headless', '--no-sandbox', '--no-first-run', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let startup = '';
    chrome.stderr.on('data', chunk => { startup = (startup + chunk).slice(-1400); });
    let ws;
    try {
        const file = `${profile}/DevToolsActivePort`;
        for (let i = 0; !fs.existsSync(file) && i < 400 && chrome.exitCode === null; i++) await wait(50);
        if (!fs.existsSync(file)) throw Error(startup);
        const port = fs.readFileSync(file, 'utf8').split('\n')[0];
        const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        ws = new WebSocket(pages.find(x => x.type === 'page').webSocketDebuggerUrl);
        await once(ws, 'open');
        let id = 0;
        ws.addEventListener('message', event => {
            const entry = JSON.parse(event.data);
            if (entry.method === 'Page.javascriptDialogOpening') {
                const skipRetrieval = entry.params.type === 'confirm' && entry.params.message.startsWith('【Anima RAG】检索失败') && entry.params.message.includes('跳过检索');
                console.log('native dialog', skipRetrieval ? 'skip unconfigured retrieval' : 'declined');
                ws.send(JSON.stringify({ id: 9000, method: 'Page.handleJavaScriptDialog', params: { accept: skipRetrieval } }));
            }
            if (entry.method === 'Inspector.targetCrashed') console.log('Chrome page crashed');
        });
        ws.send(JSON.stringify({ id: 8999, method: 'Page.enable' }));
        async function run(expression) {
            ws.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, timeout: 25000 } }));
            while (true) {
                const [event] = await once(ws, 'message', { signal: AbortSignal.timeout(30000) });
                const data = JSON.parse(event.data);
                if (data.id !== id) continue;
                if (data.error || data.result.exceptionDetails) throw Error(data.error?.message ?? data.result.exceptionDetails.exception?.description ?? 'page error');
                return data.result.result.value;
            }
        }
        async function command(method, params) {
            const requestId = ++id;
            ws.send(JSON.stringify({ id: requestId, method, params }));
            while (true) {
                const [event] = await once(ws, 'message', { signal: AbortSignal.timeout(30000) });
                const data = JSON.parse(event.data);
                if (data.id !== requestId) continue;
                if (data.error) throw Error(data.error.message);
                return data.result;
            }
        }
        await command('Page.addScriptToEvaluateOnNewDocument', { source: "window.__fixtureAppReady = new Promise((resolve,reject) => { import('/scripts/events.js').then(({eventSource,event_types}) => eventSource.once(event_types.APP_READY, () => resolve(true))).catch(reject); });" });
        await command('Page.navigate', { url: base });
        for (let i = 0; i < 150; i++) {
            const ready = await run('document.readyState === "complete" && !!window.SillyTavern && !document.querySelector(".splash-screen")').catch(error => {
                if (!/execution context/i.test(error.message)) throw error;
                return false;
            });
            if (ready) break;
            await wait(80);
        }
        await callback(run);
    } finally {
        ws?.close();
        if (chrome.exitCode === null) {
            chrome.kill();
            const timer = setTimeout(() => chrome.kill('SIGKILL'), 2000);
            await once(chrome, 'exit');
            clearTimeout(timer);
        }
    }
}

// After the legacy generation checks, exercise the real settings section and manifest hooks.
async function serviceProbe() {
    const ext = await import('/scripts/extensions.js');
    const bg = await import('/scripts/background-generation.js');
    const owner = 'third-party/Anima-Memory-System';
    const plugin = await import(`/scripts/extensions/${owner}/index.js`);
    const check = (ok, label) => { if (!ok) throw Error('service center: ' + label); };
    const api = () => window.SillyTavern.getContext().services;
    const bus = window.SillyTavern.getContext().bus;
    check((await bus.call('st.server', 'health')).negotiated, 'host bus health');
    check(Array.isArray((await bus.call('st.server', 'tasks', { page: 0 })).tasks), 'host bus tasks');
    document.getElementById('option_tasks').click();
    const panel = document.getElementById('task_panel');
    const diagnostics = [...panel.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent.includes('本页运行时诊断'));
    const server = [...panel.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent.includes('服务器请求诊断'));
    check(diagnostics && server, 'both diagnostic sections');
    diagnostics.open = true;
    for (let i = 0; i < 100 && !diagnostics.innerText.includes('模型接口'); i++) await new Promise(resolve => setTimeout(resolve, 30));
    check(diagnostics.innerText.includes('模型接口 200') && diagnostics.innerText.includes('保存 confirmed'), 'bus events');
    check(!/Synthetic|background_id|csrf|answer|chat_metadata/i.test(diagnostics.innerText), 'redacted events');
    for (let i = 0; i < 100 && !server.textContent.includes('酒馆生成'); i++) await new Promise(resolve => setTimeout(resolve, 30));
    check(server.textContent.includes('酒馆生成') && !/Synthetic|csrf|answer|chat_metadata/i.test(server.textContent), 'redacted server trace');
    panel.close();
    const button = name => document.querySelector(`[data-action="${name}"]`);
    const dialog = () => document.querySelector('#runtime_services');
    check(!api() && !dialog() && plugin.inspectStatusPilot()?.mode === 'legacy', 'default');
    const baseline = bg.inspectBackgroundEffects().registered;
    await ext.setExtensionServicesEnabled(true);
    check(plugin.setStatusPilot('active'), 'admission');
    button('services').click();
    check(dialog().open && dialog().textContent.includes('等待确认'), 'review');
    button('deny').click();
    check(await api().resolve('anima.status', 1).catch(e => e.code) === 'DENIED', 'denied');
    button('allow').click();
    const old = await api().resolve('anima.status', 1);
    check(bg.inspectBackgroundEffects().registered === baseline, 'granted');
    button('revoke').click();
    check(await old.call().catch(e => e.code) === 'REVOKED', 'revoked');
    check(bg.inspectBackgroundEffects().registered === baseline - 1, 'status cleanup');
    button('allow').click();
    await api().resolve('anima.status', 1);
    // A failure in one loaded plugin's service must stay isolated and never
    // leak its error text into the dialog or console. An in-flight call must
    // observe revocation without a late write.
    const probeOwner = 'third-party/ST-Prompt-Template';
    const marker = 'SYNTHETIC_SERVICE_FAILURE_MARKER';
    const logs = [];
    const originalConsole = {};
    for (const method of ['log', 'debug', 'info', 'warn', 'error']) {
        originalConsole[method] = console[method];
        console[method] = (...args) => {
            logs.push(args.map(value => String(value)).join(' '));
            originalConsole[method].apply(console, args);
        };
    }
    let removeFail, removeCallback;
    try {
        removeFail = api().register(probeOwner, { id: 'probe.fail', version: 1 }, async () => { throw Error(marker); });
        check(await api().resolve('probe.fail', 1).then(() => false, error => error?.code === 'ACTIVATION'), 'probe activation');
        button('refresh').click();
        check(dialog().textContent.includes('启动失败') && !dialog().outerHTML.includes(marker), 'probe failure diagnostics');
        let entered;
        let release;
        const started = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        removeCallback = api().register(probeOwner, { id: 'probe.callback', version: 1 }, scope => {
            scope.later(() => { throw Error(marker); }, 5);
            return async () => {
                entered();
                await gate;
                scope.signal.throwIfAborted();
                window.serviceProbeLate = true;
                return 'late';
            };
        });
        const handle = await api().resolve('probe.callback', 1);
        const pending = handle.call().then(value => ({ ok: true, value }), error => ({ ok: false, code: error?.code }));
        await started;
        await new Promise(resolve => setTimeout(resolve, 20));
        button('refresh').click();
        check(dialog().textContent.includes('本次运行回调失败 1') && !dialog().outerHTML.includes(marker), 'probe callback diagnostics');
        const row = [...dialog().querySelectorAll('fieldset')].find(node => node.textContent.includes('页内服务') && node.textContent.includes('运行中'));
        check(row, 'probe callback row');
        row.querySelector('[data-action="stop"]').click();
        for (let i = 0; i < 100 && api().list().find(item => item.id === 'probe.callback')?.state !== 'stopped'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        check(api().list().find(item => item.id === 'probe.callback')?.state === 'stopped', 'probe stopped');
        release();
        const settled = await pending;
        check(!settled.ok && settled.code === 'REVOKED' && !window.serviceProbeLate, 'probe inflight revocation');
        check(!logs.some(line => line.includes(marker)), 'probe console redaction');
        check(typeof (await api().resolve('anima.status', 1)).call === 'function', 'anima isolation');
    } finally {
        removeFail?.();
        removeCallback?.();
        for (const [method, fn] of Object.entries(originalConsole)) console[method] = fn;
    }
    button('refresh').click();
    check(api().list().length === 1 && api().list()[0].id === 'anima.status', 'probe cleanup');
    button('close').click();
    await ext.disableExtension(owner, false);
    check(!plugin.inspectStatusPilot().connected && bg.inspectBackgroundEffects().registered === baseline - 2, 'plugin cleanup');
    await ext.enableExtension(owner, false);
    check(!plugin.inspectStatusPilot().connected && bg.inspectBackgroundEffects().registered === baseline - 1, 'no implicit regrant');
    check(plugin.setStatusPilot('legacy'), 'rollback');
    await ext.setExtensionServicesEnabled(false);
    check(!api() && !dialog() && bg.inspectBackgroundEffects().registered === baseline, 'release');
    const scripts = [...document.scripts].filter(x => x.type === 'module' && /third-party|advanced-preset/.test(x.src)).length;
    check(scripts === 4 && typeof window.TavernHelper?.generateRaw === 'function', 'plugins preserved');
    return { baseline, revoked: baseline - 1, disabled: baseline - 2, probe: 'isolated', scripts };
}

// Runs after the unchanged failure, rollback and service checks in the disposable page.
async function cooperationProbe(api) {
    const host = await import('/script.js');
    await host.selectCharacterById(host.characters.findIndex(x => x.avatar === 'Synthetic.png'));
    const ctx = SillyTavern.getContext();
    const { eventSource, eventTypes: E, extensionSettings, chatMetadata: metadata } = ctx;
    const ap = ctx.chatCompletionSettings.extensions;
    const rag = extensionSettings.anima_memory_system.api.rag;
    const original = { ajax: $.ajax, fetch: window.fetch, preset: ap.advanced_preset, rag: { ...rag } };
    const trace = [];
    const saves = [];
    const snapshot = () => ({ value: TavernHelper.getVariables({ type: 'chat' }).audit, world: metadata.world_info, integrity: metadata.integrity });
    const states = [];
    const onPrompt = ({ chat, dryRun }) => {
        const marker = chat.some(m => m.content?.includes?.('T2_RAG_'));
        trace.push(marker ? (dryRun ? 'preview+rag' : 'prompt+rag') : 'missing rag');
    };
    const onSettings = ({ messages }) => trace.push(messages.some(m => m.content?.includes?.('T2_RAG_42')) ? 'template+42' : 'settings');
    const anchor = '⟦ap:region:audit⟧';
    const process = async order => {
        const data = { messages: [{ role: 'system', content: '⟦ap:region:<%= "audit" %>⟧' }, { role: 'user', content: 'keep' }] };
        const steps = [];
        for (const stage of order) {
            if (stage === 'preset') await eventSource.emit(E.CHAT_COMPLETION_PROMPT_READY, { chat: data.messages, dryRun: true });
            else await eventSource.emit(E.CHAT_COMPLETION_SETTINGS_READY, data);
            const first = data.messages[0]?.content;
            steps.push([stage, data.messages.length, first === anchor ? 'anchor' : first === 'keep' ? 'keep' : 'raw']);
        }
        return steps;
    };
    try {
        const presetId = AdvancedPreset.listPresets()[0].id;
        ap.advanced_preset = { presetId };
        if (AdvancedPreset.activePresetId() !== presetId) throw Error('carrier not selected');
        const forward = await process(['template', 'preset', 'preset']);
        const reverse = await process(['preset', 'template']);
        // Suppress only the preset hook, leaving the template and other events live.
        const listeners = eventSource.events[E.CHAT_COMPLETION_PROMPT_READY];
        if (listeners.length !== 1) throw Error('expected a single preset prompt hook');
        const [hook] = listeners;
        eventSource.removeListener(E.CHAT_COMPLETION_PROMPT_READY, hook);
        let missing;
        try {
            missing = await process(['template', 'preset']);
        } finally {
            eventSource.on(E.CHAT_COMPLETION_PROMPT_READY, hook);
        }
        ap.advanced_preset = original.preset;
        const before = snapshot();
        let variables = metadata.variables;
        let writes = 0;
        Object.defineProperty(metadata, 'variables', { configurable: true, enumerable: true, get: () => variables, set: value => { writes++; variables = value; } });
        try {
            TavernHelper.replaceVariables({ ...TavernHelper.getVariables({ type: 'chat' }), audit: 73 }, { type: 'chat' });
            await host.saveMetadata({ throwOnFailure: true });
            await TavernHelper.getOrCreateChatWorldbook('current', 'audit-book');
            await new Promise(resolve => setTimeout(resolve, 1400));
            states.push(snapshot());
            eventSource.on(E.CHAT_COMPLETION_PROMPT_READY, onPrompt);
            eventSource.on(E.CHAT_COMPLETION_SETTINGS_READY, onSettings);
            Object.assign(rag, { key: 'synthetic', model: 'synthetic' });
            $.ajax = function (options, ...args) {
                if (options.url !== '/api/plugins/anima-rag/query') return original.ajax.call(this, options, ...args);
                const query = JSON.parse(options.data);
                const text = [query.searchText, query.bm25SearchText].join(' ');
                trace.push(text.trim() && query.chatContext.ids.includes('browser') ? 'query' : 'unexpected query');
                const request = $.Deferred();
                request.done(options.success);
                queueMicrotask(() => request.resolve({ merged_chat_results: [{ text: 'T2_RAG_<%= 6 * 7 %>' }] }));
                return request.promise({ abort: () => request.reject() });
            };
            window.fetch = async (url, init) => {
                if (String(url).endsWith('/generate')) trace.push('dispatch');
                const response = await original.fetch(url, init);
                if (url === '/api/chats/save') saves.push(response.status);
                return response;
            };
            host.changeMainAPI('openai');
            Object.assign((await import('/scripts/openai.js')).oai_settings, { chat_completion_source: 'custom', custom_url: api, stream_openai: false, custom_model: 'fixture-audit', function_calling: false });
            host.setOnlineStatus('fixture');
            document.getElementById('send_textarea').value = 'audit question';
            await host.Generate('normal');
            await new Promise(resolve => setTimeout(resolve, 1400));
            states.push(snapshot());
            return { forward, reverse, missing, before, states, writes, trace, saves, presetId };
        } finally {
            Object.defineProperty(metadata, 'variables', { configurable: true, enumerable: true, writable: true, value: variables });
        }
    } finally {
        eventSource.removeListener(E.CHAT_COMPLETION_PROMPT_READY, onPrompt);
        eventSource.removeListener(E.CHAT_COMPLETION_SETTINGS_READY, onSettings);
        $.ajax = original.ajax;
        window.fetch = original.fetch;
        ap.advanced_preset = original.preset;
        Object.assign(rag, original.rag);
    }
}

export async function browserTest(base, api, calls) {
    // The initial welcome wizard hides the splash before the host installs its listeners.
    if (process.argv.includes('--plugins')) {
        if (process.cwd() !== '/work/app') throw new Error('Use the isolated generation-routes.sh harness');
        const file = 'data/default-user/settings.json';
        const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...settings, firstRun: false }));
    }
    await withChrome(base, async run => {
        if (process.argv.includes('--plugins')) await run('window.__fixtureAppReady');
        const start = calls.length;
        if (process.argv.includes('--plugins')) {
            const modules = await run(`(async () => {
                for (let i = 0; i < 160 && !window.TavernHelper?.generateRaw; i++) await new Promise(resolve => setTimeout(resolve, 50));
                const scripts = [...document.scripts].filter(x => x.type === 'module' && /third-party|advanced-preset/.test(x.src));
                if (scripts.length !== 4 || !window.TavernHelper?.generateRaw) throw Error('Plugin startup incomplete');
                for (const script of scripts) await import(script.src);
                // Anima starts asynchronously after TavernHelper and its local libraries.
                const anima = await import('/scripts/extensions/third-party/Anima-Memory-System/index.js');
                const hosted = ${process.env.ST_ANIMA_HOSTED_ACCOUNT === 'default-user'};
                for (let i = 0; i < 160 && (!anima.inspectStatusPilot()?.connected || (hosted && anima.inspectStatusPilot().mode !== 'active')); i++) await new Promise(resolve => setTimeout(resolve, 50));
                if (!anima.inspectStatusPilot()?.connected || anima.inspectStatusPilot().mode !== (hosted ? 'active' : 'legacy')) throw Error('Anima startup incomplete');
                return scripts.map(script => new URL(script.src).pathname);
            })()`);
            console.log('Loaded plugin modules', modules);
        }
        const result = await run(`(${probe})(${JSON.stringify(api)}, ${process.argv.includes('--plugins')}, ${process.argv.includes('--overlap-preview')})`);
        console.log('Chrome', result.events, result.rows.length, 'upstream', calls.length - start, 'tools', result.tools);
        assert.deepEqual(result.events, [['aux', false, 200], ['chat', false, 200], ['chat', false, 200], ['chat', true, 200], ['chat', false, 200], ['chat', false, 200], ['group', false, 200]]);
        assert.equal(result.tools, 1);
        assert.equal(result.blocked, true);
        assert.equal(calls.length - start, 9);
        assert.deepEqual(calls.slice(start).map(c => c.stream), [false, false, false, false, true, true, false, false, false]);
        const groupDisk = fs.readFileSync('data/default-user/group chats/group-test.jsonl', 'utf8').trim().split('\n').slice(1).map(x => JSON.parse(x).mes);
        assert.deepEqual(groupDisk, result.groupRows);
        assert.deepEqual(groupDisk.slice(-2), ['group question', 'answer']);
        const disk = fs.readFileSync('data/default-user/chats/Synthetic/browser.jsonl', 'utf8').trim().split('\n').slice(1).map(x => JSON.parse(x).mes);
        assert.deepEqual(disk, result.rows);
        assert.deepEqual(disk.slice(0, 6), ['Hi', 'question', 'answer', 'question2', 'answer', 'question3']);
        assert.equal(disk.at(-1), 'answer');
        if (process.argv.includes('--plugins')) {
            assert.deepEqual(result.changes, ['group-test'], 'a prompt-only regex must not re-emit CHAT_CHANGED');
            assert.deepEqual(result.saves.filter(([kind]) => kind === 'tool'), [['tool', 200]]);
            assert.ok(result.saves.every(([, status]) => status === 200));
            const counts = process.env.ST_ANIMA_HOSTED_ACCOUNT === 'default-user' ? await run(`(async () => {
                const api = window.SillyTavern.getContext().services;
                const status = api.list().find(item => item.id === 'anima.status');
                if (status?.state !== 'active') throw Error('no active grant');
                return status.state;
            })()`) : await run(`(${serviceProbe})()`);
            assert.equal(calls.length - start, 9);
            console.log('Service center Chrome', counts, 'additional model calls 0');
            const cooperation = await run(`(${cooperationProbe})(${JSON.stringify(api)})`);
            const { forward, reverse, missing, before, states, writes, trace, saves, presetId } = cooperation;
            const extra = calls.slice(start + 9);
            console.log('Cooperation', JSON.stringify({ presetId, forward, reverse, missing, writes, trace, saves, upstream: extra.length, markers: extra[0]?.markers }));
            assert.deepEqual(forward, [['template', 2, 'anchor'], ['preset', 1, 'keep'], ['preset', 1, 'keep']]);
            assert.deepEqual(reverse, [['preset', 2, 'raw'], ['template', 2, 'anchor']]);
            assert.deepEqual(missing, [['template', 2, 'anchor'], ['preset', 2, 'anchor']]);
            assert.ok(before.integrity && !before.world && before.value === undefined);
            const expected = { ...before, value: 73, world: 'audit-book' };
            assert.deepEqual(states, [expected, expected]);
            assert.equal(writes, 1);
            assert.deepEqual(saves, [200, 200]);
            assert.deepEqual(trace, ['query', 'prompt+rag', 'template+42', 'dispatch', 'preview+rag']);
            assert.equal(extra.length, 1);
            assert.deepEqual(extra[0].markers, ['T2_RAG_42']);
            const stored = fs.readFileSync('data/default-user/chats/Synthetic/browser.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
            const meta = stored[0].chat_metadata;
            assert.deepEqual({ value: meta.variables.audit, world: meta.world_info, integrity: meta.integrity }, expected);
            assert.deepEqual(stored.slice(1).map(row => row.mes), [...disk, 'audit question', 'answer']);
            console.log('Metadata audit unset -> 73 -> 73, world audit-book, integrity unchanged, disk matched');
            const render = await run(`(async () => {
                const host = await import('/script.js');
                const row = [...document.querySelectorAll('#chat > .mes[mesid]')].find(el => Number(el.getAttribute('mesid')) === host.chat.length - 1);
                if (!row) throw Error('missing active row ' + host.chat.length);
                const body = row.querySelector('.mes_text');
                const id = Number(row.getAttribute('mesid'));
                const replace = text => {
                    const pre = document.createElement('pre');
                    const code = document.createElement('code');
                    code.textContent = '<html><body>' + text + '</body></html>';
                    pre.append(code);
                    body.replaceChildren(pre);
                };
                const wait = async () => {
                    for (let i = 0; i < 60 && !body.querySelector('iframe'); i++) await new Promise(resolve => setTimeout(resolve, 25));
                    return body.querySelector('iframe');
                };
                const batch = document.createDocumentFragment();
                for (let i = 0; i < 500; i++) {
                    const mes = document.createElement('div');
                    mes.className = 'mes';
                    mes.setAttribute('mesid', String(host.chat.length));
                    mes.innerHTML = '<div class="mes_text">text</div>';
                    batch.append(mes);
                    host.chat.push({ mes: 'text', is_user: false, name: 'Synthetic' });
                }
                document.querySelector('#chat').append(batch);
                const times = [];
                let scans = 0;
                const find = $.fn.find;
                $.fn.find = function(selector, ...args) {
                    if (selector === 'pre') scans += this.length;
                    return find.call(this, selector, ...args);
                };
                try {
                    for (let i = 0; i < 35; i++) {
                        const start = performance.now();
                        await host.eventSource.emit('TH_REQUEST_RENDER_MESSAGE', host.chat.length - 1);
                        if (i >= 5) times.push(performance.now() - start);
                    }
                } finally { $.fn.find = find; }
                times.sort((a,b) => a-b);
                const bench = { scans, median: times[15], p95: times[28] };
                const fence = String.fromCharCode(96).repeat(3);
                host.chat[id].mes = fence + 'html\\n<html><body>initial</body></html>\\n' + fence;
                replace('initial');
                await host.eventSource.emit(host.event_types.CHARACTER_MESSAGE_RENDERED, id);
                const original = await wait();
                if (!original) throw Error('no initial frame ' + JSON.stringify({id, length: host.chat.length, attached: body.isConnected, pre:body.querySelectorAll('pre').length,wrapped:body.querySelectorAll('.TH-render').length, frames:document.querySelectorAll('#chat iframe').length}));
                replace('intermediate');
                replace('final');
                const frame = await wait();
                if (!frame || frame === original) throw Error('lost nested render');
                await new Promise(resolve => setTimeout(resolve, 300));
                if (body.querySelectorAll('iframe').length !== 1 || frame !== body.querySelector('iframe')) throw Error('duplicate frame');
                return { recovered: true, bench };
            })()`);
            console.log('TavernHelper rendering', render);
            assert.equal(render.recovered, true);
            assert.equal(render.bench.scans, 35);
        }
    });
}
