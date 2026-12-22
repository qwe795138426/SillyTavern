import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { updateEffect, describeEffects } from '../src/background-effects.js';

function fixture(t, scheduled = false) {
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
    if (scheduled) assert.equal(rpc('progress', { phase: 'queue' }).state, 'reserved');
    assert.equal(rpc('start').state, 'running');
    const dir = path.join(root, '.background-effects');
    const read = () => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
    const row = () => describeEffects(read(), 'v1')[0];
    return { rpc, read, row, body, user, file };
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

for (const telemetry of [false, true]) test(`late status checkpoint is manual only${telemetry ? ' after delayed telemetry' : ''}`, t => {
    const { rpc, read, row, body, user, file } = fixture(t, true);
    assert.equal(rpc('dispatch', {}, true).state, 'running');
    const before = read();
    const expired = before.tasks[body.op].time + 300000;
    t.mock.method(Date, 'now', () => expired);
    assert.equal(row().expired, true);
    const data = { hp: 8, marker: 'PRIVATE' };
    const request = { ...body, action: 'checkpoint', data };
    assert.equal(updateEffect({ ...user, profile: { handle: 'other' } }, file, 'v1', request).state, 'unavailable');
    assert.equal(updateEffect(user, file + '.other', 'v1', request).state, 'unavailable');
    assert.equal(updateEffect(user, file, 'v2', request).state, 'stale');
    for (const extra of [{ token: 'other' }, { token: undefined }, { version: 'v2' }, { reply: 'other' }]) {
        assert.equal(rpc('checkpoint', { data, ...extra }).state, 'stale');
    }
    assert.equal(rpc('checkpoint', { data, ordinary: false }).state, 'unavailable');
    assert.deepEqual(read(), before);
    if (telemetry) {
        assert.equal(rpc('renew').state, 'unknown');
        assert.equal(rpc('progress', { phase: 'parsed' }).state, 'unknown');
    }
    assert.deepEqual(rpc('checkpoint', { data }), { state: 'unknown' });
    const saved = read();
    assert.equal(saved.tasks[body.op].state, 'unknown');
    assert.equal(saved.tasks[body.op].token, undefined);
    assert.ok(!JSON.stringify(saved).includes('PRIVATE'));
    const { recoverUntil } = row();
    assert.equal(recoverUntil, expired + 30 * 60000);
    assert.equal(rpc('claim').state, 'unknown');
    for (const action of ['check', 'renew', 'dispatch', 'checkpoint']) {
        assert.equal(rpc(action, { data: { hp: 1 } }, true).state, 'stale');
    }
    assert.deepEqual(read(), saved);
    const result = rpc('recover', { recoverUntil });
    assert.deepEqual(result.data, data);
    assert.notEqual(result.token, body.token);
    assert.equal(rpc('checkpoint', { data }).state, 'stale');
    body.token = result.token;
    assert.equal(rpc('dispatch', {}, true).state, 'stale');
    assert.equal(rpc('check').state, 'running');
    assert.equal(rpc('done').state, 'done');
    assert.equal(rpc('checkpoint', { data }).state, 'stale');
    assert.equal(rpc('claim').state, 'done');
});

test('expired status cannot replace a checkpoint, including after recovery writes it', t => {
    const { rpc, read, row, body } = fixture(t);
    const data = { hp: 3 };
    rpc('checkpoint', { data });
    const original = read().tasks[body.op];
    let now = original.time + 301000;
    t.mock.method(Date, 'now', () => now);
    const { recoverUntil } = row();
    assert.notEqual(rpc('checkpoint', { data: { hp: 4 } }).state, 'running');
    assert.equal(read().tasks[body.op].checkpoint, original.checkpoint);
    assert.equal(row().recoverUntil, recoverUntil);
    const result = rpc('recover', { recoverUntil });
    assert.deepEqual(result.data, data);
    body.token = result.token;
    rpc('progress', { phase: 'written' });
    now += 301000;
    assert.notEqual(rpc('checkpoint', { data }).state, 'running');
    assert.equal(row().recoverUntil, undefined);
});

test('invalid late data cannot create a recovery candidate', t => {
    const fixtures = [null, 'raw', [], { text: 'a'.repeat(256 * 1024) }].map(data => ({ ...fixture(t), data }));
    const now = Date.now() + 301000;
    t.mock.method(Date, 'now', () => now);
    for (const { rpc, row, data } of fixtures) {
        assert.notEqual(rpc('checkpoint', { data }).state, 'running');
        assert.equal(row().recoverUntil, undefined);
        assert.equal(rpc('recover').state, 'unavailable');
        assert.notEqual(rpc('check').state, 'running');
    }
});

test('expired renew cannot grant execution and check closes the ticket without a candidate', t => {
    const { rpc, read, row, body } = fixture(t, true);
    const started = read().tasks[body.op].time;
    t.mock.method(Date, 'now', () => started + 301000);
    assert.equal(rpc('renew').state, 'unknown');
    assert.equal(read().tasks[body.op].time, started);
    assert.equal(rpc('check').state, 'unknown');
    assert.equal(read().tasks[body.op].state, 'unknown');
    assert.equal(rpc('dispatch', {}, true).state, 'stale');
    assert.equal(rpc('checkpoint', { data: { hp: 3 } }).state, 'stale');
    assert.equal(row().recoverUntil, undefined);
});
