// node --experimental-vm-modules --test tests/extension-entry.test.mjs
// Check the installed manifests and published entry points without running the host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

const third = new URL('../public/scripts/extensions/third-party/', import.meta.url);
const preset = new URL('../data/default-user/extensions/advanced-preset/', import.meta.url);
const read = url => fs.readFileSync(url, 'utf8');
const syntax = source => parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body;
const exportsByPath = new Map();
function directExports(url) {
    if (!exportsByPath.has(url.href)) {
        const names = new Set();
        for (const node of syntax(read(url))) {
            if (node.type === 'ExportDefaultDeclaration') names.add('default');
            if (node.type !== 'ExportNamedDeclaration') continue;
            if (node.declaration?.id) names.add(node.declaration.id.name);
            for (const d of node.declaration?.declarations ?? []) if (d.id.name) names.add(d.id.name);
            for (const spec of node.specifiers) names.add(spec.exported.name);
        }
        exportsByPath.set(url.href, names);
    }
    return exportsByPath.get(url.href);
}

for (const name of ['Anima-Memory-System', 'Extension-WebSearch', 'JS-Slash-Runner', 'ST-Memory-Context', 'ST-Prompt-Template', 'Vertex-Custom-Models', 'advanced-preset']) {
    test(`${name}: published entry resolves its direct imports against installed sources`, async t => {
        const dir = name === 'advanced-preset' ? preset : new URL(`${name}/`, third);
        const manifest = JSON.parse(read(new URL('manifest.json', dir)));
        const entry = new URL(manifest.js, dir);
        const source = read(entry);
        const imports = syntax(source).filter(node => node.type === 'ImportDeclaration');
        for (const node of imports) {
            const available = directExports(new URL(node.source.value, entry));
            for (const spec of node.specifiers) {
                if (spec.type === 'ImportNamespaceSpecifier') continue;
                const symbol = spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported.name;
                assert.ok(available.has(symbol), `${node.source.value} does not export ${symbol}`);
            }
        }
        if (manifest.generate_interceptor) {
            const registered = source.includes(manifest.generate_interceptor) || imports.some(node =>
                node.source.value.startsWith('./') && read(new URL(node.source.value, entry)).includes(manifest.generate_interceptor));
            assert.ok(registered, `Missing interceptor ${manifest.generate_interceptor}`);
        }
        if (dir === preset) {
            const { id } = JSON.parse(read(new URL('dist/build.json', dir)));
            assert.ok(id && source.includes(id));
        }
        // Link the real entry with inert modules exposing only names actually
        // found on disk. No DOM, timers, extension initialization or network.
        if (vm.SourceTextModule) {
            const mod = new vm.SourceTextModule(source, { identifier: entry.href });
            await mod.link(spec => new vm.SyntheticModule([...directExports(new URL(spec, entry))], () => {}));
            assert.equal(mod.status, 'linked');
        }
        t.diagnostic(`${manifest.version} ${manifest.js}, ${imports.length} static imports, VM linked=${Boolean(vm.SourceTextModule)}`);
    });
}
