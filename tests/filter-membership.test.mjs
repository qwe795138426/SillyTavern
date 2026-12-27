// node --test tests/filter-membership.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Keep the actual class and method bodies; inject dependencies without loading the browser app.
const source = readFileSync(new URL('../public/scripts/filters.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?$/gm, '')
    .replace(/^export /gm, '');

function unexpectedDependency() {
    assert.fail('Unexpected dependency call');
}

function fixture({ fuzzySearch = true, includesIgnoreCaseAndAccents = unexpectedDependency } = {}) {
    const results = { fuzzySearchWorldInfo: [], fuzzySearchPersonas: [] };
    const calls = [];
    const search = name => (data, term, caches) => {
        calls.push({ name, data, term, caches });
        return results[name];
    };
    const dependencies = {
        fuzzySearchWorldInfo: search('fuzzySearchWorldInfo'),
        fuzzySearchPersonas: search('fuzzySearchPersonas'),
        fuzzySearchCharacters: unexpectedDependency,
        fuzzySearchGroups: unexpectedDependency,
        fuzzySearchTags: unexpectedDependency,
        power_user: { fuzzy_search: fuzzySearch },
        tag_map: {},
        includesIgnoreCaseAndAccents,
        console: { debug() {} },
    };
    const { FilterHelper, FILTER_TYPES } = Function(...Object.keys(dependencies),
        `'use strict';\n${source}\nreturn { FilterHelper, FILTER_TYPES };`,
    )(...Object.values(dependencies));
    return { helper: new FilterHelper(() => {}), FILTER_TYPES, results, calls };
}

// These reference predicates preserve the former find-based membership semantics.
const worldInfo = {
    label: 'World Info',
    method: 'wiSearchFilter',
    type: 'WORLD_INFO_SEARCH',
    search: 'fuzzySearchWorldInfo',
    makeItem: uid => ({ uid }),
    makeResult: (item, score) => ({ item, score }),
    scoreKey: result => result.item?.uid,
    legacyFilter: (data, results) => data.filter(entity => results.find(result => result.item === entity)),
};
const personas = {
    label: 'Personas',
    method: 'personaSearchFilter',
    type: 'PERSONA_SEARCH',
    search: 'fuzzySearchPersonas',
    makeItem: id => `persona-${id}.png`,
    makeResult: (key, score) => ({ item: { key }, score }),
    scoreKey: result => result.item.key,
    legacyFilter: (data, results) => data.filter(name => results.find(result => result.item.key === name)),
};

function assertSameEntries(actual, expected) {
    assert.equal(actual.length, expected.length);
    actual.forEach((entry, index) => assert.equal(entry, expected[index]));
}

function assertSearchResult(f, definition, data) {
    const type = f.FILTER_TYPES[definition.type];
    const results = f.results[definition.search];
    const expected = definition.legacyFilter(data, results);
    const expectedScores = new Map(f.helper.scoreCache.get(type));
    const currentScores = new Map(results.map(result => [definition.scoreKey(result), result.score]));
    for (const [key, score] of currentScores) {
        expectedScores.set(key, score);
    }

    const actual = f.helper[definition.method](data);
    assertSameEntries(actual, expected);
    assert.deepEqual(f.helper.scoreCache.get(type), expectedScores);
    return actual;
}

test('World Info matches references, not UIDs, while preserving duplicate UID scores and input order', () => {
    const matched = Object.freeze({ uid: 7 });
    const sameUid = Object.freeze({ ...matched });
    const zero = Object.freeze({ uid: 0 });
    const scoreless = Object.freeze({ uid: 2 });
    const stringUid = Object.freeze({ uid: '7' });
    const data = Object.freeze([sameUid, zero, matched, scoreless, matched, stringUid]);
    const results = Object.freeze([
        { item: scoreless, score: undefined },
        { item: matched, score: 0.2 },
        { item: zero, score: 0 },
        { item: matched, score: 0.4 },
        { item: { ...matched }, score: 0.9 },
        { item: { ...stringUid }, score: 0.6 },
    ].map(Object.freeze));

    // World Info and persona searches are independent of the general fuzzy-search setting.
    for (const fuzzySearch of [true, false]) {
        const f = fixture({ fuzzySearch });
        const type = f.FILTER_TYPES.WORLD_INFO_SEARCH;
        f.helper.setFilterData(type, 'needle', true);
        f.results.fuzzySearchWorldInfo = results;
        const actual = assertSearchResult(f, worldInfo, data);
        assertSameEntries(actual, [zero, matched, scoreless, matched]);
        assert.equal(f.helper.getScore(type, 7), 0.9);
        assert.equal(f.helper.getScore(type, '7'), 0.6);
        assert.equal(f.helper.getScore(type, 0), 0);
        assert.equal(f.helper.scoreCache.get(type).has(2), true);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].data, data);
        assert.equal(f.calls[0].term, 'needle');
        assert.equal(f.calls[0].caches, f.helper.fuzzySearchCaches);
    }
});

test('Personas match exact keys with duplicates, zero and missing scores, and empty names', () => {
    const data = Object.freeze(['Not a key', 'alex.png', 'zero.png', 'Alex.png', 'Alex.png', 'scoreless.png', '', '__proto__', 'constructor']);
    const results = Object.freeze([
        { item: { key: 'constructor' }, score: 0.3 },
        { item: { key: 'Alex.png', name: 'Different display name' }, score: 0.8 },
        { item: { key: 'zero.png' }, score: 0 },
        { item: { key: 'Alex.png' }, score: 0.2 },
        { item: { key: 'scoreless.png' }, score: undefined },
        { item: { key: '' }, score: 0 },
        { item: { key: '__proto__' }, score: 0.5 },
        { item: { key: 'outside.png', name: 'Not a key' }, score: 0.6 },
    ].map(Object.freeze));

    for (const fuzzySearch of [true, false]) {
        const f = fixture({ fuzzySearch });
        const type = f.FILTER_TYPES.PERSONA_SEARCH;
        f.helper.setFilterData(type, 'needle', true);
        f.results.fuzzySearchPersonas = results;
        const actual = assertSearchResult(f, personas, data);
        assertSameEntries(actual, ['zero.png', 'Alex.png', 'Alex.png', 'scoreless.png', '', '__proto__', 'constructor']);
        assert.equal(f.helper.getScore(type, 'Alex.png'), 0.2);
        assert.equal(f.helper.getScore(type, 'zero.png'), 0);
        assert.equal(f.helper.getScore(type, 'outside.png'), 0.6);
        assert.equal(f.helper.scoreCache.get(type).has('scoreless.png'), true);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].data, data);
        assert.equal(f.calls[0].term, 'needle');
        assert.equal(f.calls[0].caches, f.helper.fuzzySearchCaches);
    }
});

for (const definition of [worldInfo, personas]) {
    test(`${definition.label}: blank queries return the original array, but whitespace still searches`, () => {
        const f = fixture();
        const type = f.FILTER_TYPES[definition.type];
        const item = definition.makeItem(0);
        const data = Object.freeze([item, item]);
        f.results[definition.search] = [definition.makeResult(item, 0)];
        f.helper.cacheScores(type, new Map([['stale', 0.8]]));
        const cachedScores = f.helper.scoreCache.get(type);

        for (const term of ['', undefined, null, false, 0]) {
            f.helper.setFilterData(type, term, true);
            assert.equal(f.helper[definition.method](data), data);
            assert.equal(f.helper.scoreCache.get(type), cachedScores);
            assert.deepEqual(cachedScores, new Map([['stale', 0.8]]));
        }
        assert.equal(f.calls.length, 0);

        f.helper.setFilterData(type, '   ', true);
        assertSameEntries(assertSearchResult(f, definition, data), data);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].term, '   ');
    });

    test(`${definition.label}: empty input and results preserve score accumulation`, () => {
        const f = fixture();
        const type = f.FILTER_TYPES[definition.type];
        const item = definition.makeItem(0);
        f.helper.setFilterData(type, 'needle', true);
        f.helper.cacheScores(type, new Map([['stale', 0.8]]));

        for (const data of [[], [item]]) {
            const actual = assertSearchResult(f, definition, data);
            assertSameEntries(actual, []);
            assert.notEqual(actual, data);
        }
        f.results[definition.search] = [definition.makeResult(item, 0)];
        assertSameEntries(assertSearchResult(f, definition, []), []);
        assert.equal(f.calls.length, 3);
        assert.equal(f.helper.getScore(type, 'stale'), 0.8);
    });

    test(`${definition.label}: each call uses current results, never accumulated scores`, () => {
        const f = fixture();
        const type = f.FILTER_TYPES[definition.type];
        const first = definition.makeItem(0);
        const second = definition.makeItem(1);
        const data = Object.freeze([first, second, first]);
        const results = [definition.makeResult(first, 0.4), definition.makeResult(second, 0.8)];
        f.results[definition.search] = results;
        f.helper.setFilterData(type, 'same query', true);
        assertSameEntries(assertSearchResult(f, definition, data), data);

        // Reuse the same query and result array to ensure membership is rebuilt per call.
        results.splice(0, results.length, definition.makeResult(second, 0));
        assertSameEntries(assertSearchResult(f, definition, data), [second]);
        const firstKey = definition.scoreKey(definition.makeResult(first, 0));
        const secondKey = definition.scoreKey(results[0]);
        assert.equal(f.helper.getScore(type, firstKey), 0.4);
        assert.equal(f.helper.getScore(type, secondKey), 0);

        assertSameEntries(f.helper.applyFilters(data, { clearScoreCache: false, clearFuzzySearchCaches: false }), [second]);
        assert.equal(f.helper.getScore(type, firstKey), 0.4);
        results.length = 0;
        assertSameEntries(assertSearchResult(f, definition, data), []);
        results.push(definition.makeResult(first, 0.1));
        assertSameEntries(assertSearchResult(f, definition, data), [first, first]);

        assertSameEntries(f.helper.applyFilters(data), [first, first]);
        assert.deepEqual(f.helper.scoreCache.get(type), new Map([[firstKey, 0.1]]));
    });

    for (const size of [32, 2048]) {
        test(`${definition.label}: result reads stay linear with ${size} hits and misses`, () => {
            const f = fixture();
            f.helper.setFilterData(f.FILTER_TYPES[definition.type], 'needle', true);
            const hits = Array.from({ length: size }, (_, i) => definition.makeItem(i));
            const misses = Array.from({ length: size }, (_, i) => definition.makeItem(size + i));
            const data = [...hits, ...misses, hits[0]];
            let resultReads = 0;
            const results = hits.toReversed().map(hit => {
                const item = definition.makeResult(hit, 0).item;
                return {
                    get item() {
                        resultReads++;
                        return item;
                    },
                    score: 0,
                };
            });
            f.results[definition.search] = results;

            const actual = f.helper[definition.method](data);
            assertSameEntries(actual, [...hits, hits[0]]);
            // Count observable work, not elapsed time; the former per-entity find exceeds this bound.
            const linearBound = 2 * results.length + data.length;
            assert.ok(resultReads <= linearBound, `${resultReads} result reads exceed the linear bound ${linearBound}`);
        });
    }
}

test('Non-fuzzy general search still delegates matching and preserves order and duplicates', () => {
    const comparisons = [];
    const f = fixture({
        fuzzySearch: false,
        includesIgnoreCaseAndAccents(text, term) {
            comparisons.push([text, term]);
            return text === 'Caf\u00e9';
        },
    });
    const matched = { type: 'character', id: 0, item: { name: 'Caf\u00e9' } };
    const other = { type: 'group', id: 1, item: { name: 'Other' } };
    const unnamed = { type: 'tag', id: 2 };
    const data = [other, matched, unnamed, matched];
    const type = f.FILTER_TYPES.SEARCH;
    f.helper.cacheScores(type, new Map([['group.1', 0]]));
    assert.equal(f.helper.searchFilter(data), data);
    f.helper.setFilterData(type, 'cafe', true);

    assertSameEntries(f.helper.searchFilter(data), [matched, matched]);
    assert.deepEqual(comparisons, [['Other', 'cafe'], ['Caf\u00e9', 'cafe'], [undefined, 'cafe'], ['Caf\u00e9', 'cafe']]);
    assert.deepEqual(f.helper.scoreCache.get(type), new Map([['group.1', 0]]));
    assert.equal(f.calls.length, 0);
});
