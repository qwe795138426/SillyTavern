import { forwardFetchResponse } from '../../util.js';
import { providerReason, readErrorBody } from '../../../public/scripts/util/provider-reason.js';

// Some adapters return 200 or replace the provider body. Carry display-only
// evidence separately, without changing their response or result markers.
function metadata(upstream, response) {
    if (response.headersSent || !response.set) return;
    response.set('X-ST-Provider-Status', String(upstream.status));
    if (upstream.status === 429) {
        const retry = upstream.headers.get('retry-after');
        if (retry && (/^\d{1,16}$/.test(retry) || retry.length === 29 && new Date(retry).toUTCString() === retry)) response.set('Retry-After', retry);
    }
}

function evidence(response, data) {
    if (response.headersSent || !response.set) return;
    const reason = providerReason(data);
    if (reason) {
        const { message, code } = reason;
        response.set('X-ST-Provider-Error', encodeURIComponent(JSON.stringify({ message, code })));
    }
}

/**
 * @param {import('node-fetch').Response} upstream Failed provider response
 * @param {import('express').Response} response Local response
 * @returns {Promise<string>} Bounded body for the existing adapter only
 */
export async function readProviderFailure(upstream, response) {
    metadata(upstream, response);
    const text = await readErrorBody(upstream.body, undefined, { propagate: true }) ?? '';
    evidence(response, text);
    console.warn(`Provider returned HTTP ${upstream.status}`);
    return text;
}

/**
 * @param {import('node-fetch').Response} upstream Successful HTTP response
 * @param {import('express').Response} response Local response
 * @returns {Promise<any>} Original parsed reply, including explicit errors
 */
export async function readProviderJson(upstream, response) {
    const data = await upstream.json();
    if (data?.error || data?.type === 'error' || data?.quota_error) {
        metadata(upstream, response);
        evidence(response, data);
    }
    return data;
}

/**
 * Keep normal stream forwarding and the existing failed-stream status mapping.
 * @param {import('node-fetch').Response} upstream Provider response
 * @param {import('express').Response} response Local response
 * @param {{transformErrorText?:(text:string)=>string}} [options] Existing key redaction
 */
export async function forwardProviderResponse(upstream, response, { transformErrorText } = {}) {
    if (upstream.ok) return forwardFetchResponse(upstream, response);
    response.statusCode = upstream.status === 401 ? 400 : upstream.status;
    response.statusMessage = upstream.statusText;
    try {
        const text = await readProviderFailure(upstream, response);
        response.end(transformErrorText ? transformErrorText(text) : text, 'utf-8');
    } catch {
        // As in forwardFetchResponse, a failed read ends the original status with no body.
        console.warn(`Streaming request failed with HTTP ${upstream.status}`);
        response.end();
    }
}
