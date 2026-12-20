import fs from 'node:fs/promises';
import path from 'node:path';
import { describeEffects } from './background-effects.js';
import { jobLocation, reviewKey } from './background-jobs.js';

const phases = new Set(['pending', 'sent', 'result', 'conflict', 'unknown', 'done']);
const pageSize = 30;
const reasons = new Set(['timeout', 'provider', 'response', 'chat', 'storage', 'restart']);

function generation(record, live) {
    if (!record && !live) return;
    // A persisted nonterminal state without its live request is not resumable.
    const state = live ? (live.recovered && live.record?.state === 'saved' ? 'saved' : live.state)
        : ['saved', 'failed', 'cancelled', 'submitted', 'received'].includes(record.state) ? record.state : 'interrupted';
    const reason = live ? live.reason : record?.reason;
    const started = Date.parse(live?.started ?? record?.started);
    return {
        state, started: Number.isFinite(started) ? started : undefined,
        reason: reasons.has(reason) ? reason : undefined,
        received: state === 'running' ? live.received ?? 0 : undefined,
        cancelKey: canCancel(live) ? live.cancelKey : undefined,
    };
}

function owns(user, job) {
    return job.user.profile.handle === user.profile.handle && job.user.directories.chats === user.directories.chats;
}

function canCancel(job) {
    return ['queued', 'running'].includes(job?.state) && !job.recovered && !!job.cancel;
}

// Never accept an account, directory, record filename or model task ID from
// the panel. A stale button must not cancel a subsequent run in the same chat.
export function cancelTask(user, jobs, key) {
    if (!key || typeof key !== 'string') return false;
    for (const job of jobs.values()) {
        if (!owns(user, job) || job.cancelKey !== key || !canCancel(job)) continue;
        job.cancel();
        return true;
    }
    return false;
}

async function collect(user, directory, field, chats) {
    const dir = path.join(user.directories.root ?? user.directories.chats, directory);
    let entries;
    try {
        if (!(await fs.lstat(dir)).isDirectory()) return;
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    // Only stat the directory entries. Read the small receipts for this page,
    // never the underlying chat files. Limit parallel filesystem operations.
    for (let i = 0; i < entries.length; i += 32) {
        await Promise.all(entries.slice(i, i + 32).map(async entry => {
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) return;
            const file = path.join(dir, entry.name);
            const info = await fs.lstat(file);
            if (!info.isFile()) return;
            const item = chats.get(entry.name) ?? { name: entry.name, time: 0 };
            item[field] = file;
            item.time = Math.max(item.time, info.mtimeMs);
            chats.set(entry.name, item);
        }));
    }
}

async function read(file) {
    if (!file) return;
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return undefined; }
}

export async function listTasks(user, jobs, target, getVersion, page) {
    const chats = new Map();
    await Promise.all([collect(user, '.background-jobs', 'record', chats), collect(user, '.background-effects', 'effects', chats)]);
    for (const job of jobs.values()) {
        if (!owns(user, job)) continue;
        const name = path.basename(jobLocation(user, job.file));
        const item = chats.get(name) ?? { name, time: Date.parse(job.started) };
        item.label = job.meta;
        if (['queued', 'running', 'ready', 'saving', 'conflict'].includes(job.state)) item.time = Number.MAX_SAFE_INTEGER;
        chats.set(name, item);
    }
    const ordered = [...chats.values()].sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
    const offset = page * pageSize;
    const rows = await Promise.all(ordered.slice(offset, offset + pageSize).map(async item => {
        const [record, receipt] = await Promise.all([read(item.record), read(item.effects)]);
        const label = item.label ?? record ?? receipt;
        const file = target(user, label);
        if (!file || path.basename(jobLocation(user, file)) !== item.name) return;
        const live = jobs.get(file);
        if (live && !owns(user, live)) return;
        const version = getVersion(file);
        if (!version && !live && !reviewKey(user, file, record)) return;
        const job = generation(record, live);
        if (job && phases.has(record?.phase) && (!live || live.meta.id === record.id)) {
            job.phase = record.phase;
            job.reviewKey = reviewKey(user, file, record);
            if (job.reviewKey && record.hordeTask) job.hordeTask = record.hordeTask;
        }
        const plugins = describeEffects(receipt, version);
        if (!job && !plugins.length) return;
        return { avatar: label.avatar, file: label.file, generation: job, plugins,
            ordinary: !!receipt?.ordinary, historical: !!receipt && receipt.version !== version };
    }));
    return { tasks: rows.filter(Boolean), more: ordered.length > offset + pageSize };
}
