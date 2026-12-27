import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const drawerIds = [
    'ai-config-button', 'sys-settings-button', 'advanced-formatting-button',
    'WI-SP-button', 'user-settings-button', 'backgrounds-button',
    'extensions-settings-button', 'persona-management-button', 'rightNavHolder',
];
const drawers = `#top-settings-holder > :is(${drawerIds.map(id => `#${id}`).join(', ')})`;
const openDrawers = `${drawers} > .drawer-content.openDrawer`;

test.setTimeout(90000);
test.beforeEach(async ({ page, baseURL }) => {
    // Use an isolated checkout with disposable data, never the default server.
    const target = new URL(baseURL);
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(target.hostname);
    expect(target.port).not.toBe('8000');
    await testSetup.awaitST({ page });
    await page.waitForFunction(() => document.querySelector('dialog[open] .onboarding')
        || window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    const welcome = page.locator('dialog[open]').filter({ has: page.locator('.onboarding') });
    if (await welcome.count()) {
        await welcome.getByRole('textbox').fill('Drawer test user');
        await welcome.locator('.popup-button-ok').click();
    }
    await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    for (const icon of await page.locator(`${drawers} > .drawer-toggle > .drawer-icon.openIcon`).all()) {
        await icon.click();
    }
    await expect(page.locator(openDrawers)).toHaveCount(0);
});

/** @param {import('@playwright/test').Page} page */
async function measureNavigation(page) {
    return page.evaluate(ids => {
        const rect = element => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return { x, y, width, height };
        };
        const iconMetrics = icon => {
            const style = getComputedStyle(icon);
            return {
                rect: rect(icon),
                display: style.display,
                glyph: {
                    fontSize: style.fontSize,
                    lineHeight: style.lineHeight,
                    pseudoFontSize: getComputedStyle(icon, '::before').fontSize,
                    transform: style.transform,
                },
            };
        };
        const holder = document.getElementById('top-settings-holder');
        // An extension-owned drawer and a nested control must retain their original sizing.
        const control = document.createElement('div');
        control.className = 'drawer';
        control.style.cssText = 'position:absolute;visibility:hidden;width:200px;height:60px';
        const toggle = document.createElement('div');
        toggle.className = 'drawer-toggle';
        const icon = document.createElement('div');
        icon.className = 'drawer-icon fa-solid fa-sliders fa-fw closedIcon';
        toggle.append(icon);
        control.append(toggle);
        let controls;
        try {
            holder.append(control);
            const thirdParty = iconMetrics(icon);
            document.getElementById(ids[0]).append(control);
            controls = [thirdParty, iconMetrics(icon)];
        } finally {
            control.remove();
        }
        return {
            bar: rect(document.getElementById('top-bar')),
            holder: rect(holder),
            controls,
            slots: ids.map(id => {
                const drawer = document.getElementById(id);
                const icon = drawer.querySelector(':scope > .drawer-toggle > .drawer-icon');
                const slot = rect(drawer);
                // Sample the empty edges, not the center of the Font Awesome glyph.
                const points = [
                    { x: slot.x + 1, y: slot.y + slot.height / 2 },
                    { x: slot.x + slot.width - 1, y: slot.y + slot.height / 2 },
                    { x: slot.x + slot.width / 2, y: slot.y + 1 },
                    { x: slot.x + slot.width / 2, y: slot.y + slot.height - 1 },
                    ...[slot.x + 1, slot.x + slot.width - 1].flatMap(x => [slot.y + 1, slot.y + slot.height - 1].map(y => ({ x, y }))),
                ];
                return {
                    id, slot, icon: iconMetrics(icon), points,
                    hits: points.map(({ x, y }) => document.elementFromPoint(x, y) === icon),
                };
            }),
        };
    }, drawerIds);
}

function expectUnchangedControls(layout) {
    for (const control of layout.controls) {
        expect(control.display).toBe('inline-block');
        expect(control.rect.width).toBeCloseTo(parseFloat(control.glyph.fontSize) * 1.25, 1);
    }
    for (const { icon } of layout.slots) {
        expect(icon.glyph).toEqual(layout.controls[0].glyph);
    }
}

test.describe('Touch drawer targets', () => {
    test.use({ hasTouch: true, viewport: { width: 320, height: 568 }, reducedMotion: 'reduce' });

    test('slot edges open, switch and close all nine stock drawers across rotation', async ({ page }) => {
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        for (const [width, height] of [[320, 568], [360, 780], [390, 844], [430, 932], [844, 390], [768, 1024], [1024, 768]]) {
            await page.setViewportSize({ width, height });
            const layout = await measureNavigation(page);
            expectUnchangedControls(layout);
            expect(layout.slots).toHaveLength(9);
            expect(layout.holder.x).toBeCloseTo((width - layout.holder.width) / 2, 1);
            if (width <= 1000) expect(layout.holder.width).toBeCloseTo(width, 1);
            for (const { id, slot, icon, points, hits } of layout.slots) {
                for (const key of ['x', 'y', 'width', 'height']) {
                    expect(icon.rect[key], `${id} ${key} at ${width}px`).toBeCloseTo(slot[key], 1);
                }
                expect(hits, `${id} edge hit tests at ${width}px`).toEqual(points.map(() => true));
                const panel = page.locator(`#${id} > .drawer-content`);
                const button = page.locator(`#${id} > .drawer-toggle > .drawer-icon`);
                await page.touchscreen.tap(points[0].x, points[0].y);
                await expect(panel).toHaveClass(/\bopenDrawer\b/);
                await expect(panel).toBeVisible();
                await expect(button).toHaveClass(/\bopenIcon\b/);
                await expect(page.locator(openDrawers)).toHaveCount(1);

                // If the toggle rather than the icon receives touchstart, this tap reopens it.
                await page.touchscreen.tap(Math.floor(points[1].x), Math.floor(points[1].y));
                await expect(panel).not.toBeVisible();
                await expect(button).toHaveClass(/\bclosedIcon\b/);
                await expect(page.locator(openDrawers), id + ' at ' + width).toHaveCount(0);
                await page.touchscreen.tap(points[2].x, points[2].y);
                await expect(panel).toHaveClass(/\bopenDrawer\b/);
                // Leave it open so the next iteration exercises switching drawers.
            }
            const last = layout.slots.at(-1);
            await page.touchscreen.tap(last.points[3].x, last.points[3].y);
            await expect(page.locator(openDrawers)).toHaveCount(0);
            const after = await measureNavigation(page);
            expect(after.bar).toEqual(layout.bar);
            expect(after.holder).toEqual(layout.holder);
        }

        // Later class-level user CSS can still resize and transform the controls.
        const override = await page.addStyleTag({ content: `
            .drawer-toggle { width: 28px; height: 26px; }
            .drawer-icon { display: inline-block; width: 24px; height: 26px; transform: translateX(2px); }
        ` });
        try {
            const toggle = page.locator('#ai-config-button > .drawer-toggle');
            const icon = toggle.locator('> .drawer-icon');
            await expect(toggle).toHaveCSS('width', '28px');
            await expect(toggle).toHaveCSS('height', '26px');
            await expect(icon).toHaveCSS('width', '24px');
            await expect(icon).toHaveCSS('height', '26px');
            await expect(icon).toHaveCSS('display', 'inline-block');
            await expect(icon).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 2, 0)');
        } finally {
            await override.evaluate(element => element.remove());
        }
    });
});

test.describe('Fine-pointer drawer targets', () => {
    test.use({ hasTouch: false, viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' });

    test('keeps stock mouse hit areas and keyboard navigation at desktop and narrow widths', async ({ page }) => {
        expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
        for (const width of [1280, 1920, 390]) {
            await page.setViewportSize({ width, height: 820 });
            const layout = await measureNavigation(page);
            expectUnchangedControls(layout);
            for (const { slot, icon, hits } of layout.slots) {
                expect(icon.rect.width).toBeLessThan(slot.width);
                expect(icon.rect.width).toBeCloseTo(layout.controls[0].rect.width, 1);
                expect(hits[0]).toBe(false);
            }
            const point = layout.slots[0].points[0];
            await page.mouse.click(point.x, point.y);
            await expect(page.locator(openDrawers)).toHaveCount(0);
            const first = page.locator('#ai-config-button > .drawer-toggle > .drawer-icon');
            const second = page.locator('#sys-settings-button > .drawer-toggle > .drawer-icon');
            await first.click();
            await expect(page.locator('#left-nav-panel')).toBeVisible();
            await first.click();
            await expect(page.locator('#left-nav-panel')).not.toBeVisible();
            await first.focus();
            await page.keyboard.press('Tab');
            await expect(second).toBeFocused();
            expect(await second.evaluate(element => element.matches(':focus-visible'))).toBe(true);
            await page.keyboard.press('Enter');
            await expect(page.locator('#rm_api_block')).toBeVisible();
            await expect(second).toHaveClass(/\bopenIcon\b/);
            await page.keyboard.press('Enter');
            await expect(page.locator('#rm_api_block')).not.toBeVisible();
            await expect(page.locator(openDrawers)).toHaveCount(0);
            const after = await measureNavigation(page);
            expect(after.bar).toEqual(layout.bar);
            expect(after.holder).toEqual(layout.holder);
        }
    });
});
