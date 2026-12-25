import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import express from 'express';
import { cancelTask, listTasks } from './background-tasks.js';
import { recentRequests } from './request-diagnostics.js';
import { updateEffect } from './background-effects.js';
import { checkpointJob, confirmHordeResult, confirmReview, hordeReceipt, jobStatus, markDispatched, readJob, reconcileJobs, reviewKey, trackJob } from './background-jobs.js';
import { effectInput } from '../public/scripts/util/background-effect-input.js';
import { createStreamCheck } from '../public/scripts/util/stream-completion.js';

// A job belongs to one account, one chat and one user turn. The provider request
// stays in this process. Never persist the request, credentials or raw SSE data.
const jobs = new Map();
// Replacing or dismissing a job must not turn its in-flight POST into a
// regular save. Retain only bounded identifiers, without chat data or timers.
const retired = new Map();
// Keep a small receipt for sleeping tabs, without retaining response bodies or user objects.
const completed = new Map();
const timeout = 30 * 60 * 1000;
const limit = 8 * 1024 * 1024;
export const backgroundRouter = express.Router();
let runtime;
let openGenerationRequests = 0;

// Operator-owned marker, outside all user directories. Never expose a remote
// toggle. A stat failure other than absence must not silently resume dispatch.
export function generationPaused() {
    if (!globalThis.DATA_ROOT) return false;
    try {
        return !!fs.lstatSync(path.join(globalThis.DATA_ROOT, '.generation-maintenance'), { throwIfNoEntry: false });
    } catch {
        return true;
    }
}

function browserRequest(req) {
    return ['Origin', 'Referer', 'Sec-Fetch-Site', 'Sec-Fetch-Dest'].some(key => req.get(key) !== undefined)
        || /^Mozilla\//i.test(req.get('User-Agent') ?? '');
}

export function generationPing(req, res) {
    const paused = generationPaused();
    res.set('Cache-Control', 'no-store');
    res.set('X-ST-Generation-Protocol', generationProtocol);
    res.set('X-ST-Generation-State', paused ? 'maintenance' : 'open');
    if ((paused || req.query.activity === '1') && req.user?.profile?.admin) {
        const pending = [...jobs.values()].filter(job => ['queued', 'running', 'ready', 'saving', 'conflict'].includes(job.state));
        res.set('X-ST-Generation-Requests', String(openGenerationRequests));
        res.set('X-ST-Generation-Jobs', String(pending.length));
        res.set('X-ST-Runtime-Work', String(runtime?.size?.() ?? 0));
    }
    // Pre-protocol pages check only HTTP success before clearing their editor.
    // Keep session renewal independent of generation admission.
    if (!req.query.extend && browserRequest(req) && req.get('X-ST-Generation') === undefined) {
        return res.sendStatus(paused ? 503 : 409);
    }
    res.sendStatus(204);
}

/**
 * The HTTP runtime owns socket close listeners too. In particular Bun uses
 * one to propagate disconnects to ServerResponse. A background sink has a
 * private socket instead: only an explicit cancellation closes that socket.
 * @param {import('express').Request} req Generation request
 * @param {import('express').Response} res Generation response
 * @param {() => void} cancel Abort only this provider operation
 */
export function onGenerationDisconnect(req, res, cancel) {
    const socket = req.socket;
    const release = () => socket.off('close', disconnect);
    const disconnect = () => {
        res.off('finish', release);
        cancel();
    };
    socket.once('close', disconnect);
    res.once('finish', release);
}

function admitGeneration(res, next) {
    openGenerationRequests++;
    res.once('close', () => { openGenerationRequests--; });
    return next();
}

// Installed only by an opt-in host. Keep status, cancellation and review available while draining.
export function installBackgroundRuntime(next) {
    if (runtime || !next) throw new Error('Invalid background runtime');
    runtime = next;
    return {
        pause() {
            next.pause();
            for (const job of jobs.values()) {
                if (job.runtime === next && job.state === 'queued') job.cancel?.();
            }
        },
        rollback() {
            if (runtime !== next || !next.paused || next.size() || [...jobs.values()].some(job =>
                job.runtime === next && ['queued', 'running', 'ready', 'saving', 'conflict'].includes(job.state))) return false;
            next.close();
            runtime = undefined;
            return true;
        },
    };
}

// Explicit pilot hook on the authenticated application only. Consume before the
// first upstream byte, even if a browser replays the exact same proxy POST.
export function installStatusDispatch(app, account = undefined) {
    if (!runtime || app.locals.consumeStatusDispatch) throw new Error('Status pilot unavailable');
    const binding = runtime;
    const consume = (user, ticket, hosted = false) => {
        if (runtime !== binding || binding.paused || generationPaused() || !ticket || (account && account !== user?.profile?.handle)) return false;
        const file = target(user, ticket);
        if (!file) return false;
        const body = { ...ticket, op: 'anima.status', action: 'dispatch' };
        const transition = (action, data) => updateEffect(user, file, chatFileVersion(file), { ...body, action, data }, binding.observeLease, true);
        if (transition('dispatch').state !== 'running') return false;
        if (!hosted) return true;
        openGenerationRequests++;
        let finished = false;
        const heartbeat = setInterval(() => {
            try {
                if (transition('renew').state !== 'running') clearInterval(heartbeat);
            } catch { /* Never replay a failed dispatch. */ }
        }, 90000).unref();
        return (buffer, streaming) => {
            if (finished) return;
            finished = true;
            clearInterval(heartbeat);
            openGenerationRequests--;
            if (!buffer) return;
            // Only a complete, structured delta may enter the manual validation path.
            try {
                const text = decodeBackgroundReply(buffer, streaming ? 'openai' : '');
                const delta = JSON.parse(text);
                if (!delta?.updates || Array.isArray(delta.updates) || typeof delta.updates !== 'object') return;
                JSON.parse(text, (key, value) => {
                    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('Invalid key');
                    return value;
                });
                if (transition('detached', { updates: delta.updates }).state === 'unknown') binding.notify?.(user);
            } catch { /* Truncated, stale or unrecognized responses stay unconfirmed. */ }
        };
    };
    app.locals.consumeStatusDispatch = consume;
    return () => {
        if (app.locals.consumeStatusDispatch === consume) delete app.locals.consumeStatusDispatch;
    };
}

export function notifyBackgroundChange(user) {
    if (user) runtime?.notify(user);
}

backgroundRouter.get('/events', (req, res) => {
    if (!runtime) return res.sendStatus(404);
    runtime.subscribe(req.user, res);
});

export function recoverBackgroundJobs(user) {
    return reconcileJobs(user, target, chatFileVersion);
}

function target(user, meta) {
    const { avatar, file } = meta ?? {};
    if (typeof avatar !== 'string' || !avatar.endsWith('.png') || typeof file !== 'string' || !file) return;
    const card = avatar.slice(0, -4);
    if (!card || sanitize(card) !== card || sanitize(file + '.jsonl') !== file + '.jsonl') return;
    const root = user.directories.chats;
    const directory = path.join(root, card);
    const result = path.join(directory, file + '.jsonl');
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink() || fs.lstatSync(result, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    return result;
}

// Atomic replacement changes the file identity. Bind it to the user directory
// and chat path without exposing paths or inode details to the browser.
export function chatFileVersion(file) {
    const s = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    if (!s?.isFile()) return null;
    return createHash('sha256').update(JSON.stringify([path.resolve(file),
        `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`])).digest('hex');
}

// Extensions may update metadata while re-opening a chat. Compare the actual
// turns and preserve the latest metadata instead of rejecting those saves.
function fingerprint(history) {
    const hash = createHash('sha256');
    for (let i = 1; i < history.length; i++) {
        const m = history[i];
        hash.update(JSON.stringify([m.send_date, m.name, m.is_user, m.is_system, m.mes, m.swipe_id, m.swipes]));
    }
    return hash.digest('hex');
}

function parseHistory(raw) {
    return raw.replace(/^\uFEFF/, '').trimEnd().split('\n').map(line => JSON.parse(line));
}

function matchesTurn(job, history) {
    if (history.length < job.meta.count + 1) return false;
    return fingerprint(history.slice(0, job.meta.count + 1)) === job.baseline;
}

export function isStaleBackgroundSave(file, history) {
    const job = jobs.get(file);
    if (!job?.recovered || job.meta.integrity !== history[0]?.chat_metadata?.integrity) return false;
    const last = history.at(-1);
    const draft = last?.extra?.background_draft === job.meta.id && history.length === job.meta.count + 2;
    return (draft || history.length === job.meta.count + 1) && matchesTurn(job, history);
}

function saveKey(file, integrity, id) {
    return createHash('sha256').update(JSON.stringify([file, integrity, id])).digest('hex');
}

// Run immediately before the synchronous write. Only a reply tagged by the
// generating tab may acknowledge this job. A plugin's draft is never final.
export function prepareForegroundSave(file, history, progressId, user) {
    const job = jobs.get(file);
    const token = history[0]?.chat_metadata?.integrity;
    const extra = history.at(-1)?.extra;
    const id = extra?.background_draft ?? extra?.background_id;
    if (id && retired.size && retired.get(saveKey(file, token, id)) > Date.now()) return { stale: true };
    if (!job && id && user) {
        const previous = readJob(user, file);
        if (previous?.id === id && previous.state !== 'saved' && (progressId || !extra.background_draft)) return { stale: true };
    }
    if (!job || job.meta.integrity !== token) return;
    if (job.toolResult && job.record?.phase === 'unknown' && extra?.background_tool_id === job.meta.id
        && history.at(-1).is_system && Array.isArray(extra.tool_invocations) && extra.tool_invocations.length) {
        // Only a committed tool row for this exact reply can release its charge gate.
        if (job.version !== chatFileVersion(file) || !matchesTurn(job, history)) return { stale: true };
        return { job, toolResult: true };
    }
    const reply = history[job.meta.count + 1];
    const draft = reply?.extra?.background_draft === job.meta.id;
    const final = !draft && reply?.extra?.background_id === job.meta.id && !reply.is_user && !reply.is_system;
    const tagged = draft || final || id === job.meta.id;
    if (job.record?.phase === 'unknown' && final) return { stale: true };
    if (job.runtime && tagged && (!['running', 'ready'].includes(job.state) && !job.recovered
        || user?.profile.handle !== job.user.profile.handle || user?.directories.chats !== job.user.directories.chats)) return { stale: true };
    if (job.recovered && (!job.receipt || !final)) return { stale: true };
    if (!tagged && reply) return;
    // A tagged reply cannot follow an edited question, even if the edit
    // and reply arrive in one POST. Untagged edits remain ordinary saves.
    if (!job.baseline || !matchesTurn(job, history)) return tagged ? { stale: true } : undefined;
    if (tagged && !draft && !final) return { stale: true };
    if (job.version !== chatFileVersion(file)) return { stale: true };
    // A reloaded tab inherits the draft tag but not the live stream. Once it
    // edits the persisted draft, keep both versions until the user resolves it.
    const progress = draft && progressId === job.meta.id;
    if (progress && job.progressText && typeof reply.mes === 'string' && job.progressText.length > reply.mes.length
        && job.progressText.startsWith(reply.mes)) return { stale: true };
    const draftHash = draft ? fingerprint([null, reply]) : undefined;
    if (job.editedDraft && (!draft || progressId === job.meta.id)) return { stale: true };
    const editedDraft = job.editedDraft || (draft && job.draftHash && draftHash !== job.draftHash && progressId !== job.meta.id);
    if (job.draftHash && !reply) return { stale: true };
    if (job.state === 'cancelled' && tagged) return { stale: true };
    // Lost HTTP acknowledgements may cause the exact same POST to be retried.
    // Acknowledge it only while the written file is still the current version.
    const digest = final ? createHash('sha256').update(JSON.stringify(history)).digest('hex') : undefined;
    if (job.recovered) return digest === job.receipt.digest ? { acknowledged: job.receipt.integrity } : { stale: true };
    return { job, digest, draftHash, editedDraft, progressText: progress ? reply.mes : undefined, integrity: final ? randomUUID() : undefined };
}

export function foregroundSaved(save) {
    if (!save) return;
    const { job, integrity, digest } = save;
    job.version = chatFileVersion(job.file);
    if (save.toolResult) {
        job.toolResult = false;
        return settle(job, 'saved');
    }
    if (typeof save.progressText === 'string') job.progressText = save.progressText;
    job.draftHash = save.draftHash;
    job.editedDraft = save.editedDraft;
    if (integrity) {
        job.receipt = { digest, integrity };
        job.recovered = true;
        // The browser may see [DONE] before the provider closes its stream.
        if (job.state !== 'running') settle(job, 'saved');
    }
}

// Decode only ordinary text. Tool calls and media require the original frontend.
export function decodeBackgroundReply(buffer, protocol = '', preview = false, owner = undefined) {
    const raw = buffer.toString('utf8').replace(/\r\n?/g, '\n');
    const json = /^[[{]/.test(raw.trimStart());
    if (json && protocol) throw new Error('Expected a generation stream');
    const events = json ? [raw] : raw.split(/\n\n+/);
    const partial = !json && !preview && events.pop();
    const check = protocol && !preview ? createStreamCheck(protocol) : null;
    let unsupported = false;
    let hasTools = false;
    const finish = done => {
        check?.finish(done);
        if (owner && hasTools) owner.toolResult = true;
        return unsupported || hasTools ? '' : text.trim();
    };
    let text = '';
    for (const block of events) {
        if (!json && /^event: *error *$/m.test(block)) return '';
        const event = json ? block : block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!event) continue;
        if (event === '[DONE]') return finish(true);
        const data = JSON.parse(event);
        check?.observe(data);
        const choice = data.choices?.[0];
        const index = choice?.index ?? data.candidates?.[0]?.index ?? (protocol === 'llamacpp' ? data.index : undefined);
        if (index !== undefined && index !== 0) continue;
        const message = choice?.delta ?? choice?.message;
        const parts = data.candidates?.[0]?.content?.parts;
        if (data.error || data.type === 'error') return '';
        if (message?.tool_calls?.length || message?.function_call || data.message?.tool_calls || data.delta?.message?.tool_calls || data.content_block?.type === 'tool_use'
            || data.responseContent?.parts?.some(p => p.functionCall) || parts?.some(p => p.functionCall)
            || data.content?.some?.(p => p.type === 'tool_use')) hasTools = true;
        if (message?.images?.length || data.responseContent?.parts?.some(p => p.inlineData) || parts?.some(p => p.inlineData)) unsupported = true;
        const delta = message?.content ?? choice?.text ?? data.delta?.text ?? data.delta?.message?.content?.text
            ?? parts?.filter(p => !p.thought).map(p => p.text ?? '').join('')
            ?? (Array.isArray(data.content) ? data.content.filter(p => p.type === 'text').map(p => p.text).join('') : data.content)
            ?? data.results?.[0]?.text ?? data.token ?? data.output ?? data.text
            ?? (data.done === true ? data.response : undefined) ?? data[0]?.content;
        if (typeof delta === 'string') text += delta;
    }
    if (check && partial) throw new Error('Incomplete generation stream');
    return check || json || preview ? finish(false) : '';
}

function replyVersion(job) {
    // Status headers track the live file. Only the original commit can
    // acknowledge this job, even after another editor replaces the file.
    if (job.state === 'saved' && job.record?.state === 'saved') return job.record.version;
}

function remove(job) {
    clearTimeout(job.timer);
    if (jobs.get(job.file) !== job) return;
    jobs.delete(job.file);
    if (job.state === 'saved') {
        const { id, date, count, promptHash, integrity } = job.meta;
        completed.set(job.file, { handle: job.user.profile.handle, expires: Date.now() + timeout,
            status: { state: 'saved', id, date, count, promptHash, integrity, replyVersion: replyVersion(job) } });
        if (completed.size > 1024) completed.delete(completed.keys().next().value);
    }
    const key = saveKey(job.file, job.meta.integrity, job.meta.id);
    retired.set(key, Date.now() + timeout);
    if (retired.size > 1024) retired.delete(retired.keys().next().value);
}

function settle(job, state, reason = undefined) {
    job.reason = reason;
    checkpointJob(job, state);
    job.state = state;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => remove(job), state === 'conflict' ? timeout : 60000).unref();
    if (state !== 'conflict') job.text = undefined;
    job.progressText = undefined;
    job.preview = null;
    job.cancel = null;
    job.detach = null;
    job.runtime?.notify(job.user);
}

async function commit(job) {
    if (job.state !== 'ready') return;
    clearTimeout(job.timer);
    job.state = 'saving';
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && job.state === 'saving';
    job.timer = setTimeout(() => {
        controller.abort();
        settle(job, 'conflict');
    }, 60000).unref();
    const { file, meta, user } = job;
    try {
        const { trySaveChat } = await import('./endpoints/chats.js');
        if (!active()) return;
        if (target(user, meta) !== file) return settle(job, 'conflict');
        let history, version;
        for (let attempt = 0; attempt < 3; attempt++) {
            const before = chatFileVersion(file);
            const raw = await fs.promises.readFile(file, { encoding: 'utf8', signal: controller.signal });
            if (!active()) return;
            if (before !== chatFileVersion(file)) continue;
            version = before;
            history = parseHistory(raw);
            break;
        }
        const draft = history?.at(-1);
        if (!job.editedDraft && history?.length === meta.count + 2 && draft?.extra?.background_draft === meta.id && !draft.is_user && !draft.is_system
            && (!draft.mes || draft.mes === '...' || job.text.startsWith(draft.mes.trim()))) {
            history.pop();
        }
        const last = history?.at(-1);
        if ((job.runtime && version !== job.version) || !history || history.length !== meta.count + 1 || !last.is_user || last.send_date !== meta.date
            || history[0].chat_metadata?.integrity !== meta.integrity || fingerprint(history) !== job.baseline) {
            // A manually edited draft may itself be the last acknowledged
            // version. Only an explicit retry may revalidate it from disk.
            job.version = undefined;
            return settle(job, 'conflict');
        }
        // Rotate the integrity token so an old tab cannot overwrite this reply.
        history[0].chat_metadata.integrity = randomUUID();
        const now = new Date().toISOString();
        const extra = { api: meta.api, model: meta.model, background_id: meta.id };
        const times = { send_date: now, gen_started: job.started, gen_finished: now };
        history.push({ name: meta.name, is_user: false, is_system: false, mes: job.text, ...times, extra,
            swipe_id: 0, swipes: [job.text], swipe_info: [{ ...times, extra: { ...extra } }] });
        // The version comparison and atomic replacement run in the same turn.
        job.recovered = true;
        const write = () => {
            if (!active() || jobs.get(file) !== job || target(user, meta) !== file) throw new Error('Stale commit');
            return trySaveChat(history, file, true, user.profile.handle, meta.avatar.slice(0, -4), user.directories.backups, undefined, { version, background: job, user });
        };
        if (job.runtime) await job.runtime.run(user, { kind: 'write', lane: 'disk', target: file, priority: 3, signal: controller.signal }, write);
        else await write();
        settle(job, 'saved');
    } catch {
        if (!active()) return;
        job.recovered = false;
        settle(job, 'conflict');
    }
}

export function beginHordePoll(user, turn, taskId) {
    const file = target(user, turn);
    const record = file && readJob(user, file);
    if (record?.id !== turn.id || record?.hordeTask !== taskId || !reviewKey(user, file, record)) return;
    // The original task may be reviewed or replaced during the status request.
    return () => hordeReceipt(user, file, turn.id, taskId);
}

backgroundRouter.post('/tasks', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { action, page = 0, cancelKey } = req.body ?? {};
    if (action === 'hordeResult') {
        try {
            const file = target(req.user, req.body);
            if (!file || !confirmHordeResult(req.user, file, req.body.receipt)) return res.sendStatus(409);
            return res.json({ state: 'received' });
        } catch {
            return res.sendStatus(503);
        }
    }
    if (action === 'review') {
        try {
            const file = target(req.user, req.body);
            if (!file || !confirmReview(req.user, file, req.body.reviewKey)) return res.sendStatus(409);
            return res.json({ state: 'reviewed' });
        } catch {
            return res.sendStatus(503);
        }
    }
    if (action === 'cancel') {
        if (!cancelTask(req.user, jobs, cancelKey)) return res.sendStatus(409);
        return res.json({ state: 'cancelled' });
    }
    if (action !== 'list' || !Number.isSafeInteger(page) || page < 0) return res.sendStatus(400);
    try {
        const result = await listTasks(req.user, jobs, target, chatFileVersion, page);
        const requests = recentRequests(req.user);
        if (requests.length) result.requests = requests;
        return res.json(result);
    } catch {
        return res.sendStatus(503);
    }
});

backgroundRouter.post('/effects', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const file = target(req.user, req.body);
        if (!file) return res.sendStatus(400);
        if ((runtime?.paused && ['claim', 'recover'].includes(req.body.action)) || (generationPaused() && ['claim', 'start', 'recover'].includes(req.body.action))) {
            return res.status(503).json({ state: 'paused' });
        }
        const statusQueue = req.body.op === 'anima.status' && req.body.action === 'progress' && req.body.phase === 'queue';
        const statusUnavailable = !runtime || runtime.paused || !req.app.locals.consumeStatusDispatch;
        const transition = statusQueue && statusUnavailable ? { ...req.body, action: 'reject' } : req.body;
        res.json(updateEffect(req.user, file, chatFileVersion(file), transition, runtime?.observeLease));
    } catch {
        res.status(503).json({ state: 'unknown' });
    }
});

backgroundRouter.post('/', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const file = target(req.user, req.body);
    const job = jobs.get(file);
    if (file && req.body?.action === 'status') {
        const version = chatFileVersion(file);
        res.set('X-ST-Chat-Version', version ?? 'new');
        if (!job) {
            const receipt = completed.get(file);
            if (receipt && receipt.handle === req.user.profile.handle && (!req.body.id || req.body.id === receipt.status.id)) {
                if (receipt.expires > Date.now() && version) return res.json(receipt.status);
                completed.delete(file);
            }
            return res.json(jobStatus(req.user, file, req.body.id, version) ?? { state: 'none' });
        }
    }
    if (!job || req.user.profile.handle !== job.user.profile.handle || (req.body.id && req.body.id !== job.meta.id)) return res.json({ state: 'none' });
    if (req.body.id && req.body.action === 'cancel') job.cancel?.();
    if (req.body.id && req.body.action === 'detach') job.detach?.();
    if (req.body.id && req.body.action === 'retry' && job.state === 'conflict') {
        job.state = 'ready';
        void commit(job);
    }
    if (req.body.id && req.body.action === 'dismiss' && job.state === 'conflict') remove(job);
    res.json({ state: job.state, phase: job.record?.phase, id: job.meta.id, date: job.meta.date, count: job.meta.count, promptHash: job.meta.promptHash, integrity: job.meta.integrity,
        replyVersion: replyVersion(job),
        preview: job.preview?.(), text: job.state === 'conflict' ? job.text : undefined });
});

// Provide the subset of Express response methods used by generation handlers.
// The provider pipes into this bounded sink even after the HTTP peer goes away.
function createSink(job, client, socket) {
    const chunks = [];
    let bytes = 0;
    let lastPreview = 0;
    let preview = '';
    job.preview = () => {
        if (job.state !== 'running' || !chunks.length) return;
        if (Date.now() - lastPreview > 1000) {
            lastPreview = Date.now();
            // Parse complete frames from a bounded tail only, on demand.
            const tail = [];
            let size = 0;
            for (let i = chunks.length - 1; i >= 0 && size < 65536; i--) {
                const chunk = chunks[i].subarray(-65536);
                tail.push(chunk);
                size += chunk.length;
            }
            const frames = Buffer.concat(tail.reverse()).toString('utf8').replace(/\r\n?/g, '\n');
            const end = frames.lastIndexOf('\n\n');
            if (end > 0) {
                try { preview = decodeBackgroundReply(frames.slice(0, end), '', true).slice(-500); } catch { /* incomplete first frame */ }
            }
        }
        return preview;
    };
    const sink = new Writable({
        write(chunk, encoding, done) {
            bytes += chunk.length;
            job.received = bytes;
            if (bytes <= limit) chunks.push(chunk);
            else chunks.length = 0;
            if (!client.destroyed && !client.writableEnded && !client.write(chunk)) {
                const resume = () => {
                    client.off('drain', resume);
                    client.off('close', resume);
                    done();
                };
                client.once('drain', resume);
                client.once('close', resume);
                return;
            }
            done();
        },
    });
    sink.socket = socket;
    sink.status = code => { client.statusCode = code; return sink; };
    sink.set = (key, value) => { if (!client.headersSent && !client.destroyed) client.set(key, value); return sink; };
    sink.setHeader = sink.set;
    sink.type = type => { if (!client.headersSent && !client.destroyed) client.type(type); return sink; };
    sink.send = data => {
        if (data?.error) job.responseError = true;
        if (typeof data === 'string' || Buffer.isBuffer(data)) return sink.end(data);
        return sink.type('application/json').end(JSON.stringify(data));
    };
    sink.json = sink.send;
    sink.sendStatus = code => sink.status(code).end();
    Object.defineProperties(sink, {
        statusCode: { get: () => client.statusCode, set: code => { client.statusCode = code; } },
        headersSent: { get: () => bytes > 0 || client.headersSent },
    });
    sink.on('error', () => job.cancel?.('failed'));
    sink.once('close', () => {
        if (!sink.writableFinished) job.cancel?.('failed');
        chunks.length = 0;
        socket.removeAllListeners('close');
    });
    sink.once('finish', () => {
        if (!client.destroyed && !client.writableEnded) client.end();
        if (job.state !== 'running') return;
        if (job.recovered) return settle(job, 'saved');
        if (!chunks.length) job.responseError = true;
        if (client.statusCode >= 400 || job.responseError) return settle(job, 'failed', client.statusCode >= 400 ? 'provider' : 'response');
        try {
            job.text = decodeBackgroundReply(Buffer.concat(chunks), job.protocol, false, job);
        } catch {
            return settle(job, 'failed', 'response');
        } finally {
            chunks.length = 0;
        }
        if (!job.text) return settle(job, 'failed', 'response');
        job.state = 'ready';
        checkpointJob(job, 'ready');
        job.runtime?.notify(job.user);
        if (job.detached) void commit(job);
        else {
            // The connection can finish just before a page closes, without a
            // final chat save. Give the foreground renderer time to finish.
            clearTimeout(job.timer);
            job.timer = setTimeout(() => void commit(job), 60000).unref();
        }
    });
    return sink;
}

// A process generation is a compatibility marker, never a credential. A page
// opened before a restart must renegotiate before it can dispatch again.
export const generationProtocol = `chat-v1.${randomUUID()}`;
const dispatched = new Map();
const replayWindow = 5 * 60 * 1000;

/** Guard the existing paid routes, including foreground, SSE and Horde. */
export function checkGeneration(req, res, next) {
    const reject = (code, message, status = 409) => res.status(status).json({ error: { code, message } });
    const incompatible = () => reject('generation_protocol', '页面与服务器版本不兼容。请保留草稿并刷新页面，核对在途请求后再发送。');
    if (generationPaused()) return reject('generation_maintenance', '正在维护，已暂停新生成。请保留草稿，等待在途请求完成。', 503);
    const value = req.get('X-ST-Generation');
    let meta;
    if (req.get('X-ST-Background') !== undefined) {
        if (req.route.path !== '/generate') return incompatible();
        try { meta = JSON.parse(decodeURIComponent(req.get('X-ST-Background'))); } catch { return incompatible(); }
        if (!meta?.version || (meta.runtime !== undefined && meta.runtime !== 1)) return incompatible();
    }
    if (value === undefined) {
        // Legacy scripts (including node fetch, which sets Sec-Fetch-Mode)
        // may have no browser context and no subsequent ST chat write.
        if (browserRequest(req)) return incompatible();
        return admitGeneration(res, next);
    }
    let intent;
    try { intent = JSON.parse(decodeURIComponent(value)); } catch { return incompatible(); }
    const now = Date.now();
    if (intent?.protocol !== generationProtocol || typeof intent.id !== 'string' || !/^[a-f0-9-]{36}$/.test(intent.id)
        || !Number.isSafeInteger(intent.time) || Math.abs(now - intent.time) >= replayWindow) return incompatible();
    // Keep only opaque request ids, across adapters. Never evict an id while
    // its original request could still be accepted, even after a lost reply.
    for (const [id, expires] of dispatched) {
        if (expires > now) break;
        dispatched.delete(id);
    }
    if (dispatched.has(intent.id)) return reject('generation_replay', '请求已经发出，请核对结果和用量，勿重复发送。');
    if (dispatched.size >= 16384) return reject('generation_busy', '生成请求过多，请稍后核对。', 503);
    // Existing callers can pass beginBackground().headers straight through
    // sendGenerationRequest. Use that versioned destination for the same checks.
    if (meta && intent.mode === 'aux' && !('file' in intent || 'avatar' in intent || 'version' in intent)) {
        intent = { ...intent, mode: 'chat', avatar: meta.avatar, file: meta.file, version: meta.version };
    }
    if (intent.mode === 'chat') {
        try {
            const file = target(req.user, intent);
            if (!file || !intent.version || (chatFileVersion(file) ?? 'new') !== intent.version) {
                return reject('generation_conflict', '聊天已变化，请保留草稿并重新打开聊天。');
            }
            const record = readJob(req.user, file);
            if (record?.phase === 'sent' || reviewKey(req.user, file, record)) {
                return reject('generation_unconfirmed', '请先核对上一轮生成结果和用量。');
            }
            if (['queued', 'running', 'ready', 'saving'].includes(record?.state)) {
                return reject('generation_pending', '请先核对后台生成结果。');
            }
            if (meta) {
                if (meta.avatar !== intent.avatar || meta.file !== intent.file || meta.version !== intent.version) return incompatible();
            } else if (['queued', 'running', 'ready', 'saving', 'conflict'].includes(jobs.get(file)?.state)) {
                return reject('generation_pending', '请先核对后台生成结果。');
            } else if (req.route.path === '/generate-text') {
                // Reserve the chat before the asynchronous Horde submit. No
                // background stream or detached writer owns this foreground job.
                const previous = jobs.get(file);
                if (previous) remove(previous);
                completed.delete(file);
                const job = { user: req.user, file, meta: intent, version: intent.version, started: new Date().toISOString() };
                try {
                    trackJob(job, { dispatch: true });
                } catch (error) {
                    if (error?.code === 'BACKGROUND_LOCK_BUSY') return reject('generation_busy', '任务记录正忙，尚未发送。');
                    if (error?.code === 'BACKGROUND_CONFLICT') return reject('generation_pending', '请先核对后台生成结果。');
                    return reject('generation_storage', '无法记录任务，尚未发送。', 503);
                }
                res.locals.hordeJob = job;
            }
        } catch { return incompatible(); }
    } else if (!['aux', 'group'].includes(intent.mode) || meta
        || 'version' in intent || 'file' in intent || 'avatar' in intent) {
        return incompatible();
    }
    dispatched.set(intent.id, now + 2 * replayWindow);
    return admitGeneration(res, next);
}

export function withBackgroundGeneration(handler) {
    return async (req, res) => {
        const value = req.get('X-ST-Background');
        if (!value) return handler(req, res);
        let meta;
        try { meta = JSON.parse(decodeURIComponent(value)); } catch { return res.sendStatus(400); }
        const file = meta && target(req.user, meta);
        if (!file || !Number.isSafeInteger(meta.count) || meta.count < 1 || !meta.integrity || !meta.date
            || ![meta.name, meta.api, meta.id, meta.integrity].every(x => typeof x === 'string' && x.length)) return res.sendStatus(400);
        const scheduler = meta.runtime === 1 ? runtime : undefined;
        if (meta.runtime === 1 && (!scheduler || scheduler.paused)) return res.sendStatus(503);
        if (scheduler && (!meta.version || !meta.turn)) return res.sendStatus(409);
        const current = jobs.get(file);
        if (current && (current.meta.id === meta.id || ['queued', 'running', 'ready', 'saving'].includes(current.state))) {
            return res.status(409).json({ error: { message: 'A generation already exists for this chat.' } });
        }
        if (current?.state === 'conflict') return res.status(409).json({ error: { message: '请先复制或丢弃未写入的后台回复。' } });
        const owned = [...jobs.values()].filter(item => item.user.profile.handle === req.user.profile.handle);
        const active = item => ['queued', 'running', 'ready', 'saving'].includes(item.state);
        if (owned.filter(active).length >= 4) return res.sendStatus(429);
        if (owned.length >= 16) {
            const old = owned.find(item => !active(item) && item.state !== 'conflict');
            if (!old) return res.sendStatus(429);
            remove(old);
        }
        const job = { meta, file, user: req.user, version: chatFileVersion(file), state: scheduler ? 'queued' : 'running', runtime: scheduler, started: new Date().toISOString() };
        const abort = new AbortController();
        if (!job.version || (meta.version !== undefined && job.version !== meta.version)) return res.sendStatus(409);
        try {
            const previous = readJob(job.user, file);
            if (previous?.id === meta.id || previous?.phase === 'sent' || reviewKey(job.user, file, previous)) return res.sendStatus(409);
        } catch {
            return res.sendStatus(503);
        }
        if (current) remove(current);
        completed.delete(file);
        retired.delete(saveKey(file, meta.integrity, meta.id));
        jobs.set(file, job);
        const socket = new EventEmitter();
        const request = Object.create(req, { socket: { value: socket } });
        // Bind to the actual adapter before it transforms the request. The
        // client-supplied display name in meta.api is not a wire protocol.
        if (req.body?.stream || req.body?.streaming) {
            const route = req.baseUrl.toLowerCase();
            job.protocol = route.endsWith('/kobold') || route.endsWith('/novelai') ? 'token-eof'
                : route.endsWith('/chat-completions') ? req.body.chat_completion_source || 'openai'
                    : req.body.api_type === 'llamacpp' ? 'llamacpp' : 'openai';
        }
        const sink = createSink(job, res, socket);
        job.cancelKey = randomUUID();
        job.cancel = (state = 'cancelled', reason = state === 'failed' ? 'provider' : undefined) => {
            if (!['queued', 'running', 'ready'].includes(job.state)) return;
            const queued = job.state === 'queued';
            abort.abort();
            settle(job, job.recovered ? 'saved' : state, job.recovered ? undefined : reason);
            if (queued && !res.destroyed && !res.writableEnded) res.sendStatus(409);
            socket.emit('close');
            socket.removeAllListeners('close');
            sink.destroy();
            if (!res.destroyed && !res.writableEnded) res.destroy();
        };
        job.timer = setTimeout(() => job.cancel?.('cancelled', 'timeout'), timeout).unref();
        job.detach = () => {
            if (job.state === 'queued') return job.cancel?.();
            job.detached = true;
            void commit(job);
        };
        res.once('close', () => { if (!res.writableFinished) job.detach?.(); });
        try {
            const read = () => fs.promises.readFile(file, 'utf8');
            const raw = scheduler ? await scheduler.run(req.user, { kind: 'read', lane: 'disk', signal: abort.signal }, read) : await read();
            if (abort.signal.aborted) return;
            const history = parseHistory(raw);
            const last = history.at(-1);
            if (history.length !== meta.count + 1 || history[0].chat_metadata?.integrity !== meta.integrity
                || (scheduler && createHash('sha256').update(JSON.stringify(effectInput(history.slice(1), meta.integrity))).digest('hex') !== meta.turn)
                || last?.send_date !== meta.date || !last.is_user || job.version !== chatFileVersion(file)
                || createHash('sha256').update(JSON.stringify(last.mes)).digest('hex') !== meta.promptHash) {
                settle(job, 'failed', 'chat');
                return res.status(409).json({ error: { message: '聊天已变化，请重新打开后再生成。' } });
            }
            job.baseline = fingerprint(history);
        } catch (error) {
            if (abort.signal.aborted) return;
            settle(job, 'failed', 'chat');
            return res.sendStatus(error.code === 'QUEUE_FULL' ? 429 : 409);
        }
        if (generationPaused()) {
            settle(job, 'failed', 'paused');
            return res.status(503).json({ error: { code: 'generation_maintenance', message: '维护中，尚未发送。' } });
        }
        try {
            trackJob(job, { dispatch: !scheduler });
        } catch (error) {
            if (error?.code === 'BACKGROUND_LOCK_BUSY') {
                remove(job);
                return res.status(409).json({ error: { code: 'generation_busy', message: '任务记录正忙，尚未发送。' } });
            }
            if (error?.code === 'BACKGROUND_CONFLICT') {
                if (jobs.get(file) === job) remove(job);
                return res.status(409).json({ error: { message: 'A generation already exists for this chat.' } });
            }
            settle(job, 'failed', 'storage');
            return res.sendStatus(503);
        }
        const dispatch = async () => {
            try {
                await handler(request, sink);
            } catch {
                sink.destroy(new Error('Generation failed'));
            }
        };
        if (!scheduler) return dispatch();
        scheduler.notify(job.user);
        try {
            await scheduler.run(job.user, { kind: 'charge', lane: 'model', channel: req.baseUrl || req.path, signal: abort.signal }, () => {
                if (res.destroyed || scheduler.paused || generationPaused()) return job.cancel?.();
                if (jobs.get(file) !== job || job.state !== 'queued' || target(job.user, meta) !== file
                    || job.version !== chatFileVersion(file) || job.version !== meta.version) {
                    settle(job, 'failed', 'chat');
                    return res.sendStatus(409);
                }
                markDispatched(job);
                job.state = 'running';
                scheduler.notify(job.user);
                const closed = new Promise(resolve => sink.once('close', resolve));
                void dispatch();
                return closed;
            });
        } catch (error) {
            if (abort.signal.aborted) return;
            settle(job, 'failed', 'storage');
            res.sendStatus(error.code === 'QUEUE_FULL' ? 429 : 503);
        }
    };
}
