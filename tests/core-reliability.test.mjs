// node --test tests/core-reliability.test.mjs (isolated source copy, synthetic files only)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'acorn';

Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'true', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1', SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
const { setConfigFilePath } = await import('../src/util.js');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'st-config-'));
const config = path.join(sandbox, 'config.yaml');
fs.writeFileSync(config, '{}');
setConfigFilePath(config);
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const { router: chats, getChatData, trySaveChat } = await import('../src/endpoints/chats.js');
const { router: backups } = await import('../src/endpoints/backups.js');
const { router: settings } = await import('../src/endpoints/settings.js');
const { router: worlds } = await import('../src/endpoints/worldinfo.js');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-files-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directories = { root };
    for (const name of ['chats', 'groupChats', 'worlds', 'backups']) {
        directories[name] = path.join(root, name);
        fs.mkdirSync(directories[name]);
    }
    const folder = path.join(directories.chats, 'Bob');
    fs.mkdirSync(folder);
    const user = { profile: { handle: 'alice' }, directories };
    const upload = path.join(root, 'incoming');
    async function call(router, url, body, data) {
        const req = { user, body };
        if (data !== undefined) {
            fs.writeFileSync(upload, data);
            req.file = { destination: root, filename: 'incoming', originalname: 'book.json' };
        }
        const res = { code: 200, status(n) { this.code = n; return this; }, sendStatus(n) { this.code = n; },
            download(file) { this.body = fs.readFileSync(file, 'utf8'); },
            send(value) { this.body = value; }, json(value) { this.body = value; }, type() { return this; } };
        await router.stack.find(layer => layer.route?.path === url).route.stack.at(-1).handle(req, res);
        return res;
    }
    return { call, folder, directories, upload };
}

const card = { avatar_url: 'Bob.png', user_name: 'User', character_name: 'Bob' };
const rows = [{ chat_metadata: { integrity: 'version', memo: '记录' } }, { name: 'Bob', mes: '一\n🙂', swipes: ['一\n🙂', '二'], extra: { display_text: 'translated' } }];
const jsonl = rows.map(x => JSON.stringify(x)).join('\r\n');

test('settings: invalid snapshots do not replace valid settings, valid snapshots restore exactly', async t => {
    const { call, directories } = fixture(t);
    const current = path.join(directories.root, 'settings.json');
    const name = 'settings_alice_test.json';
    const snapshot = path.join(directories.backups, name);
    fs.writeFileSync(current, '{"old":true}');
    for (const invalid of ['{"broken":', 'null', '[]', '42']) {
        fs.writeFileSync(snapshot, invalid);
        assert.equal((await call(settings, '/restore-snapshot', { name })).code, 400);
        assert.equal(fs.readFileSync(current, 'utf8'), '{"old":true}');
    }
    const valid = '{"theme":"夜间", "extensions":{"x":false}}';
    fs.writeFileSync(snapshot, valid);
    assert.equal((await call(settings, '/load-snapshot', { name })).body, valid);
    assert.equal((await call(settings, '/restore-snapshot', { name })).code, 204);
    assert.equal(fs.readFileSync(current, 'utf8'), valid);
});

test('settings: disk failure during restore preserves the previous file and snapshot', async t => {
    const { call, directories } = fixture(t);
    const current = path.join(directories.root, 'settings.json');
    const name = 'settings_alice_test.json';
    const snapshot = path.join(directories.backups, name);
    fs.writeFileSync(current, '{"old":true}');
    fs.writeFileSync(snapshot, '{"new":true}');
    for (const method of ['copyFileSync', 'renameSync']) {
        const original = fs[method];
        t.mock.method(fs, method, (from, to, ...args) => {
            if (to === current) throw new Error('simulated disk error');
            return original(from, to, ...args);
        });
    }
    t.mock.method(console, 'error', () => {});
    assert.equal((await call(settings, '/restore-snapshot', { name })).code, 500);
    assert.equal(fs.readFileSync(current, 'utf8'), '{"old":true}');
    assert.equal(fs.readFileSync(snapshot, 'utf8'), '{"new":true}');
});

test('CAI: every history gets its own file even in the same millisecond', async t => {
    const { call, folder } = fixture(t);
    t.mock.method(Date, 'now', () => 1700000000000);
    const histories = ['one', 'two', 'three'].map(text => ({ msgs: [{ text, src: { is_human: false } }] }));
    const result = await call(chats, '/import', { ...card, file_type: 'json' }, JSON.stringify({ histories: { histories } }));
    assert.equal(result.body.res, true);
    assert.equal(new Set(result.body.fileNames).size, 3);
    const contents = await Promise.all(result.body.fileNames.map(name => getChatData(path.join(folder, name))));
    assert.deepEqual(contents.map(chat => chat[1].mes), ['one', 'two', 'three']);
});

test('JSONL: BOM, CRLF, metadata, swipes and translated text survive import and export', async t => {
    const { call, folder } = fixture(t);
    const input = '\uFEFF' + jsonl + '\r\n';
    const result = await call(chats, '/import', { ...card, file_type: 'jsonl' }, input);
    assert.equal(result.body.res, true);
    const file = result.body.fileNames[0];
    assert.deepEqual(await getChatData(path.join(folder, file)), rows);
    const exported = await call(chats, '/export', { ...card, file, format: 'jsonl' });
    assert.deepEqual(exported.body.result.trim().split('\n').map(x => JSON.parse(x)), rows);
    const text = await call(chats, '/export', { ...card, file, format: 'txt' });
    assert.equal(text.body.result, 'Bob: translated\n\n');
});

test('backups: actual save, list, download and reimport preserve the original messages', async t => {
    const { call, folder, directories } = fixture(t);
    const file = path.join(folder, 'source.jsonl');
    await trySaveChat(rows, file, false, 'alice', 'Bob', directories.backups);
    const list = await call(backups, '/chat/get', {});
    assert.equal(list.body.length, 1);
    const name = list.body[0].file_name;
    const copy = await call(backups, '/chat/download', { name });
    const restored = await call(chats, '/import', { ...card, file_type: 'jsonl' }, copy.body);
    assert.deepEqual(await getChatData(path.join(folder, restored.body.fileNames[0])), rows);
    assert.equal((await call(backups, '/chat/delete', { name })).code, 200);
    assert.deepEqual(await getChatData(file), rows);
});

test('chat: corrupted uploads are rejected before publication, and temporary uploads are released', async t => {
    const { call, folder, directories, upload } = fixture(t);
    t.mock.method(console, 'error', () => {});
    for (const url of ['/import', '/group/import']) {
        const result = await call(chats, url, { ...card, file_type: 'jsonl' }, jsonl + '\n{"mes":');
        assert.ok(result.code === 400 || result.body.error);
        assert.equal(fs.existsSync(upload), false);
        assert.deepEqual(fs.readdirSync(folder), []);
        assert.deepEqual(fs.readdirSync(directories.groupChats), []);
    }
});

test('chat: malformed text export responds once without throwing from a stream listener', async t => {
    const { call, folder } = fixture(t);
    const file = 'bad.jsonl';
    const data = jsonl + '\n{"mes":';
    fs.writeFileSync(path.join(folder, file), data);
    t.mock.method(console, 'error', () => {});
    assert.equal((await call(chats, '/export', { ...card, file, format: 'txt' })).code, 400);
    assert.equal((await call(chats, '/export', { ...card, file, format: 'jsonl' })).body.result, data);
});

test('chat: a broken nonblank row is never silently dropped on normal load', async t => {
    const { folder } = fixture(t);
    const file = path.join(folder, 'bad.jsonl');
    const raw = jsonl + '\n{"mes":';
    fs.writeFileSync(file, raw);
    await assert.rejects(getChatData(file), /line 3/i);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    fs.writeFileSync(file, '\uFEFF' + jsonl + '\n\n');
    assert.deepEqual(await getChatData(file), rows);
});

test('chat: imports cannot overwrite the previous single or group chat with the same timestamp', async t => {
    const { call, folder, directories } = fixture(t);
    t.mock.method(Date, 'now', () => 1700000000000);
    for (const group of [true, false]) {
        const insert = async data => {
            const result = await call(chats, group ? '/group/import' : '/import', { ...card, file_type: 'jsonl' }, data);
            return group ? path.join(directories.groupChats, `${result.body.res}.jsonl`) : path.join(folder, result.body.fileNames[0]);
        };
        const a = await insert(jsonl);
        const b = await insert(jsonl.replace('translated', 'another'));
        assert.notEqual(a, b);
        assert.deepEqual(await getChatData(a), rows);
        assert.equal((await getChatData(b))[1].extra.display_text, 'another');
    }
});

test('world info: invalid entries cannot overwrite a book and converted uploads are removed', async t => {
    const { call, directories, upload } = fixture(t);
    const file = path.join(directories.worlds, 'book.json');
    const valid = JSON.stringify({ entries: { 0: { content: 'kept' } } });
    fs.writeFileSync(file, valid);
    for (const entries of [null, 'missing', false]) {
        assert.equal((await call(worlds, '/edit', { name: 'book', data: { entries } })).code, 400);
        assert.equal((await call(worlds, '/import', { convertedData: JSON.stringify({ entries }) }, 'original')).code, 400);
        assert.equal(fs.readFileSync(file, 'utf8'), valid);
        assert.equal(fs.existsSync(upload), false);
    }
    assert.equal((await call(worlds, '/import', { convertedData: valid }, 'original')).body.name, 'book');
    assert.equal(fs.existsSync(upload), false);
    assert.equal((await call(worlds, '/get', { name: 'book' })).body, valid);
});

test('characters: full and shallow caches both refresh on same-size card replacement with restored mtime', async t => {
    const { directories } = fixture(t);
    const file = path.join(directories.root, 'Bob.png');
    const source = fs.readFileSync(new URL('../src/endpoints/characters.js', import.meta.url), 'utf8');
    const code = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body.map(n => n.declaration ?? n)
        .filter(n => ['getCacheKey', 'readCharacterData', 'processCharacter'].includes(n.id?.name ?? n.declarations?.[0].id.name))
        .map(n => source.slice(n.start, n.end)).join('\n');
    let reads = 0;
    const scope = { fs, fsPromises: fs.promises, path, memoryCache: new Map(), shallowCharacterCache: new Map(), isAndroid: false,
        useDiskCache: false, parse: async file => { reads++; return fs.readFileSync(file, 'utf8'); }, calculateChatSize: async () => ({}),
        getCharaCardV2: x => x, calculateDataSize: () => 0, toShallow: x => ({ name: x.name }) };
    const load = Function(...Object.keys(scope), `${code}\nreturn processCharacter;`)(...Object.values(scope));
    for (const name of ['one', 'two']) {
        fs.writeFileSync(file + '.next', JSON.stringify({ name }));
        fs.utimesSync(file + '.next', 1000000000, 1000000000);
        fs.renameSync(file + '.next', file);
        for (const shallow of [true, false, true]) assert.equal((await load('Bob.png', { ...directories, characters: directories.root }, { shallow })).name, name);
    }
    assert.equal(reads, 2);
});
