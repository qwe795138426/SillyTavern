import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { requestDiagnostics, recentRequests } from '../src/request-diagnostics.js';

test('diagnostics isolate users, redact bodies, and bound retention and steps', t => {
    const user = { profile: { handle: 'test' }, directories: { root: 'private' } };
    const other = { ...user, profile: { handle: 'other' } };
    let now = 10000;
    t.mock.method(Date, 'now', () => now);
    for (let i = 0; i < 40; i++) {
        const req = { user, path: '/api/plugins/anima-rag/query', method: 'POST', body: { secret: 'private' } };
        const res = Object.assign(new EventEmitter(), { setHeader: (k, v) => { res.id = v; }, statusCode: 200 });
        requestDiagnostics(req, res, () => {});
        req.recordProviderStep('private', 404, 10);
        req.recordProviderStep('embedding', 404, 10);
        for (let j = 0; j < 10; j++) req.recordProviderStep('rerank', 429, 20);
        res.emit('finish');
        res.emit('close');
        assert.equal(recentRequests(user)[0].id, res.id);
    }
    const rows = recentRequests(user);
    assert.equal(rows.length, 32);
    assert.equal(rows[0].steps.length, 8);
    assert.deepEqual(rows[0].steps.slice(0, 2).map(step => step.code), [404, 429]);
    assert.doesNotMatch(JSON.stringify(rows), /private|secret/);
    assert.deepEqual(recentRequests(other), []);
    now += 1800001;
    assert.deepEqual(recentRequests(user), []);
});
