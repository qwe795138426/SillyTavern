import { parentPort } from 'node:worker_threads';
import { parseBatch } from './reader.mjs';

parentPort.on('message', bytes => {
    const start = performance.now();
    try {
        const rows = parseBatch(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        parentPort.postMessage({ rows, compute: performance.now() - start });
    } catch {
        parentPort.postMessage(null);
    }
});
parentPort.postMessage('ready');
