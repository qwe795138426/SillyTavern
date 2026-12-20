// Optional cross-repository regression. Copy program files only, and point all
// storage, worldbook and embedding requests at the synthetic test fixture.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { effectInput } from '../../public/scripts/util/background-effect-input.js';
import { sha256 } from 'js-sha256';

export async function taskIndex(t, f) {
    const root = path.resolve(f.file(), '../../..');
    const dir = path.join(root, 'plugins/anima-rag');
    const source = fileURLToPath(new URL('../../plugins/anima-rag/', import.meta.url));
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(source).filter(name => name.endsWith('.js') || name === 'package.json')) {
        fs.copyFileSync(path.join(source, name), path.join(dir, name));
    }
    fs.symlinkSync(path.join(source, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    const require = createRequire(path.join(dir, 'index.js'));
    const original = process.env.ANIMA_BM25_ROOT;
    process.env.ANIMA_BM25_ROOT = path.join(root, 'bm25');
    t.after(() => {
        if (original === undefined) delete process.env.ANIMA_BM25_ROOT;
        else process.env.ANIMA_BM25_ROOT = original;
    });
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(worlds);
    let router, summaries = 0;
    const embeddings = [];
    const apiConfig = { url: f.url, key: 'mock', model: 'test' };
    const headers = { 'Content-Type': 'application/json' };
    const post = async (route, body) => {
        const result = await fetch(f.url + route, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(result.status, 200);
        return result.json();
    };
    const reload = async () => {
        for (const file of Object.keys(require.cache)) if (file.startsWith(dir + path.sep)) delete require.cache[file];
        router = express.Router();
        await require('./index.js').init(router);
    };
    await reload();
    f.app.use('/rag', (req, res, next) => {
        Object.assign(req.user.directories, { root, worlds });
        router(req, res, next);
    });
    f.app.post('/embeddings', (req, res) => {
        embeddings.push(req.body.input);
        res.json({ data: [{ embedding: [1, 0.1] }] });
    });
    f.app.post('/summary', (req, res) => {
        summaries++;
        res.json({ text: 'orchid ' + req.body.reply });
    });
    const tasks = async () => (await post('/jobs/tasks', { action: 'list' })).tasks[0];
    async function compensate(tab) {
        const reply = sha256(JSON.stringify(effectInput(tab.chat, tab.metadata().integrity)));
        const rpc = (action, token) => post('/jobs/effects', { avatar: 'Bob.png', file: 'A', reply, token,
            action, op: 'anima.summary', version: tab.getChatVersion() });
        const claim = await rpc('claim');
        if (claim.state !== 'reserved') return claim.state;
        assert.equal((await rpc('start', claim.token)).state, 'running');
        assert.equal((await tasks()).plugins[0].state, 'running');
        const { text } = await post('/summary', { reply: tab.chat.at(-1).mes });
        assert.equal((await rpc('check', claim.token)).state, 'running');
        const history = [{ unique_id: '1_1', batch_id: 1, narrative_time: 100, last_modified: 1 }];
        fs.writeFileSync(path.join(worlds, 'book.json'), JSON.stringify({ entries: { 1: {
            content: `<1_1>${text}</1_1>`, extra: { createdBy: 'anima_summary', history },
        } } }));
        const synced = await post('/rag/memory/sync', { book: 'book', collectionId: 'A', expected: [{ index: '1_1', text, modified: 1 }],
            vector: true, bm25Config: { enabled: true, dictionary: [] }, apiConfig });
        assert.equal(synced.success, true);
        tab.metadata().summaryVersion = synced.versions['1_1'];
        assert.equal(await tab.saveChat(), true);
        assert.ok(tab.requests.at(-1).delta);
        return (await rpc('done', claim.token)).state;
    }
    async function verify(version) {
        assert.ok(version);
        assert.equal(summaries, 1);
        assert.equal(embeddings.length, 1);
        await reload();
        const answer = await post('/rag/query', { apiConfig, chatContext: { ids: ['A'] }, searchText: 'lookup', bm25SearchText: 'orchid',
            bm25Configs: { chat: [{ dbId: 'A', dictionary: [] }], chat_top_k: 10 } });
        for (const key of ['vector_chat_results', 'bm25_chat_results', 'merged_chat_results']) {
            assert.deepEqual(answer[key].map(hit => [hit.text, hit.version]), [['orchid simulated', version]]);
        }
        assert.equal(embeddings.length, 2); // one indexing request and one query
    }
    return { tasks, compensate, verify };
}
