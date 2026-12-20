import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sample } from './fixture.mjs';
import { parseBatch } from './reader.mjs';

const browser = process.env.ST_RUNTIME_BROWSER;
const skip = !browser || process.env.M6_RUST !== '1';

test('the same import-free WASM parses synthetic JSONL in Chrome', { skip, timeout: 15000 }, async t => {
    const profile = mkdtempSync(join(tmpdir(), 'jsonl-browser-'));
    const input = sample(1024);
    const wasm = readFileSync(new URL('range.wasm', import.meta.url));
    assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)), []);
    const done = Promise.withResolvers();
    const server = createServer((req, res) => {
        if (req.url === '/wasm') return res.writeHead(200, { 'Content-Type': 'application/wasm' }).end(wasm);
        if (req.url === '/input') return res.end(input);
        if (req.url === '/result' && req.method === 'POST') {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                done.resolve(Buffer.concat(chunks));
                res.end();
            });
            return;
        }
        if (req.url !== '/') return res.writeHead(404).end();
        res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline' 'wasm-unsafe-eval'");
        res.setHeader('Content-Type', 'text/html');
        res.end(`<script type="module">
        try {
            const { instance } = await WebAssembly.instantiateStreaming(fetch('/wasm'), {});
            const w = instance.exports;
            if (w.abi() !== 1) throw Error('ABI');
            const bytes = new Uint8Array(await (await fetch('/input')).arrayBuffer());
            const input = w.allocate(bytes.length);
            new Uint8Array(w.memory.buffer, w.address(input), bytes.length).set(bytes);
            const rows = w.decode(w.address(input), bytes.length);
            w.release(input);
            if (!rows) throw Error('decode');
            const result = w.encode(rows);
            const text = new TextDecoder().decode(new Uint8Array(w.memory.buffer, w.address(result), w.size(result)));
            w.release(result);
            await fetch('/result', { method:'POST', body:JSON.stringify(JSON.parse(text)) });
        } catch { await fetch('/result', { method:'POST', body:'failed' }); }
        </script>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const chrome = spawn(browser, ['--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
        '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`,
        `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
    chrome.once('error', done.reject);
    chrome.once('exit', code => done.reject(Error(`Chrome exited ${code}`)));
    t.after(async () => {
        server.close();
        server.closeAllConnections();
        if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            const exit = once(chrome, 'exit');
            chrome.kill();
            await exit;
        }
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    });
    assert.ok((await done.promise).equals(Buffer.from(JSON.stringify(parseBatch(input)))));
});
