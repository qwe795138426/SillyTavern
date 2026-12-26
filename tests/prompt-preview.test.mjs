import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';

// Drive production debounce and idle callbacks separately so no wall clock
// timing is needed to put MESSAGE_RECEIVED between them.
function fixture() {
    const text = readFileSync(new URL('../public/scripts/PromptManager.js', import.meta.url), 'utf8');
    const init = text.slice(text.indexOf('        const scheduleRender = debounce('), text.indexOf('    /**\n     * Initializes the PromptManager'));
    const method = text.slice(text.indexOf('    render(afterTryGenerate'), text.indexOf('    /**\n     * Update a prompt with'));
    const state = { idle: [], previews: 0, draws: 0 };
    const Manager = Function('state', `
        let main_api = 'openai', is_send_press = true, is_group_generating = false;
        const debounce_timeout = { relaxed: 1000 };
        const debounce = cb => (...args) => { state.fire = () => cb(...args); };
        const waitUntilCondition = predicate => new Promise(resolve => state.idle.push(() => { if (predicate()) resolve(); }));
        state.resume = () => { is_send_press = false; state.idle.forEach(fn => fn()); };
        state.switch = () => { main_api = 'kobold'; };
        return class {
            configuration = {promptOrder: {strategy: 'global'}};
            #getScrollPosition() {}
            #setScrollPosition() {}
            profileStart() {}
            profileEnd() {}
            makeDraggable() {}
            async tryGenerate() { state.previews++; }
            async renderPromptManager() { state.draws++; }
            async renderPromptManagerListItems() {}
            constructor() { ${init}
            ${method}
        }`)(state);
    return { manager: new Manager(), state };
}

test('a received message replaces the preview waiting for generation, not a live or explicit render', async () => {
    const { manager, state } = fixture();
    manager.renderDebounced();
    state.fire();
    manager.render(false);
    manager.render();
    manager.renderDebounced();
    state.resume();
    await setImmediate();
    assert.deepEqual([state.previews, state.draws], [1, 2]);
    state.fire();
    state.resume();
    await setImmediate();
    assert.deepEqual([state.previews, state.draws], [2, 3]);
});

test('waiting preview cannot run after switching away from chat completions', async () => {
    const { manager, state } = fixture();
    manager.renderDebounced();
    state.fire();
    state.switch();
    state.resume();
    await setImmediate();
    assert.deepEqual([state.previews, state.draws], [0, 0]);
});
