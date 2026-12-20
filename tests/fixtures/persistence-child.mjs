// Isolated child harness for experiments/runtime/persistence.test.mjs only.
// Synthetic data, loopback connections and no installed plugins.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const [mode, ...args] = process.argv.slice(2);
if (!process.send) throw new Error('Expected isolated IPC child');

if (mode === 'effect-claim' || mode === 'reclaim-race') {
    const [root, handle, file, version, reply, barrier, pauseMode = 'receipt'] = args;
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const user = { profile: { handle }, directories: { root, chats: path.join(root, 'chats'), backups: root } };
    const target = path.join(root, '.background-effects', digest([handle, path.resolve(file)]) + '.json');
    const lock = target + '.lock';
    const originalRead = fs.readFileSync;
    let delayed = false;
    const waitFile = filePath => {
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(filePath) && Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
    };
    const originalList = fs.readdirSync;
    fs.readdirSync = function (name, ...rest) {
        const result = originalList.call(this, name, ...rest);
        if (!delayed && pauseMode === 'stale-lock' && name === lock) {
            delayed = true;
            process.send({ type: 'saw-stale' });
            waitFile(barrier + '.release');
        }
        return result;
    };
    fs.readFileSync = function (name, ...rest) {
        const result = originalRead.call(this, name, ...rest);
        if (!delayed && typeof name === 'string' && barrier) {
            const resolved = path.resolve(name);
            const receiptPause = pauseMode === 'receipt' && resolved === path.resolve(target);
            const staleLockPause = pauseMode === 'stale-lock' && resolved === path.resolve(lock);
            if (receiptPause || staleLockPause) {
                delayed = true;
                process.send({ type: receiptPause ? 'read' : 'saw-stale' });
                waitFile(barrier + '.release');
            }
        }
        return result;
    };
    const { updateEffect } = await import('../../src/background-effects.js');
    const result = updateEffect(user, file, version, { op: 'anima.status', action: 'claim', version, reply, ordinary: false });
    process.send({ type: 'done', result });
} else if (mode === 'hold-lock') {
    const [target, barrier] = args;
    const { withRecordLock } = await import('../../src/background-store.js');
    withRecordLock(target, () => {
        process.send({ type: 'locked' });
        const release = barrier + '.release';
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(release) && Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
    });
    process.send({ type: 'done' });
} else if (mode === 'late-checkpoint') {
    const [serialized] = args;
    const job = JSON.parse(serialized);
    const { trackJob, checkpointJob, prepareJobCommit } = await import('../../src/background-jobs.js');
    trackJob(job, { dispatch: true });
    process.send({ type: 'sent', record: job.record });
    process.once('message', () => {
        const checkpoint = checkpointJob(job, 'failed');
        let commitError;
        try { prepareJobCommit(job, 'obsolete'); } catch (error) { commitError = error.code; }
        process.send({ type: 'done', checkpoint, commitError });
    });
} else if (mode === 'increment') {
    const [target] = args;
    const { withRecordLock, writeAtomicRecord } = await import('../../src/background-store.js');
    process.send({ type: 'ready' });
    process.once('message', async () => {
        let commits = 0, busy = 0;
        // Synthetic counter only. Never retry a provider request or a receipt.
        for (let i = 0; i < 500 && commits < 25; i++) {
            try {
                withRecordLock(target, () => {
                    const sentinel = target + '.writing';
                    fs.writeFileSync(sentinel, String(process.pid), { flag: 'wx' });
                    try {
                        const record = JSON.parse(fs.readFileSync(target, 'utf8'));
                        record.writers.push(process.pid);
                        record.revision++;
                        writeAtomicRecord(target, record);
                        commits++;
                    } finally {
                        fs.unlinkSync(sentinel);
                    }
                });
            } catch (error) {
                if (error.code !== 'BACKGROUND_LOCK_BUSY') throw error;
                busy++;
            }
            await sleep(1);
        }
        process.send({ type: 'done', commits, busy });
    });
} else if (mode === 'server') {
    const [root, providerPort, barrier, fault] = args;
    if (!root || !/^\d+$/.test(providerPort ?? '')) throw new Error('Expected root and provider port');
    Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
        SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
    const { backgroundRouter, checkGeneration, generationProtocol, recoverBackgroundJobs, withBackgroundGeneration } = await import('../../src/background-generation.js');
    const { router } = await import('../../src/endpoints/chats.js');
    const handle = 'one';
    const base = path.join(root, handle);
    const user = { profile: { handle }, directories: { root: base, chats: path.join(base, 'chats'), backups: base } };
    await recoverBackgroundJobs(user);
    if (fault === 'before-sent' || fault === 'after-sent') {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            const sent = to.endsWith('.json') && to.includes('.background-jobs') && JSON.parse(fs.readFileSync(from, 'utf8')).phase === 'sent';
            if (sent && fault === 'before-sent') throw Error('synthetic sent write failure');
            rename(from, to);
            if (sent) throw Error('synthetic sent ACK loss');
        };
    }
    if (barrier) {
        const original = fs.promises.readFile.bind(fs.promises);
        fs.promises.readFile = async function (name, ...rest) {
            if (typeof name === 'string' && name.endsWith('.jsonl')) {
                process.send({ type: 'read' });
                const release = barrier + '.release';
                const deadline = Date.now() + 5000;
                while (!fs.existsSync(release) && Date.now() < deadline) await sleep(5);
            }
            return original(name, ...rest);
        };
    }
    const app = express();
    app.use(express.json(), (req, res, next) => { req.user = user; next(); });
    app.use('/api/chats', router);
    app.use('/api/background-generation', backgroundRouter);
    const provider = async (req, res) => {
        const response = await fetch(`http://127.0.0.1:${providerPort}/model`, { method: 'POST' });
        res.json(await response.json());
    };
    app.post('/generate', withBackgroundGeneration(provider));
    app.post('/generate-text', checkGeneration, provider);
    const server = app.listen(0, '127.0.0.1', () => process.send({ type: 'listening', port: server.address().port, protocol: generationProtocol }));
    process.on('disconnect', () => process.exit(0));
} else {
    throw new Error(`Unknown mode: ${mode}`);
}
