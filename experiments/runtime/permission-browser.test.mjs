import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, initAuth } from './permission-fixture.mjs';

const browser = process.env.ST_RUNTIME_BROWSER;
let users;
before(async t => { if (browser) users = await initAuth(t); });

// Chrome DevTools pipe keeps the panel free of test scripts and opens no debugging port.
async function open(t, url) {
    const profile = mkdtempSync(join(tmpdir(), 'permission-browser-'));
    const chrome = spawn(browser, ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
        '--disable-component-update', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(async () => {
        if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            const exit = once(chrome, 'exit');
            chrome.kill();
            await exit;
        }
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    });
    let id = 0, buffer = '';
    const pending = new Map();
    chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
        const parts = (buffer + chunk).split('\0');
        buffer = parts.pop();
        for (const part of parts) {
            const message = JSON.parse(part);
            const call = pending.get(message.id);
            if (!call) continue;
            pending.delete(message.id);
            if (message.error) call.reject(Error(message.error.message));
            else call.resolve(message.result);
        }
    });
    function send(method, params, sessionId) {
        const call = Promise.withResolvers();
        pending.set(++id, call);
        chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
        return call.promise;
    }
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.navigate', { url }, sessionId);
    async function evaluate(expression) {
        const response = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
        if (response.exceptionDetails) throw Error(response.exceptionDetails.exception.description);
        return response.result.value;
    }
    async function wait(expression) {
        for (let i = 0; i < 200; i++) {
            if (await evaluate(expression)) return;
            await sleep(15);
        }
        assert.fail(`Timeout for ${expression} (${await evaluate('document.body.innerText')})`);
    }
    async function click(selector) {
        const el = `document.querySelector(${JSON.stringify(selector)})`;
        await wait(`${el}?.getClientRects().length && !${el}.disabled`);
        const point = await evaluate(`(() => { const el=${el}; el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
        for (const type of ['mousePressed', 'mouseReleased']) {
            await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 }, sessionId);
        }
    }
    await wait(`location.href === '${url}' && document.readyState === 'complete'`);
    return { evaluate, click, wait };
}

test('Chrome: ambient same-origin requests, Worker and opaque iframe', { skip: !browser, timeout: 15000 }, async t => {
    const probes = [];
    // Separate origin, no grants and no access to the login or component host.
    const server = createServer((req, res) => {
        if (req.url === '/probe') {
            probes.push(req.headers.cookie === 'demo=synthetic');
            return res.end('read');
        }
        if (req.url === '/worker.js') {
            res.setHeader('Content-Type', 'text/javascript');
            return res.end(`fetch('/probe').then(r => r.text()).then(value => postMessage([typeof document, value]))`);
        }
        if (req.url !== '/') return res.writeHead(404).end();
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Set-Cookie', 'demo=synthetic; HttpOnly; SameSite=Strict');
        res.end(`<body><script type="module">
            window.results = { page: await (await fetch('/probe')).text() };
            const worker = new Worker('/worker.js');
            worker.onmessage = e => { results.worker = e.data; };
            const frame = document.createElement('iframe');
            frame.sandbox = 'allow-scripts';
            window.addEventListener('message', event => {
                if (event.source === frame.contentWindow) results.frame = [event.origin, ...event.data];
            });
            frame.srcdoc = \`<meta http-equiv="Content-Security-Policy" content="connect-src 'none'">
                <script>(async () => {
                    const report = [];
                    for (const probe of [() => parent.document.title, () => localStorage.length, () => fetch('/probe')]) {
                        try { await probe(); report.push('accessible'); } catch (error) { report.push(error.name); }
                    }
                    parent.postMessage(report, '*');
                })()<\\/script>\`;
            document.body.append(frame);
        </script>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    const { evaluate, wait } = await open(t, `http://127.0.0.1:${server.address().port}/`);
    await wait('window.results?.frame && window.results?.worker');
    assert.deepEqual(await evaluate('results'), {
        page: 'read', worker: ['undefined', 'read'], frame: ['null', 'SecurityError', 'SecurityError', 'TypeError'],
    });
    assert.deepEqual(probes, [true, true]);
});

test('Chrome: unknown charge blocks replay after a new grant while reads remain available', { skip: !browser, timeout: 20000 }, async t => {
    const state = await fixture(t, users);
    const { evaluate, click, wait } = await open(t, state.url + '/permission-panel.html');
    await evaluate(`document.querySelector('#account').value='alice'; document.querySelector('#password').value='demo-alice'`);
    await click('#signin');
    await wait('!document.querySelector("#controls").hidden');
    async function approve() {
        await click('#upgrade');
        await wait('!document.querySelector("#review").hidden');
        while (await evaluate('!!document.querySelector("#rights input:not(:checked)")')) await click('#rights input:not(:checked)');
        await click('#allow');
        await wait('!document.querySelector("#chat").disabled');
    }
    await approve();
    state.fail = true;
    await click('#model');
    await wait('document.querySelector("#receipts").textContent.includes("结果未知")');
    assert.equal(await evaluate('document.querySelector("#model").disabled'), true);
    await click('#revoke');
    await wait('document.querySelector("#state").textContent.includes("已撤销")');
    state.fail = false;
    await approve();
    await click('#chat');
    await wait('document.querySelector("#result").textContent.includes("已读取")');
    assert.equal(await evaluate('document.querySelector("#model").disabled'), true);
    assert.doesNotMatch(await evaluate('document.body.textContent'), /alice-chat|demo-profile|127\.0\.0\.1|Card\/test/);
    assert.equal(state.calls.length, 1);
    assert.deepEqual(state.writes('alice'), []);
});

for (const account of ['alice', 'bob']) {
    test(`Chrome ${account}: install, reject upgrade, consent, revoke in flight and disable`, { skip: !browser, timeout: 20000 }, async t => {
        const state = await fixture(t, users);
        const { evaluate, click, wait } = await open(t, state.url + '/permission-panel.html');
        const text = (id, message) => wait(`document.getElementById('${id}').textContent.includes('${message}')`);
        async function selectAll() {
            while (await evaluate('!!document.querySelector("#rights input:not(:checked)")')) await click('#rights input:not(:checked)');
        }
        await evaluate(`document.querySelector('#account').value='${account}'; document.querySelector('#password').value='demo-${account}'`);
        await click('#signin');
        await text('title', account);
        assert.equal(await evaluate('document.cookie'), '');
        await click('#install');
        await text('description', '安装 v1');
        assert.equal(await evaluate('document.querySelectorAll("#rights input:checked").length'), 0);
        await click('#deny');
        await text('state', '已拒绝');
        assert.equal(await evaluate('document.querySelector("#chat").disabled'), true);
        await click('#install');
        await wait('!document.querySelector("#review").hidden');
        await selectAll();
        await click('#allow');
        await text('state', '已授权 v1 · 2');
        await click('#upgrade');
        await text('description', 'v1 → v2');
        // A second tab with the same signed session replaces the pending approval.
        await evaluate(`fetch('/command', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'offer', release: 'notes-1' }) }).then(r => r.ok)`);
        await click('#refresh');
        await wait('!document.querySelector("#refresh").disabled');
        assert.equal(await evaluate('document.querySelector("#review").hidden'), true);
        assert.doesNotMatch(await evaluate('document.body.textContent'), /demo-profile|127\.0\.0\.1|Card\/test/);
        await click('#upgrade');
        await text('description', 'v1 → v2');
        assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#rights label"), el => [el.textContent.slice(0,2),el.firstChild.checked])'),
            [...Array(2).fill(['保留', true]), ...Array(5).fill(['新增', false])]);
        await click('#deny');
        await text('state', '保留 v1');
        await click('#chat');
        await text('result', '已读取当前聊天');
        assert.deepEqual(state.reads, [{ account, job: 'chat' }]);
        assert.doesNotMatch(await evaluate('document.body.textContent'), /alice-chat|bob-chat|demo-alice|demo-bob/);
        assert.equal(await evaluate('document.querySelector("#model").disabled'), true);
        await click('#upgrade');
        await wait('!document.querySelector("#review").hidden');
        await selectAll();
        await click('#allow');
        await text('state', '已授权 v2 · 7');
        state.hold = Promise.withResolvers();
        state.arrived = Promise.withResolvers();
        await click('#model');
        await state.arrived.promise;
        await click('#revoke');
        await text('state', '授权已撤销');
        await text('receipts', 'model · sent · 1');
        state.hold.resolve();
        await text('receipts', 'model · discarded · 1');
        assert.deepEqual(state.writes(account), []);
        assert.equal(state.calls.length, 1);
        await click('#upgrade');
        await wait('!document.querySelector("#review").hidden');
        await selectAll();
        await click('#allow');
        await text('state', '已授权 v2 · 7');
        await click('#model');
        await text('receipts', 'model · done · 1');
        await wait('document.querySelector("#model").disabled && !document.querySelector("#chat").disabled');
        await text('receipts', '额度已用尽');
        await click('#upgrade');
        await wait('!document.querySelector("#review").hidden');
        state.revisions[account].revision = 'private-marker';
        await click('#refresh');
        await text('state', '对象已变更');
        assert.equal(await evaluate('document.querySelector("#review").hidden'), true);
        assert.equal(await evaluate('document.querySelector("#chat").disabled'), true);
        assert.doesNotMatch(await evaluate('document.body.textContent'), /private-marker|synthetic-response|demo-profile|127\.0\.0\.1|Card\/test/);
        await click('#disable');
        await text('state', '组件已停用');
        assert.doesNotMatch(await evaluate('document.body.textContent'), /synthetic-response|demo-profile|127\.0\.0\.1|Card\/test/);
        assert.equal(await evaluate('document.querySelector("#model").disabled'), true);
        assert.equal(state.calls.length, 2);
        assert.deepEqual(state.writes(account), [{ value: 'synthetic-response' }]);
    });
}
