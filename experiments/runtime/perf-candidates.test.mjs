import assert from 'node:assert/strict';
import test from 'node:test';
import { baseline, candidate, countSlices, tagSets } from './perf-candidates.mjs';
import { load } from './scan-fixture.mjs';

const pair = [load(baseline), load(candidate)];

test('chat slice reuse is local to one depth and one buffer', () => {
    const control = countSlices(baseline);
    const reference = new control.Instrumented(['a', 'b'], {});
    const { Instrumented, count } = countSlices(candidate);
    const buffer = new Instrumented(['a', 'b'], {});
    for (const scanDepth of [2, 2, 1, 1, 2]) {
        assert.equal(buffer.get({ scanDepth }, 1), reference.get({ scanDepth }, 1));
    }
    if (baseline === 'integrated') assert.equal(control.count(), 5);
    assert.equal(count(), 3);
    assert.equal(new Instrumented(['new'], {}).get({ scanDepth: 2 }, 1), '\x01new');
    assert.equal(count(), 4);
});

test('mutable scan sources, skew, sparse messages, settings, hit order and scores match T1', () => {
    function scan({ BufferClass }) {
        const data = { personaDescription: 'persona', characterDescription: 'desc', characterPersonality: 'kind',
            characterDepthPrompt: 'deep', scenario: 'scene', creatorNotes: 'notes' };
        const input = [' Alpha İ ', '', 'tail', 'four'];
        const buffer = new BufferClass(input, data);
        input[0] = 'changed';
        const keys = ['alpha', 'alpha', 'missing', 'i̇', 'tail', 'four', 'inject', 'recurse', '/Alpha/g', 'persona', 'edited'];
        assert.equal(buffer.getScore({ key: keys.slice(0, 3) }, 1), 2);
        const output = [];
        for (let phase = 0; phase < 4; phase++) {
            if (phase === 1) buffer.addInject('inject');
            if (phase === 2) { buffer.addRecurse('recurse'); data.personaDescription = 'edited'; }
            if (phase === 3) { buffer.advanceScan(); buffer.addInject('second'); buffer.addRecurse('again'); }
            for (const scanDepth of [undefined, undefined, 0, 1, 2, 3, 2, '2', 2.5, 4]) {
                for (const state of [1, 2, 3]) for (const flags of [true, false]) {
                    const entry = { scanDepth, key: keys, keysecondary: ['tail', 'alpha'], selectiveLogic: phase,
                        matchPersonaDescription: flags, matchCharacterDescription: flags, matchCharacterPersonality: flags,
                        matchCharacterDepthPrompt: flags, matchScenario: flags, matchCreatorNotes: flags,
                        caseSensitive: flags, matchWholeWords: phase % 2 === 1 };
                    const raw = buffer.get(entry, state);
                    output.push([raw, buffer.getScore(entry, state), keys.filter(key => buffer.matchKeys(raw, key, entry))]);
                }
            }
        }
        return output;
    }
    assert.deepEqual(scan(pair[1]), scan(pair[0]));
});

test('tag Set experiment: real MiniSearch, repeated words and entities, order, ignores and changed dictionary', async () => {
    async function scan({ engine, queries }) {
        const configs = ['a', 'b'].map(dbId => ({ dbId, dictionary: [{ triggers: ['alpha'], indexWords: ['RED', 'red', 'none'] }] }));
        const result = [];
        for (const words of [['RED', 'red', 'none'], ['BLUE'], ['absent'], ['green', 'GREEN']]) {
            configs[0].dictionary[0].indexWords = words;
            for (const type of ['kb', 'chat']) result.push(await engine.searchPipeline('alpha', configs, 6, type, ['1_1'], 'a'));
            for (const intent of ['first', 'last']) result.push(await engine.temporalIntentSearch(words, configs, intent, ['1_1'], 'a'));
        }
        assert.deepEqual(result[2][0]._matched_entities, ['RED', 'red']);
        assert.deepEqual(result[10], []);
        assert.equal(result[6][0].id, 'b1');
        return { result, queries };
    }
    assert.deepEqual(await scan(load(baseline, tagSets)), await scan(pair[0]));
});
