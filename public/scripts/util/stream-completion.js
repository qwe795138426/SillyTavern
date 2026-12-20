// Shared by the live SSE reader (before smoothing) and detached jobs.
const text = value => typeof value === 'string' && value.trim().length > 0;
const image = value => text(value?.image_url?.url) || text(value?.image_url) || text(value?.inlineData?.data);
const part = value => text(value?.text) || image(value) || value?.thinking?.some?.(item => text(item?.text));
const primary = item => item && (item.index === undefined || item.index === 0);

export function validToolArguments(value) {
    // Some providers represent a no-argument invocation with an empty string.
    if (value === '') return true;
    try {
        const args = typeof value === 'string' ? JSON.parse(value) : value;
        return args !== null && typeof args === 'object' && !Array.isArray(args);
    } catch {
        return false;
    }
}

export function completesStream(protocol, frame) {
    switch (protocol) {
        case 'token-eof': return typeof frame.token === 'string';
        case 'claude': return frame.type === 'message_stop';
        case 'cohere': return frame.type === 'message-end';
        case 'makersuite':
        case 'vertexai': return primary(frame.candidates?.[0]) && !!frame.candidates[0].finishReason;
        case 'llamacpp': return primary(frame) && frame.stop === true;
        default: return false;
    }
}

// Validate the candidate consumed by the adapters, not usage frames, role
// deltas or secondary swipes. Keep only tool fragments, never another transcript.
export function createStreamCheck(protocol) {
    let terminal = false;
    let payload = false;
    const calls = new Map();
    const invalid = () => { throw new Error('Incomplete generation stream'); };
    function append(index, name, args) {
        if (!Number.isSafeInteger(index) || index < 0) invalid();
        const call = calls.get(index) ?? {};
        if (text(name)) call.name = name;
        if (args !== undefined) {
            if (typeof args === 'string') call.args = (typeof call.args === 'string' ? call.args : '') + args;
            else call.args = args;
        }
        calls.set(index, call);
    }
    function tools(list) {
        if (list == null) return;
        if (!Array.isArray(list)) invalid();
        list.forEach((call, i) => append(call?.index ?? i, call?.function?.name, call?.function?.arguments));
    }
    function observe(frame) {
        if (!frame || frame.error || frame.type === 'error') throw new Error('Generation stream returned an error');
        terminal ||= completesStream(protocol, frame);
        if (protocol === 'token-eof') {
            payload ||= text(frame.token);
        } else if (protocol === 'claude') {
            payload ||= text(frame.delta?.text) || text(frame.delta?.thinking);
            if (frame.content_block?.type === 'tool_use') append(frame.index, frame.content_block.name, frame.content_block.input);
            if (frame.delta?.type === 'input_json_delta') append(frame.index, undefined, frame.delta.partial_json);
        } else if (protocol === 'cohere') {
            const message = frame.delta?.message;
            payload ||= text(message?.content?.text) || text(message?.tool_plan);
            if (message?.tool_calls) tools(Array.isArray(message.tool_calls) ? message.tool_calls : [{ index: frame.index, ...message.tool_calls }]);
        } else if (protocol === 'makersuite' || protocol === 'vertexai') {
            const candidate = frame.candidates?.[0];
            if (!primary(candidate)) return;
            for (const block of candidate.content?.parts ?? []) {
                payload ||= part(block);
                if (block.functionCall) append(calls.size, block.functionCall.name, block.functionCall.args);
            }
        } else if (protocol === 'llamacpp' && !frame.choices) {
            payload ||= primary(frame) && text(frame.content);
        } else {
            const choice = frame.choices?.[0];
            if (!primary(choice)) return;
            if (choice.error) invalid();
            const message = choice.delta ?? choice.message;
            payload ||= text(choice.text) || text(choice.reasoning) || text(choice.thinking) || text(message?.content)
                || text(message?.reasoning_content) || text(message?.reasoning) || message?.images?.some?.(image)
                || (Array.isArray(message?.content) && message.content.some(part));
            tools(message?.tool_calls);
            if (message?.function_call) append(0, message.function_call.name, message.function_call.arguments);
        }
    }
    function finish(doneMarker) {
        const native = ['claude', 'cohere', 'makersuite', 'vertexai', 'token-eof'].includes(protocol);
        if ((!terminal && (!doneMarker || native)) || (!payload && !calls.size)) invalid();
        for (const call of calls.values()) {
            if (!text(call.name) || !validToolArguments(call.args)) invalid();
        }
    }
    return { observe, finish };
}
