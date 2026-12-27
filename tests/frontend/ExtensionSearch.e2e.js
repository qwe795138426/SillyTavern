import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

const asset = (file, encoding = 'utf8') => readFileSync(new URL(`../../public/${file}`, import.meta.url), encoding);
const moduleUrl = file => `data:text/javascript;base64,${asset(file, 'base64')}`;

// Use the stock drawer and styles without starting the app or discovering any extensions.
async function mountDrawer(page) {
    await page.route(/^https?:/, route => route.abort());
    const styles = ['style.css', 'css/st-tailwind.css', 'css/extensions-panel.css', 'css/mobile-styles.css', 'css/interface.css'];
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${styles.map(path => asset(path)).join('\n')}</style>
        <div id="top-settings-holder"></div>`);
    await page.evaluate(async ({ markup, keyboard, search }) => {
        const stock = new DOMParser().parseFromString(markup, 'text/html');
        const drawer = stock.getElementById('extensions-settings-button');
        document.getElementById('top-settings-holder').append(drawer);
        drawer.querySelector('#rm_extensions_block').classList.replace('closedDrawer', 'openDrawer');
        drawer.querySelector('#assets_container').innerHTML = `
            <section id="alpha" class="inline-drawer">
                <div class="inline-drawer-header inline-drawer-toggle" tabindex="0" title="Private tooltip">
                    <b><span>Fixture &lt;Alpha&gt;</span><span hidden>Private annotation</span></b>
                    <div class="inline-drawer-icon">Private icon</div>
                    <input size="1" value="Private input">
                    <textarea cols="1">Private note</textarea>
                    <select style="width: 2em"><option>Private option</option></select>
                </div>
                <div class="inline-drawer-content" style="display: block">
                    <input id="fixture_toggle" type="checkbox" checked>Private body
                    <div class="inline-drawer"><div class="inline-drawer-header">Private nested panel</div></div>
                </div>
            </section>
            <section class="inline-drawer" hidden><div class="inline-drawer-header">Private hidden</div></section>
            <section class="inline-drawer disabled"><div class="inline-drawer-header">Private disabled</div></section>
            <section style="display: none"><div class="inline-drawer-header">Private collapsed</div></section>
            <div class="inline-drawer-header"><span class="masked-secret">Private masked text</span></div>
            <div class="inline-drawer-header" style="visibility: hidden">Private invisible</div>
            <div class="inline-drawer-header" aria-hidden="true">Private aria</div>`;
        drawer.querySelector('#extensions_settings2').insertAdjacentHTML('beforeend', `
            <div style="min-height: 110vh"></div>
            <section id="bravo" class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">Fixture Bravo</div>
                <div class="inline-drawer-content">Private closed body</div>
            </section>`);
        drawer.insertAdjacentHTML('beforeend', '<div class="inline-drawer-header">Private outside</div>');
        drawer.addEventListener('click', event => {
            if (event.target.closest('.inline-drawer-header')) drawer.dataset.toggled = 'true';
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') drawer.querySelector('#rm_extensions_block').classList.remove('openDrawer');
        });
        const { initKeyboard } = await import(keyboard);
        initKeyboard();
        const { initExtensionSearch } = await import(search);
        initExtensionSearch();
        initExtensionSearch();
    }, { markup: asset('index.html'), keyboard: moduleUrl('scripts/keyboard.js'), search: moduleUrl('scripts/util/extension-search.js') });
}

for (const width of [390, 1280]) {
    test.describe(`Extension search at ${width}px`, () => {
        test.use({ viewport: { width, height: 800 }, hasTouch: width === 390, reducedMotion: 'reduce' });

        test('searches only drawer labels and navigates without toggling or moving panels', async ({ page }) => {
            await mountDrawer(page);
            const input = page.getByRole('searchbox', { name: 'Search extensions' });
            const results = page.locator('#extension_search_results');
            const buttons = results.locator('button[type="button"]');
            const alpha = page.locator('#assets_container > #alpha > .inline-drawer-header');
            const bravo = page.locator('#extensions_settings2 > #bravo > .inline-drawer-header');
            await expect(page.locator('.extensions_block > div:first-child + #extension_search_bar + #extensions_settings')).toHaveCount(1);
            await expect(results).toBeEmpty();
            await input.fill('private');
            await expect(results).toHaveText('No matching extensions');
            await input.press('Escape');
            await expect(input).toHaveValue('');
            await expect(input).toBeFocused();
            await expect(results).toBeEmpty();

            await input.fill('  fIxTuRe  ');
            await expect(buttons).toHaveText(['Fixture <Alpha>', 'Fixture Bravo']);
            await expect(buttons.locator('*')).toHaveCount(0);
            const bar = page.locator('#extension_search_bar');
            expect(await bar.evaluate(node => Math.abs(node.clientWidth - node.previousElementSibling.clientWidth))).toBeLessThanOrEqual(2);
            expect(await bar.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
            await expect(bravo).not.toBeInViewport();
            await input.press('Tab');
            await expect(buttons.first()).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(buttons.last()).toBeFocused();
            await page.keyboard.press('Enter');
            await expect(bravo).toBeFocused();
            await expect(bravo).toBeInViewport();
            await expect(page.locator('#bravo > .inline-drawer-content')).toBeHidden();

            await input.focus();
            await expect(bravo).not.toHaveAttribute('tabindex');
            await buttons.first().click();
            await expect(alpha).toBeFocused();
            await expect(alpha).toHaveAttribute('tabindex', '0');
            await expect(page.locator('#fixture_toggle')).toBeVisible();
            await expect(page.locator('#fixture_toggle')).toBeChecked();
            await expect(page.locator('#extensions-settings-button')).not.toHaveAttribute('data-toggled');
        });

        test('does not expose transparent ancestors without checkVisibility', async ({ page }) => {
            await mountDrawer(page);
            await page.evaluate(() => {
                Object.defineProperty(Element.prototype, 'checkVisibility', { value: undefined, configurable: true });
                document.querySelector('#alpha').style.opacity = '0';
            });
            await page.locator('#extension_search').fill('Fixture');
            await expect(page.locator('#extension_search_results button')).toHaveText(['Fixture Bravo']);
        });

        test('updates the active search for late, renamed and removed panels', async ({ page }) => {
            await mountDrawer(page);
            const input = page.locator('#extension_search');
            const buttons = page.locator('#extension_search_results button');
            await input.fill('晚');
            await expect(buttons).toHaveCount(0);
            await page.locator('#extensions_settings2').evaluate(column => column.insertAdjacentHTML('afterbegin', `
                <section class="inline-drawer" id="late">
                    <div class="inline-drawer-header inline-drawer-toggle"><strong>晚风</strong></div>
                </section>`));
            await expect(buttons).toHaveText(['晚风']);
            await page.locator('#late strong').evaluate(node => node.textContent = '晚霞');
            await expect(buttons).toHaveText(['晚霞']);
            await page.locator('#late').evaluate(node => node.setAttribute('aria-disabled', 'true'));
            await expect(buttons).toHaveCount(0);
            await page.locator('#late').evaluate(node => node.removeAttribute('aria-disabled'));
            await expect(buttons).toHaveText(['晚霞']);
            await expect(input).toBeFocused();
            await page.locator('#late').evaluate(node => node.remove());
            await expect(buttons).toHaveCount(0);

            await input.fill('Bravo');
            await expect(page.locator('#alpha')).toBeVisible();
            await input.press('Tab');
            await expect(buttons).toBeFocused();
            await page.locator('#bravo').evaluate(node => node.hidden = true);
            await page.keyboard.press('Enter');
            await expect(input).toBeFocused();
            await expect(buttons).toHaveCount(0);
            await input.fill('Alpha');
            await input.press('Tab');
            await page.keyboard.press('Escape');
            await expect(input).toBeFocused();
            await expect(input).toHaveValue('');
            await expect(buttons).toHaveCount(0);
        });
    });
}
