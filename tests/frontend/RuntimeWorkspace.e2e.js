import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

for (const width of [1280, 390, 320]) test(`runtime workspace at ${width}px`, async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width, height: width === 320 ? 568 : 820 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    let reads = 0;
    const actions = [];
    await page.route('**/api/background-generation/tasks', async route => {
        const { action } = route.request().postDataJSON();
        if (action !== 'list') {
            actions.push(action);
            return route.abort();
        }
        reads++;
        return route.fulfill({ json: { more: false, tasks: [
            { avatar: 'Orbit.png', file: 'After the storm', generation: { state: 'running', received: 384 }, plugins: [] },
            { avatar: 'Iris.png', file: '远行纪事 · 夜航', ordinary: true, plugins: [{ op: 'anima.status', state: 'unknown', lastStage: 'network' }] },
            { avatar: 'Lake.png', file: 'A'.repeat(120), generation: { state: 'saved' }, plugins: [] },
        ] } });
    });
    await testSetup.awaitST({ page });
    await page.waitForFunction(() => document.querySelector('dialog[open] .onboarding')
        || window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    const welcome = page.locator('dialog[open]').filter({ has: page.locator('.onboarding') });
    if (await welcome.count()) {
        await welcome.getByRole('textbox').fill('Workspace test');
        await welcome.locator('.popup-button-ok').click();
    }
    await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--st-ui-line'))).not.toBe('');
    if (width === 390) await page.evaluate(() => {
        document.documentElement.style.setProperty('--SmartThemeBodyColor', '#282421');
        document.documentElement.style.setProperty('--SmartThemeBlurTintColor', '#fffdf7');
        document.documentElement.style.setProperty('--SmartThemeEmColor', '#56514a');
        document.documentElement.style.setProperty('--SmartThemeQuoteColor', '#915200');
    });
    await page.evaluate(async () => {
        const { createExtensionServices, mountServiceCenter } = await import('/scripts/extension-services.js');
        const host = createExtensionServices();
        window.disposeCenter = mountServiceCenter(host);
        window.registerProbe = () => host.api.register('probe', { id: 'fixture', version: 1 }, () => () => new Promise(resolve => { window.completeProbe = resolve; }));
        window.startProbe = async () => {
            const handle = await host.api.resolve('fixture', 1);
            window.probeControl = document.querySelector('#runtime_services [data-action="stop"][data-service="2"]');
            window.probeResult = handle.call();
        };
        host.api.register('third-party/Anima-Memory-System', { id: 'anima.status', version: 1, approval: 'status' }, () => () => {});
        document.getElementById('option_tasks').click();
    });
    const dialog = page.locator('#task_panel');
    const rows = dialog.locator('section:visible');
    await expect(rows).toHaveCount(3);
    const checkFit = async node => {
        const sizes = await node.evaluate(el => [el, ...el.querySelectorAll('.popup-body, .popup-content, .rt-card, fieldset')]
            .filter(n => n.clientWidth).map(n => Math.max(n.scrollWidth - n.clientWidth, n.getBoundingClientRect().right - innerWidth)));
        expect(Math.max(...sizes)).toBeLessThanOrEqual(1);
    };
    await checkFit(dialog);
    const shot = async name => {
        if (process.env.ST_UI_SHOTS) await page.screenshot({ path: `${process.env.ST_UI_SHOTS}/${name}-${width}.png` });
    };
    await shot('tasks');
    const before = reads;
    await dialog.locator('.rt-tools button').getByText('需关注', { exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Iris');
    await dialog.locator('.rt-tools button').getByText('进行中', { exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Orbit');
    expect(reads).toBe(before);
    await dialog.getByRole('button', { name: '运行时服务' }).click();
    const center = page.locator('#runtime_services');
    await expect(center).toBeVisible();
    await expect(center).toContainText('可能产生费用');
    await page.evaluate(() => { window.registerProbe(); });
    await expect(center.locator('fieldset')).toHaveCount(2);
    await checkFit(center);
    await shot('services');
    await page.evaluate(() => window.startProbe());
    await expect(center.locator('.rt-summary')).toContainText('在途 1');
    await page.evaluate(() => window.completeProbe());
    await expect(center.locator('.rt-summary')).toContainText('在途 0');
    expect(await page.evaluate(() => window.probeControl.isConnected)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(center).not.toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(rows).toHaveCount(1);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate(() => window.disposeCenter());
    await shot('chat');
    expect(actions).toEqual([]);
});
