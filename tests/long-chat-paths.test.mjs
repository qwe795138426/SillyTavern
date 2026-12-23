import * as diagnostics from '../public/scripts/runtime-errors.js';
// node --test tests/long-chat-paths.test.mjs
// node tests/long-chat-paths.test.mjs --bench [directory with script.js and bm25_engine.js]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'acorn';
import { sha256 } from 'js-sha256';
import { createChatDelta, serializeChatRows } from '../public/scripts/util/chat-delta.js';

const bench = process.argv[2] === '--bench';
const before = bench && process.argv[3];
function load(directory) {
    const read = path => readFileSync(directory ? join(directory, path.split('/').at(-1)) : new URL('../' + path, import.meta.url), 'utf8');
    const source = read('public/script.js');
    const declarations = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body.map(n => n.declaration ?? n);
    return { source, declarations, engineSource: read('plugins/anima-rag/bm25_engine.js') };
}
let active = load();
const noop = () => {};
const hash = data => createHash('sha256').update(data).digest('hex');
function functions(names, scope) {
    const { source, declarations } = active;
    const code = declarations.filter(n => names.includes(n.id?.name)).map(n => source.slice(n.start, n.end)).join('\n');
    return Function(...Object.keys(scope), `'use strict';\n${code}\nreturn ${names[0]};`)(...Object.values(scope));
}

function messages(size) {
    return Array.from({ length: size }, (_, i) => {
        const mes = `合成对话 ${i} ${'line 🌱 "hello"\n'.repeat(12)}`;
        return { name: i % 2 ? 'A' : 'U', is_user: !(i % 2), mes, send_date: `t${i}`, swipe_id: 0, swipes: [mes],
            extra: { plugin: { n: i }, display_text: i % 5 ? undefined : `display ${i}` } };
    });
}

async function save(size) {
    const chat = messages(size);
    const metadata = { integrity: 'initial', nested: { counter: 0 } };
    const session = { avatar: 'A.png', fileName: 'synthetic', version: 'v1', deltaSupported: true, rows: serializeChatRows(chat) };
    const old = JSON.parse(JSON.stringify(chat));
    let wire, hashMs = 0, digests = 0;
    const saveChat = functions(['saveChat', 'ChatSaveDeadline', 'writeChatSnapshot', 'getChatVersion', 'chatSnapshot'], {
        ...diagnostics,
        chat, chat_metadata: metadata, this_chid: 0, characters: [{ avatar: session.avatar, name: 'A', chat: session.fileName }],
        loadedChat: session, chatLoadGeneration: 1, chatLoadFailed: false, isChatLoading: false, areChatSavesPaused: false, selected_group: null, streamingProcessor: null, createChatDelta, serializeChatRows,
        getRequestHeaders: () => ({}), compressRequest: async req => req,
        sha256(input) {
            const start = performance.now();
            const result = sha256.hex(input);
            hashMs += performance.now() - start;
            digests++;
            return result;
        },
        fetch: async (_, req) => {
            wire = req.body;
            return { ok: true, json: async () => ({ version: 'v2' }) };
        },
    });
    chat[3].extra.plugin.n++;
    metadata.nested.counter++;
    const start = performance.now();
    assert.equal(await saveChat(), true);
    const elapsed = performance.now() - start;
    const { delta, chat: full } = JSON.parse(wire);
    if (delta) old.splice(delta.start, delta.remove, ...delta.insert);
    const history = full ?? [delta.header, ...old];
    assert.deepEqual(history.slice(1), JSON.parse(JSON.stringify(chat)));
    assert.deepEqual(history[0].chat_metadata, metadata);
    assert.equal(session.baseline, hash(JSON.stringify([{ ...metadata, integrity: undefined }, history.slice(1)])));
    assert.equal(session.version, 'v2');
    assert.equal(Boolean(delta), size >= 128);
    return { elapsed, hashMs, digests, rows: session.rows?.length ?? 0, bytes: Buffer.byteLength(wire), digest: hash(wire) };
}

// Run the actual batch and message update functions. The DOM adapter records the
// observable order, displayed bodies, IDs and prompt buttons without layout.
function render(size, countReads = false, pagination = false) {
    const chat = messages(size);
    const output = [], prompts = [];
    let reads = 0;
    for (let i = 1; i < size; i += 2) {
        const mesId = String(i);
        prompts.push(countReads ? { get mesId() { reads++; return mesId; } } : { mesId });
    }
    const chain = { removeClass() { return this; }, filter() { return this; }, nextAll() { return this; }, addBack() { return this; }, remove: noop };
    const clone = () => {
        const row = { classList: { add: name => { row.last = name; } } };
        return { 0: row, attr(attrs) { row.id = attrs.mesid; }, find(selector) {
            return { attr: noop, text() { return this; }, on: noop, show() { if (selector === '.mes_prompt') row.prompt = true; },
                html(text) { if (selector === '.mes_text') row.text = text; } };
        } };
    };
    const redisplay = functions([pagination ? 'showMoreMessages' : 'redisplayChat', 'updateMessageElement', 'getMessageTextHTML', 'updateMessageItemizedPromptButton', 'getBatchPromptIds'], {
        chat, itemizedPrompts: prompts, messageTemplate: { clone },
        chatElement: { find: () => chain, append: items => output.push(...items), prop: noop,
            children: () => ({ first: () => ({ attr: () => String(size) }) }), prepend: items => output.push(...items.map(x => x[0])) },
        $: () => ({ remove: noop }), isElementInViewport: () => false, clamp: (n, min) => Math.max(n, min),
        eventSource: { emit: noop }, event_types: {},
        SCROLL_BEHAVIOR: { NONE: 0 }, this_chid: undefined, user_avatar: '', system_avatar: '', power_user: {},
        getThumbnailUrl: noop, timestampToMoment: () => ({ isValid: () => false }), messageFormatting: text => text ?? '',
        formatGenerationTimer: () => ({}), updateReasoningUI: noop, appendMediaToMessage: noop, addCopyToCodeBlocks: noop, updateSwipeCounter: noop, renderSwipeToolCalls: noop,
        applyCharacterTagsToMessageDivs: noop, lodash: { range: noop }, refreshSwipeButtons: noop, applyStylePins: noop, updateEditArrowClasses: noop,
        console: { info: noop, debug: noop },
    });
    return { chat, output, prompts, redisplay, reads: () => reads };
}

async function draw(size, countReads) {
    const c = render(size, countReads);
    const start = performance.now();
    await c.redisplay();
    const elapsed = performance.now() - start;
    assert.equal(c.output.length, size);
    c.output.forEach((row, i) => {
        assert.equal(row.id, i);
        assert.equal(row.text, c.chat[i].extra.display_text || c.chat[i].mes);
        assert.equal(Boolean(row.prompt), Boolean(i % 2));
        assert.equal(row.last === 'last_mes', i === size - 1);
    });
    return { elapsed, reads: c.reads(), digest: hash(JSON.stringify(c.output)) };
}

const requirePlugin = createRequire(new URL('../plugins/anima-rag/bm25_engine.js', import.meta.url));
function engine(root) {
    const { engineSource } = active;
    const module = { exports: {} };
    Function('require', 'process', 'module', 'console', engineSource)(requirePlugin, { env: { ANIMA_BM25_ROOT: root } }, module, { log: noop, warn: noop, error: noop });
    return module.exports;
}

async function index(size, batch, countReads = false) {
    const root = mkdtempSync(join(tmpdir(), 'anima-bench-'));
    try {
        const api = engine(root);
        let reads = 0;
        const dictionary = Array.from({ length: 48 }, (_, i) => {
            const triggers = [` token${i}x `, ''];
            const rule = { triggers, indexWords: [`keyword${i}x`, `keyword${i}x`] };
            if (countReads) Object.defineProperty(rule, 'triggers', { get() { reads++; return triggers; } });
            return rule;
        });
        dictionary.push({ trigger: 'orchid，iris|rose', index: ' flower , plant' });
        const rows = Array.from({ length: size }, (_, i) => ({ id: `id${i}`, index: i, timestamp: i + 1,
            text: `合成对话 token${i % 48}x ${i === 0 ? 'orchid' : 'sample'} 序号${i}` }));
        const start = performance.now();
        if (batch) await api.buildIndexBatch('synthetic', rows, { dictionary });
        else await api.buildIndex('synthetic', rows, dictionary);
        const elapsed = performance.now() - start;
        const count = reads;
        const snapshot = readFileSync(join(root, 'synthetic.json'));
        const stored = Object.values(JSON.parse(snapshot).storedFields);
        assert.equal(stored.length, size);
        assert.deepEqual(stored[0].tags, ['keyword0x', 'flower', 'plant']);
        const hits = term => api.activeIndexes.get('synthetic').search(term).map(x => x.id);
        assert.deepEqual(hits('flower'), ['id0']);
        const results = [hits('keyword1x')];
        api.activeIndexes.clear(); // force the update to load the saved index
        await api.buildIndexBatch('synthetic', [
            { id: 'replacement', index: '0', text: 'sapphire', timestamp: 1 },
            { id: 'new', index: size, text: 'iris', timestamp: 2 },
        ], { dictionary });
        assert.deepEqual(hits('flower'), ['new']);
        assert.deepEqual(hits('sapphire'), ['replacement']);
        results.push(hits('flower'), hits('sapphire'));
        await api.deleteDocuments('synthetic', ['new'], { index: 0 });
        assert.deepEqual(hits('flower'), []);
        assert.deepEqual(hits('sapphire'), []);
        assert.equal(api.activeIndexes.get('synthetic').documentCount, size - 1);
        return { elapsed, reads: count, digest: hash(snapshot), results: hash(JSON.stringify(results)) };
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const paths = { save, draw, full: (n, count) => index(n, false, count), batch: (n, count) => index(n, true, count) };
if (bench) {
    const variants = before ? [load(before), active] : [active];
    for (const size of [64, 2048]) {
        for (const [path, run] of Object.entries(paths)) {
            const runs = variants.map(() => []);
            // Alternate order within one process to reduce CPU frequency and JIT bias.
            for (let round = 0; round <= 10; round++) {
                const order = [...variants.keys()];
                if (round % 2) order.reverse();
                for (const i of order) {
                    active = variants[i];
                    const result = await run(size, round === 0);
                    runs[i].push(result);
                    assert.equal(result.digest, runs[0][0].digest);
                    assert.equal(result.results, runs[0][0].results);
                }
            }
            for (const [i, results] of runs.entries()) {
                const median = field => {
                    const values = results.slice(1).map(r => r[field]).sort((a, b) => a - b);
                    return (values[4] + values[5]) / 2;
                };
                const summary = { ...results[0], elapsed: median('elapsed') };
                if (path === 'save') summary.hashMs = median('hashMs');
                console.log(size, path, i === variants.length - 1 ? 'current' : 'before', summary);
            }
        }
    }
} else {
    for (const [path, run] of Object.entries(paths)) test(`long chat ${path}`, async () => {
        const result = await run(2048, true);
        if (path === 'draw') assert.equal(result.reads, 1024);
        if (path === 'full' || path === 'batch') assert.ok(result.reads <= 200);
    });
    for (const count of [4, 32]) test(`showMoreMessages preserves order and prompt visibility for ${count} messages`, async () => {
        const c = render(256, false, true);
        c.prompts.pop();
        await c.redisplay(count);
        assert.equal(c.output.length, count);
        c.output.forEach((row, i) => {
            assert.equal(row.id, 256 - count + i);
            assert.equal(Boolean(row.prompt), i < count - 1 && i % 2 === 1);
        });
    });
    test('redisplay uses current prompt IDs on each batch including partial rerenders', async () => {
        const c = render(128);
        await c.redisplay();
        c.output.length = 0;
        c.prompts.at(-1).mesId = '1';
        c.chat.at(-1).mes = 'updated';
        await c.redisplay({ startIndex: 64 });
        assert.equal(c.output.length, 64);
        assert.equal(c.output.at(-1).text, 'updated');
        assert.equal(c.output.at(-1).prompt, undefined);
        assert.equal(c.output[1].prompt, true);
    });
}
