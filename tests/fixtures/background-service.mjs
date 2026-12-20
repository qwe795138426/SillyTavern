// Forked only by background-recovery.test.mjs. No real profile or provider.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { backgroundRouter, recoverBackgroundJobs, withBackgroundGeneration } from '../../src/background-generation.js';

const [root, port, fault] = process.argv.slice(2);
if (!process.send || !root || !/^\d+$/.test(port)) throw Error('Expected isolated test harness');
Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
    SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
const { router } = await import('../../src/endpoints/chats.js');
function user(handle) {
    const base = path.join(root, handle);
    return { profile: { handle }, directories: { root: base, chats: path.join(base, 'chats'), backups: base } };
}
for (const handle of ['one', 'two']) await recoverBackgroundJobs(user(handle));
if (fault === 'receipt-failure') {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
        if (to.includes('.background-jobs') && to.endsWith('.json') && JSON.parse(fs.readFileSync(from, 'utf8')).state === 'saved') {
            throw new Error('Synthetic terminal checkpoint failure');
        }
        rename(from, to);
    };
}
if (['before-jsonl', 'after-jsonl'].includes(fault)) {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
        if (fault === 'before-jsonl' && to.endsWith('test.jsonl')) process.exit(72);
        rename(from, to);
        if (to.endsWith('test.jsonl')) process.exit(73);
    };
}
const app = express();
app.use(express.json(), (req, res, next) => {
    req.user = user(req.get('account') === 'two' ? 'two' : 'one');
    next();
});
app.use('/api/chats', router);
app.use('/api/background-generation', backgroundRouter);
app.post('/generate', withBackgroundGeneration(async (req, res) => {
    const response = await fetch(`http://127.0.0.1:${port}/model`, { method: 'POST' });
    res.json(await response.json());
}));
const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port));
process.on('disconnect', () => process.exit(0));
