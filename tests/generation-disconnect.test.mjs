// Run with Node and Bun. Real HTTP sockets; no providers, accounts or external traffic.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, rmdirSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { checkGeneration, generationPing, onGenerationDisconnect } from '../src/background-generation.js';

const root = mkdtempSync(join(tmpdir(), 'generation-disconnect-'));
const marker = join(root, '.generation-maintenance');
const prior = globalThis.DATA_ROOT;
globalThis.DATA_ROOT = root;
function count() {
    mkdirSync(marker);
    try {
        const headers = new Map();
        generationPing({ query: { extend: '1' }, user: { profile: { admin: true } } }, {
            set: (key, value) => headers.set(key, value), sendStatus: status => assert.equal(status, 204),
        });
        return Number(headers.get('X-ST-Generation-Requests'));
    } finally {
        rmdirSync(marker);
    }
}
const app = express();
const pending = [];
let aborts = 0, closes = 0;
app.post('/generate', checkGeneration, (req, res) => {
    req.socket.once('close', () => { closes++; });
    onGenerationDisconnect(req, res, () => { aborts++; });
    if (req.query.stream) res.write('first');
    pending.push(res);
});
async function until(predicate) {
    for (let i = 0; i < 200 && !predicate(); i++) await wait(10);
    assert.ok(predicate());
}
const server = app.listen(0, '127.0.0.1');
const clients = [];
try {
    await once(server, 'listening');
    for (const path of ['/generate', '/generate?stream=1', '/generate']) {
        const client = net.connect(server.address().port, '127.0.0.1');
        clients.push(client);
        await once(client, 'connect');
        client.resume();
        client.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n`);
        await until(() => pending.length === clients.length);
        assert.equal(count(), clients.length);
    }
    clients[0].destroy();
    clients[1].destroy();
    await until(() => aborts === 2);
    assert.equal(closes, 2);
    await until(() => count() === 1);
    pending[2].end('ok');
    await until(() => count() === 0);
    clients[2].destroy();
    await until(() => closes === 3);
    assert.equal(aborts, 2);
    assert.equal(count(), 0);
    const socket = new EventEmitter();
    for (let i = 0; i < 64; i++) {
        const sink = new EventEmitter();
        onGenerationDisconnect({ socket }, sink, assert.fail);
        sink.emit('finish');
        assert.equal(socket.listenerCount('close'), 0);
    }
    console.log('3 admitted; 2 disconnects; pending 3 -> 1 -> 0; 64 clean reuses');
} finally {
    for (const c of clients) c.destroy();
    server.close();
    globalThis.DATA_ROOT = prior;
    rmSync(root, { recursive: true, force: true });
}
