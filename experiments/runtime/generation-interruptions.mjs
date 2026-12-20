// Only run through generation-routes.sh --interruptions, inside its disposable namespace.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { withChrome } from './generation-browser.mjs';

async function setup(api) {
    const host = await import('/script.js');
    const groups = await import('/scripts/group-chats.js');
    const { ToolManager } = await import('/scripts/tool-calling.js');
    const { oai_settings } = await import('/scripts/openai.js');
    const { kai_settings, kai_flags } = await import('/scripts/kai-settings.js');
    const { nai_settings } = await import('/scripts/nai-settings.js');
    const { power_user } = await import('/scripts/power-user.js');
    const { textgenerationwebui_settings: textSettings } = await import('/scripts/textgen-settings.js');
    const { accountStorage } = await import('/scripts/util/AccountStorage.js');
    const box = document.getElementById('send_textarea');
    const auto = document.getElementById('rm_group_automode');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 160 && !window.TavernHelper?.generateRaw; i++) await sleep(50);
    const scripts = [...document.scripts].filter(x => x.type === 'module' && /third-party|advanced-preset/.test(x.src));
    for (const script of scripts) await import(script.src);
    const counters = {};
    const reset = () => Object.assign(counters, { tools: 0, drafted: 0, received: 0, posts: 0, done: 0 });
    const original = window.fetch;
    let timeout, editBeforeDispatch, reloadAt, draftProbe;
    window.fetch = async (url, init) => {
        if (String(url).endsWith('/generate')) {
            counters.posts++;
            if (editBeforeDispatch) {
                host.chat.at(-1).mes = 'edited question';
                await host.saveChat();
            }
            if (timeout) init = { ...init, signal: AbortSignal.timeout(450) };
        }
        if (draftProbe && String(url).endsWith('/group/save') && !draftProbe.saved && host.chat.at(-1)?.is_user) {
            draftProbe.saved = true;
            box.value = 'draft during save';
            await sleep(320);
        }
        const result = await original(url, init);
        if ((reloadAt === 'ping' && counters.posts === 1 && String(url).endsWith('api/ping'))
            || (reloadAt === 'stream' && String(url).endsWith('/generate'))) {
            reloadAt = undefined;
            await host.getChat();
            box.value = 'next draft';
        }
        return result;
    };
    for (const [event, key] of [['GROUP_MEMBER_DRAFTED', 'drafted'], ['GROUP_WRAPPER_FINISHED', 'done'], ['MESSAGE_RECEIVED', 'received']]) {
        host.eventSource.on(host.event_types[event], () => { counters[key]++; });
    }
    ToolManager.registerFunctionTool({ name: 'demo_test', displayName: 'test', description: 'demo', parameters: { type: 'object', properties: {} }, action: () => { counters.tools++; return 'ok'; } });
    const add = (name, chat) => host.characters.push({ name, avatar: name + '.png', chat, description: '', personality: '', scenario: '', mes_example: '', first_mes: 'Hi', data: { name, extensions: {} } });
    add('First', 'first');
    add('Second', 'second');
    accountStorage.setItem('background_generation', 'false');
    const configure = native => {
        host.changeMainAPI(native ? 'kobold' : 'openai');
        Object.assign(oai_settings, { chat_completion_source: 'custom', custom_url: api, custom_model: 'test', stream_openai: true, function_calling: true });
        Object.assign(kai_settings, { api_server: api, streaming_kobold: true, preset_settings: 'fixture' });
        kai_flags.can_use_streaming = true;
        host.setOnlineStatus('fixture');
    };
    window.single = async mode => {
        add('Solo', mode);
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        configure(mode === 'native' || mode.startsWith('kobold-'));
        reloadAt = mode.split('-')[1];
        editBeforeDispatch = mode === 'conflict';
        accountStorage.setItem('background_generation', String(editBeforeDispatch || mode.startsWith('bg-')));
        Object.assign(power_user.auto_continue, { enabled: mode === 'missing', allow_chat_completions: true, target_length: 500 });
        Object.assign(power_user, { auto_swipe: mode === 'swipe', auto_swipe_minimum_length: 100 });
        reset();
        box.value = 'question';
        const error = await host.Generate('normal').then(() => null, e => e.name);
        if (mode === 'lateSave') await host.saveChat();
        await sleep(650);
        return { ...counters, ok: error === null, error, draft: box.value, rows: host.chat.length, busy: host.isGenerating() };
    };
    window.badReply = async (name, mode) => {
        add('Solo', mode);
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        reset();
        toastr.remove();
        configure(false);
        oai_settings.stream_openai = false;
        if (name === 'kobold' || name === 'novel') {
            host.changeMainAPI(name);
            Object.assign(kai_settings, { streaming_kobold: false, preset_settings: 'gui' });
            Object.assign(nai_settings, { streaming_novel: false, model_novel: 'kayra-v1' });
            host.setOnlineStatus('fixture');
        } else if (name !== 'chat') {
            const type = name === 'text' ? 'generic' : name;
            host.changeMainAPI('textgenerationwebui');
            Object.assign(textSettings, { type, streaming: false, ollama_model: 'fixture' });
            textSettings.server_urls[type] = api;
            host.setOnlineStatus('fixture');
        }
        Object.assign(power_user.auto_continue, { enabled: true, allow_chat_completions: true, target_length: 500 });
        Object.assign(power_user, { auto_swipe: true, auto_swipe_minimum_length: 100 });
        box.value = 'question';
        const ok = await host.Generate('normal').then(() => true, () => false);
        await sleep(600);
        power_user.auto_swipe = power_user.auto_continue.enabled = false;
        const retryApi = name === 'kobold' ? 'openai' : 'kobold';
        host.changeMainAPI(retryApi);
        Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
        host.setOnlineStatus('fixture');
        const blocked = await host.Generate('normal').then(() => false, () => true);
        return { ...counters, ok, blocked, busy: host.isGenerating(), rows: host.chat.length, warned: document.querySelector('#toast-container')?.textContent.includes('核对') };
    };
    window.service = async name => {
        const { ChatCompletionService, TextCompletionService } = await import('/scripts/custom-request.js');
        const chat = name === 'chat';
        const payload = chat ? { messages: [{ role: 'user', content: 'test' }], chat_completion_source: 'custom', custom_url: api }
            : { api_type: 'generic', api_server: api, prompt: 'test' };
        const generate = await (chat ? ChatCompletionService : TextCompletionService).sendRequest({ ...payload, stream: true, model: 'test' });
        let result;
        try {
            for await (const { text } of generate()) result = text;
        } catch (error) {
            if (!error.message.includes('Incomplete')) throw error;
            return 'incomplete';
        }
        return result;
    };
    host.eventSource.on(host.event_types.GROUP_MEMBER_DRAFTED, async () => {
        if (!draftProbe) return;
        draftProbe.before.push(box.value);
        box.value = 'draft member ' + counters.drafted;
        await sleep(100);
    });
    window.group = async mode => {
        const file = 'group-' + mode;
        const group = await (await fetch('/api/groups/create', { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify({ name: file,
            members: ['First.png', 'Second.png'], disabled_members: [], activation_strategy: 1, generation_mode: 0, chats: [file], chat_id: file }) })).json();
        group.auto_mode_delay = 0.15;
        groups.groups.push(group);
        if (!await groups.openGroupById(group.id)) throw Error('group load');
        configure(false);
        if (mode.startsWith('json')) oai_settings.stream_openai = false;
        timeout = mode === 'timeout';
        box.value = '';
        reset();
        toastr.remove();
        if (mode === 'draftAuto' || mode === 'draftManual') {
            draftProbe = { before: [], saved: false };
            box.value = 'draft before auto';
            auto.checked = true;
            auto.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(620);
            if (counters.posts || box.value !== 'draft before auto') throw Error('auto mode consumed draft');
            if (mode === 'draftManual') {
                box.value = 'group question';
                await host.Generate('normal');
            } else {
                box.value = '';
                for (let i = 0; i < 120 && !counters.done; i++) await sleep(50);
            }
            await sleep(620);
            auto.checked = false;
            auto.dispatchEvent(new Event('input', { bubbles: true }));
            const probe = draftProbe;
            draftProbe = undefined;
            return { ...counters, ...probe, draft: box.value, rows: host.chat.map(row => row.mes) };
        } else if (mode === 'complete') {
            box.value = 'group question';
            await host.Generate('normal');
        } else {
            auto.checked = true;
            auto.dispatchEvent(new Event('input', { bubbles: true }));
            for (let i = 0; i < 120 && !counters.done; i++) await sleep(50);
        }
        await sleep(900);
        return { ...counters, enabled: groups.is_group_automode_enabled || auto.checked, warned: document.querySelector('#toast-container')?.textContent.includes('结果未知') };
    };
    return scripts.length;
}

export async function interruptions({ base, api, calls, post, header, question, routes, intent, setFault }) {
    const rows = file => fs.readFileSync(`data/default-user/${file}.jsonl`, 'utf8').trim().split('\n').slice(1).map(s => JSON.parse(s).mes);
    const invalid = [
        ...['chat', 'text', 'kobold', 'novel'].map(name => [name, 'upstream503']),
        ['chat', 'empty', {}], ['chat', 'missing', { choices: [] }],
        ['chat', 'secondary', { choices: [{ index: 1, message: { content: 'answer', tool_calls: [{ function: { name: 'demo_test', arguments: '{}' } }] } }] }],
        ['chat', 'noText', { choices: [{ index: 0, message: { content: null, tool_calls: [{}] } }] }],
        ['chat', 'missingArgs', { choices: [{ message: { content: 'answer', tool_calls: [{ function: { name: 'demo_test' } }] } }] }],
        ['chat', 'brokenArgs', { choices: [{ index: 0, message: { content: '', tool_calls: [{ function: { name: 'demo_test', arguments: '{' } }] } }] }],
        ['text', 'empty', {}], ['text', 'missing', { choices: [{}] }],
        ['ollama', 'partial', { response: 'answer', done: false }], ['ollama', 'missing', { response: 'answer' }],
        ['chat', 'reset'], ['text', 'reset'],
        ['kobold', 'missing', { results: [] }], ['kobold', 'empty', { results: [{ text: '' }] }], ['kobold', 'reset'],
        ['novel', 'missing', {}], ['novel', 'empty', { output: '' }], ['novel', 'reset'],
    ];
    for (const [name, mode, reply] of invalid) {
        const [, url, payload] = routes.find(([id]) => id === name);
        const file = `invalid-${name}-${mode}`;
        const dest = { avatar_url: 'Synthetic.png', file_name: file };
        await post('/api/chats/get', dest);
        const { version } = await (await post('/api/chats/save', { ...dest, chat: [header, question] })).json();
        const meta = { avatar: dest.avatar_url, file, version, id: crypto.randomUUID(), name: 'test', api: 'kobold', count: 1,
            date: question.send_date, integrity: header.chat_metadata.integrity, promptHash: createHash('sha256').update(JSON.stringify(question.mes)).digest('hex') };
        const before = calls.length;
        setFault(reply ? { reply } : mode);
        const response = await post(url, payload(false), { ...intent({ mode: 'aux' }), 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) });
        if (reply) {
            assert.equal(response.status, 502);
            assert.equal((await response.json()).error.code, 'generation_unknown');
        } else await response.text();
        const task = async action => (await post('/api/background-generation', { ...meta, action })).json();
        await task('detach');
        const state = await task('status');
        assert.equal(state.state, 'failed', file);
        assert.equal(state.phase, 'unknown', file);
        const retryAdapter = name === 'kobold' ? 'chat' : 'kobold';
        const [, otherUrl, otherPayload] = routes.find(([id]) => id === retryAdapter);
        const retry = await post(otherUrl, otherPayload(false), intent({ mode: 'chat', avatar: meta.avatar, file, version }));
        assert.equal(retry.status, 409);
        assert.equal((await retry.json()).error.code, 'generation_unconfirmed');
        assert.equal(calls.length - before, 1);
        assert.deepEqual(rows('chats/Synthetic/' + file), ['Q']);
        console.log(file, 'background unknown, upstream=1 retry=0');
    }
    for (const [name, reply] of [
        ['chat', { choices: [{ message: { content: null, reasoning_content: 'analysis' } }] }],
        ['chat', { choices: [{ message: { content: [{ type: 'text', text: 'answer' }] } }] }],
        ['chat', { choices: [{ message: { images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] } }] }],
        ['ollama', { response: '', thinking: 'reasoning', done: true }],
    ]) {
        const [, url, payload] = routes.find(([id]) => id === name);
        const before = calls.length;
        setFault({ reply });
        const result = await post(url, payload(false), intent({ mode: 'aux' }));
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), reply);
        assert.equal(calls.length - before, 1);
    }
    console.log('structured content, image and reasoning responses preserved');
    for (const [name, mode] of [['chat', 'missing'], ['chat', 'complete'], ['text', 'missing'], ['text', 'complete'], ['kobold', 'native'], ['novel', 'native'], ['ollama', 'json']]) {
        const [, url, payload] = routes.find(([id]) => id === name);
        const file = `detach-${name}-${mode}`;
        const dest = { avatar_url: 'Synthetic.png', file_name: file };
        await post('/api/chats/get', dest);
        const { version } = await (await post('/api/chats/save', { ...dest, chat: [header, question] })).json();
        const meta = { avatar: dest.avatar_url, file, version, id: crypto.randomUUID(), name: 'test', api: 'kobold', count: 1,
            date: question.send_date, integrity: header.chat_metadata.integrity, promptHash: createHash('sha256').update(JSON.stringify(question.mes)).digest('hex') };
        const before = calls.length;
        setFault(mode);
        const reply = await post(url, payload(mode !== 'json'), { ...intent({ mode: 'aux' }), 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) });
        assert.equal(reply.status, 200);
        assert.match(await reply.text(), /answer/);
        const task = async action => (await post('/api/background-generation', { ...meta, action })).json();
        await task('detach');
        let status;
        for (let i = 0; i < 100; i++) {
            status = await task('status');
            if (['failed', 'saved'].includes(status.state)) break;
            await wait(30);
        }
        assert.equal(status.state, mode === 'missing' ? 'failed' : 'saved');
        if (mode === 'missing') {
            assert.equal(status.phase, 'unknown');
            const [, otherUrl, otherPayload] = routes.find(([id]) => id === 'kobold');
            const retry = await post(otherUrl, otherPayload(false), intent({ mode: 'chat', avatar: meta.avatar, file, version }));
            assert.equal(retry.status, 409);
            assert.equal((await retry.json()).error.code, 'generation_unconfirmed');
        }
        assert.deepEqual(rows('chats/Synthetic/' + file), mode === 'missing' ? ['Q'] : ['Q', 'answer']);
        assert.equal(calls.length - before, 1);
        console.log(file, status.state, 'upstream=1');
    }
    await withChrome(base, async run => {
        assert.equal(await run(`(${setup})(${JSON.stringify(api)})`), 4);
        setFault('toolSplit');
        const beforeTool = calls.length;
        const completeTool = await run(`single('bg-toolSplit')`);
        console.log('Chrome background split tool', completeTool, 'upstream', calls.length - beforeTool);
        assert.equal(completeTool.ok, true);
        assert.equal(completeTool.tools, 1);
        assert.equal(calls.length - beforeTool, 2);
        assert.equal(rows('chats/Solo/bg-toolSplit').at(-1), 'answer');
        const invalidStreams = ['toolCut', 'toolBatch', 'doneOnly', 'emptyChoice', 'onlyOther'];
        for (const mode of invalidStreams) {
            for (const prefix of ['', 'bg-']) {
                const file = prefix + mode;
                const before = calls.length;
                setFault(mode);
                const result = await run(`single('${file}')`);
                console.log('Chrome SSE', file, result.ok, 'upstream', calls.length - before, 'tools', result.tools, 'received', result.received);
                assert.equal(calls.length - before, 1);
                assert.equal(result.tools + result.received, 0);
                assert.equal(result.ok || result.busy, false);
                assert.deepEqual(rows('chats/Solo/' + file), ['Hi', 'question']);
                if (prefix) {
                    const task = await (await post('/api/background-generation', { avatar: 'Solo.png', file, action: 'status' })).json();
                    assert.equal(task.phase, 'unknown');
                    const version = (await post('/api/chats/get', { avatar_url: 'Solo.png', file_name: file })).headers.get('X-ST-Chat-Version');
                    const [, url, payload] = routes.find(([name]) => name === 'text');
                    const retry = await post(url, payload(false), intent({ mode: 'chat', avatar: 'Solo.png', file, version }));
                    assert.equal((await retry.json()).error.code, 'generation_unconfirmed');
                    assert.equal(calls.length - before, 1);
                }
            }
        }
        for (const name of ['chat', 'text']) {
            for (const mode of ['missing', 'complete', 'doneOnly', 'emptyChoice', 'onlyOther']) {
                const before = calls.length;
                setFault(mode);
                assert.equal(await run(`service('${name}')`), mode === 'complete' ? 'answer' : 'incomplete');
                assert.equal(calls.length - before, 1);
                console.log('Chrome service', name, mode, 'upstream=1');
            }
        }
        for (const [name, mode, reply] of invalid) {
            const before = calls.length;
            const file = `invalid-${name}-${mode}`;
            setFault(reply ? { reply } : mode);
            const result = await run(`badReply('${name}', '${file}')`);
            console.log('Chrome', file, 'upstream', calls.length - before, 'blocked', result.blocked, 'tools', result.tools);
            assert.equal(result.blocked, true);
            assert.equal(calls.length - before, 1);
            assert.equal(result.posts, 1);
            assert.equal(result.received + result.tools, 0);
            assert.equal(result.busy || result.ok, false);
            assert.equal(result.warned, true);
            assert.equal(result.rows, 2);
            assert.deepEqual(rows('chats/Solo/' + file), ['Hi', 'question']);
        }
        const beforeEdit = calls.length;
        assert.equal((await run("single('conflict')")).ok, false);
        assert.equal(calls.length, beforeEdit);
        assert.deepEqual(rows('chats/Solo/conflict'), ['Hi', 'edited question']);
        console.log('Chrome changed question preserved, upstream=0');
        for (const mode of ['chat-ping', 'kobold-ping', 'chat-stream', 'kobold-stream']) {
            const before = calls.length;
            setFault(mode.startsWith('chat') ? 'toolComplete' : 'native');
            const result = await run(`single('${mode}')`);
            assert.equal(result.error, 'GenerationTargetError');
            assert.equal(result.draft, 'next draft');
            assert.equal(result.busy, false);
            assert.equal(result.rows, 2);
            assert.equal(result.received + result.tools, 0);
            assert.deepEqual(rows('chats/Solo/' + mode), ['Hi', 'question']);
            assert.equal(calls.length - before, Number(mode.endsWith('stream')));
            console.log('Chrome stream reload', mode, 'upstream', calls.length - before, 'tools=0');
        }
        for (const mode of ['missing', 'swipe', 'lateSave', 'toolMissing', 'toolComplete', 'toolSplit', 'native']) {
            const before = calls.length;
            setFault(['swipe', 'lateSave'].includes(mode) ? 'missing' : mode);
            const result = await run(`single('${mode}')`);
            const disk = rows('chats/Solo/' + mode);
            console.log('Chrome', mode, result, 'upstream', calls.length - before, 'rows', disk.length);
            const tool = mode === 'toolComplete' || mode === 'toolSplit';
            assert.equal(result.posts, tool ? 2 : 1);
            assert.equal(calls.length - before, result.posts);
            assert.equal(result.tools, tool ? 1 : 0);
            assert.equal(result.ok, tool || mode === 'native');
            if (result.ok) assert.equal(disk.at(-1), 'answer');
            else {
                assert.equal(result.received, 0);
                if (mode === 'lateSave') {
                    const last = fs.readFileSync('data/default-user/chats/Solo/lateSave.jsonl', 'utf8').trim().split('\n').at(-1);
                    assert.equal(JSON.parse(last).extra.generation_incomplete, true);
                } else assert.deepEqual(disk, ['Hi', 'question']);
            }
        }
        for (const mode of ['draftAuto', 'draftManual']) {
            const before = calls.length;
            setFault('complete');
            const result = await run(`group('${mode}')`);
            const disk = rows('group chats/group-' + mode);
            console.log('Chrome draft', mode, result, 'calls', calls.length - before);
            assert.equal(calls.length - before, 2);
            assert.deepEqual(result.before, mode === 'draftManual' ? ['group question', 'draft during save'] : ['', 'draft member 1']);
            assert.equal(result.draft, 'draft member 2');
            assert.equal(result.saved, mode === 'draftManual');
            assert.deepEqual(result.rows, disk);
            assert.deepEqual(disk.slice(2), mode === 'draftManual' ? ['group question', 'answer', 'answer'] : ['answer', 'answer']);
        }
        for (const mode of [...invalidStreams, 'jsonEmpty', 'jsonInvalid', 'jsonReset', 'reset', 'timeout', 'truncate', 'missing', 'complete']) {
            const before = calls.length;
            setFault(mode === 'jsonEmpty' ? { reply: {} } : mode === 'jsonInvalid' ? { reply: { choices: [{}] } } : mode === 'jsonReset' ? 'reset' : mode);
            const result = await run(`group('${mode}')`);
            const disk = rows('group chats/group-' + mode);
            console.log('Chrome group', mode, result, 'upstream', calls.length - before, 'rows', disk.length);
            const count = mode === 'complete' ? 2 : 1;
            assert.equal(calls.length - before, count);
            assert.equal(result.posts, count);
            assert.equal(result.drafted, count);
            assert.equal(result.done, 1);
            assert.equal(result.enabled, false);
            assert.equal(result.tools, 0);
            if (count === 2) assert.deepEqual(disk.slice(-3), ['group question', 'answer', 'answer']);
            else {
                assert.equal(result.warned, true);
                assert.equal(result.received, 0);
                assert.ok(!disk.includes('answer'));
            }
        }
    });
}
