import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { jobLocation, readJob, reconcileJobs } from '../src/background-jobs.js';
import { generationPing } from '../src/background-generation.js';

for (const mode of ['deleted', 'changed', 'unchanged']) test(`no-page reconciliation: ${mode} before commit`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-commit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const user = { directories: { root }, profile: { handle: 'test' } };
    const file = path.join(root, 'A', 'test.jsonl');
    const receipt = jobLocation(user, file);
    const rows = '{}\n' + JSON.stringify({ mes: 'synthetic', extra: { background_id: 'job' } });
    fs.mkdirSync(path.dirname(file));
    fs.mkdirSync(path.dirname(receipt));
    fs.writeFileSync(file, rows);
    fs.writeFileSync(receipt, JSON.stringify({ id: 'job', avatar: 'A.png', file: 'test', count: 0, started: 'now', state: 'saving', phase: 'result', version: 'old',
        effects: ['anima.status'], contentHash: createHash('sha256').update(rows).digest('hex') }));
    let reads = 0;
    const version = () => {
        reads++;
        if (mode === 'deleted' && reads === 1) fs.unlinkSync(file);
        if (mode === 'changed' && reads === 3) fs.writeFileSync(file, 'newer');
        return reads === 1 || mode === 'unchanged' || (mode === 'changed' && reads === 2) ? 'v1' : mode === 'changed' ? 'v2' : null;
    };
    await reconcileJobs(user, () => file, version);
    const result = readJob(user, file);
    assert.equal(result.state, mode === 'unchanged' ? 'saved' : 'interrupted');
    assert.equal(fs.existsSync(path.join(root, '.background-effects')), mode === 'unchanged');
    if (mode === 'changed') assert.equal(fs.readFileSync(file, 'utf8'), 'newer');
    if (mode === 'deleted') assert.equal(fs.existsSync(file), false);
    await reconcileJobs(user, () => file, version);
    assert.deepEqual(readJob(user, file), result);
});

test('live activity is opt-in and admin only, without maintenance or a model request', () => {
    for (const admin of [false, true]) for (const activity of [undefined, '1']) {
        const headers = new Map();
        generationPing({ user: { profile: { admin } }, query: { extend: '1', activity } }, {
            set: (k, v) => headers.set(k, v), sendStatus: code => assert.equal(code, 204),
        });
        assert.equal(headers.get('X-ST-Generation-State'), 'open');
        for (const name of ['X-ST-Generation-Jobs', 'X-ST-Generation-Requests', 'X-ST-Runtime-Work']) {
            assert.equal(headers.get(name), admin && activity ? '0' : undefined);
        }
    }
});
