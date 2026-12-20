// Executed only in an isolated experiment. No host imports or binary required.
export function parseBatch(bytes, scan = false) {
    const text = bytes.toString('utf8').trim();
    if (!scan) return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    // Algorithm control: avoid allocating the two intermediate line arrays.
    const rows = [];
    for (let start = 0; start < text.length;) {
        const lf = text.indexOf('\n', start);
        const end = lf < 0 ? text.length : lf;
        const line = text.slice(start, end - Number(text[end - 1] === '\r'));
        if (line) rows.push(JSON.parse(line));
        start = end + 1;
    }
    return rows;
}

function local(bytes, engine, fallback) {
    const start = performance.now();
    const rows = parseBatch(bytes, engine === 'scan');
    return { engine, fallback, rows, compute: performance.now() - start, transfer: 0, convert: 0 };
}

export async function openReader(engine = 'js', abi = 1) {
    let adapter;
    let failure;
    if (!['js', 'scan'].includes(engine)) {
        try {
            const { open } = await import('./accelerators.mjs');
            adapter = await open(engine, abi);
        } catch (error) {
            failure = error.code ?? 'load';
        }
    }
    return {
        async read(bytes) {
            if (!Buffer.isBuffer(bytes) || bytes.buffer instanceof SharedArrayBuffer) throw new TypeError('private Buffer required');
            if (adapter) {
                try {
                    const result = await adapter.run(bytes);
                    return { engine, ...result };
                } catch (error) {
                    // Keep the original bytes. A partial parse must never be accepted.
                    return local(bytes, 'js', error.code ?? 'decode');
                }
            }
            return local(bytes, failure ? 'js' : engine, failure);
        },
        close: () => adapter?.close?.(),
    };
}
