// One monotonic clock per page. Subscribers own their requests and choose
// their next deadline after completion; never share status and list results.
const subscribers = new Set();
const clocks = new WeakSet();
let listeners, wakeTimer, deadline;
let suspended = false;
let visible;

function arm() {
    let next = Infinity;
    for (const item of subscribers) next = Math.min(next, item.at);
    if (next === deadline) return;
    clearTimeout(wakeTimer);
    deadline = next;
    if (next !== Infinity) wakeTimer = setTimeout(wake, Math.ceil(next - performance.now()));
}

// A broken panel must not strand the generation watcher on the same timer.
// Never infer success or schedule a retry on behalf of the failed subscriber.
function invokeSubscriber(item, callback) {
    if (!callback) return;
    function warn() {
        if (!item.warned) {
            item.warned = true;
            console.warn('Background polling callback failed.');
        }
    }
    try {
        const result = callback.call(item);
        if (typeof result?.then === 'function') Promise.resolve(result).catch(warn);
    } catch {
        warn();
    }
}

function wake() {
    deadline = undefined;
    const now = performance.now();
    for (const item of [...subscribers]) {
        if (!subscribers.has(item) || item.at > now) continue;
        item.at = Infinity;
        if (visible && !document.hidden) invokeSubscriber(item, item.run);
    }
    arm();
}

function visibility() {
    const active = !suspended && !document.hidden;
    if (visible === active) return;
    visible = active;
    for (const item of [...subscribers]) {
        if (!subscribers.has(item)) continue;
        item.at = Infinity;
        invokeSubscriber(item, visible ? item.resume : item.pause);
    }
    arm();
}

function listen() {
    listeners = new AbortController();
    const options = { signal: listeners.signal };
    suspended = false;
    visible = !document.hidden;
    document.addEventListener('visibilitychange', visibility, options);
    window.addEventListener('pagehide', () => {
        suspended = true;
        visibility();
        for (const item of [...subscribers]) if (subscribers.has(item)) invokeSubscriber(item, item.pageHide);
    }, options);
    window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        suspended = false;
        for (const item of [...subscribers]) if (subscribers.has(item)) invokeSubscriber(item, item.pageShow);
        visibility();
    }, options);
}

export function subscribeBackgroundPolling({ pause, resume, pageHide = undefined, pageShow = undefined }) {
    if (!subscribers.size) listen();
    const item = { at: Infinity, run: resume, pause, resume, pageHide, pageShow };
    subscribers.add(item);
    const clock = Object.freeze({
        get active() { return subscribers.has(item) && visible && !document.hidden; },
        schedule(run, delay) {
            if (!this.active || typeof run !== 'function' || !Number.isFinite(delay) || delay < 0) return;
            item.run = run;
            item.at = performance.now() + delay;
            arm();
            return true;
        },
        cancel() {
            item.at = Infinity;
            item.run = resume;
            arm();
        },
        dispose() {
            if (!subscribers.delete(item)) return;
            if (!subscribers.size) listeners.abort();
            arm();
            invokeSubscriber(item, pause);
        },
    });
    clocks.add(clock);
    return clock;
}

/**
 * Only a live subscription can acknowledge a retry deadline.
 * @param {object} clock Panel polling subscription
 * @param {() => void} run List refresh
 * @param {number} delay Milliseconds until the next read
 * @returns {boolean} Whether the shared clock accepted the deadline
 */
export function scheduleBackgroundPoll(clock, run, delay) {
    return clocks.has(clock) && typeof run === 'function' && clock.schedule(run, delay) === true;
}
