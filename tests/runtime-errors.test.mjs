import assert from 'node:assert/strict';
import test from 'node:test';
import { recentRuntimeErrors, reportRuntimeError, runtimeErrors, subscribeRuntimeErrors } from '../public/scripts/runtime-errors.js';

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
        assert.match(text, /^插件报告.*可能已计费.*勿重复提交.*任务管理 #E\d+$/);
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
    assert.doesNotMatch(item.text, /Vertex|429|等待|private|secret/);
    assert.doesNotMatch(runtimeErrors.report(input), /Vertex|HTTP|429|等待|private|secret/);
});
