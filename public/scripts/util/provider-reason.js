// Shared by the proxy and the page. Only whole, known phrases and business
// codes may cross into diagnostics. HTTP numbers are not business codes.
const phrases = new Map();
const codes = new Map();
const recognized = new WeakSet();
function register(explanation, messages, identifiers) {
    for (const message of messages.split('|')) phrases.set(message, explanation);
    for (const code of identifiers.split('|')) codes.set(code, explanation);
}
register('余额不足', '余额不足|账户余额不足|账号余额不足|用户余额不足|余额不足，请充值|您的余额不足|可用余额不足|insufficient balance|insufficient account balance|insufficient funds|insufficient credits|your balance is insufficient|your credit balance is too low to access the anthropic api', 'insufficient_balance|balance_not_enough|insufficient_funds|insufficient_credits|balance_insufficient|credit_balance_too_low');
register('身份验证失败', '鉴权失败|身份验证失败|密钥无效|无效的令牌|无效的密钥|api 密钥无效|api key 无效|invalid api key|incorrect api key|authentication failed|unauthorized|invalid token', 'invalid_api_key|incorrect_api_key|authentication_error|authentication_failed|unauthenticated|invalid_token|api_key_invalid');
register('权限不足', '权限不足|无权访问|访问被拒绝|permission denied|access denied|forbidden', 'permission_denied|permission_error|access_denied');
register('配额不足', '配额不足|额度不足|可用额度不足|配额已用尽|额度已用尽|超出配额|insufficient quota|quota exceeded|quota exhausted|you exceeded your current quota, please check your plan and billing details', 'insufficient_quota|insufficient_user_quota|quota_exceeded|quota_exhausted|billing_hard_limit_reached');
register('请求过于频繁', '请求过于频繁|请求频率过高|请求过于频繁，请稍后再试|too many requests|rate limit exceeded|rate limit reached|rate limited', 'rate_limit_exceeded|rate_limit_error|rate_limit_reached|too_many_requests|requests_limit_exceeded');
register('模型不存在', '模型不存在|找不到模型|未找到模型|model not found|model does not exist|the model does not exist', 'model_not_found|model_not_exist|model_does_not_exist');
register('模型不可用', '模型不可用|模型暂不可用|模型暂时不可用|无可用渠道|当前模型不可用|model unavailable|model is unavailable|model not available|model is currently unavailable', 'model_unavailable|model_not_available|model_not_supported|no_available_channel');
register('上下文超限', '上下文超限|上下文长度超限|超出最大上下文长度|输入过长|context length exceeded|maximum context length exceeded|context window exceeded|prompt is too long|input too long', 'context_length_exceeded|context_window_exceeded|prompt_too_long|input_too_long');
register('服务过载', '服务过载|服务器过载|服务器繁忙|服务繁忙|overloaded|server overloaded|server is overloaded|service overloaded|the model is overloaded', 'overloaded_error|server_overloaded|model_overloaded|service_overloaded');
register('内容审核未通过', '内容审核未通过|内容审核失败|内容违规|内容被过滤|content policy violation|content filtered|content blocked|safety policy violation', 'content_filter|content_policy_violation|content_filtered|safety_violation|moderation_blocked');
register('资源已耗尽', '资源已耗尽|resource exhausted', 'resource_exhausted');
register('服务不可用', '服务不可用|服务暂不可用|service unavailable', 'unavailable|service_unavailable');

// Variable portions (model/group names, request IDs and token counts) are
// never copied into the result. Match complete known templates only.
function templateReason(text) {
    if (text.length > 512 || /[\r\n]/.test(text)) return;
    if (/^No available channel for model [\w.:/+@-]+ under group [\w.-]+(?: \(distributor\))?(?: \(request id: [\w-]+\))?$/i.test(text)) return '无可用渠道';
    if (/^当前分组 [^\s<>]{1,64} 下对于模型 [^\s<>]{1,128} 无可用渠道(?: \(distributor\))?(?: \(request id: [\w-]+\))?$/.test(text)) return '无可用渠道';
    if (/^This model's maximum context length is [0-9]+ tokens[.,] (?:However, you requested|However, your messages resulted in) [0-9]+ tokens[.]?$/i.test(text)) return '上下文超限';
    if (/^Your credit balance is too low to access the Anthropic API[.] Please go to Plans & Billing to upgrade or purchase credits[.]?$/i.test(text)) return '余额不足';
}

const byteLimit = 16 * 1024;
const readBudget = 500;

/**
 * Inspect only a confirmed error body or frame, never an exception or a normal message.
 * @param {any} value Parsed provider error or complete text
 * @returns {Readonly<{message?:string,code?:string,explanation:string}>|undefined} Display evidence only
 */
export function providerReason(value) {
    try {
        if (value instanceof Error) return;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        if (!text || text.length > byteLimit || text.includes('\uFFFD') || new TextEncoder().encode(text).length > byteLimit) return;
        if (typeof value === 'string') {
            if (/^\s*[{"]/.test(value)) value = JSON.parse(value);
        }
        const nodes = [value?.error?.error, value?.error, value?.error?.detail, value?.detail, value];
        let message, code;
        for (const node of nodes) {
            for (const field of [node?.message, node?.detail, node?.msg, typeof node === 'string' && node]) {
                if (typeof field !== 'string') continue;
                message ??= templateReason(field);
                if (field.length > 128 || /[\r\n]/.test(field)) continue;
                const phrase = field.replace(/[.。!！]$/, '');
                if (phrases.has(phrase.replace(/[A-Z]/g, ch => ch.toLowerCase()))) message ??= phrase;
            }
            for (const field of [node?.code, node?.type, node?.status]) {
                if (typeof field === 'string' && field.length <= 64 && codes.has(field.toLowerCase())) code ??= field.toLowerCase();
            }
        }
        const explanation = phrases.get(message?.toLowerCase()) ?? codes.get(code);
        if (explanation) {
            const result = Object.freeze({ message, code, explanation });
            recognized.add(result);
            return result;
        }
    } catch { /* Malformed JSON and inaccessible fields provide no evidence. */ }
}

/** @param {unknown} value Only accept the original normalized projection, never a caller's message fields. */
export function isProviderReason(value) {
    return recognized.has(value);
}

/**
 * Read a failed response only. Discard partial evidence, including on abort,
 * without waiting for the other branch of a tee or a stalled cancellation.
 * @param {ReadableStream<Uint8Array>|import('node:stream').Readable} body Error body
 * @param {AbortSignal} [signal] Caller cancellation
 * @param {{propagate?:boolean}} [options] Preserve read exceptions for adapters that throw them
 * @returns {Promise<string|undefined>} Complete UTF-8 text within the diagnostic budget
 */
export async function readErrorBody(body, signal, { propagate = false } = {}) {
    if (!body) return;
    let reader, timer, stop, complete = false;
    try {
        const web = 'getReader' in body;
        reader = web ? body.getReader() : body[Symbol.asyncIterator]();
        const deadline = new Promise(resolve => {
            stop = () => resolve(null);
            timer = setTimeout(stop, readBudget);
            signal?.addEventListener('abort', stop, { once: true });
        });
        const start = performance.now();
        // Match Response.text()/json() replacement decoding for legacy callers.
        const decoder = new TextDecoder();
        let text = '', bytes = 0;
        while (!signal?.aborted && performance.now() - start < readBudget) {
            const chunk = await Promise.race([web ? reader.read() : reader.next(), deadline]);
            if (!chunk) return;
            if (chunk.done) {
                complete = true;
                return text + decoder.decode();
            }
            bytes += chunk.value.byteLength;
            if (bytes > byteLimit) return;
            text += decoder.decode(chunk.value, { stream: true });
        }
    } catch (error) {
        if (propagate) throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        if (reader && !complete) {
            if (reader.cancel) reader.cancel().catch(() => {});
            else if ('destroy' in body) body.destroy();
        }
        reader?.releaseLock?.();
    }
}
