import { CHAT_COMPLETION_SOURCES, TEXTGEN_TYPES } from '../../constants.js';
import { validToolArguments } from '../../../public/scripts/util/stream-completion.js';

// Non-streaming results only. Validate the candidate the UI actually consumes.
// A secondary swipe cannot stand in for an absent primary reply.
const text = value => typeof value === 'string' && value.trim().length > 0;
const some = (array, predicate) => Array.isArray(array) && array.some(predicate);
const image = part => text(part?.image_url?.url) || text(part?.image_url);
const part = block => text(block?.text) || image(block) || some(block?.thinking, item => text(item?.text));
function tool(call) {
    return text(call?.function?.name) && validToolArguments(call.function.arguments);
}

function primary(data) {
    const choice = Array.isArray(data?.choices) && data.choices[0];
    if (!choice || choice.error || (choice.index !== undefined && choice.index !== 0)) return;
    return choice;
}

function validChat(data, source) {
    if (!data || data.error) return false;
    if (source === CHAT_COMPLETION_SOURCES.CLAUDE) {
        if (some(data.content, block => block?.type === 'tool_use' && (!text(block.name) || !validToolArguments(block.input)))) return false;
        return some(data.content, block => text(block?.text) || text(block?.thinking)
            || (block?.type === 'tool_use' && text(block.name) && block.input));
    }
    if (source === CHAT_COMPLETION_SOURCES.COHERE) {
        const message = data.message;
        if (message?.tool_calls != null) {
            const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [message.tool_calls];
            if (calls.length) return calls.every(tool);
        }
        return some(message?.content, part) || text(message?.tool_plan);
    }
    const choice = primary(data);
    if (!choice) return false;
    if ([CHAT_COMPLETION_SOURCES.MAKERSUITE, CHAT_COMPLETION_SOURCES.VERTEXAI].includes(source)) {
        const parts = data.responseContent?.parts;
        if (some(parts, item => item?.functionCall && (!text(item.functionCall.name) || !validToolArguments(item.functionCall.args)))) return false;
        if (some(parts, item => text(item?.text) || text(item?.functionCall?.name) || text(item?.inlineData?.data))) return true;
    }
    const message = choice.message;
    if (message?.function_call && !tool({ function: message.function_call })) return false;
    if (message?.tool_calls != null && (!Array.isArray(message.tool_calls) || !message.tool_calls.every(tool))) return false;
    return text(choice.text) || text(message?.content) || some(message?.content, part)
        || text(message?.reasoning_content) || text(message?.reasoning) || some(message?.images, image)
        || some(message?.tool_calls, tool) || text(message?.function_call?.name);
}

function validText(data, type) {
    if (!data || data.error) return false;
    if (type === TEXTGEN_TYPES.OLLAMA) return data.done === true && (text(data.response) || text(data.thinking));
    if (type === TEXTGEN_TYPES.LLAMACPP) return text(data.content) || text(data[0]?.content);
    const choice = primary(data);
    return text(choice?.text) || text(choice?.message?.content) || text(choice?.reasoning);
}

// Keep the existing adapter status and body for plugin and headless callers.
// A provider-side 5xx after submission cannot establish whether it ran.
export function markProviderFailure(upstream, response) {
    if (upstream.status >= 500) response.set('X-ST-Generation-Result', 'unknown');
}

export function unknownCompletion(response) {
    return response.status(502).send({ error: { code: 'generation_unknown', message: '模型返回结果不完整，请核对聊天和用量，勿重复发送。' } });
}

export function sendChatCompletion(response, data, source) {
    return validChat(data, source) ? response.send(data) : unknownCompletion(response);
}

export function sendTextCompletion(response, data, type) {
    return validText(data, type) ? response.send(data) : unknownCompletion(response);
}
