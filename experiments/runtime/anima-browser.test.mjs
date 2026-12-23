import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const enabled = process.env.ST_RUNTIME_M5 === '1' && process.env.ST_RUNTIME_BROWSER;
let bg, chats, control;
before(async () => {
    if (!enabled) return;
    assert.ok(!fs.existsSync('.git') && fs.readFileSync('config.yaml', 'utf8').trim() === '{}', 'Run only in the isolated M5 source copy');
    Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
        SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
    bg = await import('../../src/background-generation.js');
    chats = (await import('../../src/endpoints/chats.js')).router;
    const { createBackgroundRuntime } = await import('../../src/background-runtime.js');
    const rag = (await import('../../plugins/anima-rag/index.js')).default;
    const proxy = express.Router();
    await rag.init(proxy);
    control = bg.installBackgroundRuntime(createBackgroundRuntime());
    control.proxy = proxy;
});
after(() => { control?.pause(); control?.rollback(); });
const plugin = '/scripts/extensions/third-party/Anima-Memory-System';
const modes = {
    retrieval: [0, 0], deny: [0, 0], regrant: [0, 0], revoke: [1, 0, '服务停用'], revokeCountdown: [0, 0],
    ...(process.env.ST_RUNTIME_SOAK === '1' && { soak: [0, 0] }),
    legacyUnknown: [1, 0, '结果不明，已停止自动重发'], shadowUnknown: [1, 0, '状态接口返回错误 · HTTP 502'],
    missing: [0, 0, '执行前拒绝'], error: [1, 0, '状态接口返回错误 · HTTP 500'],
    legacy: [1, 1, '已完成'], shadow: [1, 1, '已完成'], active: [1, 1, '已完成'], dual: [1, 1, '已完成'],
    summary: [0, 0, 'Anima 总结 · 已完成'], disabled: [0, 0], cancel: [0, 0, '执行前拒绝'], invalid: [1, 0, '状态校验失败'],
    unknown: [1, 0, '状态接口返回错误 · HTTP 502'], replay: [1, 0, '状态接口返回错误 · HTTP 409'], conflict: [1, 0, '聊天保存未确认'], swipe: [1, 0, '候选或输入改变'],
    stop: [1, 0, '服务停用'], recovery: [1, 1, '已完成'], rollback: [2, 2, '已完成'],
};
for (const [mode, [calls, saves, label]] of Object.entries(modes)) {
    test(`Anima Chrome ${mode}`, { skip: !enabled, timeout: mode === 'soak' ? 195000 : 20000 }, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-'));
        const user = { profile: { handle: 'one' }, directories: { root, chats: path.join(root, 'chats'), backups: root } };
        const file = path.join(root, 'chats/Card/test.jsonl');
        let logLeaks = 0;
        for (const method of ['log', 'warn', 'debug', 'info', 'error']) {
            t.mock.method(console, method, (...args) => {
                const line = args.map(value => typeof value === 'object' && !(value instanceof Error) ? JSON.stringify(value) : String(value)).join(' ');
                if (line.includes(root) || /private-marker|private-question|private-integrity|synthetic-only|mock-status|invalid-number/.test(line)) logLeaks++;
            });
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, [{ chat_metadata: { integrity: 'private-integrity', anima_config: { auto_run: mode === 'summary' } } },
            { name: 'U', is_user: true, send_date: 'q', mes: 'private-question', swipe_id: 0 }].map(r => JSON.stringify(r)).join('\n'));
        const app = express();
        const done = Promise.withResolvers();
        const release = Promise.withResolvers();
        let main = 0, count = 0, written = 0, attempts = 0, tasks, firstVersion;
        const messages = [], trace = [], world = [], routes = [];
        app.use(express.json({ limit: '1mb' }), (req, res, next) => {
            req.user = user;
            res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'");
            next();
        });
        app.get('/', (_, res) => res.type('html').send(`<!doctype html><meta charset="utf-8"><body><button id="option_tasks">任务管理</button>
            <div id="extensionsMenu"></div><script src="/jquery.js"></script><script src="/lodash.js"></script><script src="/sha.js"></script>
            <script src="${plugin}/lib/js-yaml.min.js"></script><script src="${plugin}/lib/zod.min.js"></script><script type="module" src="/script.js"></script>`));
        const files = {
            '/jquery.js': 'public/lib/jquery-3.5.1.min.js', '/lodash.js': 'node_modules/lodash/lodash.min.js',
            '/sha.js': 'node_modules/js-sha256/build/sha256.min.js', '/script.js': 'experiments/runtime/anima-page.mjs',
            '/lib/eventemitter.js': 'public/lib/eventemitter.js', '/soak.js': 'experiments/runtime/anima-soak.mjs',
        };
        for (const name of ['background-generation', 'runtime-errors', 'extension-services', 'task-panel', 'util/provider-reason', 'util/background-polling', 'util/runtime-bus', 'util/runtime-scheduler', 'util/background-effect-input']) {
            files[`/scripts/${name}.js`] = `public/scripts/${name}.js`;
        }
        for (const [url, source] of Object.entries(files)) app.get(url, (_, res) => res.type('js').sendFile(path.resolve(source)));
        for (const [url, code] of Object.entries({
            '/lib.js': 'export const sha256=window.sha256;', '/scripts/group-chats.js': 'export const selected_group=null;',
            '/scripts/events.js': 'export const eventSource={},event_types={};', '/scripts/utils.js': 'export const uuidv4=()=>crypto.randomUUID();',
            '/scripts/extensions/regex/engine.js': `let scripts=[];
                export const SCRIPT_TYPES={GLOBAL:0}, regex_placement={USER_INPUT:1,AI_OUTPUT:2}, substitute_find_regex={NONE:0};
                export const getScriptsByType=()=>scripts, saveScriptsByType=async next=>{scripts=next;};`,
            '/scripts/util/AccountStorage.js': 'export const accountStorage={getItem(){}};',
        })) app.get(url, (_, res) => res.type('js').send(code));
        app.get(/^\/scripts\/extensions\/third-party\/Anima-Memory-System\/(?:scripts\/|lib\/|config\/)?[\w.-]+\.js$/, (req, res) => res.sendFile(path.resolve('public' + req.path)));
        app.post('/generate', bg.withBackgroundGeneration(async (req, res) => {
            main++;
            res.json({ choices: [{ message: { content: 'synthetic reply.' } }] });
        }));
        let forwards = 0, summaries = 0;
        const remove = mode === 'missing' ? () => {} : bg.installStatusDispatch(app);
        app.use('/api/plugins/anima-rag/proxy', (req, res, next) => {
            if (req.body.targetUrl !== `http://127.0.0.1:${server.address().port}/mock/chat/completions`) {
                done.reject(Error('Unexpected target'));
                return res.sendStatus(400);
            }
            forwards++;
            routes.push(req.path);
            if (mode === 'replay' && forwards === 1) {
                // Lose the response before any bytes reach Chrome, after the upstream operation.
                res.json = () => res.destroy();
            }
            next();
        });
        let queries = 0;
        if (mode === 'retrieval') {
            app.post('/api/plugins/anima-rag/query', async (req, res) => {
                queries++;
                if (queries === 1) return res.status(502).json({ error: 'private-marker' });
                if (queries === 4) await release.promise;
                const text = queries === 2 ? 'x'.repeat(270000) : 'private-marker';
                res.json({ merged_chat_results: [{ text }], _debug_logs: [{ step: 'private-marker', info: 'private-question' }] });
            });
        }
        app.get(['/api/plugins/anima-rag/list', '/api/plugins/anima-rag/bm25/list'], (_, res) => res.json([]));
        app.use('/api/plugins/anima-rag', (req, res, next) => req.path.startsWith('/proxy/') ? control.proxy(req, res, next) : res.sendStatus(404));
        app.post('/mock/chat/completions', async (req, res) => {
            if (req.body.model === 'mock-llm') {
                summaries++;
                const content = JSON.stringify({ summaries: [{ content: 'fresh orchid' }] });
                return res.json({ choices: [{ message: { content } }] });
            }
            count++;
            if (['swipe', 'stop', 'rollback', 'revoke'].includes(mode)) await release.promise;
            if (['unknown', 'legacyUnknown', 'shadowUnknown'].includes(mode)) return res.destroy();
            if (mode === 'error') return res.status(500).send(`private-question ${root} http://127.0.0.1/?key=synthetic-only`);
            const hp = mode === 'invalid' ? 'invalid-number' : mode === 'rollback' && count === 2 ? 77 : 150;
            const content = JSON.stringify({ updates: { hp }, metadata: 'private-marker' });
            res.json({ choices: [{ message: { content } }] });
        });
        app.post('/api/chats/save', (req, res, next) => {
            if (req.body.chat.at(-1).variables?.anima_data) {
                attempts++;
                if (mode === 'conflict') return res.sendStatus(409);
                res.on('finish', () => { if (res.statusCode === 200) written++; });
            } else if (!firstVersion) res.on('finish', () => { firstVersion = bg.chatFileVersion(file); });
            next();
        });
        app.use('/api/chats', chats);
        app.use('/api/background-generation', (req, res, next) => {
            const json = res.json.bind(res);
            res.json = body => {
                if (req.path === '/tasks') tasks = body;
                else trace.push([req.body.action, body.state]);
                return json(body);
            };
            next();
        }, bg.backgroundRouter);
        app.post('/world', (req, res) => { world.push(...req.body.entries); res.end(); });
        app.get('/calls', (_, res) => res.json({ count, queries }));
        app.post('/release', (_, res) => { release.resolve(); res.end(); });
        app.post('/debug', (req, res) => { messages.push(req.body.line); res.end(); });
        app.post('/failure', (req, res) => { done.reject(Error(req.body.error)); res.end(); });
        app.post('/result', (req, res) => { done.resolve(req.body); res.end(); });
        app.use((req, res) => { if (req.path.endsWith('.js')) messages.push('missing ' + req.path); res.sendStatus(404); });
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const chrome = spawn(process.env.ST_RUNTIME_BROWSER, ['--headless', '--enable-precise-memory-info', '--js-flags=--expose-gc', '--no-first-run', '--disable-background-networking', '--disable-component-update',
            '--disable-extensions', '--disable-popup-blocking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${root}/browser`,
            `http://127.0.0.1:${server.address().port}/?mode=${mode}`], { stdio: 'ignore' });
        chrome.once('error', done.reject);
        const timer = setTimeout(() => done.reject(Error('Chrome timeout')), mode === 'soak' ? 185000 : 13000);
        try {
            const { panel, pilot, leaks, stats } = await done.promise;
            assert.equal(leaks, 0, 'private marker in runtime UI or logs');
            if (mode !== 'summary') assert.equal(logLeaks, 0, 'private marker in server logs');
            if (mode === 'retrieval') {
                assert.deepEqual([queries, count, forwards, written, world.length, trace.length], [4, 0, 0, 0, 0, 0]);
                assert.equal(stats.cancelled, 1);
                t.diagnostic(JSON.stringify(stats));
                return;
            }
            if (mode === 'soak') {
                assert.deepEqual([main, forwards, count, written, trace.length], [0, 0, 0, 0, 0]);
                t.diagnostic(JSON.stringify(stats));
                return;
            }
            assert.equal(main, 1);
            assert.equal(count, calls, panel);
            assert.equal(written, saves, panel);
            assert.equal(attempts, saves + Number(mode === 'conflict'));
            const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
            assert.equal(last.variables?.anima_data?.hp, mode === 'rollback' ? 77 : saves ? 100 : undefined);
            assert.equal(summaries, Number(mode === 'summary'));
            // Both turns share one worldbook entry. Only creations count here.
            assert.equal(world.length, Number(saves > 0) + summaries);
            if (mode === 'summary') {
                const recordDir = path.join(root, '.background-effects');
                const record = JSON.parse(fs.readFileSync(path.join(recordDir, fs.readdirSync(recordDir)[0]), 'utf8'));
                assert.deepEqual(Object.values(record.ranges), ['done']);
                const item = world[0].extra.history[0];
                assert.deepEqual([item.unique_id, item.range_start, item.range_end], ['1_1', 0, 1]);
                const { verifyIndexes } = await import('./anima-index.mjs');
                await verifyIndexes(t, root, world[0]);
                assert.equal(summaries, 1);
            }
            assert.equal(pilot.pending, 0);
            if (mode === 'shadow' || mode === 'shadowUnknown') {
                assert.deepEqual(routes, ['/status']);
                const selected = { op: 'anima.status', version: firstVersion, index: 1 };
                assert.deepEqual(pilot.comparison, { legacy: selected, shadow: selected });
            }
            if (mode === 'rollback') {
                assert.equal(pilot.mode, 'legacy');
                assert.deepEqual(routes, ['/status', '/forward']);
            }
            assert.ok(!JSON.stringify(tasks).includes(root));
            assert.doesNotMatch(JSON.stringify(tasks) + panel, /synthetic-only|private-question|private-integrity|synthetic reply|mock-status|https?:|invalid-number/);
            if (mode === 'error') assert.doesNotMatch(JSON.stringify(messages), /private-question|key=synthetic-only/);
            if (mode === 'missing') assert.equal(forwards, 0);
            if (label) assert.ok(panel.includes(label), panel);
            if (mode === 'cancel') assert.ok(panel.includes('用户取消倒计时'), panel);
            if (mode === 'legacyUnknown') assert.deepEqual(routes, ['/forward']);
            if (['shadowUnknown', 'error', 'unknown', 'replay', 'conflict'].includes(mode)) assert.ok(panel.includes('结果不明，已停止自动重发'));
            if (mode === 'regrant') assert.deepEqual([forwards, trace.length, pilot.connected], [0, 0, true]);
            if (!['legacy', 'legacyUnknown', 'disabled', 'summary', 'rollback', 'deny', 'regrant', 'revokeCountdown'].includes(mode)) {
                const status = tasks.tasks[0].plugins.find(p => p.op === 'anima.status');
                assert.equal(status.attempts, calls);
                assert.ok(status.elapsed >= 0 && panel.includes(`耗时 ${status.elapsed} ms`));
            }
            t.diagnostic(`${mode} proxy=${forwards} model=${count} writes=${written} ${JSON.stringify(tasks.tasks[0]?.plugins)}`);
        } catch (error) {
            t.diagnostic(JSON.stringify({ trace, messages: messages.slice(-5), main, count, written, attempts }));
            throw error;
        } finally {
            clearTimeout(timer);
            remove();
            release.resolve();
            if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
                const exit = once(chrome, 'exit');
                chrome.kill();
                await exit;
            }
            server.close();
            server.closeAllConnections();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        }
    });
}
