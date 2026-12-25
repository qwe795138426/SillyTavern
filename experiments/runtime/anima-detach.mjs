// Run with a disposable user and loopback-only network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import plugin from '../../plugins/anima-rag/index.js';
import { installStatusDispatch, installBackgroundRuntime, chatFileVersion } from '../../src/background-generation.js';
import { updateEffect, describeEffects } from '../../src/background-effects.js';
import { effectInput } from '../../public/scripts/util/background-effect-input.js';

assert.equal(process.cwd(), '/work/app');
globalThis.DATA_ROOT = '/work/tmp';
const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
};
const app = express();
let user, calls = 0, complete, started;
const upstream = createServer((req, res) => {
    calls++;
    req.resume();
    complete = () => {
        const content = JSON.stringify({ updates: { hp: 7 } });
        if (req.url === '/json') return res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n' + (req.url === '/stream' ? 'data: [DONE]\n\n' : ''));
    };
    started();
});
app.use(express.json(), (req, _, next) => { req.user = user; next(); });
let wakes = 0;
installBackgroundRuntime({ paused: false, notify(owner) { assert.equal(owner, user); wakes++; } });
installStatusDispatch(app);
await plugin.init(app);
const proxy = createServer(app);
try {
    const target = await listen(upstream);
    const base = await listen(proxy);
    for (const mode of ['json', 'stream', 'truncated']) {
        const root = fs.mkdtempSync('/work/tmp/status-');
        user = { directories: { root, chats: root }, profile: { handle: 'default-user' } };
        fs.mkdirSync(root + '/A');
        const file = root + '/A/test.jsonl';
        const last = { mes: 'synthetic', is_user: false };
        fs.writeFileSync(file, '{}\n' + JSON.stringify(last));
        const version = chatFileVersion(file);
        const reply = createHash('sha256').update(JSON.stringify(effectInput([last]))).digest('hex');
        const ticket = { trace: true, ordinary: true, avatar: 'A.png', file: 'test', version, reply, op: 'anima.status' };
        const rpc = (action, extra) => updateEffect(user, file, version, { ...ticket, action, ...extra });
        ticket.token = rpc('claim').token;
        assert.equal(rpc('progress', { phase: 'queue' }).state, 'reserved');
        assert.equal(rpc('start').state, 'running');
        const data = JSON.stringify({ statusTicket: ticket, method: 'POST', targetUrl: target + '/' + mode, body: {}, isStream: mode !== 'json' });
        const ready = new Promise(resolve => { started = resolve; });
        const options = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
        const client = request(base + '/proxy/status', options);
        client.on('error', () => {});
        client.end(data);
        await ready;
        if (mode === 'stream') assert.equal(rpc('progress', { phase: 'first' }).state, 'running');
        client.destroy();
        await wait(60);
        complete();
        const dir = root + '/.background-effects/';
        const row = () => describeEffects(JSON.parse(fs.readFileSync(dir + fs.readdirSync(dir).find(f => f.endsWith('.json')))), version)[0];
        for (let i = 0; i < 25 && !row().needsValidation; i++) await wait(20);
        const result = row();
        assert.equal(!!result.needsValidation, mode !== 'truncated', mode);
        assert.equal((await fetch(base + '/proxy/status', { ...options, body: data })).status, 409);
        if (result.needsValidation) {
            const recovered = rpc('recover', { recoverUntil: result.recoverUntil });
            assert.equal(recovered.needsValidation, true);
            assert.deepEqual(recovered.data, { updates: { hp: 7 } });
        }
        assert.equal(chatFileVersion(file), version);
    }
    assert.equal(calls, 3);
    assert.equal(wakes, 2);
    console.log('JSON and complete SSE recoverable, truncated SSE excluded, 3 requests, 0 replays');
} finally {
    proxy.close(); upstream.close();
    proxy.closeAllConnections(); upstream.closeAllConnections();
}
