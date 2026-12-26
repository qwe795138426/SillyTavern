import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from '@adobe/css-tools';
import { createExtensionServices, mountServiceCenter } from '../public/scripts/extension-services.js';
import { subscribeBackgroundPolling } from '../public/scripts/util/background-polling.js';

test('interface CSS parses and respects user stylesheet precedence', () => {
    const css = readFileSync(new URL('../public/css/interface.css', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const { stylesheet } = parse(css);
    assert.deepEqual(stylesheet.parsingErrors, []);
    assert.match(html, /href="css\/interface\.css">\s*<link [^>]*href="css\/user\.css">/);
});

test('a failed native close cannot strand either service center node', t => {
    const mounted = new Set();
    const add = node => mounted.add(node);
    globalThis.document = {
        body: { prepend: add, append: add },
        getElementById: () => null,
        createElement: () => Object.assign(new EventTarget(), {
            dataset: {}, setAttribute() {}, append() {},
            close() { throw Error('synthetic close'); },
            remove() { mounted.delete(this); },
        }),
    };
    t.after(() => { delete globalThis.document; });
    const unmount = mountServiceCenter({});
    assert.equal(mounted.size, 2);
    assert.throws(unmount, /synthetic close/);
    assert.equal(mounted.size, 0);
});

test('service invalidations are host-only, coalesced and detached before delivery', async () => {
    const host = createExtensionServices();
    assert.equal(host.api.observe, undefined);
    const frames = [];
    host.observe(() => { throw Error('synthetic'); });
    const off = host.observe((...args) => {
        assert.equal(args.length, 0);
        frames.push(host.diagnostics());
    });
    const gate = Promise.withResolvers();
    const unregister = host.api.register('private-owner', { id: 'private-service', version: 1 }, () => () => gate.promise);
    host.api.register('other', { id: 'other', version: 1 }, () => () => {});
    await Promise.resolve();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].length, 2);
    assert(!JSON.stringify(frames).includes('private'));
    const handle = await host.api.resolve('private-service', 1);
    const running = handle.call();
    await Promise.resolve();
    assert.equal(frames.at(-1)[0].calls, 1);
    gate.resolve('done');
    assert.equal(await running, 'done');
    await Promise.resolve();
    assert.equal(frames.at(-1)[0].calls, 0);
    const count = frames.length;
    unregister();
    off();
    await Promise.resolve();
    assert.equal(frames.length, count);
    host.observe(() => frames.push('late'));
    host.disable('other');
    host.close();
    await Promise.resolve();
    assert.equal(frames.length, count);
});

test('one failed poll or lifecycle callback cannot stop other subscribers or expose error contents', async t => {
    globalThis.document = Object.assign(new EventTarget(), { hidden: false });
    globalThis.window = new EventTarget();
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));
    const calls = [];
    const fail = () => { throw Error('private-input'); };
    const bad = subscribeBackgroundPolling({ pause: fail, resume: fail, pageHide: fail, pageShow: fail });
    const good = subscribeBackgroundPolling({ pause: () => calls.push('pause'), resume: () => calls.push('resume'),
        pageHide: () => calls.push('hide'), pageShow: () => calls.push('show') });
    assert.equal(bad.schedule(fail, NaN), undefined);
    bad.schedule(fail, 0);
    good.schedule(() => calls.push('first'), 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    bad.schedule(async () => fail(), 0);
    good.schedule(() => calls.push('second'), 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    assert.deepEqual(calls, ['first', 'second', 'pause', 'hide', 'show', 'resume']);
    bad.dispose();
    good.dispose();
    assert.ok(warnings.length > 0);
    assert(!JSON.stringify(warnings).includes('private-input'));
});
