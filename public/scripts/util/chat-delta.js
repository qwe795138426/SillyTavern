// Keep the last acknowledged wire representation, never live message objects.
// Extensions can edit any earlier message or nested field without an event.
export function serializeChatRows(messages) {
    if (messages.length < 128) return;
    const rows = [];
    let size = 0;
    for (const message of messages) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        const row = JSON.stringify(message);
        if (!row || (size += row.length) > 16 * 1024 * 1024) return;
        rows.push(row);
    }
    return rows;
}

// One bounded replacement, indexed relative to the messages (header excluded).
// Distant edits, bulk rewrites and unusually large insertions use a full save.
export function createChatDelta(before, after, header, digest) {
    if (!before || !after) return;
    let start = 0;
    const common = Math.min(before.length, after.length);
    while (start < common && before[start] === after[start]) start++;
    let tail = 0;
    while (start + tail < common && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
    const remove = before.length - start - tail;
    const count = after.length - start - tail;
    if (remove > 64 || count > 64 || start + tail < after.length / 2) return;
    const changed = after.slice(start, start + count);
    if (changed.reduce((total, row) => total + row.length, 0) > 256 * 1024) return;
    return { header, baseCount: before.length, start, remove, insert: changed.map(row => JSON.parse(row)), digest };
}
