const initialized = new WeakSet();
const columnSelector = '#extensions_settings, #extensions_settings2';
const headerSelector = `:is(${columnSelector}) .inline-drawer-header`;
const excluded = [
    '.inline-drawer-content', '.inline-drawer-icon', '.menu_button', '.text_pole',
    'input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]', '.masked-secret',
    '[hidden]', '.hidden', '[inert]', '[aria-hidden="true" i]',
    '[disabled]', '.disabled', '.extension_disabled', '[aria-disabled="true" i]',
].join(', ');

function isVisible(element) {
    if (element.checkVisibility) return element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
    if (!element.getClientRects().length || getComputedStyle(element).visibility !== 'visible') return false;
    for (let node = element; node; node = node.parentElement) {
        if (getComputedStyle(node).opacity === '0') return false;
    }
    return true;
}

function getHeaderLabel(header) {
    if (header.closest(excluded) || !isVisible(header)) return '';

    // Headers can also contain controls. Read text nodes only inside visible label markup.
    const parts = [];
    function collect(element) {
        for (const child of element.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                parts.push(child.textContent);
            } else if (child instanceof HTMLElement && child.matches('b, strong, span, div, em, label, h1, h2, h3, h4, h5, h6')
                && !child.matches(excluded) && isVisible(child)) {
                collect(child);
            }
        }
    }
    collect(header);
    return parts.join('').replace(/\s+/g, ' ').trim();
}

function focusHeader(header) {
    // Most drawers use a div. Leave the extension's tab order and existing tabindex alone.
    if (header.tabIndex < 0 && !header.hasAttribute('tabindex')) {
        header.tabIndex = -1;
        header.addEventListener('blur', () => {
            if (header.getAttribute('tabindex') === '-1') header.removeAttribute('tabindex');
        }, { once: true });
    }
    header.focus({ preventScroll: true });
    header.scrollIntoView({ block: 'center', inline: 'nearest' });
}

/** Bind local drawer navigation once per Extensions search strip. */
export function initExtensionSearch() {
    const bar = document.getElementById('extension_search_bar');
    const input = document.getElementById('extension_search');
    const results = document.getElementById('extension_search_results');
    if (!bar || !(input instanceof HTMLInputElement) || !results || initialized.has(input)) return;
    initialized.add(input);

    // Rebuilding the list during keyboard navigation would steal focus. Only watch while typing.
    const observer = new MutationObserver(changes => {
        if (changes.some(({ target }) => {
            const element = target instanceof Element ? target : target.parentElement;
            return !element?.closest('.inline-drawer-content');
        })) search();
    });

    function search() {
        const query = input.value.trim().toLocaleLowerCase();
        if (!query) {
            observer.disconnect();
            results.replaceChildren();
            return;
        }

        const buttons = [];
        for (const header of document.querySelectorAll(headerSelector)) {
            const label = getHeaderLabel(header);
            if (!label.toLocaleLowerCase().includes(query)) continue;
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.addEventListener('click', () => {
                // A panel may have changed while the user was tabbing through the results.
                if (!header.isConnected || !header.matches(headerSelector) || getHeaderLabel(header) !== label) {
                    input.focus();
                    return;
                }
                focusHeader(header);
            });
            buttons.push(button);
        }
        results.replaceChildren(...buttons);
        if (!buttons.length) results.textContent = results.dataset.empty;

        if (document.activeElement === input) {
            for (const column of document.querySelectorAll(columnSelector)) {
                observer.observe(column, {
                    subtree: true, childList: true, characterData: true,
                    attributeFilter: ['hidden', 'disabled', 'inert', 'aria-hidden', 'aria-disabled', 'class', 'style'],
                });
            }
        }
    }

    input.addEventListener('input', search);
    input.addEventListener('focus', search);
    input.addEventListener('blur', () => observer.disconnect());
    bar.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !input.value) return;
        event.stopPropagation();
        if (event.isComposing) return;
        event.preventDefault();
        input.value = '';
        search();
        input.focus();
    });
}
