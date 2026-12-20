import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserModules } from './service-fixtures.mjs';

const browser = process.env.ST_RUNTIME_BROWSER;
async function exercise(enabled, center) {
    const { getContext, setExtensionServicesEnabled, loadExtensionSettings, disableExtension, enableExtension, deleteExtension } = await import('/scripts/extensions.js');
    const check = (condition, reason) => { if (!condition) throw Error(reason); };
    const { eventSource: bus, eventTypes: E } = getContext();
    check(!('services' in getContext()), 'default must omit services');
    if (enabled) await setExtensionServicesEnabled(true);
    const owner = 'third-party/example';
    Object.assign(globalThis, { trace: [], loaded: [], hits: 0, late: 0, toastr: { success() {} } });
    bus.on(E.CHAT_COMPLETION_PROMPT_READY, async data => {
        await new Promise(resolve => setTimeout(resolve, 2));
        trace.push('reader:' + data.chat[0].content);
        data.chat = [...data.chat, { role: 'user', content: 'hi <%=name%>' }];
    });
    bus.on(E.CHARACTER_MESSAGE_RENDERED, () => trace.push('paint'));
    bus.on(E.CHAT_CHANGED, () => trace.push('chat'));
    await loadExtensionSettings({ extension_settings: { disabledExtensions: ['third-party/disabled'] } }, false, false);
    bus.makeLast(E.CHAT_COMPLETION_SETTINGS_READY, data => trace.push('last:' + data.messages[1].content));
    const api = getContext().services;
    check(enabled === Boolean(api), 'switch');
    if (enabled) {
        check(api.version === 1 && api.list()[0]?.state === 'idle', 'activate hook');
        if (center) {
            const remove = api.register(owner, { id: 'private-marker', version: 1 }, () => { throw Error('private-marker'); });
            document.querySelector('[data-action="services"]').click();
            const dialog = document.getElementById('runtime_services');
            dialog.querySelectorAll('[data-action="start"]')[1].click();
            await new Promise(resolve => setTimeout(resolve, 10));
            check(dialog.textContent.includes('启动失败') && !dialog.outerHTML.includes('private-marker'), 'private diagnostics');
            dialog.close();
            remove();
        }
        for (const name of ['disabled', 'blocked', 'missing']) {
            let code;
            try {
                api.register('third-party/' + name, { id: name, version: 1 }, () => () => {});
            } catch (error) {
                code = error.code;
            }
            check(code === 'DISABLED', 'registration without host admission');
        }
        const handle = await api.resolve('demo', 1);
        check(await handle.call('ok') === 'OK', 'handler');
        bus.emitAndWait('probe');
        await disableExtension(owner, false);
        check(await api.resolve('demo', 1).catch(e => e.code) === 'DISABLED', 'disabled');
        await enableExtension(owner, false);
        check(await handle.call('old').catch(e => e.code) === 'REVOKED', 'revocation');
        await api.resolve('demo', 1);
    }
    async function prompt() {
        trace.length = 0;
        bus.emitAndWait(E.CHARACTER_MESSAGE_RENDERED, 1);
        trace.push('sync');
        await bus.emit(E.CHAT_CHANGED, 'test');
        await runLegacy();
        return [...trace];
    }
    const order = await prompt();
    if (enabled) {
        await deleteExtension('/example');
        check(api.list().length === 0, 'unload');
        await setExtensionServicesEnabled(false);
        check(!('services' in getContext()) && !document.getElementById('runtime_services'), 'rollback');
        check(await api.resolve('demo', 1).catch(e => e.code) === 'CLOSED', 'retained reference');
        check(JSON.stringify(order) === JSON.stringify(await prompt()), 'order after rollback');
        await new Promise(resolve => setTimeout(resolve, 180));
        bus.emitAndWait('probe');
        check(hits === 1 && !late && bus.events.probe.length === 0, `cleanup ${hits} / ${late}`);
    }
    return { loaded, order };
}

async function run(t, modules, enabled) {
    const profile = mkdtempSync(join(tmpdir(), 'm2-'));
    const result = Promise.withResolvers();
    const requests = [];
    let imports = 0;
    const server = createServer(async (req, res) => {
        const path = req.url;
        if (path === '/') {
            res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'");
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.end(`<body><script src="/lib/jquery-3.5.1.min.js"></script><script type="module">
                const post = data => fetch('/result', {method:'POST', body:JSON.stringify(data)});
                const fail = error => post({error:String(error?.stack ?? error)});
                window.onerror = fail;
                console.error = fail;
                (${exercise})(${enabled}, ${modules.get('/scripts/extensions.js').includes('mountServiceCenter')}).then(post, fail);
            </script>`);
        }
        if (path === '/scripts/extension-services.js') imports++;
        if (modules.has(path)) {
            res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'application/json');
            return res.end(modules.get(path));
        }
        if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = Buffer.concat(chunks);
            if (path === '/result') {
                const data = JSON.parse(body);
                if (data.error) result.reject(Error(data.error));
                else result.resolve(data);
            } else if (path === '/api/backends/chat-completions/generate') requests.push(body);
            else if (path !== '/api/extensions/delete') result.reject(Error(path));
            return res.end('{}');
        }
        res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const chrome = spawn(browser, ['--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-extensions',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
    chrome.once('error', result.reject);
    chrome.once('exit', code => result.reject(Error(`Chrome exited ${code}`)));
    const timer = setTimeout(() => result.reject(Error('Chrome test timeout')), 15000);
    try {
        const { loaded, order } = await result.promise;
        assert.equal(imports, Number(enabled));
        assert.deepEqual(loaded.slice(0, 2), ['ST-Prompt-Template', 'example']);
        assert.deepEqual(loaded.slice(2).sort(), ['JS-Slash-Runner', 'advanced-preset']);
        assert.equal(requests.length, enabled ? 2 : 1);
        assert.deepEqual(order, ['render', 'paint', 'sync', 'chat', 'preload', 'assembled', 'reader:AP <%=name%>', 'runner:2', 'template:AP <%=name%>', 'template:hi <%=name%>', 'last:hi Alice']);
        for (const body of requests) {
            assert.deepEqual(JSON.parse(body), { messages: [{ role:'system', content:'AP Alice' }, { role:'user', content:'hi Alice' }], include_reasoning:true, __ap_gen_id:'test-turn' });
            assert.deepEqual(body, requests[0]);
        }
        t.diagnostic(`enabled=${enabled}, loaded=${loaded.join(',')}, model bodies=${requests.length} × ${requests[0].length} B`);
        return { loaded, body: requests[0] };
    } finally {
        clearTimeout(timer);
        if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
            const exited = once(chrome, 'exit');
            chrome.kill();
            await exited;
        }
        server.close();
        server.closeAllConnections();
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
}

test('Chrome: real host lifecycle and legacy preset/template/Runner prompt bytes across switch and rollback', { skip: !browser || process.env.ST_RUNTIME_M2 !== '1' }, async t => {
    const legacy = await run(t, browserModules(true), false);
    const modules = browserModules();
    assert.deepEqual(legacy, await run(t, modules, false));
    assert.deepEqual(legacy, await run(t, modules, true));
});
