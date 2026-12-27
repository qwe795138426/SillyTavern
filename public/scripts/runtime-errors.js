import { isProviderReason, providerReason, readErrorBody } from './util/provider-reason.js';
import { scheduleBackgroundPoll } from './util/background-polling.js';
export { providerReason, readErrorBody };

// Page-local diagnostics. Never render exception fields, stringify inputs or keep responses.
const components = { service: '服务', hosting: '自动状态托管', background: '后台任务', tasks: '任务管理', save: '聊天保存', generation: '生成', plugin: '插件报告' };
const stages = {
    check: '检查', load: '加载', register: '登记', activate: '启动', claim: '认领', start: '开始回执', dispatch: '派发',
    provider: '模型接口', response: '响应', validate: '校验', save: '保存', worldbook: '世界书同步', recover: '恢复',
    list: '查询', cancel: '取消', review: '人工核对', status: '状态', calibration: '状态校准', summary: '总结', retrieval: '检索', database: '向量接口', deletion: '向量删除', commit: '提交',
};
const reasons = {
    save_wait: '等待保存超时，请保留草稿并核对聊天', save_unknown: '上次保存结果未知，请重新打开聊天核对',
    protocol: '页面版本不兼容，请保留草稿并刷新', maintenance: '服务器维护中，请等待维护解除', key: '缺少接口密钥，请检查接口设置', key_format: '密钥含非法字符，请检查接口设置', address: '接口地址含非法字符，请检查接口设置',
    worldbook: '状态已保存，世界书同步未确认，请核对世界书', dependency: '缺少校验库，请检查扩展文件', helper: '等待助手超时，请检查依赖扩展', library: '本地库加载失败，请检查扩展文件',
    missing: '缺少依赖，请检查扩展和服务登记', disabled: '服务已停用，请检查启用状态', denied: '授权被拒绝，请检查服务权限',
    revoked: '授权或登记已失效，请核对服务状态', version: '版本不兼容，请核对依赖版本', conflict: '状态冲突，请核对最新版本',
    limit: '达到运行上限，请检查服务用量', restart: '启动失败次数达上限，请停用后再启用', cycle: '依赖循环，请检查服务配置',
    activation: '启动失败，请检查服务配置', timeout: '等待超时，请核对当前状态', network: '连接异常，请检查网络',
    http: '接口返回错误，请检查请求诊断', format: '响应格式错误，请检查接口配置', empty: '响应为空，请检查接口配置',
    prompt: '提示词为空，请检查校准设置', invalid: '校验失败，请检查输入', storage: '写入未确认，请核对保存状态', unknown: '未收到确认，请检查回执', failed: '操作失败，请检查运行状态',
};
const httpHints = new Map([
    [401, '身份验证失败，请检查登录或接口凭据'], [403, '访问被拒绝，请检查权限'],
    [404, '接口不存在，请检查接口地址'], [408, '请求超时，请核对请求状态'],
    [429, '请求受限，请核对配额和频率'], [500, '服务器内部错误，请检查服务器诊断'],
    [502, '网关响应异常，请检查上游服务'], [503, '服务暂不可用，请检查服务状态'],
    [504, '网关超时，请核对请求状态'], [524, '网关等待上游响应超时'],
]);
const outcomes = { unconfirmed: '结果未知，请核对记录，勿重复提交', not_sent: '尚未派发', rejected: '已拒绝', unknown: '结果不明，可能已计费，请核对用量，勿重复提交', failed: '失败' };
const capacity = 32, mergeMs = 5000;
const history = [];
const listeners = new Set();
const causes = new WeakMap();
const responseOrigins = new WeakMap();
let serial = 0;
const known = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);

/**
 * Preserve the non-streaming JSON rejection without trusting the local body as provider evidence.
 * @param {Response} response This operation's failed response
 * @param {AbortSignal} signal Owner cancellation
 * @returns {Promise<any>} Original parsed error, or a JSON parse rejection
 */
export async function readGenerationError(response, signal) {
    const body = await readErrorBody(response.body, signal, { propagate: true });
    signal?.throwIfAborted();
    return JSON.parse(body ?? '');
}

/**
 * Let Generate own the failed stream handshake, or notify a standalone caller.
 * @param {Response} response Failed response, before the SSE reader starts
 * @param {AbortSignal} signal Caller cancellation
 * @param {{onResponse?:Function}} options Operation callbacks
 * @param {Function} ownsScope Original page scope
 * @param {string} title Existing adapter title
 * @returns {Promise<string>} Bounded text for the legacy programmatic exception only
 */
export async function readStreamFailure(response, signal, options, ownsScope, title) {
    let delivered = false;
    try {
        if (typeof options.onResponse === 'function') {
            options.onResponse(response);
            delivered = true;
        }
    } catch { /* Use the standalone fallback, preserving the original rejection. */ }
    let text, error;
    try {
        text = await readErrorBody(response.body, signal, { propagate: true });
        signal?.throwIfAborted();
    } catch (cause) {
        error = cause;
        throw cause;
    } finally {
        if (!signal?.aborted && !delivered && ownsScope()) {
            const item = reportRuntimeError({ component: 'generation', stage: 'response', reason: 'http', outcome: 'unknown', response, error });
            try { if (item) toastr.error(item.text, title); } catch { /* Preserve the original rejection. */ }
        }
    }
    return text ?? '';
}

/**
 * Keep the adapter's original rejection, but give the owning processor only safe text.
 * @param {Function} streamData Adapter iterator factory
 * @param {Response} response Established stream
 * @param {AbortSignal} signal Owner cancellation
 * @param {{onChatFailure?:Function}} options Operation callbacks
 * @param {Function} ownsScope Original page scope
 * @param {string} title Existing adapter title
 * @returns {Function} Stream factory
 */
export function observeGenerationStream(streamData, response, signal, options, ownsScope, title) {
    return async function* () {
        let provider;
        try {
            yield* streamData(value => { provider = value; });
        } catch (error) {
            if (!signal?.aborted && ownsScope()) {
                const item = reportRuntimeError({ component: 'generation', stage: 'response', outcome: 'unknown',
                    reason: error instanceof SyntaxError ? 'format' : 'failed', response, error, provider });
                try {
                    if (item && options.onChatFailure) options.onChatFailure(item.text);
                    else if (item) toastr.error(item.text, title);
                } catch { /* Preserve the stream rejection. */ }
            }
            throw error;
        }
    };
}

// Never shorten a valid server deadline to fit a browser timer.
function retrySeconds(header, allowZero = false) {
    if (!header) return;
    if (/^\d+$/.test(header)) {
        const seconds = Number(header);
        if (!Number.isSafeInteger(seconds)) return Infinity;
        return seconds || allowZero ? seconds : undefined;
    }
    const date = new Date(header);
    if (date.toUTCString() !== header) return;
    const seconds = Math.ceil((date.getTime() - Date.now()) / 1000);
    return seconds > 0 ? seconds : undefined;
}

function animaStatusReason(status, header) {
    if (header('X-ST-Provider-Status') !== String(status)) return;
    const encoded = header('X-ST-Provider-Error');
    if (!encoded || encoded.length > 1024) return;
    try {
        // Require exactly the host projection, not a nested provider body or caller fields.
        const provider = providerReason(JSON.parse(decodeURIComponent(encoded)));
        if (provider && encoded === encodeURIComponent(JSON.stringify({ message: provider.message, code: provider.code }))) return provider;
    } catch { /* Invalid evidence leaves the original HTTP diagnosis intact. */ }
}

// The bridge accepts a native Fetch or XHR response, not caller-supplied status codes or IDs.
function metadata(response, plugin, vertex, list = false, generation = false, animaStatus = false) {
    if (!response) return {};
    try {
        const xhr = typeof XMLHttpRequest !== 'undefined' && response instanceof XMLHttpRequest;
        const prototype = xhr ? XMLHttpRequest.prototype : Response.prototype;
        const read = key => Object.getOwnPropertyDescriptor(prototype, key).get.call(response);
        const url = read(xhr ? 'responseURL' : 'url');
        const local = url && new URL(url).origin === globalThis.location?.origin;
        if (plugin && !local) return {};
        const status = read('status');
        const id = xhr ? prototype.getResponseHeader.call(response, 'X-ST-Request-Id') : Headers.prototype.get.call(read('headers'), 'X-ST-Request-Id');
        const requestId = local && /^[a-f0-9]{8}-[a-f0-9]{3}$/.test(id) ? id : undefined;
        const result = { status: status >= 100 && status <= 599 ? status : undefined, requestId };
        if (animaStatus && local && status >= 400 && status <= 599 && url === `${globalThis.location.origin}/api/plugins/anima-rag/proxy/status`) {
            const header = name => xhr ? prototype.getResponseHeader.call(response, name) : Headers.prototype.get.call(read('headers'), name);
            result.provider = animaStatusReason(status, header);
            if (result.provider) result.upstreamStatus = status;
        }
        if (list && local && !xhr && status >= 400) {
            result.wait = retrySeconds(Headers.prototype.get.call(read('headers'), 'Retry-After'));
        }
        if (generation && local && !xhr) {
            const header = name => Headers.prototype.get.call(read('headers'), name);
            const upstream = header('X-ST-Provider-Status');
            if (/^[245]\d{2}$/.test(upstream)) {
                result.upstreamStatus = Number(upstream);
                const encoded = header('X-ST-Provider-Error');
                if (encoded && encoded.length <= 1024) {
                    try { result.provider = providerReason(JSON.parse(decodeURIComponent(encoded))); } catch { /* Invalid evidence. */ }
                }
            }
            result.localFailure = upstream === 'local';
        }
        if ((generation || vertex) && local && !xhr) {
            const header = name => Headers.prototype.get.call(read('headers'), name);
            const upstream = header('X-SillyTavern-Vertex-Status');
            if (vertex && status >= 400 && /^[45]\d{2}$/.test(upstream)) result.upstreamStatus = Number(upstream);
            if ((result.upstreamStatus ?? status) === 429) {
                const delay = retrySeconds(header('Retry-After'), true);
                if (Number.isSafeInteger(delay)) result.retry = delay;
            }
        }
        return result;
    } catch {
        return {};
    }
}

// These chat routes can fail after replacing the file. Only documented
// pre-write rejections may release the unknown-save barrier.
/** @param {number} status HTTP status observed by the save owner */
export function saveFailureOutcome(status) {
    return [400, 401, 403, 409, 413].includes(status) ? 'rejected' : 'unconfirmed';
}

const listReads = new WeakMap();
const listPlans = new WeakMap();
const backoff = [10, 20, 40];
const maxTimerSeconds = Math.floor(0x7fffffff / 1000);
const transientStatus = new Set([408, 429, 500, 502, 503, 504, 524]);
const subjects = { status: '状态接口', summary: '总结接口', list: '任务列表', cancel: '取消任务', review: '人工核对', recover: '恢复', start: '开始回执', claim: '认领', commit: '提交' };

function describe({ component, stage, reason, outcome, status, upstreamStatus, id, provider }, read, wait) {
    if (provider) {
        const { message, code, explanation } = provider;
        const label = `上游：${message ?? explanation}`;
        const text = `${label}。${['unknown', 'unconfirmed'].includes(outcome) ? '勿重复提交。' : ''}#${id}`;
        const hint = [label, code && `业务码：${code}`, message && message !== explanation && explanation].filter(Boolean).join(' · ');
        return { text, hint, result: outcomes[outcome], suggestion: '不自动重发' };
    }
    const code = upstreamStatus ?? status;
    const subject = component === 'save' || component === 'generation' ? components[component]
        : subjects[stage] ?? (component === 'plugin' ? stages[stage] : components[component]);
    const hint = reason === 'http' && !(component === 'generation' && stage === 'response' && outcome === 'unknown') && httpHints.get(code) || reasons[reason];
    const cause = reason === 'worldbook' ? '状态已保存，世界书同步未确认' : hint.split('，')[0];
    const prefix = [component === 'plugin' && !['status', 'summary'].includes(stage) && components.plugin, subject, code && code >= 400 && `HTTP ${code}`, cause].filter(Boolean).join(' ');
    let result = component === 'save' && outcome === 'not_sent' ? '本次写入未发送' : outcomes[outcome];
    let advice = outcome === 'unknown' ? '可能已计费，勿重复提交' : outcome === 'unconfirmed' ? '结果未知，勿重复提交'
        : outcome === 'failed' ? hint.split('，')[1] : [result, hint.split('，')[1]].filter(Boolean).join('，');
    if (component === 'save' && reason === 'timeout' && ['not_sent', 'unconfirmed'].includes(outcome)) {
        if (outcome === 'unconfirmed') result = '已提交聊天保存，' + result;
        advice = outcome === 'not_sent' ? '本次尚未写入，请保留草稿' : '已提交，结果未知，勿重复提交，请核对聊天';
    }
    if (component === 'generation' && outcome === 'not_sent' && ['save_wait', 'save_unknown'].includes(reason)) {
        advice = '未发送生成请求，请核对聊天，勿重复发送';
    }
    let delayMs, retain = false;
    if (read) {
        retain = reason === 'network' || reason === 'timeout' || (reason === 'http' && transientStatus.has(status));
        if (retain && read.retries < backoff.length) {
            const seconds = Math.max(backoff[read.retries], wait ?? 0);
            if (seconds <= maxTimerSeconds) delayMs = seconds * 1000;
        }
        advice = status === 401 || status === 403 ? '请检查登录和权限' : wait ? '请稍后手动刷新' : '请手动刷新';
    }
    const text = [prefix, advice].filter(Boolean).join('，') + `。#${id}`;
    const suggestion = delayMs ? `建议至少等待 ${delayMs / 1000} 秒后重查` : read ? advice : '不自动重发';
    return { text, hint, result, suggestion, delayMs, retain, prefix };
}

function notify() {
    for (const update of listeners) {
        try { update(); } catch { /* A detached panel must not interrupt the original operation. */ }
    }
}

function record(input, plugin, read = undefined) {
    try {
        const component = plugin ? 'plugin' : input.component;
        const { stage } = input;
        let { reason, outcome } = input;
        if (!known(components, component) || !known(stages, stage) || !known(reasons, reason) || !known(outcomes, outcome)) return;
        if (reason === 'restart' && component !== 'service' && component !== 'hosting') return;
        if (outcome === 'unknown' && (component === 'save' || component === 'tasks' || stage === 'deletion')) outcome = 'unconfirmed';
        const error = !plugin && input.error;
        const previous = !read && runtimeErrorFor(error);
        // One exception object can be shared by independent failed transports.
        if (previous && (!input.response || component !== 'generation' || stage !== 'response' || responseOrigins.get(input.response) === previous.id)) return previous;
        const chatCompletion = !plugin && component === 'generation' && input.chatCompletion === true;
        const vertex = !plugin && component === 'generation' && input.vertex === true;
        const generation = component === 'generation' && stage === 'response' && !read;
        const animaStatus = plugin && stage === 'status' && reason === 'http' && outcome === 'unknown';
        const { status, requestId, upstreamStatus, wait, retry, provider: confirmed, localFailure } = metadata(input.response, plugin, vertex, !!read, generation, animaStatus);
        // The guard recognizes local refusal codes in 409/503 JSON. A forwarded
        // provider body with the same fields cannot establish a local refusal.
        if (upstreamStatus >= 400 && (reason === 'maintenance' || reason === 'protocol')) {
            reason = 'http';
            outcome = 'unknown';
        }
        let provider = animaStatus ? confirmed : undefined;
        if (generation && status && !localFailure && outcome === 'unknown' && (reason === 'failed' || reason === 'unknown' || reason === 'http' && status >= 400)) {
            provider = confirmed;
            // Only the legacy Vertex proxy forwarded a failed body verbatim with a trusted status.
            // Other local HTTP errors (including Express status phrases) are not supplier replies.
            if ((status >= 200 && status < 300 && !upstreamStatus) || (vertex && status >= 400 && upstreamStatus >= 400)) {
                const evidence = input.provider;
                if (isProviderReason(evidence)) provider ??= evidence;
            }
        }
        const time = Date.now();
        const index = read ? -1 : history.findIndex(item => !item.action && item.vertex === vertex && time - item.time < mergeMs && item.component === component && item.stage === stage
            && (!generation || requestId || input.response && responseOrigins.get(input.response) === item.id)
            && item.provider?.message === provider?.message && item.provider?.code === provider?.code && item.retry === retry
            && item.reason === reason && item.outcome === outcome && item.status === status && item.upstreamStatus === upstreamStatus && item.requestId === requestId);
        const match = history[index];
        const id = match?.id ?? `E${++serial}`;
        const fields = { id, time, count: (match?.count ?? 0) + 1, component, stage, reason, outcome, status, requestId, upstreamStatus, vertex, ...(provider && { provider }), ...(retry !== undefined && { retry }) };
        const { text, hint, result, suggestion, delayMs, retain, prefix } = describe(fields, read, wait);
        const detail = [components[component], stages[stage], status && `HTTP ${status}`, upstreamStatus && `${vertex ? 'Vertex AI' : '上游'} HTTP ${upstreamStatus}`, requestId && `#${requestId}`,
            hint, generation && !provider && outcome === 'unknown' && '未取得可核实的上游原因',
            retry !== undefined && `Retry-After：${retry} 秒`, result, `任务管理 #${id}`, suggestion].filter(Boolean).join(' · ');
        const item = Object.freeze({ ...fields, text, detail, suggestion, ...(read && { action: 'pending', retries: read.retries, pauses: 0 }) });
        if (generation && input.response && typeof input.response === 'object') responseOrigins.set(input.response, item.id);
        if (read) Object.assign(read, { item, delayMs, retain, prefix });
        if (match) history.splice(index, 1);
        history.unshift(item);
        if (history.length > capacity) history.pop();
        if (error && typeof error === 'object') {
            causes.set(error, { id, chatCompletion });
        }
        notify();
        return item;
    } catch {
        // Hostile getters and revoked proxies are not diagnostic evidence.
        return undefined;
    }
}

/** @param {{component:string, stage:string, reason:string, outcome:string, response?:Response, vertex?:boolean, chatCompletion?:boolean, provider?:object, error?:unknown}} input Host evidence */
export function reportRuntimeError(input) {
    return record(input, false);
}

// Quiet text completions keep the same programmatic error, including after a scope change.
const textNotices = new WeakSet();

/** @param {unknown} error Original rejection handled by Generate */
export function markTextGenerationNotice(error) {
    if (error && typeof error === 'object') textNotices.add(error);
}

/** @param {unknown} error Original rejection caught by a command */
export function hasTextGenerationNotice(error) {
    return textNotices.has(error);
}

/**
 * Retain exception ownership without putting a late response into another session's history.
 * @param {unknown} error Chat Completion rejection
 */
export function suppressChatCompletionNotice(error) {
    if (error && typeof error === 'object') causes.set(error, { chatCompletion: true });
}

/**
 * The adapter or its Generate owner handles this exception even if history has rotated.
 * @param {unknown} error Original rejection
 * @returns {boolean} Whether Chat Completion owns the notice
 */
export function hasChatCompletionNotice(error) {
    return causes.get(error)?.chatCompletion === true;
}

/**
 * Look up a host failure without inspecting the rejection or creating another report.
 * @param {unknown} error Original exception
 * @returns {object|undefined} Current diagnostic if still available
 */
export function runtimeErrorFor(error) {
    const id = causes.get(error)?.id;
    return id && history.find(item => item.id === id);
}

/** @returns {ReadonlyArray<object>} Newest first. */
export function recentRuntimeErrors() {
    return history.slice();
}

/** @param {() => void} update Panel renderer */
export function subscribeRuntimeErrors(update) {
    listeners.add(update);
    return () => listeners.delete(update);
}

export const runtimeErrors = Object.freeze({ report: input => record(input, true)?.text });

// The bus deliberately replaces exceptions. Join only this page's task-list calls by bus ID.
const taskFailures = new Map();
const scopeListeners = new Set();
let scopeGeneration = 0;

/** @returns {() => boolean} Whether a pending operation still owns this page’s diagnostics. */
export function captureRuntimeScope() {
    const generation = scopeGeneration;
    return () => generation === scopeGeneration;
}

/** @param {Function} reset Invalidate open and closed task views on a host session change. */
export function subscribeRuntimeScope(reset) {
    scopeListeners.add(reset);
    return () => scopeListeners.delete(reset);
}

/** @param {{denied?:boolean, keep?:object}} [options] Only the current refusal belongs to the new boundary. */
export function invalidateRuntimeScope({ denied = false, keep } = {}) {
    const refusal = denied && keep && history.includes(keep) ? keep : undefined;
    scopeGeneration++;
    history.length = 0;
    taskFailures.clear();
    if (refusal) history.push(refusal);
    for (const reset of scopeListeners) {
        try { reset(denied, refusal); } catch { /* A detached view must not block a chat load. */ }
    }
    notify();
}

const actions = { scheduled: '已安排重查', executed: '已发起重查', paused: '重查已暂停', stopped: '重查已停止', recovered: '任务列表已更新' };

const listPath = '/api/background-generation/tasks';

// The bus defers handlers. A retry may have lost its original owner between
// the panel's deadline check and this scheduler admission.
export function assertTaskReadActive(page, callerSignal) {
    const read = listReads.get(callerSignal);
    if (read?.previous && !read.previous.ready(page, read.getRequestHeaders, read.bus)) throw Error('Inactive task read');
}

// Only the list transport can bind evidence to a read. Neither reports nor bus
// payloads receive the private signal created by the request owner.
/**
 * @param {number} page Task page
 * @param {HeadersInit} headers Host request headers
 * @param {{signal:AbortSignal, id?:number, callerSignal?:AbortSignal, ownsRead?:() => boolean}} context Bus or direct request
 * @returns {Promise<object>} Validated task list
 */
export async function fetchTaskList(page, headers, { signal, id, callerSignal, ownsRead }) {
    if (!Number.isSafeInteger(page) || page < 0) throw new Error('Invalid page');
    const ownsScope = captureRuntimeScope();
    const read = listReads.get(callerSignal);
    if (read) read.ownsRead = ownsRead;
    const options = { method: 'POST', headers: new Headers(headers), signal, cache: 'no-store', body: JSON.stringify({ action: 'list', page }) };
    let response;
    function failure(error, reason) {
        if (!ownsScope() || (ownsRead && !ownsRead())) return;
        const owner = !response || localListResponse(response) ? read : undefined;
        const item = record({ component: 'tasks', stage: 'list', reason, outcome: 'failed', response, error }, false, owner);
        if (item && Number.isSafeInteger(id)) {
            taskFailures.set(id, item.id);
            if (taskFailures.size > capacity) taskFailures.delete(taskFailures.keys().next().value);
        }
    }
    function timeout() {
        if (!callerSignal?.aborted && (id ? signal.reason?.code === 'TIMEOUT' : signal.reason?.name === 'TimeoutError')) failure(signal.reason, 'timeout');
    }
    signal.throwIfAborted();
    signal.addEventListener('abort', timeout, { once: true });
    try {
        assertTaskReadActive(page, callerSignal);
        const pending = fetch(listPath, options);
        read?.previous?.execute();
        response = await pending;
        if (!response.ok) throw new Error('Task list unavailable');
        const result = await response.json();
        if (!Array.isArray(result?.tasks)) throw Error('Invalid task list');
        if (read && !localListResponse(response)) throw Error('Unexpected task list origin');
        if (read) read.valid = true;
        return result;
    } catch (error) {
        if (!signal.aborted) {
            const { status } = metadata(response, false, false);
            const reason = response ? status < 400 ? 'format' : status === 409 ? 'conflict' : 'http' : error instanceof TypeError ? 'network' : 'failed';
            failure(error, reason);
        }
        throw error;
    } finally {
        signal.removeEventListener('abort', timeout);
    }
}

function localListResponse(response) {
    try {
        const url = Object.getOwnPropertyDescriptor(Response.prototype, 'url').get.call(response);
        return url === new URL(listPath, globalThis.location.origin).href;
    } catch { return false; }
}

/**
 * One actual list request. A retry is another read of this same page, never
 * a callback supplied by a diagnostic reporter or a replay of panel controls.
 * @param {number} page Task page
 * @param {Function} getRequestHeaders Host headers
 * @param {AbortSignal} signal Owner cancellation
 * @param {object} [bus] Built-in page bus
 * @param {object} [plan] Prior scheduled read in this view
 * @returns {Promise<object>} {result, confirm?}, {error, plan?} or {} if cancelled
 */
export async function requestTaskList(page, getRequestHeaders, signal, bus, plan) {
    const previous = listPlans.get(plan);
    if (plan && !previous?.ready(page, getRequestHeaders, bus)) return {};
    const callerSignal = AbortSignal.any(previous ? [signal, previous.signal] : [signal]);
    if (callerSignal.aborted) return {};
    if (previous) {
        listPlans.delete(plan);
        callerSignal.addEventListener('abort', plan.stop, { once: true });
    }
    const read = { page, getRequestHeaders, bus, signal: callerSignal, previous, retries: previous?.retries ?? 0 };
    listReads.set(callerSignal, read);
    try {
        let result;
        if (bus) {
            const { pageBus } = await import('./util/runtime-bus.js');
            if (bus !== pageBus.api) throw Error('Invalid task bus');
            result = await bus.call('st.server', 'tasks', { page }, { signal: callerSignal });
        } else {
            const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(15000)]);
            result = await fetchTaskList(page, getRequestHeaders(), { signal, callerSignal });
        }
        if (callerSignal.aborted) return {};
        if (!read.valid) throw Error('Unverified task list');
        const confirm = previous ? () => !callerSignal.aborted && previous.confirm() : undefined;
        return { result, confirm };
    } catch (error) {
        if (callerSignal.aborted) return {};
        if (!read.item) return { error };
        return { error, plan: listPlan(read) };
    } finally {
        listReads.delete(callerSignal);
    }
}

function listPlan({ item, delayMs, retain, prefix, signal, page, getRequestHeaders, bus, ownsRead }) {
    const lifetime = new AbortController();
    let current = item, deadline, clock, due = false, stale = false;
    function update(state, wait) {
        if (['recovered', 'stopped'].includes(current.action)) return;
        const retries = current.retries + Number(state === 'executed');
        const pauses = current.pauses + Number(state === 'paused');
        const label = state === 'scheduled' ? `${Math.ceil(wait / 1000)} 秒后重查` : actions[state];
        const text = state === 'stopped' ? item.text : `${prefix}，${label}。#${item.id}`;
        const detail = `${item.detail} · 实际：${stale ? '已标旧并禁用操作，' : ''}${actions[state]}（已重查 ${retries} 次，暂停 ${pauses} 次）`;
        const index = history.indexOf(current);
        current = Object.freeze({ ...item, action: state, retries, pauses, stale, text, detail });
        if (index >= 0) {
            history[index] = current;
            notify();
        }
        return current;
    }
    function stop() {
        if (current.action === 'scheduled') clock.cancel();
        const stopped = update('stopped');
        if (stopped) lifetime.abort();
        return stopped;
    }
    signal.addEventListener('abort', stop, { once: true });
    const plan = Object.freeze({
        item, delayMs, retain, stop,
        markStale() {
            if (retain && current.action === 'pending') stale = true;
        },
        pause() {
            if (current.action !== 'scheduled') return;
            clock.cancel();
            due = false;
            return update('paused');
        },
        schedule(timer, refresh) {
            if (!delayMs || !['pending', 'paused'].includes(current.action) || typeof refresh !== 'function' || signal.aborted) return;
            const now = performance.now();
            const wait = deadline === undefined ? delayMs : Math.max(0, deadline - now);
            if (!scheduleBackgroundPoll(timer, () => {
                due = true;
                refresh();
            }, wait)) return;
            clock = timer;
            deadline ??= now + delayMs;
            return update('scheduled', wait);
        },
    });
    listPlans.set(plan, {
        signal: lifetime.signal, retries: item.retries + 1,
        ready: (target, headers, transport) => target === page && headers === getRequestHeaders && transport === bus
            && (!ownsRead || ownsRead()) && current.action === 'scheduled' && due && !signal.aborted && performance.now() >= deadline && clock.active,
        execute: () => update('executed'),
        confirm: () => current.action === 'executed' && update('recovered'),
    });
    return plan;
}

/** @param {{stage:string, error:unknown, response?:Response}} evidence Diagnostic only; never authorizes a read. */
export function reportTaskFailure(evidence) {
    try {
        const { stage, error, response } = evidence;
        if (stage === 'list' && error?.code === 'HANDLER_FAILED') {
            const recorded = taskFailures.get(error.id);
            const previous = recorded && history.find(item => item.id === recorded);
            if (previous) return previous;
        }
        if (!response && (error?.name === 'AbortError' || error?.code === 'CANCELLED')) return;
        const { status } = metadata(response, false, false);
        const reason = response ? status < 400 ? 'format' : status === 409 ? 'conflict' : 'http'
            : error?.name === 'TimeoutError' || error?.code === 'TIMEOUT' ? 'timeout' : error?.code === 'HANDLER_FAILED' ? 'failed' : 'network';
        const outcome = stage === 'list' ? 'failed' : reason === 'conflict' ? 'rejected' : 'unconfirmed';
        return record({ component: 'tasks', stage, reason, outcome, response, error }, false);
    } catch {
        return undefined;
    }
}
