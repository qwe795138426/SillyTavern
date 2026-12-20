// Run against an isolated plugin copy with an empty config and no real data.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import plugin from '../../plugins/anima-rag/index.js';

const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
};
let requests = 0;
const upstream = createServer((req, res) => {
    requests++;
    req.resume();
    if (req.url === '/limit') res.writeHead(429).end('limited');
    else if (req.url === '/stream') res.end('data: test\n\n');
    else if (req.url === '/bad') res.end('{');
    else res.end('{"ok":true}');
});
const app = express();
app.use(express.json(), (req, _, next) => { req.user = { profile: { handle: 'default-user' } }; next(); });
await plugin.init(app);
const proxy = createServer(app);
try {
    const target = await listen(upstream);
    const base = await listen(proxy);
    for (const [path, status, text] of [['stream', 200, 'data: test\n\n'], ['limit', 429, 'limited'], ['bad', 502], ['ok', 200, '{"ok":true}']]) {
        const result = await fetch(base + '/proxy/forward', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetUrl: target + '/' + path, method: 'POST', body: { test: true }, isStream: path === 'stream' }), signal: AbortSignal.timeout(4000) });
        const content = await result.text();
        assert.equal(result.status, status);
        if (text) assert.equal(content, text);
    }
    assert.equal(requests, 4);
    console.log('proxy stream, 429, malformed JSON and subsequent JSON: 4 POSTs, no replay');
} finally {
    proxy.close(); upstream.close();
    proxy.closeAllConnections(); upstream.closeAllConnections();
}
