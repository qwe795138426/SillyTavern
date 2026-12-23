// From host/, set HOME and TMPDIR to ../scratch/t4-rework/{home,tmp} (absolute paths).
const { chromium } = require('../../tests/node_modules/playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const sha = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const root = resolve('../scratch/t4-rework');
const out = resolve('test-results/error-pipeline/t4/rework');
const plugin = 'Anima-Memory-System';
const marker = 'T3_PRIVATE';
const payload = `<b id="probe">${marker}</b> https://invalid.test/${marker} sk-${marker}`;
const blocked = [], errors = [], events = [], requests = [];
const log = (label, data) => console.log(label, JSON.stringify(data));

function prepare(tmp) {
    for (const file of ['public', 'src', 'default', 'server.js', 'plugins.js', 'package.json', 'webpack.config.js']) {
        fs.cpSync(file, tmp + '/' + file, { recursive: true, filter: path => !path.endsWith('/extensions/third-party') });
    }
    fs.symlinkSync(resolve('node_modules'), tmp + '/node_modules', 'dir');
    const ext = tmp + '/public/scripts/extensions/third-party/' + plugin;
    fs.mkdirSync(ext, { recursive: true });
    for (const file of ['manifest.json', 'index.js', 'style.css', 'lib', 'scripts', 'config']) {
        fs.cpSync('../' + plugin + '/' + file, ext + '/' + file, { recursive: true });
    }
    for (const file of ['index.js', 'scripts/api.js', 'scripts/db_api.js', 'scripts/rag.js', 'scripts/rag_logic.js', 'scripts/status_logic.js', 'scripts/summary_logic.js', 'scripts/status.js']) {
        assert.equal(sha(ext + '/' + file), sha('../' + plugin + '/' + file));
        console.log(file, sha(ext + '/' + file));
    }
    for (const file of ['script.js', 'scripts/runtime-errors.js', 'scripts/util/generation-guard.js', 'scripts/extensions.js', 'scripts/extension-services.js', 'scripts/task-panel.js', 'scripts/background-generation.js']) {
        assert.equal(sha(tmp + '/public/' + file), sha('public/' + file));
        console.log(file, sha('public/' + file));
    }
    for (const file of ['src/endpoints/backends/kobold.js', 'src/background-generation.js', 'src/request-diagnostics.js']) {
        assert.equal(sha(tmp + '/' + file), sha(file));
        console.log(file, sha(file));
    }
    const cfg = fs.readFileSync('default/config.yaml', 'utf8').replace(/(autoUpdate|autoDownload|enableServerPluginsAutoUpdate): true/g, '$1: false');
    fs.writeFileSync(tmp + '/config.yaml', cfg);
    const file = tmp + '/default/content/settings.json';
    const settings = JSON.parse(fs.readFileSync(file));
    settings.main_api = 'kobold';
    settings.firstRun = false;
    settings.power_user.tokenizer = 0;
    Object.assign(settings.extension_settings, { notifyUpdates: false, autoConnect: false });
    fs.writeFileSync(file, JSON.stringify(settings));
    log('isolation', { tmp, config: cfg.match(/^\s*(?:autoUpdate|autoDownload|enableServerPlugins\w*|listen): .*/gm), autoConnect: false, notifyUpdates: false, plugins: fs.readdirSync(resolve(ext, '..')) });
    // Stub Anima only. The real guarded Kobold route posts to the loopback listener.
    const entry = tmp + '/src/server-main.js';
    const hook = 'app.use(requestDiagnostics);';
    const source = fs.readFileSync(entry, 'utf8');
    assert(source.includes(hook));
    fs.writeFileSync(entry, source.replace(hook, `${hook}
        import { recentRequests as inspectRequests } from './request-diagnostics.js';
        app.use('/api/backends/kobold/generate', (req, res, next) => {
            res.once('finish', () => {
                const row = inspectRequests(req.user).find(r => r.id === res.getHeader('X-ST-Request-Id'));
                console.info('Kobold diagnostics', JSON.stringify(row));
            });
            next();
        });
        let statusCalls = 0;
        app.get('/api/plugins/anima-rag/list', (_, res) => res.json([]));
        app.post(['/api/plugins/anima-rag/proxy/forward', '/api/plugins/anima-rag/proxy/status'], (req, res) => {
            const code = req.path.endsWith('/status') ? 524 : 404;
            if (code === 524 && !app.locals.consumeStatusDispatch(req.user, req.body.statusTicket)) return res.sendStatus(409);
            if (code === 524 && ++statusCalls === 2) {
                return res.json({ choices: [{ message: { content: JSON.stringify({ updates: { state: 'saved' } }) } }] });
            }
            console.info('Synthetic upstream', code, res.getHeader('X-ST-Request-Id'));
            req.recordProviderStep('upstream', code, 1);
            res.set('X-Private', '${marker}').status(code).json({ error: { message: ${JSON.stringify(payload)} } });
        });`));
}

const upstreamPosts = [];
const upstream = require('node:http').createServer((req, res) => {
    const call = { method: req.method, path: req.url, status: 429 };
    upstreamPosts.push(call);
    log('Kobold upstream', call);
    req.resume();
    res.writeHead(429, { 'Content-Type': 'application/json', 'X-Private': marker });
    res.end(JSON.stringify({ detail: { msg: payload, code: 'insufficient_balance' } }));
});

async function main() {
    assert.equal(process.env.HOME, root + '/home');
    assert.equal(process.env.TMPDIR, root + '/tmp');
    fs.mkdirSync(out, { recursive: true });
    const tmp = fs.mkdtempSync(root + '/st-');
    let server, browser, closed, dir, page, port;
    try {
        prepare(tmp);
        upstream.listen(0, '127.0.0.1');
        await once(upstream, 'listening');
        const upstreamPort = upstream.address().port;
        assert.notEqual(upstreamPort, 8000);
        log('Kobold listener', upstream.address());
        const s = createServer().listen(0, '127.0.0.1');
        await once(s, 'listening');
        port = s.address().port;
        s.close();
        await once(s, 'close');
        assert.notEqual(port, 8000);
        const origin = 'http://127.0.0.1:' + port;
        const args = ['--require', __dirname + '/error-pipeline-offline.cjs', 'server.js', '--configPath', './config.yaml', '--dataRoot', './data', '--listen', 'false', '--browserLaunchEnabled', 'false', '--port', String(port)];
        log('server', { origin, args, ST_ANIMA_HOSTED_ACCOUNT: 'default-user' });
        const fd = fs.openSync(`${out}/server-${port}.log`, 'wx');
        server = spawn(process.execPath, args, { cwd: tmp, env: { ...process.env, SYNTHETIC_KOBOLD_PORT: String(upstreamPort), ST_ANIMA_HOSTED_ACCOUNT: 'default-user' }, stdio: ['ignore', fd, fd] });
        fs.closeSync(fd);
        closed = once(server, 'exit');
        for (let i = 0; i < 150; i++) {
            assert.equal(server.exitCode, null);
            if (await fetch(origin, { redirect: 'error' }).then(r => r.ok, () => false)) break;
            await delay(200);
        }
        dir = fs.openSync(process.env.TMPDIR, 'r');
        const short = '/proc/' + process.pid + '/fd/' + dir;
        assert.equal(fs.realpathSync(short), process.env.TMPDIR);
        const flags = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:0', '--proxy-bypass-list=127.0.0.1'];
        browser = await chromium.launch({ env: { ...process.env, TMPDIR: short }, executablePath: '/opt/google/chrome/chrome', args: flags });
        log('chrome', { version: browser.version(), short, flags });
        const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 1100 } });
        page = await ctx.newPage();
        page.setDefaultTimeout(9000);
        page.on('pageerror', e => { errors.push(e.stack); console.error(e.stack); });
        page.on('response', r => {
            const id = r.headers()['x-st-request-id'];
            if (id) requests.push({ id, code: r.status(), path: new URL(r.url()).pathname });
        });
        await ctx.routeWebSocket('**/*', ws => { blocked.push('websocket'); ws.close(); });
        await ctx.route('**/*', async route => {
            const req = route.request();
            const url = new URL(req.url()), p = url.pathname;
            if (url.origin !== origin || /ST-Memory-Context|\/api\/extensions\/(update|version)/.test(p)) {
                blocked.push(url.origin === origin ? p : 'external');
                return route.abort();
            }
            if (p === '/api/backends/kobold/generate') {
                modelDispatches++;
                const guarded = !!req.headers()['x-st-generation'];
                log('Kobold request', { guarded, streaming: !!req.postDataJSON().streaming });
                assert(guarded && !req.postDataJSON().streaming);
            }
            if (p === '/api/secrets/read') return route.fulfill({ json: {} });
            if (p === '/api/background-generation/effects') {
                const { action, phase } = req.postDataJSON();
                if (action === 'check' && events.at(-1)?.action === 'checkpoint') {
                    events.push({ action, fault: 503 });
                    return route.fulfill({ status: 503, json: { message: payload } });
                }
                const response = await route.fetch({ maxRedirects: 0 });
                events.push({ action, phase, state: (await response.json()).state });
                return route.fulfill({ response });
            }
            if (failDatabase && ['/api/plugins/anima-rag/list', '/api/plugins/anima-rag/delete_collection'].includes(p)) {
                database.push(p);
                return route.fulfill({ status: p.endsWith('/list') ? 404 : 524, json: { message: payload, error: payload } });
            }
            if (p === '/api/chats/save' && failSave) {
                saveAttempts++;
                return route.fulfill({ status: 409, json: { error: 'version_conflict', message: payload } });
            }
            return route.continue();
        });
        await page.goto(origin, { timeout: 30000 });
        await page.waitForFunction(() => window.SillyTavern?.getContext()?.services && !document.getElementById('preloader'));
        await probe(page, port);
        assert.deepEqual(blocked, []);
        assert.deepEqual(errors, []);
    } catch (error) {
        if (page && !page.isClosed()) {
            log('failure DOM', await page.evaluate(() => [document.querySelector('#toast-container')?.innerText, document.querySelector('dialog[open]')?.innerText, window.diag?.recentRuntimeErrors()]));
            await page.screenshot({ path: `${out}/${port}-failure.png` });
        }
        throw error;
    } finally {
        log('final', { blocked, errors, events, requests, saveAttempts, modelDispatches });
        try { await browser?.close(); } finally {
            if (server) { server.kill(); log('server exit', await closed); }
            if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
            log('Kobold closed', { listening: upstream.listening, upstreamPosts });
            if (dir !== undefined) fs.closeSync(dir);
            fs.rmSync(tmp, { recursive: true, force: true });
            log('cleanup', { browserClosed: !browser?.isConnected(), removed: !fs.existsSync(tmp) });
        }
    }
}
let failSave = false, saveAttempts = 0, failDatabase = false, modelDispatches = 0;
const database = [];

async function probe(page, port) {
    const shot = name => page.screenshot({ path: `${out}/${port}-${name}.png` });
    const history = () => page.evaluate(() => diag.recentRuntimeErrors());
    const click = selector => page.locator(selector).evaluate(node => node.click());
    const snapshot = async name => {
        const view = await page.evaluate(() => ({ history: diag.recentRuntimeErrors(), text: [...document.querySelectorAll('#toast-container, dialog[open]')].map(n => n.innerText).join(' '), injected: !!document.querySelector('#probe') }));
        log(name, view);
        return view;
    };
    const clean = view => assert(!view.injected && !JSON.stringify(view).includes(marker), 'raw marker in UI or history');
    const ui = async name => {
        const view = await snapshot(name);
        clean(view);
        return view;
    };
    await page.evaluate(async () => {
        window.host = await import('/script.js');
        window.bg = await import('/scripts/background-generation.js');
        window.diag = await import('/scripts/runtime-errors.js');
        window.plugin = await import('/scripts/extensions/third-party/Anima-Memory-System/index.js');
        window.statusLogic = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/status_logic.js');
        window.api = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/api.js');
        window.ctx = () => SillyTavern.getContext();
        window.TavernHelper = {
            getChatMessages(range) {
                const rows = host.chat.map((m, i) => ({ ...m, message_id: i, message: m.mes, role: m.is_user ? 'user' : 'assistant' }));
                return range === -1 ? rows.slice(-1) : typeof range === 'number' ? rows.slice(range, range + 1) : rows;
            },
            getCharData: () => host.characters[host.this_chid], getVariables: ({ message_id }) => host.chat.at(message_id)?.variables ?? {}, registerMacroLike() {},
            getCharWorldbookNames: () => ({ additional: [] }), getWorldbook: async () => [], getWorldbookNames: () => [],
            getChatWorldbookName: () => 'test', getOrCreateChatWorldbook: async () => 'test', createWorldbookEntries: async () => [],
            async setChatMessages(changes) {
                for (const { message_id, message, data } of changes) {
                    const row = host.chat[message_id];
                    if (message !== undefined) row.mes = message;
                    if (row.swipes && message !== undefined) row.swipes[row.swipe_id ?? 0] = message;
                    if (data !== undefined) row.variables = structuredClone(data);
                }
            },
        };
    });
    assert.deepEqual(await history(), []);
    await page.waitForFunction(() => plugin.inspectStatusPilot()?.connected && plugin.inspectStatusPilot().mode === 'active');
    log('hosted after delayed helper', await page.evaluate(() => plugin.inspectStatusPilot()));
    assert.deepEqual(await history(), []);
    await page.evaluate(async () => {
        window._ = (await import('/lib.js')).lodash;
        const id = host.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'synthetic', json_data: '{}', data: { extensions: {} }, first_mes: 'Hello.' }) - 1;
        host.setCharacterId(id);
        host.setCharacterName('Test');
        await host.getChat();
        window.turn = async text => {
            host.chat.push({ name: 'User', is_user: true, mes: 'Synthetic question.', extra: {} }, { name: 'Test', is_user: false, mes: text, extra: {} });
            host.addOneMessage(host.chat.at(-2), { forceId: host.chat.length - 2 });
            host.addOneMessage(host.chat.at(-1));
            if (await host.saveChat() !== true) throw Error('synthetic save');
        };
        await turn('First reply.');
        const config = api.getAnimaConfig();
        Object.assign(config.api.status ??= {}, { source: 'openai', stream: false, key: 'synthetic', url: location.origin, model: 'status' });
        config.status = { ...structuredClone(statusLogic.DEFAULT_STATUS_SETTINGS), status_enabled: true, update_management: { panel_enabled: true } };
        window.run = async () => {
            if (!bg.schedulePluginEffects(host.chat.at(-1), ['anima.status'])) throw Error('unsupported');
            await bg.processBackgroundEffects();
        };
        window.cancelled = run();
    });
    await click('#anima-btn-cancel');
    await page.evaluate(() => cancelled);
    log('cancel', { events, requests });
    assert.deepEqual(await history(), []);
    assert.equal(requests.length, 0);
    assert.equal(events.at(-1).state, 'skipped');
    await page.evaluate(async () => {
        api.getAnimaConfig().status.update_management.panel_enabled = false;
        await turn('Second reply.');
        await run();
    });
    const status = await ui('status');
    assert.match(status.text, /状态.*HTTP 524.*网关.*可能已计费.*勿重复提交/);
    assert.equal(events.at(-1).state, 'unknown');
    assert.equal(requests.length, 1);
    assert.equal(status.history[0].requestId, requests[0].id);
    await shot('unknown');
    const before = events.length;
    await page.evaluate(() => run());
    log('recheck', { events, requests });
    assert.deepEqual(events.slice(before), [{ action: 'claim', phase: undefined, state: 'unknown' }]);
    assert.equal(requests.length, 1);
    await page.evaluate(async () => {
        for (let n = 0; n < 2; n++) await statusLogic.triggerStatusUpdate(host.chat.length - 1);
    });
    const manual = await ui('manual status');
    assert.match(manual.text, /状态.*HTTP 404.*接口不存在.*#E\d+/);
    assert.match(manual.history[0].detail, /状态.*HTTP 404.*接口地址/);
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map(r => r.id)).size, 3);
    await page.evaluate(() => {
        plugin.setStatusPilot('legacy');
        plugin.setStatusPilot('active');
        ctx().services.register('third-party/Anima-Memory-System', { id: 'T3_PRIVATE', version: 1, required: { 'anima.status': 1 } }, () => () => true);
    });
    await click('[data-action="services"]');
    const action = name => click(`#runtime_services [data-action="${name}"]`);
    await action('start');
    assert.match((await ui('pending')).text, /等待依赖服务授权/);
    assert.deepEqual(await history(), manual.history);
    await action('deny');
    await action('start');
    await action('start');
    const deny = await ui('denied');
    assert.match(deny.text, /授权被拒绝/);
    assert.equal(deny.history[0].count, 2);
    await shot('denied');
    await action('allow');
    await page.waitForFunction(() => plugin.inspectStatusPilot().connected);
    await action('revoke');
    await action('start');
    assert.match((await ui('revoked')).text, /授权或登记已失效/);
    await action('allow');
    await page.waitForFunction(() => plugin.inspectStatusPilot().connected);
    await page.evaluate(() => document.querySelector('#runtime_services').close());
    assert.equal(requests.length, 3);
    const tasks = async name => {
        await click('#option_tasks');
        await page.locator('#task_panel summary').nth(0).click();
        await page.locator('#task_panel summary').nth(1).click();
        await page.waitForFunction(() => document.querySelector('#task_panel pre')?.textContent.includes('HTTP 524'));
        const panel = await snapshot(name);
        const dom = await page.locator('#task_panel').innerText();
        assert(!JSON.stringify([dom, panel.history]).includes(marker));
        for (const item of panel.history) {
            assert(dom.includes(`${item.text} ×${item.count}`));
            assert(dom.includes(item.detail));
        }
        for (const r of requests) assert(dom.includes(`#${r.id}`) && dom.includes(`HTTP ${r.code}`));
        await shot(name);
        await page.locator('#task_panel').getByText('关闭', { exact: true }).click();
        return dom;
    };
    assert.match(await tasks('tasks'), /已停止自动重发/);
    assert.equal(requests.length, 3);
    // A new turn receives a validated local checkpoint; fail its pre-write check once.
    await page.evaluate(async () => { await turn('Third reply.'); await run(); });
    log('checkpoint', { events, requests });
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1).code, 200);
    assert.equal(events.at(-1).state, 'unknown');
    assert(events.some(e => e.fault === 503));
    assert.equal(await page.evaluate(() => host.chat.at(-1).variables?.anima_data), undefined);
    const recovery = events.length;
    await click('#option_tasks');
    page.once('dialog', dialog => dialog.accept());
    await page.getByText('恢复已校验状态（不调用模型）', { exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#task_panel')?.innerText.includes('已完成'));
    assert.match((await ui('recovered')).text, /状态已恢复，未重发模型请求/);
    await shot('recovered');
    assert.equal(await page.evaluate(() => host.chat.at(-1).variables?.anima_data?.state), 'saved');
    assert.equal(events[recovery].action, 'recover');
    assert.equal(events.at(-1).state, 'done');
    assert.equal(requests.length, 4);
    await page.locator('#task_panel').getByText('关闭', { exact: true }).click();
    failSave = true;
    await page.evaluate(() => host.saveChat());
    assert.match((await ui('save')).text, /聊天保存.*409.*冲突.*下载/);
    assert.equal(saveAttempts, 1);
    failSave = false;
    const outcome = await page.evaluate(async api_server => {
        await host.getChat();
        (api.getAnimaConfig().rag ??= {}).rag_enabled = false;
        api.getAnimaConfig().status.status_enabled = false;
        host.setOnlineStatus('synthetic');
        Object.assign((await import('/scripts/kai-settings.js')).kai_settings, { api_server, streaming_kobold: false });
        $('#send_textarea').val('Synthetic chat.');
        try { await host.Generate('normal'); } catch (e) { return e instanceof Error ? e.stack : 'response thrown'; }
    }, 'http://127.0.0.1:' + upstream.address().port);
    log('main generation', { outcome, requests, upstreamPosts });
    await shot('generation');
    assert.equal(requests.length, 5);
    assert.equal(requests.at(-1).code, 429);
    const generation = await snapshot('generation');
    const final = await tasks('final');
    assert.equal(requests.length, 5);
    clean(generation);
    assert.match(generation.text, /上游：余额不足。勿重复提交。#E/);
    assert.match(generation.history[0].detail, /生成.*HTTP 429.*上游 HTTP 429.*上游：余额不足.*insufficient_balance/);
    assert.equal(generation.history[0].requestId, requests.at(-1).id);
    const item = generation.history[0];
    assert.deepEqual([item.component, item.stage, item.status, item.count], ['generation', 'response', 429, 1]);
    assert.equal(generation.text.split(item.text).length, 2);
    assert.match(generation.text, /上游：余额不足.*#E\d+.*下载本次输入/);
    assert.match(item.detail, /HTTP 429.*任务管理 #E\d+/);
    assert(!item.text.includes(item.requestId));
    assert.doesNotMatch(generation.text, /生成未正常完成|文本生成错误|酒馆生成请求结果未知|invalid\.test/);
    assert(final.includes(`#${item.requestId} · 酒馆生成 · HTTP 429`));
    assert.equal(requests.filter(r => r.path.endsWith('/generate')).length, 1);
    assert.equal(outcome, 'response thrown');
    failDatabase = true;
    const deletion = await page.evaluate(async () => {
        const db = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/db_api.js');
        const config = api.getAnimaConfig();
        config.rag.rag_enabled = true;
        config.api.rag = { model: 'synthetic', key: 'synthetic' };
        await db.getAvailableCollections();
        return db.deleteCollection('synthetic');
    });
    assert.deepEqual(deletion, { success: false });
    log('database routes', database);
    assert.deepEqual(database, ['/api/plugins/anima-rag/list', '/api/plugins/anima-rag/delete_collection']);
    const dbView = await ui('database');
    assert.match(dbView.text, /向量接口.*HTTP 404.*接口不存在/);
    assert.match(dbView.history[1].detail, /向量接口.*HTTP 404.*检查接口地址/);
    assert.match(dbView.text, /向量删除.*HTTP 524.*勿重复提交/);
    assert.match(dbView.history[0].detail, /向量删除.*HTTP 524.*核对记录/);
    assert.deepEqual(dbView.history.slice(0, 2).map(x => [x.stage, x.component]), [['deletion', 'plugin'], ['database', 'plugin']]);
    assert.equal(requests.length, 5);
    assert.equal(modelDispatches, 1);
    assert.deepEqual(upstreamPosts, [{ method: 'POST', path: '/v1/generate', status: 429 }]);
    const line = final.split('\n').find(line => line.includes(`#${item.requestId} · 酒馆生成 · HTTP 429`));
    log('Kobold diagnostic', line);
    assert.match(line, / · 上游 429 \d+ms/);
    const serverLog = fs.readFileSync(`${out}/server-${port}.log`, 'utf8');
    assert(!serverLog.includes(marker) && !serverLog.includes('OUTBOUND DENIED'));
    const rows = serverLog.split('\n').filter(l => l.startsWith('Kobold diagnostics '));
    assert.equal(rows.length, 1);
    const row = JSON.parse(rows[0].slice('Kobold diagnostics '.length));
    assert.deepEqual([row.id, row.kind, row.code, row.steps.map(s => [s.stage, s.code])],
        [item.requestId, 'generation', 429, [['upstream', 429]]]);
    await shot('database');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
