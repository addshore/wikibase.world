import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { prepareSnapshotWrite, verifySnapshotRevision } from '../src/snapshot-write.js';
const target = { id: 'Q24', site: 'https://example.org/', lastrevid: 100, claims: {} };
const claim = (property: string, value: unknown, datatype: 'quantity' | 'string', extra = {}) => ({
    id: 'Q24$' + property, rank: 'normal', mainsnak: { snaktype: 'value', datatype, datavalue: { value } }, ...extra,
});
describe('guarded snapshot writer', () => {
    it('builds only changed and added claims with exact existing GUIDs', () => {
        const result = prepareSnapshotWrite({ ...target, claims: {
            P57: [claim('P57', '1.43.5', 'string')],
            P58: [claim('P58', { amount: '+34', unit: '1' }, 'quantity')],
            P1: [claim('P1', 'https://example.org/', 'string')],
        } }, { P57: '1.43.9', P58: 34, P59: 123 });
        assert.deepEqual(result.claims, [
            { id: 'Q24$P57', type: 'statement', rank: 'normal', mainsnak: { snaktype: 'value', property: 'P57', datatype: 'string', datavalue: { type: 'string', value: '1.43.9' } } },
            { type: 'statement', rank: 'normal', mainsnak: { snaktype: 'value', property: 'P59', datatype: 'quantity', datavalue: { type: 'quantity', value: { amount: '+123', unit: '1' } } } },
        ]);
    });
    it('will not edit sourced, qualified, deprecated, duplicate, bound or unusual-unit statements', () => {
        const result = prepareSnapshotWrite({ ...target, claims: {
            P57: [claim('P57', '1.43.5', 'string', { references: [{}] })],
            P58: [claim('P58', { amount: '+50', unit: '1', upperBound: '+52' }, 'quantity')],
            P59: [claim('P59', { amount: '+50', unit: 'http://example.org/entity/Q1' }, 'quantity')],
            P60: [claim('P60', { amount: '+50', unit: '1' }, 'quantity', { qualifiers: { P22: [{}] } })],
            P61: [claim('P61', { amount: '+50', unit: '1' }, 'quantity', { rank: 'deprecated' })],
            P62: [claim('P62', { amount: '+50', unit: '1' }, 'quantity'), claim('P62', { amount: '+60', unit: '1' }, 'quantity')],
            P67: [claim('P67', { amount: '+50', unit: '1' }, 'quantity')],
            P68: [claim('P68', '8.1', 'string', { id: 'Q38$incorrect' })],
        } }, { P57: '1.44', P58: 60, P59: 60, P60: 60, P61: 60, P62: 65, P67: 49, P68: '8.2' });
        assert.equal(result.claims.length, 0);
        assert.equal(result.changes.filter(c => c.action === 'review').length, 8);
    });
    it('writes only significant numeric changes and preserves their exact values', () => {
        const result = prepareSnapshotWrite({ ...target, claims: {
            P57: [claim('P57', '1.43.5', 'string')],
            P58: [claim('P58', { amount: '+100', unit: '1' }, 'quantity')],
            P59: [claim('P59', { amount: '+1000', unit: '1' }, 'quantity')],
            P61: [claim('P61', { amount: '+0', unit: '1' }, 'quantity')],
        } }, { P57: '1.43.6', P58: 101, P59: 3163, P61: 1 });
        assert.deepEqual(result.claims.map(c => [c.mainsnak.property, c.mainsnak.datavalue.value]), [
            ['P57', '1.43.6'],
            ['P59', { amount: '+3163', unit: '1' }],
            ['P61', { amount: '+1', unit: '1' }],
        ]);
        assert.equal(result.changes.find(c => c.property === 'P58')?.action, 'same');
    });
    it('does nothing on identical replay or an unavailable observation', () => {
        const result = prepareSnapshotWrite({ ...target, claims: { P57: [claim('P57', '1.43', 'string')] } }, { P57: '1.43' });
        assert.deepEqual(result.claims, []);
    });
});


describe('revision preflight', () => {
    const api = new URL('https://wikibase.world/w/api.php');
    const good = () => new Response(JSON.stringify({ entities: { Q24: { id: 'Q24', lastrevid: 100 } } }));
    it('retries a rate limit once after its Retry-After', async () => {
        let calls = 0;
        const delays: number[] = [];
        await verifySnapshotRevision(api, target, async () => ++calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '8' } }) : good(), async ms => { delays.push(ms); });
        assert.equal(calls, 2); assert.deepEqual(delays, [8000]);
    });
    it('does not retry a forbidden request', async () => {
        let calls = 0;
        await assert.rejects(verifySnapshotRevision(api, target, async () => { calls++; return new Response('', { status: 403 }); }, async () => {}), /HTTP 403/);
        assert.equal(calls, 1);
    });
    it('rejects a stale revision before any write', async () => {
        await assert.rejects(verifySnapshotRevision(api, { ...target, lastrevid: 99 }, async () => good(), async () => {}), /Base revision changed/);
    });
});
