import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { updateEffect, describeEffects } from '../src/background-effects.js';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anima-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const user = { directories: { root }, profile: { handle: 'test' } };
    const file = path.join(root, 'a.jsonl');
    const last = { mes: 'synthetic', is_user: false, swipe_id: 0 };
    fs.writeFileSync(file, '{}\n' + JSON.stringify(last));
    const reply = createHash('sha256').update(JSON.stringify(effectInput([last]))).digest('hex');
    const body = { ordinary: true, version: 'v1', reply, op: 'anima.status', trace: true };
    const rpc = (action, extra, proxy = false) => updateEffect(user, file, 'v1', { ...body, action, ...extra }, undefined, proxy);
    body.token = rpc('claim').token;
    assert.equal(rpc('start').state, 'running');
    const dir = path.join(root, '.background-effects');
    const read = () => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
    const row = () => describeEffects(read(), 'v1')[0];
    return { rpc, read, row, body };
}

test('legacy trace is redacted, does not authorize dispatch and does not refresh the lease', t => {
    const { rpc, read, row } = fixture(t);
    const time = read().tasks['anima.status'].time;
    assert.equal(rpc('dispatch', {}, true).state, 'stale');
    rpc('progress', { phase: 'first' });
    rpc('progress', { phase: 'http', httpStatus: 429 });
    assert.equal(rpc('progress', { phase: 'PRIVATE' }).state, 'stale');
    assert.equal(read().tasks['anima.status'].time, time);
    rpc('unknown');
    assert.equal(row().httpStatus, 429);
    assert.equal(row().lastStage, 'http');
    assert.ok(row().firstMs >= 0);
    assert.ok(!JSON.stringify(row()).includes('token'));
    assert.equal(rpc('claim').state, 'unknown');
    assert.equal(rpc('recover').state, 'unavailable');
});

test('live status can wait beyond five minutes without replay or losing first-byte timing', t => {
    const { rpc, read, row } = fixture(t);
    const started = read().tasks['anima.status'].time;
    const now = Date.now;
    try {
        let elapsed = 0;
        Date.now = () => started + elapsed;
        for (elapsed = 90000; elapsed <= 1800000; elapsed += 90000) {
            assert.equal(rpc('renew', { token: 'wrong' }).state, 'stale');
            assert.equal(rpc('renew').state, 'running');
            assert.equal(rpc('claim').state, 'busy');
        }
        rpc('progress', { phase: 'first' });
        assert.equal(row().firstMs, elapsed);
        assert.equal(rpc('check').state, 'running');
        assert.equal(rpc('done').state, 'done');
        assert.equal(rpc('renew').state, 'stale');
        assert.equal(rpc('claim').state, 'done');
    } finally { Date.now = now; }
});

test('recovery rotates the token, excludes concurrent recovery and never grants dispatch', t => {
    const { rpc, row, read, body } = fixture(t);
    const data = { hp: 7, marker: 'PRIVATE' };
    rpc('checkpoint', { data });
    assert.ok(!JSON.stringify(read()).includes('PRIVATE'));
    assert.equal(row().recoverUntil, undefined);
    rpc('unknown');
    const recoverUntil = row().recoverUntil;
    assert.ok(recoverUntil > Date.now());
    assert.equal(describeEffects(read(), 'v2')[0].recoverUntil, undefined);
    assert.equal(rpc('recover', { recoverUntil, version: 'v2' }).state, 'stale');
    assert.equal(rpc('recover', { recoverUntil, reply: 'new' }).state, 'stale');
    assert.equal(rpc('recover', { recoverUntil: recoverUntil - 1 }).state, 'unavailable');
    const result = rpc('recover', { recoverUntil });
    assert.deepEqual(result.data, data);
    assert.notEqual(result.token, body.token);
    assert.equal(rpc('done').state, 'stale');
    assert.equal(rpc('recover', { recoverUntil }).state, 'unavailable');
    body.token = result.token;
    assert.equal(rpc('dispatch', {}, true).state, 'stale');
    rpc('progress', { phase: 'written' });
    rpc('unknown');
    assert.equal(row().recoverUntil, undefined);
    assert.equal(rpc('recover', { recoverUntil }).state, 'unavailable');
    assert.equal(rpc('claim').state, 'unknown');
});

test('expired lease permits only checkpoint recovery, never model replay; cache expires', t => {
    const { rpc, read, row } = fixture(t);
    rpc('checkpoint', { data: { hp: 3 } });
    const started = read().tasks['anima.status'].time;
    const now = Date.now;
    try {
        Date.now = () => started + 301000;
        assert.equal(row().expired, true);
        assert.equal(rpc('renew').state, 'unknown');
        assert.equal(row().state, 'unknown');
        const recoverUntil = row().recoverUntil;
        assert.ok(recoverUntil > Date.now());
        Date.now = () => recoverUntil + 1;
        assert.equal(row().recoverUntil, undefined);
        assert.equal(rpc('recover', { recoverUntil }).state, 'unavailable');
        assert.equal(rpc('claim').state, 'unknown');
    } finally { Date.now = now; }
});
