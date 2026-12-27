import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { initComposerViewport } from '../public/scripts/util/composer-viewport.js';

const ACTIVE = 'composer-viewport-active';
const HEIGHT = '--composer-viewport-height';

class FakeTarget {
    listeners = new Map();
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }
    emit(type) {
        for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, target: this });
    }
    get listenerCount() {
        return [...this.listeners.values()].reduce((count, listeners) => count + listeners.size, 0);
    }
}

function fixture(t, options = {}) {
    const scene = {
        height: 800, width: 390, barHeight: 40, coarse: true, ios: false,
        panelTop: null, panelHeight: null, panelLeft: 0, panelWidth: null,
        userMaxHeight: null, paddingBottom: 0, formHeight: 50,
        ...options,
    };
    const metrics = { reads: [], writes: [] };
    const observers = [];
    const resizers = [];
    function changed(target, attributeName) {
        for (const observer of observers) {
            if (observer.targets.get(target)?.attributeFilter.includes(attributeName)) {
                observer.records.push({ target, attributeName });
            }
        }
    }
    function element(id) {
        const target = new FakeTarget();
        const classes = new Set();
        const properties = new Map();
        const attributes = new Map();
        target.id = id;
        target.computed = {};
        target.classList = {
            contains: value => classes.has(value),
            add(value) {
                if (classes.has(value)) return;
                classes.add(value);
                metrics.writes.push([id, 'class+', value]);
                changed(target, 'class');
            },
            remove(value) {
                if (!classes.delete(value)) return;
                metrics.writes.push([id, 'class-', value]);
                changed(target, 'class');
            },
        };
        target.style = {
            [Symbol.iterator]: () => properties.keys(),
            getPropertyValue: name => properties.get(name)?.value ?? '',
            getPropertyPriority: name => properties.get(name)?.priority ?? '',
            setProperty(name, value, priority = '') {
                properties.set(name, { value, priority });
                metrics.writes.push([id, name, value, priority]);
                changed(target, 'style');
            },
            removeProperty(name) {
                const value = properties.get(name)?.value ?? '';
                properties.delete(name);
                metrics.writes.push([id, name, '']);
                changed(target, 'style');
                return value;
            },
        };
        target.getAttribute = name => attributes.get(name) ?? null;
        target.setAttribute = (name, value) => { attributes.set(name, value); changed(target, name); };
        target.matches = selector => selector.split(',').some(part => classes.has(part.trim().slice(1)));
        return target;
    }
    const body = element('body');
    const panel = element('sheld');
    const input = element('send_textarea');
    const form = element('form_sheld');
    const composer = element('send_form');
    const bar = element('top-settings-holder');
    const elements = [body, panel, input, form, composer, bar];
    const box = (top, height, left = 0, width = scene.width) => ({ top, height, bottom: top + height, left, width, right: left + width });
    body.getBoundingClientRect = () => { metrics.reads.push('body'); return box(0, scene.height); };
    bar.getBoundingClientRect = () => { metrics.reads.push('bar'); return box(0, scene.barHeight); };
    form.getBoundingClientRect = () => { metrics.reads.push('form'); return box(0, scene.formHeight); };
    // Only model the native height and this helper's max-height rule, not its eligibility algorithm.
    function maxHeight() {
        let cap = scene.userMaxHeight ?? (scene.ios ? Infinity : scene.height - scene.barHeight - 1);
        if (scene.userMaxHeight === null && panel.classList.contains(ACTIVE) && mobile.matches
            && !body.matches('.waifuMode, .movingUI')) {
            cap = parseFloat(panel.style.getPropertyValue(HEIGHT)) || cap;
        }
        return cap;
    }
    panel.getBoundingClientRect = () => {
        metrics.reads.push('panel');
        const naturalHeight = parseFloat(panel.style.getPropertyValue('height')) || scene.panelHeight
            || scene.height - (scene.ios ? 36 : scene.barHeight + 1);
        return box(scene.panelTop ?? scene.barHeight, Math.max(scene.ios ? 0 : 100, Math.min(naturalHeight, maxHeight())), scene.panelLeft, scene.panelWidth ?? scene.width);
    };
    const doc = { body, activeElement: body, getElementById: id => elements.find(el => el.id === id) ?? null };
    const viewport = Object.assign(new FakeTarget(), { height: 800, offsetTop: 0, scale: 1 });
    const mobile = new FakeTarget();
    Object.defineProperty(mobile, 'matches', { get: () => scene.coarse && scene.width <= 1000 });
    const frames = new Map();
    let nextFrame = 0;
    const win = Object.assign(new FakeTarget(), {
        document: doc,
        visualViewport: options.unsupported ? undefined : viewport,
        navigator: { maxTouchPoints: 1 },
        CSS: { supports: (property, value) => property === '-webkit-touch-callout' && value === 'none' && scene.ios },
        matchMedia(query) {
            assert.equal(query, '(max-width: 1000px) and (pointer: coarse)');
            return mobile;
        },
        requestAnimationFrame(callback) { const id = nextFrame++; frames.set(id, callback); return id; },
        cancelAnimationFrame(id) { frames.delete(id); },
        getComputedStyle(el) {
            metrics.reads.push(`${el.id}:style`);
            const cap = el === panel ? maxHeight() : Infinity;
            return {
                position: el === panel ? 'absolute' : 'static', display: 'flex', flexDirection: 'column',
                boxSizing: 'border-box', transform: 'none', minHeight: scene.ios ? '0px' : '100px',
                maxHeight: Number.isFinite(cap) ? `${cap}px` : 'none',
                paddingTop: '0px', paddingBottom: `${scene.paddingBottom}px`, borderTopWidth: '0px', borderBottomWidth: '0px', ...el.computed,
            };
        },
        MutationObserver: class {
            targets = new Map();
            records = [];
            constructor(callback) { this.callback = callback; observers.push(this); }
            observe(target, config) { this.targets.set(target, config); }
            takeRecords() { return this.records.splice(0); }
            disconnect() { this.targets.clear(); this.records = []; }
        },
        ResizeObserver: class {
            targets = new Set();
            constructor(callback) { this.callback = callback; resizers.push(this); }
            observe(target) { this.targets.add(target); }
            disconnect() { this.targets.clear(); }
        },
    });
    if (options.initiallyFocused) doc.activeElement = input;
    const dispose = initComposerViewport(win);
    t.after(dispose);
    return {
        scene, metrics, body, panel, input, form, composer, bar, doc, viewport, mobile, win, frames, observers, resizers, dispose,
        focus() { doc.activeElement = input; input.emit('focus'); },
        blur() { doc.activeElement = body; input.emit('blur'); },
        flush() {
            const pending = [...frames.values()];
            frames.clear();
            for (const callback of pending) callback();
        },
        mutations() {
            for (const observer of observers) {
                const records = observer.takeRecords();
                if (records.length) observer.callback(records);
            }
        },
        resizeLayout(target) {
            for (const observer of resizers) {
                if (observer.targets.has(target)) observer.callback([{ target }]);
            }
        },
        get active() { return panel.classList.contains(ACTIVE); },
        get cap() { return panel.style.getPropertyValue(HEIGHT); },
    };
}

function openKeyboard(f, height = 500, offsetTop = 0) {
    f.viewport.height = height;
    f.viewport.offsetTop = offsetTop;
    f.focus();
    f.viewport.emit('resize');
    f.flush();
}

function assertRestored(f) {
    assert.equal(f.active, false);
    assert.equal(f.cap, '');
}

test('unfocused, unsupported and unobstructed layouts are untouched', async t => {
    for (const kind of ['unfocused', 'unsupported', 'unobstructed', 'small fluctuation', 'offset covers the bottom']) {
        await t.test(kind, t => {
            const f = fixture(t, { unsupported: kind === 'unsupported' });
            f.viewport.height = kind === 'small fluctuation' ? 735 : kind === 'unobstructed' ? 800 : 500;
            if (kind === 'offset covers the bottom') f.viewport.offsetTop = 300;
            if (kind !== 'unfocused') f.focus();
            f.viewport.emit('resize');
            f.flush();
            assertRestored(f);
            assert.deepEqual(f.metrics.writes, []);
        });
    }
});

test('meaningful obstruction caps the panel without changing textarea, body or manual input sizing', t => {
    const f = fixture(t);
    f.input.style.setProperty('height', '110px');
    f.input.style.setProperty('max-height', '300px', 'important');
    f.metrics.writes.length = 0;
    openKeyboard(f);
    assert.equal(f.cap, '460px');
    assert.equal(f.panel.getBoundingClientRect().bottom, 500);
    assert.equal(f.input.style.getPropertyValue('height'), '110px');
    assert.equal(f.input.style.getPropertyPriority('max-height'), 'important');
    assert.deepEqual(f.metrics.writes, [['sheld', HEIGHT, '460px', ''], ['sheld', 'class+', ACTIVE]]);
});

test('visual bottom includes offsetTop and follows viewport scrolling', t => {
    const f = fixture(t);
    openKeyboard(f, 460, 80);
    assert.equal(f.cap, '500px');
    assert.equal(f.panel.getBoundingClientRect().bottom, 540);
    f.viewport.offsetTop = 120;
    f.viewport.emit('scroll');
    f.flush();
    assert.equal(f.cap, '540px');
    assert.equal(f.panel.getBoundingClientRect().bottom, 580);
});

test('already-resized dvh is not shrunk again, even if the visual viewport is shorter', t => {
    const f = fixture(t, { height: 500 });
    openKeyboard(f, 420, 80);
    assertRestored(f);
    assert.deepEqual(f.metrics.writes, []);
});

test('a native layout resize while active releases the cap without oscillation', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.scene.height = 500;
    f.resizeLayout(f.body);
    f.win.emit('resize');
    f.flush();
    assertRestored(f);
    const writes = f.metrics.writes.length;
    for (let i = 0; i < 5; i++) {
        f.viewport.emit('resize');
        f.resizeLayout(f.body);
        f.flush();
    }
    assert.equal(f.metrics.writes.length, writes);
    assert.equal(f.panel.getBoundingClientRect().height, 459);
});

test('partial native resize uses only the remaining obstruction, never a cumulative subtraction', t => {
    const f = fixture(t);
    openKeyboard(f, 400);
    f.scene.height = 700;
    f.resizeLayout(f.body);
    f.flush();
    assert.equal(f.cap, '360px');
    assert.equal(f.panel.getBoundingClientRect().bottom, 400);
    f.viewport.height = 450;
    f.viewport.emit('resize');
    f.flush();
    assert.equal(f.cap, '410px');
});

test('fine pointer, desktop width, no touch and zoom are excluded', async t => {
    const cases = [
        ['fine pointer', f => { f.scene.coarse = false; }],
        ['desktop', f => { f.scene.width = 1200; }],
        ['no touch', f => { f.win.navigator.maxTouchPoints = 0; }],
        ['zoom in', f => { f.viewport.scale = 1.2; }],
        ['zoom out', f => { f.viewport.scale = 0.8; }],
        ['invalid scale', f => { f.viewport.scale = NaN; }],
    ];
    for (const [name, change] of cases) {
        await t.test(name, t => {
            const f = fixture(t);
            change(f);
            openKeyboard(f);
            assertRestored(f);
            assert.deepEqual(f.metrics.writes, []);
        });
    }
});

test('desktop typing does not subscribe to layout changes or schedule frames', t => {
    const f = fixture(t);
    f.scene.coarse = false;
    f.focus();
    f.viewport.emit('resize');
    assert.equal(f.frames.size, 0);
    for (const observer of f.resizers) assert.equal(observer.targets.size, 0);
    f.scene.coarse = true;
    f.mobile.emit('change');
    assert.equal(f.frames.size, 1);
    f.scene.coarse = false;
    f.mobile.emit('change');
    assert.equal(f.frames.size, 0);
    for (const observer of f.resizers) assert.equal(observer.targets.size, 0);
});

test('unit-scale rounding is tolerated and pointer/zoom changes restore active state', t => {
    const f = fixture(t);
    f.viewport.scale = 1.001;
    openKeyboard(f);
    assert.equal(f.active, true);
    f.scene.coarse = false;
    f.mobile.emit('change');
    f.flush();
    assertRestored(f);
    f.scene.coarse = true;
    f.mobile.emit('change');
    f.flush();
    assert.equal(f.active, true);
    f.viewport.scale = 1.1;
    f.viewport.emit('resize');
    f.flush();
    assertRestored(f);
});

test('visual novel, moving UI, custom positioning and manual panel dimensions are excluded', async t => {
    const cases = [
        ['visual novel', f => f.body.classList.add('waifuMode')],
        ['moving UI', f => f.body.classList.add('movingUI')],
        ['resizing', f => f.panel.classList.add('resizing')],
        ['dragging', f => f.panel.setAttribute('data-dragged', 'true')],
        ['manual height', f => f.panel.style.setProperty('height', '759px')],
        ['manual width', f => f.panel.style.setProperty('width', '390px')],
        ['logical size', f => f.panel.style.setProperty('block-size', '759px')],
        ['manual inset', f => f.panel.style.setProperty('inset', '40px 0 0')],
        ['custom stylesheet height', f => { f.scene.panelHeight = 600; }],
        ['custom stylesheet top', f => { f.scene.panelTop = 100; }],
        ['custom stylesheet left', f => { f.scene.panelLeft = 20; }],
        ['custom stylesheet width', f => { f.scene.panelWidth = 300; }],
        ['fixed position', f => { f.panel.computed.position = 'fixed'; }],
        ['transform', f => { f.panel.computed.transform = 'translateY(20px)'; }],
        ['non-flex layout', f => { f.panel.computed.display = 'grid'; }],
        ['fixed composer wrapper', f => { f.form.computed.position = 'fixed'; }],
        ['fixed send form', f => { f.composer.computed.position = 'fixed'; }],
        ['positioned textarea', f => { f.input.computed.position = 'absolute'; }],
    ];
    for (const [name, change] of cases) {
        await t.test(name, t => {
            const f = fixture(t);
            change(f);
            const writes = f.metrics.writes.length;
            openKeyboard(f);
            assertRestored(f);
            assert.equal(f.metrics.writes.length, writes);
        });
    }
});

test('mode and manual style mutations restore promptly without replacing foreign state', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.body.classList.add('movingUI');
    f.mutations();
    f.flush();
    assertRestored(f);
    f.body.classList.remove('movingUI');
    f.mutations();
    f.flush();
    assert.equal(f.active, true);
    f.panel.style.setProperty('height', '600px', 'important');
    f.panel.style.setProperty('color', 'red');
    f.panel.classList.add('user-layout');
    f.mutations();
    f.flush();
    assertRestored(f);
    assert.equal(f.panel.style.getPropertyValue('height'), '600px');
    assert.equal(f.panel.style.getPropertyPriority('height'), 'important');
    assert.equal(f.panel.style.getPropertyValue('color'), 'red');
    assert.equal(f.panel.classList.contains('user-layout'), true);
});

test('composer positioning changes during focus restore without waiting for a viewport event', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.composer.computed.position = 'fixed';
    f.composer.style.setProperty('position', 'fixed');
    f.mutations();
    assert.equal(f.frames.size, 1);
    f.flush();
    assertRestored(f);
    assert.equal(f.composer.style.getPropertyValue('position'), 'fixed');
});

test('iOS PWA padding survives activation and restoration, including large top bar settings', t => {
    const f = fixture(t, { ios: true, barHeight: 56, paddingBottom: 34 });
    f.body.classList.add('PWA');
    f.panel.style.setProperty('padding-bottom', 'max(env(safe-area-inset-bottom), 15px)');
    openKeyboard(f, 480, 40);
    assert.equal(f.cap, '464px');
    assert.equal(f.panel.getBoundingClientRect().bottom - f.scene.paddingBottom, 486);
    f.blur();
    assertRestored(f);
    assert.equal(f.panel.style.getPropertyValue('padding-bottom'), 'max(env(safe-area-inset-bottom), 15px)');
    assert.equal(f.body.classList.contains('PWA'), true);
});

test('do not force a manual tall composer into less space than its existing size and inset', t => {
    const f = fixture(t, { ios: true, paddingBottom: 34, formHeight: 300 });
    openKeyboard(f, 350);
    assertRestored(f);
    assert.deepEqual(f.metrics.writes, []);
});

test('form-only resizes release and reapply the cap as the composer crosses the available height', t => {
    const f = fixture(t, { ios: true, paddingBottom: 34, formHeight: 300 });
    openKeyboard(f, 380);
    assert.equal(f.cap, '340px');

    function resizeForm(height) {
        f.scene.formHeight = height;
        f.resizeLayout(f.form);
        f.resizeLayout(f.form);
        assert.equal(f.frames.size, 1);
        f.flush();
        const writes = f.metrics.writes.length;
        f.resizeLayout(f.form);
        f.flush();
        assert.equal(f.metrics.writes.length, writes);
    }

    resizeForm(310);
    assertRestored(f);
    resizeForm(300);
    assert.equal(f.active, true);
    assert.equal(f.cap, '340px');
});

test('viewport bursts coalesce into one read phase and repeated updates do not rewrite or oscillate', t => {
    const f = fixture(t);
    f.viewport.height = 500;
    f.focus();
    for (let i = 0; i < 20; i++) {
        f.viewport.emit('resize');
        f.viewport.emit('scroll');
        f.win.emit('resize');
    }
    assert.equal(f.frames.size, 1);
    assert.deepEqual(f.metrics.reads, []);
    f.flush();
    assert.equal(f.metrics.reads.filter(read => read === 'panel').length, 1);
    f.mutations();
    assert.equal(f.frames.size, 0, 'owned style writes do not schedule a new measurement');
    const writes = f.metrics.writes.length;
    for (let i = 0; i < 10; i++) {
        f.viewport.emit('resize');
        f.resizeLayout(f.panel);
        f.flush();
        assert.equal(f.cap, '460px');
    }
    assert.equal(f.metrics.writes.length, writes);
});

test('obstruction removal and blur restore; blur also cancels pending work', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.viewport.height = 800;
    f.viewport.emit('resize');
    f.flush();
    assertRestored(f);
    openKeyboard(f);
    f.viewport.emit('resize');
    assert.equal(f.frames.size, 1);
    f.blur();
    assertRestored(f);
    assert.equal(f.frames.size, 0);
    assert.equal(f.observers[0].targets.size, 0);
    assert.equal(f.resizers[0].targets.size, 0);
    f.viewport.emit('resize');
    assert.equal(f.frames.size, 0);
});

test('preexisting helper names and externally replaced properties are never removed', async t => {
    for (const kind of ['preexisting property', 'preexisting class', 'new value', 'new priority']) {
        await t.test(kind, t => {
            const f = fixture(t);
            if (kind === 'preexisting property') f.panel.style.setProperty(HEIGHT, '700px', 'important');
            if (kind === 'preexisting class') f.panel.classList.add(ACTIVE);
            openKeyboard(f);
            if (kind === 'new value') f.panel.style.setProperty(HEIGHT, '600px');
            if (kind === 'new priority') f.panel.style.setProperty(HEIGHT, f.cap, 'important');
            const value = f.cap;
            const priority = f.panel.style.getPropertyPriority(HEIGHT);
            f.mutations();
            f.flush();
            f.blur();
            f.dispose();
            assert.equal(f.cap, value);
            assert.equal(f.panel.style.getPropertyPriority(HEIGHT), priority);
            assert.equal(f.active, kind === 'preexisting class');
        });
    }
});

test('later stylesheet max-height overrides are respected rather than fought', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.scene.userMaxHeight = 300;
    f.resizeLayout(f.panel);
    f.flush();
    assertRestored(f);
    f.viewport.emit('resize');
    f.flush();
    assertRestored(f);
    assert.equal(f.panel.getBoundingClientRect().height, 300);
});

for (const reset of ['blur', 'mobile media re-entry']) test(`later max-height:none does not churn while focused and resets on ${reset}`, t => {
    const f = fixture(t);
    openKeyboard(f);
    f.scene.userMaxHeight = Infinity;
    f.resizeLayout(f.panel);
    f.flush();
    assertRestored(f);
    const writes = f.metrics.writes.length;
    for (const height of [490, 510, 480, 500]) {
        f.viewport.height = height;
        f.viewport.emit('resize');
        f.viewport.emit('scroll');
        f.resizeLayout(f.panel);
        f.flush();
        assertRestored(f);
        assert.equal(f.metrics.writes.length, writes, 'a defeated cap must not be reapplied on each viewport change');
    }
    if (reset === 'blur') f.blur();
    else {
        f.scene.width = 1200;
        f.mobile.emit('change');
        f.flush();
    }
    assertRestored(f);
    f.scene.userMaxHeight = null;
    if (reset === 'blur') f.focus();
    else {
        f.scene.width = 390;
        f.mobile.emit('change');
    }
    f.flush();
    assert.equal(f.cap, '460px');
    assert.equal(f.panel.getBoundingClientRect().bottom, 500);
    f.blur();
    assertRestored(f);
});

test('pagehide restores and suspends pending work; pageshow supports a focused bfcache return', t => {
    const f = fixture(t, { initiallyFocused: true });
    f.viewport.height = 500;
    f.flush();
    assert.equal(f.active, true);
    f.viewport.emit('resize');
    const stale = [...f.frames.values()][0];
    f.win.emit('pagehide');
    assertRestored(f);
    assert.equal(f.frames.size, 0);
    f.viewport.emit('resize');
    f.input.emit('focus');
    stale();
    assert.equal(f.frames.size, 0);
    assertRestored(f);
    f.win.emit('pageshow');
    assert.equal(f.frames.size, 1);
    f.flush();
    assert.equal(f.cap, '460px');
});

test('disposal is idempotent and removes all listeners, observers and animation frames', t => {
    const f = fixture(t);
    openKeyboard(f);
    f.viewport.emit('resize');
    const stale = [...f.frames.values()][0];
    f.dispose();
    f.dispose();
    assertRestored(f);
    assert.equal(f.frames.size, 0);
    for (const target of [f.input, f.viewport, f.win, f.mobile]) assert.equal(target.listenerCount, 0);
    for (const observer of [...f.observers, ...f.resizers]) assert.equal(observer.targets.size, 0);
    f.viewport.emit('resize');
    f.win.emit('pageshow');
    stale();
    assert.equal(f.frames.size, 0);
    assertRestored(f);
});

test('integration stays local, initializes once and retains the existing viewport meta and cascade', async () => {
    const [script, css, html] = await Promise.all([
        readFile(new URL('../public/script.js', import.meta.url), 'utf8'),
        readFile(new URL('../public/css/interface.css', import.meta.url), 'utf8'),
        readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    ]);
    assert.equal(script.match(/initComposerViewport\(\);/g)?.length, 1);
    assert.match(script, /import \{ initComposerViewport \} from '\.\/scripts\/util\/composer-viewport\.js';/);
    assert.match(css, /:where\(body:not\(\.waifuMode, \.movingUI\)\) #sheld:where\(\.composer-viewport-active\) \{\s*max-height: var\(--composer-viewport-height\);\s*\}/);
    assert.ok(html.indexOf('href="css/interface.css"') < html.indexOf('href="css/user.css"'));
    assert.match(html, /<meta name="viewport" content="width=device-width, viewport-fit=cover, initial-scale=1, maximum-scale=1\.0, user-scalable=no, interactive-widget=resizes-content">/);
});
