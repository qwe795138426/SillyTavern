const ACTIVE_CLASS = 'composer-viewport-active';
const HEIGHT_PROPERTY = '--composer-viewport-height';
const MOBILE_QUERY = '(max-width: 1000px) and (pointer: coarse)';
const MIN_OBSTRUCTION = 100;
const SCALE_TOLERANCE = 0.02;
const GEOMETRY_TOLERANCE = 2;
// The iOS rule in mobile-styles.css uses a fixed inset instead of the top bar height.
const IOS_HEIGHT_INSET = 36;
const MANUAL_GEOMETRY = /^(?:(?:min-|max-)?(?:height|width|block-size|inline-size)|inset(?:-.+)?|margin(?:-.+)?|top|right|bottom|left|position|transform|translate|rotate|scale)$/;

/**
 * Keep the ordinary mobile composer above keyboards that do not resize 100dvh.
 * @param {Window} [win=window] Window owning the composer and visual viewport
 * @returns {() => void} Dispose listeners and restore only this helper's state
 */
export function initComposerViewport(win = window) {
    const doc = win.document;
    const viewport = win.visualViewport;
    const panel = doc.getElementById('sheld');
    const input = doc.getElementById('send_textarea');
    const bar = doc.getElementById('top-settings-holder');
    const form = doc.getElementById('form_sheld');
    const composer = doc.getElementById('send_form');
    if (!viewport || !panel || !input || !bar || !form || !composer || !win.matchMedia || !win.requestAnimationFrame) return () => {};

    const mobile = win.matchMedia(MOBILE_QUERY);
    if (!mobile.addEventListener) return () => {};
    const ios = win.CSS?.supports('-webkit-touch-callout', 'none');
    let frame = null;
    let applied = '';
    let overridden = false;
    let bottomGap = 0;
    let hidden = false;
    let disposed = false;
    const mutations = win.MutationObserver ? new win.MutationObserver(schedule) : null;
    const sizes = win.ResizeObserver ? new win.ResizeObserver(schedule) : null;
    const near = (a, b) => Math.abs(a - b) <= GEOMETRY_TOLERANCE;

    function restore() {
        if (!applied) return;
        if (panel.style.getPropertyValue(HEIGHT_PROPERTY) === applied && !panel.style.getPropertyPriority(HEIGHT_PROPERTY)) {
            panel.style.removeProperty(HEIGHT_PROPERTY);
        }
        panel.classList.remove(ACTIVE_CLASS);
        applied = '';
        mutations?.takeRecords();
    }

    function stop() {
        if (frame !== null) win.cancelAnimationFrame(frame);
        frame = null;
        mutations?.disconnect();
        sizes?.disconnect();
        restore();
        overridden = false;
    }

    const eligible = () => mobile.matches && win.navigator.maxTouchPoints > 0;

    function schedule() {
        if (!disposed && !hidden && !overridden && eligible() && doc.activeElement === input && frame === null) {
            frame = win.requestAnimationFrame(update);
        }
    }

    function update() {
        frame = null;
        if (disposed || hidden || overridden) return;
        const visualBottom = viewport.offsetTop + viewport.height;
        if (doc.activeElement !== input || !mobile.matches || !(win.navigator.maxTouchPoints > 0)
            || !Number.isFinite(viewport.scale) || Math.abs(viewport.scale - 1) > SCALE_TOLERANCE
            || !Number.isFinite(visualBottom) || viewport.height <= 0
            || doc.body.matches('.waifuMode, .movingUI') || panel.classList.contains('resizing')
            || panel.getAttribute('data-dragged') === 'true'
            || Array.from(panel.style).some(property => MANUAL_GEOMETRY.test(property))) {
            restore();
            return;
        }

        // Read before writing. The body retains its native dvh height while the panel is capped.
        const bodyRect = doc.body.getBoundingClientRect();
        const rect = panel.getBoundingClientRect();
        const barHeight = bar.getBoundingClientRect().height;
        const style = win.getComputedStyle(panel);
        if (applied && style.maxHeight !== applied) {
            // Do not repeatedly probe a defeated cap during the same focus session.
            overridden = true;
            restore();
            return;
        }
        const formStyle = win.getComputedStyle(form);
        const composerStyle = win.getComputedStyle(composer);
        const inputStyle = win.getComputedStyle(input);
        const formHeight = form.getBoundingClientRect().height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
            + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
        const nativeHeight = bodyRect.height - (ios ? IOS_HEIGHT_INSET : barHeight + 1);
        const naturalBottom = applied ? bodyRect.bottom - bottomGap : rect.bottom;
        const available = Math.floor(visualBottom - rect.top);
        if (style.position !== 'absolute' || style.display !== 'flex' || style.flexDirection !== 'column'
            || style.boxSizing !== 'border-box' || style.transform !== 'none'
            || formStyle.position !== 'static' || formStyle.transform !== 'none'
            || composerStyle.position !== 'static' || composerStyle.transform !== 'none'
            || inputStyle.position !== 'static' || inputStyle.transform !== 'none'
            || !near(rect.top, bodyRect.top + barHeight) || !near(rect.left, bodyRect.left)
            || !near(rect.width, bodyRect.width) || !near(naturalBottom - rect.top, nativeHeight)
            || !near(rect.height, applied ? Math.min(parseFloat(applied), nativeHeight) : nativeHeight)
            || naturalBottom - visualBottom < MIN_OBSTRUCTION
            || available <= Math.max(parseFloat(style.minHeight) || 0, formHeight)) {
            restore();
            return;
        }

        // Never overwrite a value supplied by a theme or another owner, even during an active session.
        const current = panel.style.getPropertyValue(HEIGHT_PROPERTY);
        if (applied && (current !== applied || panel.style.getPropertyPriority(HEIGHT_PROPERTY) || !panel.classList.contains(ACTIVE_CLASS))) {
            restore();
            return;
        }
        if (!applied && (current || panel.classList.contains(ACTIVE_CLASS))) return;
        const value = `${available}px`;
        if (value === applied) return;
        if (!applied) bottomGap = bodyRect.bottom - rect.bottom;
        panel.style.setProperty(HEIGHT_PROPERTY, value);
        if (!applied) panel.classList.add(ACTIVE_CLASS);
        applied = value;
        // Our own class/property writes must not schedule another layout read.
        mutations?.takeRecords();
    }

    function focus() {
        if (disposed || hidden || doc.activeElement !== input) return;
        if (!eligible()) return stop();
        for (const target of [doc.body, panel, form, composer, input]) {
            mutations?.observe(target, { attributes: true, attributeFilter: ['class', 'style', 'data-dragged'] });
        }
        sizes?.observe(doc.body);
        sizes?.observe(panel);
        sizes?.observe(form);
        schedule();
    }

    function hide() {
        hidden = true;
        stop();
    }

    function show() {
        hidden = false;
        focus();
    }

    /** @type {[EventTarget, string, EventListener][]} */
    const listeners = [
        [input, 'focus', focus], [input, 'blur', stop],
        [viewport, 'resize', schedule], [viewport, 'scroll', schedule],
        [win, 'resize', schedule], [mobile, 'change', focus],
        [win, 'pagehide', hide], [win, 'pageshow', show],
    ];
    for (const [target, type, listener] of listeners) target.addEventListener(type, listener);
    focus();
    return () => {
        if (disposed) return;
        disposed = true;
        stop();
        for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
    };
}
