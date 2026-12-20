import assert from 'node:assert/strict';
import { test, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, initAuth } from './permission-fixture.mjs';
import { receiptLimit, sampleBytes } from './permission-host.mjs';

let users;
before(async t => { users = await initAuth(t); });
const operations = {
    chat: ['chat.read'], book: ['book.read'], save: ['private.write'], ping: ['network.send'],
    model: ['model.use', 'budget.spend', 'network.send', 'private.write'], later: ['background.run', 'private.write'],
};
const rights = [...new Set(Object.values(operations).flat())];
function run(grant, job) {
    return { action: 'run', ticket: grant.ticket, job,
        targets: Object.fromEntries(operations[job].map(right => [right, grant.objects[right]])) };
}
async function login(state, handle) {
    const headers = { origin: state.url, 'content-type': 'application/json' };
    const post = (path, body, extra = {}) => fetch(state.url + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const auth = await post('/login', { handle, password: 'demo-' + handle });
    assert.equal(auth.status, 200);
    headers.cookie = auth.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const invalidSignature = headers.cookie.replace(/\.sig=[^;]+/, '.sig=invalid');
    assert.notEqual(invalidSignature, headers.cookie);
    assert.equal((await post('/command', { action: 'status' }, { cookie: invalidSignature })).status, 403);
    async function command(body, expected = 200) {
        const res = await post('/command', body);
        const data = await res.json();
        assert.equal(res.status, expected, `${body.action} ${body.job ?? ''}: ${data.error}`);
        return data;
    }
    async function deny(body, reason) {
        assert.deepEqual(await command(body, 403), { error: reason });
    }
    const offer = (release = 'notes-2') => command({ action: 'offer', release });
    async function install(selected = rights, release) {
        const { proposal, permissions } = await offer(release);
        const grant = await command({ action: 'allow', proposal, rights: selected });
        return { ...grant, objects: Object.fromEntries(permissions.map(p => [p.right, p.object])) };
    }
    const status = () => command({ action: 'status' });
    return { post, command, deny, offer, install, status };
}

for (const account of ['alice', 'bob']) {
    test(`${account}: signed login, account/session binding and seven object/operation decisions`, async t => {
        const s = await fixture(t, users);
        const client = await login(s, account);
        const other = await login(s, account === 'alice' ? 'bob' : 'alice');
        const tab = await login(s, account);
        for (const headers of [{ cookie: '' }, { cookie: 'handle=' + account }, { origin: 'null' }, { origin: 'http://127.0.0.1:1' }]) {
            assert.equal((await client.post('/command', { action: 'status' }, headers)).status, 403);
        }
        assert.equal((await client.post('/login', { handle: account, password: 'wrong' })).status, 403);
        const { proposal } = await client.offer('notes-1');
        await other.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
        await client.deny({ action: 'allow', proposal, rights }, 'DENIED');
        await client.deny({ action: 'deny', proposal }, 'PROPOSAL');
        const peer = await client.install(['chat.read'], 'reader-1');
        assert.equal((await client.command(run(peer, 'chat'))).value, account + '-chat');
        const g = await client.install();
        const statusBefore = await client.status();
        assert.equal(statusBefore.components.find(item => item.owner === 'notes').registration, g.registration);
        assert.ok(!JSON.stringify(statusBefore).includes(g.ticket));
        assert.ok(!JSON.stringify(await tab.status()).includes(g.registration));
        await client.deny({ ...run(g, 'chat'), ticket: g.registration }, 'TICKET');
        await client.deny({ ...run(g, 'save'), ticket: peer.ticket }, 'DENIED');
        for (const forged of [{ account }, { owner: 'notes' }, { caller: 'reader' }, { cost: 0 }, { url: s.url }, { version: 2 }]) {
            await client.deny({ ...run(g, 'model'), ...forged }, 'FIELDS');
        }
        await client.deny({ ...run(g, 'chat'), ticket: 'notes' }, 'TICKET');
        await client.deny({ ...run(g, 'chat'), job: 'chat.write' }, 'OPERATION');
        await client.deny({ ...run(g, 'model'), targets: run(g, 'ping').targets }, 'OPERATION');
        for (const job in operations) {
            const request = run(g, job);
            await other.deny(request, 'TICKET');
            await tab.deny(request, 'TICKET');
            for (const right of operations[job]) {
                await client.deny({ ...request, targets: { ...request.targets, [right]: 'unbound' } }, 'OBJECT');
            }
        }
        assert.deepEqual((await other.status()).receipts, []);
        for (const right of rights) {
            const partial = await client.install(rights.filter(r => r !== right));
            for (const job in operations) {
                if (operations[job].includes(right)) await client.deny(run(partial, job), 'DENIED');
            }
        }
        assert.equal(s.calls.length, 0);
        assert.deepEqual(s.writes(account), []);
        assert.deepEqual(s.reads, [{ account, job: 'chat' }]);
        assert.equal((await client.status()).receipts.length, 1);
        const current = await client.install();
        await client.deny(run(g, 'chat'), 'TICKET');
        assert.equal((await client.command(run(current, 'chat'))).value, account + '-chat');
        assert.equal((await client.command(run(current, 'book'))).value, account + '-book');
        for (const job of ['save', 'ping', 'later', 'model']) await client.command(run(current, job));
        assert.deepEqual(s.calls, [{ path: '/ping', body: {} }, { path: '/model', body: { ref: 'demo-profile', prompt: 'synthetic' } }]);
        assert.deepEqual(s.writes(account), [{ value: 'saved' }, { value: 'background' }, { value: 'synthetic-response' }]);
        assert.deepEqual(s.writes(account === 'alice' ? 'bob' : 'alice'), []);
        const status = await client.status();
        assert.equal(status.spent, 1);
        assert.deepEqual(status.receipts.map(r => r.state), Array(7).fill('done'));
        for (const r of status.receipts) assert.deepEqual(Object.keys(r).sort(), ['charged', 'component', 'id', 'job', 'state']);
    });

    test(`${account}: expiry, stale scope, budget race, no free reset after reapproval`, async t => {
        const s = await fixture(t, users);
        const c = await login(s, account);
        const old = await c.install();
        const { proposal } = await c.offer();
        s.time += 60_000;
        await c.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
        await c.deny(run(old, 'model'), 'EXPIRED');
        const scope = s.revisions[account];
        for (const key of ['chat', 'book', 'revision', 'profile', 'origin']) {
            const g = await c.install();
            s.revisions[account] = { ...scope, [key]: 'changed' };
            await c.deny(run(g, 'model'), 'STALE');
            s.revisions[account] = scope;
            await c.deny(run(g, 'model'), 'TICKET');
        }
        const g = await c.install();
        assert.equal(s.calls.length, 0);
        s.hold = Promise.withResolvers();
        s.arrived = Promise.withResolvers();
        const pending = Array.from({ length: 5 }, () => c.post('/command', run(g, 'model')));
        await s.arrived.promise;
        s.hold.resolve();
        const responses = await Promise.all(pending);
        assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 403, 403, 403]);
        for (const res of responses.filter(r => !r.ok)) assert.deepEqual(await res.json(), { error: 'BUDGET' });
        await c.command({ action: 'revoke', component: 'notes' });
        await c.deny(run(await c.install(), 'model'), 'BUDGET');
        assert.equal(s.calls.length, 2);
        assert.equal(s.writes(account).length, 2);
        const status = await c.status();
        assert.equal(status.spent, 2);
        assert.equal(status.receipts.filter(r => r.state === 'rejected').length, 4);
        assert.equal(status.receipts.reduce((n, r) => n + r.charged, 0), 2);
    });

    for (const action of ['revoke', 'disable']) {
        test(`${account}: ${action} cancels queued work and discards received model result`, async t => {
            const s = await fixture(t, users);
            const c = await login(s, account);
            const g = await c.install();
            const { proposal } = await c.offer();
            s.hold = Promise.withResolvers();
            s.arrived = Promise.withResolvers();
            const blocker = s.scheduler.run(account, { kind: 'read', lane: 'disk' }, () => s.hold.promise);
            const model = c.post('/command', run(g, 'model'));
            const queued = c.post('/command', run(g, 'later'));
            await s.arrived.promise;
            for (let i = 0; s.scheduler.size() !== 2 && i < 100; i++) await sleep(5);
            assert.equal(s.scheduler.size(), 2);
            const state = action === 'revoke' ? 'revoked' : 'disabled';
            assert.deepEqual(await c.command({ action, component: 'notes' }), { state });
            await c.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
            assert.equal((await queued).status, 403);
            assert.equal(s.scheduler.size(), 1);
            for (const job in operations) await c.deny(run(g, job), 'TICKET');
            assert.equal((await c.status()).components[0].state, state);
            await c.install(); // A fresh approval must not revive old in-flight work.
            s.hold.resolve();
            await blocker;
            assert.equal((await model).status, 403);
            assert.equal(s.calls.length, 1);
            assert.deepEqual(s.writes(account), []);
            const status = await c.status();
            assert.deepEqual(status.receipts.map(r => r.state).sort(), ['discarded', 'rejected']);
            assert.equal(status.spent, 1);
        });
    }
}

for (const fault of ['isolation', 'expiry', 'revision', 'network']) {
    test(`in-flight ${fault}: reject commit, retain receipt`, async t => {
        const s = await fixture(t, users);
        const c = await login(s, 'alice');
        const g = await c.install();
        s.hold = Promise.withResolvers();
        s.arrived = Promise.withResolvers();
        const model = c.post('/command', run(g, 'model'));
        await s.arrived.promise;
        if (fault === 'isolation') s.enabled = false;
        if (fault === 'expiry') s.time += 60_000;
        if (fault === 'revision') s.revisions.alice.revision = '2';
        if (fault === 'network') s.fail = true;
        s.hold.resolve();
        assert.equal((await model).status, fault === 'network' ? 503 : 403);
        assert.equal(s.calls.length, 1);
        assert.deepEqual(s.writes('alice'), []);
        const status = await c.status();
        assert.equal(status.spent, 1);
        assert.deepEqual(status.receipts.map(r => r.state), [fault === 'network' ? 'unknown' : 'discarded']);
        if (fault === 'isolation') {
            assert.equal(status.components[0].state, 'disabled');
            await c.deny({ action: 'offer', release: 'notes-2' }, 'ISOLATION');
            s.enabled = true;
            await c.deny(run(g, 'save'), 'TICKET');
        }
    });
}

test('loss of isolation invalidates every account, component and pending review', async t => {
    const s = await fixture(t, users);
    const alice = await login(s, 'alice');
    const bob = await login(s, 'bob');
    const a = await alice.install();
    const b = await bob.install();
    const peer = await alice.install(['book.read'], 'reader-1');
    const { proposal } = await bob.offer();
    s.enabled = false;
    await alice.deny(run(a, 'save'), 'ISOLATION');
    s.enabled = true;
    await bob.deny(run(b, 'model'), 'TICKET');
    await alice.deny(run(peer, 'book'), 'TICKET');
    await bob.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
    for (const client of [alice, bob]) {
        const status = await client.status();
        assert.ok(status.components.every(c => c.state === 'disabled'));
        assert.deepEqual(status.receipts, []);
    }
    assert.deepEqual(s.reads, []);
    assert.deepEqual(s.writes('alice'), []);
    assert.deepEqual(s.calls, []);
});

test('review expires or becomes stale when the authoritative binding changes', async t => {
    const s = await fixture(t, users);
    const client = await login(s, 'alice');
    const g = await client.install();
    const { proposal } = await client.offer();
    s.revisions.alice.book = 'replacement';
    await client.deny({ action: 'allow', proposal, rights }, 'STALE');
    await client.deny(run(g, 'book'), 'TICKET');
    const changed = await client.offer();
    assert.ok(changed.permissions.every(p => p.added));
    s.time += 60_000;
    const fresh = await client.offer();
    assert.ok(fresh.permissions.every(p => p.added));
    assert.deepEqual(s.reads, []);
});

test('revision change during review retires the old grant and proposal even after a switch back', async t => {
    const s = await fixture(t, users);
    const c = await login(s, 'alice');
    const old = await c.install();
    const { proposal } = await c.offer();
    s.revisions.alice.revision = 'private-marker';
    const state = await c.status();
    assert.equal(state.components[0].state, 'stale');
    assert.doesNotMatch(JSON.stringify(state), /private-marker/);
    s.revisions.alice.revision = '1';
    await c.deny(run(old, 'model'), 'TICKET');
    await c.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
    assert.ok((await c.offer()).permissions.every(p => p.added));
    assert.equal(s.calls.length, 0);
});

test('a changed binding retires an outstanding grant and review before switching back', async t => {
    const s = await fixture(t, users);
    const c = await login(s, 'alice');
    const old = await c.install();
    const { proposal } = await c.offer();
    const original = s.revisions.alice.book;
    s.revisions.alice.book = 'private-marker';
    await c.deny(run(old, 'book'), 'STALE');
    s.revisions.alice.book = original;
    await c.deny({ action: 'allow', proposal, rights }, 'PROPOSAL');
    await c.deny(run(old, 'model'), 'TICKET');
    assert.equal(s.calls.length, 0);
    assert.equal(s.reads.length, 0);
    const fresh = await c.install();
    s.revisions.alice.chat = 'other';
    assert.ok((await c.offer()).permissions.every(p => p.added));
    await c.deny(run(fresh, 'save'), 'TICKET');
});

test('receipt overflow preserves unknown charges and excludes private data', async t => {
    const s = await fixture(t, users);
    const c = await login(s, 'alice');
    const g = await c.install();
    s.fail = true;
    await c.command(run(g, 'model'), 503);
    s.fail = false;
    await c.deny(run(g, 'model'), 'UNCONFIRMED');
    const fresh = await c.install();
    await c.deny(run(fresh, 'model'), 'UNCONFIRMED');
    for (let i = 0; i < receiptLimit * 2; i++) await c.command(run(fresh, 'chat'));
    const status = await c.status();
    assert.equal(status.receipts.length, receiptLimit);
    assert.equal(status.receipts[0].state, 'unknown');
    assert.equal(status.spent, 1);
    assert.equal(s.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(status), /alice-chat|demo-profile|127\.0\.0\.1|Card\/test/);
});

test('deny foreign WASM import, altered package and unavailable runtime without fallback', async t => {
    const s = await fixture(t, users);
    const c = await login(s, 'alice');
    for (const fault of ['IMPORTS', 'PACKAGE', 'ISOLATION']) {
        const g = await c.install();
        const { proposal } = await c.offer();
        s.load = tag => {
            if (fault === 'ISOLATION') throw Error('no wasm');
            if (fault === 'PACKAGE') return sampleBytes(3);
            const bytes = sampleBytes(tag);
            bytes.write('net', bytes.indexOf('cap'));
            assert.equal(WebAssembly.validate(bytes), true);
            return bytes;
        };
        await c.deny({ action: 'allow', proposal, rights }, fault);
        assert.equal((await c.status()).components[0].state, 'disabled');
        await c.deny(run(g, 'model'), 'TICKET');
        s.load = null;
    }
    assert.equal(s.calls.length, 0);
    assert.deepEqual(s.writes('alice'), []);
});
