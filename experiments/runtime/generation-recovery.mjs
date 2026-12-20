// Only in generation-routes.sh --recovery's isolated copy and network namespace.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { withChrome } from './generation-browser.mjs';

export function injectFaults(api) {
    assert.equal(process.cwd(), '/work/app');
    function patch(file, pattern, replacement) {
        const source = fs.readFileSync(file, 'utf8');
        const changed = source.replace(pattern, replacement);
        assert.notEqual(source, changed, file);
        fs.writeFileSync(file, changed);
    }
    patch('src/background-generation.js', 'const timeout = 30 * 60 * 1000;', 'const timeout = 800;');
    patch('src/background-jobs.js', 'function store(name, data) {', `$&
        if (data.file === 'no-dispatch' && data.phase === 'sent') throw new Error('synthetic disk fault');`);
    patch('public/scripts/horde.js', 'MAX_RETRIES = 480', 'MAX_RETRIES = 3');
    patch('public/scripts/horde.js', 'CHECK_INTERVAL = 2500', 'CHECK_INTERVAL = 50');
    patch('src/endpoints/horde.js', /https:\/\/raw.githubusercontent.com[^']+/, api + '/api/v2/metadata');
    patch('src/endpoints/horde.js', 'AbortSignal.timeout(30000)', 'AbortSignal.timeout(400)');
}

const submits = [], polls = [];
export function hordeMock(req, res, fault) {
    const send = (body, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url.includes('/workers')) return send([]);
    if (req.url.includes('/status/models')) return send([{ name: 'fixture', count: 1, performance: 10, queued: 0 }]);
    if (req.url.includes('/metadata') || req.url.includes('/heartbeat')) return send({});
    if (req.url.endsWith('/async')) {
        const id = 'original-' + submits.length;
        submits.push(id);
        return send({ id });
    }
    assert.match(req.url, /^\/api\/v2\/generate\/text\/status\//);
    const taskId = req.url.split('/').at(-1);
    polls.push(taskId);
    const completed = { done: true, generations: [{ text: 'answer', worker_name: 'worker', model: 'fixture' }] };
    if (fault === 'reset') return res.destroy();
    if (fault === 'http') return send(completed, 503);
    if (fault === 'hang') return;
    if (fault === 'invalid') return send({ done: true, generations: [] });
    if (fault === 'blank') return send({ done: true, generations: [{ text: ' ' }] });
    if (fault === 'faulted') return send({ ...completed, faulted: true });
    if (fault === 'impossible') return send({ ...completed, is_possible: false });
    if (fault === 'pending' || (fault === 'ok' && polls.at(-2) !== taskId)) return send({ done: false, queue_position: 3 });
    return send(completed);
}

async function chromeSetup(api) {
    const host = await import('/script.js');
    const { horde_settings, getHordeModels } = await import('/scripts/horde.js');
    const { kai_settings } = await import('/scripts/kai-settings.js');
    const { power_user } = await import('/scripts/power-user.js');
    for (let i = 0; i < 160 && !window.TavernHelper?.generateRaw; i++) await new Promise(resolve => setTimeout(resolve, 50));
    const scripts = [...document.scripts].filter(x => x.type === 'module' && /third-party|advanced-preset/.test(x.src));
    for (const script of scripts) await import(script.src);
    let dropResult = false;
    const original = window.fetch;
    window.fetch = async (url, options) => {
        const response = await original(url, options);
        if (dropResult && String(url).endsWith('/horde/task-status') && response.headers.has('X-ST-Horde-Result')) {
            await response.text();
            throw new TypeError('synthetic lost poll response');
        }
        return response;
    };
    window.hordeCase = async file => {
        dropResult = file === 'horde-lost';
        const name = 'Synthetic';
        host.characters.push({ name, avatar: name + '.png', chat: file, description: '', personality: '', scenario: '', mes_example: '', first_mes: 'Hi', data: { name, extensions: {} } });
        host.setCharacterId(host.characters.length - 1);
        await host.getChat();
        host.changeMainAPI('koboldhorde');
        Object.assign(kai_settings, { api_server: api, streaming_kobold: false, preset_settings: 'fixture' });
        Object.assign(horde_settings, { models: ['fixture'], auto_adjust_response_length: false, auto_adjust_context_length: false });
        await getHordeModels(true);
        host.setOnlineStatus('fixture');
        power_user.auto_continue.enabled = false;
        power_user.auto_swipe = false;
        toastr.remove();
        document.getElementById('send_textarea').value = 'question';
        const error = await host.Generate('normal').then(() => '', e => e.message || 'rejected');
        const notice = document.querySelector('#toast-container')?.textContent || '';
        const rows = host.chat.map(m => m.mes);
        if (error) {
            host.changeMainAPI('kobold');
            host.setOnlineStatus('fixture');
            if (await host.Generate('normal').then(() => true, () => false)) throw Error('unblocked');
        }
        return { rows, error, notice };
    };
    return scripts.length;
}

export async function exercise({ base, api, calls, post, header, question, routes, intent, restart, setFault }) {
    const avatar = 'Synthetic.png';
    const dest = file => ({ avatar_url: avatar, file_name: file });
    const read = file => post('/api/chats/get', dest(file));
    const record = file => {
        const dir = 'data/default-user/.background-jobs';
        return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(dir + '/' + f))).find(r => r.file === file);
    };
    const tasks = (action, fields = {}) => post('/api/background-generation/tasks', { action, ...fields });
    const submit = async (file, name, background) => {
        const [, url, payload] = routes.find(([id]) => id === name);
        const version = (await read(file)).headers.get('X-ST-Chat-Version');
        const headers = intent({ mode: 'chat', file, avatar, version });
        if (background) headers['X-ST-Background'] = encodeURIComponent(JSON.stringify({ file, avatar, version, api: name, name: 'test', count: 1,
            date: question.send_date, integrity: header.chat_metadata.integrity, id: crypto.randomUUID(),
            promptHash: createHash('sha256').update(JSON.stringify(question.mes)).digest('hex') }));
        return post(url, payload(false), headers);
    };
    const review = async file => {
        const before = calls.length;
        const list = (await (await tasks('list')).json()).tasks;
        const { generation } = list.find(t => t.file === file);
        assert.equal(generation.phase, 'unknown');
        assert.ok(generation.reviewKey);
        assert.equal(generation.hordeTask, record(file).hordeTask);
        for (const [name, bg] of [['kobold', true], ['text', true], ['chat', false], ['horde', false]]) {
            const denied = await submit(file, name, bg);
            assert.equal(denied.status, 409);
            assert.equal((await denied.json()).error.code, 'generation_unconfirmed');
        }
        const confirm = key => tasks('review', { avatar, file, reviewKey: key });
        assert.equal((await confirm('stale')).status, 409);
        assert.equal((await confirm(generation.reviewKey)).status, 200);
        assert.equal((await confirm(generation.reviewKey)).status, 409);
        assert.equal(record(file).reviewed, true);
        assert.equal(calls.length, before);
    };
    for (const file of ['no-dispatch', 'timeout', 'bad', 'crash']) {
        await read(file);
        assert.equal((await post('/api/chats/save', { ...dest(file), chat: [header, question] })).status, 200);
        setFault(file === 'bad' ? { reply: { results: [] } } : 'timeout');
        const before = calls.length;
        const pending = submit(file, 'kobold', true).catch(() => null);
        if (file === 'no-dispatch') {
            assert.equal((await pending).status, 503);
            assert.equal(record(file).phase, 'pending');
            assert.equal(calls.length, before);
            console.log('markDispatched write failure: pending upstream=0');
            continue;
        }
        for (let i = 0; i < 100 && calls.length === before; i++) await wait(10);
        assert.equal(calls.length, before + 1);
        if (file === 'crash') {
            assert.equal(record(file).phase, 'sent');
            await restart();
        }
        await pending;
        assert.equal(record(file).phase, 'unknown');
        assert.equal(record(file).state, { crash: 'interrupted', timeout: 'cancelled', bad: 'failed' }[file]);
        assert.deepEqual(await (await read(file)).json(), [header, question]);
        console.log('default background', file, record(file).state, 'unknown upstream=1');
    }
    setFault(undefined);
    await restart();
    for (const file of ['timeout', 'bad', 'crash']) {
        const before = calls.length;
        await review(file);
        assert.equal((await submit(file, 'text', true)).status, 200);
        assert.equal(calls.length, before + 1);
        const { id } = record(file);
        await post('/api/background-generation', { action: 'detach', avatar, file, id });
        for (let i = 0; i < 100 && record(file).state !== 'saved'; i++) await wait(20);
        assert.equal(record(file).phase, 'done');
        const history = await (await read(file)).json();
        assert.equal(history.length, 3);
        assert.equal(history.at(-1).mes, 'answer');
        console.log(file, 'new ids/adapters blocked=4 review calls=0 confirmed upstream=1 saved=1');
    }
    const cases = ['http', 'reset', 'hang', 'invalid', 'blank', 'faulted', 'impossible', 'pending', 'lost', 'ok'];
    await withChrome(base, async run => {
        assert.equal(await run(`(${chromeSetup})('${api}')`), 4);
        for (const mode of cases) {
            const file = 'horde-' + mode;
            const before = [calls.length, submits.length, polls.length];
            setFault(mode);
            const result = await run(`hordeCase('${file}')`);
            assert.equal(calls.length, before[0] + 1, JSON.stringify(result));
            assert.equal(submits.length, before[1] + 1);
            const count = mode === 'pending' ? 3 : mode === 'ok' ? 2 : 1;
            assert.deepEqual(polls.slice(before[2]), Array(count).fill(submits.at(-1)), mode);
            assert.equal(record(file).hordeTask, submits.at(-1));
            const ok = mode === 'ok';
            assert.equal(record(file).phase, ok ? 'result' : 'unknown');
            assert.equal(record(file).state, ok ? 'received' : 'submitted');
            if (mode === 'lost') assert.ok(record(file).hordeReceipt);
            const status = await post('/api/background-generation', { action: 'status', avatar, file });
            assert.equal((await status.json()).state, 'none');
            assert.equal(Boolean(result.error), !ok);
            if (!ok) {
                assert.ok(result.notice.includes('原任务 ' + submits.at(-1)) && result.notice.includes('勿重新提交'));
                assert.doesNotMatch(result.notice, /try again/i);
            }
            assert.deepEqual(result.rows, ok ? ['Hi', 'question', 'answer'] : ['Hi', 'question']);
            console.log(file, 'submit=1 polls=' + count, 'same task, replies=' + Number(ok));
        }
    });
    setFault(undefined);
    const before = calls.length;
    await restart();
    for (const mode of cases) {
        const file = 'horde-' + mode;
        const history = await (await read(file)).json();
        const ok = mode === 'ok';
        assert.deepEqual(history.slice(1).map(m => m.mes), ok ? ['Hi', 'question', 'answer'] : ['Hi', 'question']);
        if (!ok) {
            const original = record(file);
            const turn = { file, avatar, id: original.id };
            const priorPolls = polls.length;
            const mismatched = await post('/api/horde/task-status', { taskId: 'different', turn });
            assert.equal(mismatched.status, 409);
            assert.equal(polls.length, priorPolls);
            const receipt = original.hordeReceipt;
            assert.equal((await tasks('hordeResult', { avatar, file, receipt: 'stale' })).status, 409);
            await review(file);
            if (receipt) assert.equal((await tasks('hordeResult', { avatar, file, receipt })).status, 409);
        }
    }
    assert.equal(calls.length, before);
    console.log('Horde restart: reload=10 blocked=36 mismatched polls=0 additional submits=0');
}
