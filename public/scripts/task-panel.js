import { invalidateRuntimeScope, subscribeRuntimeScope, requestTaskList, reportTaskFailure, reportRuntimeError, recentRuntimeErrors, subscribeRuntimeErrors } from './runtime-errors.js';
import { subscribeBackgroundPolling } from './util/background-polling.js';

const operations = {
    'anima.status': 'Anima 状态', 'anima.summary': 'Anima 总结',
    'memory.table': 'Memory 实时填表', 'memory.backfill': 'Memory 批量填表',
    'memory.summary': 'Memory 小总结', 'memory.big': 'Memory 大总结',
};
const states = {
    queued: '排队中，尚未派发',
    running: '执行中', ready: '已收到回复，等待保存', saving: '正在保存', saved: '已保存',
    cancelled: '已取消', conflict: '保存冲突，请尽快回到原聊天复制回复',
    submitted: '已提交 Horde 任务，尚未确认接收结果', received: '已接收 Horde 结果，请核对聊天保存状态',
    failed: '生成失败', interrupted: '已中断，无法恢复请求，未自动重发',
    reserved: '已认领，尚未开始', pending: '尚未认领', skipped: '已跳过', done: '已完成',
    unknown: '结果不明，已停止自动重发，请核对写入和用量',
};
const stages = {
    first: '已收到首包', parsed: '正在校验状态', network: '连接中断或网络错误', timeout: '等待状态接口超时',
    http: '状态接口返回错误', empty: '响应为空', format: '响应格式错误', cancelled: '请求已中断', save: '聊天保存未确认',
    written: '状态已保存，等待同步', worldbook: '状态已保存，世界书同步未确认', unchanged: '状态无变化', restore: '正在恢复本地状态', done: '已完成',
    queue: '等待模型队列', countdown: '等待倒计时确认', provider: '等待外部响应', received: '等待校验', commit: '等待提交',
    rejected: '执行前拒绝', invalid: '状态校验失败，未写入', conflict: '提交冲突，请核对已写入内容', external: '外部结果未知，请核对用量',
};
const cancellations = { user: '用户取消倒计时', candidate: '候选或输入改变', disabled: '服务停用' };

const reasons = {
    timeout: '超过生成时限', provider: '模型请求失败或连接中断', response: '未收到可保存的文本',
    chat: '聊天已变化或无法读取', storage: '无法记录任务', restart: '服务重启时未能确认保存',
};

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function button(label, onclick) {
    const node = element('button', label, 'menu_button menu_button_icon');
    node.type = 'button';
    node.onclick = onclick;
    return node;
}

function taskRow(task, cancel, review, recover) {
    const row = element('section', '', 'rt-card');
    const title = element('div', '', 'rt-heading');
    title.append(element('strong', `${task.avatar.slice(0, -4)} / ${task.file}`));
    const statuses = [task.generation?.state, ...task.plugins.map(plugin => plugin.state)];
    const attention = task.generation?.reviewKey || statuses.some(state => ['conflict', 'failed', 'unknown', 'interrupted'].includes(state));
    const active = statuses.some(state => ['queued', 'running', 'ready', 'saving', 'submitted', 'reserved'].includes(state));
    row.taskAttention = Boolean(attention);
    row.taskActive = active;
    if (attention || active) {
        const tag = element('span', attention ? '需关注' : '进行中', 'rt-state');
        tag.setAttribute('data-tone', attention ? 'attention' : 'active');
        title.append(tag);
    }
    row.append(title);
    const job = task.generation;
    if (job) {
        const line = ['后台生成', states[job.state]];
        if (job.reason) line.push(reasons[job.reason]);
        if (job.received !== undefined) line.push(`已接收 ${job.received} B`);
        row.append(element('div', line.join(' · ')));
        if (job.started) row.append(element('small', `开始于 ${new Date(job.started).toLocaleString()}`));
        if (job.phase === 'unknown') {
            row.append(element('div', job.reviewKey ? states.unknown : '已人工核对，未重发请求', job.reviewKey ? 'rt-warning' : 'rt-note'));
            if (job.hordeTask) row.append(element('div', `请核对 Horde 原任务 ${job.hordeTask}，勿重新提交。`));
            if (job.reviewKey) row.append(button('已核对用量', () => review(task)));
        }
        if (job.cancelKey) {
            const stop = button('取消生成', () => cancel(task));
            stop.value = job.cancelKey;
            row.append(stop);
        }
    }
    if (task.plugins.length) {
        const source = task.ordinary ? '普通回复' : '后台回复';
        row.append(element('div', `${source}插件${task.historical ? '（历史记录）' : ''}`));
        for (const { op, state, reason, elapsed, attempts, cancelledBy, lastStage, firstMs, httpStatus, recoverUntil, expired, needsValidation } of task.plugins) {
            const parts = [operations[op], lastStage ? states[state] : stages[reason] ?? states[state]];
            if (lastStage && stages[lastStage] && lastStage !== 'done') parts.push(stages[lastStage]);
            if (expired) parts.push('确认期限已过');
            if (httpStatus) parts.push('HTTP ' + httpStatus);
            if (firstMs !== undefined) parts.push('首包 ' + firstMs + ' ms');
            if (attempts !== undefined) parts.push(`执行 ${attempts} 次`, `耗时 ${elapsed} ms`);
            if (cancellations[cancelledBy]) parts.push(`取消来源 ${cancellations[cancelledBy]}`);
            row.append(element('div', parts.join(' · ')));
            if (recoverUntil > Date.now() && op === 'anima.status' && !task.historical) {
                row.append(button(needsValidation ? '校验并恢复关页结果（不调用模型）' : '恢复已校验状态（不调用模型）', () => recover(task)));
                row.append(element('small', '请先打开原聊天，有效至 ' + new Date(recoverUntil).toLocaleTimeString()));
            }
        }
    }
    return row;
}

let taskMenu;

/**
 * @param {Function} getRequestHeaders Header factory for this session
 * @param {object} [bus] Built-in page bus
 * @param {{scope?: () => string|undefined, gatewayReview?: Function}} [options] Account and chat ownership key and local review snapshot
 */
export function initTaskPanel(getRequestHeaders, bus, { scope, gatewayReview } = {}) {
    function ownership() {
        try {
            if (scope) {
                const key = scope();
                return typeof key === 'string' && key ? key : undefined;
            }
            const headers = new Headers(getRequestHeaders());
            headers.delete('X-ST-Generation'); // Per-request nonce, not a session identifier.
            return JSON.stringify([...headers]);
        } catch {
            return undefined; // Fail closed if the owner cannot be checked.
        }
    }
    const entry = document.getElementById('option_tasks');
    if (entry && taskMenu?.entry === entry && taskMenu.bus === bus) return taskMenu.dispose;
    taskMenu?.dispose();
    if (!entry) return;
    const controller = new AbortController();
    const { signal } = controller;
    const dispose = () => {
        if (signal.aborted) return;
        taskMenu = undefined;
        controller.abort();
        document.getElementById('task_panel')?.close();
    };
    const history = [];
    const listeners = new Set();
    const polling = { stopped: false, owner: ownership(), denied: false, gatewayReview };
    function checkOwner() {
        const current = ownership();
        if (current !== polling.owner || current === undefined) {
            invalidateRuntimeScope();
            return false;
        }
        return true;
    }
    // Replacing subscriptions also drops notifications queued before the switch.
    let subscriptions;
    function subscribe() {
        subscriptions?.abort();
        subscriptions = new AbortController();
        if (polling.denied || polling.owner === undefined) return;
        for (const member of ['save', 'effect', 'provider']) {
            bus?.subscribe('st.generation', member, ({ id, body }) => {
                if (!checkOwner()) return;
                const label = { save: '保存', effect: '插件', provider: '模型接口' }[member];
                const detail = [body.op, body.action, body.state, body.code, body.status].filter(Boolean).join(' ');
                history.unshift('#' + id + ' ' + label + ' ' + detail);
                if (history.length > 32) history.pop();
                for (const update of listeners) update();
            }, { signal: subscriptions.signal });
        }
    }
    signal.addEventListener('abort', () => subscriptions?.abort(), { once: true });
    try {
        subscribe();
    } catch (error) {
        controller.abort();
        throw error;
    }
    const reset = (denied, refusal) => {
        polling.owner = ownership();
        polling.denied ||= denied;
        polling.refusal = refusal?.id;
        if (denied) polling.stopped = true;
        history.length = 0;
        polling.invalidate?.(refusal);
        subscribe();
    };
    signal.addEventListener('abort', subscribeRuntimeScope(reset), { once: true });
    polling.authorized = () => {
        if (!polling.denied) return;
        polling.denied = false;
        polling.refusal = undefined;
        subscribe();
    };
    entry.addEventListener('click', () => {
        checkOwner();
        if (polling.owner !== undefined) showTasks(getRequestHeaders, bus, history, listeners, checkOwner, polling);
    }, { signal });
    entry.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        entry.click();
    }, { signal });
    taskMenu = { entry, bus, dispose };
    return dispose;
}

function showTasks(getRequestHeaders, bus, history, listeners, checkOwner, polling) {
    if (document.getElementById('task_panel')) return;
    const dialog = element('dialog', '', 'popup vertical_scrolling_dialogue_popup left_aligned_dialogue_popup');
    dialog.id = 'task_panel';
    dialog.setAttribute('aria-label', '任务管理');
    dialog.addEventListener('keydown', event => event.stopPropagation());
    const body = element('div', '', 'popup-body');
    const controls = element('div', '', 'rt-heading');
    const previous = button('上一页', () => manual(page - 1));
    const next = button('下一页', () => manual(page + 1));
    const index = element('span');
    const notice = element('div', '正在查询…');
    notice.setAttribute('role', 'status');
    const list = element('div', '', 'popup-content');
    list.style.overflowWrap = 'anywhere';
    const passiveRows = new WeakMap();
    const reload = button('刷新', () => manual(page));
    const stale = element('strong', '列表已过期，请勿按旧状态操作。');
    stale.setAttribute('data-i18n', stale.textContent);
    stale.hidden = true;
    controls.append(element('h3', '任务管理'));
    const services = button('运行时服务', openServices);
    if (document.getElementById('runtime_services_open')) controls.append(services);
    controls.append(reload, button('关闭', () => dialog.close()));
    const tools = element('div', '', 'rt-tools');
    const overview = element('span', '', 'rt-summary');
    const filters = new Map();
    let filter = 'all';
    const empty = element('div', '本页没有符合条件的任务', 'rt-note');
    empty.hidden = true;
    // Local view only: filtering never authorizes an action or another read.
    function applyFilter() {
        for (const [key, control] of filters) control.setAttribute('aria-pressed', String(key === filter));
        let shown = 0;
        for (const node of list.children) {
            node.hidden = filter === 'active' ? !node.taskActive : filter === 'attention' && !node.taskAttention;
            if (!node.hidden) shown++;
        }
        empty.hidden = !list.children.length || shown > 0;
    }
    for (const [key, label] of [['all', '全部'], ['active', '进行中'], ['attention', '需关注']]) {
        const control = button(label, () => {
            filter = key;
            applyFilter();
            list.scrollTop = 0;
        });
        filters.set(key, control);
        tools.append(control);
    }
    applyFilter();
    const pages = element('div', '', 'rt-actions');
    pages.append(previous, index, next);
    pages.hidden = true;
    tools.append(overview);
    const gateway = element('div', '', 'rt-warning');
    body.append(controls, tools, notice, stale, gateway, empty, list, pages,
        element('small', '每个聊天仅显示最近记录。取消无法保证停止供应商计费。', 'rt-note'));
    const errors = element('details');
    const summary = element('summary', '本页错误（最近 32 条）');
    summary.setAttribute('data-i18n', summary.textContent);
    const records = element('div');
    const showErrors = () => {
        if (!dialog.open || !checkOwner()) return;
        const visible = recentRuntimeErrors().filter(item => !polling.denied || item.id === polling.refusal);
        records.replaceChildren(...visible.map(item => {
            const record = element('div', '', 'rt-card');
            record.append(element('strong', `${item.text} ×${item.count}`), element('div', new Date(item.time).toLocaleTimeString(), 'rt-metrics'),
                element('div', item.detail));
            return record;
        }));
    };
    errors.append(summary, records);
    errors.addEventListener('toggle', showErrors);
    dialog.addEventListener('close', subscribeRuntimeErrors(showErrors), { once: true });
    body.append(errors);
    const requests = element('details');
    const log = element('pre');
    log.style.whiteSpace = 'pre-wrap';
    requests.append(element('summary', '服务器请求诊断（最近 30 分钟，最多 32 条）'), log);
    body.append(requests);
    let info;
    if (bus) {
        const details = element('details');
        info = element('pre');
        info.style.whiteSpace = 'pre-wrap';
        const update = () => {
            if (!dialog.open || !checkOwner() || polling.denied) return;
            const stats = bus.diagnostics();
            info.textContent = ['总线调用中 ' + stats.active + '，丢弃通知 ' + stats.dropped + '，订阅异常 ' + stats.faults, ...history].join('\n');
        };
        details.append(element('summary', '本页运行时诊断（最近 32 条）'), info);
        details.addEventListener('toggle', update);
        listeners.add(update);
        dialog.addEventListener('close', () => listeners.delete(update), { once: true });
        body.append(details);
    }
    const help = element('details');
    help.append(element('summary', '统计说明'), element('p', '筛选仅作用于本页。同一聊天可能同时有进行中和需关注的任务。试点计时含排队，次数按开始回执统计。同进程 CPU 和内存无法精确分摊。'));
    body.append(help);
    dialog.append(body);
    document.body.append(dialog);
    dialog.showModal();

    let controller, plan, rows, page = 0, more = false, message = '';
    let coveredBy, returnFocus;
    function clearView() {
        rows = undefined;
        stale.hidden = true;
        list.replaceChildren();
        gateway.replaceChildren();
        empty.hidden = true;
        overview.textContent = log.textContent = index.textContent = '';
        more = false;
        pages.hidden = page === 0;
    }
    function current() {
        return dialog.open && clock.active && checkOwner();
    }
    polling.invalidate = refusal => {
        clearView();
        records.replaceChildren();
        if (info) info.textContent = '';
        message = '';
        display();
        if (!refusal) {
            stop();
            dialog.close();
        }
    };
    function controlsBusy(busy) {
        reload.disabled = busy;
        previous.disabled = busy || page === 0;
        next.disabled = busy || !more;
    }
    function stop() {
        clock.cancel();
        plan?.stop();
        plan = undefined;
        controller?.abort();
        controller = undefined;
    }
    function display(text = undefined) {
        notice.removeAttribute('data-i18n');
        notice.textContent = [message, text].filter(Boolean).join(' · ');
    }
    function manualOnly() {
        const prompt = '自动查询已停止，请手动刷新。';
        display(prompt);
        notice.setAttribute('data-i18n', prompt);
    }
    function schedule() {
        const pending = plan;
        const scheduled = pending.schedule(clock, () => {
            if (pending === plan && !coveredBy && current()) void refresh(pending);
        });
        if (!scheduled) {
            pending.stop();
            plan = undefined;
        }
        // A read finishing under the nested dialog must establish its original
        // retry deadline before pausing; closing cannot grant a fresh budget.
        const paused = scheduled && coveredBy ? pending.pause() : undefined;
        display((paused ?? scheduled ?? pending.item).text);
    }
    function detachServices() {
        coveredBy?.removeEventListener('close', servicesClosed);
        coveredBy = undefined;
    }
    function servicesClosed() {
        if (!coveredBy || coveredBy.open) return; // Ignore a queued close after reopening.
        detachServices();
        resume();
    }
    function openServices() {
        const opener = document.getElementById('runtime_services_open');
        const nested = document.getElementById('runtime_services');
        if (!current() || !opener?.isConnected || !nested?.isConnected || nested.open) return;
        const focused = document.activeElement;
        opener.click();
        if (!nested.isConnected || !nested.open || !current() || coveredBy === nested) return;
        detachServices();
        coveredBy = nested;
        returnFocus = dialog.contains(focused) ? focused : services;
        nested.addEventListener('close', servicesClosed);
        // Coverage is not a visibility/scope invalidation: keep confirmed rows
        // and let existing reads or explicit actions settle without replaying them.
        // The controller also owns due retries waiting for scheduler capacity.
        clock.cancel();
        const paused = controller ? undefined : plan?.pause();
        if (paused) display(paused.text);
    }
    function resume() {
        if (!current() || coveredBy) return;
        if (returnFocus) {
            const activeDialog = document.activeElement?.closest('dialog[open]');
            if (!activeDialog || activeDialog === dialog) {
                const target = dialog.contains(returnFocus) && !returnFocus.disabled ? returnFocus : services;
                target.focus({ preventScroll: true });
            }
            returnFocus = undefined;
        }
        if (controller) return;
        if (plan) schedule();
        else if (!polling.stopped) void refresh();
        else manualOnly();
    }
    const clock = subscribeBackgroundPolling({
        resume,
        pause() {
            if (controller) stop();
            else plan?.pause();
            clearView();
            controlsBusy(false);
        },
    });
    function manual(target) {
        if (!current() || controller || target < 0 || target > page && !more) return;
        stop();
        if (target !== page) {
            clearView();
            list.scrollTop = 0;
        }
        page = target;
        message = '';
        void refresh();
    }

    // Reviewing a server record alone does not identify this tab's request.
    async function checkGateway(ticket, signal, active) {
        if (!active() || !ticket.valid()) return false;
        const { avatar, file, version, id } = ticket;
        const response = await fetch('/api/background-generation', {
            method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ avatar, file, id, action: 'status' }),
            cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        if (!response.ok || response.headers.get('X-ST-Chat-Version') !== version) return false;
        const status = await response.json();
        if (id && (status.id !== id || status.state !== 'failed' || status.phase !== 'unknown')) return false;
        if (!id && !['none', 'failed', 'saved', 'cancelled'].includes(status.state)) return false;
        return active() && ticket.valid();
    }

    // A row is valid for exactly one successful render. Detached handlers and
    // even a confirmation that outlives its view cannot submit a command.
    async function act(view, task, action, prompt) {
        const allowed = () => current() && !controller && rows === view && !view.stale;
        const ticket = view.ticket;
        const linked = action === 'review' && ticket?.id && ticket.avatar === task.avatar && ticket.file === task.file;
        if (linked) prompt += ' 同时核对本页 502。再次生成可能重复计费。';
        if (!allowed() || !window.confirm(prompt) || !allowed()) return;
        clock.cancel();
        controller = new AbortController();
        const { signal } = controller;
        const active = () => !signal.aborted && current();
        clearView();
        controlsBusy(true);
        let response, failure;
        try {
            if (linked && !await checkGateway(ticket, signal, active).catch(() => false)) {
                if (active()) message = '未能确认原任务和聊天版本，未提交核对。请刷新任务列表。';
                return;
            }
            if (action === 'gateway') {
                const ok = await checkGateway(ticket, signal, active).catch(() => false) && active() && ticket.acknowledge();
                if (!active()) return;
                message = ok ? '已核对 502。未重发，请手动生成。' : '无法确认原聊天和任务状态，仍暂停生成。请核对后刷新任务列表。';
            } else if (action === 'recover') {
                const { recoverAnimaStatus } = await import('./background-generation.js');
                if (!active()) return;
                const ok = await recoverAnimaStatus(task, { onFailure: item => { failure = item; } });
                if (!active()) return;
                if (!ok) {
                    failure ??= reportRuntimeError({ component: 'tasks', stage: action, reason: 'conflict', outcome: 'unconfirmed' });
                    throw Error('Recovery unavailable');
                }
                message = 'Anima 状态已恢复，未重发模型请求。';
                try { toastr.success(message); } catch { /* Keep the confirmed result. */ }
            } else {
                const data = action === 'cancel' ? { action, cancelKey: task.generation.cancelKey }
                    : { action, avatar: task.avatar, file: task.file, reviewKey: task.generation.reviewKey };
                response = await fetch('/api/background-generation/tasks', {
                    method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(data), cache: 'no-store',
                    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                });
                if (!response.ok) throw Error('Task request failed');
                const result = await response.json();
                if (!active()) return;
                if (result?.state !== (action === 'cancel' ? 'cancelled' : 'reviewed')) throw Error('Invalid task acknowledgement');
                message = action === 'cancel' ? '已取消生成。' : '已记录人工核对。';
                if (linked) {
                    const ok = await checkGateway(ticket, signal, active).catch(() => false) && active() && ticket.acknowledge();
                    if (!active()) return;
                    message = ok ? '已核对 502。未重发，请手动生成。' : '已核对后台用量。本页状态仍待核对，未重发。';
                }
            }
        } catch (error) {
            if (!active()) return;
            failure ??= action === 'recover' ? reportRuntimeError({ component: 'tasks', stage: action, reason: 'failed', outcome: 'unconfirmed', error })
                : reportTaskFailure({ stage: action, response, error });
            message = failure?.text ?? '结果未确认，请核对最新状态。';
            if (action === 'recover') {
                try { toastr.warning(message); } catch { /* The panel also displays this notice. */ }
            }
            if ([401, 403].includes(failure?.status)) {
                invalidateRuntimeScope({ denied: true, keep: failure });
                message = failure.text;
            }
        } finally {
            if (active()) {
                controller = undefined;
                controlsBusy(false);
                display();
                if (!polling.stopped) void refresh();
            }
        }
    }
    async function refresh(prior = undefined) {
        if (controller || !current()) return;
        if (prior || polling.stopped) display('正在查询…');
        clock.cancel();
        controller = new AbortController();
        const { signal } = controller;
        const active = () => !signal.aborted && current();
        controlsBusy(true);
        let response;
        try {
            response = await requestTaskList(page, getRequestHeaders, signal, bus, prior);
            if (!active()) {
                response.plan?.stop();
                return;
            }
            const { result } = response;
            if (!result) throw response.error ?? Error('Task read unavailable');
            const labels = { status: 'Anima 状态', summary: 'Anima 总结', aux: '辅助接口', retrieval: 'Anima 检索', generation: '酒馆生成', embedding: '向量', rerank: '重排', upstream: '上游' };
            const trace = (result.requests ?? []).map(item => {
                const status = item.closed ? '连接已断开' : item.code ? 'HTTP ' + item.code : '等待响应';
                const steps = item.steps.map(step => [labels[step.stage], step.code || '连接异常', step.elapsed + 'ms'].join(' '));
                return [new Date(item.start).toLocaleTimeString(), '#' + item.id, labels[item.kind], status, (item.elapsed ?? Date.now() - item.start) + 'ms', ...steps].join(' · ');
            }).join('\n') || '暂无记录';
            if (log.textContent !== trace) log.textContent = trace;
            const focusedKey = list.contains(document.activeElement) && document.activeElement.value;
            const view = { stale: false, ticket: polling.gatewayReview?.() };
            gateway.replaceChildren();
            const ticket = view.ticket;
            if (ticket) {
                const job = result.tasks.find(task => task.avatar === ticket.avatar && task.file === ticket.file)?.generation;
                if (ticket.id && (!job || job.reviewKey || job.phase !== 'unknown' || job.state !== 'failed')) {
                    gateway.append(element('span', '当前聊天返回 HTTP 502，可能已计费。请先在对应后台任务中核对用量。'));
                } else {
                    gateway.append(element('span', '当前聊天返回 HTTP 502，可能已计费。核对聊天和用量后可手动生成。'),
                        button('核对本页 502', () => act(view, null, 'gateway', '确认已核对当前聊天、后台任务和供应商用量？再次生成可能重复计费。本次仅确认，不会发送模型请求。')));
                }
            }
            // Reuse only inert rows in this page's previous confirmed view. A
            // button must always close over the new view, even for identical data.
            const signatures = result.tasks.map(task => {
                if (task.generation?.cancelKey || task.generation?.reviewKey || task.plugins.some(plugin => plugin.recoverUntil)) return;
                const key = JSON.stringify(task);
                if (key.length <= 4096) return key;
            });
            const cards = result.tasks.map((task, i) => {
                const key = signatures[i];
                const previous = list.children[i];
                if (key && rows && !rows.stale && passiveRows.get(previous) === key) return previous;
                const card = taskRow(task,
                    task => act(view, task, 'cancel', `取消 ${task.avatar} / ${task.file} 的生成？已发送的请求可能继续计费。`),
                    task => act(view, task, 'review', `确认已核对 ${task.avatar} / ${task.file} 的回复和模型用量？确认后允许手动生成，不会自动重发。`),
                    task => act(view, task, 'recover', '确认将状态写回原聊天？关页结果会先在本页校验，恢复不会调用模型。'));
                if (key) passiveRows.set(card, key);
                return card;
            });
            if (list.children.length !== cards.length || cards.some((node, i) => node !== list.children[i])) list.replaceChildren(...cards);
            overview.textContent = `本页 ${cards.length} · 进行中 ${cards.filter(node => node.taskActive).length} · 需关注 ${cards.filter(node => node.taskAttention).length}`;
            applyFilter();
            if (focusedKey) [...list.querySelectorAll('button')].find(node => node.value === focusedKey)?.focus({ preventScroll: true });
            if (!active()) return;
            rows = view;
            stale.hidden = true;
            more = result.more;
            pages.hidden = page === 0 && !more;
            index.textContent = `第 ${page + 1} 页`;
            display(result.tasks.length ? '' : '本页暂无任务');
            message = '';
            polling.authorized();
            polling.stopped = false;
            plan = undefined;
            response.confirm?.();
            if (active() && !coveredBy) clock.schedule(refresh, 5000);
        } catch (error) {
            if (!active()) return;
            polling.stopped = true;
            plan = response?.plan;
            const failure = plan?.item ?? reportTaskFailure({ stage: 'list', error });
            if ([401, 403].includes(failure?.status)) {
                invalidateRuntimeScope({ denied: true, keep: failure });
            } else if (plan?.retain && rows) {
                rows.stale = true;
                stale.hidden = false;
                gateway.replaceChildren();
                for (const node of list.querySelectorAll('button')) node.disabled = true;
                plan.markStale();
            } else {
                clearView();
                history.length = 0;
                for (const update of listeners) update();
            }
            if (plan) schedule();
            else {
                prior?.stop();
                display(failure?.text ?? '状态更新失败，请检查连接后刷新。');
            }
        } finally {
            if (active()) {
                controller = undefined;
                controlsBusy(false);
            }
        }
    }
    dialog.addEventListener('close', () => {
        detachServices();
        returnFocus = undefined;
        stop();
        polling.invalidate = undefined;
        clock.dispose();
        dialog.remove();
    }, { once: true });
    controlsBusy(false);
    if (polling.stopped) manualOnly();
    else void refresh();
}
