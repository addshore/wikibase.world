import { runSnapshotCli } from '../cmd/snapshot.js';
import { prepareSnapshotWrite } from '../src/snapshot-write.js';
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { RepositoryNotDetected, apiCandidates, loadTargets, parseSiteinfo, planSnapshot, scrapeSnapshot, snapshotAvailability, targetFromEntity } from '../src/snapshot.js';
const fixture = {
    general: { generator: 'MediaWiki 1.43.9', phpversion: '8.4.0', dbtype: 'mysql', dbversion: '10.11' },
    statistics: { edits: 250, users: 5, activeusers: 0, pages: 10 },
    namespaces: { '120': { id: 120, defaultcontentmodel: 'wikibase-item' }, '122': { id: 122, defaultcontentmodel: 'wikibase-property' } },
};
const claim = (value: unknown, extra = {}) => ({ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } }, ...extra });
const claims = { P3: [claim({ id: 'Q10' })], P1: [claim('https://wiki.example/')], P57: [claim('1.43.5')] };
const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe('standalone snapshot', () => {
    it('uses only the best availability rank, holding unknown and conflicting values', () => {
        const status = (id: string, rank = 'normal') => claim({ id }, { rank });
        const online = status('Q54');
        const offline = status('Q57');
        assert.equal(snapshotAvailability({}), 'eligible');
        assert.equal(snapshotAvailability({ P13: [status('Q72', 'deprecated')] }), 'eligible');
        assert.equal(snapshotAvailability({ P13: [online, status('Q72', 'preferred')] }), 'offline');
        assert.equal(snapshotAvailability({ P13: [offline, status('Q54', 'preferred')] }), 'eligible');
        assert.equal(snapshotAvailability({ P13: [online, offline] }), 'availability-review');
        assert.equal(snapshotAvailability({ P13: [status('Q999')] }), 'availability-review');
        assert.equal(snapshotAvailability({ P13: [online, { rank: 'preferred', mainsnak: { snaktype: 'somevalue' } }] }), 'availability-review');
    });
    it('filters before scraping in both CLI modes and accepts an offline-only no-op', async t => {
        const rows: string[] = [];
        t.mock.method(console, 'log', (line: string) => rows.push(JSON.parse(line).status));
        const sites = new Set<string>();
        const statuses = [['Q57'], ['Q72'], ['Q1345', 'Q57'], ['Q1345'], ['Q54']];
        const entities = statuses.map((values, i) => ({
            id: 'Q' + (i + 1), claims: { ...claims, P1: [claim('https://site' + i + '.example')], P13: values.map(id => claim({ id })) },
        }));
        const registry: typeof fetch = async input => {
            const params = new URL(String(input)).searchParams;
            if (params.has('meta')) return respond({ query: fixture });
            if (params.has('list')) return respond({ query: { allpages: entities.map(e => ({ title: 'Item:' + e.id })) } });
            return respond({ entities: Object.fromEntries(entities.map(e => [e.id, e])) });
        };
        const siteFetch: typeof fetch = async input => {
            sites.add(new URL(String(input)).hostname);
            return respond({ query: { ...fixture, allpages: [], recentchanges: [{ title: 'Item:Q1' }] } });
        };
        const previous = process.exitCode;
        try {
            await runSnapshotCli(['--items=Q1,Q2'], { fetch: registry, siteFetch });
            assert.equal(process.exitCode, previous);
            assert.equal(sites.size, 0);
            assert.deepEqual(rows.splice(0), ['offline', 'offline']);
            await runSnapshotCli(['--all'], { fetch: registry, siteFetch });
            assert.deepEqual([...sites].sort(), ['site3.example', 'site4.example']);
            assert.deepEqual(rows, ['offline', 'offline', 'availability-review', 'ok', 'ok']);
        } finally {
            process.exitCode = previous;
        }
    });
    it('maps siteinfo values and explicit entity types and preserves zero counts', () => {
        assert.deepEqual(parseSiteinfo(fixture), { values: { P12: ['Q51','Q52'], P57: '1.43.9', P68: '8.4.0', P69: 'mysql', P70: '10.11', P59: 250, P60: 5, P61: 0, P62: 10 }, itemNamespace: 120, propertyNamespace: 122 });
        assert.equal(parseSiteinfo({ statistics: { edits: -1, pages: 'NaN' } }).values.P59, undefined);
    });
    it('prefers a recorded script path', () => {
        assert.deepEqual(apiCandidates('https://wiki.example/installation/w/index.php').map(url => url.pathname), ['/installation/w/api.php']);
        assert.equal(apiCandidates('https://wiki.example/wiki/Main_Page')[0].pathname, '/w/api.php');
    });
    it('uses two initial requests and only paginates allpages thereafter', async () => {
        const seen: URL[] = [];
        const fetcher: typeof fetch = async (input) => {
            const url = new URL(String(input)); seen.push(url);
            if (seen.length === 1) return respond({ query: fixture });
            if (seen.length === 2) return respond({ query: { allpages: [{ pageid: 1, ns: 122, title: 'Property:P1' }], recentchanges: [{ title: 'Item:Q42' }] }, continue: { continue: '-||', apcontinue: 'P2', rccontinue: 'ignored' } });
            return respond({ query: { allpages: [{ pageid: 2, ns: 122, title: 'Property:P2' }] } });
        };
        const result = await scrapeSnapshot('https://wiki.example/', fetcher);
        assert.deepEqual(result.values.P12, ['Q51','Q52']);
        assert.equal(result.values.P58, 2); assert.equal(result.values.P67, 42);
        assert.equal(seen.length, 3);
        assert.equal(seen[1].searchParams.get('list'), 'allpages|recentchanges');
        assert.equal(seen[2].searchParams.get('list'), 'allpages');
        assert.equal(seen[2].searchParams.get('apcontinue'), 'P2');
        assert.equal(seen[2].searchParams.has('rccontinue'), false);
    });
    it('does not count a partial property list or substitute an unrelated latest ID', async () => {
        let calls = 0;
        const result = await scrapeSnapshot('https://wiki.example/', async () => {
            if (++calls === 1) return respond({ query: fixture });
            if (calls === 2) return respond({ query: { allpages: [{ pageid: 1, ns: 122, title: 'Property:P1' }], recentchanges: [{ title: 'Item:Q7/Archive' }] }, continue: { apcontinue: 'P2' } });
            return respond({}, 502);
        });
        assert.equal(result.values.P58, undefined); assert.equal(result.values.P67, undefined); assert.equal(result.values.P57, '1.43.9');
        assert.equal(result.warnings.length, 2);
    });
    it('skips non-Wikibase API paths and finds the next valid path', async () => {
        let calls = 0;
        const result = await scrapeSnapshot('https://wiki.example/', async () => {
            if (++calls === 1) return respond({ query: { general: fixture.general, statistics: fixture.statistics } });
            if (calls === 2) return respond({ query: fixture });
            return respond({ query: { allpages: [], logevents: [] } });
        });
        assert.equal(result.api, 'https://wiki.example/api.php');
        assert.equal(result.values.P58, 0);
    });
    it('uses the creation log only when no recent item creation is available', async () => {
        const seen: URL[] = [];
        const result = await scrapeSnapshot('https://wiki.example/', async input => {
            const url = new URL(String(input)); seen.push(url);
            if (seen.length === 1) return respond({ query: fixture });
            if (seen.length === 2) return respond({ query: { allpages: [], recentchanges: [] } });
            return respond({ query: { logevents: [{ title: 'Item:Q12' }] } });
        });
        assert.equal(result.values.P67, 12);
        assert.equal(result.values.P58, 0);
        assert.equal(result.requests, 3);
        assert.equal(seen[2].searchParams.get('letype'), 'create');
    });
    it('selects one preferred site and never selects non-Wikibases or ambiguous sites', () => {
        assert.equal(targetFromEntity('Q1', claims)?.site, 'https://wiki.example/');
        assert.equal(targetFromEntity('Q1', { ...claims, P1: [claim('https://a.example'), claim('https://b.example')] }), undefined);
        assert.equal(targetFromEntity('Q1', { ...claims, P1: [claim('https://a.example'), claim('https://b.example', { rank: 'preferred' })] })?.site, 'https://b.example');
        assert.equal(targetFromEntity('Q1', { ...claims, P3: [claim({ id: 'Q11' })] }), undefined);
    });
    it('loads explicitly selected targets via one wbgetentities request, not SPARQL', async () => {
        let calls = 0;
        const result = await loadTargets(new URL('https://world.example/w/api.php'), ['Q1','Q2'], async (input) => {
            calls++;
            const url = new URL(String(input));
            assert.equal(url.searchParams.get('action'), 'wbgetentities');
            assert.equal(url.searchParams.get('ids'), 'Q1|Q2');
            return respond({ entities: { Q1: { id: 'Q1', claims }, Q2: { id: 'Q2', missing: '' } } });
        });
        assert.equal(calls, 1); assert.equal(result.length, 1);
    });
    it('retains the legacy logarithmic threshold for all six numeric snapshot properties', () => {
        const properties = ['P58', 'P59', 'P60', 'P61', 'P62', 'P67'] as const;
        for (const property of properties) {
            const existing = { [property]: [claim({ amount: '+100', unit: '1' })] };
            const below = planSnapshot(existing, { [property]: 316 }).find(c => c.property === property);
            assert.equal(below?.action, 'same', property);
            assert.match(below?.reason ?? '', /logarithmic threshold/);
            assert.equal(below?.observed, 316);
            assert.equal(planSnapshot(existing, { [property]: 317 }).find(c => c.property === property)?.action, 'update', property);
            assert.equal(planSnapshot(existing, { [property]: 90 }).find(c => c.property === property)?.action, property === 'P67' ? 'review' : 'same', property);
            assert.equal(planSnapshot(existing, { [property]: 30 }).find(c => c.property === property)?.action, property === 'P67' ? 'review' : 'update', property);
            assert.equal(planSnapshot(existing, { [property]: 0 }).find(c => c.property === property)?.action, property === 'P67' ? 'review' : 'update', property);
            assert.equal(planSnapshot({ [property]: [claim({ amount: '+0', unit: '1' })] }, { [property]: 1 }).find(c => c.property === property)?.action, 'update', property);
        }
    });
    it('reports additions, exact matches, changes and protected/historical claims separately', () => {
        const result = planSnapshot({ ...claims, P58: [claim({ amount: '+5', unit: '1' })], P59: [claim({ amount: '+4' }, { references: [{}] })], P60: [claim(3), claim(4)], P67: [claim({ amount: '+100' })] }, { P57: '1.43.9', P58: 5, P59: 10, P60: 10, P62: 1, P67: 99 });
        assert.deepEqual(Object.fromEntries(result.map(r => [r.property, r.action])), { P12:'unavailable', P57:'update', P58:'same', P59:'review', P60:'review', P61:'unavailable', P62:'add', P67:'review', P68:'unavailable', P69:'unavailable', P70:'unavailable' });
    });
});

describe('full registry discovery', () => {
    it('uses the item namespace and follows allpages continuation, excluding redirect pages', async () => {
        const { discoverItemIds } = await import('../src/snapshot.js');
        const seen: URL[] = [];
        const ids = await discoverItemIds(new URL('https://world.example/w/api.php'), async input => {
            const url = new URL(String(input)); seen.push(url);
            if (seen.length === 1) return respond({ query: fixture });
            if (seen.length === 2) return respond({ query: { allpages: [{ title: 'Item:Q9' }, { title: 'Item:Q2' }] }, continue: { apcontinue: 'Q10', continue: '-||' } });
            assert.equal(url.searchParams.get('apcontinue'), 'Q10');
            return respond({ query: { allpages: [{ title: 'Item:Q10' }, { title: 'Item:Q2' }, { title: 'Item:Q5/Archive' }] } });
        });
        assert.deepEqual(ids, ['Q2', 'Q9', 'Q10']);
        assert.equal(seen[1].searchParams.get('apnamespace'), '120');
        assert.equal(seen[1].searchParams.get('apfilterredir'), 'nonredirects');
    });
    it('rejects incomplete enumeration', async () => {
        const { discoverItemIds } = await import('../src/snapshot.js');
        let n = 0;
        await assert.rejects(discoverItemIds(new URL('https://world.example/w/api.php'), async () => ++n === 1 ? respond({ query: fixture }) : respond({ query: {} })), /Incomplete registry enumeration/);
    });
});

describe('public snapshot network', () => {
    it('rejects private, loopback, mapped or reserved addresses and nonpublic URLs', async () => {
        const { isPublicAddress, validateSnapshotUrl } = await import('../src/snapshot-network.js');
        for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1']) assert.equal(isPublicAddress(ip), false, ip);
        for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
        for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://localhost/', 'https://wiki.example:8080/', 'https://user:pwd@wiki.example/']) assert.throws(() => validateSnapshotUrl(new URL(url)));
        assert.doesNotThrow(() => validateSnapshotUrl(new URL('https://wiki.example/')));
    });
});

describe('supported entity types from explicit namespace content models', () => {
    it('maps Item, Property, Lexeme and EntitySchema regardless of namespace number or name', () => {
        const namespaces = {
            '100': { id: 100, canonical: 'Not an item', defaultcontentmodel: 'wikibase-item' },
            '104': { id: 104, canonical: 'Unrelated', defaultcontentmodel: 'wikibase-property' },
            '108': { id: 108, canonical: 'Unrelated', defaultcontentmodel: 'wikibase-lexeme' },
            '110': { id: 110, canonical: 'Unrelated', defaultcontentmodel: 'EntitySchema' },
            '112': { id: 112, canonical: 'Item', defaultcontentmodel: 'wikitext' },
            '114': { id: 114, canonical: 'Other type', defaultcontentmodel: 'wikibase-mediainfo' },
        };
        assert.deepEqual(parseSiteinfo({ namespaces }).values.P12, ['Q51','Q52','Q53','Q136']);
        assert.equal(parseSiteinfo({ namespaces: { '120': { id: 120, canonical: 'Item', defaultcontentmodel: 'wikitext' } } }).values.P12, undefined);
    });
    it('omits P12 for malformed, partially inconsistent or duplicate source evidence', () => {
        for (const namespaces of [
            null, [], {}, { '120': { id: 122, defaultcontentmodel: 'wikibase-item' } },
            { '120': { id: 120, defaultcontentmodel: 'wikibase-item' }, '124': { id: 124, defaultcontentmodel: 'wikibase-item' } },
            { '120': { id: 120, defaultcontentmodel: 'wikibase-item' }, '122': { id: 122, defaultcontentmodel: null } },
            { '120': { id: 120, defaultcontentmodel: 'wikibase-item' }, '122': null },
            { '-2': { id: -2, defaultcontentmodel: 'wikibase-item' } },
        ]) assert.equal(parseSiteinfo({ namespaces }).values.P12, undefined, JSON.stringify(namespaces));
    });
});

describe('repository review', () => {
    const api = 'https://wiki.example/api.php';
    const query = {
        ...fixture,
        general: { ...fixture.general, server: 'https://wiki.example', scriptpath: '' },
        namespaces: { '0': { id: 0 } },
        extensions: [{ name: 'ParserFunctions' }],
    };
    const missing = { error: { code: 'badvalue', info: 'Unrecognized value for parameter "action": wbgetentities.' } };
    it('reports only the explicit unknown action at the matching API', async () => {
        const calls: URL[] = [];
        await assert.rejects(scrapeSnapshot(api, async input => {
            calls.push(new URL(String(input)));
            return respond(calls.length === 1 ? { batchcomplete: true, query } : missing);
        }), RepositoryNotDetected);
        assert.equal(calls.length, 2);
        assert.equal(calls[1].searchParams.get('action'), 'wbgetentities');
    });
    it('does not probe incomplete, conflicting or wrong-installation evidence', async () => {
        for (const partial of [
            { extensions: undefined }, { extensions: [{ name: 'WikibaseRepository' }] },
            { namespaces: { '0': { id: 1 } } }, { namespaces: { '0': { id: 0, defaultcontentmodel: 'wikibase-lexeme' } } },
            { general: { ...query.general, scriptpath: '/other' } },
        ]) {
            let calls = 0;
            await assert.rejects(scrapeSnapshot(api, async () => {
                calls++;
                return respond({ batchcomplete: true, query: { ...query, ...partial } });
            }), /No working Wikibase API/);
            assert.equal(calls, 1);
        }
    });
    it('does not classify blocked, malformed, transient or recognised actions as absent', async () => {
        for (const probe of [respond(missing, 403), new Response('not JSON'), respond({ entities: {} }),
            respond({ error: { code: 'badvalue', info: 'Invalid ID' } }), respond({ ...missing, warnings: {} }), null]) {
            let calls = 0;
            await assert.rejects(scrapeSnapshot(api, async () => {
                if (++calls === 1) return respond({ batchcomplete: true, query });
                if (!probe) throw new Error('Timeout');
                return probe;
            }), error => !(error instanceof RepositoryNotDetected));
            assert.equal(calls, 2);
        }
    });
    it('never requests or writes property count for Item-only sites with a Property alias', async () => {
        const urls: URL[] = [];
        const result = await scrapeSnapshot(api, async input => {
            urls.push(new URL(String(input)));
            return respond({ query: urls.length === 1 ? {
                ...fixture, namespaces: { '120': fixture.namespaces['120'], '102': { id: 102, name: 'Attribut', defaultcontentmodel: 'wikitext' } },
                namespacealiases: [{ id: 102, alias: 'Property' }],
            } : { recentchanges: [{ title: 'Item:Q1' }] } });
        });
        assert.equal(urls.length, 2);
        assert.equal(urls[1].searchParams.get('list'), 'recentchanges');
        assert.deepEqual(result.values.P12, ['Q51']);
        assert.equal(result.values.P58, undefined);
        const plan = prepareSnapshotWrite(targetFromEntity('Q1', claims)!, result.values);
        assert.equal(plan.claims.some(c => c.mainsnak.property === 'P58'), false);
    });
    it('only reports zero for a successful empty property enumeration', async () => {
        const empty = { query: { allpages: [], recentchanges: [{ title: 'Item:Q1' }] } };
        for (const [page, expected] of [[respond(empty), 0], [respond(empty, 403), undefined],
            [respond({ ...empty, warnings: { allpages: {} } }), undefined]] as const) {
            let calls = 0;
            const result = await scrapeSnapshot(api, async () => ++calls === 1 ? respond({ query: fixture }) : page);
            assert.equal(result.values.P58, expected);
        }
    });
});

describe('validated exact counts', () => {
    it('rejects partial, duplicate, wrong-namespace or warned property pages', async () => {
        const entry = { pageid: 1, ns: 122, title: 'Property:P1' };
        for (const response of [
            { query: { allpages: [entry, entry] } },
            { query: { allpages: [{ ...entry, ns: 0 }] } },
            { query: { allpages: [{ title: 'Property:P1' }] } },
            { query: { allpages: [entry] }, continue: { apcontinue: '' } },
            { query: { allpages: [entry] }, continue: { continue: '-||' } },
            { query: { allpages: [entry] }, warnings: { allpages: { '*': 'truncated' } } },
            { query: { allpages: [entry] }, continue: { apcontinue: 'P2' } },
        ]) {
            let calls = 0;
            const result = await scrapeSnapshot('https://wiki.example/', async () => {
                if (++calls === 1) return respond({ query: fixture });
                if (calls === 2) return respond(response);
                return respond({ query: { allpages: [entry] } });
            });
            assert.equal(result.values.P58, undefined, JSON.stringify(response));
        }
    });
    it('omits warned or ambiguous namespace counts, preserving available software', async () => {
        for (const response of [
            { query: fixture, warnings: { siteinfo: { '*': 'unavailable' } } },
            { query: { ...fixture, namespaces: { ...fixture.namespaces, 124: { id: 124, defaultcontentmodel: 'wikibase-property' } } } },
        ]) {
            let calls = 0;
            const result = await scrapeSnapshot('https://wiki.example/', async () => ++calls === 1 ? respond(response) : respond({ query: { allpages: [], recentchanges: [{ title: 'Item:Q10' }] } }));
            for (const p of ['P58','P59','P60','P61','P62'] as const) assert.equal(result.values[p], undefined);
            assert.equal(result.values.P57, '1.43.9');
        }
    });
});
