import { assertTaskReadActive, captureRuntimeScope, fetchTaskList, reportRuntimeError, reportTaskFailure, runtimeErrorFor, runtimeErrors } from './runtime-errors.js';
import { subscribeBackgroundPolling } from './util/background-polling.js';
import { effectInput } from './util/background-effect-input.js';
import { sha256 } from '../lib.js';
import { characters, this_chid, chat, chat_metadata, main_api, getChatVersion, hasChatSaveConflict, getGeneratingApi, getGeneratingModel, getRequestHeaders, isGenerating, captureChatSession, syncRemoteChat } from '../script.js';
import { selected_group } from './group-chats.js';
import { eventSource, event_types } from './events.js';
import { accountStorage } from './util/AccountStorage.js';
import { uuidv4 } from './utils.js';

import { runtimeEvents } from './util/runtime-bus.js';
const endpoint = '/api/background-generation';
const receiptStates = new Set(['pending', 'stale', 'busy', 'reserved', 'running', 'skipped', 'done', 'unknown', 'unavailable']);
let current;
let watchClock;
let initialized = false;
let revision = 0;
let interrupted;
let polling;
let scheduling;
let pageEpoch = 0;

/** Optional page-local adapter. Register its disposer with the owning v1 service. */
export function installBackgroundScheduling({ scheduler, getAccount, subscribe, statusOnly = false }) {
    const account = getAccount();
    if (!account || scheduling || current) throw new Error('Cannot change background scheduling');
    const binding = { scheduler, account, statusOnly, listReads: new AbortController(), owns: () => getAccount() === account };
    scheduling = binding;
    if (polling && watchClock.active) watch();
    const close = subscribe?.(account, () => {
        if (scheduling === binding && binding.owns() && !pageSuspended && !document.hidden) watch();
    });
    return () => {
        if (scheduling !== binding) return;
        scheduling = undefined;
        binding.listReads.abort();
        close?.();
        if (polling && !pageSuspended && !document.hidden) watch();
    };
}

// Both read clients share capacity, never credentials or responses.
function captureReadOwner(binding, headers) {
    const ownsScope = captureRuntimeScope();
    const token = new Headers(headers).get('X-CSRF-Token');
    let valid = true;
    return () => {
        try {
            valid &&= binding === scheduling && binding.owns() && ownsScope()
                && token === new Headers(getRequestHeaders()).get('X-CSRF-Token');
        } catch {
            valid = false;
        }
        return valid;
    };
}

function scheduleRead(binding, signal, query, idle = false) {
    return binding.scheduler.run(binding.account, { kind: 'read', lane: 'interactive', priority: idle ? 1 : 2, signal }, query);
}

/**
 * Host task-list transport. Even status-only installs own interactive reads.
 * @param {number} page Task page
 * @param {HeadersInit} headers Host headers at submission
 * @param {{signal: AbortSignal, id: number, callerSignal?: AbortSignal}} context Built-in bus call
 * @returns {Promise<object>} Validated task list
 */
export async function fetchBackgroundTaskList(page, headers, context) {
    const binding = scheduling;
    if (!binding) return fetchTaskList(page, headers, context);

    assertTaskReadActive(page, context.callerSignal);
    if (!binding.owns()) throw new Error('Inactive task read');
    const snapshot = new Headers(headers);
    const ownsRead = captureReadOwner(binding, snapshot);
    const signal = AbortSignal.any([context.signal, binding.listReads.signal]);
    function checkOwner() {
        signal.throwIfAborted();
        if (!ownsRead()) {
            throw new Error('Inactive task read');
        }
    }
    // Admission is not a transport attempt. Only fetchTaskList can record retry evidence.
    const result = await scheduleRead(binding, signal, () => {
        checkOwner();
        return fetchTaskList(page, snapshot, { ...context, signal, ownsRead });
    });
    checkOwner();
    return result;
}

// These hooks are deliberately separate from message/render/generation events.
// Only the server can authorize work on an actually committed generation.
const effects = new Map();
let ordinaryTriggers = new WeakMap();
const processing = new WeakMap();
const warned = new WeakMap();
let effectTimer;
let pageSuspended = false;
const replyCacheLimit = 1024 * 1024; // UTF-16 code units, at most one entry
let cachedReply;

export function inspectBackgroundEffects() {
    return { registered: effects.size, timers: Number(!!effectTimer), cached: cachedReply?.input.length ?? 0, limit: replyCacheLimit };
}

export function registerBackgroundEffect(op, enabled, run, recover = undefined) {
    const handler = { enabled, run, recover, key: Symbol() };
    effects.set(op, handler);
    scheduleEffects();
    return () => {
        if (effects.get(op) !== handler) return;
        effects.delete(op);
        cachedReply = undefined;
        const queued = ordinaryTriggers.get(chat.at(-1));
        queued?.ops.delete(op);
        effectTimer?.queued?.ops.delete(op);
        if (!effects.size || (effectTimer?.queued && !effectTimer.queued.ops.size)) {
            clearEffectTimer();
            cachedReply = undefined;
        }
    };
}

function warnEffect(text, options = undefined) {
    try { toastr.warning(text, undefined, options); } catch { /* Notifications must not interrupt settlement. */ }
}

function configurationFailure() {
    const item = reportRuntimeError({ component: 'background', stage: 'check', reason: 'failed', outcome: 'not_sent' });
    if (item?.count === 1) warnEffect(item.text);
}

function configuredEffects() {
    const names = [];
    for (const [op, handler] of effects) {
        try { if (handler.enabled()) names.push(op); } catch { configurationFailure(); }
    }
    return names;
}

function replyHash() {
    // Rebuild the exact server input on every check, including after awaits.
    // Message and swipe objects can be edited in place without a version bump.
    const input = JSON.stringify(effectInput(chat, chat_metadata.integrity));
    if (input.length > replyCacheLimit) {
        cachedReply = undefined;
        return sha256(input);
    }
    if (cachedReply?.input !== input) cachedReply = { input, hash: sha256(input) };
    return cachedReply.hash;
}

function localMessageKey(messages) {
    const text = JSON.stringify(messages.map(message => ({ ...message, variables: undefined, variables_initialized: undefined })));
    return text.length > replyCacheLimit ? sha256(text) : text;
}

// The wire digest intentionally coalesces inactive swipes for billing. It
// cannot establish local ownership: pin all candidates and extra separately,
// and require the host's exact acknowledged snapshot at execution boundaries.
function captureEffectOwner() {
    const binding = scheduling;
    const load = captureChatSession('load');
    const confirmed = captureChatSession('confirmed');
    const last = chat.at(-1);
    const statusData = () => JSON.stringify(last.variables?.[last.swipe_id ?? 0]?.anima_data ?? last.variables?.anima_data);
    let status = statusData();
    let expected = localMessageKey(chat);
    const matches = () => load() && binding === scheduling && (!binding || binding.owns()) && chat.at(-1) === last && status === statusData() && localMessageKey(chat) === expected;
    return {
        matches,
        confirmed: () => matches() && confirmed(),
        // Authorize exactly the status renderer's suffix on this active swipe.
        // No other row/extra/candidate change can piggyback on the save.
        status(data) {
            const suffix = `\n\n{{ANIMA_STATUS::${chat.length - 1}}}`;
            const mes = last.mes.endsWith(suffix) ? last.mes : last.mes + suffix;
            const next = { ...last, mes };
            if (Array.isArray(last.swipes)) {
                const index = last.swipe_id ?? 0;
                if (last.swipes[index] !== last.mes) throw new Error('Changed candidate');
                next.swipes = last.swipes.with(index, mes);
            }
            expected = localMessageKey(chat.with(-1, next));
            status = JSON.stringify(data);
            return mes;
        },
    };
}

// Render, generation-ended and extension debounce timers can all observe the
// same turn. Only live listeners enqueue ordinary work. A load/registration
// alone must never opt an old chat into billing.
export function schedulePluginEffects(message, ops) {
    if (!target()) return false;
    // Rejected triggers in a supported chat must not fall back to a direct model call.
    if (!message || message !== chat.at(-1) || message.is_system) return true;
    if (!effects.size || message.extra?.background_id || message.extra?.background_draft || hasChatSaveConflict()) return true;
    const reply = replyHash();
    let queued = ordinaryTriggers.get(message);
    if (queued?.reply !== reply || !queued.owner.matches() || (queued.canResume && !queued.canResume())) {
        queued = { reply, owner: captureEffectOwner(), ops: new Map(), claimRetries: 0 };
        // Only the current turn may own a queued snapshot. Don't retain an
        // entire prefix for every previous message still reachable in chat.
        ordinaryTriggers = new WeakMap([[message, queued]]);
    }
    const recovery = processing.get(message) === 'recovery';
    for (const op of ops) {
        if (recovery && op === 'anima.status') continue;
        if (message.is_user && ['anima.status', 'memory.table'].includes(op)) continue;
        try {
            const handler = effects.get(op);
            if (handler?.enabled()) queued.ops.set(op, handler.key);
        } catch { configurationFailure(); }
    }
    scheduleEffects();
    return true;
}

function clearEffectTimer() {
    if (!effectTimer) return;
    clearTimeout(effectTimer.id);
    effectTimer = undefined;
}

function scheduleEffects(delay = 1000) {
    const last = chat.at(-1);
    const backgroundId = last?.extra?.background_id;
    const queued = backgroundId ? undefined : ordinaryTriggers.get(last);
    if (queued) {
        for (const [op, key] of queued.ops) {
            if (effects.get(op)?.key !== key) queued.ops.delete(op);
        }
    }
    // A duplicate trigger during recovery must not shorten a pending claim retry.
    if (processing.get(last) === 'recovery' && queued?.ops.size && effectTimer?.queued === queued) return;
    if (pageSuspended || !effects.size || (!backgroundId && !queued?.ops.size) || last.extra?.background_draft || processing.has(last)) {
        if (!processing.has(last)) cachedReply = undefined;
        clearEffectTimer();
        return;
    }
    // Duplicate listeners share one wake-up. Don't postpone it or shorten a
    // pending claim retry. A new input gets a new queue and its own deadline.
    if (effectTimer?.last === last && effectTimer.queued === queued && effectTimer.backgroundId === backgroundId) return;
    clearEffectTimer();
    const owner = queued?.owner ?? captureEffectOwner();
    const id = setTimeout(() => {
        effectTimer = undefined;
        if (chat.at(-1) === last && owner.matches()) return processBackgroundEffects(owner);
        // A rejected wake is not pending, even if ownership returns before recovery finishes.
        if (queued && ordinaryTriggers.get(last) === queued && (processing.get(last) === 'recovery' || queued.canResume)) {
            ordinaryTriggers.delete(last);
        }
    }, delay);
    effectTimer = { id, last, queued, backgroundId };
}

export async function processBackgroundEffects(timerOwner = undefined) {
    const ownsScope = captureRuntimeScope();
    const notify = (text, options = undefined) => {
        if (ownsScope()) warnEffect(text, options);
    };
    const dest = target();
    const last = chat.at(-1);
    const ordinary = !last?.extra?.background_id;
    const queued = ordinary && ordinaryTriggers.get(last);
    if (queued?.canResume && !queued.canResume()) {
        ordinaryTriggers.delete(last);
        if (effectTimer?.queued === queued) clearEffectTimer();
        return;
    }
    const allowed = () => ordinary ? ordinaryTriggers.get(last) === queued : accountStorage.getItem('background_generation') !== 'false';
    if (!dest || !effects.size || !last || (ordinary && !queued?.ops.size) || last.extra?.background_draft || (last.is_user && !ordinary) || last.is_system
        || !getChatVersion() || hasChatSaveConflict() || processing.has(last) || !allowed()) return;
    if (effectTimer?.last === last) clearEffectTimer();
    const reply = replyHash();
    if (ordinary && queued.reply !== reply) {
        cachedReply = undefined;
        return;
    }
    if (ordinary && isGenerating()) return scheduleEffects();
    const owner = ordinary ? queued.owner : timerOwner ?? captureEffectOwner();
    const epoch = pageEpoch;
    if (pageSuspended) return;
    if (!owner.confirmed()) {
        // A live render may precede its ACK. Wait only for this exact input;
        // no request (including claim) has been made at this point.
        if (ordinary && owner.matches() && queued.claimRetries < 3) scheduleEffects(1000 * 2 ** queued.claimRetries++);
        return;
    }
    const index = chat.length - 1;
    const valid = (matches = owner.confirmed) => matches() && target()?.avatar === dest.avatar && target()?.file === dest.file && chat[index] === last && chat.at(-1) === last
        && !last.extra?.background_draft && (ordinary || !last.is_user) && !last.is_system && !hasChatSaveConflict() && !!getChatVersion()
        && allowed() && replyHash() === reply;
    // Registration keys are extension input. Never echo them in diagnostics or HTML toasts.
    const label = op => op === 'anima.status' ? 'Anima 自动状态' : op === 'anima.summary' ? 'Anima 总结' : '后台插件';
    const warn = (op, detail) => {
        if (!ownsScope()) return;
        // A second operation or a new diagnostic on this reply needs its own notice.
        const notices = warned.get(last) ?? new Map();
        if (notices.get(op) === detail) return;
        notices.set(op, detail);
        warned.set(last, notices);
        notify(`${label(op)} · ${detail}`, { timeOut: 0, closeButton: true });
    };
    let revisit;
    if (ordinary) delete queued.canResume;
    processing.set(last, 'effects');
    try {
        for (const [op, handler] of [...effects]) {
            if (!valid()) return;
            if (effects.get(op) !== handler) continue;
            if (ordinary && (queued.ops.get(op) !== handler.key || !queued.ops.delete(op))) continue;
            let token, settled, phase, renewal;
            let started = false, startRequested = false, issued = false, closed = false, prepared = false, scheduled = false;
            let detail, syncingWorldbook = false;
            const changedReply = new Error('Changed reply');
            const failure = (stage, reason, outcome, response = undefined, error = undefined) => {
                if (!ownsScope()) return;
                detail ??= reportRuntimeError({ component: 'background', stage, reason, outcome, response, error })?.text;
                return detail ?? '结果未确认，请核对回执与用量，勿重复提交。';
            };
            const diagnose = input => {
                if (closed || !['anima.status', 'anima.summary'].includes(op)) return false;
                try {
                    if (!ownsScope()) return true;
                    // Bind to this invocation, not a global last error or a plugin-provided ID.
                    detail ??= runtimeErrors.report({ stage: op === 'anima.status' ? 'status' : 'summary',
                        reason: syncingWorldbook && input.reason === 'storage' ? 'worldbook' : input.reason, response: input.response, outcome: startRequested ? 'unknown' : 'not_sent' });
                    return !!detail;
                } catch { return false; }
            };
            const binding = scheduling;
            const trace = op === 'anima.status' && typeof handler.recover === 'function';
            const stopRenewal = () => {
                if (renewal !== undefined) clearInterval(renewal);
                renewal = undefined;
            };
            const rpc = async (action, range = undefined, progressData = {}) => {
                if (!valid()) throw changedReply;
                const stage = action === 'claim' || action === 'start' ? action : started ? 'commit' : 'check';
                const required = !['renew', 'checkpoint'].includes(action) && !(action === 'progress' && progressData.phase);
                let result, data;
                try {
                    result = await fetch(endpoint + '/effects', {
                        method: 'POST', headers: getRequestHeaders(), cache: 'no-store', signal: AbortSignal.timeout(15000),
                        body: JSON.stringify({ ...dest, op, reply, token, action, range, phase, ordinary, version: getChatVersion(), ...(trace && { trace, ...progressData }) }),
                    });
                    if (!result.ok) {
                        if (action === 'renew' && [400, 401, 403, 404].includes(result.status)) stopRenewal();
                        throw new Error('Receipt unavailable');
                    }
                    data = await result.json();
                    if (!receiptStates.has(data?.state)) throw Error('Invalid receipt');
                } catch (error) {
                    if (required) failure(stage, !result ? 'network' : result.ok ? 'format' : 'http', startRequested ? 'unknown' : 'not_sent', result, error);
                    throw error;
                }
                // A rejected renewal is definitive even if a save began during the RPC.
                if (action === 'renew' && data.state !== 'running') stopRenewal();
                if (ownsScope() && typeof runtimeEvents !== 'undefined' && action !== 'renew' && !(trace && action === 'progress' && progressData.phase)) runtimeEvents.emit('effect', { op: label(op), action, state: data.state });
                if (!valid() || (data.state === 'stale' && action !== 'claim')) {
                    if (required) failure(stage, 'conflict', startRequested ? 'unknown' : 'not_sent', result);
                    throw changedReply;
                }
                if (action === 'start' && data.state !== 'running') failure(stage, 'unknown', 'unknown', result);
                if (action === 'progress' && !started && data.state === 'skipped') failure('check', 'missing', 'rejected', result);
                return data;
            };
            const owns = matches => !closed && epoch === pageEpoch && !pageSuspended && valid(matches) && effects.get(op) === handler && handler.enabled()
                && (!phase || (binding && binding === scheduling && binding.owns()));
            const current = () => owns(owner.confirmed);
            const progress = async value => {
                phase = value;
                const expected = started ? 'running' : 'reserved';
                if (!current() || (await rpc('progress')).state !== expected || !current()) throw new Error('Changed plugin target');
            };
            const schedule = async (signal, run) => {
                if (scheduled || !current() || signal.aborted) throw new Error('Changed plugin target');
                scheduled = true;
                await progress('queue');
                return binding.scheduler.run(binding.account, { kind: 'charge', lane: 'model', channel: op, signal }, () => {
                    if (!current()) throw new Error('Changed plugin target');
                    return run();
                });
            };
            const check = async () => {
                if (!current() || !started || (await rpc('check')).state !== 'running' || !current()) throw new Error('Changed plugin target');
            };
            const begin = async () => {
                if (started) return check();
                if (startRequested || !current()) throw new Error('Changed plugin target');
                startRequested = true;
                if ((await rpc('start')).state !== 'running') throw new Error('Cannot start plugin task');
                started = true;
                if (!current()) throw new Error('Changed plugin target');
                // Renew the receipt only. Never repeat begin(), dispatch or the provider call.
                if (!trace) return;
                let renewing = false;
                renewal = setInterval(async () => {
                    try {
                        // A pending save blocks the RPC, but does not lose the matching owner.
                        if (renewal === undefined) return;
                        if (renewing || !current()) {
                            if (!owns(owner.matches)) stopRenewal();
                            return;
                        }
                        renewing = true;
                        // Transport failure skips this tick. Only the receipt can reject the lease.
                        await rpc('renew').catch(() => {});
                        renewing = false;
                        if (!owns(owner.matches)) stopRenewal();
                    } catch {
                        // A broken configuration or ownership guard cannot sustain a lease.
                        stopRenewal();
                    }
                }, 90000);
            };
            // User and assistant triggers can cover exactly the same paid batch.
            const beginRange = async (start, end) => {
                await begin();
                const result = await rpc('range', [start, end]);
                if (result.state !== 'running' || !current()) throw new Error('Summary range unavailable');
            };
            const finishRange = async () => {
                if (!current() || (await rpc('rangeDone')).state !== 'running' || !current()) throw new Error('Summary range changed');
            };
            try {
                if (!handler.enabled()) continue;
                const claim = await rpc('claim');
                if (claim.state === 'stale') {
                    // An ordinary render can precede the save. Retry only the ungranted claim,
                    // with a fresh version and the same input. Never replay a started operation.
                    if (ordinary && queued.claimRetries < 3 && current()) {
                        queued.ops.set(op, handler.key);
                        revisit = 1000 * 2 ** queued.claimRetries++;
                    } else {
                        notify(`本页未启动 ${label(op)}。${failure('claim', 'conflict', 'rejected')}。请保留本地编辑。`);
                        if (ordinary) queued.ops.clear();
                    }
                    return;
                }
                if (claim.state === 'busy') {
                    if (!valid() || effects.get(op) !== handler || !handler.enabled()) return;
                    if (ordinary) queued.ops.set(op, handler.key);
                    revisit = Math.max(1500, claim.retryAfter + 250);
                    return;
                }
                if (claim.state === 'unknown' && !warned.get(last)?.has(op)) warn(op, failure('claim', 'unknown', 'unknown'));
                // A background reply may legitimately exclude this operation from its allowlist.
                if (ordinary && claim.state === 'unavailable') notify(failure('claim', 'denied', 'rejected'));
                if (claim.state !== 'reserved') continue;
                if (!current()) return;
                if (typeof claim.token !== 'string' || !claim.token) {
                    notify(failure('claim', 'format', 'not_sent'));
                    return;
                }
                token = claim.token;
                const result = await handler.run({ index, last, current, diagnose, begin, check, beginRange, finishRange, ordinary,
                    ...(trace && {
                        async report(stage, httpStatus) {
                            if (!started || !current()) return;
                            syncingWorldbook = stage === 'worldbook';
                            // Expose only known stage names, never plugin-supplied text or data.
                            if (ownsScope() && typeof runtimeEvents !== 'undefined' && ['first', 'received', 'parsed', 'invalid', 'network', 'timeout', 'http', 'empty', 'format', 'cancelled', 'save', 'written', 'worldbook', 'unchanged'].includes(stage)) {
                                runtimeEvents.emit('effect', { op: label(op), action: 'progress', state: stage });
                            }
                            // Telemetry is not a grant. A lost progress ACK must not cause a retry or suppress a valid result.
                            await rpc('progress', undefined, { phase: stage, httpStatus }).catch(() => {});
                        },
                        async checkpoint(data) {
                            if (!started || !current()) throw Error('Status checkpoint unavailable');
                            // Independent check() still gates the write if the optional cache is unavailable.
                            await rpc('checkpoint', undefined, { data }).catch(() => {});
                        },
                    }),
                    version: getChatVersion(), schedule, progress, onSettled: fn => { settled = fn; },
                    prepareStatus(data) {
                        if (op !== 'anima.status' || !started || prepared || !current()) throw new Error('Status commit unavailable');
                        prepared = true;
                        const version = getChatVersion();
                        const message = owner.status(data);
                        return { message, canSave: () => !closed && epoch === pageEpoch && !pageSuspended && version === getChatVersion()
                            && owner.matches() && allowed() && effects.get(op) === handler && handler.enabled() };
                    },
                    dispatchTicket() {
                        if (op !== 'anima.status' || issued || !started || !phase || !current()) throw new Error('Status dispatch unavailable');
                        issued = true;
                        return { ...dest, ordinary, version: getChatVersion(), reply, token };
                    } });
                // A handler may catch a lost start ACK. Never turn that into
                // skip/release or infer that the request was free.
                const action = startRequested ? (started && result === true && current() ? 'done' : 'unknown') : result === 'pending' ? 'release' : 'skip';
                closed = true;
                const outcome = await rpc(action);
                // A live listener may have re-enqueued this same operation while
                // it was running. Only a confirmed commit consumes that trigger.
                if (ordinary && action === 'done' && outcome.state === 'done') queued.ops.delete(op);
                if (outcome.state === 'unknown' || (startRequested && outcome.state !== 'done')) warn(op, failure(started ? 'commit' : 'start', 'unknown', 'unknown'));
                else if (detail) notify(detail);
                if (ownsScope() && action === 'release' && !detail) {
                    try { toastr.info(`${label(op)} 暂未执行，请在插件空闲后重试。`); } catch { /* Already settled. */ }
                }
            } catch (error) {
                closed = true;
                if (ownsScope() && typeof runtimeEvents !== 'undefined') runtimeEvents.emit('effect', { op: label(op), action: 'interrupted', state: startRequested ? 'unknown' : 'not_started' });
                console.warn('Background operation stopped');
                // A configuration callback may itself have caused the failure.
                // Never let a second exception leak its details or skip settlement.
                if (phase) {
                    try {
                        if (effects.get(op) !== handler || !handler.enabled()) phase = 'disabled';
                    } catch {
                        phase = 'disabled';
                    }
                }
                const notice = failure(startRequested ? 'dispatch' : 'check', 'failed', startRequested ? 'unknown' : 'not_sent', undefined, error);
                if (token && valid()) await rpc(startRequested ? 'unknown' : 'release').catch(() => {});
                if (startRequested) warn(op, notice);
                else if (valid()) notify(`本页未启动 ${label(op)}。${notice}`);
                if (error === changedReply) return;
            } finally {
                closed = true;
                stopRenewal();
                settled?.();
            }
        }
    } finally {
        processing.delete(last);
        if (chat.at(-1) === last && replyHash() !== reply) scheduleEffects();
        else if (revisit && valid()) scheduleEffects(revisit);
        else if (chat.at(-1) === last && ordinaryTriggers.get(last)?.ops.size && (ordinaryTriggers.get(last) !== queued || valid())) scheduleEffects();
        if (!effectTimer) cachedReply = undefined;
    }
}

// Explicit local commit only. This path has no model callback, claim, begin or dispatch ticket.
export async function recoverAnimaStatus(task, { onFailure } = {}) {
    const ownsScope = captureRuntimeScope();
    let failure;
    const diagnose = (reason, response = undefined, error = undefined) => {
        if (!ownsScope()) return true;
        failure ??= reportRuntimeError({ component: 'tasks', stage: 'recover', reason, outcome: 'unconfirmed', response, error });
        try { onFailure?.(failure); } catch { /* Keep the original recovery result. */ }
        return !!failure;
    };
    const op = 'anima.status';
    const handler = effects.get(op);
    const dest = target();
    const last = chat.at(-1);
    if (!dest || dest.file !== task.file || dest.avatar !== task.avatar || !last || last.is_user || last.is_system || last.extra?.background_draft
        || !handler?.recover || processing.has(last) || isGenerating() || pageSuspended || hasChatSaveConflict()) return false;
    const owner = captureEffectOwner();
    const reply = replyHash();
    const version = getChatVersion();
    const epoch = pageEpoch;
    const headers = { ...getRequestHeaders() };
    const ordinary = !last.extra?.background_id;
    const recoverUntil = task.plugins?.find(p => p.op === op)?.recoverUntil;
    let token, closed = false, prepared = false, completing = false;
    const sameTarget = () => ownsScope() && epoch === pageEpoch && !pageSuspended && !isGenerating() && !hasChatSaveConflict()
        && target()?.avatar === dest.avatar && target()?.file === dest.file && headers['X-CSRF-Token'] === getRequestHeaders()['X-CSRF-Token'];
    const ownsReply = () => sameTarget() && owner.confirmed() && replyHash() === reply;
    const eligible = () => !closed && !completing && effects.get(op) === handler && handler.enabled();
    const current = () => eligible() && ownsReply() && (prepared || version === getChatVersion());
    const rpc = async (action, phase = undefined) => {
        // Losing the handler revokes write access, not ownership of an unused lease.
        if (action === 'unknown') {
            if (!ownsReply() || version !== getChatVersion()) return;
        } else if (!current()) throw Error('Status target changed');
        if (action === 'done') completing = true;
        let response;
        try {
            response = await fetch(endpoint + '/effects', {
                method: 'POST', headers, cache: 'no-store', signal: AbortSignal.timeout(15000),
                body: JSON.stringify({ ...dest, ordinary, version: getChatVersion(), op, action, reply, token, phase, recoverUntil }),
            });
            if (!response.ok) throw Error('Receipt unavailable');
            const data = await response.json();
            if (['check', 'progress'].includes(action) && (data?.state !== 'running' || (data.token !== undefined && data.token !== token))) {
                token = undefined;
                closed = true;
            }
            return data;
        } catch (error) {
            if (action !== 'progress' && action !== 'unknown') diagnose(!response ? 'network' : response.ok ? 'format' : 'http', response, error);
            throw error;
        }
    };
    // Check at wake time too: ownership may be lost and restored while recovery awaits the handler.
    const canResume = queue => !!version && version === getChatVersion() && ownsReply() && queue.owner.confirmed();
    // Only a scheduled queue is pending. Start live triggers on a clean queue
    // rather than letting a different operation revive dormant work.
    const pending = ordinary && ordinaryTriggers.get(last);
    if (pending) {
        pending.ops.delete(op);
        if (effectTimer?.queued !== pending || !pending.ops.size || (pending.canResume && !pending.canResume())) {
            ordinaryTriggers.delete(last);
            if (effectTimer?.queued === pending) clearEffectTimer();
        } else {
            pending.canResume = () => canResume(pending);
        }
    }
    processing.set(last, 'recovery');
    try {
        const result = await rpc('recover');
        if (result?.state === 'running' && typeof result.token === 'string' && result.token) token = result.token;
        if (!token || !result.data || !current()) {
            const refused = ['unavailable', 'stale'].includes(result?.state);
            diagnose(refused || (result?.token && result?.data) ? 'conflict' : 'format');
            return false;
        }
        const ok = await handler.recover({ last, index: chat.length - 1, current, needsValidation: result.needsValidation === true,
            diagnose(input) {
                try { return !closed && diagnose(input.reason); } catch { return false; }
            },
            async check() {
                if ((await rpc('check')).state !== 'running' || !current()) throw Error('Status recovery expired');
            },
            report: stage => rpc('progress', stage).catch(() => {}),
            prepareStatus(data) {
                if (prepared || !current()) throw Error('Status target changed');
                const message = owner.status(data);
                prepared = true;
                return { message, canSave: () => eligible() && sameTarget() && version === getChatVersion() && owner.matches() };
            },
        }, result.data);
        if (ok !== true || !current()) {
            if (!failure) diagnose(ok === true ? 'conflict' : 'storage');
            return false;
        }
        const done = await rpc('done');
        if (done.state !== 'done') diagnose('unknown');
        return done.state === 'done';
    } finally {
        closed = true;
        if (token && !prepared && !completing) await rpc('unknown').catch(() => {});
        processing.delete(last);
        const queued = ordinary && ordinaryTriggers.get(last);
        if (queued) {
            // Guard the queue itself, including a retry timer that has not fired yet.
            queued.canResume = () => canResume(queued);
            if (queued.ops.size && queued.reply === reply && queued.canResume()) {
                scheduleEffects();
            } else {
                ordinaryTriggers.delete(last);
                if (effectTimer?.queued === queued) clearEffectTimer();
            }
        }
    }
}

export function backgroundPending() {
    return Boolean(document.getElementById('background_generation_status'));
}

export function interruptedBackground(id, save = undefined) {
    if (!current || current.id !== id || current.file !== target()?.file || current.avatar !== target()?.avatar) return;
    const { avatar, file, count, date, integrity, promptHash } = current;
    interrupted = { id, last: save?.message ?? chat.at(-1), avatar, file };
    current = undefined;
    stopWatching();
    clock().schedule(watch, 250);
    // Only the active generator can issue a recovery ticket. The caller keeps
    // it on the originating load, independent of watcher restarts.
    if (save) return { ...save, id, count, date, integrity, promptHash };
}

export function finishBackground(id) {
    if (current?.id === id) current = undefined;
    // Returning to a saved swipe can also restore unfinished operations.
    if (chat.at(-1)?.extra?.background_id === id) scheduleEffects();
}

function target() {
    const character = characters[this_chid];
    if (selected_group || !character?.chat || !character.avatar) return;
    return { avatar: character.avatar, file: character.chat };
}

async function request(meta, action = 'status', signal = undefined, headers = getRequestHeaders()) {
    const ownsScope = captureRuntimeScope();
    const timeout = AbortSignal.timeout(15000);
    let response;
    try {
        response = await fetch(endpoint, {
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            method: 'POST', headers, cache: 'no-store', keepalive: action !== 'status',
            body: JSON.stringify({ avatar: meta.avatar, file: meta.file, id: meta.id, action }),
        });
        if (!response.ok) throw new Error(`Background generation: ${response.status}`);
        const data = await response.json();
        if (action === 'status') data.version = response.headers?.get('X-ST-Chat-Version');
        return data;
    } catch (error) {
        if (ownsScope() && action === 'cancel') reportTaskFailure({ stage: 'cancel', response, error });
        throw error;
    }
}

// Capture before asynchronous prompt processing. Hash the original user
// text, not the transformed prompt sent to a particular provider.
export function captureBackgroundTurn(checkChat = undefined) {
    const dest = target();
    const last = chat.at(-1);
    const count = chat.length;
    const date = last?.send_date;
    const text = last?.mes;
    const integrity = chat_metadata.integrity;
    if (!dest || !last?.is_user || !date || !integrity || typeof text !== 'string') return null;
    const binding = scheduling?.statusOnly ? undefined : scheduling;
    const ticket = binding && (binding.preparing = Symbol());
    const epoch = pageEpoch;
    const sameLoad = captureChatSession('load');
    const turn = binding && sha256(JSON.stringify(effectInput(chat, integrity)));
    const ownsPrompt = () => epoch === pageEpoch && !pageSuspended && sameLoad() && target()?.avatar === dest.avatar && target()?.file === dest.file
        && chat[count - 1] === last && last.is_user && last.mes === text && last.send_date === date
        && (!binding || (binding === scheduling && binding.owns() && sha256(JSON.stringify(effectInput(chat.slice(0, count), integrity))) === turn));
    // Progress saves advance the version while the stream is still owned by this tab.
    // Share Generate's guard (including its one-shot attachment ACK). Direct
    // scheduler callers get the same content and acknowledgement checks.
    const confirmed = binding && captureChatSession('confirmed');
    const ownsSession = binding && (checkChat ? () => !!checkChat(undefined, true) : captureChatSession('prompt'));
    return { dest, count, date, text, integrity, ownsPrompt, binding, turn, ownsSession, confirmed, checkChat, ticket };
}

export function beginBackground(type, depth, jsonSchema, signal, turn = captureBackgroundTurn()) {
    if (!turn || type !== 'normal' || depth || jsonSchema
        || main_api === 'koboldhorde' || accountStorage.getItem('background_generation') === 'false') return;
    const { dest, count, date, text, integrity, ownsPrompt } = turn;
    const unchanged = () => ownsPrompt() && chat.length === count && chat_metadata.integrity === integrity;
    if (signal.aborted || !unchanged() || hasChatSaveConflict()
        || (turn.binding && (current || turn.ticket !== turn.binding.preparing || !turn.ownsSession() || !turn.confirmed()))) throw new Error('聊天已变化，请重新生成。');
    if (turn.binding) turn.binding.preparing = undefined;
    const prefix = turn.binding && localMessageKey(chat);
    const meta = { ...dest, version: getChatVersion(), effects: configuredEffects(), id: uuidv4(), date, count, integrity, promptHash: sha256(JSON.stringify(text)),
        name: characters[this_chid].name, api: getGeneratingApi(), model: getGeneratingModel() };
    if (turn.binding) Object.assign(meta, { runtime: 1, turn: turn.turn });
    current = { ...meta, signal };
    const ownsJob = () => current?.id === meta.id && !signal.aborted;
    const ownsInput = () => ownsPrompt() && (!turn.binding || (ownsJob() && localMessageKey(chat.slice(0, count)) === prefix));
    const ownsTurn = () => ownsJob() && unchanged() && (!turn.binding || (turn.confirmed() && localMessageKey(chat) === prefix));
    if (turn.binding && turn.checkChat) {
        turn.checkChat.ownsRuntime = data => JSON.stringify({ ...data, version: meta.version }) === JSON.stringify(meta) && ownsTurn();
    }
    return { id: meta.id, headers: { 'X-ST-Background': encodeURIComponent(JSON.stringify(meta)) }, ownsPrompt: ownsInput,
        detach: () => request(meta, 'detach'), ownsTurn };
}

export function cancelBackground(signal) {
    if (!current || current.signal !== signal) return;
    const ownsScope = captureRuntimeScope();
    void request(current, 'cancel').catch(error => ownsScope() && warnEffect(runtimeErrorFor(error)?.text ?? '无法确认后台任务已停止，请检查网络。'));
    current = undefined;
}

function stopWatching() {
    ++revision;
    watchClock?.cancel();
    polling?.abort();
    polling = undefined;
    document.getElementById('background_generation_status')?.remove();
}

function clock() {
    return watchClock ??= subscribeBackgroundPolling({
        pause: stopWatching,
        resume: watch,
        pageHide() {
            pageEpoch++;
            pageSuspended = true;
            clearEffectTimer();
            cachedReply = undefined;
            if (current) void request(current, 'detach').catch(() => {});
        },
        pageShow() { pageSuspended = false; },
    });
}

function watch() {
    stopWatching();
    if (!clock().active) return;
    scheduleEffects();
    const token = revision;
    const dest = target();
    if (!dest) return;
    polling = new AbortController();
    const start = chat.at(-1);
    if (interrupted && interrupted.last === start && interrupted.avatar === dest.avatar && interrupted.file === dest.file) {
        dest.id = interrupted.id;
    } else {
        interrupted = undefined;
    }
    const binding = scheduling;
    const ownsWatch = binding ? captureReadOwner(binding, getRequestHeaders()) : () => !scheduling;
    function sameChat() {
        if (token !== revision || !watchClock.active || target()?.avatar !== dest.avatar || target()?.file !== dest.file) return false;
        if (ownsWatch()) return true;
        // Keep the generation fence and any unsaved conflict copy until the user reconciles.
        if (panel.isConnected) {
            label.textContent = '会话已变化，后台状态已过期。请保留草稿并重新打开聊天核对。';
            for (const control of panel.querySelectorAll('button')) control.disabled = true;
        }
        return false;
    }
    const panel = document.createElement('div');
    panel.id = 'background_generation_status';
    panel.className = 'flex-container flexFlowColumn';
    const label = document.createElement('span');
    const button = document.createElement('button');
    button.className = 'menu_button menu_button_icon';
    button.type = 'button';
    const preview = document.createElement('div');
    preview.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:6em;overflow:auto';
    panel.append(label, preview, button);
    let failures = 0;
    let idleJob;
    let idleDelay = 15000;
    let warnedInterruption;
    let updating = false;
    async function update(action, failure, id) {
        if (updating || !sameChat() || !panel.isConnected || id !== dest.id) return;
        const ownsScope = captureRuntimeScope();
        updating = true;
        watchClock.cancel();
        // An earlier status read can finish even after abort. It must not
        // reinstate the old job after cancellation (including a lost ACK).
        polling.abort();
        polling = new AbortController();
        try {
            await request(dest, action);
            if (sameChat()) watch();
        } catch (error) {
            if (sameChat()) {
                if (ownsScope()) warnEffect(action === 'cancel' ? runtimeErrorFor(error)?.text ?? failure : failure);
                updating = false;
                if (action === 'cancel') watchClock.schedule(poll, 1500);
            }
        }
    }
    function isIdleStatus(job) {
        return !!job?.version && (job.state === 'none' || job.state === 'saved') && job.version === getChatVersion() && !isGenerating();
    }
    async function poll() {
        if (!sameChat() || updating) return;
        const signal = polling.signal;
        const ownsSession = captureChatSession();
        const ownsScope = captureRuntimeScope();
        const valid = () => !signal.aborted && sameChat() && ownsSession();
        try {
            const headers = binding ? new Headers(getRequestHeaders()) : undefined;
            const query = () => {
                if (!signal.aborted && sameChat()) return request(dest, 'status', signal, headers);
            };
            // A local save or generation can invalidate the last idle result between polls.
            const job = binding ? await scheduleRead(binding, signal, query, isIdleStatus(idleJob)) : await query();
            if (signal.aborted || !sameChat()) return;
            if (!ownsSession()) {
                if (getChatVersion()) watchClock.schedule(watch, 1500);
                return;
            }
            failures = 0;
            // Keep cross-device discovery alive, backing off only while the
            // same idle result still matches the loaded chat version.
            const idle = isIdleStatus(job);
            idleDelay = idle && idleJob?.state === job.state && idleJob.id === job.id && idleJob.version === job.version
                ? Math.min(60000, idleDelay * 2) : 15000;
            idleJob = idle ? job : undefined;
            if (['none', 'cancelled', 'failed', 'saved', 'interrupted'].includes(job.state)) {
                panel.remove();
                if (ownsScope() && job.state === 'failed' && dest.id) warnEffect('后台任务未获得可保存的文本。');
                if (ownsScope() && job.state === 'interrupted' && warnedInterruption !== job.id) {
                    warnedInterruption = job.id;
                    const item = reportRuntimeError({ component: 'generation', stage: 'recover', reason: 'unknown', outcome: 'unknown' });
                    warnEffect(`服务重启时后台任务已中断，未自动重发。${item?.text ?? '请核对现有回复及用量。'}`);
                }
                if (job.state === 'saved' && isGenerating()) {
                    watchClock.schedule(poll, 1500);
                    return;
                }
                await syncRemoteChat(job.version, valid, job);
                if (!sameChat()) return;
                interrupted = undefined;
                delete dest.id;
                watchClock.schedule(poll, idleDelay);
                return;
            }
            dest.id = job.id;
            if (isGenerating() && current?.id === job.id) {
                watchClock.schedule(poll, 4000);
                return;
            }
            preview.textContent = job.preview || '';
            if (!panel.isConnected) document.getElementById('send_form')?.before(panel);
            preview.scrollTop = preview.scrollHeight;
            if (job.state === 'conflict') {
                label.textContent = '后台回复未写入。请在 30 分钟内复制保存，或在原聊天未变化时重试。';
                button.disabled = false;
                const content = document.createElement('textarea');
                content.readOnly = true;
                content.className = 'text_pole';
                content.value = job.text;
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = button.className;
                retry.textContent = '重试保存';
                retry.onclick = () => update('retry', '重试失败', job.id);
                panel.append(content, retry);
                button.textContent = '丢弃后台副本';
                button.onclick = () => update('dismiss', '操作失败', job.id);
                return;
            }
            label.textContent = job.state === 'queued' ? '排队中，尚未发出请求…' : job.state === 'running' ? '正在后台生成，完成后自动加载…' : '正在保存回复…';
            button.textContent = '停止后台生成';
            button.disabled = !['queued', 'running'].includes(job.state);
            button.onclick = () => update('cancel', '停止失败，请检查网络。', job.id);
            watchClock.schedule(poll, 1500);
        } catch {
            idleJob = undefined;
            if (!signal.aborted && sameChat()) watchClock.schedule(poll, ++failures > 5 ? 15000 : 4000);
        }
    }
    void poll();
}

export function initBackgroundGeneration() {
    if (initialized) return;
    initialized = true;
    const checkbox = document.getElementById('background_generation');
    checkbox.checked = accountStorage.getItem('background_generation') !== 'false';
    checkbox.addEventListener('change', () => accountStorage.setItem('background_generation', String(checkbox.checked)));
    eventSource.on(event_types.CHAT_CHANGED, () => {
        cachedReply = undefined;
        watch();
    });
    eventSource.on(event_types.CHAT_LOADED, () => scheduleEffects());
    window.addEventListener('online', watch);
    watch();
}
