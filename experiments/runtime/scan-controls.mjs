import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const sha256 = source => createHash('sha256').update(source).digest('hex');

// SHA-256 of the original three-PR integration and its parent sources (LF).
// Check both stages so a stale inverse cannot silently benchmark the candidate.
const controls = {
    'public/scripts/world-info.js': {
        integrated: 'eac70256f59a955c34df68a1403cd3298c7e1cd471e26fe2f883edcbbfc83811',
        original: '5e1b6b030f299be61e28343997fbf10891ec978ba49b948454daa03e7917f38a',
        removeSharingAndPrefix(edit) {
            edit(/^import \{ pageBus \} from '\.\/util\/runtime-bus\.js';\n/gm);
            edit(/^        pageBus\.resetCompute\?\.\(\);\n/gm);
            edit(/^    \/\/ Only the trimmed chat messages[^]*?^    #chatPrefix = '';\n\n/gm);
            edit(/^        if \(depth !== this\.#chatDepth\) \{[^]*?^        let result = this\.#chatPrefix;/gm,
                '        let result = MATCHER + this.#depthBuffer.slice(this.#startDepth, depth).join(JOINER);');
            edit(/const compute = pageBus\.api\.version[^]*?: haystack\.toLowerCase\(\);/g,
                'this.#lowerHaystack = haystack.toLowerCase();');
        },
        removeLowercaseReuse(edit) {
            edit(/\/\/ Many keys and entries scan identical text[^]*?#lowerHaystack = '';/g, `/**
     * Gets a string that respects the case sensitivity setting
     * @param {string} str The string to transform
     * @param {WIScanEntry} entry The entry that triggered the scan
     * @returns {string} The transformed string
    */
    #transformString(str, entry) {
        const caseSensitive = entry.caseSensitive ?? world_info_case_sensitive;
        return caseSensitive ? str : str.toLowerCase();
    }`);
            edit(/const caseSensitive = entry\.caseSensitive \?\? world_info_case_sensitive;\n        if \(!caseSensitive\) \{[^]*?const transformedString = caseSensitive \? needle : needle\.toLowerCase\(\);/g,
                'haystack = this.#transformString(haystack, entry);\n        const transformedString = this.#transformString(needle, entry);');
        },
    },
    'src/function/worldinfo.ts': {
        integrated: '5665817223d9ce7499b712f2f2f4cec88c12d9d5754e3973ccc4cbb3f09dfae9',
        original: '7681354d011b16c5bfaab01bba212651dfd42edcf1fd85b3aea089d03f8ea02f',
        removeSharingAndPrefix(edit) {
            edit(/^function lowerScanText\(raw: string\): string \{[^]*?^\}\n\n/gm);
            edit(/lowerScanText\(text\.raw\)/g, 'text.raw.toLowerCase()');
        },
        removeLowercaseReuse(edit) {
            edit(/const trigger: ScanText = \{ raw: (.*) \};/g, 'const trigger = $1 as string;');
            edit(/\/\/ Shared only within one selection, including group scoring\.\ntype ScanText = .*;/g, `// Ignore Case
function transformString(str: string, entry: WorldInfoEntry) {
    const caseSensitive = entry.caseSensitive ?? world_info_case_sensitive;
    return caseSensitive ? str : str.toLowerCase();
}`);
            edit(/function matchKeys\(text: ScanText/g, 'function matchKeys(haystack: string');
            edit(/keyRegex\.test\(text\.raw\)/g, 'keyRegex.test(haystack)');
            edit(/const caseSensitive = entry\.caseSensitive \?\? world_info_case_sensitive;\n    const haystack = .*\n    const transformedString = .*;/g,
                'haystack = transformString(haystack, entry);\n    const transformedString = transformString(needle, entry);');
            edit(/function getScore\(bufferState: ScanText, entry: WorldInfoEntry\) \{/g,
                'function getScore(haystack: string, entry: WorldInfoEntry) {\n    const bufferState = haystack;');
        },
    },
    'bm25_engine.js': {
        integrated: '79cbd409ef5ab6d53763dbda8475a50018afb20c946c8006ee19a2264f79cdba',
        original: 'acec365d6662460230fa9685ad520fb57c45dde9efd46f80ff7e033d730e1ea4',
        removeLowercaseReuse(edit) {
            edit(/^        \/\/ 本次查询.*\n        let lowerQuery;\n/gm);
            edit(/lowerQuery \?\?= queryText\.toLowerCase\(\);\n +return lowerQuery\.includes/g, 'return queryText.toLowerCase().includes');
        },
    },
};

export function reconstruct(source, file, stage) {
    const control = controls[file];
    source = source.replaceAll('\r\n', '\n');
    function edit(pattern, replacement = '') {
        assert.equal(source.match(pattern)?.length ?? 0, 1, `${file}: expected exactly one ${pattern}`);
        source = source.replace(pattern, replacement);
    }
    // Undo the linear book accumulation and allocation-free word check
    // before verifying the original controls. Keep both SHA checks intact.
    if (file === 'public/scripts/world-info.js' || file === 'src/function/worldinfo.ts') {
        edit(/^( +)if \(\/\\s\/\.test\(transformedString\)\) \{/gm,
            '$1const keyWords = transformedString.split(/\\s+/);\n\n$1if (keyWords.length > 1) {');
        if (file === 'public/scripts/world-info.js') {
            for (const name of ['worldsToSearch', 'selected_world_info']) {
                edit(new RegExp('const entries = \\[\\];\\n    for \\(const worldName of ' + name + '\\)', 'g'),
                    'let entries = [];\n    for (const worldName of ' + name + ')');
            }
            source = source.replaceAll('for (const entry of newEntries) entries.push(entry);', 'entries = entries.concat(newEntries);');
        } else {
            edit(/const results: WorldInfoEntry\[\] = \[\];/g, 'let results: WorldInfoEntry[] = [];');
            edit(/for \(const entry of worldInfo\) results.push\(entry\);/g, 'results = results.concat(worldInfo);');
        }
    }
    control.removeSharingAndPrefix?.(edit);
    assert.equal(sha256(source), control.integrated, `${file}: integrated control mismatch; check SCAN-BASELINE.md`);
    if (stage === 'original') {
        control.removeLowercaseReuse(edit);
        assert.equal(sha256(source), control.original, `${file}: original control mismatch; check SCAN-BASELINE.md`);
    }
    return source;
}
