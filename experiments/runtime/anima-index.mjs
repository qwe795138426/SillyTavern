import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { once } from 'node:events';

// Use the entry actually produced by Anima, with two independent temporary stores.
export async function verifyIndexes(t, root, entry) {
    const require = createRequire(import.meta.url);
    const directory = path.resolve('plugins/anima-rag');
    const service = express();
    const requests = [];
    let failVector = false;
    service.post('/embeddings', express.json(), (req, res) => {
        requests.push(req.body.input);
        if (failVector && req.body.input === 'fresh orchid') return res.json({ data: [] });
        res.json({ data: [{ embedding: [1, 0.1] }] });
    });
    let handlers;
    service.use('/index', (req, res, next) => handlers(req, res, next));
    const server = service.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const apiConfig = { url, model: 'synthetic', key: 'synthetic' };
    const bm25Config = { enabled: true, dictionary: [] };
    async function request(route, body, status = 200) {
        const response = await fetch(`${url}/index/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal(response.status, status, route);
        return response.json();
    }
    try {
        for (const fault of ['bm25', 'vector']) {
            requests.length = 0;
            const storage = path.join(root, fault);
            const worlds = path.join(storage, 'worlds');
            fs.mkdirSync(worlds, { recursive: true });
            const user = { profile: { handle: 'one' }, directories: { root: storage, worlds } };
            const reload = async () => {
                // Reload the plugin modules and clear both index caches. Keep the same disk files.
                for (const file of Object.keys(require.cache)) if (path.dirname(file) === directory) delete require.cache[file];
                const plugin = require(path.join(directory, 'index.js'));
                const engine = require(path.join(directory, 'bm25_engine.js'));
                let instance;
                const create = engine.createEngine;
                engine.createEngine = (...args) => (instance = create(...args));
                handlers = express.Router();
                handlers.use(express.json(), (req, res, next) => { req.user = user; next(); });
                await plugin.init(handlers);
                return () => instance;
            };
            const publish = (text, modified) => {
                const row = structuredClone(entry);
                row.content = row.content.replace('fresh orchid', text);
                row.extra.history[0].last_modified = modified;
                fs.writeFileSync(path.join(worlds, 'synthetic.json'), JSON.stringify({ entries: { 1: row } }));
                return { collectionId: 'M5', book: 'synthetic', vector: true, bm25Config, apiConfig, expected: [{ index: '1_1', text, modified }] };
            };
            const sync = (body, status) => request('memory/sync', body, status);
            const hits = async (expected, failed) => {
                const result = await request('query', { searchText: 'lookup', bm25SearchText: 'orchid', apiConfig, sessionId: 'same',
                    chatContext: { ids: ['M5'] }, bm25Configs: { chat: [{ dbId: 'M5', dictionary: [] }], chat_top_k: 10 } });
                for (const kind of ['bm25', 'vector', 'merged']) {
                    const rows = result[`${kind}_chat_results`];
                    assert.deepEqual(rows.map(hit => [hit.text, hit.version]), kind === failed || !expected ? [] : [expected], kind);
                }
            };
            const engine = await reload();
            const old = publish('old orchid', 1);
            const first = (await sync(old)).versions['1_1'];
            await hits(['old orchid', first]);
            const fresh = publish('fresh orchid', 2);
            await hits(null);
            await sync(old, 409);
            if (fault === 'bm25') engine().buildIndexBatch = async () => { throw Error('synthetic disk failure'); };
            failVector = fault === 'vector';
            const partial = await sync(fresh);
            assert.deepEqual(partial.failed, [fault]);
            failVector = false;
            const version = partial.versions['1_1'];
            assert.notEqual(version, first);
            await reload();
            await hits(['fresh orchid', version], fault);
            for (let pass = 0; pass < 2; pass++) {
                const repaired = await sync({ ...fresh, repair: true });
                assert.equal(repaired.success, true);
                assert.equal(repaired.versions['1_1'], version);
                assert.equal(requests.filter(x => x === 'fresh orchid').length, fault === 'vector' ? 2 : 1);
            }
            await reload();
            await hits(['fresh orchid', version]);
            assert.equal(requests.filter(x => x === 'old orchid').length, 1);
            assert.equal(requests.filter(x => x === 'lookup').length, 3);
            t.diagnostic(`${fault} index=${requests.filter(x => x !== 'lookup').length} query=3 range=0..1`);
        }
    } finally {
        server.close();
        server.closeAllConnections();
    }
}
