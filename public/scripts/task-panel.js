import { reportTaskFailure, reportRuntimeError, recentRuntimeErrors, subscribeRuntimeErrors } from './runtime-errors.js';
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
    const row = element('section');
    row.append(element('hr'), element('strong', `${task.avatar.slice(0, -4)} / ${task.file}`));
    const job = task.generation;
    if (job) {
        const line = ['后台生成', states[job.state]];
        if (job.reason) line.push(reasons[job.reason]);
        if (job.received !== undefined) line.push(`已接收 ${job.received} B`);
        row.append(element('div', line.join(' · ')));
        if (job.started) row.append(element('small', `开始于 ${new Date(job.started).toLocaleString()}`));
        if (job.phase === 'unknown') {
            row.append(element('div', job.reviewKey ? states.unknown : '已人工核对，未重发请求'));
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

export function initTaskPanel(getRequestHeaders, bus) {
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
    try {
        for (const member of ['save', 'effect', 'provider']) {
            bus?.subscribe('st.generation', member, ({ id, body }) => {
                const label = { save: '保存', effect: '插件', provider: '模型接口' }[member];
                const detail = [body.op, body.action, body.state, body.code, body.status].filter(Boolean).join(' ');
                history.unshift('#' + id + ' ' + label + ' ' + detail);
                if (history.length > 32) history.pop();
                for (const update of listeners) update();
            }, { signal });
        }
    } catch (error) {
        controller.abort();
        throw error;
    }
    entry.addEventListener('click', () => showTasks(getRequestHeaders, bus, history, listeners), { signal });
    entry.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        entry.click();
    }, { signal });
    taskMenu = { entry, bus, dispose };
    return dispose;
}

function showTasks(getRequestHeaders, bus, history, listeners) {
    if (document.getElementById('task_panel')) return;
    const dialog = element('dialog', '', 'popup vertical_scrolling_dialogue_popup left_aligned_dialogue_popup');
    dialog.id = 'task_panel';
    dialog.setAttribute('aria-label', '任务管理');
    dialog.addEventListener('keydown', event => event.stopPropagation());
    const body = element('div', '', 'popup-body');
    const controls = element('div', '', 'flex-container alignItemsCenter');
    const previous = button('上一页', () => refresh(page - 1));
    const next = button('下一页', () => refresh(page + 1));
    const index = element('span');
    const notice = element('div', '正在查询…');
    notice.setAttribute('role', 'status');
    const list = element('div', '', 'popup-content');
    list.style.overflowWrap = 'anywhere';
    const reload = button('刷新', () => refresh());
    controls.append(element('h3', '任务管理'), reload, previous, index, next, button('关闭', () => dialog.close()));
    body.append(controls, element('small', '每个聊天仅显示最近的生成与插件记录。取消无法保证停止供应商计费。试点计时含排队，次数按开始回执统计。同进程 CPU 和内存无法精确分摊。'), notice, list);
    const errors = element('details');
    const summary = element('summary', '本页错误（最近 32 条）');
    summary.setAttribute('data-i18n', summary.textContent);
    const records = element('div');
    const showErrors = () => {
        records.replaceChildren(...recentRuntimeErrors().map(item => element('p', `${new Date(item.time).toLocaleTimeString()} · ${item.text} ×${item.count}`)));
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
    if (bus) {
        const details = element('details');
        const info = element('pre');
        info.style.whiteSpace = 'pre-wrap';
        const update = () => {
            const stats = bus.diagnostics();
            info.textContent = ['总线调用中 ' + stats.active + '，丢弃通知 ' + stats.dropped + '，订阅异常 ' + stats.faults, ...history].join('\n');
        };
        details.append(element('summary', '本页运行时诊断（最近 32 条）'), info);
        details.addEventListener('toggle', update);
        listeners.add(update);
        dialog.addEventListener('close', () => listeners.delete(update), { once: true });
        body.append(details);
    }
    dialog.append(body);
    document.body.append(dialog);
    dialog.showModal();

    let controller, page = 0, more = false;
    const clock = subscribeBackgroundPolling({
        resume: refresh,
        pause() {
            controller?.abort();
            controller = undefined;
        },
    });
    async function request(data, signal) {
        let response;
        try {
            response = await fetch('/api/background-generation/tasks', {
                method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(data), cache: 'no-store',
                signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            });
            if (!response.ok) throw new Error('Task request failed');
            const result = await response.json();
            if (data.action === 'list' && !Array.isArray(result?.tasks)) throw Error('Invalid task list');
            if ((data.action === 'cancel' && result?.state !== 'cancelled') || (data.action === 'review' && result?.state !== 'reviewed')) throw Error('Invalid task acknowledgement');
            return result;
        } catch (error) {
            if (!signal.aborted) reportTaskFailure({ stage: data.action, response, error });
            throw error;
        }
    }
    function cancel(task) {
        if (controller || !clock.active || !window.confirm(`取消 ${task.avatar} / ${task.file} 的生成？已发送的请求可能继续计费。`)) return;
        void refresh(page, task.generation.cancelKey);
    }
    function review({ avatar, file, generation }) {
        if (controller || !clock.active || !window.confirm(`确认已核对 ${avatar} / ${file} 的回复和模型用量？确认后允许手动生成，不会自动重发。`)) return;
        void refresh(page, undefined, { action: 'review', avatar, file, reviewKey: generation.reviewKey });
    }
    let restoring = false;
    async function recover(task) {
        if (restoring || controller || !clock.active || !window.confirm('确认将状态写回原聊天？关页结果会先在本页校验，恢复不会调用模型。')) return;
        restoring = true;
        let failure;
        const warn = error => {
            const item = failure ?? reportRuntimeError({ component: 'tasks', stage: 'recover', reason: error ? 'failed' : 'conflict', outcome: 'unconfirmed', error });
            try { toastr.warning(item?.text ?? '未确认恢复。请检查原聊天、保存版本和有效期。'); } catch { /* The panel may already be detached. */ }
        };
        try {
            const { recoverAnimaStatus } = await import('./background-generation.js');
            if (!dialog.open) return;
            if (await recoverAnimaStatus(task, { onFailure: item => { failure = item; } })) toastr.success('Anima 状态已恢复，未重发模型请求。');
            else warn();
        } catch (error) {
            warn(error);
        } finally {
            restoring = false;
            void refresh();
        }
    }
    async function refresh(target = page, cancelKey = undefined, reviewRequest = undefined) {
        if (controller || !dialog.open || !clock.active) return;
        clock.cancel();
        controller = new AbortController();
        const { signal } = controller;
        const current = () => dialog.open && clock.active && !signal.aborted;
        reload.disabled = previous.disabled = next.disabled = true;
        let message = '';
        try {
            if (cancelKey) {
                try {
                    await request({ action: 'cancel', cancelKey }, signal);
                    message = '已取消生成。';
                } catch (error) {
                    if (current()) message = reportTaskFailure({ stage: 'cancel', error })?.text ?? '任务已变化或取消结果无法确认，请核对最新状态。';
                }
            }
            if (reviewRequest) {
                try {
                    await request(reviewRequest, signal);
                    message = '已记录人工核对。';
                } catch (error) {
                    if (current()) message = reportTaskFailure({ stage: 'review', error })?.text ?? '核对未确认，请检查最新状态。';
                }
            }
            if (!current()) return;
            const result = bus ? await bus.call('st.server', 'tasks', { page: target }, { signal })
                : await request({ action: 'list', page: target }, signal);
            if (!current()) return;
            const labels = { status: 'Anima 状态', summary: 'Anima 总结', aux: '辅助接口', retrieval: 'Anima 检索', generation: '酒馆生成', embedding: '向量', rerank: '重排', upstream: '上游' };
            log.textContent = (result.requests ?? []).map(item => {
                const status = item.closed ? '连接已断开' : item.code ? 'HTTP ' + item.code : '等待响应';
                const steps = item.steps.map(step => [labels[step.stage], step.code || '连接异常', step.elapsed + 'ms'].join(' '));
                return [new Date(item.start).toLocaleTimeString(), '#' + item.id, labels[item.kind], status, (item.elapsed ?? Date.now() - item.start) + 'ms', ...steps].join(' · ');
            }).join('\n') || '暂无记录';
            const focusedKey = list.contains(document.activeElement) && document.activeElement.value;
            list.replaceChildren(...result.tasks.map(task => taskRow(task, cancel, review, recover)));
            if (target !== page) list.scrollTop = 0;
            if (focusedKey) [...list.querySelectorAll('button')].find(node => node.value === focusedKey)?.focus({ preventScroll: true });
            page = target;
            more = result.more;
            index.textContent = `第 ${page + 1} 页`;
            notice.textContent = message || (result.tasks.length ? '' : '本页暂无任务');
        } catch (error) {
            if (!current()) return;
            const failure = reportTaskFailure({ stage: 'list', error });
            notice.textContent = [message, failure?.text ?? '状态更新失败，请检查连接后刷新。'].filter(Boolean).join(' · ');
            list.replaceChildren();
        } finally {
            if (current()) {
                controller = undefined;
                reload.disabled = false;
                previous.disabled = page === 0;
                next.disabled = !more;
                clock.schedule(refresh, 5000);
            }
        }
    }
    dialog.addEventListener('close', () => {
        clock.dispose();
        dialog.remove();
    }, { once: true });
    void refresh();
}
