import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';
import { Jimp } from '../src/jimp.js';
import { imageSize } from 'image-size';

test('new image codecs preserve resizing and readable PNG/JPEG/WebP output', async () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp']) {
        const image = new Jimp({ width: 32, height: 16, color: 0x4488ccff });
        image.cover({ w: 12, h: 12 });
        const buffer = await image.getBuffer(mime);
        assert.deepEqual([imageSize(buffer).width, imageSize(buffer).height], [12, 12]);
        const decoded = await Jimp.read(buffer);
        assert.equal(decoded.bitmap.width, 12);
        assert.equal(decoded.bitmap.height, 12);
    }
});

test('Vectra single and multi HTTP routes preserve topK on legacy JSON indexes', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-vectors-upgrade-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'config.yaml'), '{}\n');
    setConfigFilePath(path.join(root, 'config.yaml'));
    const { router } = await import('../src/endpoints/vectors.js');
    const vectors = path.join(root, 'vectors');
    for (const id of ['a', 'b']) {
        const folder = path.join(vectors, 'ollama', id, 'synthetic');
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, 'index.json'), JSON.stringify({ version: 1, metadata_config: {}, items: [
            { id: 'first', vector: [1, 0], norm: 1, metadata: { hash: 11, text: 'first', index: 0 } },
            { id: 'second', vector: [0.8, 0.6], norm: 1, metadata: { hash: 12, text: 'second', index: 1 } },
        ] }));
    }
    const app = express();
    app.use(express.json());
    app.post('/api/embed', (req, res) => res.json({ embeddings: req.body.input.map(() => [1, 0]) }));
    app.use((req, _, next) => { req.user = { directories: { root, vectors } }; next(); });
    app.use('/vectors', router);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const body = { source: 'ollama', model: 'synthetic', apiUrl: base, searchText: 'synthetic query', topK: 1, threshold: 0.1 };
    const post = async (route, data) => {
        const response = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        assert.equal(response.status, 200);
        return response.json();
    };
    const single = await post('/vectors/query', { ...body, collectionId: 'a' });
    assert.deepEqual(single.hashes, [11]);
    assert.equal(single.metadata.length, 1);
    const multi = await post('/vectors/query-multi', { ...body, collectionIds: ['a', 'b'], topK: 2 });
    assert.deepEqual(Object.values(multi).flatMap(x => x.hashes), [11, 11]);
});
