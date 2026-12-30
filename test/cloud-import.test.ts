import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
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
