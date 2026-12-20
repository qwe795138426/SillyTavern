import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const now = () => performance.now();
const fail = code => Object.assign(new Error(code), { code });

// One persistent worker and at most one outstanding request. The input must
// remain available to the caller in case the worker dies before replying.
async function openWorker() {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url));
    let pending;
    let dead = false;
    function stop() {
        dead = true;
        pending?.reject(fail('exit'));
        pending = undefined;
    }
    worker.once('exit', stop);
    worker.once('error', stop);
    worker.on('message', message => {
        pending.resolve(message);
        pending = undefined;
    });
    const wait = () => new Promise((resolve, reject) => { pending = { resolve, reject }; });
    await wait();
    return {
        async run(bytes) {
            if (dead || pending) throw fail(dead ? 'exit' : 'busy');
            const start = now();
            worker.postMessage(bytes);
            const result = await wait();
            if (!result) throw fail('decode');
            // Structured cloning produces JS objects directly at the receiver.
            return { ...result, transfer: now() - start - result.compute, convert: 0 };
        },
        close: () => worker.terminate(),
    };
}

function wasmParse(w, bytes) {
    const input = w.allocate(bytes.length);
    let handle;
    let compute;
    try {
        new Uint8Array(w.memory.buffer, w.address(input), bytes.length).set(bytes);
        const start = now();
        handle = w.decode(w.address(input), bytes.length);
        compute = now() - start;
    } finally {
        w.release(input);
    }
    if (!handle) throw fail('decode');
    const start = now();
    const buffer = w.encode(handle);
    const encode = now() - start;
    if (!buffer) throw fail('encode');
    try {
        // Own the result before releasing the Wasm allocation.
        const output = Buffer.from(new Uint8Array(w.memory.buffer, w.address(buffer), w.size(buffer)));
        return { output, compute, encode };
    } finally {
        w.release(buffer);
    }
}

export async function open(engine, abi) {
    if (engine === 'worker') return openWorker();
    let parse;
    if (engine === 'wasm') {
        const module = new WebAssembly.Module(readFileSync(new URL('./range.wasm', import.meta.url)));
        const w = new WebAssembly.Instance(module, {}).exports;
        if (w.abi() !== abi) throw fail('abi');
        parse = bytes => wasmParse(w, bytes);
    } else if (engine === 'native') {
        const addon = createRequire(import.meta.url)('./range.node');
        if (addon.abi !== abi) throw fail('abi');
        parse = addon.parse;
    } else {
        throw fail('unsupported');
    }
    return {
        run(bytes) {
            const start = now();
            const { compute, encode, output } = parse(bytes);
            const received = now();
            const rows = JSON.parse(output.toString('utf8'));
            return { rows, compute, transfer: received - start - compute - encode, convert: encode + now() - received };
        },
    };
}
