import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

for (const background of [false, true]) test(`HTTP 502: explicit review without reload or replay (background=${background})`, async ({ page }) => {
    test.setTimeout(90000);
    const calls = [];
    let job, reviews = 0;
    if (background) {
        await page.route('**/api/background-generation/tasks', route => {
            const body = route.request().postDataJSON();
            if (body.action === 'review' && body.reviewKey === 'receipt' && body.avatar === job.avatar && body.file === job.file) {
                reviews++;
                return route.fulfill({ json: { state: 'reviewed' } });
            }
            expect(body.action).toBe('list');
            return route.fulfill({ json: { more: false, tasks: [{ avatar: job.avatar, file: job.file, plugins: [],
                generation: { state: 'failed', phase: 'unknown', reviewKey: reviews ? undefined : 'receipt' } }] } });
        });
        await page.route('**/api/background-generation', route => {
            const body = route.request().postDataJSON();
            if (!job || body.id !== job.id) return route.continue();
            expect(body.action).toBe('status');
            return route.fulfill({ headers: { 'X-ST-Chat-Version': job.version }, json: { id: job.id, state: 'failed', phase: 'unknown' } });
        });
    }
    await page.route('**/api/backends/chat-completions/generate', async route => {
        const headers = route.request().headers();
        calls.push(JSON.parse(decodeURIComponent(headers['x-st-generation'])).id);
        if (calls.length === 1 && background) job = JSON.parse(decodeURIComponent(headers['x-st-background']));
        if (calls.length === 1) return route.fulfill({ status: 502, headers: { 'X-ST-Provider-Status': '502', 'X-ST-Generation-Result': 'unknown' }, json: { error: { message: 'private-fixture' } } });
        return route.fulfill({ json: { choices: [{ message: { content: 'Manual reply' }, finish_reason: 'stop' }] } });
    });
    await testSetup.awaitST({ page });
    await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    await page.evaluate(async background => {
        const host = await import('/script.js');
        const { oai_settings } = await import('/scripts/openai.js');
        const { accountStorage } = await import('/scripts/util/AccountStorage.js');
        await host.getCharacters();
        await host.selectCharacterById(0);
        accountStorage.setItem('background_generation', String(background));
        host.changeMainAPI('openai');
        Object.assign(oai_settings, { chat_completion_source: 'custom', custom_model: 'offline', stream_openai: false });
        window.generateOnce = async () => {
            host.setOnlineStatus('Valid');
            try { await host.Generate('normal'); } catch { /* Assert state and dispatches, not provider text. */ }
            return host.hasUnconfirmedGeneration();
        };
        window.initialRows = host.chat.length;
        document.getElementById('send_textarea').value = background ? 'Background question' : 'Foreground question';
    }, background);
    expect(await page.evaluate(() => window.generateOnce())).toBe(true);
    expect(calls).toHaveLength(1);
    await expect(page.locator('#toast-container')).toContainText('任务管理');
    expect(await page.evaluate(() => window.generateOnce())).toBe(true);
    expect(calls).toHaveLength(1);
    await page.evaluate(() => document.getElementById('option_tasks').click());
    const dialog = page.locator('#task_panel');
    const review = dialog.getByRole('button', { name: background ? '已核对用量' : '核对本页 502' });
    page.once('dialog', prompt => prompt.dismiss());
    await review.click();
    expect(await page.evaluate(async () => (await import('/script.js')).hasUnconfirmedGeneration())).toBe(true);
    page.once('dialog', prompt => prompt.accept());
    await review.click();
    await expect(dialog).toContainText('已核对 502');
    await expect(dialog).not.toContainText('private-fixture');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    expect(calls).toHaveLength(1);
    expect(reviews).toBe(Number(background));
    expect(await page.evaluate(() => window.generateOnce())).toBe(false);
    expect(calls).toHaveLength(2);
    expect(new Set(calls).size).toBe(2);
    const texts = await page.evaluate(() => SillyTavern.getContext().chat.slice(window.initialRows).map(m => m.mes));
    expect(texts).toEqual([background ? 'Background question' : 'Foreground question', 'Manual reply']);
});
