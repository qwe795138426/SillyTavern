import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browser = process.env.ST_RUNTIME_BROWSER;
test('two Chrome tabs own separate scopes, unloading a consumer does not cancel the other', { skip: !browser }, async t => {
    const profile = mkdtempSync(join(tmpdir(), 'runtime-profile-'));
    const source = readFileSync(new URL('./token-scope.mjs', import.meta.url));
    const completed = Promise.withResolvers();
    const counts = new Map();
    const tabs = new Set();
    const server = createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const tab = url.searchParams.get('tab');
        if (url.pathname === '/module') {
            res.setHeader('Content-Type', 'text/javascript');
            res.end(source);
        } else if (url.pathname === '/count') {
            counts.set(tab, (counts.get(tab) ?? 0) + 1);
            res.end('42');
        } else if (url.pathname === '/done') {
            tabs.add(tab);
            if (tabs.size === 2) completed.resolve();
            res.end();
        } else if (url.pathname === '/failed') {
            completed.reject(new Error('Unexpected result in tab ' + tab));
            res.end();
        } else if (url.pathname === '/') {
            res.setHeader('Content-Type', 'text/html');
            res.end(`<script type="module">
                import { createTokenScope } from '/module';
                const suffix = location.search;
                if (suffix === '?tab=A') window.open('/?tab=B', '_blank', 'noopener');
                const scope = createTokenScope(async (endpoint, body, signal) => Number(await (await fetch(endpoint + suffix, { method: 'POST', body, signal })).text()));
                const extension = new AbortController();
                const task = { endpoint: '/count', payload: 'same text' };
                const a = scope.count(task, extension.signal).catch(error => error.name);
                const b = scope.count(task);
                extension.abort();
                const ok = await a === 'AbortError' && await b === 42 && await scope.count(task) === 42;
                scope.close();
                await fetch((ok ? '/done' : '/failed') + suffix);
            </script>`);
        } else res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/?tab=`;
    const chrome = spawn(browser, ['--headless', '--no-first-run', '--disable-background-networking', '--disable-popup-blocking', `--user-data-dir=${profile}`, base + 'A'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let diagnostic = '';
    chrome.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1200); });
    const timeout = setTimeout(() => completed.reject(new Error('Tab results timed out')), 12000);
    t.after(async () => {
        clearTimeout(timeout);
        if (chrome.exitCode === null && chrome.signalCode === null && chrome.pid) {
            const exited = once(chrome, 'exit');
            chrome.kill();
            await exited;
        }
        server.close();
        server.closeAllConnections();
        rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
    });
    chrome.on('error', completed.reject);
    chrome.once('exit', code => completed.reject(new Error(`Chrome exited ${code} ${diagnostic}`)));
    await completed.promise;
    assert.deepEqual([...counts].sort(), [['A', 1], ['B', 1]]);
});
