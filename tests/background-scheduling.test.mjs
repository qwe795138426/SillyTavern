import * as diagnostics from '../public/scripts/runtime-errors.js';
// node --test tests/background-scheduling.test.mjs
// node tests/background-scheduling.test.mjs --bench [baseline-source.js]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { sha256 } from 'js-sha256';
import { effectInput } from '../public/scripts/util/background-effect-input.js';

const benchmark = process.argv[2] === '--bench';
const source = (readFileSync(new URL('../public/scripts/util/background-polling.js', import.meta.url), 'utf8') + '\n' +
    readFileSync((benchmark && process.argv[3]) || new URL('../public/scripts/background-generation.js', import.meta.url), 'utf8'))
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const noop = () => {};
const op = 'anima.status';

test('explicit recovery is commit-only and checks ownership across the RPC', async () => {
    for (const changed of [false, true]) {
        const c = client();
        let writes = 0;
        c.mock.answer = async ({ action }) => {
            if (action === 'recover') {
                if (changed) c.chat.at(-1).swipe_id++;
                return { state: 'running', token: 'recovery', data: { hp: 7 } };
            }
            return { state: action === 'done' ? 'done' : 'running' };
        };
        c.registerBackgroundEffect(op, () => true, () => assert.fail('paid handler'), async (effect, data) => {
            assert.equal(effect.begin, undefined);
            assert.equal(effect.dispatchTicket, undefined);
            await effect.check();
            const patch = effect.prepareStatus(data);
            effect.last.mes = effect.last.swipes[0] = patch.message;
            effect.last.variables = [{ anima_data: data }];
            assert.ok(patch.canSave());
            writes++;
            return true;
        });
        const task = { avatar: 'A.png', file: 'synthetic', plugins: [{ op, recoverUntil: Date.now() + 5000 }] };
        assert.equal(await c.recoverAnimaStatus(task), !changed);
        assert.equal(writes, changed ? 0 : 1);
        assert.deepEqual(c.calls.map(r => r.action), changed ? ['recover'] : ['recover', 'check', 'done']);
    }
});

function client(size = 16, warn = noop) {
    const chat = Array.from({ length: size }, (_, i) => {
        const mes = `消息 ${i} ` + '合成消息 sample '.repeat(24);
        return { mes, name: i % 2 ? 'A' : 'U', is_user: !(i % 2), send_date: `date${i}`, swipe_id: 0, swipes: [mes] };
    });
    const chat_metadata = { integrity: 'abc' };
    const characters = [{ avatar: 'A.png', chat: 'synthetic' }];
    const timers = new Map(), events = {}, calls = [];
    const on = (name, handler) => { events[name] = handler; };
    let now = 0;
    const stats = { hashes: 0, hashMs: 0, scheduled: 0, wakes: 0, writes: 0 };
    const mock = {
        version: 'v1', generating: false,
        async answer({ action }) {
            if (action === 'status') return { state: 'none' };
            if (action === 'claim') return { state: 'reserved', token: 'mock' };
            if (action === 'progress' && !calls.some(req => req.action === 'start')) return { state: 'reserved' };
            return { state: action === 'done' ? 'done' : 'running' };
        },
    };
    const scope = {
        ...diagnostics,
        chat, chat_metadata, characters, this_chid: 0, selected_group: null, effectInput,
        sha256(input) {
            const start = performance.now();
            const hash = sha256.hex(input); // Pure JS browser path, bypass Node's crypto wrapper.
            stats.hashes++;
            stats.hashMs += performance.now() - start;
            return hash;
        },
        getChatVersion: () => mock.version, hasChatSaveConflict: () => false, getRequestHeaders: () => ({}),
        accountStorage: { getItem: noop }, isGenerating: () => mock.generating,
        captureChatSession: mode => () => !mock.unloaded && (mode !== 'confirmed' || !mock.pending), syncRemoteChat: noop,
        toastr: { warning: warn, info: noop }, console: { warn }, window: { addEventListener: on },
        eventSource: { on }, event_types: { CHAT_CHANGED: 'changed', CHAT_LOADED: 'loaded' },
        document: { addEventListener: on, getElementById: id => id === 'background_generation' ? { addEventListener: noop } : null,
            createElement: () => ({ style: {}, append: noop, remove: noop }) },
        performance: { now: () => now },
        setTimeout(fn, delay) {
            const id = ++stats.scheduled;
            timers.set(id, { fn, at: now + delay });
            return id;
        },
        clearTimeout: id => timers.delete(id),
        setInterval(fn, interval) {
            const id = ++stats.scheduled;
            timers.set(id, { fn, at: now + interval, interval });
            return id;
        },
        clearInterval: id => timers.delete(id),
        async fetch(url, { body }) {
            const request = JSON.parse(body);
            calls.push(request);
            if (request.action === 'renew' && mock.renewError) return { ok: false, status: mock.renewError };
            const data = await mock.answer(request);
            return { ok: true, headers: { get: () => mock.version }, json: async () => data };
        },
    };
    const api = Function(...Object.keys(scope), `'use strict';\n${source}\nreturn { installBackgroundScheduling, initBackgroundGeneration, registerBackgroundEffect, schedulePluginEffects, processBackgroundEffects, recoverAnimaStatus };`)(...Object.values(scope));
    return { ...api, chat, chat_metadata, characters, events, calls, stats, mock, timers, document: scope.document,
        schedule: (...ops) => api.schedulePluginEffects(chat.at(-1), ops),
        async advance(ms) {
            const end = now + ms;
            for (;;) {
                const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (!next || next[1].at > end) break;
                const [id, { fn, at, interval }] = next;
                now = at;
                stats.wakes++;
                if (interval) {
                    timers.get(id).at += interval;
                    void fn(); // Browser intervals do not await an async callback.
                } else {
                    timers.delete(id);
                    await fn();
                }
                await tick();
            }
            now = end;
        },
    };
}

async function longStatus() {
    const c = client();
    const provider = Promise.withResolvers();
    const tickets = [];
    c.mock.account = 'A';
    c.installBackgroundScheduling({ getAccount: () => c.mock.account, scheduler: { run: (account, options, run) => run() } });
    const unregister = c.registerBackgroundEffect(op, () => !c.mock.disabled, effect => effect.schedule(new AbortController().signal, async () => {
        await effect.begin();
        tickets.push(effect.dispatchTicket());
        return provider.promise;
    }), noop);
    c.schedule(op);
    const processing = c.processBackgroundEffects();
    await tick();
    assert.equal(tickets.length, 1);
    assert.equal(c.timers.size, 1);
    return { ...c, unregister, tickets, renewals: () => c.calls.filter(r => r.action === 'renew'), async finish() {
        provider.resolve(true);
        await processing;
    } };
}

async function turn(size, burst) {
    const c = client(size);
    c.registerBackgroundEffect(op, () => true, async effect => {
        await effect.begin();
        await effect.check();
        if (!effect.current()) return false;
        c.stats.writes++;
        return true;
    });
    const start = performance.now();
    for (let i = 0; i < burst; i++) c.schedule(op);
    await c.advance(1000);
    const elapsed = performance.now() - start;
    assert.deepEqual(c.calls.map(x => x.action), ['claim', 'start', 'check', 'done']);
    assert.equal(c.stats.writes, 1);
    assert.equal(c.timers.size, 0);
    const input = JSON.stringify(effectInput(c.chat, c.chat_metadata.integrity));
    assert.ok(c.calls.every(x => x.reply === c.calls[0].reply));
    assert.equal(c.calls[0].reply, sha256(input));
    return { bytes: Buffer.byteLength(input), ...c.stats, elapsed };
}

async function idle() {
    const c = client();
    c.initBackgroundGeneration();
    await tick();
    await c.advance(600000);
    c.events.pagehide();
    assert.equal(c.timers.size, 0);
    return { wakes: c.stats.wakes, requests: c.calls.length };
}

if (benchmark) {
    for (const size of [16, 1024]) {
        for (const burst of [1, 20]) {
            await turn(size, burst);
            const runs = [];
            for (let i = 0; i < 7; i++) runs.push(await turn(size, burst));
            const median = key => runs.map(r => r[key]).sort((a, b) => a - b)[3];
            console.log({ size, burst, ...Object.fromEntries(Object.keys(runs[0]).map(k => [k, median(k)])) });
        }
    }
    for (let i = 0; i < 3; i++) console.log('idle', await idle());
} else {
    for (const loss of ['unregister', 'disable', 'unload', 'account', 'edit', 'pagehide']) {
        test(`unsettled status stops renewing after ${loss}`, async () => {
            const c = await longStatus();
            if (loss === 'unregister') c.unregister();
            if (loss === 'disable') c.mock.disabled = true;
            if (loss === 'unload') c.mock.unloaded = true;
            if (loss === 'account') c.mock.account = 'B';
            if (loss === 'edit') c.chat[0].mes += '!';
            if (loss === 'pagehide') {
                c.initBackgroundGeneration();
                c.events.pagehide();
            }
            await c.advance(90000);
            assert.equal(c.timers.size, 0);
            assert.equal(c.renewals().length, 0);
            await c.finish();
        });
    }

    for (const state of ['stale', 'unknown']) {
        test(`${state} renewal stops the interval even during a pending save`, async () => {
            const c = await longStatus();
            const answer = c.mock.answer;
            c.mock.answer = async req => {
                if (req.action !== 'renew') return answer(req);
                c.mock.pending = true;
                return { state };
            };
            await c.advance(90000);
            assert.equal(c.timers.size, 0);
            c.mock.pending = false;
            await c.advance(180000);
            assert.equal(c.renewals().length, 1);
            await c.finish();
        });
    }

    test('an unavailable server skips a renewal but lost authorization stops the interval', async () => {
        const c = await longStatus();
        c.mock.renewError = 503;
        await c.advance(90000);
        assert.equal(c.timers.size, 1);
        c.mock.renewError = 403;
        await c.advance(90000);
        assert.equal(c.timers.size, 0);
        assert.equal(c.renewals().length, 2);
        await c.finish();
    });

    for (const stop of ['completion', 'ownership loss']) {
        test(`slow renewals cannot overlap or restart after ${stop}`, async () => {
            const c = await longStatus();
            const renewal = Promise.withResolvers();
            const answer = c.mock.answer;
            c.mock.answer = req => req.action === 'renew' ? renewal.promise : answer(req);
            await c.advance(180000);
            assert.equal(c.renewals().length, 1);
            if (stop === 'completion') await c.finish();
            else c.mock.unloaded = true;
            renewal.resolve({ state: 'running' });
            await tick();
            assert.equal(c.timers.size, 0);
            await c.advance(180000);
            assert.equal(c.renewals().length, 1);
            if (stop !== 'completion') await c.finish();
        });
    }

    test('pending save and lost renewal ACK only skip ticks, never replay dispatch', async () => {
        const c = await longStatus();
        c.mock.pending = true;
        await c.advance(180000);
        assert.equal(c.renewals().length, 0);
        c.mock.pending = false;
        const answer = c.mock.answer;
        c.mock.answer = async req => {
            if (req.action === 'renew' && c.renewals().length === 1) throw Error('offline');
            return answer(req);
        };
        await c.advance(270000);
        assert.equal(c.renewals().length, 3);
        assert.ok(c.renewals().every(req => req.token === c.tickets[0].token));
        await c.finish();
        assert.equal(c.timers.size, 0);
        assert.equal(c.tickets.length, 1);
        assert.deepEqual(c.calls.map(r => r.action), ['claim', 'progress', 'start', 'renew', 'renew', 'renew', 'done']);
    });

    test('burst uses one timer and one browser hash, preserving the exact wire digest and one commit', async () => {
        const result = await turn(1024, 20);
        assert.equal(result.hashes, 1);
        assert.equal(result.scheduled, 1);
        assert.equal(result.wakes, 1);
    });

    test('an equal-length edit of a queued message blocks dispatch until a fresh live trigger', async () => {
        const c = client();
        c.registerBackgroundEffect(op, () => true, async effect => {
            await effect.begin();
            c.stats.writes++;
            return true;
        });
        c.schedule(op);
        const last = c.chat.at(-1);
        last.mes = last.mes.replace('消息', '修改');
        await c.advance(1000);
        assert.equal(c.calls.length, 0);
        c.schedule(op);
        await c.advance(1000);
        assert.equal(c.calls[0].reply, sha256(JSON.stringify(effectInput(c.chat, 'abc'))));
        assert.equal(c.stats.writes, 1);
        assert.equal(c.timers.size, 0);
    });

    for (const change of ['history', 'swipe', 'integrity', 'switch', 'before write', 'before done']) {
        test(`late edits block stale commits: ${change}`, async () => {
            const c = client();
            const answer = c.mock.answer;
            c.mock.answer = async req => {
                if (req.action === 'check') {
                    await tick();
                    if (change === 'history') c.chat[0].mes = c.chat[0].mes.replace('消息', '修改');
                    if (change === 'swipe') c.chat[1].swipes[0] = c.chat[1].swipes[0].replace('消息', '修改');
                    if (change === 'integrity') c.chat_metadata.integrity = 'xyz';
                    if (change === 'switch') c.characters[0].chat = 'other';
                }
                return answer(req);
            };
            c.registerBackgroundEffect(op, () => true, async effect => {
                await effect.begin();
                await effect.check();
                if (change === 'before write') effect.last.mes = effect.last.mes.replace('消息', '修改');
                if (!effect.current()) return false;
                if (change === 'before done') {
                    effect.last.mes = effect.last.mes.replace('消息', '修改');
                    return true;
                }
                c.stats.writes++;
                return true;
            });
            c.schedule(op);
            await c.advance(3000);
            assert.deepEqual(c.calls.map(x => x.action), ['claim', 'start', 'check']);
            assert.equal(c.stats.writes, 0);
            assert.equal(c.timers.size, 0);
        });
    }

    test('overlapping triggers during generation, start and commit preserve other operations', async () => {
        const c = client();
        const summary = 'anima.summary';
        c.mock.generating = true;
        c.registerBackgroundEffect(op, () => true, async effect => {
            await effect.begin();
            c.schedule(op, summary);
            await c.processBackgroundEffects();
            await effect.check();
            return true;
        });
        c.registerBackgroundEffect(summary, () => true, async effect => {
            await effect.beginRange(0, 1);
            await effect.finishRange();
            return true;
        });
        c.schedule(op);
        await c.advance(1000);
        assert.equal(c.calls.length, 0);
        c.mock.generating = false;
        await c.advance(4000);
        assert.deepEqual(c.calls.filter(x => x.action === 'done').map(x => x.op), [op, summary]);
        assert.equal(c.stats.hashes, 1);
        assert.equal(c.timers.size, 0);
    });

    test('stale and busy retry only the claim and duplicate events keep the retry deadline', async () => {
        const c = client();
        let count = 0;
        const answer = c.mock.answer;
        c.mock.answer = async req => {
            if (req.action === 'claim') {
                count++;
                if (count === 1) return { state: 'stale' };
                if (count === 2) return { state: 'busy', retryAfter: 3000 };
            }
            return answer(req);
        };
        c.registerBackgroundEffect(op, () => true, async effect => {
            await effect.begin();
            return true;
        });
        c.schedule(op);
        await c.advance(2000);
        c.schedule(op);
        await c.advance(3249);
        assert.equal(count, 2);
        c.mock.version = 'v2';
        await c.advance(1);
        assert.deepEqual(c.calls.map(x => x.action), ['claim', 'claim', 'claim', 'start', 'done']);
        assert.equal(c.calls[2].version, 'v2');
        assert.equal(c.timers.size, 0);
    });

    test('a background reply shares one wake across registration and repeated loads', async () => {
        const c = client();
        c.chat.at(-1).extra = { background_id: 'mock' };
        c.initBackgroundGeneration();
        await tick();
        c.registerBackgroundEffect(op, () => true, async effect => {
            assert.equal(effect.ordinary, false);
            await effect.begin();
            await effect.check();
            return effect.current();
        });
        for (let i = 0; i < 20; i++) c.events.loaded();
        assert.equal(c.stats.scheduled, 2); // one status poll and one effect
        await c.advance(1000);
        assert.deepEqual(c.calls.map(x => x.action), ['status', 'claim', 'start', 'check', 'done']);
        assert.equal(c.stats.hashes, 1);
        c.events.pagehide();
        assert.equal(c.timers.size, 0);
    });

    test('a new input replaces a queued retry and gets its own deadline', async () => {
        const c = client();
        const answer = c.mock.answer;
        c.mock.answer = async req => c.calls.length === 1 ? { state: 'busy', retryAfter: 60000 } : answer(req);
        c.registerBackgroundEffect(op, () => true, async effect => {
            await effect.begin();
            return true;
        });
        c.schedule(op);
        await c.advance(1000);
        c.chat[0].mes = c.chat[0].mes.replace('消息', '修改');
        c.schedule(op);
        await c.advance(1000);
        assert.deepEqual(c.calls.map(x => x.action), ['claim', 'claim', 'start', 'done']);
        assert.notEqual(c.calls[0].reply, c.calls[1].reply);
        assert.equal(c.timers.size, 0);
    });

    test('configuration errors during progress do not escape or prevent receipt settlement', async () => {
        for (const started of [false, true]) {
            const warnings = [];
            const c = client(2, (...args) => warnings.push(...args.map(String)));
            let broken = false;
            c.registerBackgroundEffect(op, () => {
                if (broken) throw Error('private-marker');
                return true;
            }, async effect => {
                if (started) await effect.begin();
                broken = true;
                await effect.progress(started ? 'received' : 'queue');
                c.stats.writes++;
            });
            c.schedule(op);
            await c.advance(3000);
            assert.deepEqual(c.calls.map(x => x.action), started ? ['claim', 'start', 'unknown'] : ['claim', 'release']);
            assert.equal(c.calls.at(-1).phase, 'disabled');
            assert.equal(c.stats.writes, 0);
            assert.equal(c.timers.size, 0);
            assert.ok(warnings.length);
            assert.doesNotMatch(warnings.join(' '), /private-marker/);
        }
    });

    test('unregister cancels the final queued operation and disabled triggers leave no timers', async () => {
        const c = client();
        const cancel = c.registerBackgroundEffect(op, () => true, noop);
        c.registerBackgroundEffect('anima.summary', () => false, noop);
        c.schedule(op);
        assert.equal(c.timers.size, 1);
        cancel();
        c.schedule('anima.summary');
        assert.equal(c.timers.size, 0);
        assert.equal(c.calls.length, 0);
    });

    test('pagehide during a claim prevents a late retry and pageshow resumes it once', async () => {
        const c = client();
        c.initBackgroundGeneration();
        await tick();
        const answer = c.mock.answer;
        let first = true;
        c.mock.answer = async req => {
            if (req.action === 'claim' && first) {
                first = false;
                c.events.pagehide();
                return { state: 'busy', retryAfter: 1000 };
            }
            return answer(req);
        };
        c.registerBackgroundEffect(op, () => true, async effect => {
            await effect.begin();
            return true;
        });
        c.schedule(op);
        await c.advance(1000);
        assert.equal(c.timers.size, 0);
        c.events.pageshow({ persisted: true });
        await tick();
        await c.advance(1000);
        assert.equal(c.calls.filter(x => x.action === 'done').length, 1);
        c.events.pagehide();
        assert.equal(c.timers.size, 0);
    });

    test('idle backoff still discovers remote work and returns to active cadence', async () => {
        assert.deepEqual(await idle(), { wakes: 11, requests: 12 });
        const c = client();
        c.initBackgroundGeneration();
        await tick();
        await c.advance(45000);
        assert.equal(c.calls.length, 3);
        c.mock.answer = async () => ({ state: 'running', id: 'job' });
        await c.advance(59999);
        assert.equal(c.calls.length, 3);
        await c.advance(1501);
        assert.equal(c.calls.length, 5);
        c.events.pagehide();
        assert.equal(c.timers.size, 0);
    });

    test('visibility, reconnect and chat change wake immediately and replace the idle timer', async () => {
        const c = client();
        c.initBackgroundGeneration();
        await tick();
        await c.advance(45000);
        c.document.hidden = true;
        c.events.visibilitychange();
        assert.equal(c.timers.size, 0);
        c.document.hidden = false;
        c.events.visibilitychange();
        await tick();
        c.events.online();
        await tick();
        c.characters[0].chat = 'other';
        c.events.changed();
        await tick();
        assert.equal(c.calls.length, 6);
        assert.equal(c.calls.at(-1).file, 'other');
        assert.equal(c.timers.size, 1);
        await c.advance(15000);
        assert.equal(c.calls.length, 7);
        c.events.pagehide();
        assert.equal(c.timers.size, 0);
    });
}
