import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { nextRevision, withRecordLock, writeAtomicRecord } from './background-store.js';
import { allowedEffects, recordEffects } from './background-effects.js';

// One current job per account/chat. The account comes from authenticated
// directories, never the request body. No provider request or reply is stored.
const digest = data => createHash('sha256').update(data).digest('hex');
const directory = user => path.join(user.directories.root ?? user.directories.chats, '.background-jobs');
export const jobLocation = (user, file) => path.join(directory(user), digest(JSON.stringify([user.profile.handle, path.resolve(file)])) + '.json');

function store(name, data) {
    writeAtomicRecord(name, data);
}

function readRecord(name) {
    try {
        if (!fs.lstatSync(name, { throwIfNoEntry: false })?.isFile()) return;
        return JSON.parse(fs.readFileSync(name, 'utf8'));
    } catch {
        throw new Error('Cannot read background task record');
    }
}

function mutateLocked(name, change) {
    const current = readRecord(name);
    const outcome = change(current);
    if (!outcome || outcome.write === false) return { written: false, value: outcome?.value, record: current };
    const record = { ...outcome.record, revision: nextRevision(current) };
    store(name, record);
    return { written: true, record, value: outcome.value };
}

function mutate(name, change) {
    return withRecordLock(name, () => mutateLocked(name, change));
}

export function readJob(user, file) {
    return readRecord(jobLocation(user, file));
}

export function trackJob(job, { dispatch = false } = {}) {
    const { avatar, file, id, count, promptHash } = job.meta;
    const record = { avatar, file, id, count, promptHash, started: job.started, state: 'queued', phase: 'pending', version: job.version };
    const name = jobLocation(job.user, job.file);
    const reserve = current => {
        if (current && (current.id === id || current.phase === 'sent' || reviewKey(job.user, job.file, current)
            || ['queued', 'running', 'ready', 'saving'].includes(current.state))) {
            const error = new Error('A background task already exists for this chat');
            error.code = 'BACKGROUND_CONFLICT';
            throw error;
        }
        return { record };
    };
    // Immediate dispatch still commits *both* revisions. Do not expose an
    // unlock/relock gap in which a losing claimant can stall the winner.
    withRecordLock(name, () => {
        job.record = mutateLocked(name, reserve).record;
        if (dispatch) markDispatchedLocked(job, name);
    });
}

// Queued jobs reacquire and revalidate on admission to the charge lane.
export function markDispatched(job) {
    const name = jobLocation(job.user, job.file);
    return withRecordLock(name, () => markDispatchedLocked(job, name));
}

// Synchronous write-ahead barrier. Never contact the provider if this fails.
function markDispatchedLocked(job, name) {
    const expected = job.record;
    if (!expected) throw new Error('Missing background task record');
    const result = mutateLocked(name, current => {
        if (!current || current.id !== expected.id || current.revision !== expected.revision
            || current.state !== 'queued' || current.phase !== 'pending') {
            const error = new Error('Background task changed before dispatch');
            error.code = 'BACKGROUND_STALE';
            throw error;
        }
        return { record: { ...current, state: 'running', phase: 'sent' } };
    });
    job.record = result.record;
}

// The submit response only identifies the asynchronous operation. Until a
// valid result reaches the page, keep the same review gate across restarts.
export function hordeSubmitted(job, taskId) {
    if (!job) return;
    const expected = job.record;
    if (!expected) throw new Error('Missing background task record');
    const result = mutate(jobLocation(job.user, job.file), current => {
        if (!current || current.id !== expected.id || current.revision !== expected.revision) {
            const error = new Error('Background task changed before Horde receipt');
            error.code = 'BACKGROUND_STALE';
            throw error;
        }
        return { record: { ...current, state: taskId ? 'submitted' : 'interrupted', phase: 'unknown', hordeTask: taskId } };
    });
    job.record = result.record;
}

export function hordeReceipt(user, file, id, taskId) {
    const result = mutate(jobLocation(user, file), record => {
        if (!taskId || record?.hordeTask !== taskId || record.id !== id || !reviewKey(user, file, record)) {
            return { write: false };
        }
        const receipt = record.hordeReceipt ?? randomUUID();
        if (!record.hordeReceipt) return { record: { ...record, hordeReceipt: receipt }, value: receipt };
        return { write: false, value: receipt };
    });
    return result.written ? result.record.hordeReceipt : result.value;
}

export function confirmHordeResult(user, file, receipt) {
    const result = mutate(jobLocation(user, file), record => {
        if (!receipt || record?.hordeReceipt !== receipt || !reviewKey(user, file, record)) {
            return { write: false };
        }
        return { record: { ...record, state: 'received', phase: 'result', hordeReceipt: undefined } };
    });
    return result.written;
}

export function reviewKey(user, file, record) {
    if (record?.phase === 'unknown' && !record.reviewed) {
        return digest(JSON.stringify([jobLocation(user, file), record.id, record.started]));
    }
}

export function confirmReview(user, file, key) {
    const result = mutate(jobLocation(user, file), record => {
        if (!key || key !== reviewKey(user, file, record)) return { write: false };
        return { record: { ...record, reviewed: true } };
    });
    return result.written;
}

// Persist an intent *before* either foreground or detached replacement. If
// killed before the completion receipt, only that exact JSONL can finish it.
export function prepareJobCommit(job, jsonl) {
    if (!job?.record) return;
    const expected = job.record;
    const result = mutate(jobLocation(job.user, job.file), current => {
        if (!current || current.id !== expected.id || current.revision !== expected.revision || current.state === 'saved') {
            const error = new Error('Background task changed before commit');
            error.code = 'BACKGROUND_STALE';
            throw error;
        }
        return { record: { ...current, state: 'saving', contentHash: digest(jsonl), effects: allowedEffects(job.meta) } };
    });
    job.record = result.record;
}

function terminal(record, state, version, reason) {
    const { avatar, file, id, count, promptHash, started } = record;
    const result = { avatar, file, id, count, promptHash, started, state, version, reason };
    // Pre-barrier default jobs persisted 'running' without a phase. A crash
    // cannot establish whether those submissions reached the provider.
    if (record.state === 'running' && !record.phase && state === 'interrupted') result.phase = 'unknown';
    if (record.phase) {
        if (state === 'saved') result.phase = 'done';
        else if (state === 'ready') result.phase = 'result';
        else if (state === 'conflict' || record.state === 'saving') result.phase = 'conflict';
        else if (record.phase === 'sent') result.phase = 'unknown';
        else result.phase = record.phase;
    }
    return result;
}

export function checkpointJob(job, state, version = job?.version) {
    if (!job?.record || job.record.state === 'saved') return false;
    const expected = job.record;
    try {
        const result = mutate(jobLocation(job.user, job.file), current => {
            if (!current || current.id !== expected.id || current.revision !== expected.revision) {
                return { write: false };
            }
            if (current.state === 'saved' && state !== 'saved') return { write: false };
            return { record: terminal(current, state, version, job.reason) };
        });
        if (!result.written) {
            console.warn('Could not persist background task checkpoint.');
            return false;
        }
        job.record = result.record;
        return true;
    } catch {
        // Even if a checkpoint fails, the previous durable state is enough
        // to stop safely or reconcile a commit against the chat on startup.
        console.warn('Could not persist background task checkpoint.');
        return false;
    }
}

export function jobStatus(user, file, id, version) {
    if (!file || !version) return;
    const record = readJob(user, file);
    // Horde is a foreground poll, not a resumable background writer. Only
    // the task panel consumes its billing receipt.
    if (!record || record.hordeTask || (id && record.id !== id)) return;
    const { state, count, promptHash, started } = record;
    // A conflict copy exists only while its owning process is alive.
    return { state: ['saved', 'failed', 'cancelled'].includes(state) ? state : 'interrupted',
        id: record.id, count, promptHash, started, phase: record.phase, replyVersion: state === 'saved' ? record.version : undefined };
}

// Called before listening. Never contact a model, reissue a request or
// reconstruct a plugin operation from a chat tag alone.
export async function reconcileJobs(user, target, getVersion) {
    const dir = directory(user);
    let entries;
    try {
        if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
        console.warn('Background task directory unavailable. No recovery requests were sent.');
        return;
    }
    for (const entry of entries) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        try {
            const name = path.join(dir, entry.name);
            const record = JSON.parse(await fs.promises.readFile(name, 'utf8'));
            const file = target(user, record);
            if (!file || jobLocation(user, file) !== name || !['queued', 'running', 'ready', 'saving', 'conflict'].includes(record.state)) continue;
            const version = getVersion(file);
            let state = 'interrupted';
            let history;
            if (version && record.state === 'saving') {
                let raw;
                try {
                    raw = await fs.promises.readFile(file, 'utf8');
                } catch (error) {
                    // Deletion during the asynchronous read must not strand a
                    // saving job forever. Other I/O failures are not proof.
                    if (error.code !== 'ENOENT' || getVersion(file)) throw error;
                }
                if (raw !== undefined && digest(raw) === record.contentHash && version === getVersion(file)) {
                    history = raw.split('\n').map(line => JSON.parse(line));
                    const last = history.at(-1);
                    if (history.length === record.count + 2 && last?.extra?.background_id === record.id && !last.extra.background_draft && !last.is_user && !last.is_system) {
                        state = 'saved';
                    }
                }
            }
            const snapshot = record;
            mutate(name, current => {
                if (!current || current.id !== snapshot.id || current.started !== snapshot.started
                    || current.revision !== snapshot.revision || !['queued', 'running', 'ready', 'saving', 'conflict'].includes(current.state)) {
                    return { write: false };
                }
                // Taking the record lock is not a lock on the chat. Revalidate
                // at commit, before issuing any rights from an earlier snapshot.
                const latest = getVersion(file);
                if (latest !== version) state = 'interrupted';
                if (state === 'saved') {
                    recordEffects(user, file, history, current.version, version, { meta: current }, { reconciling: true });
                }
                return { record: terminal(current, state, latest, state === 'interrupted' ? 'restart' : undefined) };
            });
        } catch {
            console.warn('Could not reconcile a background task. No request was sent.');
        }
    }
}
