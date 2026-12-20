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
            peers.add(res);
            res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
            res.write('retry: 1000\n\n');
            const heartbeat = setInterval(() => {
                if (!res.write(': ping\n\n')) res.destroy();
            }, 20000).unref();
            res.once('close', () => {
                clearInterval(heartbeat);
                peers.delete(res);
                if (!peers.size) clients.delete(id);
            });
        },
        // Invalidation only. Re-read authenticated status and version on every wake.
        notify(user) {
            for (const res of clients.get(key(user)) ?? []) {
                if (!res.write('data: 1\n\n')) res.destroy();
            }
        },
        close() {
            paused = true;
            for (const peers of clients.values()) for (const res of peers) res.end();
        },
    };
}
