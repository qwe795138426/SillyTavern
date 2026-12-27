import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { subscribeBackgroundPolling } from '../public/scripts/util/background-polling.js';
import { createRuntimeScheduler } from '../public/scripts/util/runtime-scheduler.js';
import { pageBus } from '../public/scripts/util/runtime-bus.js';
import { assertTaskReadActive, captureRuntimeScope, requestTaskList, fetchTaskList, reportTaskFailure, recentRuntimeErrors, reportRuntimeError, runtimeErrors, subscribeRuntimeErrors } from '../public/scripts/runtime-errors.js';

const failure = { component: 'service', stage: 'activate', reason: 'missing', outcome: 'not_sent' };

test('only fixed labels are rendered; revoked proxies, poisoned fields and subscriber faults are isolated', () => {
    const poison = () => { throw Error('private'); };
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const remove = subscribeRuntimeErrors(poison);
    try {
        for (const value of [null, undefined, false, Symbol(), 'secret', proxy, { get stage() { poison(); } }, Object.create(null)]) {
            assert.equal(runtimeErrors.report(value), undefined);
            assert.equal(reportRuntimeError(value), undefined);
            assert.ok(reportRuntimeError({ ...failure, error: value }));
        }
        for (const field of ['component', 'stage', 'reason', 'outcome']) {
            for (const value of ['__proto__', 'constructor', 'toString', '<img>', proxy, { toString: poison }]) {
                assert.equal(reportRuntimeError({ ...failure, [field]: value }), undefined);
            }
        }
        const fake = { ...failure, component: 'hosting', outcome: 'unknown', reason: 'http', message: 'private', text: 'secret',
            response: { status: 401, headers: { get: () => 'deadbeef-123' } }, status: 409, requestId: 'deadbeef-123', get error() { poison(); } };
        const text = runtimeErrors.report(fake);
        assert.match(text, /^插件报告 启动.*可能已计费.*勿重复提交。#E\d+$/);
        assert.match(recentRuntimeErrors()[0].detail, /^插件报告.*可能已计费.*勿重复提交.*任务管理 #E\d+/);
        assert.doesNotMatch(JSON.stringify(recentRuntimeErrors()), /private|secret|deadbeef|HTTP 401|HTTP 409|<img>/);
        assert.equal(recentRuntimeErrors()[0].component, 'plugin');
        assert.equal(runtimeErrors.report({ ...failure, reason: 'cancelled' }), undefined);
    } finally { remove(); }
});

test('inner evidence survives outer catch without inspecting or modifying a thrown object', () => {
    const error = Object.freeze({ get message() { throw Error('private'); }, code: 'VERSION' });
    const item = reportRuntimeError({ ...failure, reason: 'http', response: new Response('secret', { status: 503 }), error });
    assert.equal(item.status, 503);
    assert.equal(reportRuntimeError({ ...failure, error, reason: 'failed' }), item);
    assert.equal(Object.isFrozen(item), true);
    assert.match(item.text, /HTTP 503/);
    assert.doesNotMatch(item.text, /secret|private|VERSION/);
});

test('short repeats merge, different outcomes stay separate, snapshot mutation cannot change bounded history', t => {
    let now = Date.now() + 10000;
    t.mock.method(Date, 'now', () => now);
    const first = reportRuntimeError(failure);
    now += 1000;
    const second = reportRuntimeError(failure);
    assert.equal(first.id, second.id);
    assert.equal(second.count, 2);
    assert.notEqual(reportRuntimeError({ ...failure, outcome: 'failed' }).id, first.id);
    for (let i = 0; i < 40; i++) {
        now += 6000;
        reportRuntimeError(failure);
    }
    const history = recentRuntimeErrors();
    assert.equal(history.length, 32);
    assert.equal(new Set(history.map(item => item.id)).size, 32);
    assert.ok(history.every(item => item.count === 1 && item.id !== first.id));
    history.pop();
    assert.equal(recentRuntimeErrors().length, 32);
});

test('Vertex headers and status fields cannot be supplied by plugin reports or synthetic response properties', () => {
    const response = new Response('secret', { status: 400, headers: { 'X-SillyTavern-Vertex-Status': '429', 'Retry-After': '30' } });
    Object.defineProperty(response, 'url', { value: 'https://private/' });
    const input = { component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown', vertex: true, response, upstreamStatus: 429 };
    const item = reportRuntimeError(input);
    assert.deepEqual([item.status, item.upstreamStatus], [400, undefined]);
    assert.doesNotMatch(item.text + item.detail, /Vertex|429|等待|private|secret/);
    assert.doesNotMatch(runtimeErrors.report(input), /Vertex|HTTP|429|等待|private|secret/);
});

test('diagnostic reports, copied items and spoofed bus IDs cannot own a list read', () => {
    const signal = new AbortController().signal;
    for (const [component, stage, outcome, expected] of [
        ['background', 'status', 'unknown', /状态接口.*可能已计费，勿重复提交/],
        ['generation', 'dispatch', 'not_sent', /尚未派发/],
        ['save', 'save', 'rejected', /已拒绝/],
        ['save', 'save', 'unconfirmed', /结果未知，勿重复提交/],
        ['tasks', 'cancel', 'unconfirmed', /取消任务.*结果未知/],
        ['tasks', 'review', 'unconfirmed', /人工核对.*结果未知/],
        ['tasks', 'recover', 'unconfirmed', /恢复.*结果未知/],
        ['tasks', 'list', 'failed', /任务列表.*超时/],
    ]) {
        const input = { component, stage, outcome, reason: 'timeout', signal, retries: 0, action: 'scheduled', delayMs: 1 };
        const item = reportRuntimeError(input);
        assert.equal(item.suggestion, '不自动重发');
        assert.equal(item.action, undefined);
        assert.match(item.text, expected);
        assert.match(item.text, /。#E\d+$/);
        assert.match(item.detail, /等待超时.*任务管理 #E/);
        if (outcome !== 'unknown') assert.doesNotMatch(item.text + item.detail, /计费/);
        assert.doesNotMatch(runtimeErrors.report({ ...input, ...item }), /重查/);
    }
    for (const error of [new TypeError(), Object.assign(new Error(), { code: 'TIMEOUT' }), { code: 'HANDLER_FAILED', id: 5 }]) {
        for (const response of [undefined, new Response(null, { status: 503 }), { get status() { throw Error('private'); } }]) {
            const item = reportTaskFailure({ stage: 'list', signal, response, error, callId: 5 });
            assert.equal(item.suggestion, '不自动重发');
            for (const key of ['action', 'schedule', 'confirm', 'delayMs', 'plan']) assert.equal(item[key], undefined);
        }
    }
    assert.deepEqual(Object.keys(runtimeErrors), ['report']);
});

test('short refusal notices preserve the action as well as the result', () => {
    for (const [reason, advice] of [['protocol', /保留草稿并刷新/], ['maintenance', /等待维护解除/]]) {
        for (const outcome of ['not_sent', 'rejected']) {
            const item = reportRuntimeError({ component: 'generation', stage: 'check', reason, outcome });
            assert.match(item.text, advice);
            assert.match(item.text, outcome === 'not_sent' ? /尚未派发/ : /已拒绝/);
        }
    }
});

const headers = () => ({});
const path = '/api/background-generation/tasks';
async function fixture(t) {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    // Advance the page's monotonic clock without advancing Node's HTTP timers.
    const timers = new Map();
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
        if (run.name !== 'wake') return set(run, ms, ...args);
        const handle = {};
        timers.set(handle, { at: now + ms, run });
        return handle;
    });
    t.mock.method(globalThis, 'clearTimeout', handle => {
        if (!timers.delete(handle)) clear(handle);
    });
    const state = { status: 503, calls: 0, advance(ms) {
        now += ms;
        for (const [handle, timer] of timers) {
            if (timer.at > now) continue;
            timers.delete(handle);
            timer.run();
        }
    } };
    const server = createServer((req, res) => {
        state.calls++;
        assert.equal(req.url, path);
        res.writeHead(state.status, { 'Retry-After': state.header ?? '0', 'X-ST-Request-Id': 'deadbeef-123', 'X-SillyTavern-Vertex-Status': '429' });
        res.end(state.status === 200 ? JSON.stringify({ tasks: [] }) : 'private');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    globalThis.location = new URL(`http://127.0.0.1:${server.address().port}`);
    const native = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => {
        assert.equal(url, path);
        assert.deepEqual(JSON.parse(options.body), { action: 'list', page: 0 });
        if (state.error) return Promise.reject(state.error);
        return native(new URL(url, globalThis.location), options);
    });
    t.after(async () => { delete globalThis.location; await new Promise(resolve => server.close(resolve)); });
    globalThis.document = Object.assign(new EventTarget(), { hidden: false });
    globalThis.window = new EventTarget();
    state.clock = subscribeBackgroundPolling({ pause() {}, resume() {} });
    t.after(() => { state.clock.dispose(); delete globalThis.document; delete globalThis.window; });
    state.read = (plan, signal = new AbortController().signal) => requestTaskList(0, headers, signal, state.bus, plan);
    state.response = () => native(new URL(path, globalThis.location));
    return state;
}

test('only the transport timeout can authorize a timeout retry', async t => {
    const { signal } = new AbortController();
    for (const error of [new TypeError(), Object.assign(new Error(), { code: 'TIMEOUT' })]) {
        assert.equal((await requestTaskList(0, () => { throw error; }, signal)).plan, undefined);
    }
    const timeout = new AbortController();
    t.mock.method(AbortSignal, 'timeout', ms => {
        assert.equal(ms, 15000);
        return timeout.signal;
    });
    t.mock.method(globalThis, 'fetch', async () => {
        timeout.abort(new DOMException('private', 'TimeoutError'));
        throw timeout.signal.reason;
    });
    const { plan } = await requestTaskList(0, headers, signal);
    assert.equal(plan.delayMs, 10000);
    assert.equal(plan.item.reason, 'timeout');
});

test('a forged, inactive or disposed clock cannot announce or authorize a retry', async t => {
    const f = await fixture(t);
    f.error = new TypeError();
    const { plan } = await f.read();
    const disposed = subscribeBackgroundPolling({ pause() {}, resume() {} });
    disposed.dispose();
    for (const timer of [null, { active: true, schedule() {} }, { active: true, schedule: () => true },
        { ...f.clock }, { get active() { throw Error('private'); } }, disposed]) {
        assert.equal(plan.schedule(timer, () => {}), undefined);
    }
    assert.equal(plan.schedule(f.clock, null), undefined);
    document.hidden = true;
    assert.equal(plan.schedule(f.clock, () => {}), undefined);
    document.hidden = false;
    f.advance(10000);
    assert.deepEqual(await f.read(plan), {});
    assert.equal(recentRuntimeErrors()[0], plan.item);
    assert.equal(plan.item.action, 'pending');
    assert.doesNotMatch(plan.item.text + plan.item.detail, /实际：|已安排/);
    assert.doesNotMatch(plan.item.text, /秒后重查/);
    assert.match(plan.schedule(f.clock, () => {}).text, /10 秒后重查/);
    f.clock.cancel();
    f.advance(10000);
    assert.deepEqual(await f.read(plan), {});
    plan.stop();
});

test('the transport alone binds a failure; the first deadline and resumed deadline cannot be shortened', async t => {
    const f = await fixture(t);
    f.error = new TypeError('private');
    const { plan } = await f.read();
    assert.ok(Object.isFrozen(plan));
    assert.equal(plan.retain, true);
    assert.equal(plan.delayMs, 10000);
    assert.doesNotMatch(plan.item.text, /秒后|计费/);
    let wakes = 0;
    assert.match(plan.schedule(f.clock, () => wakes++, 1).text, /10 秒后重查。#E/);
    f.advance(5900);
    assert.match(plan.pause().detail, /建议至少等待 10 秒.*实际：重查已暂停.*0 次/);
    assert.match(plan.schedule(f.clock, () => wakes++, 0).text, /5 秒后重查/);
    f.advance(4099);
    assert.equal(wakes, 0);
    assert.deepEqual(await f.read(plan), {});
    f.advance(1);
    assert.equal(wakes, 1);
    f.error = undefined;
    f.status = 200;
    assert.deepEqual(await f.read({ ...plan }), {});
    assert.deepEqual(await requestTaskList(1, headers, new AbortController().signal, undefined, plan), {});
    const { result, confirm } = await f.read(plan);
    assert.deepEqual(result, { tasks: [] });
    assert.equal(recentRuntimeErrors()[0].action, 'executed');
    assert.match(confirm().detail, /任务列表已更新.*1 次/);
    assert.deepEqual(await f.read(plan), {});
    assert.equal(f.calls, 1);
    assert.doesNotMatch(JSON.stringify(recentRuntimeErrors()), /private/);
});

test('stop and cancellation are terminal even after a successful read awaiting display', async t => {
    const f = await fixture(t);
    for (const after of [false, true]) {
        for (const abort of [false, true]) {
            f.status = 503;
            const owner = new AbortController();
            const { plan } = await f.read(undefined, owner.signal);
            plan.schedule(f.clock, () => {});
            f.advance(10000);
            f.status = 200;
            const success = after && await f.read(plan);
            if (abort) owner.abort();
            else plan.stop();
            if (after) assert.ok(!success.confirm());
            assert.equal(plan.schedule(f.clock, () => {}), undefined);
            assert.deepEqual(await f.read(plan), {});
            assert.equal(recentRuntimeErrors()[0].action, 'stopped');
        }
    }
});

test('only transient reads get bounded suggestions, isolated by actual request', async t => {
    const f = await fixture(t);
    let previous;
    for (const delay of [10000, 20000, 40000, undefined]) {
        const { plan, error } = await f.read(previous);
        assert.ok(plan, error ?? `Expected plan with delay ${delay}`);
        assert.notEqual(plan.item.id, previous?.item.id);
        assert.equal(plan.delayMs, delay);
        if (delay) {
            let due = false;
            assert.equal(plan.schedule(f.clock, () => { due = true; }).action, 'scheduled');
            f.advance(delay);
            assert.ok(due, `Expected clock wake after ${delay}`);
        } else assert.equal(plan.schedule(f.clock, () => {}), undefined);
        previous = plan;
    }
    for (const status of [401, 403, 404, 409]) {
        f.status = status;
        const { plan } = await f.read();
        assert.equal(plan.delayMs, undefined);
        assert.equal(plan.retain, false);
    }
    for (const error of [new Error('network'), { name: 'TimeoutError', code: 'TIMEOUT' }, new DOMException('private', 'TimeoutError')]) {
        f.error = error;
        assert.equal((await f.read()).plan.delayMs, undefined);
    }
});

test('same-origin native Retry-After is a floor, not a timer overflow or an automatic Vertex retry', async t => {
    const f = await fixture(t);
    f.status = 429;
    const now = Date.UTC(2030, 0, 1) + 1;
    t.mock.method(Date, 'now', () => now);
    for (const [value, delay] of [['25', 25000], ['2', 10000], [new Date(now + 22000).toUTCString(), 22000],
        [new Date(now - 2000).toUTCString(), 10000], ['private', 10000], ['2147484', undefined], ['99999999999999999999', undefined]]) {
        f.header = value;
        const response = await f.response();
        assert.equal((await f.read()).plan.delayMs, delay);
        assert.equal(response.bodyUsed, false);
        const item = reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', vertex: true, response, outcome: 'unknown' });
        assert.equal(item.action, undefined);
        assert.match(item.detail, /HTTP 429 · Vertex AI HTTP 429 · #deadbeef-123.*未取得可核实的上游原因.*不自动重发/);
        if (value === '25') {
            assert.match(item.detail, /Retry-After：25 秒/);
            assert.match(item.text, /HTTP 429 接口返回错误，可能已计费，勿重复提交。#E/);
        }
        assert.doesNotMatch(item.text, /deadbeef|秒后重查/);
    }
});

test('the real bus binds panel reads, never payloads, fabricated bus failures or synthetic responses', async t => {
    const f = await fixture(t);
    const source = readFileSync(new URL('../public/scripts/st-context.js', import.meta.url), 'utf8');
    const start = source.indexOf("pageBus.expose('st.server'");
    const background = readFileSync(new URL('../public/scripts/background-generation.js', import.meta.url), 'utf8')
        .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    const host = Function('assertTaskReadActive', 'fetchTaskList', 'captureRuntimeScope', 'getRequestHeaders', `${background}
        return { installBackgroundScheduling, fetchBackgroundTaskList };`)(assertTaskReadActive, fetchTaskList, captureRuntimeScope, headers);
    const registration = Function('pageBus', 'fetchTaskList', 'getRequestHeaders', 'return ' + source.slice(start, source.indexOf('\n});', start) + 4))(pageBus, host.fetchBackgroundTaskList, headers);
    t.after(registration.dispose);
    t.after(host.installBackgroundScheduling({ scheduler: createRuntimeScheduler(), getAccount: () => 'owner', statusOnly: true }));
    const { signal } = new AbortController();
    await assert.rejects(pageBus.api.call('st.server', 'tasks', { signal, retries: 3 }), { code: 'HANDLER_FAILED' });
    assert.equal(recentRuntimeErrors()[0].action, undefined);
    f.bus = { call: () => { throw new TypeError('private'); } };
    assert.equal((await f.read()).plan, undefined);
    f.bus = pageBus.api;
    const { plan, error } = await f.read();
    assert.equal(plan.item, reportTaskFailure({ stage: 'list', error }));
    assert.equal(plan.delayMs, 10000);
    assert.equal(plan.item.status, 503);
    assert.equal(error.code, 'HANDLER_FAILED');
    plan.schedule(f.clock, () => {});
    f.advance(10000);
    f.status = 200;
    assert.equal((await f.read(plan)).confirm().action, 'recovered');
    assert.deepEqual(await f.read(undefined, AbortSignal.abort()), {});
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
    assert.equal((await f.read()).plan, undefined);
});
