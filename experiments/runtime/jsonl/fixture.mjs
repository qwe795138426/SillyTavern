import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { effectInput } from '../../../public/scripts/util/background-effect-input.js';
import { updateEffect } from '../../../src/background-effects.js';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const op = 'anima.summary';

export function sample(count) {
    const messages = Array.from({ length: count }, (_, i) => ({
        name: '样本', is_user: i % 2 === 0, send_date: i, mes: `第${i}行 ${'合成数据🌍'.repeat(32)}`,
    }));
    return Buffer.from([{}, ...messages].map(m => JSON.stringify(m)).join('\n'));
}

export function identity(rows) {
    return digest(effectInput(rows.slice(1), rows[0].chat_metadata?.integrity));
}

// Read-only projection for valid synthetic ordinary turns. Check both hashes
// against receipts from the real synchronous owner, without moving its lock.
export function rangeKey(rows, start, end) {
    const values = rows.slice(start + 1, end + 2).map((m, i) => {
        const suffix = `\n\n{{ANIMA_STATUS::${start + i}}}`;
        const text = m.mes.endsWith(suffix) ? m.mes.slice(0, -suffix.length) : m.mes;
        return [m.name, m.send_date, m.is_user, m.swipe_id ?? 0, text];
    });
    return digest([op, start, end, values]);
}

// The host must see exactly the same logical input before a paid batch can
// be reserved. Use distinct ranges so every measurement persists a new key.
export function host(root, bytes, rows) {
    const user = { directories: { root }, profile: { handle: 'synthetic' } };
    const file = join(root, 'batch.jsonl');
    writeFileSync(file, bytes);
    const reply = identity(rows);
    const call = (action, options) => updateEffect(user, file, 'v1', { action, op, reply, version: 'v1', ordinary: true, ...options });
    const lease = call('claim');
    assert.equal(lease.state, 'reserved');
    const { token } = lease;
    assert.equal(call('start', { token }).state, 'running');
    const dir = join(root, '.background-effects');
    const [receipt] = readdirSync(dir);
    const read = () => JSON.parse(readFileSync(join(dir, receipt))).ranges;
    return {
        file, reply,
        reserve(start, end) {
            const begin = performance.now();
            const status = call('range', { token, range: [start, end] });
            const ms = performance.now() - begin;
            assert.equal(status.state, 'running');
            const key = rangeKey(rows, start, end);
            assert.equal(read()[key], 'unknown');
            assert.equal(call('rangeDone', { token }).state, 'running');
            assert.equal(read()[key], 'done');
            return { key, ms };
        },
    };
}
