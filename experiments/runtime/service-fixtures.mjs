// Only the selected source functions are used. No installed settings, cards or model clients.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { parse } from 'acorn';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const ast = code => parse(code, { sourceType: 'module', ecmaVersion: 'latest' }).body;
const plugin = id => id === 'advanced-preset' ? 'data/default-user/extensions/' + id : 'public/scripts/extensions/third-party/' + id;
function ts(id, file, start, end) {
    const text = read(`${plugin(id)}/src/${file}.ts`);
    const begin = text.indexOf(start);
    const last = end ? text.indexOf(end, begin + start.length) : text.length;
    if (begin < 0 || last < begin) throw Error(`Cannot extract ${id}/${file}`);
    return stripTypeScriptTypes(text.slice(begin, last).replace(/^export /gm, ''));
}

const prelude = `
    import { getContext } from '/scripts/st-context.js';
    const {eventSource, eventTypes:event_types} = getContext();
    const noop = () => {};
    const step = () => new Promise(resolve => setTimeout(resolve, 2));
`;

function preset() {
    const ap = (...args) => ts('advanced-preset', ...args);
    return prelude + `
        const E = event_types, installMemorySync = noop, installVariableGuard = noop;
        const MARKER = '__ap_gen_id', INSTALL_NOTICE_MARK = 'synthetic-install-notice';
        const settings = () => ({ enabled:true }), activeCarrierPresetId = () => 'test';
        const getPreset = () => ({ anchors:{}, regions:[{id:'demo'}] });
        const contextFor = () => ({ id:'test-turn', interceptorRan:true, warnings:[] });
        const st = () => ({ substituteParams: text => text }), takeLineMarks = noop;
        const pickWorkflow = () => ({}), historyRange = noop, buildVarsAndData = () => ({});
        const userModules = noop, userModuleGroups = noop, activeUserModules = noop;
        const withUserModules = preset => ({ preset, skipped:[] });
        const assemble = () => ({ warnings:[], modules:[], stages:[], structures:[], buildVars:{},
            regions:{demo:[{role:'system',content:'AP <%=name%>'}]} });
        const planPhases = () => [{stages:[]}], applySticky = noop, shapeInput = noop;
        const debugLog = () => trace.push('assembled');
        let lastSnapshot;
        ${ap('core/context', 'let counter')}
        ${ap('core/assembler', 'export const ANCHOR_RE', 'function recentMeta')}
        ${ap('core/assembler', 'const AP_MESSAGE', '/**\n * Re-renders')}
        ${ap('core/assembler', 'export function dropInstallNotice')}
        ${ap('core/fetch-gate', 'export function onSettingsReady')}
        ${ap('index', '  const first =', '  const pull =')}
    `;
}

function template() {
    const handler = (...args) => ts('ST-Prompt-Template', 'modules/handler', ...args);
    return prelude + `
        const settings = { enabled:true, generate_loader_enabled:false }, STATE = {};
        const deactivateRegex = noop, deactivateActivateWorldInfo = noop, setForceOutlet = noop;
        const getEnabledWorldInfoEntries = () => [], prepareContext = () => ({});
        const applyRegex = (_, text) => text, getCurrentChatId = () => 'test';
        const evalTemplateHandler = async text => {
            await step();
            trace.push('template:' + text);
            return text.replace('<%=name%>', 'Alice');
        };
        const applyOutletPromptsInjected = text => text, checkAndSave = noop;
        const updateTokens = noop, deactivatePromptInjection = noop;
        const handlePreloadWorldInfo = () => trace.push('preload'), handleFilterInstall = noop;
        const handleRefreshWorldInfo = noop, handleGenerateBefore = noop, handleGenerateAfter = noop;
        const handleMessageRender = () => trace.push('render'), handleWorldInfoLoaded = noop;
        const handleMessageCreated = noop, handleCustomGenerated = noop, handleSwipeDeleted = noop;
        ${handler('let runID', 'async function handleGenerateBefore')}
        ${handler('async function handleChatCompletionReady', 'async function handleMessageRender')}
        ${handler('const MESSAGE_RENDER_EVENTS')}
        await init();
    `;
}

function runner() {
    const run = (file, ...args) => ts('JS-Slash-Runner', 'function/generate/' + file, ...args);
    return prelude + `
        const oai_settings = {}, Message = { createAsync:noop }, processChatHistoryAndInject = noop;
        const convertSystemPromptsToCollection = () => ({});
        class ChatCompletion {
            setTokenBudget() {} reserveBudget() {} freeBudget() {}
            getChat() { return [{role:'system', content:'⟦ap:region:demo⟧'}]; }
        }
        const resolveToolCallSource = noop, getChatCompletionModelCompat = noop, getChatCompletionModel = noop;
        const createGenerationParameters = (settings, model, type, messages) => ({ generate_data:{ messages } });
        const applyCustomApiOverrides = noop, getRequestHeaders = () => ({'Content-Type':'application/json'});
        ${run('generateRaw', 'export async function handleCustomPath')}
        ${run('responseGenerator', 'async function sendCustomApiRequestNonStreaming', 'async function handleResponse')}
        globalThis.runLegacy = async () => {
            const {prompt} = await handleCustomPath({}, {order:[]}, 'test');
            trace.push('runner:' + prompt.length);
            await sendCustomApiRequestNonStreaming(prompt, new AbortController().signal, {});
        };
    `;
}

// Serve the host modules unchanged. Supply inert ES exports for unrelated app dependencies.
export function browserModules(baseline = false) {
    const modules = new Map();
    for (const path of ['/lib/eventemitter.js', '/lib/jquery-3.5.1.min.js', '/scripts/events.js', '/scripts/st-context.js', '/scripts/extensions.js', '/scripts/extension-services.js', '/scripts/runtime-errors.js', '/scripts/util/provider-reason.js', '/scripts/util/runtime-bus.js']) {
        const oldHost = baseline && ['/scripts/st-context.js', '/scripts/extensions.js'].includes(path);
        modules.set(path, read((oldHost ? 'baseline/public' : 'public') + path));
    }
    const imports = new Map();
    for (const path of ['/scripts/st-context.js', '/scripts/extensions.js']) {
        for (const node of ast(modules.get(path)).filter(n => n.type === 'ImportDeclaration')) {
            const other = new URL(node.source.value, 'http://localhost' + path).pathname;
            if (modules.has(other)) continue;
            if (!imports.has(other)) imports.set(other, new Set());
            for (const spec of node.specifiers) imports.get(other).add(spec.imported.name);
        }
    }
    const mocks = {
        CLIENT_VERSION: "'SillyTavern:1.0'", selected_group: 'null', characters: '[]',
        MacrosParser: 'proxy', ToolManager: 'proxy', ScraperManager: 'proxy',
        t: 'String.raw', delay: 'ms => new Promise(resolve => setTimeout(resolve, ms))',
    };
    const utils = read('public/scripts/utils.js');
    for (const node of ast(utils)) {
        const d = node.declaration;
        if (['sanitizeSelector', 'isSubsetOf'].includes(d?.id?.name)) mocks[d.id.name] = utils.slice(d.start, d.end);
    }
    for (const [path, names] of imports) {
        let code = 'const noop = () => {}, proxy = new Proxy({}, { get: () => noop });\n';
        for (const name of names) {
            code += ['eventSource', 'event_types'].includes(name) ? `export { ${name} } from '/scripts/events.js';\n` : `export const ${name} = ${mocks[name] ?? 'noop'};\n`;
        }
        modules.set(path, code);
    }
    const discovery = [];
    function add(name, manifest, code) {
        const dir = `/scripts/extensions/third-party/${name}/`;
        discovery.push({ name: 'third-party/' + name, type: 'local' });
        modules.set(dir + 'manifest.json', JSON.stringify({ js:'index.js', ...manifest }));
        modules.set(dir + 'index.js', `loaded.push('${name}');\n` + code);
    }
    for (const [id, build] of [['JS-Slash-Runner', runner], ['advanced-preset', preset], ['ST-Prompt-Template', template]]) {
        const { display_name, loading_order, requires } = JSON.parse(read(plugin(id) + '/manifest.json'));
        add(id, { display_name, loading_order, requires }, build());
    }
    add('missing', { loading_order: 0, requires: ['absent'] }, '');
    add('disabled', { loading_order: 0 }, '');
    add('blocked', { loading_order: 0, dependencies: ['third-party/disabled'] }, '');
    add('example', { loading_order: 2, hooks: { activate: 'activate', disable: 'disable' } }, prelude + `
        export function activate() {
            getContext().services?.register('third-party/example', {id:'demo',version:1}, scope => {
                scope.listen(eventSource, 'probe', () => hits++);
                scope.later(() => late++, 150);
                return text => text.toUpperCase();
            });
        }
        export async function disable() {
            await eventSource.emit('probe');
            await step();
        }
    `);
    modules.set('/api/extensions/discover', JSON.stringify(discovery));
    return modules;
}
