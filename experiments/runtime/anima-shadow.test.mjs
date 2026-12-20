import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from '../../public/lib/eventemitter.js';
import { createExtensionServices } from '../../public/scripts/extension-services.js';

const enabled = process.env.ST_RUNTIME_M5 === '1';
test('Anima: shadow observes the selected task and version without dispatching', { skip: !enabled }, async () => {
    const { createStatusPilot } = await import('../../public/scripts/extensions/third-party/Anima-Memory-System/scripts/status_pilot.js');
    const host = createExtensionServices();
    let message, dispatch, executions = 0, scheduled = 0;
    const eventSource = new EventEmitter();
    const pilot = createStatusPilot({
        configured: () => true,
        context: () => ({ services: host.api, eventSource, registerBackgroundEffect(op, enabled, fn) {
            dispatch = fn;
            return () => { dispatch = undefined; };
        }, schedulePluginEffects() {} }),
        message: () => message, complete: text => text.endsWith('.'),
        eligible: task => task.current() && !message.is_user && message.message_id === task.index && message.message.endsWith('.'),
        execute: task => { assert.equal(task.pilot, true); executions++; return true; },
    });
    assert.equal(pilot.inspect().mode, 'legacy');
    assert.ok(pilot.setMode('shadow'));
    assert.equal(dispatch, undefined);
    await host.manage(host.diagnostics()[0].key, 'allow');
    for (const [index, text, user, selected] of [[2, 'ok.', false, true], [1, 'ok.', false, false], [2, 'short', false, false], [2, 'question.', true, false]]) {
        message = { message_id: index, message: text, is_user: user };
        await dispatch({ index: 2, last: { is_user: user }, version: 'v7', current: () => true,
            schedule(signal, run) { assert.equal(signal.aborted, false); scheduled++; return run(); } });
        const target = selected ? { op: 'anima.status', index: 2, version: 'v7' } : null;
        assert.deepEqual(pilot.inspect().comparison, { legacy: target, shadow: target });
    }
    assert.deepEqual([scheduled, executions], [1, 1]);
    const old = dispatch;
    const { key } = host.diagnostics()[0];
    await host.manage(key, 'revoke');
    await host.manage(key, 'allow');
    message = { message_id: 2, message: 'ok.', is_user: false };
    const effect = { index: 2, last: { is_user: false }, version: 'v8', current: () => true,
        schedule(signal, run) { scheduled++; return run(); } };
    assert.equal(await old(effect), false);
    assert.deepEqual([scheduled, executions], [1, 1]);
    assert.equal(await dispatch(effect), true);
    assert.deepEqual([scheduled, executions], [2, 2]);
    host.close();
});
