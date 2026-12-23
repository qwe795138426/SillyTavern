import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { sha256 } from 'js-sha256';
import * as diagnostics from '../public/scripts/runtime-errors.js';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { requestDiagnostics } from '../src/request-diagnostics.js';

const path = '/api/plugins/anima-rag/proxy/status';
const status = 'X-ST-Provider-Status', error = 'X-ST-Provider-Error';
const encode = value => encodeURIComponent(JSON.stringify(value));
const balance = encode({ message: '余额不足' });
const poison = 'PRIVATE-SYNTHETIC';
const latest = () => diagnostics.recentRuntimeErrors()[0];
const noop = () => {};

// Node has no browser XHR. Use a branded prototype over the actual loopback
// response so instance shadows and unbranded objects cannot supply evidence.
class Xhr {
    #response;
    constructor(response) { this.#response = response; }
    get responseURL() { return this.#response.url; }
    get status() { return this.#response.status; }
    getResponseHeader(name) { return this.#response.headers.get(name); }
}

async function listen(t, app) {
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    assert.notEqual(server.address().port, 8000);
    return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, deployment = 'host') {
    const root = mkdtempSync(join(tmpdir(), 'status-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = new URL('../../anima-rag/', import.meta.url);
    const directory = join(root, deployment === 'standalone' ? 'other/anima-rag' : 'plugins/anima-rag');
    mkdirSync(directory, { recursive: true });
    for (const file of readdirSync(source).filter(file => file.endsWith('.js'))) {
        copyFileSync(new URL(file, source), join(directory, file));
    }
    symlinkSync(new URL('node_modules', source), join(directory, 'node_modules'), 'dir');
    if (deployment !== 'legacy') symlinkSync(new URL('../src', import.meta.url), join(root, 'src'), 'dir');
    const plugin = createRequire(import.meta.url)(join(directory, 'index.js'));
    const router = express.Router();
    await plugin.init(router);
    const app = express(), upstream = express();
    const stats = { calls: 0, completed: 0 };
    upstream.post('/:kind', (req, res) => {
        stats.calls++;
        res.set({ [status]: '429', [error]: balance, 'Retry-After': '120' });
        if (req.params.kind === 'ok') return res.json({ message: '余额不足' });
        if (req.params.kind === 'broken') return res.status(429).set('Content-Encoding', 'gzip').send(poison);
        if (req.params.kind === 'invalid') return res.send(poison);
        if (req.params.kind === 'unknown') return res.status(429).send(poison);
        if (req.params.kind === 'large') return res.status(429).json({ message: '余额不足', extra: poison.repeat(1200) });
        if (req.params.kind === 'quota') return res.status(403).json({ error: { message: poison, code: 'insufficient_quota' } });
        res.status(429).json({ error: { message: '余额不足', extra: poison } });
    });
    const target = await listen(t, upstream);
    app.locals.consumeStatusDispatch = (_, ticket, hosted) => hosted && ticket === 'grant' && (() => stats.completed++);
    app.use(express.json(), (req, res, next) => {
        req.user = { profile: { handle: 'default-user' }, directories: { root } };
        next();
    }, requestDiagnostics);
    app.use('/api/plugins/anima-rag', router);
    const origin = await listen(t, app);
    globalThis.location = new URL(origin);
    const send = (kind, extra = {}, route = path) => fetch(origin + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json', [status]: '429', [error]: balance },
        body: JSON.stringify({ targetUrl: target + '/' + kind, method: 'POST', statusTicket: 'grant', ...extra }),
    });
    return { send, stats };
}

// Run the existing report and managed diagnose/unknown-settlement owners,
// replacing page globals and the separate claim/start receipt service only.
function page(file, scope, exports) {
    const body = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    return Function(...Object.keys(scope), `'use strict';\n${body}\nreturn {${exports}};`)(...Object.values(scope));
}
async function notice(response, managed) {
    const messages = [], actions = [];
    const notify = text => messages.push(text);
    const window = { SillyTavern: { getContext: () => diagnostics } };
    const { reportAnimaFailure } = page('../../Anima-Memory-System/scripts/api.js', { window }, 'reportAnimaFailure');
    const report = effect => reportAnimaFailure('status', { effect, response, reason: 'http', error: Error(poison), notify });
    if (managed) {
        const chat = [{ mes: 'question', is_user: true }, { mes: 'reply', swipe_id: 0, swipes: ['reply'] }];
        const client = page('../public/scripts/background-generation.js', {
            ...diagnostics, chat, chat_metadata: {}, effectInput, sha256, selected_group: null, this_chid: 0,
            characters: [{ avatar: 'A.png', chat: 'synthetic' }], getChatVersion: () => 'v1', captureChatSession: () => () => true,
            getRequestHeaders: () => ({}), isGenerating: () => false, hasChatSaveConflict: () => false,
            toastr: { warning: notify }, setTimeout: noop, clearTimeout: noop,
            fetch: async (_, { body }) => {
                const { action } = JSON.parse(body);
                actions.push(action);
                return Response.json(action === 'claim' ? { state: 'reserved', token: 'grant' } : { state: action === 'start' ? 'running' : action });
            },
        }, 'registerBackgroundEffect, schedulePluginEffects, processBackgroundEffects');
        client.registerBackgroundEffect('anima.status', () => true, async effect => { await effect.begin(); report(effect); });
        client.schedulePluginEffects(chat.at(-1), ['anima.status']);
        await client.processBackgroundEffects();
        assert.deepEqual(actions, ['claim', 'start', 'unknown']);
    } else report();
    assert.equal(messages.length, 1);
    assert.ok(messages[0].includes(latest().text));
    return messages[0];
}

function report(response, override = {}) {
    diagnostics.runtimeErrors.report({ stage: 'status', reason: 'http', outcome: 'unknown', response,
        provider: diagnostics.providerReason('余额不足'), error: Error(poison), ...override });
    assert.equal(latest().provider, undefined);
    assert.equal(latest().upstreamStatus, undefined);
}

test.beforeEach(() => { globalThis.XMLHttpRequest = Xhr; diagnostics.invalidateRuntimeScope(); });
test.afterEach(() => {
    delete globalThis.location;
    delete globalThis.XMLHttpRequest;
    assert.doesNotMatch(JSON.stringify(diagnostics.recentRuntimeErrors()), /PRIVATE-SYNTHETIC/);
});

for (const [kind, code, value, reason] of [['balance', 429, balance, '余额不足'], ['quota', 403, encode({ code: 'insufficient_quota' }), '配额不足']]) {
    test(`${kind}: one upstream POST, fixed body, fetch report and XHR diagnose first line`, async t => {
        const { send, stats } = await fixture(t);
        const response = await send(kind, { isStream: kind === 'quota' });
        assert.equal(response.status, code);
        assert.equal(await response.text(), 'Status response unavailable');
        assert.equal(response.headers.get(status), String(code));
        assert.equal(response.headers.get(error), value);
        assert.equal(response.headers.get('Retry-After'), null);
        for (const transport of [response, new Xhr(response)]) {
            const text = await notice(transport, transport instanceof Xhr);
            assert.match(text, new RegExp(`^(Anima 自动状态 · )?上游：${reason}。勿重复提交。#E\\d+$`));
            assert.equal(latest().upstreamStatus, code);
            assert.equal(latest().outcome, 'unknown');
            assert.match(latest().detail, /不自动重发/);
            assert.equal(latest().retry, undefined);
            for (const override of [{ stage: 'summary' }, { reason: 'network' }, { outcome: 'not_sent' }]) report(transport, override);
        }
        assert.deepEqual(stats, { calls: 1, completed: 1 });
    });
}

for (const deployment of ['legacy', 'standalone']) {
    test(`${deployment} deployment preserves generic status response`, async t => {
        const { send, stats } = await fixture(t, deployment);
        const response = await send('balance');
        assert.equal(await response.text(), 'Status response unavailable');
        assert.equal(response.status, 429);
        assert.equal(response.headers.get(status), null);
        assert.equal(response.headers.get(error), null);
        report(response);
        assert.deepEqual(stats, { calls: 1, completed: 1 });
    });
}

test('success, local failures, denied ticket and ordinary forward never acquire evidence', async t => {
    const { send, stats } = await fixture(t);
    for (const [response, code] of [[await send('ok'), 200], [await send('invalid'), 502], [await send('broken'), 502], [await send('ok', { targetUrl: null }), 400],
        [await send('ok', { statusTicket: 'deny' }), 409], [await send('balance', {}, path.replace('/status', '/forward')), 429]]) {
        assert.equal(response.status, code);
        assert.equal(response.headers.get(status), null);
        assert.equal(response.headers.get(error), null);
        if (code === 502) assert.deepEqual(await response.json(), { error: 'Status response unavailable' });
        else await response.text();
        report(response);
    }
    assert.deepEqual(stats, { calls: 4, completed: 4 });
});

test('unknown and oversized bodies cannot inject upstream headers or a reason', async t => {
    const { send } = await fixture(t);
    for (const kind of ['unknown', 'large']) {
        const response = await send(kind);
        assert.equal(await response.text(), 'Status response unavailable');
        assert.equal(response.headers.get(status), '429');
        assert.equal(response.headers.get(error), null);
        assert.doesNotMatch(await notice(response), /上游：|余额不足|请求过于频繁/);
    }
});

test('reject forged objects, wrong URL, success, mismatched or noncanonical headers on both transports', async t => {
    const app = express();
    let code = 429, upstream = '429', value = balance;
    app.use((req, res) => res.status(code).set({ [status]: upstream, [error]: value }).send(poison));
    const origin = await listen(t, app);
    globalThis.location = new URL(origin);
    const check = async url => {
        const response = await fetch(url);
        await response.text();
        const xhr = new Xhr(response);
        Object.defineProperties(xhr, { responseURL: { value: origin + path }, status: { value: 429 }, getResponseHeader: { value: name => name === status ? '429' : balance } });
        report(xhr);
        report(response);
    };
    await check((await listen(t, app)) + path);
    await check(origin + path + '?other=1');
    await check(origin + path + '/other');
    for ([code, upstream, value] of [[200, '200', balance], [200, '429', balance], [429, '403', balance], [429, 'local', balance],
        [429, '429', '%FF'], [429, '429', encode({ message: poison })], [429, '429', encode({ error: { message: '余额不足' } })],
        [429, '429', encode({ message: '余额不足', extra: poison })], [429, '429', encode({ code: 'insufficient_quota', message: poison })]]) {
        await check(origin + path);
    }
    const fake = new Response('', { status: 429, headers: { [status]: '429', [error]: balance } });
    Object.defineProperty(fake, 'url', { value: origin + path });
    report(fake);
    report(Object.create(Xhr.prototype));
    report({ url: origin + path, status: 429, headers: fake.headers });
});
