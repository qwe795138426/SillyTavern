// Runs only in the isolated Chrome fixture. Count real bus registrations and timer handles.
export async function exercise({ host, bus, bg, scheduler, context, anima, change, allow, click, wait, inspect, listenerErrors }) {
    const owner = 'third-party/Anima-Memory-System';
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const original = { setTimeout, clearTimeout, setInterval, clearInterval };
    const timers = new Map();
    function record(id, ms) {
        const origin = new Error().stack.match(/[\w.-]+\.js:\d+:\d+/g)?.slice(2, 7);
        timers.set(id, { ms, origin });
    }
    window.setTimeout = (fn, ms, ...args) => {
        const id = original.setTimeout.call(window, () => { timers.delete(id); fn(...args); }, ms);
        record(id, ms);
        return id;
    };
    window.setInterval = (...args) => {
        const id = original.setInterval.call(window, ...args);
        record(id, args[1]);
        return id;
    };
    window.clearTimeout = window.clearInterval = id => { timers.delete(id); original.clearTimeout.call(window, id); };
    function sample() {
        const { registered, timers: wakes, cached } = bg.inspectBackgroundEffects();
        const { pending } = anima.inspectStatusPilot();
        return { listeners: Object.values(bus.events).flat().length, timers: timers.size, wakes, registered, pending,
            cached, jobs: scheduler.size(), services: host.diagnostics().length, resources: host.diagnostics()[0]?.resources ?? 0 };
    }
    function stop() {
        host.disable(owner);
        anima.disableAutomation();
        anima.disableAutomation();
    }
    function start() {
        anima.enableAutomation();
        anima.enableAutomation();
        host.enable(owner);
        change('active');
        click('refresh');
    }
    const heap = () => { window.gc(); return performance.memory.usedJSHeapSize; };
    stop();
    const base = sample();
    const peak = { ...base };
    const limit = bg.inspectBackgroundEffects().limit;
    const stats = { base, peak, limit, rounds: 0, oversize: 0, queued: 0, heap: [heap()] };
    const begin = performance.now();
    let checkpoint = 20000;
    try {
        // Force an activation failure after listener registration. Retry only on explicit request.
        start();
        const register = context.registerBackgroundEffect;
        context.registerBackgroundEffect = () => { throw Error('private-marker'); };
        click('allow');
        await wait(10);
        check(host.diagnostics()[0].state === 'failed' && !anima.inspectStatusPilot().connected, 'startup rollback');
        let dispatch;
        context.registerBackgroundEffect = (op, enabled, run) => {
            if (op === 'anima.status') dispatch = run;
            return register(op, enabled, run);
        };
        click('start');
        await wait(10);
        check(host.diagnostics()[0].state === 'active', 'explicit retry');
        stop();
        const snapshot = JSON.stringify(base);
        do {
            start();
            click('deny');
            const denied = await host.api.resolve('anima.status', 1).catch(e => e.code);
            check(denied === 'DENIED', 'permission bypass');
            await allow();
            const old = await host.api.resolve('anima.status', 1);
            const id = 'test-' + stats.rounds;
            context.chatId = context.characters[0].chat = id;
            context.chat.splice(0, context.chat.length, { name: 'Card', is_user: false, mes: 'private-question.', extra: {}, send_date: id });
            await bus.emit('chat_id_changed', id);
            check(!listenerErrors(), 'exception in chat switch listener ' + listenerErrors());
            const last = context.chat.at(-1);
            for (let i = 0; i < 40; i++) bus.emitAndWait('message_swiped', 0);
            for (let i = 0; i < 12; i++) bg.schedulePluginEffects(last, ['anima.status']);
            // Feed the registered handler a synthetic reservation. Hold the real
            // scheduler channel so the next job must be cancelled before dispatch.
            let release, blocked, pending;
            if (stats.rounds % 5 === 0) {
                const lane = { kind: 'charge', lane: 'model', channel: 'anima.status' };
                const gate = Promise.withResolvers();
                release = gate.resolve;
                blocked = scheduler.run('one', lane, () => gate.promise);
                pending = dispatch({ last, index: 0, version: 'fixture', current: () => true,
                    schedule: (signal, run) => scheduler.run('one', { ...lane, signal }, run),
                }).then(() => false, error => error.name === 'AbortError');
                await wait(0);
                check(scheduler.size() === 2 && anima.inspectStatusPilot().pending === 1, 'missing queued task');
                stats.queued++;
            }
            const active = sample();
            for (const key in peak) peak[key] = Math.max(peak[key], active[key]);
            check(active.registered === 2 && active.services === 1 && active.resources === 2 && active.wakes === 1, 'duplicate registration ' + JSON.stringify(active));
            check(active.cached > 0 && active.cached <= limit, 'cache bound');
            if (stats.rounds % 10 === 0) {
                // The wire digest includes both the message and its synthetic default swipe.
                const remaining = limit - active.cached;
                last.mes += 'x'.repeat(Math.floor(remaining / 2));
                if (remaining % 2) last.send_date += 'x';
                bg.schedulePluginEffects(last, ['anima.status']);
                check(sample().cached === limit, 'boundary cache miss');
                peak.cached = limit;
                last.send_date += 'x';
                bg.schedulePluginEffects(last, ['anima.status']);
                check(!sample().cached, 'oversize retained');
                stats.oversize++;
            }
            click(stats.rounds % 2 ? 'revoke' : 'stop');
            if (pending) {
                check(scheduler.size() === 1, 'queued task survived revocation');
                release();
                await blocked;
                check(await pending, 'unexpected queued result');
            }
            check(await old.call().catch(e => e.code) === 'REVOKED', 'old handle');
            check(!anima.inspectStatusPilot().connected, 'connected after stop');
            stop();
            await bus.emit('generation_ended');
            await bg.processBackgroundEffects();
            const ended = sample();
            check(JSON.stringify(ended) === snapshot, 'resource mismatch ' + JSON.stringify(ended) + JSON.stringify([...timers.values()].slice(0, 2)));
            inspect(document.querySelector('#runtime_services').outerHTML);
            stats.rounds++;
            if (performance.now() - begin >= checkpoint) {
                stats.heap.push(heap());
                checkpoint += 20000;
            }
        } while (performance.now() - begin < 120000);
        stats.duration = Math.round(performance.now() - begin);
        await wait(5500);
        stats.after = sample();
        stats.heap.push(heap());
        check(JSON.stringify(stats.after) === snapshot, 'late activity');
        check(stats.heap.at(-1) < stats.heap[1] + 4 * 1024 * 1024, 'retained heap ' + JSON.stringify(stats.heap));
        return stats;
    } finally {
        Object.assign(window, original);
    }
}
