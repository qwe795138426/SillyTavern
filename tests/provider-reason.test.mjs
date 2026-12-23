import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { parse } from 'acorn';
import * as diagnostics from '../public/scripts/runtime-errors.js';
import { createStreamCheck } from '../public/scripts/util/stream-completion.js';
import { installGenerationGuard } from '../public/scripts/util/generation-guard.js';
import { markProviderFailure, sendChatCompletion, unknownCompletion } from '../src/endpoints/backends/completion-result.js';
import { forwardProviderResponse, readProviderFailure, readProviderJson } from '../src/endpoints/backends/provider-failure.js';

const { providerReason, readErrorBody, recentRuntimeErrors, invalidateRuntimeScope } = diagnostics;
const latest = () => recentRuntimeErrors()[0];
const noop = () => {};
const poison = '<img onerror=alert()> https://invalid.test/projects/PRIVATE sk-PRIVATE';
const unsafe = /PRIVATE|<img|https?:|sk-|onerror|private-prompt|CUSTOM/;
function declarations(file, names) {
    const source = readFileSync(new URL(`../public/${file}.js`, import.meta.url), 'utf8');
    return parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
        .filter(n => names.includes(n.id?.name)).map(n => source.slice(n.start, n.end)).join('\n');
}
const code = declarations('scripts/openai', ['sendOpenAIRequest', 'getStreamingReply']) + '\n'
    + declarations('scripts/sse-stream', ['EventSourceStream', 'getEventSourceStream', 'readEventSource']) + '\n'
    + declarations('script', ['sendGenerationRequest']);
function page(reply, { stream = false, source = 'openai', api = 'openai' } = {}) {
    let calls = 0, tools = 0;
    const notices = [];
    const controller = new AbortController();
    const scope = { ...diagnostics, createStreamCheck, power_user: {}, main_api: api, abortController: controller, getGenerateUrl: noop,
        getRequestHeaders: noop, getChatCompletionModel: noop, eventSource: { emit: noop }, event_types: {},
        oai_settings: { chat_completion_source: source }, chat_completion_sources: { VERTEXAI: 'vertexai' },
        createGenerationParameters: () => ({ stream, generate_data: { chat_completion_source: source } }),
        ToolManager: { parseToolCalls() { tools++; } }, parseChatCompletionLogprobs: noop,
        fetchGeneration: (...args) => { calls++; return typeof reply === 'function' ? reply(...args) : reply; },
        toastr: { error: assert.fail, warning: assert.fail }, t: String.raw };
    const send = Function(...Object.keys(scope), `'use strict';\n${code}\nreturn sendGenerationRequest;`)(...Object.values(scope));
    return { send: () => send('quiet', { prompt: [] }, { onChatFailure: text => notices.push(text) }),
        controller, notices, calls: () => calls, tools: () => tools };
}
async function fail(p, pattern) {
    await assert.rejects(async () => {
        const result = await p.send();
        if (typeof result === 'function') for await (const ignored of result()) void ignored;
    }, error => diagnostics.runtimeErrorFor(error) === latest());
    assert.equal(p.calls(), 1);
    assert.deepEqual(p.notices, [latest().text]);
    assert.match(latest().text, pattern);
    assert.match(latest().detail, /可能已计费.*核对用量.*勿重复提交.*任务管理 #E\d+ · 不自动重发/);
    assert.doesNotMatch(JSON.stringify(recentRuntimeErrors()), unsafe);
    return latest();
}
test.beforeEach(() => invalidateRuntimeScope());

// Run the actual /generate code from its fetch through its catch. Stub only
// the wire and the request setup that normally needs credentials.
async function proxy(name, upstream, stream = false) {
    const file = name === 'novelai' ? name : `backends/${name}`;
    const source = readFileSync(new URL(`../src/endpoints/${file}.js`, import.meta.url), 'utf8');
    const route = source.split("router.post('/generate',")[1].split('\n}));')[0];
    const start = route.search(/const (?:response|completionsReply|fetchResponse) = await fetch\(/);
    assert.notEqual(start, -1);
    let calls = 0, sends = 0;
    const headers = new Headers();
    const local = { statusCode: 200, hasHeader: key => headers.has(key), set: (key, value) => headers.set(key, value),
        status(value) { this.statusCode = value; return this; },
        send(value) { this.end(JSON.stringify(value)); }, end(value) { sends++; this.value = value; } };
    const request = { body: { stream, streaming: stream, api_type: 'generic' } };
    const scope = { forwardProviderResponse, readProviderFailure, readProviderJson, markProviderFailure, sendChatCompletion, unknownCompletion,
        tryParse: text => { try { return JSON.parse(text); } catch { return undefined; } },
        CustomAuthError: class extends Error {}, customAuth: null, redactCustomKey: (_, text) => text,
        fetch: async () => { calls++; return upstream; }, request, req: request, res: local, response: local, response_generate: local,
        TEXTGEN_TYPES: { OLLAMA: 'ollama' }, url: '', endpointUrl: '', config: {}, args: {}, started: Date.now() };
    const run = Function(...Object.keys(scope), `'use strict'; return (async () => { try { ${route.slice(start)} })();`);
    await run(...Object.values(scope));
    assert.equal(calls, 1);
    assert.equal(sends, 1);
    return { status: local.statusCode, headers, body: local.value };
}

async function localResponses(t) {
    const replies = new Map();
    let serial = 0;
    const server = createServer((req, res) => {
        const { status, headers, body } = replies.get(req.url);
        replies.delete(req.url);
        res.writeHead(status, Object.fromEntries(headers ?? [])).end(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    globalThis.location = new URL(`http://127.0.0.1:${server.address().port}`);
    t.after(async () => { delete globalThis.location; await new Promise(resolve => server.close(resolve)); });
    return async reply => {
        const path = `/${++serial}`;
        replies.set(path, await reply);
        return fetch(new URL(path, location));
    };
}

test('only exact short phrases and known nested business codes; no status inference or substring match', () => {
    for (const [value, expected] of [
        ['余额不足。', '余额不足'], [{ detail: 'Invalid API key.' }, '身份验证失败'],
        [{ error: { type: 'insufficient_quota' } }, '配额不足'], [{ error: { code: 'rate_limit_exceeded' } }, '请求过于频繁'],
        [{ error: { error: { code: 'MODEL_NOT_FOUND' } } }, '模型不存在'], [{ detail: { msg: '模型暂不可用' } }, '模型不可用'],
        [{ error: { message: 'Context length exceeded' } }, '上下文超限'], [{ error: { type: 'overloaded_error' } }, '服务过载'],
        [{ error: { status: 'RESOURCE_EXHAUSTED' } }, '资源已耗尽'], [{ error: { code: 'content_policy_violation' } }, '内容审核未通过'],
    ]) assert.equal(providerReason(value)?.explanation, expected);
    for (const value of [Error('余额不足'), 429, { code: 429, status: '403' }, 'unknown', ' 余额不足\n', '余额不足\u202e',
        { message: '余额不足 ' + poison }, { type: 'CUSTOM', text: '余额不足' }, { error: { code: 'rate_limit_exceeded/CUSTOM' } },
        { choices: [{ message: { content: '余额不足' } }] }, '{"message":"余额不足"', '余额不足' + ' '.repeat(200), poison]) {
        assert.equal(providerReason(value), undefined);
    }
});

test('proxy preserves HTTP, request ID and 429 delay independently of a balance error and mapped local 200', async t => {
    let calls = 0;
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));
    const server = createServer(async (_, res) => {
        calls++;
        const local = { set: (key, value) => res.setHeader(key, value) };
        const upstream = { status: 429, headers: new Headers({ 'Retry-After': '17' }),
            body: Readable.from([Buffer.from(JSON.stringify({ error: { code: 'insufficient_balance', message: '余额不足', metadata: poison } }))]) };
        await readProviderFailure(upstream, local);
        res.writeHead(200, { 'X-ST-Request-Id': 'deadbeef-123' }).end(JSON.stringify({ error: { message: 'Too Many Requests' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    globalThis.location = new URL(`http://127.0.0.1:${server.address().port}`);
    t.after(async () => { delete globalThis.location; await new Promise(resolve => server.close(resolve)); });
    const item = await fail(page(url => fetch(new URL(url, location))), /^上游：余额不足。勿重复提交。#E\d+$/);
    assert.equal(calls, 1);
    assert.match(item.detail, /HTTP 200 · 上游 HTTP 429 · #deadbeef-123.*业务码：insufficient_balance.*Retry-After：17 秒/);
    assert.doesNotMatch(item.detail + item.text, /频率|限流|配额|稍后/);
    assert.doesNotMatch(JSON.stringify(warnings), unsafe);
});

test('Vertex real same-origin 429, unknown local error and explicit 200 remapped to 502 preserve their origins', async t => {
    const server = createServer(async (req, res) => {
        if (req.url === '/local') return res.writeHead(502, { 'X-ST-Provider-Status': 'local' }).end('{"error":{"message":"Invalid API key"}}');
        if (req.url === '/explicit') {
            await readProviderJson(Response.json({ error: { status: 'UNAUTHENTICATED', message: poison } }), { set: (k, v) => res.setHeader(k, v) });
            return res.writeHead(502).end('{"error":{"code":"generation_unknown"}}');
        }
        res.writeHead(429, { 'X-SillyTavern-Vertex-Status': '429', 'Retry-After': '25' }).end('Insufficient Balance');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    globalThis.location = new URL(`http://127.0.0.1:${server.address().port}`);
    t.after(async () => { delete globalThis.location; await new Promise(resolve => server.close(resolve)); });
    const send = (path, pattern) => fail(page(() => fetch(new URL(path, location)), { source: 'vertexai' }), pattern);
    const vertex = await send('/', /^上游：Insufficient Balance。勿重复提交。#E/);
    assert.match(vertex.detail, /HTTP 429 · Vertex AI HTTP 429.*余额不足.*Retry-After：25 秒/);
    assert.doesNotMatch(vertex.detail, /限流|配额|频率/);
    assert.match((await send('/local', /^生成/)).detail, /未取得可核实的上游原因/);
    assert.match((await send('/explicit', /^上游：身份验证失败/)).detail, /HTTP 502 · Vertex AI HTTP 200.*unauthenticated/);
});

test('403, 500 and 200 errors prefer provider semantics; empty, private or partial data never enters history', async t => {
    const local = await localResponses(t);
    const chat = reply => page(local(proxy('chat-completions', reply)));
    const model = await fail(chat(Response.json({ detail: '模型不存在' }, { status: 403 })), /^上游：模型不存在。/);
    assert.doesNotMatch(model.detail, /权限|访问被拒绝/);
    const quota = await fail(chat(Response.json({ error: { type: 'insufficient_quota', message: poison } }, { status: 500 })), /^上游：配额不足。/);
    assert.doesNotMatch(quota.detail, /内部错误|频率/);
    await fail(chat(Response.json({ error: { code: 'invalid_api_key' } })), /^上游：身份验证失败。/);
    for (const body of ['', poison, '余额不足 ' + poison, '模型不存在\nCUSTOM', '{"error":{"message":"余额不足"}',
        JSON.stringify({ error: { message: '余额不足' }, padding: '字'.repeat(6000) })]) {
        const item = await fail(chat(new Response(body, { status: 500 })), /^生成/);
        assert.match(item.detail, /未取得可核实的上游原因/);
    }
});

test('known variable provider templates keep the issue, never the model, group or request ID', () => {
    for (const message of ['No available channel for model PRIVATE under group CUSTOM (distributor) (request id: PRIVATE)',
        '当前分组 CUSTOM 下对于模型 PRIVATE 无可用渠道 (request id: PRIVATE)']) {
        const issue = providerReason({ error: { message, code: 'model_not_found' } });
        assert.equal(issue.message, '无可用渠道');
        assert.doesNotMatch(JSON.stringify(issue), unsafe);
        assert.equal(providerReason(message + ' ' + poison), undefined);
    }
    assert.equal(providerReason("This model's maximum context length is 4096 tokens. However, you requested 6000 tokens.").explanation, '上下文超限');
    assert.equal(providerReason('Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.').explanation, '余额不足');
});

test('incomplete error boundaries, reused exceptions and throwing observers remain isolated', async () => {
    for (const wire of ['data: {"error":{"message":"余额不足"}}', 'event: error\ndata: {"message":"模型不存在"}\n']) {
        const item = await fail(page(new Response(wire), { stream: true }), /^生成/);
        assert.equal(item.provider, undefined);
    }
    const first = Response.json({}, { status: 403 });
    const second = Response.json({}, { status: 429 });
    const error = Error(poison);
    const report = response => diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown', response, error });
    assert.notEqual(report(first).id, report(second).id);
    assert.equal(latest().status, 429);
    const broken = new Response(new ReadableStream({ start(c) { c.error(error); } }), { status: 500 });
    const read = response => diagnostics.readStreamFailure(response, undefined, { onResponse() { throw Error(poison); } }, () => true, 'test');
    await assert.rejects(read(broken), value => value === error);
    assert.equal(latest().status, 500);
    await read(first);
    assert.equal(latest().status, 403);
    assert.doesNotMatch(JSON.stringify(recentRuntimeErrors()), unsafe);
});

test('actual SSE validator and adapter: error events, error frames, successful deltas and tools', async () => {
    for (const wire of ['event: error\ndata: 模型不可用\n\n', 'data: {"error":{"code":"model_unavailable"}}\n\n',
        'data: {"type":"error","detail":"模型不可用"}\n\n']) {
        const p = page(new Response(wire), { stream: true });
        await fail(p, /^上游：模型不可用。/);
        assert.equal(p.tools(), 0);
    }
    const prior = latest();
    const tool_calls = [{ function: { name: 'demo', arguments: '{}' } }];
    const data = { choices: [{ message: { content: '余额不足', tool_calls } }] };
    assert.deepEqual(await page(Response.json(data)).send(), data);
    const delta = { content: '余额不足', tool_calls };
    const p = page(new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`), { stream: true });
    const run = await p.send();
    const received = [];
    for await (const event of run()) received.push(event.text);
    assert.deepEqual(received, ['余额不足']);
    assert.deepEqual([p.calls(), p.tools(), p.notices.length], [1, 1, 0]);
    assert.equal(latest(), prior);
});

test('bounded failed bodies: stalled, failing and cancelled reads discard partial phrases; original local exceptions stay local', async () => {
    let cancelled = 0;
    const stalled = () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('余额不足')); }, cancel() { cancelled++; return new Promise(noop); } });
    await fail(page(new Response(stalled(), { status: 429 })), /^生成/);
    const controller = new AbortController();
    const pending = readErrorBody(stalled(), controller.signal);
    controller.abort();
    assert.equal(await pending, undefined);
    assert.equal(cancelled, 2);
    const error = Error('余额不足');
    const broken = new ReadableStream({ start(c) { c.error(error); } });
    await fail(page(new Response(broken, { status: 500 })), /^生成/);
    const p = page((_, opts) => { opts.onGuardFailure('network'); throw error; });
    await assert.rejects(p.send(), reason => reason === error);
    assert.doesNotMatch(latest().text + latest().detail, /上游：|余额不足/);
    assert.equal(p.calls(), 1);
});

test('real guard does not wait indefinitely on a 503 clone; local rejection still owns its notice', async t => {
    const location = new URL('http://127.0.0.1:12345');
    const window = { fetch: async () => new Response(new ReadableStream(), { status: 503 }) };
    Object.assign(globalThis, { window, location, document: { baseURI: location.href } });
    t.after(() => { delete globalThis.window; delete globalThis.location; delete globalThis.document; });
    installGenerationGuard({ check: async () => true, notice: assert.fail, unknown: assert.fail });
    await fail(page((...args) => window.fetch(...args)), /^生成/);
    window.fetch = async () => Response.json({ error: { code: 'generation_maintenance', message: '余额不足' } }, { status: 503 });
    installGenerationGuard({ check: async () => true, notice: assert.fail, unknown: assert.fail });
    const p = page((...args) => window.fetch(...args));
    await assert.rejects(p.send());
    assert.equal(latest().reason, 'maintenance');
    assert.doesNotMatch(p.notices.join(), /余额不足|上游：/);
    window.fetch = async () => Response.json({ error: { code: 'generation_maintenance' } }, { status: 503, headers: { 'X-ST-Provider-Status': '503' } });
    installGenerationGuard({ check: async () => true, notice: assert.fail, unknown: assert.fail });
    const forwarded = page((...args) => window.fetch(...args));
    await assert.rejects(forwarded.send());
    assert.equal(latest().outcome, 'unknown');
    assert.doesNotMatch(forwarded.notices.join(), /维护|尚未派发/);
});

test('response identity, simultaneous distinct reasons, old scope suppression and unchanged text rejection', async t => {
    const local = await localResponses(t);
    const upstream = body => local(proxy('chat-completions', new Response(body, { status: 403 }), true));
    const a = Promise.withResolvers();
    const first = page(() => a.promise);
    const late = first.send().catch(error => error);
    const second = await fail(page(upstream('余额不足')), /^上游：余额不足/);
    a.resolve(upstream('模型不存在'));
    assert.notEqual(diagnostics.runtimeErrorFor(await late).id, second.id);
    assert.match(first.notices[0], /模型不存在/);
    assert.equal(recentRuntimeErrors().length, 2);
    const b = Promise.withResolvers();
    const stale = page(() => b.promise);
    const prior = stale.send().catch(error => error);
    invalidateRuntimeScope();
    b.resolve(upstream('余额不足'));
    assert.ok(diagnostics.hasChatCompletionNotice(await prior));
    assert.deepEqual(stale.notices, []);
    assert.equal(latest(), undefined);
    const forged = diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'failed', outcome: 'unknown',
        response: Response.json({}), provider: { message: '余额不足' }, error: Error('余额不足') });
    assert.doesNotMatch(forged.text, /上游：|余额不足/);
    const data = { error: { message: '模型不存在' } };
    const response = await local(proxy('kobold', Response.json(data, { status: 500 }), true));
    await assert.rejects(page(response, { api: 'kobold' }).send(), error => { assert.deepEqual(error, data); return true; });
    const report = response => diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', outcome: 'unknown', reason: 'http', response });
    assert.match(report(response).text, /^上游：模型不存在/);
    assert.doesNotMatch(report(new Response(null, { status: 500 })).text, /上游：/);
});

test('unmarked same-origin HTTP errors and local wrappers are not provider evidence', async t => {
    const local = await localResponses(t);
    for (const [status, body] of [[403, 'Forbidden'], [401, 'Unauthorized'], [500, '余额不足'],
        [502, '{"error":{"message":"模型不存在"}}'], [200, '{"error":{"message":"Forbidden"}}']]) {
        const item = await fail(page(local({ status, body })), /^生成/);
        assert.match(item.detail, /未取得可核实的上游原因/);
        assert.equal(item.provider, undefined);
    }
    const response = await local({ status: 403, body: '{"error":{"message":"Forbidden"}}' });
    await assert.rejects(page(response, { api: 'kobold' }).send());
    const item = diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown', response });
    assert.equal(item.provider, undefined);
    await fail(page(local(proxy('chat-completions', new Response('Forbidden', { status: 403 }), true))), /^上游：Forbidden。/);
    const wrapped = await local(proxy('chat-completions', new Response(poison, { status: 403, statusText: 'Forbidden' })));
    await fail(page(wrapped), /^生成/);
});

test('generation proxies bound and redact failed streams, preserve read-error mapping and never resubmit', async t => {
    const logs = [];
    for (const method of ['warn', 'error', 'info', 'debug']) t.mock.method(console, method, (...args) => logs.push(args.map(String)));
    const broken = () => new Response(new ReadableStream({ start(c) { c.error(Error(poison)); } }), { status: 401 });
    await assert.rejects(readProviderFailure(broken(), {}), error => error.message === poison);
    const names = ['text-completions', 'novelai', 'kobold', 'chat-completions'];
    await Promise.all(names.map(async name => {
        const failed = await proxy(name, broken(), true);
        assert.equal(failed.status, 400);
        assert.equal(failed.body, undefined);
        const once = await proxy(name, broken());
        assert.equal(once.status, name === 'chat-completions' ? 502 : 200);
        assert.equal(once.headers.has('X-ST-Provider-Error'), false);
        const huge = await proxy(name, new Response('余额不足' + '字'.repeat(6000), { status: 500 }), true);
        assert.equal(huge.body, '');
        assert.equal(huge.headers.has('X-ST-Provider-Error'), false);
        const normal = await proxy(name, new Response(JSON.stringify({ error: { message: '余额不足', extra: poison } }), { status: 429 }), true);
        assert.equal(normal.status, 429);
        assert.deepEqual(JSON.parse(decodeURIComponent(normal.headers.get('X-ST-Provider-Error'))), { message: '余额不足' });
        assert.doesNotMatch(JSON.stringify([...normal.headers]), unsafe);
        const body = new Readable({ read() {} });
        body.push(Buffer.from('余额不足'));
        const stalled = await proxy(name, { status: 503, body, headers: new Headers() }, true);
        assert.ok(body.destroyed);
        assert.equal(stalled.status, 503);
        assert.equal(stalled.body, '');
        assert.equal(stalled.headers.has('X-ST-Provider-Error'), false);
    }));
    assert.doesNotMatch(JSON.stringify(logs), unsafe);
});

test('text, NovelAI and Kobold failed handshakes use the owning response and never toast raw messages', async t => {
    const local = await localResponses(t);
    const adapters = declarations('script', ['sendStreamingRequest']) + '\n'
        + declarations('scripts/kai-settings', ['generateKoboldWithStreaming']) + '\n'
        + declarations('scripts/nai-settings', ['generateNovelWithStreaming']) + '\n'
        + declarations('scripts/textgen-settings', ['generateTextGenWithStreaming', 'tryParseStreamingError']);
    for (const [api, name] of [['textgenerationwebui', 'text-completions'], ['novel', 'novelai'], ['kobold', 'kobold']]) {
        const controller = new AbortController();
        const reply = await local(proxy(name, Response.json({ error: { code: 'insufficient_balance', message: poison } }, { status: 429 }), true));
        let observed, calls = 0;
        const scope = { ...diagnostics, main_api: api, abortController: controller, streamingProcessor: { abortController: controller },
            nai_settings: { streaming_novel: true }, getRequestHeaders: noop, toastr: { error: assert.fail }, fetchGeneration: () => { calls++; return reply; } };
        const send = Function(...Object.keys(scope), `'use strict';\n${adapters}\nreturn sendStreamingRequest;`)(...Object.values(scope));
        await assert.rejects(send('normal', {}, { onResponse: value => { observed = value; } }),
            error => error.message === 'Got response status 429' && !unsafe.test(error.message));
        assert.equal(calls, 1);
        assert.equal(observed, reply);
        const item = diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown', response: observed });
        assert.match(item.text, /^上游：余额不足。勿重复提交。#E/);
        assert.doesNotMatch(JSON.stringify(item), unsafe);
    }
});

test('429 metadata survives failed reads in every proxy, including zero Retry-After', async t => {
    const local = await localResponses(t);
    const logs = [];
    for (const method of ['warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args.map(String)));
    for (const name of ['chat-completions', 'text-completions', 'novelai', 'kobold']) {
        for (const stream of [false, true]) {
            const retry = stream ? '0' : '12';
            const broken = new ReadableStream({ start(c) { c.error(Error(poison)); } });
            const result = await proxy(name, new Response(broken, { status: 429, headers: { 'Retry-After': retry } }), stream);
            assert.equal(result.headers.get('X-ST-Provider-Status'), '429');
            assert.equal(result.headers.get('Retry-After'), retry);
            const response = await local(result);
            const item = diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', outcome: 'unknown', response,
                reason: response.ok ? 'failed' : 'http' });
            assert.equal(item.provider, undefined);
            assert.match(item.detail, new RegExp(`上游 HTTP 429.*Retry-After：${retry} 秒`));
        }
    }
    assert.doesNotMatch(JSON.stringify([logs, recentRuntimeErrors()]), unsafe);
});

test('oversize parsed 200 errors and SSE frames lose evidence; invalid UTF-8 preserves legacy status and throws', async t => {
    const local = await localResponses(t);
    const data = { error: { message: '余额不足', code: 'insufficient_balance' }, padding: '字'.repeat(6000) + poison };
    assert.equal(providerReason(data), undefined);
    const result = await proxy('chat-completions', Response.json(data));
    assert.equal(result.headers.get('X-ST-Provider-Error'), null);
    await fail(page(local(result)), /^生成/);
    await fail(page(new Response(`data: ${JSON.stringify(data)}\n\n`), { stream: true }), /^生成/);
    const bytes = Buffer.concat([Buffer.from('{"error":{"message":"余额不足"},"extra":"'), Buffer.from([255]), Buffer.from('"}')]);
    const reply = await proxy('kobold', new Response(bytes, { status: 429 }));
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.has('X-ST-Provider-Error'), false);
    assert.equal(JSON.parse(reply.body).error.message, bytes.toString());
    await assert.rejects(page(new Response(bytes, { status: 429 }), { api: 'kobold' }).send(), error => {
        assert.deepEqual(error, JSON.parse(bytes.toString()));
        return true;
    });
});

test('established text, NovelAI and Kobold streams: one owned notice, original errors, clean normal tokens', async () => {
    const adapters = declarations('script', ['sendStreamingRequest', 'StreamingProcessor']) + '\n' + code + '\n'
        + declarations('scripts/kai-settings', ['generateKoboldWithStreaming']) + '\n'
        + declarations('scripts/nai-settings', ['generateNovelWithStreaming']) + '\n'
        + declarations('scripts/textgen-settings', ['generateTextGenWithStreaming', 'tryParseStreamingError']);
    for (const api of ['textgenerationwebui', 'novel', 'kobold']) {
        const tc = api === 'textgenerationwebui';
        const normal = tc ? 'data: {"message":"模型不存在","choices":[{"text":"余额不足"}]}\n\ndata: [DONE]\n\n' : 'data: {"token":"余额不足"}\n\n';
        for (const wire of [normal, `data: ${JSON.stringify({ error: { message: poison, code: 'model_not_found' } })}\n\n`,
            'event: error\ndata: 模型不存在\n\n', ...(tc ? [`data: ${JSON.stringify({ message: poison })}\n\n`] : [])]) {
            const controller = new AbortController(), notices = [], logs = [];
            let calls = 0, caught;
            const processor = { abortController: controller, messageId: 0, checkTarget: () => true, onErrorStreaming: noop };
            const scope = { ...diagnostics, createStreamCheck, power_user: {}, main_api: api, abortController: controller,
                streamingProcessor: processor, nai_settings: { streaming_novel: true }, getRequestHeaders: noop, parseNovelAILogprobs: noop,
                parseTextgenStreamingLogprobs: noop, getCurrentChatId: noop, getStoppingStrings: noop, chat: [{}], Stopwatch: class {},
                toastr: { error: text => notices.push(text) }, generationNotice: text => notices.push(text), console: { error: (...args) => logs.push(args.map(String)) },
                fetchGeneration: () => { calls++; return new Response(wire); } };
            const [send, generate] = Function(...Object.keys(scope), `'use strict';\n${adapters}\nreturn [sendStreamingRequest, StreamingProcessor.prototype.generate];`)(...Object.values(scope));
            const run = await send('normal', { api_type: 'generic' }, { onChatFailure: text => { processor.chatFailure = text; } });
            if (wire === normal) {
                assert.deepEqual((await Array.fromAsync(run())).map(e => e.text), ['余额不足']);
                assert.equal(processor.chatFailure, undefined);
                assert.deepEqual(notices, []);
            } else {
                processor.generator = async function* () { try { yield* run(); } catch (error) { caught = error; throw error; } };
                await generate.call(processor);
                assert.equal(diagnostics.runtimeErrorFor(caught), latest());
                assert.deepEqual(notices, [latest().text]);
                if (wire.startsWith('data: {"message"')) assert.equal(caught.message, 'Text completion stream error');
                else assert.match(notices[0], /^上游：模型不存在。勿重复提交。#E/);
                assert.match(notices[0], /#E\d+$/);
            }
            assert.equal(calls, 1);
            assert.doesNotMatch(JSON.stringify([logs, notices, recentRuntimeErrors()]), unsafe);
        }
    }
});
