import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBackgroundRuntime } from '../src/background-runtime.js';

const RETRY = 'retry: 1000\n\n';
const INVALIDATE = 'data: 1\n\n';
const HEARTBEAT = ': ping\n\n';
const alice = { profile: { handle: 'alice' }, directories: { chats: '/synthetic/alice' } };
const bob = { profile: { handle: 'bob' }, directories: { chats: '/synthetic/bob' } };

class Response extends EventEmitter {
    constructor(hooks = {}) {
        super();
        this.hooks = hooks;
        this.writes = [];
        this.destroyCalls = 0;
        this.endCalls = 0;
    }

    set(headers) {
        this.headers = headers;
        this.hooks.set?.call(this, headers);
        return this;
    }

    write(data) {
        this.writes.push(data);
        return this.hooks.write?.call(this, data) ?? true;
    }

    destroy() {
        this.destroyCalls++;
        this.hooks.destroy?.call(this);
        return this;
    }

    end() {
        this.endCalls++;
        this.hooks.end?.call(this);
        return this;
    }

    sendStatus(status) {
        this.status = status;
        return this;
    }
}

function fixture(t) {
    const timers = new Set();
    t.mock.method(globalThis, 'setInterval', (callback, delay) => {
        assert.equal(delay, 20000);
        const timer = { callback, unref() { return this; } };
        timers.add(timer);
        return timer;
    });
    t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
    t.mock.method(console, 'warn', () => {});
    const runtime = createBackgroundRuntime();
    t.after(() => runtime.close());
    return {
        runtime,
        timers,
        tick() {
            for (const timer of [...timers]) {
                if (timers.has(timer)) timer.callback();
            }
        },
    };
}

function subscribe(runtime, user, hooks) {
    const response = new Response(hooks);
    runtime.subscribe(user, response);
    return response;
}

function fillAccount(runtime, user, count = 4) {
    const peers = Array.from({ length: count }, () => subscribe(runtime, user));
    for (const peer of peers) {
        assert.equal(peer.status, undefined);
        assert.deepEqual(peer.writes, [RETRY]);
    }
    assert.equal(subscribe(runtime, user).status, 503);
    return peers;
}

test('four slots are scoped to both account handle and chat directory', t => {
    const { runtime, timers } = fixture(t);
    const otherHandle = { profile: { handle: 'bob' }, directories: alice.directories };
    const otherDirectory = { profile: alice.profile, directories: bob.directories };
    const peers = fillAccount(runtime, alice);
    const others = [...fillAccount(runtime, otherHandle), ...fillAccount(runtime, otherDirectory)];
    assert.deepEqual(peers[0].headers, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
    });

    runtime.notify(alice);
    for (const peer of peers) assert.deepEqual(peer.writes, [RETRY, INVALIDATE]);
    for (const peer of others) assert.deepEqual(peer.writes, [RETRY]);
    for (const peer of peers) peer.emit('close');
    assert.equal(timers.size, 8);

    const replacements = fillAccount(runtime, alice);
    for (const peer of peers) peer.emit('close');
    runtime.notify(alice);
    for (const peer of replacements) assert.deepEqual(peer.writes, [RETRY, INVALIDATE]);
    for (const peer of others) assert.deepEqual(peer.writes, [RETRY]);
    assert.equal(timers.size, 12);
});

const handshakeFailures = {
    'header exception': { set() { throw new Error('header failure'); } },
    'write exception': { write() { throw new Error('write failure'); } },
    backpressure: { write() { return false; } },
};

for (const [name, hooks] of Object.entries(handshakeFailures)) {
    test(`handshake ${name} immediately frees capacity without waiting for close`, t => {
        const { runtime, timers } = fixture(t);
        const failed = [];
        for (let i = 0; i < 6; i++) {
            const peer = new Response(hooks);
            assert.doesNotThrow(() => runtime.subscribe(alice, peer));
            assert.equal(peer.status, undefined);
            assert.equal(peer.destroyCalls, 1);
            assert.equal(peer.listenerCount('close'), 0);
            assert.equal(timers.size, 0);
            failed.push(peer);
        }
        const peers = fillAccount(runtime, alice);
        for (const peer of failed) {
            peer.emit('close');
            peer.emit('close');
        }
        runtime.notify(alice);
        for (const peer of peers) assert.deepEqual(peer.writes, [RETRY, INVALIDATE]);
        assert.equal(timers.size, 4);
    });
}

for (const stage of ['headers', 'write', 'backpressure']) {
    test(`synchronous close during handshake ${stage} leaves no peer or heartbeat`, t => {
        const { runtime, timers } = fixture(t);
        for (let i = 0; i < 6; i++) {
            const peer = subscribe(runtime, alice, {
                set() {
                    if (stage === 'headers') this.emit('close');
                },
                write() {
                    this.emit('close');
                    return stage !== 'backpressure';
                },
            });
            assert.equal(peer.status, undefined);
            assert.equal(peer.destroyCalls, 0);
            assert.equal(peer.listenerCount('close'), 0);
            assert.equal(timers.size, 0);
        }
        fillAccount(runtime, alice);
    });
}

const failures = [
    { name: 'write exception', throws: true },
    { name: 'backpressure' },
    { name: 'write and destroy exceptions', throws: true, destroyThrows: true },
    { name: 'backpressure and destroy exception', destroyThrows: true },
    { name: 'destroy closes then throws', destroyThrows: true, destroyCloses: true },
    { name: 'synchronous close', closes: true },
    { name: 'synchronous close with backpressure', closes: true, backpressure: true },
    { name: 'synchronous close then write exception', closes: true, throws: true },
];

for (const frame of [INVALIDATE, HEARTBEAT]) {
    for (const failure of failures) {
        const event = frame === INVALIDATE ? 'notify' : 'heartbeat';
        test(`${event} isolates ${failure.name} from other peers and accounts`, t => {
            const { runtime, timers, tick } = fixture(t);
            const bad = subscribe(runtime, alice, {
                write(data) {
                    if (data !== frame) return true;
                    if (failure.closes) this.emit('close');
                    if (failure.throws) throw new Error('write failure');
                    return Boolean(failure.closes && !failure.backpressure);
                },
                destroy() {
                    if (failure.destroyCloses) this.emit('close');
                    if (failure.destroyThrows) throw new Error('destroy failure');
                },
            });
            const good = subscribe(runtime, alice);
            const other = subscribe(runtime, bob);

            assert.doesNotThrow(() => frame === INVALIDATE ? runtime.notify(alice) : tick());
            assert.deepEqual(bad.writes, [RETRY, frame]);
            assert.deepEqual(good.writes, [RETRY, frame]);
            assert.deepEqual(other.writes, frame === INVALIDATE ? [RETRY] : [RETRY, HEARTBEAT]);
            assert.equal(bad.destroyCalls, failure.closes ? 0 : 1);
            assert.equal(bad.listenerCount('close'), 0);
            assert.equal(timers.size, 2);

            const replacements = fillAccount(runtime, alice, 3);
            bad.emit('close');
            bad.emit('close');
            assert.doesNotThrow(() => runtime.notify(alice));
            assert.doesNotThrow(tick);
            assert.deepEqual(bad.writes, [RETRY, frame]);
            assert.equal(bad.destroyCalls, failure.closes ? 0 : 1);
            for (const peer of replacements) assert.deepEqual(peer.writes, [RETRY, INVALIDATE, HEARTBEAT]);
            assert.deepEqual(good.writes, [RETRY, frame, INVALIDATE, HEARTBEAT]);
            assert.deepEqual(other.writes, frame === INVALIDATE ? [RETRY, HEARTBEAT] : [RETRY, HEARTBEAT, HEARTBEAT]);
            assert.equal(timers.size, 5);
        });
    }
}

test('handshake destroy exceptions do not escape or retain slots', t => {
    const { runtime, timers } = fixture(t);
    for (let i = 0; i < 6; i++) {
        const peer = new Response({
            write() { throw new Error('write failure'); },
            destroy() { throw new Error('destroy failure'); },
        });
        assert.doesNotThrow(() => runtime.subscribe(alice, peer));
        assert.equal(peer.destroyCalls, 1);
        assert.equal(timers.size, 0);
    }
    fillAccount(runtime, alice);
});

test('close synchronously releases all peers despite throwing or reentrant end', t => {
    const { runtime, timers, tick } = fixture(t);
    const bad = subscribe(runtime, alice, { end() { throw new Error('end failure'); } });
    const reentrant = subscribe(runtime, alice, {
        end() {
            this.emit('close');
            runtime.close();
            throw new Error('end failure after close');
        },
    });
    const good = subscribe(runtime, alice);
    const other = subscribe(runtime, bob);
    const peers = [bad, reentrant, good, other];

    assert.doesNotThrow(() => runtime.close());
    assert.equal(runtime.paused, true);
    assert.equal(timers.size, 0);
    for (const peer of peers) {
        assert.equal(peer.endCalls, 1);
        assert.equal(peer.listenerCount('close'), 0);
        peer.emit('close');
    }
    assert.doesNotThrow(() => runtime.close());
    runtime.notify(alice);
    runtime.notify(bob);
    tick();
    for (const peer of peers) {
        assert.equal(peer.endCalls, 1);
        assert.deepEqual(peer.writes, [RETRY]);
    }
    assert.equal(subscribe(runtime, alice).status, 503);
    assert.equal(subscribe(runtime, bob).status, 503);
});
