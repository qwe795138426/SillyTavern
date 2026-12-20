import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sync as atomicWrite } from 'write-file-atomic';

function ensureParent(name) {
    fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
}

function busy() {
    return Object.assign(new Error('Background record lock unavailable'), { code: 'BACKGROUND_LOCK_BUSY' });
}

function ownerAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return true;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // A paused process can resume inside its critical section. Neither an
        // old mtime nor an inability to probe a PID proves that it has died.
        return error.code !== 'ESRCH';
    }
}

// Old versions used a regular JSON file. New owners only publish directories,
// so a delayed unlink of this file cannot unlink a successor's lock. Allow a
// grace period for a legacy crash between exclusive open and writing the PID.
function reclaimLegacy(lock, info) {
    if (info.size > 4096) throw busy();
    const text = fs.readFileSync(lock, 'utf8');
    if (text) {
        let owner;
        try { owner = JSON.parse(text); } catch { throw busy(); }
        if (ownerAlive(owner?.pid)) throw busy();
    } else if (Date.now() - info.mtimeMs <= 10000) {
        throw busy();
    }
    const current = fs.lstatSync(lock);
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino
        || current.size !== info.size || current.mtimeMs !== info.mtimeMs) throw busy();
    fs.unlinkSync(lock);
}

// A token is part of the *entry name*, not just its contents. An old observer
// can remove only the dead owner's entry. rmdir never removes a nonempty lock,
// even if a different process has already published its successor.
function reclaim(lock) {
    const info = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isFile()) return reclaimLegacy(lock, info);
    if (!info.isDirectory()) throw busy();
    const entries = fs.readdirSync(lock, { withFileTypes: true });
    if (entries.length) {
        const [entry] = entries;
        const match = /^(\d+)\.([a-f0-9-]{36})$/.exec(entry.name);
        if (entries.length !== 1 || !entry.isFile() || !match || ownerAlive(Number(match[1]))) throw busy();
        fs.unlinkSync(path.join(lock, entry.name));
    }
    fs.rmdirSync(lock);
}

function release(directory, token) {
    // Never move or recursively remove the public path, even during cleanup.
    try { fs.unlinkSync(path.join(directory, token)); } catch { /* not our marker */ }
    try { fs.rmdirSync(directory); } catch { /* already removed or a new owner */ }
}

// The read/modify/write and pre-dispatch receipt barriers are synchronous.
// Publish an already-populated directory in one same-filesystem rename: a
// concurrent rename cannot replace a nonempty directory. One attempt only;
// competing callers must not park the event loop or rerun the callback.
export function withRecordLock(name, fn) {
    ensureParent(name);
    const lock = name + '.lock';
    const token = `${process.pid}.${randomUUID()}`;
    const staging = `${lock}.${token}`;
    let staged = false;
    try {
        reclaim(lock);
        fs.mkdirSync(staging, { mode: 0o700 });
        staged = true;
        fs.writeFileSync(path.join(staging, token), '', { flag: 'wx', mode: 0o600 });
        fs.renameSync(staging, lock);
    } catch (error) {
        if (staged) release(staging, token);
        // Concurrent release, reclamation and publication are all contention.
        if (['EEXIST', 'ENOTEMPTY', 'ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw busy();
        throw error;
    }
    try {
        if (!fs.lstatSync(path.join(lock, token), { throwIfNoEntry: false })?.isFile()) throw busy();
        return fn();
    } finally {
        release(lock, token);
    }
}

export function writeAtomicRecord(name, data) {
    ensureParent(name);
    atomicWrite(name, JSON.stringify(data), { mode: 0o600 });
}

export function nextRevision(record) {
    return (Number.isSafeInteger(record?.revision) ? record.revision : 0) + 1;
}
