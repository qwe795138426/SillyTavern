import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { describeEffects, recordEffects, updateEffect } from '../src/background-effects.js';
import { checkpointJob, jobLocation, prepareJobCommit, readJob, reconcileJobs, trackJob } from '../src/background-jobs.js';
import { chatFileVersion } from '../src/background-generation.js';
import { listTasks } from '../src/background-tasks.js';

const op = 'anima.status';
const version = 'committed';
const meta = { avatar: 'A.png', file: 'test', id: 'job', count: 1, effects: [op] };
const history = [
    { chat_metadata: { integrity: 'rotated' } },
    { is_user: true, mes: 'question' },
    { is_user: false, mes: 'answer', extra: { background_id: meta.id } },
];
const jsonl = history.map(row => JSON.stringify(row)).join('\n');
const reply = createHash('sha256').update(JSON.stringify(effectInput(history.slice(1), history[0].chat_metadata.integrity))).digest('hex');

function fixture(root) {
    const user = { directories: { root }, profile: { handle: 'test' } };
    const file = path.join(root, 'A', 'test.jsonl');
    const receipt = path.join(root, '.background-effects', path.basename(jobLocation(user, file)));
    const rpc = (action, options = {}) => updateEffect(user, file, version, { op, version, reply, action, ...options },
        undefined, action === 'dispatch' || action === 'detached');
    return { user, file, receipt, rpc };
}

function tempChat(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-restart-boundary-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const chat = fixture(root);
    fs.mkdirSync(path.dirname(chat.file));
    return { ...chat, root };
}

function startSaving(user, file, before, started = Date.now()) {
    const job = { user, file, meta, version: before, started: new Date(started).toISOString() };
    trackJob(job, { dispatch: true });
    assert.ok(checkpointJob(job, 'ready'));
    prepareJobCommit(job, jsonl);
    fs.writeFileSync(file, jsonl);
    assert.equal(readJob(user, file).state, 'saving');
    return job;
}

function dispatchStatus(rpc) {
    const { state, token } = rpc('claim');
    assert.equal(state, 'reserved');
    assert.ok(token);
    assert.equal(rpc('progress', { token, phase: 'queue' }).state, 'reserved');
    assert.equal(rpc('start', { token, trace: true }).state, 'running');
    assert.equal(rpc('dispatch', { token }).state, 'running');
    return token;
}

// Load the same modules in a fresh process with only the disk records and stale client tickets.
if (process.argv[2] === '--verify-restart') {
    const { root, token, recoverUntil, mode } = JSON.parse(fs.readFileSync(0, 'utf8'));
    const { user, file, receipt, rpc } = fixture(root);
    const before = fs.readFileSync(receipt, 'utf8');
    const target = () => file;
    const getVersion = () => version;
    assert.equal(readJob(user, file).state, 'saving');
    await reconcileJobs(user, target, getVersion);
    assert.equal(readJob(user, file).state, 'saved');
    const { tasks: [task] } = await listTasks(user, new Map(), target, getVersion, 0);
    assert.equal(task.generation.phase, 'done');
    const [status] = task.plugins;
    assert.equal(status.state, 'unknown');
    assert.equal(!!status.expired, mode === 'checkpoint');
    assert.equal(status.recoverUntil, undefined);
    assert.equal(status.needsValidation, undefined);
    assert.ok(recoverUntil > Date.now());
    assert.deepEqual(rpc('recover', { recoverUntil }), { state: 'unavailable' });
    assert.equal(fs.readFileSync(receipt, 'utf8'), before);
    assert.deepEqual(rpc('claim'), { state: 'unknown' });
    assert.equal(rpc('dispatch', { token }).state, 'stale');
    await reconcileJobs(user, target, getVersion);
    assert.deepEqual(rpc('claim'), { state: 'unknown' });
    assert.equal(fs.readFileSync(file, 'utf8'), jsonl);
} else {
    for (const mode of ['checkpoint', 'detached']) test(`restart preserves a consumed status receipt but loses the ${mode} candidate`, t => {
        const { user, file, receipt, rpc, root } = tempChat(t);
        const started = Date.now() - 5 * 60 * 1000;
        const job = startSaving(user, file, 'initial', started);
        // Simulate a missing terminal job checkpoint, not a missing effect receipt.
        recordEffects(user, file, history, job.version, version, job);
        const clock = t.mock.method(Date, 'now', () => started);
        const token = dispatchStatus(rpc);
        const data = { marker: 'only-in-memory' };
        const result = rpc(mode, { token, data: mode === 'detached' ? { updates: data } : data });
        assert.equal(result.state, mode === 'detached' ? 'unknown' : 'running');
        clock.mock.restore();
        const raw = fs.readFileSync(receipt, 'utf8');
        assert.doesNotMatch(raw, /only-in-memory/);
        const saved = JSON.parse(raw);
        assert.equal(saved.tasks[op].state, result.state);
        const [status] = describeEffects(saved, version);
        assert.equal(status.state, 'unknown');
        assert.equal(!!status.needsValidation, mode === 'detached');
        assert.ok(status.recoverUntil > Date.now());
        execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--verify-restart'], {
            input: JSON.stringify({ root, token, mode, recoverUntil: status.recoverUntil }), timeout: 10000,
        });
    });

    for (const outcome of ['unknown', 'done']) {
        test(`a byte-identical atomic replacement never reissues a consumed ${outcome} grant`, async t => {
            const { user, file, receipt } = tempChat(t);
            fs.writeFileSync(file, 'previous');
            const job = startSaving(user, file, chatFileVersion(file));
            const committed = chatFileVersion(file);
            recordEffects(user, file, history, job.version, committed, job);
            const rpc = (action, options = {}) => updateEffect(user, file, committed,
                { op, version: committed, reply, action, ...options }, undefined, action === 'dispatch');
            const token = dispatchStatus(rpc);
            assert.equal(rpc(outcome, { token }).state, outcome);
            const original = fs.readFileSync(receipt, 'utf8');
            fs.writeFileSync(file + '.new', jsonl);
            fs.renameSync(file + '.new', file);
            const current = chatFileVersion(file);
            assert.notEqual(current, committed);
            await reconcileJobs(user, () => file, chatFileVersion);
            assert.equal(readJob(user, file).state, 'saved');
            assert.deepEqual(updateEffect(user, file, current, { op, version: current, reply, action: 'claim' }), { state: 'stale' });
            assert.equal(fs.readFileSync(receipt, 'utf8'), original);
        });

        for (const { scenario, before, current } of [
            { scenario: 'the version is stable', before: 'initial', current: version },
            { scenario: 'identical bytes replace the file', before: 'initial', current: 'replacement' },
            { scenario: 'both prior versions are missing', before: undefined, current: 'replacement' },
            { scenario: 'both prior versions are null', before: null, current: 'replacement' },
        ]) test(`startup preserves ${outcome} when ${scenario}`, async t => {
            const { user, file, receipt, rpc } = tempChat(t);
            const job = startSaving(user, file, before);
            recordEffects(user, file, history, before, version, job);
            const token = dispatchStatus(rpc);
            assert.deepEqual(rpc(outcome, { token }), { state: outcome });
            if (before === undefined || before === null) {
                // Two absent version fields are not evidence of a pre-commit receipt.
                const incomplete = JSON.parse(fs.readFileSync(receipt, 'utf8'));
                incomplete.version = before;
                fs.writeFileSync(receipt, JSON.stringify(incomplete));
            }
            const evidence = fs.readFileSync(receipt, 'utf8');
            if (current !== version) {
                fs.writeFileSync(`${file}.new`, jsonl);
                fs.renameSync(`${file}.new`, file);
            }
            await reconcileJobs(user, () => file, () => current);
            const saved = readJob(user, file);
            assert.equal(saved.state, 'saved');
            assert.equal(saved.version, current);
            assert.equal(fs.readFileSync(receipt, 'utf8'), evidence);
            const claim = updateEffect(user, file, current, { op, version: current, reply, action: 'claim' });
            assert.deepEqual(claim, { state: current === version ? outcome : 'stale' });
            assert.equal(fs.readFileSync(receipt, 'utf8'), evidence);
            assert.equal(fs.readFileSync(file, 'utf8'), jsonl);
        });
    }

    for (const { scenario, priorVersion, live } of [
        { scenario: 'startup without a receipt' },
        { scenario: 'startup with a pre-commit receipt', priorVersion: 'initial' },
        { scenario: 'a live generation over a stale receipt', priorVersion: 'older', live: true },
    ]) test(`${scenario} allows a first grant`, async t => {
        const { user, file, receipt, rpc } = tempChat(t);
        if (priorVersion) {
            const previous = { ...meta, id: 'previous' };
            const rows = [...history.slice(0, -1), { is_user: false, mes: 'previous answer', extra: { background_id: previous.id } }];
            recordEffects(user, file, rows, 'earlier', priorVersion, { meta: previous });
            const prior = JSON.parse(fs.readFileSync(receipt, 'utf8'));
            assert.equal(prior.version, priorVersion);
            assert.notEqual(prior.reply, reply);
        }
        const job = startSaving(user, file, 'initial');
        if (live) {
            recordEffects(user, file, history, job.version, version, job);
            assert.ok(checkpointJob(job, 'saved', version));
        } else {
            await reconcileJobs(user, () => file, () => version);
        }
        assert.equal(readJob(user, file).state, 'saved');
        const claim = rpc('claim');
        assert.equal(claim.state, 'reserved');
        assert.ok(claim.token);
    });
}
