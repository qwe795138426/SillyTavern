import { readFileSync } from 'node:fs';
import { findAffectedDocuments } from './rag/dictionary_reindex.js';

const binary = new URL('./select.wasm', import.meta.url);

// Same input order and literal, case-sensitive match as findAffectedDocuments.
// Unpaired surrogates would silently turn into U+FFFD during UTF-8 conversion.
function select(wasm, fields, terms) {
    const words = (Array.isArray(terms) ? terms : []).map(term => String(term).trim()).filter(Boolean);
    if (!words.length) return [];
    const docs = Object.values(fields || {});
    const payload = words.concat(docs.map(doc => typeof doc?.text === 'string' ? doc.text : ''));
    let size = docs.length;
    for (const text of payload) {
        if (!text.isWellFormed()) throw new Error('utf16');
        size += 4 + Buffer.byteLength(text);
        if (size > 16 * 1024 * 1024) throw new Error('limit');
    }
    const ptr = wasm.reserve(size);
    const bytes = Buffer.from(wasm.memory.buffer, ptr, size);
    bytes.fill(255, 0, docs.length);
    let offset = docs.length;
    for (const text of payload) {
        const length = bytes.write(text, offset + 4);
        bytes.writeUInt32LE(length, offset);
        offset += 4 + length;
    }
    wasm.select(docs.length, words.length);
    // The kernel can grow linear memory while building the term table.
    const flags = new Uint8Array(wasm.memory.buffer, ptr, docs.length);
    return docs.filter((_, i) => {
        if (flags[i] > 1) throw new Error('flag');
        return flags[i] === 1;
    });
}

export function openSelector(engine = 'js', { file = binary, abi = 1 } = {}) {
    let wasm;
    let failure;
    if (engine === 'wasm') {
        try {
            const module = new WebAssembly.Module(readFileSync(file));
            const instance = new WebAssembly.Instance(module, {});
            if (instance.exports.abi() !== abi) throw new Error('abi');
            wasm = instance.exports;
        } catch (error) {
            failure = error.code ?? error.message;
        }
    }
    return (fields, terms) => {
        let fallback = failure;
        if (wasm) {
            try {
                return { engine: 'wasm', rows: select(wasm, fields, terms) };
            } catch (error) {
                fallback = error.message;
            }
        }
        // Only the read-only selector may be retried. Never replay a rebuild.
        return { engine: 'js', rows: findAffectedDocuments(fields, terms), fallback };
    };
}
