import { createRuntimeScheduler } from '../public/scripts/util/runtime-scheduler.js';
import { pageBus, runtimeEvents } from '../public/scripts/util/runtime-bus.js';
// Synthetic DOM and deterministic monotonic time; exercise both real clients together.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'acorn';
import { setImmediate as tick } from 'node:timers/promises';

const body = file => readFileSync(new URL(`../public/scripts/${file}.js`, import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
// Keep transport, shared clock and policy in the same synthetic page.
const source = `${body('util/background-polling')}
const diagnostics = (() => {
    ${body('util/provider-reason')}
    ${body('runtime-errors').replace("await import('./util/runtime-bus.js')", '{ pageBus: testBus }')}
    return { saveFailureOutcome, captureRuntimeScope, invalidateRuntimeScope, subscribeRuntimeScope, reportTaskFailure, reportRuntimeError, runtimeErrorFor, recentRuntimeErrors, subscribeRuntimeErrors, runtimeErrors, requestTaskList, fetchTaskList, assertTaskReadActive };
})();
const { saveFailureOutcome, captureRuntimeScope, invalidateRuntimeScope, subscribeRuntimeScope, reportTaskFailure, reportRuntimeError, runtimeErrorFor, recentRuntimeErrors, subscribeRuntimeErrors, runtimeErrors, requestTaskList, fetchTaskList, assertTaskReadActive } = diagnostics;
${body('background-generation')}
${body('task-panel')}
${extract('scripts/extension-services', ['mountServiceCenter'])}`;
const origin = 'http://127.0.0.1';
class TaskResponse extends Response {
    get url() { return origin + '/api/background-generation/tasks'; }
    get status() { return super.status; }
    get headers() { return super.headers; }
}

function page(getRequestHeaders = () => ({ test: 'status' })) {
    class Node extends EventTarget {
        children = [];
        style = {};
        dataset = {};
        attributes = new Map();
        focusCalls = [];
        scrollTop = 0;
        get isConnected() { return this === body || Boolean(this.parentNode?.isConnected); }
        setAttribute(key, value) { this.attributes.set(key, String(value)); }
        getAttribute(key) { return this.attributes.get(key) ?? null; }
        removeAttribute(key) { this.attributes.delete(key); }
        matches(selector) {
            if (selector === 'dialog[open]') return this.tag === 'dialog' && this.open;
            if (selector === '[data-action="close"]') return this.dataset.action === 'close';
            return this.tag === selector;
        }
        querySelectorAll(selector) { return this.all().slice(1).filter(node => node.matches(selector)); }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
        closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; }
        append(...children) {
            for (let child of children) {
                if (typeof child === 'string') child = Object.assign(new Node(), { textContent: child });
                child.remove();
                child.parentNode = this;
                this.children.push(child);
            }
        }
        prepend(...children) {
            this.append(...children);
            this.children.unshift(...this.children.splice(-children.length));
        }
        replaceChildren(...children) { this.children.slice().forEach(child => child.remove()); this.append(...children); }
        remove() {
            if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
            this.parentNode = undefined;
            if (this.contains(document.activeElement)) document.activeElement = body;
        }
        contains(node) { return this === node || this.children.some(child => child.contains(node)); }
        focus(options) { this.focusCalls.push(options); document.activeElement = this; }
        click() { if (!this.disabled) { this.dispatchEvent(new Event('click')); this.onclick?.(); } }
        showModal() {
            if (!this.isConnected) throw Error('Disconnected dialog');
            this.previousFocus = document.activeElement;
            this.open = true;
            (this.querySelector('button') ?? this).focus();
        }
        close() {
            if (!this.open) return;
            this.open = false;
            if (this.contains(document.activeElement)) document.activeElement = this.previousFocus?.isConnected ? this.previousFocus : body;
            this.dispatchEvent(new Event('close'));
        }
        all() { return [this, ...this.children.flatMap(child => child.all())]; }
    }
    const body = new Node(), entry = new Node(), checkbox = new Node();
    const send = { before(panel) { body.append(panel); } };
    const find = text => body.all().find(item => item.textContent === text);
    const document = Object.assign(new EventTarget(), {
        hidden: false, body, activeElement: body, createElement: tag => Object.assign(new Node(), { tag }),
        getElementById: id => ({ option_tasks: entry, background_generation: checkbox, send_form: send })[id] ?? body.all().find(item => item.id === id),
    });
    const window = Object.assign(new EventTarget(), { confirm: () => true });
    const timers = new Map(), calls = [], handlers = [];
    const chatState = { version: 'v1', generating: false };
    let time = 0, seq = 0;
    const scope = {
        Response: TaskResponse, globalThis: { location: { origin } }, testBus: pageBus,
        document, window, performance: { now: () => time },
        setTimeout(fn, delay) { timers.set(++seq, { fn, at: time + delay }); return seq; },
        clearTimeout(id) { timers.delete(id); },
        toastr: { warning() {} },
        chat: [], characters: [{ avatar: 'A.png', chat: 'a' }], this_chid: 0, selected_group: null,
        eventSource: { on(type, fn) { if (type === 'changed') handlers.push(fn); } }, event_types: { CHAT_CHANGED: 'changed' },
        accountStorage: { getItem() {} }, getRequestHeaders, captureChatSession: () => () => true,
        getChatVersion: () => chatState.version, isGenerating: () => chatState.generating, syncRemoteChat() {},
        async fetch(url, options) {
            const { promise, resolve, reject } = Promise.withResolvers();
            calls.push({ time, url, ...options, reject, resolve, body: JSON.parse(options.body),
                answer: (data, version = 'v1') => resolve(url.endsWith('/tasks') ? new TaskResponse(JSON.stringify(data)) : { ok: true, headers: { get: () => version }, json: () => data }) });
            return promise; // deliberately ignore abort, even after a fresh request starts
        },
    };
    const api = Function(...Object.keys(scope), `'use strict';\n${source}\nreturn { diagnostics, initTaskPanel, initBackgroundGeneration, installBackgroundScheduling, fetchBackgroundTaskList, mountServiceCenter };`)(...Object.values(scope));
    return { ...api, ...scope, entry, find, timers, calls, handlers, chatState,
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
    assert.deepEqual([status.headers.test, tasks.headers.get('test')], ['status', 'list']);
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
    const [cancel] = p.diagnostics.recentRuntimeErrors();
    assert.equal(cancel.stage, 'cancel');
    assert.equal(cancel.outcome, 'unconfirmed');
    assert.doesNotMatch(cancel.text, /计费/);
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
    const [listError, cancelError] = p.diagnostics.recentRuntimeErrors();
    assert.deepEqual([listError.stage, cancelError.stage, cancelError.outcome], ['list', 'cancel', 'unconfirmed']);
    assert.ok(p.find(`${cancelError.text} · ${listError.text}`));
    assert.doesNotMatch(JSON.stringify([listError, cancelError]), /private/);
    p.find('刷新').click();
    p.hide(true);
    p.calls.at(-1).reject(Error('late'));
    await tick();
    assert.equal(p.diagnostics.recentRuntimeErrors()[0], listError);
    assert.equal(p.calls.filter(item => item.body.action === 'cancel').length, 1);
});

for (const mode of ['foreground', 'background', 'closed', 'wrong job', 'refused', 'running', 'cancel', 'changed before', 'changed after']) test('502 review: ' + mode, async t => {
    const p = page();
    let reviewed = 0;
    const id = ['foreground', 'cancel'].includes(mode) ? undefined : 'job-1';
    const ticket = { avatar: 'A.png', file: 'a', version: 'v1', id, valid: () => mode !== 'changed after' || p.calls.length < 4, acknowledge() { reviewed++; return true; } };
    t.after(p.initTaskPanel(() => ({}), undefined, { gatewayReview: () => ticket }));
    p.entry.click();
    const rows = list('a');
    rows.tasks[0].generation = { state: 'failed', phase: 'unknown', reviewKey: 'server-key' };
    p.calls[0].answer(id ? rows : { tasks: [], more: false });
    await tick();
    assert.equal(p.calls.length, 1);
    if (mode === 'cancel') p.window.confirm = () => false;
    const button = p.find(id ? '已核对用量' : '核对本页 502');
    button.click();
    button.click();
    if (mode === 'cancel') {
        assert.equal(p.calls.length, 1);
        assert.equal(reviewed, 0);
        return;
    }
    if (id) {
        assert.equal(p.calls[1].body.action, 'status');
        p.calls[1].answer({ state: 'failed', phase: 'unknown', id: mode === 'changed before' ? 'other' : id });
        await tick();
        if (mode === 'changed before') {
            assert.deepEqual(p.calls.map(c => c.body.action), ['list', 'status', 'list']);
            assert.equal(reviewed, 0);
            return;
        }
        assert.equal(p.calls[2].body.action, 'review');
        if (mode === 'refused') {
            p.calls[2].resolve(new TaskResponse('', { status: 409 }));
            await tick();
            assert.equal(reviewed, 0);
            assert.deepEqual(p.calls.map(c => c.body.action), ['list', 'status', 'review', 'list']);
            return;
        }
        p.calls[2].answer({ state: 'reviewed' });
        await tick();
    }
    const check = p.calls.at(-1);
    assert.equal(check.body.action, 'status');
    assert.equal(check.body.id, id);
    if (mode === 'closed') p.find('关闭').click();
    check.answer(id ? { state: mode === 'running' ? 'running' : 'failed', phase: 'unknown', id: mode === 'wrong job' ? 'job-2' : id } : { state: 'none' });
    await tick();
    assert.equal(reviewed, Number(['foreground', 'background'].includes(mode)));
    assert.equal(p.calls.filter(c => c.body.action === 'status').length, id ? 2 : 1);
    assert.ok(p.calls.every(c => ['status', 'list', 'review'].includes(c.body.action)));
});

test('stable passive task rows survive refresh but actions never inherit confirmed ownership', async t => {
    const p = page();
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    const rows = list('live');
    const saved = { avatar: 'A.png', file: 'stable', generation: { state: 'saved' }, plugins: [] };
    rows.tasks.push(saved);
    const sections = () => p.document.body.querySelectorAll('section');
    p.calls.at(-1).answer(rows);
    await tick();
    const [first, stable] = sections();
    const stop = p.find('取消生成');
    p.find('刷新').click();
    p.calls.at(-1).answer(rows);
    await tick();
    assert.equal(sections()[1], stable);
    assert.notEqual(sections()[0], first);
    stop.click();
    assert.equal(p.calls.length, 2);
    saved.generation.state = 'failed';
    p.find('刷新').click();
    p.calls.at(-1).answer(rows);
    await tick();
    assert.notEqual(sections()[1], stable);
    const failed = sections()[1];
    p.find('关闭').click();
    p.entry.click();
    p.calls.at(-1).answer(rows);
    await tick();
    assert.notEqual(sections()[1], failed);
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
    p.calls.at(-1).resolve(new TaskResponse('private', { status: 409 }));
    await tick();
    p.calls.at(-1).answer(rows);
    await tick();
    const item = p.diagnostics.recentRuntimeErrors()[0];
    assert.deepEqual([item.stage, item.reason, item.status, item.outcome], ['review', 'conflict', 409, 'rejected']);
    assert.ok(p.find(item.text));
    assert.doesNotMatch(item.text, /private/);
    assert.equal(p.calls.filter(c => c.body.action === 'review').length, 1);
});

function exposeTasks(t, p, headers = p.getRequestHeaders) {
    const source = readFileSync(new URL('../public/scripts/st-context.js', import.meta.url), 'utf8');
    assert.match(source, /import .*fetchBackgroundTaskList as fetchTaskList.* from '\.\/background-generation\.js'/);
    const start = source.indexOf("pageBus.expose('st.server'");
    const registration = Function('pageBus', 'fetchTaskList', 'getRequestHeaders', 'return ' + source.slice(start, source.indexOf('\n});', start) + 4))(pageBus, p.fetchBackgroundTaskList, headers);
    t.after(registration.dispose);
}

function scheduledPage(t, statusOnly = true, queueLimit = 16) {
    const headers = { 'X-CSRF-Token': 'session', 'X-ST-Generation': 'first' };
    const p = page(() => headers);
    exposeTasks(t, p);
    const scheduler = createRuntimeScheduler({ limits: { interactive: 1 }, queueLimit, now: p.performance.now });
    const owner = { account: 'one' };
    const install = () => {
        const release = p.installBackgroundScheduling({ scheduler, statusOnly, getAccount: () => owner.account });
        t.after(release);
        return release;
    };
    const block = () => {
        const gate = Promise.withResolvers();
        const done = scheduler.run('one', { kind: 'read', lane: 'interactive' }, () => gate.promise);
        return () => { gate.resolve(); return done; };
    };
    const read = signal => pageBus.api.call('st.server', 'tasks', { page: 3 }, { signal });
    return { ...p, headers, scheduler, owner, install, release: install(), block, read };
}

for (const state of ['none', 'saved']) test(`confirmed idle status (${state}) yields to a task list but ages ahead of newer reads`, async t => {
    const p = scheduledPage(t);
    p.initBackgroundGeneration();
    p.calls[0].answer({ state });
    await tick();
    const unblock = p.block();
    await p.advance(15000);
    const first = p.read();
    await tick();
    assert.equal(p.scheduler.size(), 3);
    assert.equal(p.calls.length, 1);
    await unblock();

    // The waiting poll gains one priority point while the first list holds the slot.
    await p.advance(1000);
    const later = p.read();
    await tick();
    for (let i = 1; i <= 3; i++) {
        const call = p.calls[i];
        call.answer(call.body.action === 'status' ? { state } : list(`result-${i}`));
        await tick();
    }
    await p.advance(29999);
    assert.deepEqual(p.calls.map(c => [c.time, c.url, c.body.action]), [
        [0, endpoint, 'status'], [15000, endpoint + '/tasks', 'list'],
        [16000, endpoint, 'status'], [16000, endpoint + '/tasks', 'list'],
    ]);
    assert.deepEqual(await Promise.all([first, later]), [list('result-1'), list('result-3')]);
    assert.equal(p.scheduler.size(), 0);
    p.hide(true);
});

test('first, active and unconfirmed status polls retain FIFO order with task lists', async t => {
    const p = scheduledPage(t, false);
    async function statusFirst(delay, job, version = 'v1') {
        const start = p.calls.length;
        const unblock = p.block();
        if (delay) await p.advance(delay);
        else p.initBackgroundGeneration();
        const read = p.read();
        await tick();
        assert.equal(p.scheduler.size(), 3);
        await unblock();
        const status = p.calls[start];
        assert.equal(status.body.action, 'status');
        status.answer(job, version);
        await tick();
        p.calls[start + 1].answer(list('tasks'));
        assert.deepEqual(await read, list('tasks'));
        assert.deepEqual(p.calls.slice(start).map(c => c.body.action), ['status', 'list']);
        assert.equal(p.scheduler.size(), 0);
    }
    await statusFirst(0, { state: 'running', id: 'job' });
    await statusFirst(1500, { state: 'none' }, null);
    await statusFirst(15000, { state: 'saved' }, 'remote');
    await statusFirst(15000, { state: 'none' });
    p.chatState.generating = true;
    await statusFirst(15000, { state: 'none' });
    p.chatState.generating = false;
    await statusFirst(15000, { state: 'none' });
    p.chatState.version = 'v2';
    await statusFirst(15000, { state: 'none' }, 'v2');
    await p.advance(15000);
    p.calls.at(-1).reject(Error('offline'));
    await tick();
    await statusFirst(4000, { state: 'none' }, 'v2');
    p.hide(true);
});

for (const statusOnly of [false, true]) test(`task lists queue behind status without sharing headers or results (statusOnly: ${statusOnly})`, async t => {
    const p = scheduledPage(t, statusOnly);
    p.initBackgroundGeneration();
    const first = p.read();
    await tick();
    p.headers['X-ST-Generation'] = 'second';
    const second = p.read();
    await tick();
    p.headers['X-ST-Generation'] = 'third';
    assert.equal(p.scheduler.size(), 3);
    assert.deepEqual(p.calls.map(call => call.body.action), ['status']);
    p.calls[0].answer(idle);
    await tick();
    assert.equal(p.calls.length, 2);
    p.calls[1].answer(list('first'));
    assert.deepEqual(await first, list('first'));
    p.calls[2].answer(list('second'));
    assert.deepEqual(await second, list('second'));
    assert.deepEqual(p.calls.slice(1).map(call => [call.body, call.headers.get('X-ST-Generation')]),
        ['first', 'second'].map(id => [{ action: 'list', page: 3 }, id]));
    assert.notEqual(p.calls[1].signal, p.calls[2].signal);
    assert.equal(p.scheduler.size(), 0);
    p.hide(true);
});

for (const phase of ['queued', 'running']) for (const change of ['abort', 'uninstall', 'replace', 'account', 'scope', 'csrf']) {
    test(`task list ${phase}: reject after ${change}`, async t => {
        const p = scheduledPage(t);
        const controller = new AbortController();
        const unblock = phase === 'queued' && p.block();
        const rejected = assert.rejects(p.read(controller.signal), { code: change === 'abort' ? 'CANCELLED' : 'HANDLER_FAILED' });
        await tick();
        assert.equal(p.scheduler.size(), unblock ? 2 : 1);
        if (change === 'abort') controller.abort();
        if (change === 'uninstall' || change === 'replace') p.release();
        if (change === 'replace') p.install();
        if (change === 'account') p.owner.account = 'two';
        if (change === 'scope') p.diagnostics.invalidateRuntimeScope();
        if (change === 'csrf') p.headers['X-CSRF-Token'] = 'changed';
        if (unblock) {
            if (['abort', 'uninstall', 'replace'].includes(change)) assert.equal(p.scheduler.size(), 1);
            await unblock();
        } else {
            if (change === 'abort') assert.ok(p.calls[0].signal.aborted);
            p.calls[0].answer(list('obsolete'));
        }
        await rejected;
        await tick();
        assert.equal(p.calls.length, unblock ? 0 : 1);
        assert.equal(p.scheduler.size(), 0);
        assert.deepEqual(p.diagnostics.recentRuntimeErrors(), []);
    });
}

for (const change of ['account', 'csrf', 'scope']) {
    function rotate(p) {
        if (change === 'account') p.owner.account = 'two';
        if (change === 'csrf') p.headers['X-CSRF-Token'] = 'next';
        if (change === 'scope') p.diagnostics.invalidateRuntimeScope();
    }

    test(`a queued status read cannot acquire new credentials after a change of ${change}`, async t => {
        const p = scheduledPage(t);
        const unblock = p.block();
        p.initBackgroundGeneration();
        t.after(() => p.hide(true));
        assert.equal(p.scheduler.size(), 2);
        rotate(p);
        await unblock();
        await tick();
        assert.equal(p.calls.length, 0);
        assert.equal(p.scheduler.size(), 0);
    });

    test(`a stale watcher cannot cancel an existing job after a change of ${change}`, async t => {
        const p = scheduledPage(t);
        p.initBackgroundGeneration();
        t.after(() => p.hide(true));
        p.calls[0].answer({ state: 'running', id: 'current' });
        await tick();
        const cancel = p.find('停止后台生成');
        rotate(p);
        await p.advance(1500);
        assert.equal(cancel.disabled, true);
        cancel.onclick();
        assert.equal(p.calls.length, 1);
        assert.equal(p.scheduler.size(), 0);
    });

    test(`a failed status poll cannot reschedule after a change of ${change}`, async t => {
        const p = scheduledPage(t);
        p.initBackgroundGeneration();
        t.after(() => p.hide(true));
        rotate(p);
        p.calls[0].reject(Error('offline'));
        await tick();
        await p.advance(5000);
        assert.equal(p.calls.length, 1);
        assert.equal(p.scheduler.size(), 0);
    });

    test(`a late list failure cannot grant retry after a change of ${change}`, async t => {
        const p = scheduledPage(t);
        const read = p.diagnostics.requestTaskList(0, p.getRequestHeaders, new AbortController().signal, pageBus.api);
        await tick();
        rotate(p);
        p.calls[0].resolve(new TaskResponse('', { status: 503 }));
        const result = await read;
        assert.equal(result.plan, undefined);
        assert.equal(p.diagnostics.recentRuntimeErrors().length, 0);
        assert.equal(p.scheduler.size(), 0);
    });
}

for (const change of ['csrf', 'account', 'replacement']) {
    test(`a trusted list retry cannot cross a later ${change} change`, async t => {
        const p = scheduledPage(t);
        t.after(p.initTaskPanel(p.getRequestHeaders, pageBus.api));
        p.entry.click();
        await tick();
        p.calls[0].resolve(new TaskResponse('', { status: 503 }));
        await tick();
        assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'scheduled');
        if (change === 'account') p.owner.account = 'next';
        if (change === 'csrf') p.headers['X-CSRF-Token'] = 'next';
        if (change === 'replacement') {
            p.release();
            p.install();
        }
        await p.advance(10000);
        await tick();
        assert.equal(p.calls.length, 1);
        assert.equal(p.scheduler.size(), 0);
        assert.ok(!p.diagnostics.recentRuntimeErrors().some(item => item.action === 'scheduled'));
    });
}

test('a retry in the asynchronous bus handoff cannot occupy the replacement queue', async t => {
    const p = scheduledPage(t, true, 1);
    t.after(p.initTaskPanel(p.getRequestHeaders, pageBus.api));
    p.entry.click();
    await tick();
    p.calls[0].resolve(new TaskResponse('', { status: 503 }));
    await tick();
    assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'scheduled');
    const advancing = p.advance(10000);
    p.release();
    p.install();
    const unblock = p.block();
    await advancing;
    await tick();
    const occupied = p.scheduler.size();
    await unblock();
    await tick();
    assert.equal(occupied, 1);
    assert.equal(p.calls.length, 1);
    assert.equal(p.scheduler.size(), 0);
});

test('cancelling one task list leaves its same-page sibling queued and independently deliverable', async t => {
    const p = scheduledPage(t);
    const owner = new AbortController();
    const cancelled = assert.rejects(p.read(owner.signal), { code: 'CANCELLED' });
    const sibling = p.read();
    await tick();
    owner.abort();
    await cancelled;
    assert.equal(p.calls.length, 1);
    assert.ok(p.calls[0].signal.aborted);
    p.calls[0].answer(list('obsolete'));
    await tick();
    assert.equal(p.calls.length, 2);
    assert.equal(p.calls[1].signal.aborted, false);
    p.calls[1].answer(list('sibling'));
    assert.deepEqual(await sibling, list('sibling'));
    assert.equal(p.scheduler.size(), 0);
});

test('task list admission failure cannot claim a scheduled retry or authorize another one', async t => {
    const p = scheduledPage(t, true, 1);
    t.after(p.initTaskPanel(p.getRequestHeaders, pageBus.api));
    p.entry.click();
    await tick();
    p.calls[0].resolve(new TaskResponse('', { status: 503 }));
    await tick();
    const [prior] = p.diagnostics.recentRuntimeErrors();
    assert.equal(prior.action, 'scheduled');
    const unblock = p.block();
    const independent = p.read();
    await tick();
    await p.advance(10000);
    const history = p.diagnostics.recentRuntimeErrors();
    const stopped = history.find(item => item.id === prior.id);
    assert.deepEqual([stopped.action, stopped.retries], ['stopped', 0]);
    assert.ok(history.every(item => !item.action || item === stopped));
    assert.equal(p.calls.length, 1);
    await unblock();
    p.calls[1].answer(list('independent'));
    assert.deepEqual(await independent, list('independent'));
    await p.advance(60000);
    assert.equal(p.calls.length, 2);
    assert.equal(p.scheduler.size(), 0);
});

for (const bus of [undefined, pageBus.api]) test(`list ${bus ? 'bus' : 'direct'}: stale rows, paused Retry-After and verified recovery on the shared clock`, async t => {
    const p = page();
    const headers = () => ({ test: 'list' });
    if (bus) exposeTasks(t, p, headers);
    t.after(p.initTaskPanel(headers, bus));
    p.entry.click();
    await tick();
    const rows = list('old');
    Object.assign(rows.tasks[0].generation, { phase: 'unknown', reviewKey: 'review' });
    rows.tasks[0].plugins.push({ op: 'anima.status', recoverUntil: Date.now() + 60000 });
    p.calls[0].answer(rows);
    await tick();
    const buttons = ['取消生成', '已核对用量', '恢复已校验状态（不调用模型）'].map(p.find);
    await p.advance(5000);
    p.calls[1].resolve(new TaskResponse('private', { status: 429, headers: { 'Retry-After': '13', 'X-ST-Request-Id': 'abcd1234-123' } }));
    await tick();
    const latest = () => p.diagnostics.recentRuntimeErrors()[0];
    assert.equal(latest().action, 'scheduled');
    assert.match(latest().text, /13 秒后重查/);
    assert.match(latest().detail, /HTTP 429.*#abcd1234-123.*建议至少等待 13 秒.*实际：已标旧并禁用操作/);
    assert.ok(p.find('A / old') && !p.find('列表已过期，请勿按旧状态操作。').hidden);
    p.find('列表已过期，请勿按旧状态操作。').hidden = true; // DOM changes cannot reauthorize a row.
    for (const node of buttons) {
        assert.equal(node.disabled, true);
        node.disabled = false;
        node.onclick();
    }
    assert.equal(p.calls.length, 2);
    assert.equal(p.timers.size, 1);
    await p.advance(5000);
    p.hide(true);
    assert.equal(latest().action, 'paused');
    assert.equal(p.timers.size, 0);
    await p.advance(2000);
    p.hide(false);
    assert.equal(latest().action, 'scheduled');
    assert.equal(latest().pauses, 1);
    await p.advance(5999);
    assert.equal(p.calls.length, 2);
    await p.advance(1);
    assert.equal(latest().action, 'executed');
    assert.equal(latest().retries, 1);
    assert.equal(p.calls.length, 3);
    p.calls.at(-1).answer(list('new'));
    await tick();
    assert.equal(latest().action, 'recovered');
    assert.ok(p.find('A / new'));
    buttons[0].onclick();
    await p.advance(5000);
    assert.deepEqual(p.calls.map(call => call.body.action), ['list', 'list', 'list', 'list']);
});

test('exhaustion is terminal across visibility and reopen, manual refresh alone restarts reads', async () => {
    const p = page();
    p.initTaskPanel(() => ({}));
    p.entry.click();
    for (const delay of [10000, 20000, 40000]) {
        p.calls.at(-1).reject(new TypeError('offline'));
        await tick();
        const before = p.calls.length;
        await p.advance(delay - 1);
        assert.equal(p.calls.length, before);
        await p.advance(1);
        assert.equal(p.calls.length, before + 1);
    }
    p.calls.at(-1).reject(new TypeError('offline'));
    await tick();
    const latest = () => p.diagnostics.recentRuntimeErrors()[0];
    assert.deepEqual([latest().action, latest().retries], ['stopped', 3]);
    p.hide(true); p.hide(false);
    p.find('关闭').click(); p.entry.click();
    await p.advance(120000);
    assert.equal(p.calls.length, 4);
    assert.equal(p.timers.size, 0);
    p.find('刷新').click();
    p.calls.at(-1).answer(list('fresh'));
    await tick();
    assert.ok(p.find('A / fresh'));
    assert.equal(latest().action, 'stopped');
    await p.advance(5000);
    assert.equal(p.calls.length, 6);
});

for (const change of ['刷新', '下一页', '关闭', 'account', '401', '403']) test(`stale view invalidation: ${change}`, async () => {
    const p = page();
    let account = 'one';
    p.initTaskPanel(() => ({ account }));
    p.entry.click();
    p.calls[0].answer({ ...list('old'), requests: [{ id: 'obsolete', steps: [] }] });
    await tick();
    const cancel = p.find('取消生成');
    await p.advance(5000);
    p.calls[1].resolve(new TaskResponse('private', { status: Number(change) || 503 }));
    await tick();
    const latest = () => p.diagnostics.recentRuntimeErrors()[0];
    if (change === 'account') account = 'two';
    else if (!Number(change)) p.find(change).click();
    cancel.onclick();
    if (change === '刷新' || change === '下一页') {
        assert.equal(p.calls[2].body.page, Number(change === '下一页'));
        if (change === '下一页') assert.ok(!p.find('A / old'));
        p.calls[2].answer(list('new'));
        await tick();
        cancel.onclick();
        p.find('关闭').click();
    }
    await p.advance(60000);
    if (change === 'account') assert.deepEqual(p.diagnostics.recentRuntimeErrors(), []);
    else assert.equal(latest().action, 'stopped');
    assert.equal(p.calls.length, ['刷新', '下一页'].includes(change) ? 3 : 2);
    assert.ok(!p.find('A / old'));
    assert.ok(!p.document.body.all().some(node => node.textContent?.includes('obsolete')));
    assert.ok(p.calls.every(call => call.body.action === 'list'));
});

test('interrupted retry ignores late success and does not restart on visibility', async () => {
    const p = page();
    p.initTaskPanel(() => ({}));
    p.entry.click();
    p.calls[0].reject(new TypeError());
    await tick();
    await p.advance(10000);
    p.hide(true); p.hide(false);
    assert.ok(p.calls[1].signal.aborted);
    p.calls[1].answer(list('obsolete'));
    await tick();
    await p.advance(60000);
    assert.ok(!p.find('A / obsolete'));
    assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'stopped');
    assert.equal(p.calls.length, 2);
});

for (const change of ['closed', 'exhausted', 'pending', '401', '403', 'logout']) test(`task ownership: ${change} clears open and collapsed diagnostics, including queued bus events`, async t => {
    const p = page();
    let owner = 'one';
    const headers = () => ({ account: owner });
    const server = pageBus.expose('st.server', 1, { tasks: ({ page }, context) => p.diagnostics.fetchTaskList(page, headers(), context) });
    t.after(server.dispose);
    t.after(p.initTaskPanel(headers, pageBus.api, { scope: () => owner }));
    const text = () => p.document.body.all().map(node => node.textContent).join('\n');
    const expand = () => p.document.body.querySelectorAll('details').forEach(node => node.dispatchEvent(new Event('toggle')));
    p.entry.click();
    await tick();
    p.calls[0].answer({ ...list('old-task'), requests: [{ id: 'old-request', steps: [] }] });
    runtimeEvents.emit('save', { code: 'old-event' });
    const old = p.diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown',
        response: new TaskResponse('', { status: 503, headers: { 'X-ST-Request-Id': 'deadbeef-123' } }) });
    await tick();
    expand();
    for (const key of ['old-task', 'old-event', 'old-request', 'deadbeef-123']) assert.ok(text().includes(key), key);
    const cancel = p.find('取消生成');
    if (change === 'closed') {
        p.find('关闭').click();
        owner = 'two';
    } else if (Number(change)) {
        await p.advance(5000);
        p.calls.at(-1).resolve(new TaskResponse('', { status: Number(change) }));
        await tick();
        assert.match(text(), new RegExp(`HTTP ${change}`));
        assert.equal(p.diagnostics.recentRuntimeErrors().length, 1);
    } else {
        if (change === 'exhausted') {
            await p.advance(5000);
            for (const delay of [10000, 20000, 40000, 0]) {
                p.calls.at(-1).reject(new TypeError());
                await tick();
                await p.advance(delay);
            }
            assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'stopped');
            assert.equal(p.timers.size, 0);
            assert.ok(p.find('A / old-task'));
        }
        if (change === 'pending') await p.advance(5000);
        runtimeEvents.emit('save', { code: 'old-queued' });
        owner = 'two';
        p.diagnostics.invalidateRuntimeScope({ denied: change === 'logout' });
        assert.equal(p.document.getElementById('task_panel'), undefined);
        assert.deepEqual(p.diagnostics.recentRuntimeErrors(), []);
        if (change === 'pending') {
            assert.ok(p.calls.at(-1).signal.aborted);
            p.calls.at(-1).answer(list('old-late'));
        }
    }
    if (!p.document.getElementById('task_panel')) p.entry.click();
    await tick();
    expand();
    assert.doesNotMatch(text(), /old-|deadbeef-123/);
    assert.ok(!p.diagnostics.recentRuntimeErrors().some(item => item.id === old.id));
    const count = p.calls.length;
    cancel.onclick();
    if (['401', '403', 'logout', 'exhausted'].includes(change)) {
        await p.advance(120000);
        assert.equal(p.calls.length, count);
        p.find('刷新').click();
        await tick();
    }
    p.calls.at(-1).answer(list('fresh'));
    await tick();
    runtimeEvents.emit('save', { code: 'fresh-event' });
    await tick();
    expand();
    assert.ok(p.find('A / fresh'));
    assert.match(text(), /fresh-event/);
    assert.doesNotMatch(text(), /old-|deadbeef-123/);
    assert.ok(p.calls.every(call => call.body.action === 'list'));
});

for (const action of ['cancel', 'review']) test(`task ownership: ${action} refusal clears prior evidence without a follow-up read`, async t => {
    const p = page();
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    const rows = list('old-task');
    Object.assign(rows.tasks[0].generation, { phase: 'unknown', reviewKey: 'review' });
    p.calls[0].answer({ ...rows, requests: [{ id: 'old-request', steps: [] }] });
    await tick();
    p.diagnostics.reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown',
        response: new TaskResponse('', { status: 500, headers: { 'X-ST-Request-Id': 'deadbeef-123' } }) });
    const control = p.find(action === 'cancel' ? '取消生成' : '已核对用量');
    control.click();
    p.calls.at(-1).resolve(new TaskResponse('', { status: 403 }));
    await tick();
    control.onclick();
    await p.advance(120000);
    p.document.body.querySelectorAll('details').forEach(node => node.dispatchEvent(new Event('toggle')));
    assert.doesNotMatch(p.document.body.all().map(node => node.textContent).join('\n'), /old-|deadbeef-123/);
    assert.deepEqual(p.diagnostics.recentRuntimeErrors().map(item => [item.stage, item.status]), [[action, 403]]);
    assert.deepEqual(p.calls.map(call => call.body.action), ['list', action]);
});

function servicesPanel(t, p) {
    t.after(p.mountServiceCenter({ diagnostics: () => [], observe: () => () => {} }));
    return p.document.getElementById('runtime_services');
}
const listCalls = p => p.calls.filter(call => call.body.action === 'list');
const openServices = p => {
    const button = p.find('运行时服务');
    button.focus();
    button.click();
    return button;
};

test('nested services preserve the task view and leave the independent generation watcher running', async t => {
    const p = page();
    const services = servicesPanel(t, p);
    p.initBackgroundGeneration();
    t.after(() => p.hide(true));
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(idle);
    listCalls(p)[0].answer(list('first'));
    await tick();
    p.find('下一页').click();
    const rows = list('second');
    rows.tasks.push({ avatar: 'A.png', file: 'attention', plugins: [], generation: { state: 'failed' } });
    listCalls(p)[1].answer(rows);
    await tick();
    p.find('需关注').click();
    const panel = p.document.getElementById('task_panel');
    const content = panel.all().find(node => node.className === 'popup-content');
    content.scrollTop = 123;
    panel.scrollTop = 45;
    const cards = content.children.slice();
    const button = openServices(p);
    assert.equal(services.open, true);
    assert.equal(getEventListeners(services, 'close').length, 2);
    assert.equal(p.timers.size, 1);
    await p.advance(15000);
    assert.equal(listCalls(p).length, 2);
    assert.deepEqual(p.calls.filter(call => call.body.action === 'status').map(call => call.time), [0, 15000]);
    p.calls.at(-1).answer({ state: 'running', id: 'job' });
    await tick();
    await p.advance(1500);
    assert.deepEqual(p.calls.at(-1).body, { action: 'status', avatar: 'A.png', file: 'a', id: 'job' });
    assert.equal(listCalls(p).length, 2);
    assert.deepEqual(content.children, cards);
    assert.deepEqual(cards.map(node => node.hidden), [true, false]);
    assert.equal(p.find('需关注').getAttribute('aria-pressed'), 'true');
    assert.equal(p.find('第 2 页').textContent, '第 2 页');
    assert.deepEqual([content.scrollTop, panel.scrollTop], [123, 45]);
    services.close();
    services.dispatchEvent(new Event('close'));
    assert.equal(getEventListeners(services, 'close').length, 1);
    assert.equal(p.document.activeElement, button);
    assert.deepEqual(button.focusCalls.at(-1), { preventScroll: true });
    assert.deepEqual([content.scrollTop, panel.scrollTop], [123, 45]);
    assert.equal(listCalls(p).length, 3);
    assert.deepEqual(listCalls(p).at(-1).body, { action: 'list', page: 1 });
    listCalls(p).at(-1).answer(rows);
    await tick();
    assert.deepEqual(content.children.map(node => node.hidden), [true, false]);
    assert.equal(p.timers.size, 1);
    await p.advance(5000);
    assert.equal(listCalls(p).length, 4);
    assert.ok(p.calls.every(call => ['list', 'status'].includes(call.body.action)));
});

for (const failure of ['missing opener', 'disconnected opener', 'missing dialog', 'disconnected dialog', 'disabled', 'no-op', 'already open']) {
    test(`nested services do not suspend for an unsuccessful opener: ${failure}`, async t => {
        const p = page();
        const services = servicesPanel(t, p);
        t.after(p.initTaskPanel(() => ({})));
        p.entry.click();
        p.calls[0].answer(list('visible'));
        await tick();
        const opener = p.document.getElementById('runtime_services_open');
        if (failure.endsWith('opener')) opener.remove();
        if (failure.endsWith('dialog')) services.remove();
        if (failure.startsWith('disconnected')) {
            const lookup = p.document.getElementById;
            p.document.getElementById = id => id === (failure.endsWith('opener') ? opener.id : services.id)
                ? failure.endsWith('opener') ? opener : services : lookup(id);
        }
        if (failure === 'disabled') opener.disabled = true;
        if (failure === 'no-op') opener.onclick = () => {};
        if (failure === 'already open') opener.click();
        openServices(p);
        await p.advance(5000);
        assert.equal(p.calls.length, 2);
        assert.ok(p.find('A / visible'));
        assert.equal(getEventListeners(services, 'close').length, 1);
        services.close();
        assert.equal(p.calls.length, 2);
        p.calls[1].answer(list('fresh'));
        await tick();
        await p.advance(5000);
        assert.equal(p.calls.length, 3);
    });
}

for (const order of ['close hidden', 'visible covered', 'BFCache']) test(`nested services visibility ordering: ${order}`, async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('visible'));
    await tick();
    const button = openServices(p);
    if (order === 'BFCache') p.window.dispatchEvent(new Event('pagehide'));
    else p.hide(true);
    assert.ok(!p.find('A / visible'), 'document hiding still invalidates rows');
    const focuses = button.focusCalls.length;
    if (order === 'close hidden') {
        services.close();
        assert.equal(button.focusCalls.length, focuses);
    }
    await p.advance(60000);
    assert.equal(p.calls.length, 1);
    if (order === 'BFCache') p.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    else p.hide(false);
    p.hide(false);
    if (services.open) {
        assert.equal(p.calls.length, 1);
        assert.equal(p.timers.size, 0);
        services.close();
    }
    services.dispatchEvent(new Event('close'));
    p.hide(false);
    assert.equal(p.calls.length, 2);
    assert.equal(button.focusCalls.length, focuses + 1);
    assert.deepEqual(button.focusCalls.at(-1), { preventScroll: true });
    p.calls[1].answer(list('fresh'));
    await tick();
    await p.advance(5000);
    assert.equal(p.calls.length, 3);
});

test('nested services reopening and queued close events cannot duplicate an in-flight read', async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('first'));
    await tick();
    openServices(p);
    services.close();
    assert.equal(p.calls.length, 2);
    openServices(p);
    // Native close events are queued; an old one can arrive after showModal.
    services.open = false;
    openServices(p);
    services.dispatchEvent(new Event('close'));
    assert.equal(getEventListeners(services, 'close').length, 2);
    assert.equal(p.calls[1].signal.aborted, false);
    const focused = p.document.activeElement;
    p.calls[1].answer(list('confirmed'));
    await tick();
    assert.equal(p.document.activeElement, focused);
    await p.advance(60000);
    assert.equal(p.calls.length, 2);
    assert.equal(p.timers.size, 0);
    services.close();
    assert.equal(p.calls.length, 3);
    openServices(p);
    services.close();
    services.dispatchEvent(new Event('close'));
    assert.equal(p.calls.length, 3);
    p.calls[2].answer(list('fresh'));
    await tick();
    await p.advance(5000);
    assert.equal(p.calls.length, 4);
});

for (const focus of ['removed', 'other dialog']) test(`nested services return focus safely: ${focus}`, async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('first'));
    await tick();
    await p.advance(5000);
    const rowButton = p.find('取消生成');
    rowButton.focus();
    const button = p.find('运行时服务');
    button.click();
    p.calls[1].answer(list('replacement'));
    await tick();
    let other;
    if (focus === 'other dialog') {
        other = p.document.createElement('dialog');
        p.document.body.append(other);
        other.showModal();
    }
    services.close();
    assert.equal(p.document.activeElement, other ?? button);
    assert.equal(rowButton.isConnected, false);
    if (!other) assert.deepEqual(button.focusCalls.at(-1), { preventScroll: true });
});

for (const bus of [undefined, pageBus.api]) for (const coveredFailure of [false, true]) {
    test(`nested services retain retry deadlines and budgets (${bus ? 'bus' : 'direct'}, failure covered: ${coveredFailure})`, async t => {
        const p = page();
        const headers = () => ({});
        const services = servicesPanel(t, p);
        if (bus) exposeTasks(t, p, headers);
        t.after(p.initTaskPanel(headers, bus));
        p.entry.click();
        await tick();
        p.calls[0].answer(list('stale'));
        await tick();
        const cancel = p.find('取消生成');
        await p.advance(5000);
        if (coveredFailure) openServices(p);
        p.calls[1].resolve(new TaskResponse('', { status: 429, headers: { 'Retry-After': '13' } }));
        await tick();
        if (!coveredFailure) openServices(p);
        const latest = () => p.diagnostics.recentRuntimeErrors()[0];
        assert.deepEqual([latest().action, latest().retries, latest().pauses], ['paused', 0, 1]);
        assert.ok(p.find('A / stale'));
        assert.equal(cancel.disabled, true);
        cancel.onclick();
        assert.equal(p.calls.length, 2);
        assert.equal(p.timers.size, 0);
        await p.advance(4000);
        services.close();
        services.dispatchEvent(new Event('close'));
        assert.equal(latest().action, 'scheduled');
        assert.equal(p.calls.length, 2);
        await p.advance(8999);
        assert.equal(p.calls.length, 2);
        await p.advance(1);
        assert.equal(p.calls.length, 3);
        assert.deepEqual([latest().action, latest().retries], ['executed', 1]);
        openServices(p);
        assert.equal(p.calls[2].signal.aborted, false);
        p.calls[2].reject(new TypeError('offline'));
        await tick();
        assert.deepEqual([latest().action, latest().retries], ['paused', 1]);
        // An overdue retry is still the same authorized read, not a fresh budget.
        await p.advance(30000);
        assert.equal(p.calls.length, 3);
        p.hide(true);
        services.close();
        p.hide(false);
        p.hide(false);
        await p.advance(0);
        assert.equal(p.calls.length, 4);
        assert.deepEqual([latest().action, latest().retries], ['executed', 2]);
        p.calls[3].answer(list('recovered'));
        await tick();
        assert.equal(latest().action, 'recovered');
        cancel.onclick();
        assert.equal(p.calls.length, 4);
        assert.ok(p.calls.every(call => call.body.action === 'list'));
    });
}

for (const closeBeforeRelease of [false, true]) test(`nested services let a scheduler-queued retry settle once (close before release: ${closeBeforeRelease})`, async t => {
    const p = scheduledPage(t);
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(p.getRequestHeaders, pageBus.api));
    p.entry.click();
    await tick();
    p.calls[0].answer(list('old'));
    await tick();
    await p.advance(5000);
    p.calls[1].resolve(new TaskResponse('', { status: 503 }));
    await tick();
    const latest = () => p.diagnostics.recentRuntimeErrors()[0];
    assert.deepEqual([latest().action, latest().retries], ['scheduled', 0]);
    const unblock = p.block();
    t.after(unblock);
    await p.advance(10000);
    assert.equal(p.scheduler.size(), 2);
    assert.equal(p.calls.length, 2, 'the due retry is waiting for capacity, not yet a transport attempt');
    openServices(p);
    assert.equal(services.open, true);
    assert.ok(p.find('A / old'));
    if (closeBeforeRelease) {
        services.close();
        services.dispatchEvent(new Event('close'));
    }
    await unblock();
    await tick();
    assert.equal(p.calls.length, 3, 'coverage must not revoke the queued retry');
    assert.equal(p.calls[2].signal.aborted, false);
    assert.deepEqual([latest().action, latest().retries, latest().pauses], ['executed', 1, 0]);
    p.calls[2].answer(list('recovered'));
    await tick();
    assert.deepEqual([latest().action, latest().retries], ['recovered', 1]);
    assert.ok(p.find('A / recovered'));
    assert.equal(p.scheduler.size(), 0);
    if (!closeBeforeRelease) {
        await p.advance(60000);
        assert.equal(p.calls.length, 3);
        assert.equal(p.timers.size, 0);
        services.close();
        services.dispatchEvent(new Event('close'));
        await tick();
        assert.equal(p.calls.length, 4, 'closing starts only one ordinary refresh, not a retry replay');
        p.calls[3].answer(list('fresh'));
        await tick();
    }
    const count = p.calls.length;
    services.dispatchEvent(new Event('close'));
    await p.advance(4999);
    assert.equal(p.calls.length, count);
    await p.advance(1);
    assert.equal(p.calls.length, count + 1);
    assert.deepEqual([latest().action, latest().retries], ['recovered', 1]);
    p.calls.at(-1).answer(list('fresh'));
    await tick();
    assert.ok(p.calls.every(call => call.body.action === 'list'));
});

for (const terminal of ['exhausted', 400, 409, 401, 403]) test(`nested services cannot revive terminal polling: ${terminal}`, async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('old'));
    await tick();
    await p.advance(5000);
    if (terminal === 'exhausted') {
        for (const delay of [10000, 20000, 40000]) {
            p.calls.at(-1).reject(new TypeError('offline'));
            await tick();
            await p.advance(delay);
        }
        p.calls.at(-1).reject(new TypeError('offline'));
    } else p.calls.at(-1).resolve(new TaskResponse('', { status: terminal }));
    await tick();
    const count = p.calls.length;
    openServices(p);
    services.close();
    openServices(p);
    p.hide(true);
    services.close();
    p.hide(false);
    await p.advance(120000);
    assert.equal(p.calls.length, count);
    assert.equal(p.timers.size, 0);
    assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'stopped');
    openServices(p);
    p.find('刷新').click();
    assert.equal(p.calls.length, count + 1, 'explicit refresh remains authoritative');
    p.calls.at(-1).answer(list('manual'));
    await tick();
    await p.advance(6000);
    assert.equal(p.calls.length, count + 1);
    services.close();
    assert.equal(p.calls.length, count + 2);
});

for (const change of ['dispose', 'scope', 'owner', 'hidden']) for (const result of ['success', 'failure']) {
    test(`nested services ignore late ${result} after ${change} and detach on disposal`, async t => {
        const p = page();
        const services = servicesPanel(t, p);
        let owner = 'one';
        const dispose = p.initTaskPanel(() => ({}), undefined, { scope: () => owner });
        t.after(dispose);
        p.entry.click();
        p.calls[0].answer(list('old'));
        await tick();
        await p.advance(5000);
        openServices(p);
        if (change === 'dispose') dispose();
        if (change === 'scope') p.diagnostics.invalidateRuntimeScope();
        if (change === 'owner') { owner = 'two'; services.close(); }
        if (change === 'hidden') p.hide(true);
        assert.equal(p.calls[1].signal.aborted, true);
        if (result === 'success') p.calls[1].answer(list('obsolete'));
        else p.calls[1].resolve(new TaskResponse('', { status: 503 }));
        await tick();
        assert.ok(!p.find('A / obsolete'));
        assert.deepEqual(p.diagnostics.recentRuntimeErrors(), []);
        if (change === 'hidden') {
            p.hide(false);
            await p.advance(60000);
            assert.equal(p.calls.length, 2);
            dispose();
        }
        assert.equal(getEventListeners(services, 'close').length, 1);
        services.close();
        await p.advance(60000);
        assert.equal(p.calls.length, 2);
        assert.equal(p.timers.size, 0);
    });
}

for (const action of ['刷新', '下一页']) test(`nested services preserve explicit ${action} without replaying a retry`, async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('old'));
    await tick();
    await p.advance(5000);
    p.calls[1].reject(new TypeError('offline'));
    await tick();
    openServices(p);
    p.find(action).click();
    assert.equal(p.calls.length, 3);
    assert.equal(p.calls[2].body.page, Number(action === '下一页'));
    assert.equal(p.diagnostics.recentRuntimeErrors()[0].action, 'stopped');
    services.close();
    assert.equal(p.calls.length, 3);
    p.calls[2].answer(list('manual'));
    await tick();
    await p.advance(5000);
    assert.equal(p.calls.length, 4);
    assert.ok(p.calls.every(call => call.body.action === 'list'));
});

for (const result of ['acknowledged', 'lost', 'denied']) test(`nested services do not abort or replay an explicit mutation: ${result}`, async t => {
    const p = page();
    const services = servicesPanel(t, p);
    t.after(p.initTaskPanel(() => ({})));
    p.entry.click();
    p.calls[0].answer(list('old'));
    await tick();
    p.find('取消生成').click();
    openServices(p);
    assert.equal(p.calls[1].signal.aborted, false);
    if (result === 'acknowledged') p.calls[1].answer({ state: 'cancelled' });
    if (result === 'lost') p.calls[1].reject(new TypeError('offline'));
    if (result === 'denied') p.calls[1].resolve(new TaskResponse('', { status: 403 }));
    await tick();
    if (result !== 'denied') {
        assert.equal(p.calls.length, 3, 'the explicit action retains its follow-up read');
        p.calls[2].answer(list('confirmed'));
        await tick();
    }
    await p.advance(60000);
    assert.equal(p.calls.length, result === 'denied' ? 2 : 3);
    services.close();
    services.dispatchEvent(new Event('close'));
    assert.deepEqual(p.calls.map(call => call.body.action), result === 'denied' ? ['list', 'cancel'] : ['list', 'cancel', 'list', 'list']);
});

// Use the same page-local pipeline for the pending writer and the replacement panel.
function extract(file, names) {
    const source = readFileSync(new URL(`../public/${file}.js`, import.meta.url), 'utf8');
    return parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(node => node.declaration ?? node)
        .filter(node => names.includes(node.id?.name)).map(node => source.slice(node.start, node.end)).join('\n');
}
const groupWriter = extract('script', ['ChatSaveDeadline', 'startChatLoad', 'watchChatLoads']) + '\n'
    + extract('scripts/group-chats', ['saveGroupChat', 'writeGroupChat']) + '\n' + extract('scripts/user', ['getCurrentUser']);
for (const change of ['chat', 'account']) for (const status of [500, 409, 0]) {
    test(`late group write: ${change} switch isolates ${status || 'network failure'} from replacement panel`, async t => {
        const p = page(), gate = Promise.withResolvers(), notices = [], session = {};
        let owner = 'first', writes = 0;
        const scope = { ...p.diagnostics, runtimeEvents, chatLoadCount: 0, chatLoadFailed: false, isChatLoading: false,
            groups: [{ id: 'g', chat_id: 'old' }], getGroupSaveSession: () => session, groupChatLoadGeneration: 1, selected_group: 'g',
            chat: [], chat_metadata: {}, getRequestHeaders: () => ({}), compressRequest: async value => value, t: String.raw,
            currentUser: { handle: 'first' }, accountsEnabled: false, $: () => ({ toggle() {} }),
            fetch(url) {
                if (url === '/api/users/me') return Response.json({ handle: owner });
                assert.equal(url, '/api/chats/group/save');
                writes++;
                return gate.promise;
            },
            toastr: { warning: text => notices.push(text), error: text => notices.push(text) } };
        const api = Function(...Object.keys(scope), `'use strict';\n${groupWriter}\nreturn { saveGroupChat, startChatLoad, getCurrentUser };`)(...Object.values(scope));
        const headers = () => ({ account: owner });
        const server = pageBus.expose('st.server', 1, { tasks: ({ page }, context) => p.diagnostics.fetchTaskList(page, headers(), context) });
        t.after(server.dispose);
        t.after(p.initTaskPanel(headers, pageBus.api, { scope: () => owner }));
        p.entry.click();
        await tick();
        p.calls[0].answer(list('old'));
        const saving = api.saveGroupChat('g', true);
        await tick();
        assert.ok(session.pending && writes === 1);
        owner = 'second';
        if (change === 'chat') api.startChatLoad();
        else await api.getCurrentUser();
        assert.equal(p.document.getElementById('task_panel'), undefined);
        p.entry.click();
        await tick();
        p.calls[1].answer(list('fresh'));
        await tick();
        if (status) gate.resolve(new TaskResponse('', { status, headers: { 'X-ST-Request-Id': 'deadbeef-123' } }));
        else gate.reject(new TypeError('private'));
        assert.equal(await saving, false);
        await tick();
        assert.deepEqual([writes, session.pending, session.saveUnknown], [1, undefined, status !== 409]);
        assert.deepEqual(notices, []);
        assert.deepEqual(p.diagnostics.recentRuntimeErrors(), []);
        p.document.body.querySelectorAll('details').forEach(node => node.dispatchEvent(new Event('toggle')));
        assert.ok(p.find('A / fresh'));
        assert.doesNotMatch(p.document.body.all().map(node => node.textContent).join('\n'), /old|deadbeef|save_result_unknown|聊天保存|#E\d/);
    });
}
