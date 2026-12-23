import { readErrorBody } from './provider-reason.js';

// Trusted same-page plugins can use fetch directly. Check just these local
// routes, including when an old backend has replaced the original process.
const paid = /^\/api\/(?:backends\/(?:chat-completions|text-completions|kobold)\/generate|novelai\/generate|horde\/generate-text)\/?$/i;
const status = /^\/api\/backends\/chat-completions\/status\/?$/i;
const save = /^\/api\/chats\/(?:group\/)?save\/?$/i;

export function installGenerationGuard({ check, notice, unknown }) {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
        // A plugin iframe has a different Request constructor. Its requests
        // still use the host's fetch and need the same rollback protection.
        const request = input instanceof Request || Object.prototype.toString.call(input) === '[object Request]' ? input : null;
        if ((init?.method ?? request?.method)?.toUpperCase() !== 'POST') return original(input, init);
        const url = new URL(request?.url ?? String(input), document.baseURI);
        if (url.origin !== location.origin) return original(input, init);
        const writing = save.test(url.pathname);
        if (status.test(url.pathname)) {
            // Azure's connection test submits a paid completion. Inspect the
            // effective request, including Request + init overrides, exactly once.
            const probe = new Request(input, init);
            const data = probe.headers.has('content-encoding') ? null : await probe.clone().json().catch(() => null);
            if (data && data.chat_completion_source !== 'azure_openai') return original(probe);
            input = probe;
            init = undefined;
        } else if (!paid.test(url.pathname) && !writing) return original(input, init);
        const beforeWrite = writing && init?.onSaveCheck?.();
        if (!await check(writing, handled)) {
            if (writing) return Response.json({ error: 'version_conflict' }, { status: 409 });
            throw new Error('Generation unavailable');
        }
        if (!writing && init?.beforeGeneration) await init.beforeGeneration(init.headers);
        // No await between this check and fetch. Waiting for ping or a pending
        // save can invalidate the turn even when the filename is unchanged.
        if (writing) beforeWrite?.();
        else init?.assertTarget?.(init.headers);
        // A page-owned save or generation has one notice with its local recovery action.
        // Direct fetch callers and adapters without that owner still need the guard notice.
        function handled(reason, preflight = false) {
            try { return init?.onGuardFailure?.(reason, preflight) === true; } catch { return false; }
        }
        try {
            const result = await original(input, { ...init, redirect: 'error' });
            if (writing) return result;
            // A forwarded supplier body cannot establish a local pre-dispatch refusal.
            if ((result.status === 409 || result.status === 503) && !result.headers?.has?.('X-ST-Provider-Status') && !result.headers?.has?.('X-SillyTavern-Vertex-Status')) {
                const data = await readErrorBody(result.clone().body, init?.signal).then(text => JSON.parse(text)).catch(() => null);
                const code = data?.error?.code;
                if (code === 'generation_maintenance' && !handled('maintenance')) notice('服务器维护中，未发送新请求。');
                else if (code === 'generation_protocol' && !handled('protocol')) notice('页面版本不兼容，请保留草稿并刷新。');
                else if ((code === 'generation_replay' || code === 'generation_unconfirmed') && !handled('unknown')) unknown();
            } else if (result.status >= 500 && !handled('unknown')) unknown();
            return result;
        } catch (error) {
            if (!writing && !handled('network')) unknown();
            throw error;
        }
    };
}
