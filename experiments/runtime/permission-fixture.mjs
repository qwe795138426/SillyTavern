import express from 'express';
import cookieSession from 'cookie-session';
import storage from 'node-persist';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPermissionHost, sampleBytes } from './permission-host.mjs';
import { createRuntimeScheduler } from '../../public/scripts/util/runtime-scheduler.js';

// Only synthetic users. Never import the application entry point or read its configuration.
export async function initAuth(t) {
    const root = mkdtempSync(join(tmpdir(), 'permission-users-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    globalThis.DATA_ROOT = root;
    writeFileSync(join(root, 'config.yaml'), 'enableUserAccounts: true\n');
    process.env.SILLYTAVERN_ENABLEUSERACCOUNTS = 'true';
    const { setConfigFilePath } = await import('../../src/util.js');
    setConfigFilePath(join(root, 'config.yaml'));
    const users = await import('../../src/users.js');
    const { router } = await import('../../src/endpoints/users-public.js');
    await users.initUserStorage(root);
    for (const handle of ['alice', 'bob']) {
        const salt = users.getPasswordSalt();
        const password = users.getPasswordHash('demo-' + handle, salt);
        await storage.setItem(users.toKey(handle), { handle, name: handle, enabled: true, salt, password, admin: false, created: 1 });
    }
    return { ...users, router };
}

async function listen(t, app) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    return `http://127.0.0.1:${server.address().port}`;
}

export async function fixture(t, users) {
    const root = mkdtempSync(join(tmpdir(), 'permission-objects-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scheduler = createRuntimeScheduler({ limits: { disk: 1 } });
    const state = { calls: [], reads: [], enabled: true, time: Date.now(), revisions: {}, scheduler };
    const mock = express();
    mock.post(['/model', '/ping'], express.json(), async (req, res) => {
        state.calls.push({ path: req.path, body: req.body });
        state.arrived?.resolve();
        await state.hold?.promise;
        if (state.fail) return res.destroy();
        res.json({ value: 'synthetic-response' });
    });
    const origin = await listen(t, mock);
    const file = (account, name) => join(root, account, name);
    for (const account of ['alice', 'bob']) {
        mkdirSync(join(root, account));
        writeFileSync(file(account, 'test.jsonl'), [{ chat_metadata: { world_info: 'bound' } }, { mes: account + '-chat' }].map(r => JSON.stringify(r)).join('\n'));
        writeFileSync(file(account, 'bound.json'), JSON.stringify({ entries: [{ content: account + '-book' }] }));
        writeFileSync(file(account, 'notes.jsonl'), '');
        state.revisions[account] = { chat: 'Card/test', book: 'bound', revision: '1', profile: 'demo-profile', origin };
    }
    state.writes = account => readFileSync(file(account, 'notes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const resources = {
        scope: account => state.revisions[account],
        read(account, job) {
            state.reads.push({ account, job });
            if (job === 'chat') return JSON.parse(readFileSync(file(account, 'test.jsonl'), 'utf8').split('\n')[1]).mes;
            return JSON.parse(readFileSync(file(account, 'bound.json'), 'utf8')).entries[0].content;
        },
        write(account, owner, value) {
            appendFileSync(file(account, owner + '.jsonl'), JSON.stringify({ value }) + '\n');
        },
        async send(account, job, targets) {
            const body = job === 'model' ? { ref: targets['model.use'], prompt: 'synthetic' } : {};
            const response = await fetch(origin + '/' + job, { method: 'POST', body: JSON.stringify(body), redirect: 'error',
                signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' } });
            if (!response.ok) throw Error('mock');
            return (await response.json()).value;
        },
    };
    const app = express();
    app.use((req, res, next) => {
        res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
        res.set('Cache-Control', 'no-store');
        if (req.method === 'POST' && (req.get('origin') !== state.url || !req.is('application/json'))) return res.sendStatus(403);
        next();
    });
    app.use(express.json({ limit: '4kb' }));
    app.use(cookieSession({ name: 'm4-' + randomUUID(), keys: [randomUUID()], sameSite: 'strict', httpOnly: true, maxAge: 600_000 }));
    app.post('/login', (req, res, next) => {
        req.session = { permissionSession: randomUUID() };
        users.router(req, res, next);
    });
    for (const path of ['permission-panel.html', 'permission-panel.js']) {
        app.get('/' + path, (req, res) => res.sendFile(fileURLToPath(new URL(path, import.meta.url))));
    }
    app.post('/command', users.setUserDataMiddleware, users.requireLoginMiddleware, createPermissionHost({
        resources, scheduler, now: () => state.time, available: () => state.enabled,
        load: tag => state.load ? state.load(tag) : sampleBytes(tag),
    }));
    state.url = await listen(t, app);
    return state;
}
