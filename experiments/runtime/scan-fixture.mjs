import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { basename, resolve } from 'node:path';
import _ from 'lodash';
import { pageBus } from '../../public/scripts/util/runtime-bus.js';
import { reconstruct, sha256 } from './scan-controls.mjs';

function block(source, start, last = start) {
    const first = source.indexOf(start);
    const tail = source.indexOf(last, first);
    const end = source.indexOf('\n}', tail);
    assert(first >= 0 && tail >= first && end > tail, `Missing block: ${start}`);
    return source.slice(first, end + 2).replace(/^export /, '');
}

function reader(version, transform = source => source) {
    function read(repo, file) {
        const control = version === 'original' || version === 'integrated';
        let source = version === 'HEAD' ? execFileSync('git', ['-C', repo, 'show', `HEAD:${file}`], { encoding: 'utf8' })
            : readFileSync(control || version === 'worktree' ? resolve(repo, file) : resolve(version, basename(file)), 'utf8');
        if (control) source = reconstruct(source, file, version);
        console.log(version, file, sha256(source));
        return transform(source, file);
    }
    return read;
}

export function loadScans({ bus = pageBus, context = () => ({ bus: bus.api }), read = reader('worktree') } = {}) {
    const host = read('.', 'public/scripts/world-info.js');
    const template = read('../ST-Prompt-Template', 'src/function/worldinfo.ts');
    const common = `
        const world_info_case_sensitive = false, world_info_match_whole_words = false;
        const world_info_depth = 2, MAX_SCAN_DEPTH = 1000, escapeRegex = _.escapeRegExp;
        const substituteParams = x => x, getWorldInfoSorter = () => () => 0;
        ${block(host, 'export const scan_state =')};
        ${block(host, 'export const world_info_logic =')};
        ${block(host, 'export function parseRegexFromString(')}
    `;
    const BufferClass = Function('_', 'pageBus', common + 'return ' + block(host, 'class WorldInfoBuffer'))(_, bus);
    const selection = block(template, 'export function selectActivatedEntries(', 'function getScore(');
    const select = Function('_', 'SillyTavern', common + stripTypeScriptTypes(selection) + ';return selectActivatedEntries')(_, { getContext: context });
    return { BufferClass, select };
}

export function load(version, transform) {
    const read = reader(version, transform);
    const { BufferClass, select } = loadScans({ read });
    const rag = read('../anima-rag', 'bm25_engine.js');

    // Never open a real index. MiniSearch and collection filtering are real;
    // replace disk, Jieba sync and pipeline logging, not search or ranking.
    const require = createRequire(resolve('../anima-rag/bm25_engine.js'));
    const MiniSearch = require('minisearch');
    const module = {};
    const dependencies = { fs: { existsSync: () => true }, 'jieba-wasm': {}, './memory_store': {} };
    const local = name => dependencies[name] ?? require(name);
    Function('module', 'require', '__dirname', 'process', 'console', rag)(module, local, '.', { env: {} }, { log() {} });
    const engine = module.exports;
    engine._syncJieba = () => {};
    const queries = [];
    for (const db of ['a', 'b']) {
        const index = new MiniSearch({ fields: ['text'], storeFields: ['tags', 'index', 'timestamp', '_source_db'] });
        index.addAll(['red', 'blue', 'green'].map((word, i) => ({
            id: `${db}${i}`, index: `1_${i}`, timestamp: 3 - i, _source_db: db,
            text: `alpha ${word}`, tags: [word, word.toUpperCase()],
        })));
        engine.activeIndexes.set(db, { search(query, options) {
            queries.push([db, query]);
            return index.search(query, options);
        } });
    }
    return { BufferClass, select, engine, queries };
}
