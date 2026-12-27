import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const drawerIcon = '#extensions-settings-button > .drawer-toggle > .drawer-icon';

test.setTimeout(90000);
test.use({ reducedMotion: 'reduce' });
test.beforeEach(async ({ page, baseURL }) => {
    // Only use a disposable local test profile.
    const target = new URL(baseURL);
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(target.hostname);
    expect(target.port).not.toBe('8000');
    await testSetup.awaitST({ page });
    await page.waitForFunction(() => document.querySelector('dialog[open] .onboarding')
        || window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    const welcome = page.locator('dialog[open]').filter({ has: page.locator('.onboarding') });
    if (await welcome.count()) {
        await welcome.getByRole('textbox').fill('Layout test');
        await welcome.locator('.popup-button-ok').click();
    }
    await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
});

async function navigateToRegex(page) {
    const input = page.locator('#extension_search');
    const label = page.locator('#regex_container .inline-drawer-header > b').first();
    await input.fill((await label.innerText()).trim());
    const result = page.locator('#extension_search_results button').first();
    await expect(result).toBeVisible();
    await result.click();
    await expect(page.locator('#regex_container .inline-drawer-header').first()).toBeFocused();
    await expect(page.locator('#regex_container .inline-drawer-content').first()).not.toBeVisible();
    await input.fill('');
}

async function checkLayout(page, sizes) {
    const drawer = page.locator('#rm_extensions_block');
    await expect(drawer).toBeVisible();
    const labels = drawer.locator(`
        .extensions_block > .flex-container:first-child > h3,
        label[for="extensions_notify_updates"] > span,
        #extensions_details > span, #third_party_extension_button > span,
        #assets_container .inline-drawer-header > b, #regex_container .inline-drawer-header > b
    `);
    await expect(labels).toHaveCount(6);
    await labels.evaluateAll(async nodes => {
        for (const node of nodes) node.append(' ', 'Erweiterungsbenachrichtigungen'.repeat(3));
        await document.fonts.ready;
    });

    for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        await expect.poll(() => labels.evaluateAll(nodes => {
            const panel = document.getElementById('rm_extensions_block');
            const block = panel.querySelector('.extensions_block');
            const columns = [document.getElementById('extensions_settings'), document.getElementById('extensions_settings2')];
            const [first, second] = columns.map(el => el.getBoundingClientRect());
            const bounds = panel.getBoundingClientRect();
            const boxes = [panel, block, ...columns, ...nodes, ...nodes.map(node => node.parentElement)];
            return {
                inViewport: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight,
                overflow: boxes.filter(el => !el.clientWidth || el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className),
                stacked: first.bottom <= second.top && first.width >= block.clientWidth - 1 && second.width >= block.clientWidth - 1,
                sideBySide: first.top === second.top && first.right <= second.left,
            };
        }), { message: `Extensions drawer at ${width} × ${height}` }).toEqual({
            inViewport: true, overflow: [], stacked: width <= 1000, sideBySide: width > 1000,
        });
    }
}

test.describe('Touch extensions drawer', () => {
    test.use({ hasTouch: true, viewport: { width: 320, height: 568 } });
    test('wraps toolbar labels and keeps both columns reachable across rotation', async ({ page }) => {
        await page.locator(drawerIcon).tap();
        const actions = page.locator('label[for="extensions_notify_updates"], #extensions_details, #third_party_extension_button');
        await expect(actions.first()).toBeVisible();
        const heights = await actions.evaluateAll(nodes => nodes.map(node => node.offsetHeight / parseFloat(getComputedStyle(node).fontSize)));
        expect(Math.min(...heights)).toBeGreaterThanOrEqual(2.5);
        await navigateToRegex(page);
        await checkLayout(page, [[320, 568], [360, 780], [390, 844], [430, 932], [844, 390], [768, 1024], [1024, 768], [844, 390]]);
        await page.locator('#regex_container .inline-drawer-header').tap();
        await expect(page.locator('#regex_container .inline-drawer-content')).toBeVisible();
    });
});

test.describe('Keyboard extensions drawer', () => {
    test.use({ hasTouch: false, viewport: { width: 1280, height: 820 } });
    test('keeps the desktop split and visible keyboard focus in a resized drawer', async ({ page }) => {
        await page.locator(drawerIcon).press('Enter');
        await navigateToRegex(page);
        await checkLayout(page, [[390, 844], [1920, 1080], [1280, 820]]);
        const drawer = page.locator('#rm_extensions_block');
        await drawer.evaluate(el => { el.style.width = '520px'; });
        await expect(drawer).toHaveCSS('width', '520px');
        await expect.poll(() => drawer.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await page.locator('#extensions_notify_updates').focus();
        for (const id of ['extensions_details', 'third_party_extension_button']) {
            await page.keyboard.press('Tab');
            const action = page.locator(`#${id}`);
            await expect(action).toBeFocused();
            await expect(action).toBeInViewport();
            await expect(action).toHaveCSS('outline-style', 'solid');
        }
    });
});
