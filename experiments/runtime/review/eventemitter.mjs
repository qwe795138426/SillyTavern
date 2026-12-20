// Isolated upstream candidate test: public/lib/eventemitter.js only.
// Run from a source copy with node_modules linked; no browser, network or real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

const noop = () => {};
function emitterFixture() {
    const errors = [];
    const source = fs.readFileSync('public/lib/eventemitter.js', 'utf8');
    const Emitter = Function('localStorage', 'console', source.replace('export { EventEmitter }', 'return EventEmitter;'))(
        { getItem: noop }, { debug: noop, error: err => errors.push(err.message), trace: noop });
    return { emitter: new Emitter(['ready']), errors };
}

test('events: removing a pending once by original callback works', async () => {
    const { emitter } = emitterFixture();
    let calls = 0;
    const handler = () => calls++;
    emitter.once('settings', handler);
    emitter.removeListener('settings', handler);
    await emitter.emit('settings');
    assert.equal(calls, 0);
});

test('events: overlapping emits await a once callback exactly once and handle async failures', async () => {
    const { emitter, errors } = emitterFixture();
    const order = [];
    emitter.on('save', async () => await tick());
    emitter.once('save', async () => { await tick(); order.push('once'); throw new Error('once failed'); });
    emitter.on('save', () => order.push('next'));
    await Promise.all([emitter.emit('save'), emitter.emit('save')]);
    await tick();
    assert.deepEqual(errors, ['once failed']);
    assert.equal(order.filter(x => x === 'once').length, 1);
    assert.equal(order.at(-1), 'next');
    assert.equal(order.length, 3);
});

test('events: late ready listeners and synchronous dispatch observe rejected promises', async () => {
    const { emitter, errors } = emitterFixture();
    await emitter.emit('ready');
    emitter.once('ready', async () => { throw new Error('ready failed'); });
    emitter.on('status', async () => { throw new Error('status failed'); });
    emitter.emitAndWait('status');
    await tick();
    assert.deepEqual(errors, ['ready failed', 'status failed']);
});
