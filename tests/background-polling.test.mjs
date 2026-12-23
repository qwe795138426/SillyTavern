import * as diagnostics from '../public/scripts/runtime-errors.js';
// Synthetic DOM and deterministic monotonic time; exercise both real clients together.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

const source = ['util/background-polling', 'background-generation', 'task-panel'].map(file =>
    readFileSync(new URL(`../public/scripts/${file}.js`, import.meta.url), 'utf8')
        .replace(/^import .*;$/gm, '').replace(/^export /gm, '')).join('\n');

function page() {
    class Node extends EventTarget {
        children = [];
        style = {};
        setAttribute() {}
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        remove() { body.children = body.children.filter(child => child !== this); }
        contains() { return false; }
        click() { this.dispatchEvent(new Event('click')); this.onclick?.(); }
        showModal() { this.open = true; }
        close() { this.open = false; this.dispatchEvent(new Event('close')); }
        all() { return [this, ...this.children.flatMap(child => child.all())]; }
    }
    const body = new Node(), entry = new Node(), checkbox = new Node();
    const send = { before(panel) { panel.isConnected = true; body.append(panel); } };
    const find = text => body.all().find(item => item.textContent === text);
    const document = Object.assign(new EventTarget(), {
        hidden: false, body, createElement: () => new Node(),
        getElementById: id => ({ option_tasks: entry, background_generation: checkbox, send_form: send })[id] ?? body.children.find(item => item.id === id),
    });
    const window = Object.assign(new EventTarget(), { confirm: () => true });
    const timers = new Map(), calls = [], handlers = [];
    let time = 0, seq = 0;
    const scope = {
        ...diagnostics,
        document, window, performance: { now: () => time },
        setTimeout(fn, delay) { timers.set(++seq, { fn, at: time + delay }); return seq; },
        clearTimeout(id) { timers.delete(id); },
        toastr: { warning() {} },
        chat: [], characters: [{ avatar: 'A.png', chat: 'a' }], this_chid: 0, selected_group: null,
        eventSource: { on(type, fn) { if (type === 'changed') handlers.push(fn); } }, event_types: { CHAT_CHANGED: 'changed' },
        accountStorage: { getItem() {} }, getRequestHeaders: () => ({ test: 'status' }), captureChatSession: () => () => true,
        getChatVersion: () => 'v1', isGenerating: () => false, syncRemoteChat() {},
        async fetch(url, options) {
            const { promise, resolve, reject } = Promise.withResolvers();
            calls.push({ time, url, ...options, reject, resolve, body: JSON.parse(options.body), answer: data => resolve({ ok: true, headers: { get: () => 'v1' }, json: () => data }) });
            return promise; // deliberately ignore abort, even after a fresh request starts
        },
    };
    const api = Function(...Object.keys(scope), `'use strict';\n${source}\nreturn { initTaskPanel, initBackgroundGeneration, installBackgroundScheduling };`)(...Object.values(scope));
    return { ...api, ...scope, entry, find, timers, calls, handlers,
        init() { api.initBackgroundGeneration(); api.initTaskPanel(() => ({ test: 'list' })); },
        hide(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
        async advance(ms) {
            const end = time + ms;
            for (;;) {
                const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (!next || next[1].at > end) break;
                const [id, { at, fn }] = next;
                time = at;
                timers.delete(id);
                fn();
                await tick();
            }
            time = end;
        },
    };
}

const idle = { state: 'none' };
const list = file => ({ more: true, tasks: [{ avatar: 'A.png', file, plugins: [], generation: { state: 'running', cancelKey: file } }] });
const endpoint = '/api/background-generation';

test('one timer preserves independent deadlines, pagination, status id and cleanup', async () => {
    const p = page();
    p.init();
    p.entry.click();
    const [status, tasks] = p.calls;
    assert.equal(status.url, endpoint);
    assert.deepEqual(status.body, { action: 'status', avatar: 'A.png', file: 'a' });
    assert.equal(tasks.url, endpoint + '/tasks');
    assert.deepEqual(tasks.body, { action: 'list', page: 0 });
    assert.deepEqual([status.headers.test, tasks.headers.test], ['status', 'list']);
    status.answer(idle);
    tasks.answer(list('a'));
    await tick();
    assert.equal(p.timers.size, 1);
    p.find('下一页').click();
    p.calls.at(-1).answer(list('b'));
    await tick();
    for (let i = 1; i <= 3; i++) {
        assert.equal(p.timers.size, 1);
        await p.advance(5000);
        const query = p.calls.find(c => c.time === 5000 * i && c.url === endpoint + '/tasks');
        assert.deepEqual(query.body, { action: 'list', page: 1 });
        query.answer(list('b'));
        await tick();
    }
    const polls = p.calls.filter(c => c.url === endpoint);
    assert.deepEqual(polls.map(c => c.time), [0, 15000]);
    polls[1].answer({ state: 'running', id: 'job' });
    await tick();
    await p.advance(1500);
    assert.deepEqual(p.calls.at(-1).body, { action: 'status', avatar: 'A.png', file: 'a', id: 'job' });
    p.find('关闭').click();
    await p.advance(60000);
    assert.equal(p.timers.size, 0);
    assert.equal(p.calls.length, 8);
});

test('status backoff follows versioned idle and failure sequences without waiting for a hung list', async () => {
    const p = page();
    p.init();
    p.entry.click();
    const [first, pendingList] = p.calls;
    let status = first;
    const next = async (result, delay) => {
        const count = p.calls.length;
        if (result instanceof Error) status.reject(result);
        else status.answer(result);
        await tick();
        assert.equal(p.timers.size, 1);
        await p.advance(delay - 1);
        assert.equal(p.calls.length, count);
        await p.advance(1);
        assert.equal(p.calls.length, count + 1);
        status = p.calls.at(-1);
        assert.equal(status.body.action, 'status');
    };
    const unchanged = { state: 'none', version: 'v1' };
    for (const delay of [15000, 30000, 60000, 60000]) await next(unchanged, delay);
    for (const delay of [4000, 4000, 4000, 4000, 4000, 15000]) await next(Error('offline'), delay);
    await next(unchanged, 15000);
    await next(Error('offline'), 4000);
    p.hide(true);
    assert.ok(status.signal.aborted && pendingList.signal.aborted);
    assert.equal(p.timers.size, 0);
});

test('the optional scheduling adapter replaces a legacy watcher and releases it once', async () => {
    const p = page();
    p.init();
    const [legacy] = p.calls;
    const scheduled = [];
    let invalidate, closed = 0;
    const dispose = p.installBackgroundScheduling({
        scheduler: { run(account, options, query) { scheduled.push({ account, ...options }); return query(); } },
        getAccount: () => 'owner',
        subscribe(account, notify) {
            assert.equal(account, 'owner');
            invalidate = notify;
            return () => closed++;
        },
    });
    assert.ok(legacy.signal.aborted);
    assert.deepEqual(scheduled.map(({ account, kind, lane, priority }) => [account, kind, lane, priority]), [['owner', 'read', 'interactive', 2]]);
    invalidate();
    assert.ok(scheduled[0].signal.aborted);
    dispose(); dispose(); invalidate();
    assert.equal(closed, 1);
    assert.equal(scheduled.length, 2);
    assert.ok(scheduled[1].signal.aborted);
    assert.equal(p.calls.length, 4);
    p.calls.at(-1).answer({ state: 'running', id: 'current' });
    for (const call of p.calls.slice(0, -1)) call.answer({ state: 'running', id: 'obsolete' });
    await tick();
    const cancel = p.find('停止后台生成');
    cancel.click(); cancel.click();
    assert.equal(p.calls.length, 5);
    assert.deepEqual(p.calls.at(-1).body, { action: 'cancel', avatar: 'A.png', file: 'a', id: 'current' });
    p.characters[0].chat = 'other';
    p.handlers[0]();
    cancel.click();
    p.calls[4].answer({ state: 'cancelled' });
    await tick();
    assert.equal(p.calls.length, 6);
    assert.deepEqual(p.calls[5].body, { action: 'status', avatar: 'A.png', file: 'other' });
});

test('a lost cancel ACK resumes status only; the overlapping read cannot replace its target', async () => {
    const p = page();
    p.init();
    p.calls[0].answer({ state: 'running', id: 'job' });
    await tick();
    await p.advance(1500);
    const previous = p.calls.at(-1);
    p.find('停止后台生成').click();
    assert.ok(previous.signal.aborted);
    p.calls.at(-1).reject(Error('lost'));
    await tick();
    previous.answer({ state: 'running', id: 'late' });
    await tick();
    await p.advance(1500);
    assert.deepEqual(p.calls.map(c => c.body.action), ['status', 'status', 'cancel', 'status']);
    assert.equal(p.calls.at(-1).body.id, 'job');
});

test('duplicate init, hidden cancellation, late results, BFCache and dialog reopen cannot replay writes', async () => {
    const p = page();
    p.init(); p.init();
    p.entry.click(); p.entry.click();
    assert.equal(p.handlers.length, 1);
    assert.equal(p.calls.length, 2);
    const [original, first] = p.calls;
    first.answer(list('first'));
    await tick();
    const stop = p.find('取消生成');
    stop.click(); stop.click();
    const cancel = p.calls.at(-1);
    assert.deepEqual(cancel.body, { action: 'cancel', cancelKey: 'first' });
    p.hide(true);
    assert.ok(cancel.signal.aborted && original.signal.aborted);
    p.handlers[0]();
    p.window.dispatchEvent(new Event('online'));
    await p.advance(30000);
    assert.equal(p.calls.length, 3);
    p.hide(false); p.hide(false);
    assert.equal(p.calls.length, 5);
    const [active, fresh] = p.calls.slice(-2);
    cancel.answer({ state: 'cancelled' }); original.answer(idle);
    await tick();
    assert.equal(p.timers.size, 0);
    assert.equal(p.calls.length, 5);
    p.window.dispatchEvent(new Event('pagehide'));
    assert.ok(active.signal.aborted && fresh.signal.aborted);
    p.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    assert.equal(p.calls.length, 7);
    p.calls[5].answer(idle); p.calls[6].answer(list('new'));
    await tick();
    fresh.answer(list('old')); active.answer(idle);
    await tick();
    assert.ok(p.find('A / new') && !p.find('A / old'));
    assert.equal(p.timers.size, 1);
    p.find('刷新').click();
    const closing = p.calls.at(-1);
    p.find('关闭').click();
    assert.ok(closing.signal.aborted);
    p.entry.click();
    closing.answer(list('old'));
    p.calls.at(-1).answer(list('reopened'));
    await tick();
    assert.ok(p.find('A / reopened') && !p.find('A / old'));
    assert.equal(p.calls.filter(c => c.body.action === 'cancel').length, 1);
    p.find('关闭').click();
    p.window.dispatchEvent(new Event('pagehide'));
    assert.equal(p.timers.size, 0);
});

test('panel cancellation and list failures stay separate; a hidden late rejection is silent', async () => {
    const p = page();
    p.init();
    p.entry.click();
    p.calls[1].answer(list('private-file'));
    await tick();
    p.find('取消生成').click();
    p.calls.at(-1).reject(Error('private-cancel'));
    await tick();
    p.calls.at(-1).reject(Error('private-list'));
    await tick();
    const [listError, cancelError] = diagnostics.recentRuntimeErrors();
    assert.deepEqual([listError.stage, cancelError.stage, cancelError.outcome], ['list', 'cancel', 'unconfirmed']);
    assert.ok(p.find(`${cancelError.text} · ${listError.text}`));
    assert.doesNotMatch(JSON.stringify([listError, cancelError]), /private/);
    p.find('刷新').click();
    p.hide(true);
    p.calls.at(-1).reject(Error('late'));
    await tick();
    assert.equal(diagnostics.recentRuntimeErrors()[0], listError);
    assert.equal(p.calls.filter(item => item.body.action === 'cancel').length, 1);
});

test('an explicit review rejection remains visible after the follow-up list and is not replayed', async () => {
    const p = page();
    p.init();
    p.entry.click();
    const rows = list('private');
    rows.tasks[0].generation = { phase: 'unknown', state: 'interrupted', reviewKey: 'private-key' };
    p.calls[1].answer(rows);
    await tick();
    p.find('已核对用量').click();
    p.calls.at(-1).resolve(new Response('private', { status: 409 }));
    await tick();
    p.calls.at(-1).answer(rows);
    await tick();
    const item = diagnostics.recentRuntimeErrors()[0];
    assert.deepEqual([item.stage, item.reason, item.status, item.outcome], ['review', 'conflict', 409, 'rejected']);
    assert.ok(p.find(item.text));
    assert.doesNotMatch(item.text, /private/);
    assert.equal(p.calls.filter(c => c.body.action === 'review').length, 1);
});
