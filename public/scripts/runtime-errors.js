// Page-local diagnostics. Never render exception fields, stringify inputs or keep responses.
const components = { service: '服务', hosting: '自动状态托管', background: '后台任务', tasks: '任务管理', save: '聊天保存', generation: '生成', plugin: '插件报告' };
const stages = {
    check: '检查', load: '加载', register: '登记', activate: '启动', claim: '认领', start: '开始回执', dispatch: '派发',
    provider: '模型接口', response: '响应', validate: '校验', save: '保存', worldbook: '世界书同步', recover: '恢复',
    list: '查询', cancel: '取消', review: '人工核对', status: '状态', calibration: '状态校准', summary: '总结', retrieval: '检索', database: '向量接口', deletion: '向量删除', commit: '提交',
};
const reasons = {
    protocol: '页面版本不兼容，请保留草稿并刷新', maintenance: '服务器维护中，请等待维护解除', key: '缺少接口密钥，请检查接口设置', key_format: '密钥含非法字符，请检查接口设置', address: '接口地址含非法字符，请检查接口设置',
    worldbook: '状态已保存，世界书同步未确认，请核对世界书', dependency: '缺少校验库，请检查扩展文件', helper: '等待助手超时，请检查依赖扩展', library: '本地库加载失败，请检查扩展文件',
    missing: '缺少依赖，请检查扩展和服务登记', disabled: '服务已停用，请检查启用状态', denied: '授权被拒绝，请检查服务权限',
    revoked: '授权或登记已失效，请核对服务状态', version: '版本不兼容，请核对依赖版本', conflict: '状态冲突，请核对最新版本',
    limit: '达到运行上限，请检查服务用量', restart: '启动失败次数达上限，请停用后再启用', cycle: '依赖循环，请检查服务配置',
    activation: '启动失败，请检查服务配置', timeout: '等待超时，请核对当前状态', network: '连接异常，请检查网络',
    http: '接口返回错误，请检查请求诊断', format: '响应格式错误，请检查接口配置', empty: '响应为空，请检查接口配置',
    prompt: '提示词为空，请检查校准设置', invalid: '校验失败，请检查输入', storage: '写入未确认，请核对保存状态', unknown: '未收到确认，请检查回执', failed: '操作失败，请检查运行状态',
};
const httpHints = new Map([[404, '接口不存在，请检查接口地址'], [429, '请求受限，请核对配额和频率'], [524, '网关等待上游响应超时']]);
const outcomes = { unconfirmed: '结果未知，请核对记录，勿重复提交', not_sent: '尚未派发', rejected: '已拒绝', unknown: '结果不明，可能已计费，请核对用量，勿重复提交', failed: '失败' };
const capacity = 32, mergeMs = 5000;
const history = [];
const listeners = new Set();
const causes = new WeakMap();
let serial = 0;
const known = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);

// The bridge accepts a native Fetch or XHR response, not caller-supplied status codes or IDs.
function metadata(response, plugin, vertex) {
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
        if (vertex && local && !xhr && status >= 400) {
            const header = name => Headers.prototype.get.call(read('headers'), name);
            const upstream = header('X-SillyTavern-Vertex-Status');
            if (/^[45]\d{2}$/.test(upstream)) result.upstreamStatus = Number(upstream);
            if ((result.upstreamStatus ?? status) === 429) {
                const retry = header('Retry-After');
                const date = new Date(retry);
                const delay = /^\d+$/.test(retry) ? Number(retry)
                    : date.toUTCString() === retry ? Math.ceil((date.getTime() - Date.now()) / 1000) : 0;
                const hint = Number.isSafeInteger(delay) && delay > 0 ? '建议至少等待 ' + delay + ' 秒。' : '请稍后再试或检查项目配额。';
                result.rateLimit = 'Vertex AI 限流或配额不足（429）。' + hint + '已停止本次生成，未自动重发。';
            }
        }
        return result;
    } catch {
        return {};
    }
}

function record(input, plugin) {
    try {
        const component = plugin ? 'plugin' : input.component;
        const { stage } = input;
        let { reason, outcome } = input;
        if (!known(components, component) || !known(stages, stage) || !known(reasons, reason) || !known(outcomes, outcome)) return;
        if (reason === 'restart' && component !== 'service' && component !== 'hosting') return;
        const error = !plugin && input.error;
        const previousId = causes.get(error)?.id;
        const previous = previousId && history.find(item => item.id === previousId);
        if (previous) return previous;
        const vertex = !plugin && component === 'generation' && input.vertex === true;
        const { status, requestId, upstreamStatus, rateLimit } = metadata(input.response, plugin, vertex);
        // The guard recognizes local refusal codes in 409/503 JSON. A forwarded
        // Vertex body with the same fields cannot establish a local refusal.
        if (upstreamStatus && (reason === 'maintenance' || reason === 'protocol')) {
            reason = 'http';
            outcome = 'unknown';
        }
        const time = Date.now();
        const index = history.findIndex(item => time - item.time < mergeMs && item.component === component && item.stage === stage
            && item.reason === reason && item.outcome === outcome && item.status === status && item.upstreamStatus === upstreamStatus && item.requestId === requestId);
        const match = history[index];
        const id = match?.id ?? `E${++serial}`;
        const result = component === 'save' && outcome === 'not_sent' ? '本次写入未发送' : outcomes[outcome];
        const text = [components[component], stages[stage], status && `HTTP ${status}`, upstreamStatus && `Vertex AI HTTP ${upstreamStatus}`, requestId && `#${requestId}`,
            (reason === 'http' && (rateLimit || httpHints.get(upstreamStatus ?? status))) || reasons[reason], result, `任务管理 #${id}`].filter(Boolean).join(' · ');
        const item = Object.freeze({ id, text, time, count: (match?.count ?? 0) + 1, component, stage, reason, outcome, status, requestId, upstreamStatus });
        if (match) history.splice(index, 1);
        history.unshift(item);
        if (history.length > capacity) history.pop();
        if (error && typeof error === 'object') {
            causes.set(error, { id, chatCompletion: component === 'generation' && input.chatCompletion === true });
        }
        for (const update of listeners) {
            try { update(); } catch { /* A detached panel must not interrupt the original operation. */ }
        }
        return item;
    } catch {
        // Hostile getters and revoked proxies are not diagnostic evidence.
        return undefined;
    }
}

/** @param {{component:string, stage:string, reason:string, outcome:string, response?:Response, vertex?:boolean, chatCompletion?:boolean, error?:unknown}} input Host evidence */
export function reportRuntimeError(input) {
    return record(input, false);
}

/**
 * The adapter or its Generate owner handles this exception even if history has rotated.
 * @param {unknown} error Original rejection
 * @returns {boolean} Whether Chat Completion owns the notice
 */
export function hasChatCompletionNotice(error) {
    return causes.get(error)?.chatCompletion === true;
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

/** @param {{stage:string, error:unknown, response?:Response, callId?:number}} evidence Task request evidence */
export function reportTaskFailure({ stage, error, response, callId }) {
    try {
        if (stage === 'list' && !callId && error?.code === 'HANDLER_FAILED') {
            const recorded = taskFailures.get(error.id);
            const previous = recorded && history.find(item => item.id === recorded);
            if (previous) return previous;
        }
        const reason = response ? response.ok ? 'format' : response.status === 409 ? 'conflict' : 'http'
            : error?.code === 'TIMEOUT' || error?.name === 'TimeoutError' ? 'timeout' : error?.code === 'HANDLER_FAILED' ? 'failed' : 'network';
        const outcome = stage === 'list' ? 'failed' : reason === 'conflict' ? 'rejected' : 'unconfirmed';
        const item = reportRuntimeError({ component: 'tasks', stage, reason, outcome, response, error });
        if (item && callId) {
            taskFailures.set(callId, item.id);
            if (taskFailures.size > capacity) taskFailures.delete(taskFailures.keys().next().value);
        }
        return item;
    } catch {
        return undefined;
    }
}
