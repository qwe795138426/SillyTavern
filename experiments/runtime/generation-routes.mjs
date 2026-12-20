// Use generation-routes.sh. Only run inside its disposable network namespace.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import yaml from 'yaml';

assert.equal(process.cwd(), '/work/app');
const baseline = process.argv.includes('--baseline');
const loopback = '127.0.0.1';
async function bind(server) {
    server.listen(0, loopback);
    await once(server, 'listening');
    return server.address().port;
}
const calls = [];
const recovery = process.argv.includes('--recovery') && await import('./generation-recovery.mjs');
let fault;
const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'GET' && req.url.startsWith('/api/v2/')) {
        if (recovery) return recovery.hordeMock(req, res, fault);
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"done":true,"generations":[{"text":"answer"}]}');
    }
    if (req.method !== 'POST') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"result":"synthetic"}');
    const body = JSON.parse(raw);
    const stream = body.stream || req.url.endsWith('stream');
    calls.push({ path: req.url, stream: !!stream, privateHeaders: Object.keys(req.headers).filter(h => h.startsWith('x-st-')) });
    if (body.model === 'fixture-audit') calls.at(-1).markers = JSON.stringify(body.messages).match(/T2_RAG_\w*/g);
    if (recovery && req.url.endsWith('/async')) return recovery.hordeMock(req, res, fault);
    if (fault?.hold) await fault.hold;
    if (fault?.reply) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fault.reply));
    if (fault === 'upstream503') return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"unavailable"}');
    if (fault === 'reset') return res.destroy();
    if (fault === 'redirect') return res.writeHead(307, { Location: '/duplicate' }).end();
    if (fault === 'timeout') return;
    if (req.url === '/api/generate') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (stream) res.write('{"response":"answer","done":false}\n');
        if (fault === 'truncate') return setTimeout(() => res.destroy(), 20);
        return res.end(JSON.stringify({ response: stream ? '' : 'answer', done: true }) + '\n');
    }
    if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (process.argv.includes('--interruptions') || process.argv.includes('--admission')) {
            const tool = { index: 0, id: 'call_test', type: 'function', function: { name: 'demo_test', arguments: '{}' } };
            if (fault === 'doneOnly') return res.end('data: [DONE]\n\n');
            if (fault === 'emptyChoice') return res.end('data: {"choices":[{"index":0,"delta":{"content":" "}}]}\n\ndata: [DONE]\n\n');
            if (fault === 'onlyOther') return res.end('data: {"choices":[{"index":1,"delta":{"content":"other"},"text":"other"}]}\n\ndata: [DONE]\n\n');
            if (['toolCut', 'toolBatch', 'toolSplit'].includes(fault) && !body.messages?.some(m => m.role === 'tool')) {
                const broken = { ...tool, function: { name: 'demo_test', arguments: '{' } };
                const tool_calls = fault === 'toolBatch' ? [tool, { ...broken, index: 1, id: 'second' }] : [broken];
                const write = delta => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
                write({ tool_calls });
                if (fault === 'toolSplit') write({ tool_calls: [{ index: 0, function: { arguments: '}' } }] });
                return res.end('data: [DONE]\n\n');
            }
            const invoke = (body.model === 'fixture-tool' || String(fault).startsWith('tool')) && !body.messages.some(m => m.role === 'tool');
            const delta = invoke ? { content: '', tool_calls: [tool] } : { content: 'answer' };
            const frame = req.url.includes('chat/completions') ? { choices: [{ index: 0, delta }] }
                : req.url.endsWith('completions') ? { choices: [{ index: 0, text: 'answer' }] } : { token: 'answer' };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            if (fault === 'truncate') return setTimeout(() => res.destroy(), 80);
            if (fault === 'missing' || fault === 'toolMissing' || fault === 'native') return res.end();
            return res.end('data: [DONE]\n\n');
        }
        res.write('data: {"token":"answer"}\n\n');
        if (fault === 'truncate') return setTimeout(() => res.destroy(), 20);
        return res.end('data: [DONE]\n\n');
    }
    if (body.model === 'fixture-tool' && !body.messages.some(m => m.role === 'tool')) {
        assert.ok(body.tools.some(tool => tool.function.name === 'demo_test'));
        const tool = { id: 'test_call', type: 'function', function: { name: 'demo_test', arguments: '{}' } };
        const choice = { message: { role: 'assistant', content: '', tool_calls: [tool] }, finish_reason: 'tool_calls' };
        // Some compatible providers omit the index on a single primary choice.
        if (!process.argv.includes('--admission')) choice.index = 0;
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [choice] }));
    }
    const reply = req.url.includes('chat/completions') ? { choices: [{ message: { role: 'assistant', content: 'answer' } }] }
        : req.url.endsWith('completions') ? { choices: [{ text: 'answer' }] }
            : req.url.includes('/ai/generate') ? { output: 'answer' }
                : req.url.endsWith('/async') ? { id: 'task' } : { results: [{ text: 'answer' }] };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
});
const api = `http://${loopback}:${await bind(model)}`;
const reservation = http.createServer();
const port = await bind(reservation);
reservation.close();
const base = `http://${loopback}:${port}`;
const config = yaml.parse(fs.readFileSync('default/config.yaml', 'utf8'));
Object.assign(config, { port, listen: false, enableServerPlugins: false, enableServerPluginsAutoUpdate: false, enableDownloadableTokenizers: false, whitelistDockerHosts: false });
config.protocol.ipv6 = false;
config.browserLaunch.enabled = false;
config.extensions.autoUpdate = config.extensions.models.autoDownload = false;
fs.writeFileSync('config.yaml', yaml.stringify(config));
const index = 'default/content/index.json';
fs.writeFileSync(index, JSON.stringify(JSON.parse(fs.readFileSync(index)).filter(item => fs.existsSync(`default/content/${item.filename}`))));
// Only the two fixed external origins change, in this copy. Keep the real adapters.
for (const name of ['novelai', 'horde']) {
    const file = `src/endpoints/${name}.js`;
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(/https:\/\/(?:(?:text|api)\.novelai\.net|aihorde\.net)/g, api));
}
// Optional counterfactual reproducer after the fix. Remove just the route
// middleware in this disposable copy, as in the original foreground path.
if (baseline) {
    for (const name of ['backends/chat-completions', 'backends/text-completions', 'backends/kobold', 'novelai', 'horde']) {
        const file = `src/endpoints/${name}.js`;
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/(router.post\('\/generate(?:-text)?', )checkGeneration, /, '$1'));
    }
}
if (process.argv.includes('--admission')) {
    const { installSaveFaults } = await import('./generation-admission.mjs');
    installSaveFaults();
}
if (recovery) recovery.injectFaults(api);
let logs = '';
function startServer() {
    const child = spawn(process.execPath, ['server.js'], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-3500); });
    return child;
}
let server = startServer();
const avatar = 'Synthetic.png';
const header = { user_name: 'demo', character_name: 'test', chat_metadata: { integrity: 'fixture' } };
const question = { mes: 'Q', is_user: true, send_date: 'time', name: 'demo' };
const answer = { mes: 'answer', is_user: false, send_date: 'next', name: 'test' };
const routes = [
    ['chat', '/api/backends/chat-completions/generate', stream => ({ chat_completion_source: 'custom', custom_url: api, messages: [{ role: 'user', content: 'Q' }], model: 'test', stream }), d => d.choices[0].message.content],
    ['text', '/api/backends/text-completions/generate', stream => ({ api_type: 'generic', api_server: api, prompt: 'Q', stream }), d => d.choices[0].text],
    ['ollama', '/api/backends/text-completions/generate', stream => ({ api_type: 'ollama', api_server: api, prompt: 'Q', model: 'demo', stream }), d => d.response],
    ['kobold', '/api/backends/kobold/generate', streaming => ({ api_server: api, prompt: 'Q', streaming }), d => d.results[0].text],
    ['novel', '/api/novelai/generate', streaming => ({ model: 'kayra-v1', input: 'Q', streaming }), d => d.output],
    ['horde', '/api/horde/generate-text', () => ({ prompt: 'Q', params: {} }), d => d.id],
];
let headers;
const browser = { Origin: base, 'Sec-Fetch-Site': 'same-origin' };
function post(url, body, extra = {}, signal) {
    return fetch(base + url, { method: 'POST', body: JSON.stringify(body), headers: { ...headers, ...extra }, signal, redirect: 'error' });
}
async function connect() {
    let csrf;
    for (let i = 0; i < 450 && server.exitCode === null; i++) {
        csrf = await fetch(base + '/csrf-token').catch(() => null);
        if (csrf?.ok) break;
        await wait(100);
    }
    if (!csrf?.ok) throw new Error('startup failed ' + logs);
    const auth = await csrf.json();
    headers = { Cookie: csrf.headers.getSetCookie().map(c => c.split(';')[0]).join('; '), 'X-CSRF-Token': auth.token, 'Content-Type': 'application/json' };
    assert.equal((await post('/api/secrets/write', { key: 'api_key_novel', value: 'synthetic' })).status, 200);
    return auth.generationProtocol;
}
async function exercise() {
    let protocol = await connect();
    const restart = async () => {
        server.kill('SIGKILL');
        await once(server, 'exit');
        server = startServer();
        const previous = protocol;
        protocol = await connect();
        assert.notEqual(protocol, previous);
    };
    const intent = data => ({ 'X-ST-Generation': encodeURIComponent(JSON.stringify({ protocol, id: crypto.randomUUID(), time: Date.now(), ...data })) });
    if (!baseline) {
        assert.match(protocol, /^chat-v1\./);
        assert.equal((await post('/api/ping', {})).headers.get('X-ST-Generation-Protocol'), protocol);
    }
    if (!baseline) {
        const probeUrl = '/api/backends/chat-completions/status';
        const probe = { chat_completion_source: 'azure_openai', azure_base_url: api, azure_deployment_name: 'demo', azure_api_version: 'fixture' };
        assert.equal((await post('/api/secrets/write', { key: 'api_key_azure_openai', value: 'synthetic' })).status, 200);
        const start = calls.length;
        assert.equal((await post(probeUrl, probe, browser)).status, 409);
        assert.equal(calls.length, start);
        const allowed = { ...browser, ...intent({ mode: 'aux' }) };
        assert.equal((await post(probeUrl, probe, allowed)).status, 200);
        assert.equal((await post(probeUrl, probe, allowed)).status, 409);
        assert.equal(calls.length, start + 1);
        assert.match(calls.at(-1).path, /^\/openai\/deployments\/demo\/chat\/completions/);
        const headless = await post(probeUrl, probe);
        assert.equal(headless.status, 200);
        assert.equal(calls.length, start + 2);
        console.log('azure status probe invalid=0 negotiated=1 replay=0 headless=1');
        const file = 'legacy-background';
        const dest = { avatar_url: avatar, file_name: file };
        await post('/api/chats/get', dest);
        const { version } = await (await post('/api/chats/save', { ...dest, chat: [header, question] })).json();
        const meta = { avatar, file, version, id: crypto.randomUUID(), name: 'test', api: 'kobold', count: 1,
            date: question.send_date, integrity: header.chat_metadata.integrity, promptHash: createHash('sha256').update(JSON.stringify(question.mes)).digest('hex') };
        const lowLevel = data => ({ ...browser, ...intent({ mode: 'aux' }), 'X-ST-Background': encodeURIComponent(JSON.stringify(data)) });
        const [, koboldUrl, koboldPayload] = routes.find(([name]) => name === 'kobold');
        assert.equal((await post(koboldUrl, koboldPayload(false), lowLevel({ ...meta, runtime: 2 }))).status, 409);
        assert.equal((await post(koboldUrl, koboldPayload(false), lowLevel({ ...meta, version: 'stale' }))).status, 409);
        assert.equal((await post('/api/horde/generate-text', {}, lowLevel(meta))).status, 409);
        assert.equal(calls.length, start + 2);
        const generated = await post(koboldUrl, koboldPayload(false), lowLevel(meta));
        assert.equal((await generated.json()).results[0].text, 'answer');
        await post('/api/background-generation', { ...meta, action: 'detach' });
        for (let i = 0; i < 50; i++) {
            const status = await (await post('/api/background-generation', { ...meta, action: 'status' })).json();
            if (status.state === 'saved') break;
            await wait(20);
        }
        const snapshot = await (await post('/api/chats/get', dest)).json();
        assert.equal(snapshot.length, 3);
        assert.equal(snapshot.at(-1).mes, 'answer');
        assert.equal(calls.length, start + 3);
        console.log('legacy background invalid=0 negotiated=1 replies=1');
        if (recovery) return recovery.exercise({ base, api, calls, post, header, question, routes, intent, restart, setFault(value) { fault = value; } });
        if (process.argv.includes('--admission')) {
            const { admission } = await import('./generation-admission.mjs');
            return admission(base, api, calls, value => { fault = value; });
        }
        if (process.argv.includes('--interruptions')) {
            const { interruptions } = await import('./generation-interruptions.mjs');
            return interruptions({ base, api, calls, post, header, question, routes, intent, setFault(value) { fault = value; } });
        }
        const { browserTest } = await import('./generation-browser.mjs');
        if (!process.argv.includes('--routes')) await browserTest(base, api, calls);
        if (process.argv.includes('--browser')) return;
    }
    for (const [name, url, payload, extract] of routes) {
        for (const stream of name === 'horde' ? [false] : [false, true]) {
            const file = `${name}-${stream}`;
            const dest = { avatar_url: avatar, file_name: file };
            const read = () => post('/api/chats/get', dest);
            const save = version => post('/api/chats/save', { ...dest, chat: [header, question, answer], version });
            await read();
            assert.equal((await post('/api/chats/save', { ...dest, chat: [header, question] })).status, 200);
            const loaded = await read();
            const version = loaded.headers.get('X-ST-Chat-Version');
            assert.ok(version && version !== 'new');
            const start = calls.length;
            const generate = (extra = {}, signal) => post(url, payload(stream), { ...browser, ...extra }, signal);
            const success = async response => {
                assert.equal(response.status, 200, file);
                if (stream) assert.match(await response.text(), /"answer"/);
                else assert.equal(extract(await response.json()), name === 'horde' ? 'task' : 'answer');
                assert.equal(calls.at(-1).stream, stream);
                assert.deepEqual(calls.at(-1).privateHeaders, []);
            };
            if (baseline) {
                await success(await generate());
                assert.equal(calls.length - start, 1);
                assert.equal((await save()).status, 409);
                assert.deepEqual(await (await read()).json(), [header, question]);
                console.log(file, 'legacy 200 upstream=1 save=409 replies=0');
                continue;
            }
            const target = { mode: 'chat', avatar, file, version };
            const reject = async (extra, code = 'generation_protocol') => {
                const response = await generate(extra);
                assert.equal(response.status, 409, file);
                assert.equal((await response.json()).error.code, code);
            };
            await reject({});
            await reject({ 'X-ST-Generation': '%' });
            await reject(intent({ ...target, protocol: 'chat-v0.old' }));
            await reject(intent({ ...target, time: Date.now() - 600000 }));
            await reject(intent({ ...target, version: undefined }), 'generation_conflict');
            await reject(intent({ ...target, version: 'new' }), 'generation_conflict');
            await reject(intent({ ...target, file: '../elsewhere' }), 'generation_conflict');
            await reject({ ...intent(target), 'X-ST-Background': encodeURIComponent(JSON.stringify({ ...target, file: 'wrong' })) });
            await reject({ ...intent({ mode: 'aux' }), 'X-ST-Background': 'bad' });
            assert.equal((await post(url, payload(stream), { 'Sec-Fetch-Site': 'same-origin' })).status, 409);
            assert.equal((await post(url, payload(stream), { Origin: base })).status, 409);
            assert.equal((await post(url, payload(stream), intent({ ...target, protocol: 'wrong' }))).status, 409);
            assert.equal(calls.length, start);
            assert.deepEqual(await (await read()).json(), [header, question]);
            // Native headless, a getRequestHeaders plugin, and group mode.
            await success(await post(url, payload(stream)));
            await success(await generate(intent({ mode: 'aux' })));
            await success(await generate(intent({ mode: 'group' })));
            assert.equal(calls.length, start + 3);
            const group = { id: file, chat: [header, question, answer] };
            assert.equal((await post('/api/chats/group/save', group)).status, 200);
            assert.deepEqual(await (await post('/api/chats/group/get', { id: file })).json(), group.chat);
            assert.deepEqual(await (await read()).json(), [header, question]);
            // Concurrent duplicate and replay to a different adapter.
            const dispatch = intent(target);
            const pair = await Promise.all([generate(dispatch), generate(dispatch)]);
            assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
            await success(pair.find(r => r.ok));
            const other = routes[name === 'chat' ? 1 : 0];
            assert.equal((await post(other[1], other[2](stream), dispatch)).status, 409);
            assert.equal(calls.length, start + 4);
            if (name === 'horde') {
                const turn = JSON.parse(decodeURIComponent(dispatch['X-ST-Generation']));
                const status = await post('/api/horde/task-status', { taskId: 'task', turn });
                assert.equal((await status.json()).generations[0].text, answer.mes);
                const receipt = status.headers.get('X-ST-Horde-Result');
                assert.equal((await post('/api/background-generation/tasks', { ...target, action: 'hordeResult', receipt })).status, 200);
            }
            const saved = await save(version);
            assert.equal(saved.status, 200);
            assert.equal((await save(version)).status, 409);
            assert.equal((await save()).status, 409);
            await reject(intent(target), 'generation_conflict');
            assert.equal(calls.length, start + 4);
            const disk = () => fs.readFileSync(`data/default-user/chats/Synthetic/${file}.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
            assert.deepEqual(disk(), [header, question, answer]);
            const current = (await saved.json()).version;
            for (fault of ['reset', 'redirect', 'timeout', ...(stream ? ['truncate'] : [])]) {
                const before = calls.length;
                const attempt = intent({ ...target, version: current });
                const result = await generate(attempt, AbortSignal.timeout(fault === 'timeout' ? 180 : 3000))
                    .then(async response => ({ ok: response.ok, text: await response.text() })).catch(() => null);
                assert.ok(!result?.ok || result.text.includes('error'), `${file} ${fault}`);
                await reject(attempt, 'generation_replay');
                await wait(30);
                assert.equal(calls.length, before + 1, `${file} ${fault}`);
                if (name === 'horde' && fault !== 'timeout') {
                    await reject(intent({ ...target, version: current }), 'generation_unconfirmed');
                    const tasks = '/api/background-generation/tasks';
                    const list = await (await post(tasks, { action: 'list' })).json();
                    const { reviewKey } = list.tasks.find(task => task.file === file).generation;
                    assert.equal((await post(tasks, { action: 'review', avatar, file, reviewKey })).status, 200);
                    assert.equal(calls.length, before + 1);
                }
                assert.deepEqual(disk(), [header, question, answer]);
            }
            fault = undefined;
            console.log(file, 'invalid=0 headless/aux/group/chat=1/1/1/1 save=200 stale=409 replies=1 faults=1_each replay=0');
        }
    }
}
try {
    await exercise();
    console.log('Mock upstream POSTs', calls.length);
} finally {
    if (server.exitCode === null) {
        server.kill();
        const kill = setTimeout(() => server.kill('SIGKILL'), 3000);
        await once(server, 'exit');
        clearTimeout(kill);
    }
    model.closeAllConnections();
    model.close();
}
