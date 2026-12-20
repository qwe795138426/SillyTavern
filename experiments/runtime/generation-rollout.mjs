// Run only inside the disposable, loopback-only generation-routes.sh namespace.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import yaml from 'yaml';
import { withChrome } from './generation-browser.mjs';

assert.equal(process.cwd(), '/work/app');
const root = '/work/app/data';
const marker = root + '/.generation-maintenance';
const readRows = () => fs.readFileSync(root + '/default-user/chats/Demo/rollout.jsonl', 'utf8').trim().split('\n').map(row => JSON.parse(row));
const disk = () => readRows().slice(1).map(row => row.mes);
async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
}
let fault, release;
const calls = [];
const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (fault === 'probe-pause' && req.url.startsWith('/openai/models')) fs.mkdirSync(marker);
    if (req.method !== 'POST') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"result":"fixture","data":[{"id":"loopback"}]}');
    const body = JSON.parse(raw);
    calls.push(req.url);
    if (fault === 'hold') await new Promise(resolve => { release = resolve; });
    if (fault === 'probe-redirect' && req.url !== '/duplicate') return res.writeHead(307, { Location: '/duplicate' }).end();
    if (fault === 'reset') return res.destroy();
    const reply = body.messages ? { choices: [{ index: 0, message: { role: 'assistant', content: 'answer' } }] } : { results: [{ text: 'answer' }] };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
});
const api = `http://127.0.0.1:${await listen(model)}`;
const reservation = http.createServer();
const port = await listen(reservation);
reservation.close();
const base = `http://127.0.0.1:${port}`;
const config = yaml.parse(fs.readFileSync('default/config.yaml', 'utf8'));
Object.assign(config, { port, dataRoot: root, listen: false, enableServerPlugins: false, enableServerPluginsAutoUpdate: false, enableDownloadableTokenizers: false, whitelistDockerHosts: false });
config.protocol.ipv6 = config.browserLaunch.enabled = config.extensions.autoUpdate = config.extensions.models.autoDownload = false;
const index = 'default/content/index.json';
fs.writeFileSync(index, JSON.stringify(JSON.parse(fs.readFileSync(index)).filter(item => fs.existsSync(`default/content/${item.filename}`))));
fs.symlinkSync('/work/app/default', '/work/old/default');
let child;
async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await once(child, 'exit');
    clearTimeout(timer);
}
async function start(version) {
    await stop();
    const cwd = version === 'old' ? '/work/old' : '/work/app';
    fs.writeFileSync(`${cwd}/config.yaml`, yaml.stringify(config));
    child = spawn(process.execPath, ['server.js', '--dataRoot', root], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-1600); });
    for (let i = 0; i < 400 && child.exitCode === null; i++) {
        const response = await fetch(base + '/csrf-token').catch(() => null);
        if (response?.ok) {
            assert.equal(Boolean((await response.json()).generationProtocol), version === 'new');
            return;
        }
        await wait(100);
    }
    throw Error('Isolated server failed ' + log);
}

async function setup(api) {
    const host = await import('/script.js');
    const { kai_settings } = await import('/scripts/kai-settings.js');
    const { accountStorage } = await import('/scripts/util/AccountStorage.js');
    host.characters.push({ name: 'Demo', avatar: 'Demo.png', chat: 'rollout', description: '', personality: '', scenario: '', mes_example: '', first_mes: 'Hi', data: { name: 'Demo', extensions: {} } });
    host.setCharacterId(host.characters.length - 1);
    await host.getChat();
    host.changeMainAPI('kobold');
    Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'gui' });
    host.setOnlineStatus('fixture');
    accountStorage.setItem('background_generation', 'false');
    const box = document.getElementById('send_textarea');
    const send = async text => {
        box.value = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        window.sendFailure = undefined;
        try { await host.Generate('normal'); } catch (error) {
            window.sendFailure = [error.name, error.error?.message ?? error.message, error.cause?.code];
            return false;
        }
        return true;
    };
    const plugin = () => window.TavernHelper.generateRaw({ user_input: 'P', ordered_prompts: ['user_input'], should_stream: false,
        custom_api: { apiurl: api, key: 'synthetic', model: 'fixture', source: 'custom' } });
    const status = async (kind = 'url') => {
        const url = '/api/backends/chat-completions/status';
        const headers = window.SillyTavern.getContext().getRequestHeaders();
        const body = JSON.stringify({ chat_completion_source: 'azure_openai', azure_base_url: api, azure_deployment_name: 'demo', azure_api_version: 'fixture' });
        const init = { method: 'POST', headers, body };
        try {
            if (kind === 'gzip') {
                const stream = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'));
                const compressed = await new Response(stream).arrayBuffer();
                return (await fetch(url, { ...init, headers: { ...headers, 'Content-Encoding': 'gzip' }, body: compressed })).status;
            }
            if (kind === 'iframe') {
                // Plugins may hand a Request constructed in another realm to the host.
                const frame = document.body.appendChild(document.createElement('iframe'));
                try {
                    const probe = new frame.contentWindow.Request(new URL(url, location.href), init);
                    return (await window.fetch(probe)).status;
                } finally {
                    frame.remove();
                }
            }
            const result = kind === 'native' ? await host.fetchGeneration(url, init)
                : kind === 'request' ? await fetch(new Request(url, init))
                    : kind === 'override' ? await fetch(new Request(url, { ...init, body: '{}' }), { body })
                        : await fetch(url, init);
            return result.status;
        } catch (error) {
            if (error.message !== 'Generation unavailable') throw error;
            return 'blocked';
        }
    };
    const list = () => window.TavernHelper.getModelList({ apiurl: api, key: 'synthetic' });
    const state = async () => {
        const r = await fetch('/api/ping?extend=1', { method: 'POST', headers: host.getRequestHeaders() });
        return ['State', 'Requests', 'Jobs'].map(k => r.headers.get('X-ST-Generation-' + k));
    };
    const events = [];
    const original = window.fetch;
    let disconnect;
    const detachNext = () => { disconnect = new AbortController(); };
    window.fetch = async (url, options) => {
        if (disconnect && String(url).endsWith('/generate')) {
            options = { ...options, signal: disconnect.signal };
            if (window.raceSave) {
                // An extension commits metadata after header construction, before the final ping.
                host.chat_metadata.handoff_probe = 'preserved';
                const committed = new Promise(resolve => { window.onDisk = resolve; });
                window.saved = host.saveChat();
                await Promise.race([committed, window.saved.then(() => { throw Error('Missing handoff save response'); })]);
            }
        }
        // Match the request at entry. An earlier debounced save might finish
        // after the probe was installed. Never let that response unlock it.
        const handoff = window.onDisk && String(url) === '/api/chats/save'
            && typeof options.body === 'string' && JSON.parse(options.body).chat?.[0]?.chat_metadata?.handoff_probe === 'preserved'
            && window.onDisk;
        const result = await original(url, options);
        if (window.holdReceipt && String(url) === '/api/chats/save') {
            window.receipts++;
            await new Promise(resolve => { window.releaseReceipt = resolve; });
        }
        if (handoff && window.onDisk === handoff && result.ok) {
            handoff();
            window.onDisk = null;
            await new Promise(resolve => setTimeout(resolve, 180));
        }
        if (String(url).endsWith('/generate') || String(url).endsWith('/save')) events.push([String(url), result.status]);
        return result;
    };
    window.demo = { host, box, send, plugin, events, state, status, list, rows: () => host.chat.map(m => m.mes),
        enableBackground: () => { accountStorage.setItem('background_generation', 'true'); detachNext(); },
        disconnect: () => disconnect.abort() };
    const scripts = [...document.scripts].filter(x => x.type === 'module').map(x => x.src).filter(x => /third-party|advanced-preset/.test(x));
    for (const url of scripts) await import(url);
    return { modern: !!host.getChatVersion, rows: window.demo.rows(), helper: typeof window.TavernHelper?.generateRaw,
        scripts: scripts.map(x => new URL(x).pathname) };
}
async function exercise(run) {
    async function load(modern, reload = true) {
        if (reload) {
            await run('demo.box.value=""; location.reload(); true');
            await wait(350);
        }
        for (let i = 0; i < 180; i++) {
            if (await run('document.readyState === "complete" && !window.demo && !document.querySelector(".splash-screen") && typeof window.TavernHelper?.generateRaw === "function"').catch(() => false)) break;
            await wait(80);
        }
        const info = await run(`(${setup})(${JSON.stringify(api)})`);
        console.log('page', info.modern, 'rows', info.rows.length, info.helper, info.scripts);
        assert.equal(info.modern, modern);
        assert.equal(info.helper, 'function');
        for (const name of ['JS-Slash-Runner', 'ST-Prompt-Template', 'Anima-Memory-System', 'advanced-preset']) assert.ok(info.scripts.some(x => x.includes(name)), name);
        assert.deepEqual(info.rows, disk());
    }
    const check = async (label, expression, count) => {
        const n = calls.length;
        await run('demo.events.length=0');
        const result = await run(`Promise.race([(${expression}),new Promise(resolve => setTimeout(() => resolve({ dialogs: [...document.querySelectorAll('dialog[open]')].map(x=>x.innerText.slice(0,120)), events:demo.events.slice(-5), toasts: document.querySelector('#toast-container')?.innerText.slice(0,160) }), 7000))])`);
        if (result?.dialogs) throw Error(JSON.stringify(result));
        await wait(180);
        const events = await run('demo.events');
        const generated = events.filter(([path]) => path.endsWith('/generate')).map(([, s]) => s);
        const saves = events.filter(([path]) => path === '/api/chats/save').map(([, s]) => s);
        console.log(label, 'HTTP', generated, 'saves', saves, 'upstream', calls.length - n, 'rows', disk().length);
        assert.equal(calls.length - n, count, label);
        if (count) assert.deepEqual(generated, [200]);
        else assert.ok(generated.every(s => [409, 503].includes(s)));
        assert.ok(saves.every(s => s === 200));
        return result;
    };
    const blocked = async label => {
        assert.equal(await check(label, 'demo.send("draft")', 0), false);
        assert.equal(await run('demo.box.value'), 'draft');
    };
    const notice = term => run(`document.querySelector('#toast-container')?.textContent.includes(${JSON.stringify(term)})`);
    const probe = async (label, expected, kinds = ['url']) => {
        const before = calls.length;
        for (const kind of kinds) {
            assert.equal(await run(`demo.status('${kind}')`), expected, `${label} ${kind}`);
        }
        assert.deepEqual(await run('demo.list()'), ['loopback']);
        assert.equal(calls.length - before, expected === 200 ? kinds.length : 0);
        assert.ok(calls.slice(before).every(path => path.startsWith('/openai/deployments/demo/chat/completions')));
        console.log('Azure', label, kinds, expected, 'upstream', calls.length - before, 'helper model list OK');
    };
    await load(false, false);
    assert.equal(await run(`fetch('/api/secrets/write', { method: 'POST', headers: demo.host.getRequestHeaders(), body: JSON.stringify({ key: 'api_key_azure_openai', value: 'synthetic' }) }).then(r => r.status)`), 200);
    await probe('old/old', 200);
    assert.equal(await check('old/old', 'demo.send("one")', 1), true);
    assert.deepEqual(disk(), ['Hi', 'one', 'answer']);
    await start('new');
    await blocked('old/new');
    await probe('old/new', 409);
    assert.equal(await check('old plugin/new', 'demo.plugin().then(()=>true,()=>false)', 0), false);
    assert.deepEqual(disk(), ['Hi', 'one', 'answer']);
    await load(true);
    const kinds = ['url', 'request', 'override', 'native', 'iframe', 'gzip'];
    await probe('new/new', 200, kinds);
    const preflight = calls.length;
    fault = 'probe-redirect';
    const redirected = await run('demo.status()');
    const redirectCount = calls.length - preflight;
    fault = 'probe-pause';
    const paused = await run('demo.status()');
    const pauseCount = calls.length - preflight - redirectCount;
    console.log('Azure 307 and maintenance after GET:', { redirected, redirectCount, paused, pauseCount });
    assert.deepEqual([redirected, redirectCount, paused, pauseCount], [500, 1, 503, 0]);
    fs.rmdirSync(marker);
    fault = null;
    assert.equal(await check('new plugin/new', 'demo.plugin()', 1), 'answer');
    await run(`demo.host.eventSource.once(demo.host.event_types.GENERATE_AFTER_DATA, async () => {
        demo.host.chat_metadata.pre_dispatch = 'saved';
        const row = demo.host.chat.at(-1);
        row.variables = [{ test: 'retained' }];
        row.variables_initialized = [true];
        window.preDispatchSaved = await demo.host.saveChat();
    }); true`);
    assert.equal(await check('new/new: plugin save before headers', 'demo.send("two")', 1), true);
    assert.equal(await run('window.preDispatchSaved'), true);
    assert.equal(readRows()[0].chat_metadata.pre_dispatch, 'saved');
    assert.equal(readRows().at(-2).variables[0].test, 'retained');
    assert.deepEqual(disk(), ['Hi', 'one', 'answer', 'two', 'answer']);
    for (const mode of ['edit', 'switch', 'waiting', 'unknown']) {
        const beforeHook = calls.length;
        const firstRow = disk()[0];
        await run(`demo.host.eventSource.once(demo.host.event_types.GENERATE_AFTER_DATA, async () => {
            const mode = '${mode}';
            const host = demo.host;
            if (mode === 'edit') {
                host.chat[0].mes = 'edited in hook';
                window.editSaved = await host.saveChat();
                return;
            }
            if (mode === 'switch') {
                host.characters[host.this_chid].chat = 'elsewhere';
                await host.getChat();
                demo.box.value = 'other draft';
                return;
            }
            // Keep the real POST and guard. Shorten only the observer timers
            // while holding its HTTP 200, not the transport's AbortSignal.
            const timeout = window.setTimeout;
            window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 30000 ? 1250 : ms > 14500 && ms <= 15000 ? 250 : ms, ...args);
            window.holdReceipt = true;
            window.receipts = 0;
            host.chat_metadata.receiptProbe = mode;
            window.observed = window.SillyTavern.getContext().saveChat({ throwOnFailure: true }).then(() => 'saved', e => e.code);
            if (mode === 'unknown') await window.observed;
        }); true`);
        assert.equal(await check('prompt hook ' + mode, `demo.send('hook-${mode}')`, 0), false);
        assert.equal(disk().at(-1), `hook-${mode}`);
        assert.equal(await run('demo.host.isGenerating()'), false);
        if (mode === 'switch') {
            assert.equal(await run('demo.box.value'), 'other draft');
            assert.equal(await run('demo.host.getCurrentChatId()'), 'elsewhere');
        } else if (mode === 'edit') {
            assert.equal(await run('editSaved'), true);
            assert.equal(await run('demo.rows()[0]'), 'edited in hook');
            assert.equal(disk()[0], 'edited in hook');
        } else {
            assert.equal(await run('demo.host.isChatSaving'), true);
            assert.equal(await run('receipts'), 1);
            assert.equal(readRows()[0].chat_metadata.receiptProbe, mode);
            assert.ok(await notice(mode === 'waiting' ? '等待保存超时' : '保存结果未知'));
            if (mode === 'unknown') {
                assert.equal(await run('observed'), 'save_result_unknown');
                assert.equal(await run('demo.host.hasChatSaveConflict()'), true);
                assert.equal(await check('unknown ACK blocks resend', 'demo.send("not another request")', 0), false);
                assert.equal(await run('demo.box.value'), 'not another request');
            }
            await run('demo.host.chat[0].mes="newer edit"; window.holdReceipt=false; releaseReceipt(); true');
            assert.equal(await run('observed'), mode === 'waiting' ? 'saved' : 'save_result_unknown');
            await wait(200);
            assert.deepEqual(await run('[receipts, demo.host.isChatSaving, demo.host.hasChatSaveConflict(), demo.rows()[0]]'), [1, false, false, 'newer edit']);
            assert.equal(disk()[0], firstRow);
        }
        await load(true);
        assert.equal(calls.length, beforeHook, 'no late or replayed model request');
    }
    const beforePause = calls.length;
    fs.mkdirSync(marker);
    await blocked('maintenance');
    await probe('maintenance', 'blocked', kinds);
    assert.ok(await notice('维护中'));
    assert.equal(await run(`(async () => {
        const link = HTMLAnchorElement.prototype.click;
        let file;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download === 'draft.txt') file = fetch(this.href).then(r => r.text());
            else link.call(this);
        };
        try {
            const toast = [...document.querySelectorAll('.toast')].find(x => x.textContent.includes('维护中'));
            demo.box.value = 'changed after rejection';
            toast.click();
            return await file;
        } finally { HTMLAnchorElement.prototype.click = link; }
    })()`), 'draft');
    assert.equal(await run('demo.box.value'), 'changed after rejection');
    assert.equal(await check('maintenance plugin', 'demo.plugin().then(()=>true,()=>false)', 0), false);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    for (const endpoint of ['backends/kobold/generate', 'backends/chat-completions/generate', 'backends/text-completions/generate', 'novelai/generate', 'horde/generate-text', 'backends/chat-completions/status']) {
        const csrf = await fetch(base + '/csrf-token');
        const cookie = csrf.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
        const response = await fetch(`${base}/api/${endpoint}`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': (await csrf.json()).token, 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_completion_source: 'azure_openai', api_server: api, prompt: 'fixture' }) });
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error.code, 'generation_maintenance');
    }
    assert.equal(calls.length, beforePause);
    fs.rmdirSync(marker);
    await run(`demo.host.eventSource.once(demo.host.event_types.GENERATE_AFTER_DATA, () => new Promise(resolve => { window.releaseHook = resolve; }));
        window.preparing = demo.send('prepared'); true`);
    for (let i = 0; i < 100 && !await run('!!window.releaseHook'); i++) await wait(50);
    assert.equal(disk().at(-1), 'prepared');
    fs.mkdirSync(marker);
    assert.equal(await run('demo.box.value="new draft"; releaseHook(); preparing'), false);
    assert.equal(await run('demo.box.value'), 'new draft');
    assert.equal(calls.length, beforePause);
    assert.equal(disk().at(-1), 'prepared');
    console.log('paused in prompt hook: upstream=0 input saved, later draft intact');
    fs.rmdirSync(marker);
    fault = 'hold';
    const before = calls.length;
    await run('window.pending = demo.send("three"); true');
    for (let i = 0; i < 120 && !release; i++) await wait(50);
    assert.ok(release);
    fs.mkdirSync(marker);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '1', '0']);
    await run('demo.box.value="next draft"; true');
    release();
    assert.equal(await run('pending'), true);
    assert.equal(await run('demo.box.value'), 'next draft');
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    assert.equal(calls.length, before + 1);
    assert.deepEqual(disk().slice(-2), ['three', 'answer']);
    console.log('drain 1 -> 0, final save and next draft retained');
    fs.rmdirSync(marker);
    release = null;
    const prior = disk();
    const dispatched = calls.length;
    await run('window.raceSave=true; demo.enableBackground(); window.pending=demo.send("detached"); true');
    for (let i = 0; i < 120 && !release; i++) await wait(50);
    assert.ok(release, JSON.stringify(await run('({ events: demo.events.slice(-5), error: window.sendFailure, saved: !!window.saved, waiting: !!window.onDisk })')));
    assert.equal(await run('saved'), true);
    fs.mkdirSync(marker);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '1', '1']);
    await run('demo.disconnect(); pending');
    assert.ok(await notice('结果未知'));
    release();
    for (let i = 0; i < 120 && disk().length < prior.length + 2; i++) await wait(50);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    assert.deepEqual(disk(), [...prior, 'detached', 'answer']);
    assert.equal(readRows()[0].chat_metadata.handoff_probe, 'preserved');
    await load(true);
    assert.equal(calls.length - dispatched, 1);
    console.log('background detached during maintenance: upstream=1 saved=1 reload=1');
    fs.rmdirSync(marker);
    fault = 'reset';
    await check('lost response', 'demo.send("four")', 1);
    assert.ok(await notice('结果未知'));
    assert.equal(disk().at(-1), 'four');
    const saved = disk();
    fault = null;
    const n = calls.length;
    await load(true);
    assert.equal(calls.length, n);
    assert.deepEqual(disk(), saved);
    fs.mkdirSync(marker);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    const beforeRestart = readRows();
    await start('new');
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    fs.rmdirSync(marker);
    await blocked('expired new/new');
    await probe('expired new/new', 'blocked', kinds);
    assert.ok(await notice('版本不兼容'));
    assert.equal(await check('expired plugin/new', 'demo.plugin().then(()=>true,()=>false)', 0), false);
    assert.deepEqual(readRows(), beforeRestart);
    await load(true);
    fs.mkdirSync(marker);
    assert.deepEqual(await run('demo.state()'), ['maintenance', '0', '0']);
    const beforeRollback = readRows();
    await start('old');
    await blocked('new/old');
    await probe('new/old', 'blocked', kinds);
    assert.ok(await notice('版本不兼容'));
    assert.equal(await check('new plugin/old', 'demo.plugin().then(()=>true,()=>false)', 0), false);
    assert.equal(await run('demo.host.saveChat()'), false);
    assert.deepEqual(readRows(), beforeRollback);
    await load(false);
    assert.deepEqual(readRows(), beforeRollback);
    assert.equal(await check('rollback old/old', 'demo.send("five")', 1), true);
    assert.deepEqual(disk(), [...saved, 'five', 'answer']);
    const detached = beforeRollback.find(row => row.extra?.background_id);
    assert.ok(detached);
    assert.equal(readRows().filter(row => row.extra?.background_id === detached.extra.background_id).length, 1);
    assert.equal(calls.length, 15);
    console.log('rollback verified', calls.length, 'POSTs');
}
try {
    await start('old');
    await withChrome(base, exercise);
} finally {
    release?.();
    await stop();
    model.closeAllConnections();
    model.close();
}
