import { effectInput } from '../public/scripts/util/background-effect-input.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withRecordLock, writeAtomicRecord } from './background-store.js';

// Only validated status objects, never raw provider replies. The receipt stores
// an opaque lookup key, not the data. Restart, eviction or a new version fail closed.
const candidates = new Map();
const retention = 30 * 60 * 1000;
function discard(key) {
    clearTimeout(candidates.get(key)?.timer);
    candidates.delete(key);
}
function checkpoint(target, version, reply, data, now, detached = false) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > 256 * 1024) return;
    if (candidates.size >= 64) discard(candidates.keys().next().value);
    const key = randomUUID();
    const timer = setTimeout(() => discard(key), retention);
    timer.unref();
    candidates.set(key, { target, version, reply, json, detached, expires: now + retention, timer });
    return key;
}
const statusStages = new Set(['first', 'received', 'parsed', 'invalid', 'commit', 'network', 'timeout', 'http', 'empty', 'format', 'cancelled', 'save', 'written', 'worldbook', 'unchanged', 'restore']);
const stages = new Set([...statusStages, 'queue', 'countdown', 'rejected', 'user', 'provider', 'candidate', 'disabled', 'done']);
function diagnostics(task, state, now) {
    if (!stages.has(task?.stage) || !Number.isSafeInteger(task.queuedAt)) return {};
    const stage = task.stage;
    const end = Number.isSafeInteger(task.endedAt) ? task.endedAt : task.state === 'running' ? Math.min(now, task.time + runningTimeout) : now;
    const elapsed = Math.max(0, end - task.queuedAt);
    const attempts = task.dispatched === true ? 1 : 0;
    const cancelledBy = ['user', 'candidate', 'disabled'].includes(stage) ? stage : undefined;
    let reason = stage;
    if (state === 'unknown') {
        reason = stage === 'invalid' ? 'invalid' : ['commit', 'received', 'candidate'].includes(stage) ? 'conflict' : 'external';
    } else if (state === 'skipped') reason = 'rejected';
    const details = {};
    if (task.traced) {
        details.lastStage = stage;
        if (Number.isSafeInteger(task.firstMs)) details.firstMs = task.firstMs;
        if (Number.isSafeInteger(task.httpStatus)) details.httpStatus = task.httpStatus;
        if (state === 'unknown' && task.state === 'running' && now >= task.time + runningTimeout) details.expired = true;
    }
    return { elapsed, attempts, reason, cancelledBy, ...details };
}

function finish(task, state, stage, now) {
    if (!task?.stage) return { state };
    return { state, stage, queuedAt: task.queuedAt, dispatched: task.dispatched === true, endedAt: now,
        ...(task.traced && { traced: true, firstMs: task.firstMs, httpStatus: task.httpStatus,
            checkpoint: state === 'unknown' && stage !== 'candidate' ? task.checkpoint : undefined }) };
}

const runningTimeout = 300000;
const operations = new Set(['anima.status', 'anima.summary', 'memory.table', 'memory.backfill', 'memory.summary', 'memory.big']);
export function allowedEffects(meta) {
    return Array.isArray(meta.effects) ? [...operations].filter(op => meta.effects.includes(op)) : [];
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receiptFile = (user, file) => path.join(user.directories.root ?? user.directories.chats,
    '.background-effects', hash([user.profile.handle, path.resolve(file)]) + '.json');

// Leave metadata, extension fields and visibility flags out of the input. A
// plugin may change them while processing the same selected reply.
function identity(history, ordinary = false, legacy = false) {
    const last = history.at(-1);
    if (history.length < 2 || !!last?.extra?.background_id === ordinary || last?.extra?.background_draft || (!ordinary && last?.is_user) || last?.is_system || !last?.mes) return;
    return hash(effectInput(history.slice(1), history[0]?.chat_metadata?.integrity, legacy));
}

// Only the currently selected input can hold a lease. Keep outcomes and the
// original allowlist when a different candidate takes its place. An operation
// already dispatched before the switch can never be safely retried.
function selectReply(receipt, history, version) {
    const ordinary = !history.at(-1)?.extra?.background_id;
    const reply = identity(history, ordinary);
    const turn = hash([history[0]?.chat_metadata?.integrity, history.length]);
    if (receipt && !!receipt.ordinary === ordinary && reply && (receipt.reply === reply
        || (!receipt.turn && receipt.reply === identity(history, ordinary, true)))) {
        return { ...receipt, turn, reply, version };
    }
    const previous = !receipt?.turn || receipt.turn === turn ? receipt?.previous ?? [] : [];
    if (receipt?.reply && (!receipt.turn || receipt.turn === turn)) {
        const outcomes = Object.entries(receipt.tasks).filter(([, task]) => task.state !== 'reserved')
            .map(([name, task]) => [name, task.state === 'running'
                ? finish(task, 'unknown', 'candidate', Date.now()) : task]);
        if (!receipt.ordinary || outcomes.length) previous.push({ reply: receipt.reply, ordinary: !!receipt.ordinary,
            allowed: receipt.allowed, tasks: Object.fromEntries(outcomes) });
    }
    const saved = previous.find(item => item.reply === reply && (item.ordinary ?? true) === ordinary);
    const allowed = history.at(-1)?.is_user ? ['anima.summary', 'memory.backfill', 'memory.summary', 'memory.big'] : [...operations];
    return { turn, version, ordinary, ranges: receipt?.ranges, reply: saved || ordinary ? reply : undefined,
        allowed: saved?.allowed ?? (ordinary && reply ? allowed : []), tasks: saved?.tasks ?? {},
        previous: previous.filter(item => item !== saved) };
}

function read(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function chatLabel(file) {
    return { avatar: path.basename(path.dirname(file)) + '.png', file: path.basename(file, '.jsonl') };
}

// Read-only projection. Never renew a lease or claim work when viewing tasks.
export function describeEffects(receipt, version) {
    const result = [];
    if (!Array.isArray(receipt?.allowed)) return result;
    const now = Date.now();
    const stale = !version || receipt.version !== version;
    for (const op of operations) {
        if (!receipt.allowed.includes(op)) continue;
        const task = receipt.tasks?.[op];
        let state = task?.state;
        if (state === 'running' && (stale || !(task.time + runningTimeout > now))) state = 'unknown';
        if (state === 'reserved' && (stale || !(task.until > now))) state = undefined;
        if (!state && !receipt.ordinary && !stale) state = 'pending';
        if (['pending', 'reserved', 'running', 'unknown', 'skipped', 'done'].includes(state)) {
            const item = { op, state, ...diagnostics(task, state, now) };
            const saved = candidates.get(task?.checkpoint);
            if (op === 'anima.status' && state === 'unknown' && !stale && saved && saved.expires > now && saved.version === version && saved.reply === receipt.reply) {
                item.recoverUntil = saved.expires;
                if (saved.detached) item.needsValidation = true;
            }
            result.push(item);
        }
    }
    return result;
}

function store(file, record) {
    writeAtomicRecord(file, record);
}

// Called in the synchronous chat commit section. Only a validated generation
// can issue a receipt. Imported/copied tags never grant execution rights.
export function recordEffects(user, file, history, before, version, job, { reconciling = false } = {}) {
    if (!user || !history.length) return;
    const target = receiptFile(user, file);
    try {
        withRecordLock(target, () => {
            if (job) {
                const allowed = allowedEffects(job.meta);
                if (job.meta.id !== history.at(-1)?.extra?.background_id || history.length !== job.meta.count + 2) return;
                const reply = identity(history);
                if (!reply) return;
                // Startup can replay a commit intent after the receipt was written.
                const prior = read(target);
                if (prior?.version === version && prior.reply === reply) return;
                // Identical bytes can replace a file after a grant was consumed.
                // Startup may only supersede a receipt for the known pre-commit version.
                if (reconciling && prior !== undefined && (!before || prior?.version !== before)) return;
                const turn = hash([history[0]?.chat_metadata?.integrity, history.length]);
                if (!allowed.length && !prior?.ranges) return;
                store(target, { ...chatLabel(file), turn, version, reply, allowed, tasks: {}, ranges: prior?.ranges });
            } else {
                const receipt = read(target);
                if (receipt && receipt.version === before) {
                    store(target, { ...chatLabel(file), ...selectReply(receipt, history, version) });
                }
            }
        });
    } catch {
        // The JSONL is already committed. Do not report a failed chat save
        // or issue a fresh receipt on retry. A version mismatch fails closed.
        console.warn('Background plugin receipt unavailable. Automatic processing disabled for this reply.');
    }
}

// Only an ungranted claim is safe to revisit. A proxy must never interpret
// contention as permission to send. Other transitions fail closed (HTTP 503).
function transition(target, action, fn) {
    try {
        return withRecordLock(target, fn);
    } catch (error) {
        if (error.code !== 'BACKGROUND_LOCK_BUSY') throw error;
        if (action === 'claim') return { state: 'busy', retryAfter: 1000 };
        if (action === 'dispatch') return { state: 'unavailable' };
        throw error;
    }
}

// Claims and transitions use a cross-process lock and an atomic durable
// record per account/chat. Only unstarted reservations may be reclaimed.
export function updateEffect(user, file, version, body, observeLease = undefined, fromProxy = false) {
    const { op, action, token, reply } = body;
    if (!file || !version || !operations.has(op)) return { state: 'unavailable' };
    const target = receiptFile(user, file);
    return transition(target, action, () => {
        let receipt = read(target);
        // An ordinary render is an explicit live trigger, never a reconnect. Only
        // accept an untagged, saved input. A copied background tag cannot opt out
        // of the generation-time allowlist by claiming to be an ordinary reply.
        const ordinary = body.ordinary === true;
        const migrate = receipt && !receipt.turn && receipt.version === version;
        if ((ordinary || migrate) && action === 'claim' && version === body.version && version !== 'new'
            && (migrate || !receipt?.ordinary || receipt.version !== version || receipt.reply !== reply)) {
            const history = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
            if (!reply || identity(history, ordinary) !== reply) return { state: 'stale' };
            const ranges = receipt?.ranges;
            receipt = selectReply(receipt?.version === version || receipt?.ordinary ? receipt : undefined, history, version);
            receipt.ranges = ranges;
            Object.assign(receipt, chatLabel(file));
            store(target, receipt);
        }
        if (!receipt) return { state: 'unavailable' };
        if (body.version !== version || receipt.version !== version || receipt.reply !== reply) return { state: 'stale' };
        if (ordinary !== !!receipt.ordinary || !receipt.allowed.includes(op)) return { state: 'unavailable' };
        const now = Date.now();
        const task = receipt.tasks[op];
        const change = value => {
            if (value) receipt.tasks[op] = value;
            else delete receipt.tasks[op];
            Object.assign(receipt, chatLabel(file));
            store(target, receipt);
            // Notify a draining host only after an authenticated, durable transition.
            if (observeLease) {
                const expires = value?.state === 'reserved' ? value.until : value?.state === 'running' ? value.time + runningTimeout : 0;
                observeLease(value?.token ?? task?.token, expires);
            }
            return { state: value?.state ?? 'pending' };
        };
        if (action === 'claim') {
            const busyUntil = Math.max(0, ...Object.values(receipt.tasks).map(t =>
                t.state === 'reserved' ? t.until : t.state === 'running' ? t.time + runningTimeout : 0));
            if (busyUntil > now) return { state: 'busy', retryAfter: busyUntil - now };
            if (task?.state === 'running') return change(finish(task, 'unknown', task.stage, now));
            if (task && task.state !== 'reserved') return { state: task.state };
            if (op === 'memory.summary' && ['done', 'unknown', 'running'].includes(receipt.tasks['memory.backfill']?.state)) {
                return change({ state: 'skipped' });
            }
            const next = { state: 'reserved', token: randomUUID(), until: now + 60000 };
            change(next);
            return next;
        }
        if (action === 'recover' && op === 'anima.status') {
            const saved = candidates.get(task?.checkpoint);
            const expired = task?.state === 'running' && now >= task.time + runningTimeout;
            if (!saved || saved.expires !== body.recoverUntil || saved.target !== target || saved.version !== version || saved.reply !== reply || saved.expires <= now
                || (task.state !== 'unknown' && !expired) || Object.values(receipt.tasks).some(t =>
                (t.state === 'reserved' && t.until > now) || (t.state === 'running' && t.time + runningTimeout > now))) return { state: 'unavailable' };
            const next = { ...task, state: 'running', stage: 'restore', time: now, token: randomUUID(), endedAt: undefined, sent: true };
            change(next);
            return { state: 'running', token: next.token, data: JSON.parse(saved.json), ...(saved.detached && { needsValidation: true }) };
        }
        if (!token || task?.token !== token) return { state: 'stale' };
        if (task.state === 'reserved') {
            if (task.until <= now) return { state: 'stale' };
            if (action === 'reject' && op === 'anima.status') {
                return change({ state: 'skipped', stage: 'rejected', queuedAt: now, endedAt: now });
            }
            if (action === 'progress' && op === 'anima.status' && ['queue', 'countdown', 'rejected', 'user'].includes(body.phase)) {
                return change({ ...task, stage: body.phase, queuedAt: task.queuedAt ?? now });
            }
            if (action === 'release') return change(null);
            if (action === 'skip') return change(finish(task, 'skipped', task.stage, now));
            if (action === 'start') return change({ state: 'running', token, time: now,
                ...(task.stage && { stage: 'provider', queuedAt: task.queuedAt, dispatched: true }),
                ...(op === 'anima.status' && body.trace === true && { traced: true, stage: 'provider', queuedAt: task.queuedAt ?? now, dispatched: true, legacy: !task.stage }) });
        }
        if (task.state === 'running') {
            const expired = now - task.time >= runningTimeout;
            if (op === 'anima.status' && task.traced && task.checkpoint === undefined && task.stage !== 'restore') {
                // A suspended tab can deliver telemetry before the validated result. Neither
                // extend nor consume the expired ticket until checkpoint or settlement.
                if (expired && (action === 'progress' || action === 'renew')) return { state: 'unknown' };
                if (action === 'detached' && fromProxy && task.sent && !task.legacy && ['provider', 'first'].includes(task.stage)) {
                    const key = checkpoint(target, version, reply, body.data, now, true);
                    return change(finish({ ...task, checkpoint: key }, 'unknown', key ? 'received' : 'format', now));
                }
                if (action === 'checkpoint') {
                    const key = checkpoint(target, version, reply, body.data, now);
                    const staged = { ...task, checkpoint: key, stage: 'commit' };
                    if (!expired) return change(staged);
                    if (key) return change(finish(staged, 'unknown', staged.stage, now));
                }
            }
            if (expired) return change(finish(task, 'unknown', task.stage, now));
            // The original owner may extend a live status lease, never resurrect an expired one.
            if (action === 'renew' && op === 'anima.status' && task.traced && task.stage !== 'restore') {
                return change({ ...task, startedAt: task.startedAt ?? task.time, time: now });
            }
            if (action === 'dispatch' && fromProxy && op === 'anima.status' && task.stage === 'provider' && !task.sent && !task.legacy) {
                return change({ ...task, sent: true });
            }
            if (op === 'anima.status' && task.traced && action === 'progress' && statusStages.has(body.phase)) {
                const next = { ...task, stage: body.phase };
                if (body.phase === 'first') next.firstMs ??= Math.max(0, now - (task.startedAt ?? task.time));
                if (Number.isInteger(body.httpStatus) && body.httpStatus >= 400 && body.httpStatus <= 599) next.httpStatus = body.httpStatus;
                if (body.phase === 'written') {
                    discard(task.checkpoint);
                    // Keep the slot consumed even if later progress changes the stage.
                    next.checkpoint = null;
                }
                return change(next);
            }
            if (action === 'progress' && task.stage && op === 'anima.status' && ['received', 'invalid', 'commit'].includes(body.phase)) {
                return change({ ...task, stage: body.phase });
            }
            if (action === 'range') {
                if (!Array.isArray(body.range) || task.range || !['anima.summary', 'memory.summary', 'memory.big', 'memory.backfill'].includes(op)) return { state: 'stale' };
                const [start, end] = body.range;
                const history = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
                if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= history.length - 1
                    || identity(history, ordinary) !== reply || history.slice(start + 1, end + 2).some(m => m.extra?.background_draft)) return { state: 'stale' };
                // The tail, integrity token and local display macros can change
                // without changing the actual source messages in a paid batch.
                const input = history.slice(start + 1, end + 2).map((m, i) => {
                    const suffix = `\n\n{{ANIMA_STATUS::${start + i}}}`;
                    const text = typeof m.mes === 'string' && m.mes.endsWith(suffix) ? m.mes.slice(0, -suffix.length) : m.mes;
                    return [m.name, m.send_date, m.is_user, m.swipe_id ?? 0, text];
                });
                const key = hash([op, start, end, input]);
                receipt.ranges ??= {};
                if (receipt.ranges[key]) return { state: receipt.ranges[key] };
                // If this acknowledgement is lost, never infer the request was free.
                receipt.ranges[key] = 'unknown';
                return change({ ...task, range: key });
            }
            if (action === 'rangeDone' && task.range) {
                receipt.ranges[task.range] = 'done';
                delete task.range;
                return change(task);
            }
            if (action === 'done' || action === 'unknown') {
                if (action === 'done') discard(task.checkpoint);
                const stage = action === 'done' ? (task.stage === 'unchanged' ? 'unchanged' : 'done') : body.phase === 'disabled' ? 'disabled' : task.stage;
                return change(finish(task, action, stage, now));
            }
            if (action === 'check') return { state: 'running' };
        }
        return { state: 'stale' };
    });
}
