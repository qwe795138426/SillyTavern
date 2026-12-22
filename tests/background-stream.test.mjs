// Run from a source-only sandbox with ST_STREAM_BROWSER=/path/to/chrome.
// Default: host + Anima only. The separate ST_STREAM_SUITE=memory matrix
// requires the table plugin, including storage and DOM swipe scenarios.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';

async function browser(mode, json, holdSave, memory) {
    const report = data => fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => {
        for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(50); }
        throw Error(label + ' ' + document.querySelector('#toast-container')?.innerText);
    };
    const error = console.error;
    console.error = (...args) => { error(...args); void report({ log: args.map(String).join(' ').slice(0, 300) }); };
    window.addEventListener('error', e => report({ log: e.error?.stack ?? e.message }));
    window.addEventListener('unhandledrejection', e => report({ log: String(e.reason?.stack ?? e.reason) }));
    try {
        const host = await import('/script.js');
        const bg = await import('/scripts/background-generation.js');
        const { generateKoboldWithStreaming } = await import('/scripts/kai-settings.js');
        const { power_user } = await import('/scripts/power-user.js');
        power_user.message_token_count_enabled = false;
        const { accountStorage } = await import('/scripts/util/AccountStorage.js');
        const { eventSource, event_types } = await import('/scripts/events.js');
        accountStorage.init({ __migrated: true });
        const { setUserControls } = await import('/scripts/user.js');
        if (mode === 'storage') await setUserControls(true);
        const { chat } = host;
        window._ = (await import('/lib.js')).lodash;
        host.characters.push({ name: 'A', avatar: 'A.png', chat: 'test', json_data: '{}', data: { extensions: {} }, first_mes: 'hello' });
        host.setCharacterId(0);
        host.setCharacterName('A');
        const ctx = () => window.SillyTavern.getContext();
        host.reloadMarkdownProcessor();
        await host.getChat();
        const peer = location.search === '?peer';
        if (mode === 'cas') {
            const version = host.getChatVersion();
            if (peer) {
                chat[1].mes = 'peer edit';
                window.opener.peerSave = async () => {
                    const ok = await host.saveChat();
                    return { ok, version, local: chat[1].mes, warning: document.querySelector('#toast-container')?.innerText };
                };
                return;
            }
            window.open('/?peer', '_blank');
            await until(() => window.peerSave, 'peer load');
            chat[1].mes = 'owner edit';
            if (!await host.saveChat()) throw Error('owner save');
            const other = await window.peerSave();
            if (other.version !== version || other.ok !== false || other.local !== 'peer edit' || !other.warning?.includes('下载')) throw Error('peer conflict');
            await report({ done: true, version: host.getChatVersion() });
            return;
        }
        const lost = mode.startsWith('ack-');
        if (!host.getChatVersion() || chat.length !== (peer && mode !== 'user-tail' ? 3 : 2)) throw Error('load');
        if (!peer) bg.initBackgroundGeneration();
        const messages = () => chat.map((msg, i) => ({ ...msg, role: msg.is_user ? 'user' : 'assistant', message_id: i, message: msg.mes }));
        const book = [];
        window.TavernHelper = {
            getChatMessages(range, options) {
                if (options?.hide_state) return [];
                if (range === -1) return messages().slice(-1);
                if (typeof range === 'number') return [messages()[range]];
                const pair = /^(\d+)-(\d+)$/.exec(range);
                return pair ? messages().slice(+pair[1], +pair[2] + 1) : messages();
            },
            getCharData: () => host.characters[0],
            getVariables: ({ message_id }) => chat.at(message_id)?.variables ?? {},
            async updateVariablesWith(fn, { message_id }) {
                const row = chat.at(message_id);
                row.variables = await fn(structuredClone(row.variables ?? {}));
            },
            async setChatMessages(changes) {
                for (const { message_id, message, data } of changes) {
                    const row = chat.at(message_id);
                    if (message !== undefined) {
                        row.mes = message;
                        if (row.swipes) row.swipes[row.swipe_id ?? 0] = message;
                    }
                    if (data !== undefined) row.variables = structuredClone(data);
                }
            },
            getCharWorldbookNames: () => ({ primary: 'test', additional: [] }), getWorldbook: async () => structuredClone(book),
            createWorldbookEntries: async (_, entries) => book.push(...entries.map(entry => ({ ...entry, uid: crypto.randomUUID() }))),
            updateWorldbookWith: async (_, fn) => book.splice(0, book.length, ...await fn(structuredClone(book))),
            getChatWorldbookName: () => 'test', getOrCreateChatWorldbook: async () => 'test', getWorldbookNames: () => ['test'],
        };
        const load = name => new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = `/scripts/extensions/third-party/${name}/index.js`;
            script.type = 'module';
            script.onload = resolve;
            script.onerror = () => reject(Error(name));
            document.head.append(script);
        });
        await load('Anima-Memory-System');
        if (memory) await load('ST-Memory-Context');
        await until(() => bg.effects.size === (memory ? 6 : 2), 'plugin registrations');
        if (!memory && (window.Gaigai || [...bg.effects.keys()].some(op => !['anima.status', 'anima.summary'].includes(op)))) throw Error('unexpected plugin');
        await sleep(500);
        const { getAnimaConfig } = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/api.js');
        const config = getAnimaConfig();
        for (const name of ['status', 'llm']) Object.assign(config.api[name] ??= {}, { source: 'openai', stream: false, key: 'synthetic', url: location.origin, model: name });
        const { DEFAULT_STATUS_SETTINGS } = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/status_logic.js');
        config.status = { ...structuredClone(DEFAULT_STATUS_SETTINGS), status_enabled: true, update_management: { panel_enabled: false } };
        ctx().chatMetadata.anima_config = { auto_run: true };
        Object.assign(config.summary ??= {}, { trigger_interval: 2 });
        if (memory) Object.assign(window.Gaigai.config_obj, { masterSwitch: true, enabled: true, autoBackfill: false, cloudSync: true, autoSummary: false });
        if (mode.endsWith('disabled')) {
            config.status.status_enabled = false;
            ctx().chatMetadata.anima_config.auto_run = false;
            if (memory) window.Gaigai.config_obj.masterSwitch = false;
        }
        if (mode.endsWith('threshold')) {
            config.status.status_enabled = false;
            config.summary.trigger_interval = 100;
            if (memory) Object.assign(window.Gaigai.config_obj, { enabled: false, autoSummary: true, autoSummaryFloor: 100 });
        }
        const { getSummarySettings } = await import('/scripts/extensions/third-party/Anima-Memory-System/scripts/summary_logic.js');
        getSummarySettings(); // fill the per-chat defaults before saving
        if (mode === 'user-tail') {
            if (!peer) {
                await host.saveChatConditional();
                window.open('/?peer', '_blank');
                await until(() => window.loadedPeer, 'peer plugin loading');
                window.loadedPeer.startChecks = true;
            } else {
                bg.initBackgroundGeneration();
                window.opener.loadedPeer = window;
                await until(() => window.startChecks, 'start');
            }
            await host.openCharacterChat('test');
            for (let n = 0; n < 3; n++) await eventSource.emit(event_types.USER_MESSAGE_RENDERED, 1);
            window.dispatchEvent(new Event('online'));
            await sleep(5200);
            if (peer) {
                window.opener.peerDone = true;
                return;
            }
            await until(() => window.peerDone, 'peer summary');
            await sleep(3000);
            await host.openCharacterChat('test');
            if (ctx().chatMetadata.anima_last_summarized_id !== 0) throw Error('user-tail not committed');
            chat.push({ name: 'A', is_user: false, mes: 'second.', send_date: 'second', extra: {} },
                { name: 'U', is_user: true, mes: 'next', send_date: 'next', extra: {} });
            host.ensureSwipes(chat[2]);
            await host.saveChatConditional();
            await eventSource.emit(event_types.USER_MESSAGE_RENDERED, 3);
            await sleep(5200);
            await report({ done: true, version: host.getChatVersion() });
            return;
        }
        if (peer) {
            bg.initBackgroundGeneration();
            window.dispatchEvent(new Event('online'));
            await bg.processBackgroundEffects();
            window.peerBusy = () => bg.processing.has(chat.at(-1));
            window.opener.peerDone = true;
            return;
        }
        await host.saveChatConditional();
        const events = [], restored = [];
        for (const type of [event_types.CHAT_CHANGED, event_types.CHAT_LOADED]) eventSource.once(type, () => restored.push(type));
        for (const type of [event_types.MESSAGE_RECEIVED, event_types.CHARACTER_MESSAGE_RENDERED]) eventSource.on(type, () => events.push(type));
        const base = host.getChatVersion();
        const processor = json ? null : new host.StreamingProcessor('normal', false, new Date(), '', {});
        host.setProcessor(processor);
        const job = bg.beginBackground('normal', 0, null, (processor?.abortController ?? new AbortController()).signal);
        let draft, text;
        if (json) {
            const data = await host.sendGenerationRequest('normal', {}, { background: job.headers });
            if (!job.ownsTurn()) throw Error('lost prompt');
            await host.saveReply({ type: 'normal', getMessage: host.extractMessageFromData(data), backgroundId: job.id, swipes: ['alternate'] });
            draft = chat.at(-1);
        } else {
            Object.assign(processor, { ownsPrompt: job.ownsPrompt, backgroundId: job.id, onInterrupted: () => bg.interruptedBackground(job.id) });
            processor.generator = await generateKoboldWithStreaming({ streaming: true }, processor.abortController.signal, job.headers);
            if (mode === 'progress' || mode === 'ack-progress') eventSource.once(event_types.STREAM_TOKEN_RECEIVED, () => host.saveChatConditional());
            text = await processor.generate();
            draft = chat.at(-1);
        }
        if (lost) {
            const saving = mode === 'ack-switch' ? host.saveChat() : json ? host.saveChatConditional() : processor.onFinishStreaming(processor.messageId, text).catch(error => {
                if (error.name !== 'GenerationSaveError' || error.cause?.code !== 'save_result_unknown') throw error;
                return false;
            });
            const waitForHold = async () => {
                for (let n = 0; n < 100; n++) {
                    if ((await (await fetch('/probe')).json()).delayed) return;
                    await sleep(50);
                }
                throw Error('missing request hold');
            };
            let queued;
            if (holdSave) {
                await waitForHold();
                if (mode === 'ack-edit') {
                    draft.mes = 'local edit';
                    queued = host.saveChat();
                }
                if (mode === 'ack-inflight') {
                    window.dispatchEvent(new Event('online'));
                    await sleep(350);
                    if (host.getChatVersion() !== base || chat.at(-1) !== draft || document.querySelector('#toast-container')?.innerText.includes('点击下载')) throw Error('premature conflict');
                }
                if (mode === 'ack-switch') await host.openCharacterChat('other');
                if (mode === 'ack-other') {
                    const post = (route, body) => fetch('/api/chats/' + route, { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify(body) });
                    const dest = { avatar_url: 'A.png', file_name: 'test' };
                    const read = await post('get', dest);
                    // Even a byte-identical replacement invalidates the receipt.
                    if (!(await post('save', { ...dest, chat: await read.json(), version: read.headers.get('X-ST-Chat-Version') })).ok) throw Error('other write');
                }
                await fetch('/release', { method: 'POST' });
            }
            if (await saving !== false) throw Error('unconfirmed save reported success');
            if (queued && await queued !== false) throw Error('queued edit retried');
            host.setProcessor(null);
            await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
            if (mode === 'ack-meta') {
                await waitForHold();
                ctx().chatMetadata.unsaved = 'local metadata';
                await fetch('/release', { method: 'POST' });
            }
            if (mode === 'ack-candidate') draft.swipes.push('local candidate');
            if (mode === 'ack-missing') await fetch('/api/background-generation', { method: 'POST', headers: host.getRequestHeaders(),
                body: JSON.stringify({ avatar: 'A.png', file: 'test', id: job.id, action: 'cancel' }) });
            if (['ack-edit', 'ack-switch', 'ack-other', 'ack-missing', 'ack-mismatch', 'ack-content', 'ack-meta', 'ack-candidate'].includes(mode)) {
                await sleep(650);
                window.dispatchEvent(new Event('online'));
                await bg.processBackgroundEffects();
                await sleep(1100);
                if (mode === 'ack-switch') {
                    if (chat.at(-1).mes !== 'other chat' || host.hasChatSaveConflict()) throw Error('late response crossed chats');
                } else {
                    if (chat.at(-1) !== draft || !host.hasChatSaveConflict() || host.getChatVersion() !== base || !document.querySelector('#toast-container')?.innerText.includes('点击下载')) throw Error('unprotected local reply');
                    if (mode === 'ack-edit') {
                        if (draft.mes !== 'local edit') throw Error('edit lost');
                        let contents;
                        const createURL = URL.createObjectURL;
                        URL.createObjectURL = blob => {
                            if (blob.type === 'application/jsonl') contents = blob.text();
                            return createURL(blob);
                        };
                        HTMLAnchorElement.prototype.click = function () {
                            if (!this.download.endsWith('local.jsonl')) throw Error('recovery filename');
                        };
                        const toast = [...document.querySelectorAll('#toast-container .toast')].find(el => el.innerText.includes('点击下载'));
                        toast.click();
                        if (JSON.parse((await contents).split('\n').at(-1)).mes !== 'local edit') throw Error('invalid recovery copy');
                    }
                    if (mode === 'ack-meta' && ctx().chatMetadata.unsaved !== 'local metadata') throw Error('metadata lost');
                    if (mode === 'ack-candidate' && draft.swipes.at(-1) !== 'local candidate') throw Error('candidate lost');
                    if (await host.saveChat() !== false) throw Error('unsafe retry');
                }
                await report({ done: true, protected: true, events, base, id: job.id });
                return;
            }
            await until(() => chat.at(-1) !== draft && !host.hasChatSaveConflict(), 'ack reload');
            if (json && chat.at(-1).swipes[1] !== 'alternate') throw Error('lost candidate');
        } else if (mode === 'online') {
            book.push({ uid: 41, name: '[ANIMA_Chat_History_Container]', content: 'temporary' },
                { uid: 42, name: '[ANIMA_Knowledge_Container]', content: 'temporary', enabled: true });
            await processor.onFinishStreaming(processor.messageId, text);
            await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
            if (book.find(e => e.uid === 41)?.content !== '' || book.find(e => e.uid === 42)?.enabled !== false) throw Error('temporary entries retained');
            host.setProcessor(null);
        } else {
            host.setProcessor(null);
            if (!processor.isStopped || !draft.extra?.background_draft) throw Error('no interrupted draft ' + text);
            if (mode === 'edited') {
                draft.mes = 'local edit';
                await until(() => document.querySelector('#toast-container')?.innerText.includes('点击下载'), 'recovery notice');
                if (chat.at(-1) !== draft || draft.mes !== 'local edit') throw Error('local edit lost');
                await host.openCharacterChat('test');
            }
            await until(() => chat.at(-1) !== draft, 'reload');
            // Without the table plugin, interrupted drafts must NOT emit
            // completion events. Recovery publishes a chat change/load pair.
            if (!memory) {
                await until(() => restored.length === 2, 'recovery events');
                if (events.length) throw Error('interrupted draft emitted completion events');
            }
        }
        if (mode.endsWith('partial')) {
            if (memory) window.Gaigai.config_obj.masterSwitch = false;
            ctx().chatMetadata.anima_config.auto_run = false;
            // An unacknowledged metadata edit must block even the status
            // claim. Commit the setting before exercising a partial receipt.
            await bg.processBackgroundEffects();
            if (chat.at(-1).variables?.anima_data !== undefined) throw Error('unconfirmed status');
            if (await host.saveChatConditional() === false || !host.captureChatSession('confirmed')()) throw Error('partial settings save');
            await bg.processBackgroundEffects();
            if (mode === 'restore-partial' || mode === 'expired-partial') {
                if (chat.at(-1).variables?.anima_data !== undefined) throw Error('fault did not prevent commit');
                const { tasks } = await (await fetch('/api/background-generation/tasks', {
                    method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify({ action: 'list', page: 0 }),
                })).json();
                const task = tasks.find(t => t.file === 'test');
                if (!task?.plugins.some(p => p.state === 'unknown' && p.recoverUntil > Date.now())) throw Error('no checkpoint');
                if (!await bg.recoverAnimaStatus(task)) throw Error('restore failed');
                if (await bg.recoverAnimaStatus(task)) throw Error('duplicate restore');
            }
            if (chat.at(-1).variables?.anima_data?.state !== 'saved' || ctx().chatMetadata.anima_last_summarized_id !== undefined) throw Error('partial state');
            ctx().chatMetadata.anima_config.auto_run = true;
            if (memory) window.Gaigai.config_obj.masterSwitch = true;
            if (await host.saveChatConditional() === false || !host.captureChatSession('confirmed')()) throw Error('partial settings restore');
            window.dispatchEvent(new Event('online'));
        }
        if (['tabs', 'ack-stream', 'ack-json'].includes(mode)) {
            const otherTab = window.open('/?peer', '_blank');
            await until(() => window.peerDone, 'peer claims');
            // The hidden opener intentionally pauses polling. Let both tabs
            // finish their claims, then test automatic sync on foregrounding.
            await until(() => !otherTab.peerBusy(), 'peer effects settled');
            otherTab.close();
            await until(() => !document.hidden, 'opener visible');
            window.dispatchEvent(new Event('online'));
        }
        await sleep(1800);
        await until(() => !bg.processing.has(chat.at(-1)), 'plugins');
        window.dispatchEvent(new Event('online'));
        await sleep(1400);
        if (lost) {
            await host.openCharacterChat('test');
            window.dispatchEvent(new Event('online'));
            await bg.processBackgroundEffects();
        }
        const last = chat.at(-1);
        if (mode === 'storage') {
            const { m, snapshotHistory } = window.Gaigai;
            const old = structuredClone(snapshotHistory['2']);
            if (!old || !JSON.stringify(old).includes('synthetic')) throw Error('missing table snapshot');
            m.get(0).r = [['first save']];
            m.save(true, true);
            for (let n = 0; n < 40; n++) {
                if ((await (await fetch('/probe')).json()).delayed) break;
                await sleep(20);
            }
            m.get(0).r = [['new memory']];
            m.save(true, true);
            await sleep(900);
            const stale = structuredClone(ctx().chatMetadata.gaigai);
            stale.ts += 100000;
            stale.d[0].r = Array(8).fill(['old cache']);
            localStorage.setItem(`gg_data_${m.gid()}`, JSON.stringify(stale));
            snapshotHistory['2'] = old;
            await host.openCharacterChat('test');
            await sleep(1400);
            if (m.get(0)?.r?.[0]?.[0] !== 'new memory') throw Error('stale snapshot restored');
            if (!JSON.stringify(window.Gaigai.snapshotHistory['2']).includes('new memory')) throw Error('snapshot not renewed');
        }
        if (mode === 'swipe' || mode === 'swipe-guard') {
            const { m } = window.Gaigai;
            const row = name => `<Memory>insertRow(0,{"0":"${name}"})</Memory>`;
            const check = async (slot, expected, paid) => {
                const last = chat.at(-1);
                const disk = await (await fetch('/table-state')).json();
                const memory = rows => rows?.map(row => row[0]);
                const snapshot = window.Gaigai.snapshotHistory['2'];
                const actual = [memory(m.get(0).r), memory(snapshot?.data[0]?.r), memory(disk.rows)];
                if (!actual.every(rows => JSON.stringify(rows) === JSON.stringify(expected)) || disk.slot !== slot || last.swipe_id !== slot
                    || disk.version !== host.getChatVersion() || disk.active !== m.tableTarget()?.key || disk.active !== m.candidates?.active || snapshot?.candidate !== disk.active
                    || (last.extra.background_id ?? null) !== (slot === 0 ? job.id : null) || disk.background !== (slot === 0 ? job.id : null)
                    || disk.paid.join() !== paid || host.hasChatSaveConflict()) {
                    throw Error(JSON.stringify({ slot, expected, actual, disk, version: host.getChatVersion(), paid }));
                }
            };
            const paid = 'chat,status,llm';
            let swiped = 0;
            eventSource.on(event_types.MESSAGE_SWIPED, () => swiped++);
            const click = async (direction, slot) => {
                const previous = swiped;
                document.querySelector(`#chat .last_mes .swipe_${direction}`).click();
                await until(() => swiped > previous && host.swipeState === 'none' && chat.at(-1).swipe_id === slot, 'DOM swipe ' + direction);
                await sleep(slot === 2 ? 2600 : 1450);
                await until(() => !bg.processing.has(chat.at(-1)), 'swipe effects');
            };
            const generate = async type => {
                const data = await host.sendGenerationRequest(type, { synthetic: type });
                await host.saveReply({ type, getMessage: host.extractMessageFromData(data) });
                const last = chat.at(-1);
                if (last.extra.background_id || last.swipe_info[last.swipe_id].extra.background_id) throw Error('inherited background id');
                await host.saveChatConditional();
                host.unblockGeneration(type);
                await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
                await eventSource.emit(event_types.GENERATION_ENDED, chat.length);
            };
            window.testSwipe = () => generate('swipe');
            host.syncMesToSwipe();
            last.swipes.push('alternative. ' + row('second'));
            last.swipe_info.push({ send_date: 'alternate', extra: {} });
            await host.saveChatConditional();
            await check(0, ['synthetic'], paid);
            if (mode === 'swipe-guard') {
                const config = window.Gaigai.config_obj;
                const original = m.candidates.active;
                config.enabled = false;
                await click('right', 1);
                const unchanged = async () => {
                    const disk = await (await fetch('/table-state')).json();
                    if (disk.active !== original || disk.rows[0]?.[0] !== 'synthetic' || m.get(0).r[0]?.[0] !== 'synthetic'
                        || window.Gaigai.snapshotHistory['2'].candidate !== original || disk.paid.join() !== paid) throw Error('unsafe swipe restore');
                };
                await unchanged();
                config.enabled = true;
                await click('left', 0);
                // Legacy/missing base and a manually edited input history must
                // both leave the active table alone, even with a valid command.
                const base = m.candidates.base;
                delete m.candidates.base;
                await click('right', 1);
                await unchanged();
                await click('left', 0);
                m.candidates.base = base;
                chat[1].mes = 'edited question';
                await click('right', 1);
                await unchanged();
                await report({ done: true, protected: true, version: host.getChatVersion() });
                return;
            }
            await click('right', 1);
            await check(1, ['second'], paid);
            m.get(0).r[0][0] = 'manual';
            m.save(true, true);
            await sleep(250);
            await check(1, ['manual'], paid);
            await click('left', 0);
            await check(0, ['synthetic'], paid);
            await click('right', 1);
            await check(1, ['manual'], paid);
            await click('right', 2);
            const regenerated = paid + ',swipe,status';
            await check(2, ['third'], regenerated);
            m.get(0).r[0][0] = 'third edited';
            m.save(true, true);
            await sleep(250);
            await check(2, ['third edited'], regenerated);
            await generate('appendFinal');
            await sleep(1500);
            await until(() => !bg.processing.has(chat.at(-1)), 'continued effects');
            const continued = regenerated + ',appendFinal,status';
            await check(2, ['third edited', 'more'], continued);
            await host.openCharacterChat('test');
            await sleep(1350);
            await check(2, ['third edited', 'more'], continued);
            await click('left', 1);
            await check(1, ['manual'], continued);
            await click('left', 0);
            await eventSource.emit(event_types.MESSAGE_SWIPED, 2);
            await eventSource.emit(event_types.MESSAGE_SWIPED, 2);
            await bg.processBackgroundEffects();
            await check(0, ['synthetic'], continued);
            await host.openCharacterChat('test');
            await sleep(1500);
            await check(0, ['synthetic'], continued);
        }
        const summaryCount = book.filter(entry => entry.content?.includes('stored')).length;
        const data = { done: true, events, restored, summaries: summaryCount, last: chat.at(-1).mes, version: host.getChatVersion(), id: chat.at(-1).extra.background_id, expected: job.id };
        if (mode === 'storage') {
            const { m } = window.Gaigai;
            const previous = m.gid();
            await fetch('/switch-test-account', { method: 'POST' });
            await setUserControls(true);
            await host.openCharacterChat('test');
            await sleep(1300);
            if (!m.gid() || m.gid() === previous || m.id !== m.gid() || m.get(0).r.length) throw Error('account cache leak');
            m.get(0).r = [['other account']];
            m.save(true, true);
            await sleep(500);
        }
        await report(data);
    } catch (e) { await report({ error: String(e.stack ?? e) }); }
}

const suite = process.env.ST_STREAM_SUITE ?? 'anima';
assert.ok(['anima', 'memory'].includes(suite), 'unknown ST_STREAM_SUITE');
const memory = suite === 'memory';
const memoryCases = ['storage', 'swipe', 'swipe-guard'];
const cases = ['user-tail', 'recovered', 'online', 'progress', 'edited', 'disabled', 'threshold', 'tabs', 'partial', 'cas',
    'ack-stream', 'ack-json', 'ack-progress', 'ack-partial', 'ack-disabled', 'ack-threshold', 'ack-edit', 'ack-switch', 'ack-other', 'ack-missing',
    'ack-mismatch', 'ack-content', 'ack-meta', 'ack-candidate', 'ack-inflight'];
if (!memory) cases.push('restore-partial', 'expired-partial');
if (memory) cases.push(...memoryCases);
for (const mode of cases) test(`stream ${mode} through real host, ${suite}, HTTP and disk`, { skip: !process.env.ST_STREAM_BROWSER, timeout: 40000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-stream-'));
    Object.assign(process.env, { SILLYTAVERN_BACKUPS_CHAT_ENABLED: 'false', SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS: '-1',
        SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL: '0', SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY: 'true' });
    const { backgroundRouter, withBackgroundGeneration, chatFileVersion } = await import('../src/background-generation.js');
    const { router } = await import('../src/endpoints/chats.js');
    const app = express();
    const result = Promise.withResolvers();
    const file = path.join(root, 'chats/A/test.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [{ chat_metadata: { integrity: 'start', tainted: true } }, { name: 'A', is_user: false, mes: 'hello', extra: {} },
        { name: 'U', is_user: true, mes: 'question', send_date: 'today', extra: {} }].map(row => JSON.stringify(row)).join('\n'));
    if (mode === 'ack-switch') fs.writeFileSync(path.join(root, 'chats/A/other.jsonl'), fs.readFileSync(file, 'utf8').replace('question', 'other chat'));
    let handle = 'user';
    const other = path.join(root, 'other/chats/A/test.jsonl');
    if (mode === 'storage') {
        fs.mkdirSync(path.dirname(other), { recursive: true });
        fs.copyFileSync(file, other);
        app.get('/api/users/me', (_req, res) => res.json({ handle }));
        app.post('/switch-test-account', (_req, res) => { handle = 'other'; res.end(); });
    }
    app.use(express.json(), (req, res, next) => {
        const base = handle === 'user' ? root : path.join(root, 'other');
        req.user = { profile: { handle }, directories: { root: base, chats: path.join(base, 'chats'), backups: base } };
        res.set('Content-Security-Policy', "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'");
        next();
    });
    app.post('/report', (req, res) => {
        res.end();
        if (req.body.log) t.diagnostic(req.body.log);
        if (req.body.error) result.reject(Error(req.body.error));
        if (req.body.done) result.resolve(req.body);
    });
    const json = ['ack-json', 'ack-partial', 'ack-disabled', 'ack-edit', 'ack-switch'].includes(mode);
    const holdSave = ['ack-edit', 'ack-switch', 'ack-other', 'ack-inflight'].includes(mode);
    let delayed = false, lostId, committed, release;
    const polls = [], writes = [], starts = [];
    app.get('/probe', (req, res) => res.json({ delayed }));
    app.post('/release', (req, res) => {
        if (mode === 'ack-inflight' && !polls.some(p => p.commit === committed)) result.reject(Error('missing early poll'));
        release();
        res.end();
    });
    app.post('/api/chats/save', (req, res, next) => {
        if (mode === 'cas') res.on('finish', () => writes.push(res.statusCode));
        const id = req.body.chat?.at(-1)?.extra?.background_id;
        if (mode.startsWith('ack-') && id && !lostId && !req.body.progressId) {
            lostId = id;
            // Chromium may silently retry an empty response on a reused
            // socket. Truncate a started response to fault the original POST.
            const drop = () => {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
                res.write('{');
                setTimeout(() => res.destroy(), 25);
            };
            if (mode === 'ack-missing') return drop();
            // Drop the real HTTP response only after the atomic save, job and
            // effect receipts have returned successfully from the route.
            res.send = data => {
                if (!data.ok || !data.integrity || data.version !== chatFileVersion(file)) return result.reject(Error('expected foreground commit'));
                committed = data.version;
                if (!holdSave) return drop();
                delayed = true;
                release = drop;
            };
        }
        if (mode === 'storage' && !delayed && JSON.stringify(req.body).includes('first save')) {
            delayed = true;
            return setTimeout(next, 350);
        }
        next();
    });
    app.post('/api/chats/get', (req, res, next) => {
        if (mode === 'ack-meta' && committed && !delayed) {
            delayed = true;
            release = next;
            return;
        }
        if (mode === 'ack-content' && committed) {
            const send = res.send.bind(res);
            res.send = data => {
                if (Array.isArray(data)) data.at(-1).extra.changed = true;
                return send(data);
            };
        }
        next();
    });
    app.use('/api/chats', router);
    app.post('/api/background-generation', (req, res, next) => {
        if (lostId && req.body.action === 'status') {
            const json = res.json.bind(res);
            res.json = data => {
                polls.push({ id: req.body.id, commit: data.replyVersion });
                return json(mode === 'ack-mismatch' ? { ...data, id: 'different' } : data);
            };
        }
        next();
    });
    const actions = [];
    let staged = false;
    app.post('/api/background-generation/effects', (req, res, next) => {
        if (mode === 'expired-partial' && req.body.op === 'anima.status' && req.body.action === 'progress' && req.body.phase === 'parsed') {
            // Simulate the tab returning after five minutes without a successful heartbeat.
            const directory = path.join(root, '.background-effects');
            const receiptFile = path.join(directory, fs.readdirSync(directory).find(name => name.endsWith('.json')));
            const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
            receipt.tasks['anima.status'].time -= 301000;
            fs.writeFileSync(receiptFile, JSON.stringify(receipt));
        }
        if (mode === 'restore-partial' && req.body.op === 'anima.status') {
            if (req.body.action === 'checkpoint') staged = true;
            if (staged && req.body.action === 'check') {
                staged = false;
                return res.sendStatus(503);
            }
        }
        if (req.body.action === 'start') starts.push(req.body.op);
        if (req.body.op === 'anima.summary') actions.push([req.body.action, req.body.range]);
        next();
    });
    app.use('/api/background-generation', backgroundRouter);
    const calls = [];
    app.get('/table-state', (req, res) => {
        const history = fs.readFileSync(file, 'utf8').split('\n').map(row => JSON.parse(row));
        const last = history.at(-1);
        const state = history[0].chat_metadata.gaigai;
        res.json({ rows: state?.d[0].r, active: state?.candidates?.active, version: chatFileVersion(file),
            slot: last.swipe_id, background: last.extra.background_id ?? null, paid: calls });
    });
    const kobold = express.Router();
    app.use('/api/backends/kobold', kobold);
    kobold.post('/generate', withBackgroundGeneration(async (req, stream) => {
        if (mode === 'swipe' && req.body.synthetic) {
            calls.push(req.body.synthetic);
            const more = req.body.synthetic === 'appendFinal' ? ' <Memory>insertRow(0,{"0":"more"})</Memory>' : '';
            return stream.json({ results: [{ text: 'new. <Memory>insertRow(0,{"0":"third"})</Memory>' + more }] });
        }
        calls.push('chat');
        if (json) {
            return stream.json({ results: [{ text: 'partial done <Memory>insertRow(0,{"0":"synthetic"})</Memory>' }] });
        }
        stream.write('data: {"token":"partial"}\n\n');
        await new Promise(resolve => setTimeout(resolve, 250));
        if (mode !== 'online' && !mode.startsWith('ack-')) req.res.destroy();
        stream.end('data: {"token":" done <Memory>insertRow(0,{\\"0\\":\\"synthetic\\"})</Memory>"}\n\ndata: [DONE]\n\n');
    }));
    app.post('/api/plugins/anima-rag/proxy/forward', (req, res) => {
        const { model } = typeof req.body.body === 'string' ? JSON.parse(req.body.body) : req.body.body;
        calls.push(model);
        const content = model === 'status' ? '{"updates":{"state":"saved"}}' : '{"summaries":[{"summary":"stored"}]}';
        res.json({ choices: [{ message: { content } }] });
    });
    if (!memory) app.use('/scripts/extensions/third-party/ST-Memory-Context', (req, res) => {
        result.reject(Error('unexpected table plugin request'));
        res.sendStatus(403);
    });
    app.get('/', (req, res) => res.send(fs.readFileSync('public/index.html', 'utf8').replace('</body>', `<script type="module">(${browser})(${JSON.stringify(mode)}, ${json}, ${holdSave}, ${memory});</script></body>`)));
    app.post('/api/ping', (_, res) => res.set('X-ST-Generation-Protocol', 'chat-v1.fixture').sendStatus(204));
    app.get('/script.js', (req, res) => res.type('js').send(fs.readFileSync('public/script.js', 'utf8').replace('await firstLoadInit();', 'generationProtocol = "chat-v1.fixture";')
        .replace("generation = Generate('swipe');", 'generation = window.testSwipe();')
        + '\nmain_api = "kobold"; export { StreamingProcessor, unblockGeneration }; export function setProcessor(p) { streamingProcessor = p; }'));
    app.get('/scripts/background-generation.js', (req, res) => res.type('js').send(fs.readFileSync('public/scripts/background-generation.js', 'utf8') + '\nexport { effects, processing };'));
    app.use(express.static('bundle'), express.static('public'));
    app.use((req, res) => res.json({}));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const chrome = spawn(process.env.ST_STREAM_BROWSER, ['--headless', '--disable-background-networking', '--disable-component-update', '--no-first-run',
        '--disable-popup-blocking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-sync', '--no-default-browser-check', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${root}/browser`,
        `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
    t.after(async () => {
        if (chrome.exitCode === null && chrome.signalCode === null) { const exited = once(chrome, 'exit'); chrome.kill(); await exited; }
        server.closeAllConnections(); server.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const timer = setTimeout(() => result.reject(Error('browser timeout')), 32000);
    try {
        const data = await result.promise;
        if (mode === 'user-tail') {
            const [header] = fs.readFileSync(file, 'utf8').split('\n').map(row => JSON.parse(row));
            assert.equal(header.chat_metadata.anima_last_summarized_id, 2, JSON.stringify({ calls, actions }));
            assert.deepEqual(calls, ['llm', 'llm']);
            assert.equal(data.version, chatFileVersion(file));
            return;
        }
        if (mode === 'swipe-guard') {
            assert.ok(data.protected);
            assert.equal(data.version, chatFileVersion(file));
            assert.deepEqual(calls, ['chat', 'status', 'llm']);
            assert.deepEqual(starts.sort(), ['anima.status', 'anima.summary', 'memory.table']);
            return;
        }
        if (mode === 'cas') {
            assert.deepEqual(writes, [200, 409]);
            assert.equal(data.version, chatFileVersion(file));
            assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').split('\n').at(-1)).mes, 'owner edit');
            return;
        }
        if (mode.startsWith('ack-')) {
            assert.ok(lostId);
            assert.equal(data.id, lostId);
            if (mode !== 'ack-switch') assert.ok(polls.some(poll => poll.id === lostId && poll.commit === committed), JSON.stringify(polls));
            if (data.protected) {
                assert.deepEqual(calls, ['chat']);
                assert.equal(data.events.length, 2);
                assert.deepEqual(actions, []);
                assert.deepEqual(starts, []);
                const last = JSON.parse(fs.readFileSync(file, 'utf8').split('\n').at(-1));
                if (mode === 'ack-missing') {
                    assert.equal(last.mes, 'question');
                    assert.equal(chatFileVersion(file), data.base);
                } else {
                    assert.match(last.mes, /^partial done/);
                    assert.equal(last.extra.background_id, lostId);
                    assert.equal(chatFileVersion(file) === committed, mode !== 'ack-other');
                }
                return;
            }
        }
        assert.equal(data.id, data.expected);
        assert.equal(data.version, chatFileVersion(file));
        if (memory) {
            // Keep the combined plugin matrix's original event contract.
            assert.equal(data.events.length, mode === 'swipe' ? 6 : 2);
        } else if (mode.startsWith('ack-') || mode === 'online') {
            assert.deepEqual(data.events, ['message_received', 'character_message_rendered']);
        } else {
            assert.deepEqual(data.restored, ['chat_id_changed', 'chatLoaded']);
            assert.deepEqual(data.events, []);
        }
        assert.match(data.last, /^partial done/);
        const parsed = fs.readFileSync(file, 'utf8').split('\n').map(row => JSON.parse(row));
        const receipts = path.join(root, '.background-effects');
        if (mode.endsWith('disabled') || mode.endsWith('threshold')) {
            assert.deepEqual(calls, ['chat']);
            assert.deepEqual(starts, []);
            assert.equal(data.summaries, 0);
            assert.equal(parsed.at(-1).variables?.anima_data, undefined);
            assert.ok(!JSON.stringify(parsed[0].chat_metadata.gaigai ?? {}).includes('synthetic'));
            assert.equal(parsed[0].chat_metadata.anima_last_summarized_id, undefined);
            return;
        }
        const receipt = JSON.parse(fs.readFileSync(path.join(receipts, fs.readdirSync(receipts)[0]), 'utf8'));
        const { queuedAt, endedAt, firstMs } = receipt.tasks['anima.status'];
        assert.ok(Number.isSafeInteger(queuedAt) && Number.isSafeInteger(endedAt) && endedAt >= queuedAt);
        assert.ok(Number.isSafeInteger(firstMs) && firstMs >= 0 && firstMs <= endedAt - queuedAt);
        const expectedTasks = { 'anima.status': { state: 'done', stage: 'done', dispatched: true, traced: true, queuedAt, endedAt, firstMs }, 'anima.summary': { state: 'done' } };
        if (memory) expectedTasks['memory.table'] = { state: 'done' };
        if (mode.startsWith('ack-')) assert.deepEqual(starts.sort(), Object.keys(expectedTasks).sort());
        assert.equal(receipt.version, data.version);
        assert.deepEqual(receipt.tasks, expectedTasks);
        assert.deepEqual(calls, mode === 'swipe' ? ['chat', 'status', 'llm', 'swipe', 'status', 'appendFinal', 'status'] : ['chat', 'status', 'llm']);
        // At interval 2 the target is user floor 1, so Anima closes the
        // batch at the previous assistant floor and retains the user turn.
        assert.equal(parsed[0].chat_metadata.anima_last_summarized_id, 0);
        assert.equal(parsed[0].chat_metadata.anima_last_summarized_index, 1);
        if (!['tabs', 'ack-stream', 'ack-json'].includes(mode)) assert.equal(data.summaries, 1); // each browser tab has its own synthetic TavernHelper
        assert.equal(parsed.at(-1).variables.anima_data.state, 'saved');
        if (mode === 'storage') {
            assert.ok(delayed);
            assert.deepEqual(parsed[0].chat_metadata.gaigai.d[0].r, [['new memory']]);
            const otherHeader = JSON.parse(fs.readFileSync(other, 'utf8').split('\n')[0]);
            assert.deepEqual(otherHeader.chat_metadata.gaigai.d[0].r, [['other account']]);
        } else if (memory) assert.deepEqual(parsed[0].chat_metadata.gaigai.d[0].r.map(row => row[0]), ['synthetic']);
        else assert.equal(parsed[0].chat_metadata.gaigai, undefined);
    } finally { clearTimeout(timer); }
});
