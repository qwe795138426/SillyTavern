import { createRuntimeScheduler } from '../public/scripts/util/runtime-scheduler.js';

/** Explicitly installed by an experimental host only. No persisted switch. */
export function createBackgroundRuntime(options) {
    const scheduler = createRuntimeScheduler(options);
    const clients = new Map();
    const leases = new Map();
    let paused = false;
    const key = user => JSON.stringify([user.profile.handle, user.directories.chats]);
    return {
        get paused() { return paused; },
        pause() { paused = true; },
        size: () => scheduler.size() + leases.size,
        observeLease(token, expires) {
            if (!token) return;
            clearTimeout(leases.get(token));
            leases.delete(token);
            if (expires > Date.now()) {
                leases.set(token, setTimeout(() => leases.delete(token), expires - Date.now()).unref());
            }
        },
        run(user, spec, fn) {
            return scheduler.run(key(user), spec, fn);
        },
        subscribe(user, res) {
            const id = key(user);
            const peers = clients.get(id) ?? new Set();
            if (paused || peers.size >= 4) return res.sendStatus(503);
            clients.set(id, peers);
            let heartbeat;
            let active = true;
            const cleanup = () => {
                if (!active) return false;
                active = false;
                clearInterval(heartbeat);
                peers.delete(peer);
                if (!peers.size && clients.get(id) === peers) clients.delete(id);
                res.removeListener('close', cleanup);
                res.removeListener('error', onError);
                return true;
            };
            const terminate = method => {
                // Release capacity even if the transport throws or never emits close.
                if (!cleanup()) return;
                try {
                    res[method]();
                } catch {
                    console.warn('Could not close runtime event peer.');
                }
            };
            const onError = () => terminate('destroy');
            const peer = {
                write(data) {
                    if (!active) return;
                    try {
                        if (!res.write(data)) terminate('destroy');
                    } catch {
                        terminate('destroy');
                    }
                },
                close() { terminate('end'); },
            };
            peers.add(peer);
            try {
                // Headers and the first write can synchronously close the response.
                res.once('close', cleanup);
                res.once('error', onError);
                res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
                peer.write('retry: 1000\n\n');
                if (active) heartbeat = setInterval(() => peer.write(': ping\n\n'), 20000).unref();
            } catch {
                terminate('destroy');
            }
        },
        // Invalidation only. Re-read authenticated status and version on every wake.
        notify(user) {
            for (const peer of clients.get(key(user)) ?? []) {
                peer.write('data: 1\n\n');
            }
        },
        close() {
            paused = true;
            for (const peers of clients.values()) for (const peer of peers) peer.close();
        },
    };
}
