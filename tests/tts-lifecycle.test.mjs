import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const discoveryProviders = [
    { name: 'Silero', file: 'silerotts', className: 'SileroTtsProvider', input: '#silero_tts_endpoint', module: 'silero-tts' },
    { name: 'XTTS', file: 'xtts', className: 'XTTSTtsProvider', input: '#xtts_tts_endpoint', module: 'xtts-tts' },
];
const providerSources = [...discoveryProviders, { name: 'OpenAI', file: 'openai', className: 'OpenAITtsProvider' }].map(provider => ({
    ...provider,
    source: readFileSync(new URL(`../public/scripts/extensions/tts/${provider.file}.js`, import.meta.url), 'utf8'),
}));
const manualEndpoint = 'http://manual.invalid/tts';
const extrasEndpoint = 'http://extras.invalid:5101/api/tts';
const response = () => ({ ok: true, json: async () => [{ name: 'Test voice', voice_id: 'test' }] });

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fakeClock() {
    let now = 0;
    let nextId = 0;
    const intervals = new Map();
    return {
        intervals,
        setInterval(callback, delay) {
            assert.ok(delay > 0);
            const id = nextId++;
            intervals.set(id, { callback, delay, next: now + delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
        advance(duration) {
            const end = now + duration;
            while (true) {
                const next = [...intervals.values()].sort((a, b) => a.next - b.next)[0];
                if (!next || next.next > end) break;
                now = next.next;
                next.next += next.delay;
                next.callback();
            }
            now = end;
        },
    };
}

function fakeDom() {
    const elements = new Map();
    const dom = { writes: 0, characters: [] };
    function createElement(tagName) {
        return {
            tagName, children: [], events: new Map(), value: '', textContent: '',
            appendChild(child) { this.children.push(child); },
            setAttribute(name, value) { this[name] = value; },
            addEventListener(event, callback) {
                if (!this.events.has(event)) this.events.set(event, []);
                this.events.get(event).push(callback);
            },
        };
    }
    function element(selector) {
        if (!elements.has(selector)) elements.set(selector, createElement('div'));
        return elements.get(selector);
    }
    element('#tts_voicemap_block');
    function $(selector) {
        const nodes = typeof selector !== 'string' ? [selector]
            : selector === '.tts_voicemap_block_char span' ? dom.characters.map(textContent => ({ textContent }))
                : selector === '#openai-instructions-container' && !elements.has(selector) ? [] : [element(selector)];
        return {
            length: nodes.length,
            val(value) {
                if (arguments.length === 0) return nodes[0]?.value;
                nodes.forEach(node => { node.value = value; dom.writes++; });
                return this;
            },
            text(value) {
                if (arguments.length === 0) return nodes[0]?.textContent;
                nodes.forEach(node => { node.textContent = value; dom.writes++; });
                return this;
            },
            prop(name, value) { nodes.forEach(node => { node[name] = value; dom.writes++; }); return this; },
            is(selector) { assert.equal(selector, ':checked'); return Boolean(nodes[0]?.checked); },
            on(event, callback) { nodes.forEach(node => node.addEventListener(event, callback)); return this; },
            trigger(event) { nodes.forEach(node => node.events.get(event)?.forEach(callback => callback())); },
            find(selector) { assert.equal(selector, ':selected'); return this; },
            parent() {
                return { after(html) {
                    assert.match(html, /id="openai-instructions-container"/);
                    element('#openai-instructions-container');
                    element('#openai-character-instructions');
                    dom.writes++;
                } };
            },
            show() { nodes.forEach(node => { node.hidden = false; dom.writes++; }); return this; },
            hide() { nodes.forEach(node => { node.hidden = true; dom.writes++; }); return this; },
            empty() { nodes.forEach(node => { node.children = []; dom.writes++; }); return this; },
            append(child) { nodes.forEach(node => { node.appendChild(child); dom.writes++; }); return this; },
            map(callback) { return { get: () => nodes.map((node, i) => callback(i, node)) }; },
        };
    }
    return Object.assign(dom, {
        $, element,
        document: { createElement, getElementById: id => elements.get(`#${id}`) ?? null },
        replaceSettings() {
            for (const key of elements.keys()) {
                if (key !== '#tts_voicemap_block') elements.delete(key);
            }
        },
    });
}

function fixture() {
    const clock = fakeClock();
    const dom = fakeDom();
    const observers = [];
    const f = { clock, dom, observers, modules: [], requests: [], saves: 0, endpointReads: 0, fetchExtras: async () => response() };
    const env = {
        console: { info() {}, debug() {} },
        URL,
        document: dom.document,
        $: dom.$,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        MutationObserver: class {
            constructor(callback) { this.callback = callback; observers.push(this); }
            observe(target, options) { this.target = target; this.options = options; this.connected = true; }
            disconnect() { this.connected = false; }
        },
        modules: f.modules,
        getApiUrl() { f.endpointReads++; return 'http://extras.invalid:5101/original'; },
        doExtrasFetch(url, options) { f.requests.push({ url, options }); return f.fetchExtras(url, options); },
        saveTtsProviderSettings() { f.saves++; },
        sanitizeId: name => name.replace(/\W/g, '_'),
        getRequestHeaders: () => ({}),
        substituteParams: text => text,
        fetch() { assert.fail('Unexpected fetch: these tests must not use the network'); },
    };
    // Evaluate the complete provider classes, replacing only their browser/module dependencies.
    f.providers = Object.fromEntries(providerSources.map(({ name, file, className, source }) => {
        const code = source.replace(/^import .*;\r?$/gm, '').replace(/^export \{ .* \};\r?$/gm, '');
        return [name, runInNewContext(`'use strict';\n${code}\n${className};`, env, { filename: `${file}.js` })];
    }));
    f.activeObservers = () => observers.filter(observer => observer.connected);
    f.mutateVoiceMap = () => f.activeObservers().forEach(observer => observer.callback([{ type: 'childList', target: observer.target }]));
    return f;
}

function pendingOpenAILoad(Provider, provider, settings) {
    const ready = deferred();
    const voices = Provider.voices;
    // Gate the voice list result without replacing loadSettings, checkReady or the voice fetch method.
    Provider.voices = ready.promise;
    const loading = provider.loadSettings(settings);
    Provider.voices = voices;
    return { loading, finish: () => ready.resolve(voices) };
}

for (const { name, input, module } of discoveryProviders) {
    for (const discoveredModule of ['tts', module]) {
        test(`${name} polls until ${discoveredModule} is available, then discovers only once`, async () => {
            const f = fixture();
            const provider = new f.providers[name]();
            await provider.loadSettings({ provider_endpoint: manualEndpoint });
            assert.equal(f.clock.intervals.size, 1);
            assert.equal(provider.settings.provider_endpoint, manualEndpoint);
            assert.ok(f.requests.some(request => request.url === `${manualEndpoint}/speakers`));
            f.modules.push('unrelated');
            f.clock.advance(6000);
            assert.equal(f.endpointReads, 0);
            assert.equal(f.clock.intervals.size, 1);

            const callback = [...f.clock.intervals.values()][0].callback;
            f.modules.push(discoveredModule);
            f.clock.advance(1999);
            assert.equal(f.endpointReads, 0);
            f.clock.advance(1);
            assert.equal(provider.settings.provider_endpoint, extrasEndpoint);
            assert.equal(f.dom.$(input).val(), extrasEndpoint);
            assert.equal(f.clock.intervals.size, 0);
            const writes = f.dom.writes;
            callback();
            f.clock.advance(10000);
            assert.equal(f.endpointReads, 1);
            assert.equal(f.dom.writes, writes);
            provider.dispose();
            provider.dispose();
        });
    }

    test(`${name} disposal during readiness removes polling and ignores queued ticks`, async () => {
        const f = fixture();
        const ready = deferred();
        f.fetchExtras = url => url.endsWith('/speakers') ? ready.promise : Promise.resolve(response());
        const provider = new f.providers[name]();
        provider.dispose();
        const loading = provider.loadSettings({ provider_endpoint: manualEndpoint });
        assert.equal(f.clock.intervals.size, 1);
        const callback = [...f.clock.intervals.values()][0].callback;
        provider.dispose();
        provider.dispose();
        assert.equal(f.clock.intervals.size, 0);
        const writes = f.dom.writes;
        f.modules.push(module);
        callback();
        f.clock.advance(10000);
        ready.resolve(response());
        await loading;
        assert.equal(f.clock.intervals.size, 0);
        assert.equal(f.endpointReads, 0);
        assert.equal(f.dom.writes, writes);
        assert.equal(provider.settings.provider_endpoint, manualEndpoint);
    });

    test(`${name} reload replaces polling even when the previous load finishes last`, async () => {
        const f = fixture();
        const first = deferred();
        const second = deferred();
        const pending = [first, second];
        f.fetchExtras = url => url.endsWith('/speakers') ? pending.shift().promise : Promise.resolve(response());
        const provider = new f.providers[name]();
        const oldLoad = provider.loadSettings({ provider_endpoint: manualEndpoint });
        const callback = [...f.clock.intervals.values()][0].callback;
        const newEndpoint = 'http://replacement.invalid/tts';
        const newLoad = provider.loadSettings({ provider_endpoint: newEndpoint });
        assert.equal(f.clock.intervals.size, 1);
        f.modules.push(module);
        const writes = f.dom.writes;
        callback();
        second.resolve(response());
        await newLoad;
        first.resolve(response());
        await oldLoad;
        assert.equal(f.clock.intervals.size, 1);
        assert.equal(f.dom.writes, writes);
        assert.equal(provider.settings.provider_endpoint, newEndpoint);
        assert.equal(f.endpointReads, 0);
        f.clock.advance(2000);
        assert.equal(f.dom.$(input).val(), extrasEndpoint);
        assert.equal(f.clock.intervals.size, 0);
        provider.dispose();
    });

    test(`${name} discovery still works after an unavailable manual endpoint`, async () => {
        const f = fixture();
        f.fetchExtras = async () => { throw new Error('Synthetic unavailable endpoint'); };
        const provider = new f.providers[name]();
        const loading = provider.loadSettings({ provider_endpoint: manualEndpoint });
        if (name === 'Silero') {
            await assert.rejects(loading, /Synthetic unavailable endpoint/);
        } else {
            await loading;
        }
        assert.equal(f.clock.intervals.size, 1);
        f.modules.push(module);
        f.clock.advance(2000);
        assert.equal(f.dom.$(input).val(), extrasEndpoint);
        assert.equal(f.clock.intervals.size, 0);
        provider.dispose();
    });
}

test('OpenAI keeps one observer across model changes and updates active character instructions', async () => {
    const f = fixture();
    const provider = new f.providers.OpenAI();
    f.dom.characters = ['SillyTavern System', '[Default Voice]', 'Alice'];
    await provider.loadSettings({ characterInstructions: { Alice: 'Speak softly' } });
    const [observer] = f.activeObservers();
    assert.equal(f.activeObservers().length, 1);
    assert.equal(observer.target, f.dom.document.getElementById('tts_voicemap_block'));
    assert.equal(observer.options.childList, true);
    assert.equal(observer.options.subtree, true);
    let writes = f.dom.writes;
    f.mutateVoiceMap();
    assert.equal(f.dom.writes, writes);

    const fields = () => f.dom.element('#openai-character-instructions').children.map(block => block.children[1]);
    const setModel = model => f.dom.$('#openai-tts-model').val(model).trigger('change');
    setModel('gpt-4o-mini-tts');
    assert.equal(f.dom.element('#openai-instructions-container').hidden, false);
    assert.deepEqual(fields().map(field => [field.id, field.value]), [['openai_char_Alice', 'Speak softly']]);
    f.dom.characters.push('Bob');
    f.mutateVoiceMap();
    assert.deepEqual(fields().map(field => field.id), ['openai_char_Alice', 'openai_char_Bob']);
    const bob = fields()[1];
    bob.value = 'Speak cheerfully';
    bob.events.get('input')[0]();
    assert.equal(provider.settings.characterInstructions.Bob, 'Speak cheerfully');
    assert.equal(f.saves, 2);

    setModel('tts-1');
    assert.equal(f.dom.element('#openai-instructions-container').hidden, true);
    writes = f.dom.writes;
    f.dom.characters = ['Bob'];
    f.mutateVoiceMap();
    assert.equal(f.dom.writes, writes);
    setModel('gpt-4o-mini-tts');
    assert.deepEqual(fields().map(field => field.value), ['Speak cheerfully']);
    f.dom.characters.push('Carol');
    f.mutateVoiceMap();
    assert.deepEqual(fields().map(field => field.id), ['openai_char_Bob', 'openai_char_Carol']);
    assert.deepEqual(f.activeObservers(), [observer]);
    provider.dispose();
    provider.dispose();
    writes = f.dom.writes;
    observer.callback([]);
    assert.equal(f.dom.writes, writes);
    assert.equal(f.activeObservers().length, 0);
});

test('OpenAI disposal during delayed readiness cannot restore the observer or instructions UI', async () => {
    const f = fixture();
    const Provider = f.providers.OpenAI;
    const provider = new Provider();
    provider.dispose();
    const pending = pendingOpenAILoad(Provider, provider, { model: 'gpt-4o-mini-tts' });
    assert.equal(f.activeObservers().length, 0);
    provider.dispose();
    provider.dispose();
    const writes = f.dom.writes;
    pending.finish();
    await pending.loading;
    assert.equal(f.activeObservers().length, 0);
    assert.equal(f.dom.writes, writes);
});

test('OpenAI reload disconnects immediately and ignores old callbacks and out-of-order loads', async () => {
    const f = fixture();
    const Provider = f.providers.OpenAI;
    const provider = new Provider();
    await provider.loadSettings({ model: 'gpt-4o-mini-tts' });
    const [oldObserver] = f.activeObservers();
    const oldLoad = pendingOpenAILoad(Provider, provider, { model: 'gpt-4o-mini-tts' });
    assert.equal(f.activeObservers().length, 0);
    const newLoad = pendingOpenAILoad(Provider, provider, { model: 'gpt-4o-mini-tts' });
    let writes = f.dom.writes;
    oldObserver.callback([]);
    assert.equal(f.dom.writes, writes);
    newLoad.finish();
    await newLoad.loading;
    assert.equal(f.activeObservers().length, 1);
    const [currentObserver] = f.activeObservers();
    assert.notEqual(currentObserver, oldObserver);
    writes = f.dom.writes;
    oldObserver.callback([]);
    oldLoad.finish();
    await oldLoad.loading;
    assert.equal(f.dom.writes, writes);
    assert.deepEqual(f.activeObservers(), [currentObserver]);
    provider.dispose();
    assert.equal(f.activeObservers().length, 0);
});

test('repeated host-style switches leave only the current provider resources', async () => {
    const f = fixture();
    const staleCallbacks = [];
    let provider;
    for (let cycle = 0; cycle < 6; cycle++) {
        for (const name of ['Silero', 'XTTS', 'OpenAI']) {
            // The host disposes before replacing the settings UI and constructing the next provider.
            provider?.dispose();
            f.dom.replaceSettings();
            provider = new f.providers[name]();
            await provider.loadSettings(name === 'OpenAI' ? { model: 'gpt-4o-mini-tts' } : { provider_endpoint: manualEndpoint });
            assert.equal(f.clock.intervals.size, name === 'OpenAI' ? 0 : 1);
            assert.equal(f.activeObservers().length, name === 'OpenAI' ? 1 : 0);
            const writes = f.dom.writes;
            f.modules.push('tts');
            staleCallbacks.forEach(callback => callback());
            f.modules.length = 0;
            assert.equal(f.dom.writes, writes);
            assert.equal(f.endpointReads, 0);
            staleCallbacks.push(...[...f.clock.intervals.values()].map(timer => timer.callback), ...f.activeObservers().map(observer => observer.callback));
        }
    }
    provider.dispose();
    provider.dispose();
    const writes = f.dom.writes;
    f.modules.push('tts');
    staleCallbacks.forEach(callback => callback());
    f.clock.advance(10000);
    assert.equal(f.dom.writes, writes);
    assert.equal(f.clock.intervals.size, 0);
    assert.equal(f.activeObservers().length, 0);
});
