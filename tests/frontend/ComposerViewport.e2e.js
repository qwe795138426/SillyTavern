import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

for (const touch of [true, false]) test.describe(touch ? 'Touch composer' : 'Desktop composer', () => {
    test.use({ hasTouch: touch });
    test('keyboard overlay, rotation and restoration', async ({ page }) => {
        test.setTimeout(90000);
        const sizes = touch ? [[390, 844], [844, 390], [320, 568], [360, 780], [430, 932], [768, 1024], [1024, 768]] : [[1280, 820], [1920, 1080], [768, 640]];
        await page.setViewportSize({ width: sizes[0][0], height: sizes[0][1] });
        await testSetup.awaitST({ page });
        await page.waitForFunction(() => window.SillyTavern?.getContext().eventSource.autoFireLastArgs.has('app_ready'));
        const input = page.locator('#send_textarea');
        await input.fill('Unsaved draft');
        const measure = async (inset, offset = 0, scale = 1) => page.evaluate(async ({ inset, offset, scale }) => {
            const vp = window.visualViewport;
            Object.defineProperties(vp, {
                height: { configurable: true, value: innerHeight - inset - offset },
                offsetTop: { configurable: true, value: offset },
                scale: { configurable: true, value: scale },
            });
            vp.dispatchEvent(new Event('resize'));
            for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
            const panel = document.getElementById('sheld');
            const rect = panel.getBoundingClientRect();
            const form = document.getElementById('send_form').getBoundingClientRect();
            return { active: panel.classList.contains('composer-viewport-active'), bottom: form.bottom, height: rect.height,
                right: form.right, left: form.left, visible: vp.height + vp.offsetTop };
        }, { inset, offset, scale });

        for (const [width, height] of sizes) {
            await page.setViewportSize({ width, height });
            await input.focus();
            const base = await measure(0);
            expect(base.active).toBe(false);
            const overlay = await measure(Math.round(height * 0.4), 12);
            expect.soft(overlay.active, 'width ' + width).toBe(touch && width <= 1000);
            if (overlay.active) expect(Math.abs(overlay.bottom - overlay.visible)).toBeLessThanOrEqual(3);
            expect(overlay.left).toBeGreaterThanOrEqual(-1);
            expect(overlay.right).toBeLessThanOrEqual(width + 1);
            expect((await measure(180, 0, 1.4)).active).toBe(false);
            await input.blur();
            expect((await measure(0)).height).toBeCloseTo(base.height, 0);
            await expect(input).toHaveValue('Unsaved draft');
        }
    });
});
