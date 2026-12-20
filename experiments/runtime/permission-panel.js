const byId = id => document.getElementById(id);
const labels = {
    'chat.read': '读取当前聊天', 'book.read': '读取绑定世界书', 'private.write': '写入组件私有存储',
    'network.send': '向指定地址发送固定请求', 'model.use': '使用模型配置引用', 'budget.spend': '使用费用额度',
    'background.run': '允许后台保存',
};
const model = ['model.use', 'budget.spend', 'network.send', 'private.write'];
let offer;
let grant;
async function post(body, path = '/command') {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(response.status === 403 ? '权限不足、已失效或额度不足，请重新审查。' : '请求未完成，请先核对回执。');
    return result;
}
function bind(id, handler) {
    const control = byId(id);
    control.addEventListener(id === 'login' ? 'submit' : 'click', async event => {
        event.preventDefault();
        byId('error').textContent = '';
        control.disabled = true;
        try {
            await handler();
        } catch (error) {
            if (id === 'allow' || id === 'deny') {
                clearReview();
                await refresh().catch(() => { grant = null; });
            }
            byId('error').textContent = error instanceof TypeError ? '连接未确认，请核对回执。' : error.message;
        } finally {
            control.disabled = false;
            byId('chat').disabled = !grant?.rights.includes('chat.read');
            byId('model').disabled = !model.every(r => grant?.rights.includes(r)) || busy || modelBlocked;
        }
    });
}
let busy = false;
let modelBlocked = true;
let refreshId = 0;
function clearReview() {
    offer = null;
    byId('review').hidden = true;
    byId('rights').replaceChildren();
    byId('cost').textContent = byId('description').textContent = '';
}
async function refresh() {
    const id = ++refreshId;
    const reviewed = offer;
    modelBlocked = true;
    byId('model').disabled = true;
    const { receipts, spent, limit, components, unconfirmed } = await post({ action: 'status' });
    if (id !== refreshId) return;
    const exhausted = spent >= limit;
    modelBlocked = exhausted || unconfirmed;
    const notes = components.find(c => c.owner === 'notes');
    if (reviewed && reviewed === offer && notes?.reviewId !== reviewed.reviewId) {
        clearReview();
        byId('state').textContent = '审查已失效，请重新审查';
    }
    if (grant && (notes?.state !== 'active' || grant.registration !== notes.registration)) {
        grant = null;
        byId('result').textContent = '';
        byId('state').textContent = '授权已更换，请重新审查';
    }
    const warning = unconfirmed ? ' · 结果未知，已暂停模型请求，请核对用量，勿重发' : exhausted ? ' · 额度已用尽' : '';
    byId('receipts').textContent = `已占用 ${spent} 点${warning}\n` + receipts.map(r => `${r.component} · ${r.job} · ${r.state} · ${r.charged} 点`).join('\n');
    if (notes && ['expired', 'disabled', 'revoked', 'stale'].includes(notes.state)) {
        byId('state').textContent = { expired: '授权已过期', disabled: '组件已停用', revoked: '授权已撤销', stale: '对象已变更，请重新审查' }[notes.state];
    }
}
bind('login', async () => {
    const password = byId('password').value;
    byId('password').value = '';
    const { handle } = await post({ handle: byId('account').value, password }, '/login');
    byId('login').hidden = true;
    byId('controls').hidden = false;
    byId('title').textContent = handle + ' · notes';
    await refresh();
});
async function review(release) {
    offer = await post({ action: 'offer', release });
    byId('review').hidden = false;
    byId('description').textContent = (offer.previous ? `版本变更 v${offer.previous} → ` : '安装 ') + `v${offer.version} · 有效 ${offer.seconds} 秒`;
    const list = byId('rights');
    list.replaceChildren();
    for (const { right, object, added } of offer.permissions) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = right;
        input.checked = !added;
        label.append(input, `${added ? '新增' : '保留'} · ${labels[right]} · ${object}`);
        list.append(label, document.createElement('br'));
    }
    for (const removed of offer.removed) list.append(`移除 · ${labels[removed]}`, document.createElement('br'));
    byId('cost').textContent = `本次实验每账号最多 ${offer.limit} 点，已占用 ${offer.spent} 点。每次模型请求 1 点，需同时授权模型、费用、联网和私有写入。`;
}
bind('install', () => review('notes-1'));
bind('upgrade', () => review('notes-2'));
bind('deny', async () => {
    await post({ action: 'deny', proposal: offer.proposal });
    clearReview();
    byId('state').textContent = '已拒绝' + (grant ? `，保留 v${grant.version}` : '');
});
bind('allow', async () => {
    const rights = [...byId('rights').querySelectorAll('input:checked')].map(input => input.value);
    if (!rights.length) {
        byId('error').textContent = '请勾选需要的权限或选择拒绝';
        return;
    }
    const current = offer;
    const result = await post({ action: 'allow', proposal: current.proposal, rights });
    grant = { ...result, rights, objects: Object.fromEntries(current.permissions.map(p => [p.right, p.object])) };
    clearReview();
    byId('result').textContent = '';
    byId('state').textContent = `已授权 v${grant.version} · ${rights.length} 项`;
    await refresh();
});
for (const action of ['revoke', 'disable']) {
    bind(action, async () => {
        await post({ action, component: 'notes' });
        grant = null;
        clearReview();
        byId('result').textContent = '';
        await refresh();
    });
}
for (const [job, required] of [['chat', ['chat.read']], ['model', model]]) {
    bind(job, async () => {
        const current = grant;
        const targets = Object.fromEntries(required.map(right => [right, current.objects[right]]));
        if (job === 'model') busy = true;
        try {
            await post({ action: 'run', ticket: current.ticket, job, targets });
            if (grant === current) byId('result').textContent = job === 'chat' ? '已读取当前聊天' : '已完成';
        } finally {
            if (job === 'model') busy = false;
            await refresh();
        }
    });
}
bind('refresh', refresh);
