import assert from 'node:assert/strict';
import test from 'node:test';
import { createTokenScope } from './token-scope.mjs';

const input = { endpoint: '/count?model=a', payload: '测试' };
const aborted = { name: 'AbortError' };
function fixture() {
    const calls = [];
    const scope = createTokenScope((endpoint, payload, signal) => new Promise((resolve, reject) => {
        calls.push({ endpoint, payload, signal, resolve, reject });
    }));
    return { ...scope, calls };
}

test('unloading one consumer detaches only that waiter', async () => {
    const f = fixture(), extension = new AbortController();
    const a = f.count(input, extension.signal), b = f.count(input);
    await Promise.resolve();
    extension.abort();
    await assert.rejects(a, aborted);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].signal.aborted, false);
    f.calls[0].resolve(4);
    assert.equal(await b, 4);
    assert.equal(await f.count(input), 4);
    assert.equal(f.calls.length, 1);
});

test('an old completion cannot publish into a replacement or remove it', async () => {
    const f = fixture(), a = new AbortController();
    const first = f.count(input, a.signal);
    await Promise.resolve();
    a.abort();
    await assert.rejects(first, aborted);
    assert.ok(f.calls[0].signal.aborted);
    const next = f.count(input);
    f.calls[0].resolve(99);
    await new Promise(resolve => setImmediate(resolve));
    const other = f.count(input);
    f.calls[1].resolve(5);
    assert.deepEqual(await Promise.all([next, other]), [5, 5]);
    assert.equal(f.calls.length, 2);
});

test('rejection does not poison future calls', async () => {
    const f = fixture();
    const both = Promise.allSettled([f.count(input), f.count(input)]);
    await Promise.resolve();
    f.calls[0].reject(new Error('test failure'));
    assert.deepEqual((await both).map(x => x.status), ['rejected', 'rejected']);
    const retry = f.count(input);
    await Promise.resolve();
    f.calls[1].resolve(0);
    assert.equal(await retry, 0);
});

test('edit, model, padding, revision and separate account/tab/generation scopes do not collide', async () => {
    let total = 0;
    const dispatch = () => ++total;
    const scope = createTokenScope(dispatch);
    const variants = [{}, { payload: '修改' }, { endpoint: '/count?model=b' }, { padding: 8 }, { revision: 2 }];
    assert.deepEqual(await Promise.all(variants.map(v => scope.count({ ...input, ...v }))), [1, 2, 3, 12, 5]);
    for (let i = 0; i < 3; i++) assert.equal(await createTokenScope(dispatch).count(input), i + 6);
});

test('pre-cancel and session close prevent dispatch and detach all waiters', async () => {
    const f = fixture();
    await assert.rejects(f.count(input, AbortSignal.abort()), aborted);
    const result = f.count(input);
    f.close();
    await assert.rejects(result, aborted);
    await assert.rejects(f.count(input), aborted);
    assert.equal(f.calls.length, 0);
});
