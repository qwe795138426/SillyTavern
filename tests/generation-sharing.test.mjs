import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'acorn';
import { TEXT_COMPLETION_MODELS } from '../public/scripts/util/text-completion-models.js';

// Evaluate declarations only, without the browser boot sequence, server config or tokenizer downloads.
function readModule(path) {
    const url = new URL('../' + path, import.meta.url);
    const source = readFileSync(url, 'utf8');
    const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    return { url, body, source };
}

function declarations({ body, source }, names) {
    return body.map(node => node.declaration ?? node)
        .filter(node => ['ClassDeclaration', 'FunctionDeclaration', 'VariableDeclaration'].includes(node.type))
        .filter(node => !names || names.includes(node.id?.name ?? node.declarations[0].id.name))
        .map(node => source.slice(node.start, node.end)).join('\n');
}

const variableCode = ['slash-commands/SlashCommandEnumValue', 'slash-commands/SlashCommandCommonEnumsProvider',
    'slash-commands/SlashCommandArgument', 'slash-commands/SlashCommand', 'variables']
    .map(file => declarations(readModule(`public/scripts/${file}.js`))).join('\n');

function commands() {
    const result = {};
    const saved = [];
    const scope = {
        chat_metadata: { variables: { local: '1' } }, extension_settings: { variables: { global: { global: '2' } } },
        saveMetadataDebounced: () => saved.push('local'), saveSettingsDebounced: () => saved.push('global'),
        SlashCommandParser: { addCommandObject: cmd => result[cmd.name] = cmd },
        SlashCommandClosure: class {}, slashCommandReturnHelper: { enumList: () => [] },
    };
    Function(...Object.keys(scope), `'use strict';\n${variableCode}\nregisterVariableCommands();`)(...Object.values(scope));
    return { result, saved };
}

test('local/global variable commands have independent arguments, lists and scoped completions', () => {
    const { result } = commands();
    const seen = new Set();
    for (const op of ['set', 'get', 'add', 'inc', 'dec', 'flush']) {
        for (const scope of ['local', 'global']) {
            const cmd = result[`${op}${scope === 'global' ? 'global' : ''}var`];
            const named = cmd.namedArgumentList;
            const unnamed = cmd.unnamedArgumentList;
            const args = [...named, ...unnamed];
            assert.deepEqual(named.map(a => a.name), { set: ['key', 'index', 'as'], get: ['key', 'index'], add: ['key'] }[op] ?? []);
            assert.equal(unnamed.length, 1);
            assert.equal(args[0].isRequired, !['get', 'flush'].includes(op));
            assert.equal(args[0].forceEnum, false);
            assert.deepEqual(args[0].typeList, op === 'flush' ? ['varname', 'closure'] : ['varname']);
            assert.deepEqual(cmd.aliases, scope === 'local' ? [`${op}chatvar`] : []);
            for (const arg of op === 'get' ? [named[0], unnamed[0]] : [args[0]]) {
                assert.deepEqual(arg.enumProvider().map(a => a.value), [scope]);
            }
            if (op === 'set') {
                assert.equal(named[2].defaultValue, 'string');
                assert.equal(named[2].forceEnum, true);
                assert.deepEqual(unnamed[0].typeList, ['string', 'number', 'bool', 'list', 'dictionary']);
            }
            for (const value of [named, unnamed, ...args.flatMap(a => [a, a.typeList, a.enumList, a.aliasList].filter(Boolean))]) {
                assert.ok(!seen.has(value), `shared mutable state in ${cmd.name}`);
                seen.add(value);
            }
        }
        const local = result[`${op}var`].unnamedArgumentList[0];
        const global = result[`${op}globalvar`].unnamedArgumentList[0];
        local.typeList.push('local-only');
        global.enumList.push('global-only');
        assert.ok(!global.typeList.includes('local-only'));
        assert.deepEqual(local.enumList, []);
    }
});

test('same-name variables keep distinct stores, rejection and save callbacks', async () => {
    const { result: cmd, saved } = commands();
    for (const set of [cmd.setvar, cmd.setglobalvar]) assert.throws(() => set.callback({}, '1'), /name cannot be empty/);
    assert.deepEqual(saved, []);
    const key = { key: 'x' };
    assert.equal(cmd.setvar.callback(key, '1'), '1');
    assert.equal(cmd.setglobalvar.callback(key, '8'), '8');
    assert.equal(cmd.addvar.callback(key, '2'), '3');
    assert.equal(cmd.incglobalvar.callback({}, 'x'), '9');
    assert.equal(cmd.decvar.callback({}, 'x'), '2');
    assert.equal(cmd.getvar.callback({}, 'x'), '2');
    await cmd.flushvar.callback({}, 'x');
    assert.equal(cmd.getvar.callback(key), '');
    assert.equal(cmd.getglobalvar.callback(key), '9');
    assert.deepEqual(saved, ['local', 'global', 'local', 'global', 'local', 'local']);
});

const client = readModule('public/scripts/openai.js');
const server = readModule('src/endpoints/tokenizers.js');
const { getTokenizerModel, parseLogprobs } = Function('TEXT_COMPLETION_MODELS', `'use strict';
    ${declarations(client, ['chat_completion_sources', 'parseChatCompletionLogprobs', 'parseOpenAIChatLogprobs', 'parseOpenAITextLogprobs'])}
    ${declarations(server, ['getTokenizerModel'])}
    const oai_settings = {};
    const getChatCompletionModel = () => oai_settings.model;
    function parseLogprobs(model, source = 'openai') {
        Object.assign(oai_settings, { model, chat_completion_source: source });
        return parseChatCompletionLogprobs({ choices: [{ logprobs: {
            tokens: ['text'], token_logprobs: [-1], top_logprobs: [], content: [{ token: 'chat', logprob: -1 }],
        } }] })?.[0].token;
    }
    return { getTokenizerModel, parseLogprobs };
`)(TEXT_COMPLETION_MODELS);

test('text completion logprobs agree with server model IDs, except tokenizer family precedence', () => {
    for (const { url, body } of [client, server]) {
        const binding = body.find(node => node.type === 'ImportDeclaration' && node.specifiers.some(spec =>
            spec.imported?.name === 'TEXT_COMPLETION_MODELS' && spec.local.name === spec.imported.name));
        assert.equal(new URL(binding.source.value, url).href, new URL('../public/scripts/util/text-completion-models.js', import.meta.url).href);
    }
    assert.ok(server.body.some(node => node.type === 'ExportNamedDeclaration' && node.specifiers.some(spec =>
        spec.exported.name === 'TEXT_COMPLETION_MODELS' && spec.local.name === spec.exported.name)));
    assert.equal(TEXT_COMPLETION_MODELS.length, 25);
    assert.equal(new Set(TEXT_COMPLETION_MODELS).size, 25);
    for (const model of TEXT_COMPLETION_MODELS) {
        assert.equal(parseLogprobs(model), 'text', model);
        assert.equal(getTokenizerModel(model), model.startsWith('gpt-3.5-turbo-instruct') ? 'gpt-3.5-turbo' : model);
    }
});

test('provider-specific logprobs and tokenizer family matches do not expand exact text IDs', () => {
    assert.equal(parseLogprobs('text-davinci-003', 'aimlapi'), 'chat');
    assert.equal(parseLogprobs('text-davinci-003', 'claude'), undefined);
    for (const [model, tokenizer] of [
        ['vendor/gpt-4.1', 'gpt-4o'], ['gpt-6-astra', 'o1'], ['vendor/llama-3', 'llama3'], ['gemini', 'gemma'],
        ['vendor/text-davinci-003', 'gpt-3.5-turbo'], ['TEXT-DAVINCI-003', 'gpt-3.5-turbo'], ['unknown', 'gpt-3.5-turbo'],
    ]) {
        assert.equal(parseLogprobs(model), 'chat', model);
        assert.equal(getTokenizerModel(model), tokenizer, model);
    }
});
