import { randomUUID } from 'node:crypto';

// Only local classifications and timings. Never retain headers, bodies, URLs or error messages.
const recent = new Map();
function account(user) {
    if (user?.profile?.handle && user.directories?.root) return JSON.stringify([user.profile.handle, user.directories.root]);
}
export function recentRequests(user) {
    const now = Date.now();
    return (recent.get(account(user)) ?? []).filter(item => now - item.start < 1800000);
}

export function requestDiagnostics(req, res, next) {
    if (req.method !== 'POST') return next();
    const key = account(req.user);
    if (!key) return next();
    let kind;
    if (req.path === '/api/plugins/anima-rag/query') kind = 'retrieval';
    else if (req.path === '/api/plugins/anima-rag/proxy/status') kind = 'status';
    else if (req.path === '/api/plugins/anima-rag/proxy/forward') {
        kind = ['status', 'summary'].includes(req.body?.purpose) ? req.body.purpose : 'aux';
    } else if (/^\/api\/(?:backends\/(?:chat-completions|text-completions|kobold)|novelai|horde)\/generate(?:-text)?$/.test(req.path)) kind = 'generation';
    if (!kind) return next();
    const item = { id: randomUUID().slice(0, 12), kind, start: Date.now(), steps: [] };
    const rows = recentRequests(req.user);
    recent.delete(key);
    if (recent.size >= 64) recent.delete(recent.keys().next().value);
    recent.set(key, [item, ...rows.slice(0, 31)]);
    res.setHeader('X-ST-Request-Id', item.id);
    req.recordProviderStep = (stage, code, elapsed) => {
        if (!['embedding', 'rerank', 'upstream'].includes(stage) || item.steps.length >= 8) return;
        if (!Number.isInteger(code) || code < 0 || code > 599 || !Number.isSafeInteger(elapsed) || elapsed < 0) return;
        item.steps.push({ stage, code, elapsed });
    };
    res.once('finish', () => {
        item.code = res.statusCode;
        item.elapsed = Date.now() - item.start;
    });
    res.once('close', () => {
        if (item.elapsed === undefined) {
            item.closed = true;
            item.elapsed = Date.now() - item.start;
        }
    });
    next();
}
