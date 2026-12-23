import { readFileSync } from 'node:fs';
import { parse } from 'acorn';

// Keep the nested jQuery callbacks and the actual GC -> generateText call together.
function extract(file, name) {
    const source = readFileSync(new URL(`../../../Anima-Memory-System/scripts/${file}.js`, import.meta.url), 'utf8');
    const ast = parse(source, { sourceType: 'module', ecmaVersion: 'latest' });
    const functions = ast.body.map(node => node.declaration ?? node);
    const scope = file === 'status' ? functions.find(fn => fn.id?.name === 'initStatusSettings').body.body : functions;
    const fn = scope.find(node => node.id?.name === name);
    return source.slice(fn.start, fn.end);
}

export const calibration = [extract('status_logic', 'executeGCProcess'), extract('status', 'initGCModule'), 'initGCModule();'].join('\n');
