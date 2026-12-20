import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import rag from './plugins/anima-rag/index.js';

test('upstream proxy supports legacy forwarding only', async t => {
    const app = express();
    app.use(express.json());
    let calls = 0;
    app.post('/model', (_req, res) => res.json({ attempt: ++calls }));
    const router = express.Router();
    await rag.init(router);
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); server.close(); await rag.exit(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = route => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: base + '/model', method: 'POST', body: { input: 'synthetic' } }) });
    assert.equal((await post('/proxy/status')).status, 404);
    assert.equal(calls, 0);
    assert.deepEqual(await (await post('/proxy/forward')).json(), { attempt: 1 });
    assert.equal(calls, 1);
});
