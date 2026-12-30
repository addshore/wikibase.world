import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createWikibaseWriter } from '../src/rewrite/wikibase-writer.js';
import { planCloudImport, registryRow, verifyCloudCandidate, loadCloudRegistry } from '../src/rewrite/cloud-import.js';
import type { WikiCandidate } from '../src/rewrite/model.js';

const property = (value: unknown) => [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } } }];
function row(item: string, site: string, id: string, status = 'Q54') {
    return registryRow(item, {
        P1: property(site), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }),
        P54: property(id), P13: property({ id: status }),
    });
}
const candidate = (site: string, id: string): WikiCandidate => ({ source: 'wikibase.cloud', site, claims: { P54: id, P49: site + '/wiki/Main_Page' } });

describe('standalone cloud planner', () => {
    it('matches ID and normalized exact hostname, independent of path or scheme', () => {
        const plan = planCloudImport([candidate('https://example.wikibase.cloud', '513')],
            [row('Q15', 'http://EXAMPLE.wikibase.cloud/wiki/Main_Page', '513')]);
        assert.equal(plan[0].action, 'existing');
        assert.equal(plan.length, 1);
    });
    it('never confuses a reused domain, changed domain, or duplicate with a new site', () => {
        const current = candidate('https://example.wikibase.cloud', '913');
        for (const rows of [
            [row('Q15', current.site, '513')],
            [row('Q15', 'https://different.wikibase.cloud', '913')],
            [row('Q15', current.site, '513'), row('Q389', current.site, '913')],
            [row('Q15', current.site, '913'), row('Q389', current.site, '913')],
            [registryRow('Q15', { P1: property(current.site), P2: property({ id: 'Q8' }) })],
            [registryRow('Q15', { P1: [...property(current.site), ...property('https://other.example')], P54: property('913'), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }) })],
            [registryRow('Q15', { P54: property('913') })],
        ]) {
            const plan = planCloudImport([current], rows);
            assert.equal(plan[0].action, 'review');
        }
    });
    it('lists provider-domain duplicates for review, creates only entirely unmatched sites', () => {
        const plan = planCloudImport([candidate('https://same.example', '1'), candidate('https://same.example', '2'), candidate('https://new.example', '3')], []);
        assert.deepEqual(plan.map(r => r.action), ['review', 'review', 'new']);
    });
    it('reports absence and non-active status without planning an edit', () => {
        const plan = planCloudImport([candidate('https://here.example', '1')], [
            row('Q1', 'https://here.example', '1', 'Q57'),
            row('Q2', 'https://gone.example', '2'),
            row('Q3', 'https://old.example', '3', 'Q57'),
        ]);
        assert.deepEqual(plan.map(r => r.action), ['review', 'absent']);
        assert.match(plan[1].reason, /NOT proof of deletion/);
    });
    it('selects one preferred current status alongside distinct normal history, in either order', () => {
        const site = candidate('https://here.example', '1');
        const active = { ...property({ id: 'Q54' })[0], rank: 'preferred' };
        const history = property({ id: 'Q57' })[0];
        for (const statuses of [[active, history], [history, active]]) {
            const record = registryRow('Q1', {
                P1: property(site.site), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }),
                P54: property('1'), P13: statuses,
            });
            assert.equal(record.currentStatus, 'Q54');
            assert.deepEqual(record.status, statuses.map(s => (s.mainsnak.datavalue.value as { id: string }).id));
            assert.equal(planCloudImport([site], [record])[0].action, 'existing');
        }
        const offline = registryRow('Q12', {
            P1: property(site.site), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }),
            P54: property('1'), P13: [{ ...history, rank: 'preferred' }, { ...active, rank: 'normal' }],
        });
        assert.equal(offline.currentStatus, 'Q57');
        assert.equal(planCloudImport([site], [offline])[0].action, 'review');
    });
    it('does not mistake competing or malformed status claims for an active installation', () => {
        const site = candidate('https://here.example', '1');
        const active = property({ id: 'Q54' })[0];
        const offline = property({ id: 'Q57' })[0];
        const preferred = { ...active, rank: 'preferred' };
        for (const statuses of [
            [active, offline],
            [preferred, { ...offline, rank: 'preferred' }],
            [preferred, active],
            [preferred, offline, offline],
            [preferred, { ...offline, rank: 'deprecated' }],
            [{ ...offline, rank: 'preferred' }, { ...active, rank: 'deprecated' }],
            [preferred, { ...offline, mainsnak: { snaktype: 'novalue' } }],
            [preferred, property({ id: 'P99' })[0]],
            [property('Q54')[0]],
        ]) {
            const record = registryRow('Q12', {
                P1: property(site.site), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }),
                P54: property('1'), P13: statuses,
            });
            assert.equal(record.currentStatus, undefined);
            assert.equal(record.ambiguous, true);
            assert.equal(planCloudImport([site], [record])[0].action, 'review');
        }
    });
    it('preferred active status never overrides conflicting identity or historical Cloud hosting', () => {
        const site = candidate('https://here.example', '501');
        const base = {
            P1: property(site.site), P2: property({ id: 'Q8' }), P3: property({ id: 'Q10' }),
            P54: property('501'), P13: [{ ...property({ id: 'Q54' })[0], rank: 'preferred' }, ...property({ id: 'Q57' })],
        };
        for (const claims of [
            { ...base, P54: property('913') },
            { ...base, P1: property('https://else.example') },
            { ...base, P2: [{ ...property({ id: 'Q8' })[0], rank: 'deprecated' }, { ...property({ id: 'Q7' })[0], rank: 'preferred' }] },
        ]) assert.equal(planCloudImport([site], [registryRow('Q13', claims)])[0].action, 'review');
    });
    it('fails closed for empty and repeated provider IDs', () => {
        assert.throws(() => planCloudImport([], []), /empty/);
        assert.throws(() => planCloudImport([candidate('https://new.example', '1'), candidate('https://else.example', '1')], []), /Duplicate/);
    });
    it('uses confirmed main page, refuses other hosts and ordinary MediaWiki', async () => {
        const site = candidate('https://here.example', '1');
        const payload = (server: string) => ({ query: { general: { generator: 'MediaWiki 1.43', server, mainpage: 'Start here', articlepath: '/wiki/$1' }, namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' }, 122: { id: 122, defaultcontentmodel: 'wikibase-property' } } } });
        const verified = await verifyCloudCandidate(site, async () => Response.json(payload('//here.example')));
        assert.equal(verified.claims?.P49, 'https://here.example/wiki/Start_here');
        await assert.rejects(verifyCloudCandidate(site, async () => Response.json(payload('https://else.example'))), /different hostname/);
        await assert.rejects(verifyCloudCandidate(site, async () => Response.json({ query: { general: { generator: 'MediaWiki 1.43' } } })), /no confirmed/);
    });
    it('serializes the exact successful siteinfo URL and UTC day into a single normal P13 statement during creation', async t => {
        const site = candidate('https://quantummcp.wikibase.cloud', '3582');
        const exactApi = 'https://quantummcp.wikibase.cloud/w/api.php?action=query&meta=siteinfo&siprop=namespaces%7Cgeneral&format=json&formatversion=2';
        const verified = await verifyCloudCandidate(site, async input => {
            assert.equal(String(input), exactApi);
            return Response.json({ query: {
                general: { generator: 'MediaWiki 1.43', server: '//quantummcp.wikibase.cloud' },
                namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' }, 122: { id: 122, defaultcontentmodel: 'wikibase-property' } },
            } });
        }, () => new Date('2026-12-31T00:01:00+01:00'));
        // This very same candidate is printed during a CLI dry run and sent
        // to the actual wikibase-edit entity.create path with --write.
        assert.deepEqual(verified.claims?.P13, {
            value: 'Q54', rank: 'normal', qualifiers: { P50: '2026-12-30' },
            references: [{ P21: exactApi, P22: '2026-12-30' }],
        });

        const day = {
            time: '+2026-12-30T00:00:00Z', timezone: 0, before: 0, after: 0, precision: 11,
            calendarmodel: 'http://www.wikidata.org/entity/Q1985727',
        };
        let postCount = 0;
        t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            assert.equal(url.hostname, 'writer.example');
            switch (url.searchParams.get('action')) {
                case 'wbgetentities': {
                    const datatypes: Record<string, string> = { P13: 'wikibase-item', P54: 'external-id', P50: 'time', P21: 'url', P22: 'time' };
                    const ids = url.searchParams.get('ids')!.split('|');
                    return Response.json({ entities: Object.fromEntries(ids.map(id => [id, { id, datatype: datatypes[id] }])) });
                }
                case 'login': {
                    const token = new URLSearchParams(String(init?.body)).get('lgtoken');
                    return Response.json({ login: token ? { result: 'Success' } : { token: 'dummy-login' } },
                        { headers: { 'set-cookie': 'wiki_session=0123456789abcdef0123456789abcdef' } });
                }
                case 'query':
                    return Response.json({ query: { tokens: { csrftoken: '0123456789abcdef0123456789abcdef0123456789abcdef' } } });
                case 'wbeditentity': {
                    postCount++;
                    const params = new URLSearchParams(String(init?.body));
                    assert.equal(params.get('new'), 'item');
                    const data = JSON.parse(params.get('data')!);
                    assert.equal(data.claims.P13.length, 1);
                    assert.deepEqual(data.claims.P13[0], {
                        rank: 'normal', type: 'statement',
                        mainsnak: { property: 'P13', snaktype: 'value', datavalue: { type: 'wikibase-entityid', value: { 'entity-type': 'item', 'numeric-id': 54 } } },
                        qualifiers: { P50: [{ property: 'P50', snaktype: 'value', datavalue: { type: 'time', value: day } }] },
                        references: [{ snaks: [
                            { property: 'P21', snaktype: 'value', datavalue: { type: 'string', value: exactApi } },
                            { property: 'P22', snaktype: 'value', datavalue: { type: 'time', value: day } },
                        ] }],
                    });
                    return Response.json({ success: 1, entity: { id: 'Q999' } });
                }
                default:
                    throw new Error(`Unexpected test request: ${url}`);
            }
        });
        const writer = createWikibaseWriter({ instance: 'https://writer.example', username: 'test', password: 'test' });
        assert.equal(await writer.create(verified), 'Q999');
        assert.equal(postCount, 1);
    });
    it('fails closed when registry read omits a listed entity', async () => {
        const mockedFetch: typeof fetch = async input => {
            const params = new URL(input.toString()).searchParams;
            if (params.get('siprop')) return Response.json({ query: { namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } } } });
            if (params.get('list')) return Response.json({ query: { allpages: [{ title: 'Item:Q1' }] } });
            return Response.json({ entities: {} });
        };
        await assert.rejects(loadCloudRegistry(new URL('https://example.test/w/api.php'), mockedFetch), /Incomplete registry entity Q1/);
    });
});
