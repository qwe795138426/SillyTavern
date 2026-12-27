// node --test tests/tag-membership.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Load the browser functions without running DOM initializers or starting the app.
function read(file) {
    return readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8').replace(/^export /gm, '');
}

function declaration(source, name) {
    const match = source.match(new RegExp(`^(?:function ${name}\\(|const ${name} = \\{)[\\s\\S]*?^\\};?`, 'm'));
    assert.ok(match, `Missing declaration: ${name}`);
    return match[0];
}

const script = read('script.js');
const tagsSource = read('scripts/tags.js');
const powerUser = read('scripts/power-user.js');
const utils = read('scripts/utils.js');
const source = [
    read('scripts/filters.js').replace(/^import .*;$/gm, ''),
    declaration(utils, 'compareIgnoreCaseAndAccents'),
    declaration(utils, 'includesIgnoreCaseAndAccents'),
    declaration(tagsSource, 'tag_sort_mode'),
    declaration(tagsSource, 'compareTagsForSort'),
    tagsSource.slice(tagsSource.indexOf('const TAG_FOLDER_TYPES ='), tagsSource.indexOf('let tags =')),
    tagsSource.slice(tagsSource.indexOf('function filterByTagState('), tagsSource.indexOf('function getOpenBogusFolders(')),
    powerUser.slice(powerUser.indexOf('const sortFunc ='), powerUser.indexOf('async function updateTheme(')),
    ...['characterToEntity', 'groupToEntity', 'tagToEntity', 'getEntitiesList'].map(name => declaration(script, name)),
].join('\n');

function fixture({ characters, groups, tags, tag_map }) {
    const power_user = { bogus_folders: true, sort_field: 'name', sort_order: 'asc' };
    const scope = { characters, groups, tags, tag_map, power_user, $: () => ({ is: () => false }) };
    const app = Function(...Object.keys(scope), `'use strict';\n${source}
        const entitiesFilter = new FilterHelper(() => {});
        return { getEntitiesList, entitiesFilter, filterByTagState, sortEntitiesList, isBogusFolder, compareTagsForSort,
            characterToEntity, groupToEntity, tagToEntity, FILTER_TYPES, FILTER_STATES, isFilterState };`)(...Object.values(scope));
    const { entitiesFilter, filterByTagState, sortEntitiesList, FILTER_TYPES, FILTER_STATES } = app;

    // Reference the former two scans per folder through the public standalone filtering API.
    function oldPath({ doFilter = false, doSort = true } = {}) {
        let rows = [
            ...characters.map(app.characterToEntity),
            ...groups.map(app.groupToEntity),
            ...(power_user.bogus_folders ? tags.filter(app.isBogusFolder).sort(app.compareTagsForSort).map(app.tagToEntity) : []),
        ];
        if (doFilter) rows = filterByTagState(rows);
        const tempOverrides = { [FILTER_TYPES.FOLDER]: FILTER_STATES.UNDEFINED };
        for (const folder of rows.filter(row => row.type === 'tag')) {
            const count = filterByTagState(rows, { subForEntity: folder, filterHidden: false }).length;
            let members = filterByTagState(rows, { subForEntity: folder });
            if (doFilter) members = entitiesFilter.applyFilters(members, { tempOverrides, clearScoreCache: false, clearFuzzySearchCaches: false });
            if (doSort) sortEntitiesList(members, false);
            folder.entities = members;
            folder.hidden = count - members.length;
        }
        if (doFilter) {
            const display = filterByTagState(rows, { globalDisplayFilters: true });
            rows = entitiesFilter.applyFilters(display, { clearFuzzySearchCaches: false });
            if (app.isFilterState(entitiesFilter.getFilterData(FILTER_TYPES.FOLDER), FILTER_STATES.SELECTED) && !rows.some(row => row.type === 'tag')) {
                rows = entitiesFilter.applyFilters(display, { tempOverrides, clearFuzzySearchCaches: false });
            }
        }
        const count = rows.filter(row => row.type !== 'tag').length;
        for (const row of rows) {
            if (row.type === 'tag' && row.entities.length === count) row.isUseless = true;
        }
        if (doSort) sortEntitiesList(rows, false);
        entitiesFilter.clearFuzzySearchCaches();
        return rows;
    }

    let checks = 0;
    const isTagged = entitiesFilter.isElementTagged;
    entitiesFilter.isElementTagged = function (entity, id) {
        checks++;
        return isTagged.call(this, entity, id);
    };

    function compare(options) {
        checks = 0;
        const expected = oldPath(options);
        const oldChecks = checks;
        checks = 0;
        const actual = app.getEntitiesList(options);
        assert.deepEqual(actual, expected);

        // Rows must be shared across lists, but not merged by avatar, group ID or even item identity.
        const identities = new Map();
        function compareRow(row, reference) {
            if (row.type === 'tag') {
                assert.ok(!tags.includes(row.item));
                row.entities.forEach((member, i) => compareRow(member, reference.entities[i]));
            } else {
                assert.equal(row.item, reference.item);
                if (identities.has(reference)) assert.equal(row, identities.get(reference));
                identities.set(reference, row);
            }
        }
        actual.forEach((row, i) => compareRow(row, expected[i]));
        assert.equal(new Set(identities.values()).size, identities.size);
        const folders = actual.filter(row => row.type === 'tag');
        assert.equal(new Set(folders.map(folder => folder.entities)).size, folders.length);
        return { actual, folders, checks, oldChecks };
    }
    return { compare, entitiesFilter, filters: entitiesFilter.filterData, power_user };
}

function data() {
    const repeated = { avatar: 'b.png', name: 'Beta', fav: true };
    return {
        characters: [repeated, { avatar: 'a.png', name: 'Áda' }, repeated, { avatar: 'none', name: 'None' }],
        groups: [{ id: 0, name: 'Zero' }, { id: '0', name: 'Other' }, { id: 1, name: 'One', fav: true }],
        tags: [
            { id: 'all', name: 'Open', folder_type: 'OPEN' },
            { id: 'red', name: 'Red', folder_type: 'CLOSED' },
            { id: 'blue', name: 'Blue', folder_type: 'CLOSED' },
            { id: 'empty', name: 'Empty', folder_type: 'OPEN' },
            { id: 'plain', name: 'Plain', folder_type: 'NONE' },
        ],
        tag_map: {
            'b.png': ['red', 'blue', 'all', 'all', 'plain'],
            'a.png': ['all'],
            '0': ['blue', 'all'],
            '1': ['all', 'red'],
            none: 'all',
        },
    };
}

test('open and closed folders share rows, preserving hidden counts, filters, fallback and sorting', () => {
    const { compare, filters, power_user } = fixture(data());
    const { folders } = compare();
    assert.equal(folders.find(folder => folder.id === 'all').hidden, 5);
    assert.equal(folders.find(folder => folder.id === 'red').hidden, 0);
    for (const doFilter of [true, false]) {
        for (const doSort of [true, false]) {
            for (const tag of [{ selected: [], excluded: [] }, { selected: ['red'], excluded: ['blue'] }, { selected: ['plain'], excluded: [] }]) {
                for (const search of ['', 'empty', 'ada']) {
                    Object.assign(filters, { tag, search });
                    compare({ doFilter, doSort });
                }
            }
        }
    }

    Object.assign(filters, { tag: { selected: [], excluded: [] }, folder: 'SELECTED', search: 'ada' });
    assert.deepEqual(compare({ doFilter: true }).actual.map(row => row.item.name), ['Áda']);
    Object.assign(filters, { folder: 'EXCLUDED', search: '', group: 'SELECTED', fav: 'EXCLUDED' });
    compare({ doFilter: true });
    power_user.bogus_folders = false;
    assert.equal(compare({ doFilter: true }).checks, 0);
});

test('duplicate folder IDs, tag assignments and row keys do not alias lists or duplicate membership', () => {
    const input = data();
    input.tags.push({ id: 'red', name: 'Red open', folder_type: 'OPEN' }, { id: 'all', name: 'Also open', folder_type: 'OPEN' });
    input.tags.push({ id: 5, name: 'Numeric', folder_type: 'OPEN' }, { id: '5', name: 'String', folder_type: 'OPEN' });
    input.tag_map['a.png'].push('5', '5');
    const { compare } = fixture(input);
    const { folders } = compare({ doSort: false });
    assert.deepEqual(folders.filter(folder => folder.id === 'red').map(folder => folder.entities.length), [3, 0]);
    assert.equal(folders.find(folder => folder.id === '5').entities.length, 1);
    assert.equal(folders.find(folder => folder.id === 5).entities.length, 0);
    compare({ doFilter: true });
});

test('edits, selections and overridden isElementTagged take effect on the next call', () => {
    const input = data();
    const { compare, filters, entitiesFilter } = fixture(input);
    const options = { doFilter: true, doSort: false };
    compare(options);
    input.tag_map['a.png'].push('blue');
    input.tag_map['b.png'].splice(0, 2);
    input.tags.find(tag => tag.id === 'red').folder_type = 'OPEN';
    filters.tag.excluded.push('blue');
    compare(options);
    assert.equal(compare().folders.find(folder => folder.id === 'all').hidden, 0);
    filters.tag.excluded.length = 0;
    filters.tag.selected.push('red');
    compare(options);
    filters.tag.selected.length = 0;
    entitiesFilter.isElementTagged = function (entity, id) {
        assert.equal(this, entitiesFilter);
        return entity.id === 0 && (id === 'empty' || (entity.type === 'group' && id === 'blue'));
    };
    const { folders } = compare(options);
    const empty = folders.find(folder => folder.id === 'empty');
    assert.equal(empty.hidden, 1);
    assert.equal(empty.entities[0].item, input.characters[0]);
});

test('raw counts, sublists and global visibility use at most one check per row and distinct folder ID', t => {
    const ids = Array.from({ length: 24 }, (_, i) => `tag${i}`);
    const tags = ids.map((id, i) => ({ id, name: id, folder_type: i < 12 ? 'OPEN' : 'CLOSED' }));
    tags.push({ ...tags[0], name: 'Duplicate' });
    const characters = Array.from({ length: 256 }, (_, i) => ({ avatar: `${i}.png`, name: `Row${i}` }));
    const tag_map = Object.fromEntries(characters.map(({ avatar }, i) => [avatar, i % 2 ? ids.slice(0, 12) : [...ids.slice(0, 12), ids.at(-1)]]));
    const { compare } = fixture({ characters, groups: [], tags, tag_map });
    for (const doFilter of [false, true]) {
        const { oldChecks, checks } = compare({ doFilter, doSort: false });
        t.diagnostic(`doFilter=${doFilter}: ${oldChecks} -> ${checks} membership checks`);
        assert.ok(checks <= ids.length * characters.length);
        assert.ok(checks * 4 < oldChecks);
    }
});
