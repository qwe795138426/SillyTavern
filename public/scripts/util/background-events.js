/** One advisory connection per same-origin account across visible tabs. Polling stays live. */
export function shareBackgroundEvents(account, wake) {
    if (!globalThis.EventSource || !navigator.locks || !globalThis.BroadcastChannel) return () => {};
    const name = 'st.background.v1.' + account;
    let stop;
    function suspend() {
        stop?.();
        stop = undefined;
    }
    function resume() {
        if (stop || document.hidden) return;
        const channel = new BroadcastChannel(name);
        const controller = new AbortController();
        const { signal } = controller;
        channel.onmessage = event => { if (!signal.aborted && event.data === 1) wake(); };
        stop = () => {
            controller.abort();
            channel.close();
        };
        navigator.locks.request(name, { signal }, () => new Promise(resolve => {
            if (signal.aborted) return resolve();
            const events = new EventSource('/api/background-generation/events');
            const invalidate = () => {
                if (signal.aborted) return;
                channel.postMessage(1);
                wake();
            };
            // An open (including reconnect) always reconciles against current status.
            events.onopen = invalidate;
            events.onmessage = event => { if (event.data === '1') invalidate(); };
            signal.addEventListener('abort', () => { events.close(); resolve(); }, { once: true });
        })).catch(() => {}); // Lock cancelled or unavailable. The existing poller owns recovery.
    }
    const visible = () => document.hidden ? suspend() : resume();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', resume);
    resume();
    return () => {
        document.removeEventListener('visibilitychange', visible);
        window.removeEventListener('pagehide', suspend);
        window.removeEventListener('pageshow', resume);
        suspend();
    };
}
