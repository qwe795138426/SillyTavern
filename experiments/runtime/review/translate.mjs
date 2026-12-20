// Isolated upstream candidate test: public/scripts/extensions/translate/index.js only.
// Extracts real functions with acorn; provider and DOM are synthetic stubs. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { parse } from 'acorn';

const noop = () => {};
const identity = x => x;
let source;
const declarations = new Map();
function fixture(names, mocks = {}, exports = names) {
    if (!source) {
        source = fs.readFileSync('public/scripts/extensions/translate/index.js', 'utf8');
        for (const node of parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body) {
            const d = node.declaration ?? node;
            const name = d.id?.name ?? d.declarations?.[0]?.id.name;
            if (name) declarations.set(name, source.slice(d.start, d.end));
        }
    }
    const code = names.split(' ').map(name => declarations.get(name) ?? '').join('\n');
    const scope = { console: { debug: noop, log: noop, error: noop, warn: noop }, fetch: () => assert.fail('Unexpected fetch'), ...mocks };
    return Function(...Object.keys(scope), `'use strict';\n${code}\nreturn {${exports.split(' ').join(',')}};`)(...Object.values(scope));
}

function translationFixture() {
    const chat = [{ mes: 'original', extra: { reasoning: 'reason' } }];
    const pending = [], events = [];
    const api = fixture('translationTarget translateIncomingMessage translateIncomingMessageReasoning translateOutgoingMessage translateChatExecuting onTranslateChatClick', {
        getContext: () => ({ chat, chatId: 'same', saveChat: () => events.push('save') }),
        isGeneratingSwipe: () => false, substituteParams: identity, translate: text => new Promise(resolve => pending.push({ text, resolve })),
        updateMessageBlock: () => events.push('render'), updateReasoningUI: () => events.push('reason'),
        extension_settings: { translate: {} }, toastr: { info: noop, error: noop },
    }, 'translateIncomingMessage translateIncomingMessageReasoning translateOutgoingMessage onTranslateChatClick');
    return { chat, pending, events, ...api };
}

test('translate: provider failure and intervening edits preserve outgoing text', async () => {
    for (const edit of [false, true]) {
        const f = translationFixture();
        const pending = f.translateOutgoingMessage(0);
        if (edit) f.chat[0].mes = 'edited';
        f.pending[0].resolve(edit ? 'late' : undefined);
        await pending;
        assert.equal(f.chat[0].mes, edit ? 'edited' : 'original');
        assert.equal(f.chat[0].extra.display_text, undefined);
        assert.deepEqual(f.events, []);
    }
});

test('translate: late chat batch must not render, translate or save replacement messages', async () => {
    const f = translationFixture();
    const pending = f.onTranslateChatClick();
    f.chat[0] = { mes: 'replacement', extra: {} };
    f.pending[0].resolve('late');
    await tick();
    f.pending[1]?.resolve('wrong');
    await pending;
    assert.deepEqual(f.pending.map(x => x.text), ['reason']);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.chat[0].extra, {});
});

test('translate: swipe change discards an incoming result and normal translation still renders', async () => {
    const f = translationFixture();
    const first = f.translateIncomingMessage(0);
    f.chat[0].swipe_id = 1;
    f.pending[0].resolve('obsolete');
    await first;
    assert.equal(f.chat[0].extra.display_text, undefined);
    const second = f.translateIncomingMessage(0);
    f.pending[1].resolve('fresh');
    await second;
    assert.equal(f.chat[0].extra.display_text, 'fresh');
    assert.deepEqual(f.events, ['render']);
});

test('translate: malformed message.extra is normalized after successful translation', async () => {
    const f = translationFixture();
    f.chat[0].extra = 'invalid';
    const pending = f.translateOutgoingMessage(0);
    f.pending[0].resolve('translated');
    await pending;
    assert.equal(f.chat[0].mes, 'translated');
    assert.equal(f.chat[0].extra.display_text, 'original');
});
