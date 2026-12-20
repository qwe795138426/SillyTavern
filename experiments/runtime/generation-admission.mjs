// Disposable full-server fixture only, via generation-routes.sh --admission.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withChrome } from './generation-browser.mjs';

export function installSaveFaults() {
    assert.equal(process.cwd(), '/work/app');
    const path = 'src/endpoints/chats.js';
    const anchor = 'export const router = express.Router();';
    const source = fs.readFileSync(path, 'utf8');
    assert.ok(source.includes(anchor));
    fs.writeFileSync(path, source.replace(anchor, anchor + `
router.post(['/save', '/group/save'], (req, res, next) => {
    const fault = req.get('X-Test-Save');
    if (fault === 'server') return res.status(500).json({ error: 'test' });
    if (fault === 'timeout') return;
    if (fault === 'conflict') {
        if (req.path === '/group/save') return res.status(409).json({ error: 'version_conflict' });
        req.body.version = 'stale';
    }
    if (fault === 'integrity') req.body.chat[0].chat_metadata.integrity = 'stale';
    if (fault === 'lost') res.send = () => res.destroy();
    next();
});`));
    // Keep the actual AbortSignal and hung HTTP response, shorten only the test deadline.
    const client = fs.readFileSync('public/script.js', 'utf8');
    assert.ok(client.includes('beforeGeneration ? AbortSignal.timeout(30000)'));
    fs.writeFileSync('public/script.js', client.replace('beforeGeneration ? AbortSignal.timeout(30000)', 'beforeGeneration ? AbortSignal.timeout(450)'));
}

async function setup(api) {
    const host = await import('/script.js');
    const groups = await import('/scripts/group-chats.js');
    const { accountStorage } = await import('/scripts/util/AccountStorage.js');
    const { kai_settings } = await import('/scripts/kai-settings.js');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 160 && !window.TavernHelper?.generateRaw; i++) await sleep(50);
    const scripts = [...document.scripts].filter(x => x.type === 'module' && /third-party|advanced-preset/.test(x.src));
    for (const script of scripts) await import(script.src);
    const add = (name, chat) => host.characters.push({ name, avatar: name + '.png', chat, description: '', personality: '', scenario: '', mes_example: '', first_mes: 'Hi', data: { name, extensions: {} } });
    add('First', 'one');
    add('Second', 'two');
    const input = document.getElementById('send_textarea');
    const original = window.fetch;
    const { power_user } = await import('/scripts/power-user.js');
    let active, stats;
    window.fetch = async (url, options) => {
        if (active && String(url).endsWith('/generate')) {
            stats.generate++;
            if (stats.generate > 1) {
                power_user.auto_continue.enabled = false;
                power_user.auto_swipe = false;
            }
        }
        if (active && /^\/api\/chats\/(group\/)?save$/.test(String(url))) {
            const fault = stats.result && !stats.generate ? '' : active;
            if (fault === 'lost') input.value = 'next draft';
            const attempt = stats.saves.length;
            stats.saves.push('lost');
            try {
                const response = await original(url, { ...options, headers: { ...options.headers, 'X-Test-Save': fault } });
                stats.saves[attempt] = response.status;
                return response;
            } catch (error) {
                stats.saves[attempt] = error.name;
                throw error;
            }
        }
        return original(url, options);
    };
    host.eventSource.on(host.event_types.MESSAGE_SENT, () => { if (active) stats.sent++; });
    host.eventSource.on(host.event_types.GROUP_MEMBER_DRAFTED, () => { if (active) stats.drafted++; });
    window.testSave = async (group, mode, result = '') => {
        const file = (group ? 'multi-' : 'solo-') + result + mode;
        if (group) {
            const target = await (await fetch('/api/groups/create', { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify({ name: file, members: ['First.png', 'Second.png'], disabled_members: [], activation_strategy: 1, generation_mode: 0, chats: [file], chat_id: file }) })).json();
            target.auto_mode_delay = 0.25;
            groups.groups.push(target);
            if (!await groups.openGroupById(target.id)) throw Error('group load');
        } else {
            groups.resetSelectedGroup();
            add('Solo', file);
            host.setCharacterId(host.characters.length - 1);
            await host.getChat();
        }
        accountStorage.setItem('background_generation', String(result === 'bgstreamtool'));
        host.changeMainAPI('kobold');
        Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
        host.setOnlineStatus('fixture');
        await sleep(150);
        toastr.remove();
        const auto = document.getElementById('rm_group_automode');
        if (group) {
            auto.checked = true;
            auto.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (result) {
            tools = 0;
            host.changeMainAPI('openai');
            Object.assign(oai_settings, { chat_completion_source: 'custom', custom_url: api, custom_model: result.includes('tool') ? 'fixture-tool' : 'test', stream_openai: result.includes('stream'), function_calling: true });
            Object.assign(power_user.auto_continue, { enabled: result === 'reply', allow_chat_completions: true, target_length: 500 });
            Object.assign(power_user, { auto_swipe: result === 'stream', auto_swipe_minimum_length: 100 });
            host.setOnlineStatus('fixture');
        }
        stats = { generate: 0, saves: [], sent: 0, drafted: 0, result };
        active = mode;
        input.value = 'draft-' + file;
        stats.error = await host.Generate('normal').then(() => 'resolved', e => e.name);
        await sleep(850);
        stats.input = input.value;
        stats.busy = host.isGenerating();
        stats.auto = auto.checked;
        stats.tools = tools;
        stats.local = host.chat.at(-1)?.extra?.tool_invocations?.[0]?.result ?? host.chat.at(-1)?.mes;
        power_user.auto_swipe = power_user.auto_continue.enabled = false;
        const toast = [...document.querySelectorAll('.toast')].find(el => el.textContent.includes(result ? '下载本地结果' : '未请求模型'));
        const click = HTMLAnchorElement.prototype.click;
        let draft;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download === (result ? 'generation-result.json' : 'draft.txt')) draft = fetch(this.href).then(r => r.text());
        };
        try { toast?.click(); stats.download = await draft; } finally { HTMLAnchorElement.prototype.click = click; }
        if (mode === 'success') {
            active = null;
            stats.swipes = host.chat.at(-1).swipes?.length;
            return stats;
        }
        if (result && !stats.download) return stats;
        if (group) {
            const previous = JSON.stringify(host.chat);
            const draft = input.value;
            await groups.regenerateGroup().catch(() => {});
            if (previous !== JSON.stringify(host.chat) || draft !== input.value) throw Error('regenerate changed unconfirmed chat or draft');
        }
        stats.blocked = await host.Generate('normal').then(() => false, () => true);
        if (await host.saveChatConditional() !== false) throw Error('unconfirmed save was retried');
        active = null;
        input.value = '';
        return stats;
    };
    window.switchAfterSave = async () => {
        add('Source', 'source');
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        host.eventSource.once(host.event_types.MESSAGE_SENT, async () => {
            add('Target', 'target');
            host.setCharacterId(host.characters.length - 1);
            await host.getChat();
            input.value = 'target draft';
        });
        input.value = 'source question';
        const error = await host.Generate('normal').then(() => 'resolved', e => e.name);
        return { error, input: input.value, rows: host.chat.map(row => row.mes) };
    };
    const { oai_settings } = await import('/scripts/openai.js');
    const { ToolManager } = await import('/scripts/tool-calling.js');
    let tools = 0;
    ToolManager.registerFunctionTool({ name: 'demo_test', displayName: 'Test', description: 'test', parameters: { type: 'object', properties: {} }, action: () => { tools++; return 'ok'; } });
    window.startRace = async (file, stage, group, back, tool) => {
        let target, sourceId;
        const other = file + '-other';
        const load = async name => {
            if (group && (back || name === file)) {
                target.chat_id = name;
                await groups.getGroupChat(target.id);
            } else {
                groups.resetSelectedGroup();
                if (name === file && sourceId !== undefined) {
                    host.setCharacterId(sourceId);
                } else {
                    add('Race', name);
                    host.setCharacterId(host.characters.length - 1);
                    if (name === file) sourceId = host.this_chid;
                }
                await host.getChat();
            }
        };
        if (group) {
            target = await (await fetch('/api/groups/create', { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify({ name: file, members: ['First.png', 'Second.png'], disabled_members: [], activation_strategy: 1, generation_mode: 0, chats: [file, other], chat_id: file }) })).json();
            groups.groups.push(target);
            if (!await groups.openGroupById(target.id)) throw Error('race group load');
        } else await load(file);
        host.changeMainAPI('openai');
        Object.assign(oai_settings, { chat_completion_source: 'custom', custom_url: api, custom_model: tool ? 'fixture-tool' : 'test', stream_openai: false, function_calling: true });
        host.setOnlineStatus('fixture');
        accountStorage.setItem('background_generation', String(stage.startsWith('background')));
        tools = 0;
        toastr.remove();
        let switched = false, waiting = false, received = 0;
        const switchChat = window.switchRace = async () => {
            await sleep(20);
            await load(other);
            if (back) await load(file);
            input.value = 'new draft';
            switched = true;
        };
        const pageFetch = window.fetch;
        window.fetch = async (url, init) => {
            if (String(url).endsWith('/generate')) waiting = true;
            const response = await pageFetch(url, init);
            if (stage.endsWith('ping') && waiting && !switched && String(url).endsWith('api/ping')) {
                waiting = false;
                await switchChat();
            }
            return response;
        };
        if (stage === 'settings') host.eventSource.once(host.event_types.CHAT_COMPLETION_SETTINGS_READY, switchChat);
        const onReceived = () => { if (switched) received++; };
        host.eventSource.on(host.event_types.MESSAGE_RECEIVED, onReceived);
        input.value = 'race question';
        window.raceResult = host.Generate('normal').then(() => 'resolved', e => e.name).then(async error => {
            window.fetch = pageFetch;
            host.eventSource.removeListener(host.event_types.MESSAGE_RECEIVED, onReceived);
            await sleep(100);
            const toast = [...document.querySelectorAll('.toast')].find(el => el.textContent.includes('聊天已切换') && el.textContent.includes('下载'));
            const click = HTMLAnchorElement.prototype.click;
            let draft;
            HTMLAnchorElement.prototype.click = function () {
                if (this.download === 'draft.txt') draft = fetch(this.href).then(r => r.text());
            };
            try { toast?.click(); } finally { HTMLAnchorElement.prototype.click = click; }
            return { switched, error, tools, received, busy: host.isGenerating(), input: input.value, draft: await draft, rows: host.chat.map(row => row.mes), file: host.getCurrentChatId() };
        });
        return true;
    };
    window.detachConflict = async () => {
        groups.resetSelectedGroup();
        add('Solo', 'detach-conflict');
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        accountStorage.setItem('background_generation', 'true');
        host.changeMainAPI('kobold');
        Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
        host.setOnlineStatus('fixture');
        const ownsLoad = host.captureChatSession('load');
        const pageFetch = window.fetch;
        let target, saveStatus, sent = 0;
        const onSent = () => { sent++; };
        host.eventSource.on(host.event_types.MESSAGE_SENT, onSent);
        window.fetch = async (url, options) => {
            if (String(url).endsWith('/generate')) {
                if (!ownsLoad() || host.hasUnconfirmedGeneration() || sent !== 1) throw Error('stale or unconfirmed detached input');
                target = JSON.parse(decodeURIComponent(options.headers['X-ST-Background']));
            }
            if (target && !saveStatus && String(url) === '/api/chats/save') {
                const task = async action => (await pageFetch('/api/background-generation', { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify({ action, ...target }) })).json();
                await task('detach');
                for (let i = 0; i < 100 && (await task('status')).state !== 'saved'; i++) await sleep(10);
                if ((await task('status')).state !== 'saved') throw Error('background did not commit');
                input.value = 'new draft';
                const late = await pageFetch(url, options);
                saveStatus = late.status;
                return late;
            }
            return pageFetch(url, options);
        };
        try {
            input.value = 'detached question';
            const outcome = await host.Generate('normal').then(() => 'resolved', e => e.name);
            return { outcome, saveStatus, draft: input.value, sent, file: target?.file };
        } finally {
            host.eventSource.removeListener(host.event_types.MESSAGE_SENT, onSent);
            window.fetch = pageFetch;
        }
    };
    // Reproduce the prompt manager's OpenAI → Kobold preview crossing a save
    // deterministically, without delaying or retrying the real detached turn.
    window.previewDuringSave = async () => {
        groups.resetSelectedGroup();
        host.changeMainAPI('kobold');
        add('Preview', 'preview');
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        const ownsLoad = host.captureChatSession('load');
        const pageFetch = window.fetch;
        const results = [];
        try {
            for (const edit of [false, true]) {
                const saves = [];
                window.fetch = async (url, options) => {
                    const response = await pageFetch(url, options);
                    if (String(url) === '/api/chats/save') {
                        saves.push(response.status);
                        if (saves.length > 1) return response;
                        host.changeMainAPI('openai');
                        const preview = host.Generate('normal', {}, true);
                        host.changeMainAPI('kobold');
                        await preview;
                        if (edit) host.chat_metadata.note = 'local edit';
                    }
                    return response;
                };
                const accepted = await host.saveChatConditional({ beforeGeneration: true, throwOnFailure: true }) !== false;
                results.push({ saves, accepted, sameLoad: ownsLoad(), confirmed: host.captureChatSession('confirmed')(),
                    note: host.chat_metadata.note, context: host.chat_metadata.lastInContextMessageId, timed: host.chat_metadata.timedWorldInfo });
            }
        } finally {
            window.fetch = pageFetch;
        }
        return results;
    };
    window.recover = async () => {
        add('Solo', 'solo-lost');
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        accountStorage.setItem('background_generation', 'false');
        host.changeMainAPI('kobold');
        Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
        host.setOnlineStatus('fixture');
        input.value = 'new question';
        await host.Generate('normal');
        return host.chat.map(message => message.mes);
    };
    return scripts.length;
}

export async function admission(base, api, calls, setFault) {
    const start = calls.length;
    await withChrome(base, async run => {
        assert.equal(await run(`(${setup})(${JSON.stringify(api)})`), 4);
        const snapshots = [];
        for (const group of [false, true]) {
            for (const [mode, expected] of Object.entries({ server: 500, timeout: 'TimeoutError', lost: 'TypeError', conflict: 409, ...(group ? { integrity: 400 } : {}) })) {
                const file = (group ? 'multi-' : 'solo-') + mode;
                const stats = await run(`testSave(${group}, '${mode}')`);
                const path = 'data/default-user/' + (group ? 'group chats/' : 'chats/Solo/') + file + '.jsonl';
                const disk = fs.readFileSync(path, 'utf8');
                const rows = disk.trim().split('\n').slice(1).map(line => JSON.parse(line));
                const count = rows.filter(row => row.is_user).length;
                console.log(file, stats.saves, stats.error, 'model', calls.length - start, 'user rows', count);
                assert.deepEqual(stats.saves, [expected]);
                assert.equal(stats.error, 'UserMessageSaveError');
                assert.equal(stats.download, 'draft-' + file);
                assert.equal(stats.input, mode === 'lost' ? 'next draft' : 'draft-' + file);
                assert.equal(stats.blocked, true);
                assert.equal(stats.busy || stats.auto, false);
                assert.equal(stats.drafted, Number(group));
                assert.equal(stats.generate + stats.sent, 0);
                assert.equal(calls.length, start);
                assert.equal(count, Number(mode === 'lost'));
                if (count) assert.equal(rows.at(-1).mes, 'draft-' + file);
                snapshots.push({ path, disk, file, group, count });
            }
        }
        for (const kind of ['tool', 'streamtool', 'bgstreamtool', 'reply', 'stream', 'group', 'groupstream']) {
            const group = kind.startsWith('group');
            for (const [mode, expected] of Object.entries({ server: 500, timeout: 'TimeoutError', lost: 'TypeError', conflict: 409 })) {
                const file = (group ? 'multi-' : 'solo-') + kind + mode;
                const before = calls.length;
                const stats = await run(`testSave(${group}, '${mode}', '${kind}')`);
                const path = 'data/default-user/' + (group ? 'group chats/' : 'chats/Solo/') + file + '.jsonl';
                const disk = fs.readFileSync(path, 'utf8');
                const rows = disk.trim().split('\n').slice(1).map(line => JSON.parse(line));
                const tool = kind.includes('tool');
                console.log(file, stats.saves, stats.error, 'model', calls.length - before, 'tools', stats.tools, 'rows', rows.length);
                assert.equal(calls.length - before, 1);
                assert.equal(stats.error, 'GenerationSaveError');
                assert.deepEqual(stats.saves, [200, expected]);
                assert.equal(stats.generate, 1);
                assert.equal(stats.tools, Number(tool));
                assert.equal(stats.drafted, Number(group));
                assert.equal(stats.sent, 1);
                assert.equal(stats.busy || stats.auto, false);
                assert.equal(stats.input, mode === 'lost' ? 'next draft' : '');
                assert.equal(stats.blocked, true);
                const value = row => tool ? row.extra.tool_invocations[0].result : row.mes;
                assert.equal(stats.local, tool ? 'ok' : 'answer');
                assert.equal(value(JSON.parse(stats.download)), stats.local);
                assert.equal(rows.length, (group ? 3 : 2) + Number(mode === 'lost'));
                if (mode === 'lost') assert.equal(value(rows.at(-1)), stats.local);
                assert.equal(rows.filter(row => row.is_user).length, 1);
                snapshots.push({ path, disk, file, group, count: 1 });
            }
        }
        for (const kind of ['reply', 'stream']) {
            const before = calls.length;
            const stats = await run(`testSave(false, 'success', '${kind}')`);
            const path = `data/default-user/chats/Solo/solo-${kind}success.jsonl`;
            const rows = fs.readFileSync(path, 'utf8').trim().split('\n').slice(1).map(line => JSON.parse(line));
            console.log('confirmed', kind, 'upstream', calls.length - before, 'saves', stats.saves, 'swipes', stats.swipes, 'rows', rows.length);
            assert.equal(calls.length - before, 2);
            assert.equal(stats.busy, false);
            assert.ok(stats.saves.length >= 3 && stats.saves.every(code => code === 200));
            assert.equal(rows.length, 3);
            if (kind === 'stream') assert.deepEqual(rows.at(-1).swipes, ['answer', 'answer']);
            else assert.match(rows.at(-1).mes, /answer\s*answer/);
        }
        const beforeDetach = calls.length;
        const detached = await run('detachConflict()');
        const detachedPath = 'data/default-user/chats/Solo/detach-conflict.jsonl';
        const detachedDisk = fs.readFileSync(detachedPath, 'utf8');
        console.log('late foreground after detached commit', detached, 'upstream', calls.length - beforeDetach);
        assert.equal(detached.saveStatus, 409);
        assert.equal(detached.outcome, 'GenerationSaveError');
        assert.equal(detached.draft, 'new draft');
        assert.equal(detached.sent, 1);
        assert.equal(detached.file, 'detach-conflict');
        assert.equal(calls.length - beforeDetach, 1);
        assert.deepEqual(detachedDisk.trim().split('\n').slice(1).map(line => JSON.parse(line).mes), ['Hi', 'detached question', 'answer']);
        snapshots.push({ path: detachedPath, disk: detachedDisk, file: 'detach-conflict', group: false, count: 1 });
        const beforeReload = calls.length;
        await run('location.reload(); true');
        for (let i = 0; i < 200; i++) {
            await new Promise(resolve => setTimeout(resolve, 70));
            if (await run('!window.testSave && !!window.TavernHelper?.generateRaw && !document.querySelector(".splash-screen")').catch(() => false)) break;
        }
        for (const { path, disk, file, group, count } of snapshots) {
            assert.equal(fs.readFileSync(path, 'utf8'), disk);
            const body = group ? { id: file } : { file_name: file, avatar_url: 'Solo.png' };
            const reread = await run(`(async () => {
                const host = await import('/script.js');
                const r = await fetch('/api/chats/${group ? 'group/' : ''}get', { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify(${JSON.stringify(body)}) });
                return (await r.json()).filter(row => row.is_user).length;
            })()`);
            assert.equal(reread, count);
        }
        assert.equal(calls.length, beforeReload);
        console.log('reload:', snapshots.length, 'files unchanged, lost ACKs persisted once each');
        assert.equal(await run(`(${setup})(${JSON.stringify(api)})`), 4);
        const expected = ['Hi', 'draft-solo-lost', 'new question', 'answer'];
        assert.deepEqual(await run('recover()'), expected);
        assert.deepEqual(fs.readFileSync('data/default-user/chats/Solo/solo-lost.jsonl', 'utf8').trim().split('\n').slice(1).map(line => JSON.parse(line).mes), expected);
        assert.equal(calls.length, beforeReload + 1);
        console.log('reopened lost ACK, distinct new question saved and answered once');
        const switched = await run('switchAfterSave()');
        console.log('switch during MESSAGE_SENT', switched.error, 'model', calls.length - beforeReload - 1);
        assert.equal(calls.length, beforeReload + 1);
        assert.deepEqual(switched, { error: 'UserMessageSaveError', input: 'target draft', rows: ['Hi'] });
        for (const [name, messages] of [['Source', ['Hi', 'source question']], ['Target', ['Hi']]]) {
            const disk = fs.readFileSync(`data/default-user/chats/${name}/${name.toLowerCase()}.jsonl`, 'utf8');
            assert.deepEqual(disk.trim().split('\n').slice(1).map(line => JSON.parse(line).mes), messages);
        }
        for (const group of [false, true]) {
            const stages = ['settings', 'ping', 'flight'];
            if (!group) stages.push('background-ping', 'background-flight');
            for (const stage of stages) {
                for (const back of [false, true]) {
                    if (stage === 'background-flight' && back) continue; // A reloaded owner can legitimately synchronize the paid reply.
                    const file = ['race', group ? 'group' : 'solo', stage, back ? 'back' : 'away'].join('-');
                    const before = calls.length;
                    const flight = stage.endsWith('flight');
                    let release;
                    if (flight) setFault({ hold: new Promise(resolve => { release = resolve; }) });
                    try {
                        await run(`startRace('${file}', '${stage}', ${group}, ${back}, ${flight && back})`);
                        if (flight) {
                            for (let i = 0; i < 150 && calls.length === before; i++) await new Promise(resolve => setTimeout(resolve, 40));
                            assert.equal(calls.length - before, 1);
                            await run('switchRace()');
                        }
                    } finally {
                        release?.();
                        setFault(undefined);
                    }
                    const result = await run('raceResult');
                    console.log(file, 'model', calls.length - before, 'tools', result.tools, 'late events', result.received, result.error);
                    assert.equal(calls.length - before, Number(flight));
                    const source = [...(group ? ['Hi', 'Hi'] : ['Hi']), 'race question'];
                    const other = group && back ? ['Hi', 'Hi'] : ['Hi'];
                    assert.deepEqual(result, { switched: true, error: 'GenerationTargetError', tools: 0, received: 0, busy: false, input: 'new draft', draft: 'race question', rows: back ? source : other, file: back ? file : file + '-other' });
                    const rows = (multi, id) => fs.readFileSync(`data/default-user/${multi ? 'group chats' : 'chats/Race'}/${id}.jsonl`, 'utf8').trim().split('\n').slice(1).map(line => JSON.parse(line).mes);
                    if (stage === 'background-flight') {
                        for (let i = 0; i < 100 && rows(group, file).length === source.length; i++) await new Promise(resolve => setTimeout(resolve, 30));
                        source.push('answer');
                        assert.equal(calls.length - before, 1);
                    }
                    assert.deepEqual(rows(group, file), source);
                    assert.deepEqual(rows(group && back, file + '-other'), other);
                }
            }
        }
        const beforePreview = calls.length;
        const preview = await run('previewDuringSave()');
        console.log('preview during save', preview, 'upstream', calls.length - beforePreview);
        assert.deepEqual(preview, [
            { saves: [200], accepted: true, sameLoad: true, confirmed: true },
            { saves: [200], accepted: false, sameLoad: true, confirmed: false, note: 'local edit' },
        ]);
        assert.equal(calls.length, beforePreview);
        const header = fs.readFileSync('data/default-user/chats/Preview/preview.jsonl', 'utf8').split('\n')[0];
        assert.equal(JSON.parse(header).chat_metadata.note, undefined);
    });
}
