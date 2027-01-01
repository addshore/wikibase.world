import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { prepareSnapshotWrite, selectSnapshotWriteClaims, verifySnapshotRevision } from '../src/snapshot-write.js';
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

const entityClaim = (id: string, extra = {}) => ({
    id: 'Q24$P12-' + id,
    rank: 'normal',
    mainsnak: { property: 'P12', snaktype: 'value', datatype: 'wikibase-item',
        datavalue: { type: 'wikibase-entityid', value: { id, 'entity-type': 'item', 'numeric-id': Number(id.slice(1)) } } },
    ...extra,
});
describe('append-only supported entity types', () => {
    it('adds only observed missing types, preserves sourced and other types, and is idempotent', async () => {
        const existing = [entityClaim('Q51', { references: [{ snaks: {} }] }), entityClaim('Q52'), entityClaim('Q120')];
        const t = { ...target, claims: { P12: existing } };
        const before = structuredClone(t);
        const observed = { P12: ['Q51','Q52','Q53','Q136'] as ('Q51'|'Q52'|'Q53'|'Q136')[], P67: 5 };
        const plan = prepareSnapshotWrite(t, observed);
        const selected = selectSnapshotWriteClaims(plan);
        assert.deepEqual(selected, ['Q53','Q136'].map(id => ({
            type: 'statement', rank: 'normal', mainsnak: { snaktype: 'value', property: 'P12', datatype: 'wikibase-item',
                datavalue: { type: 'wikibase-entityid', value: { id, 'entity-type': 'item', 'numeric-id': Number(id.slice(1)) } } },
        })));
        assert.deepEqual(t, before);
        assert.equal(plan.changes.find(c => c.property === 'P67')?.action, 'review');
        const next = prepareSnapshotWrite({ ...t, claims: { P12: [...existing, ...selected] } }, observed);
        assert.deepEqual(selectSnapshotWriteClaims(next), []);
        assert.equal(next.changes.find(c => c.property === 'P12')?.action, 'same');
    });
    it('allows positive P12 additions only, never adds missing highest item IDs', async () => {
        const p = prepareSnapshotWrite({ ...target, claims: { P57: [claim('P57','1.43','string')] } }, { P12: ['Q51','Q52'], P57: '1.44', P67: 100 });
        assert.deepEqual(selectSnapshotWriteClaims(p).map(c => c.mainsnak.property), ['P12','P12','P57']);
        assert.equal(p.changes.find(c => c.property === 'P67')?.action, 'review');
    });
    it('holds duplicate, conflicting, non-normal, qualified, malformed, and no-value P12 statements', async () => {
        const q51 = entityClaim('Q51');
        for (const existing of [
            [q51,q51], [entityClaim('Q51',{rank:'preferred'})], [entityClaim('Q51',{rank:'deprecated'})],
            [entityClaim('Q51',{qualifiers:{P22:[{}]}})], [entityClaim('Q51',{qualifiers:null})],
            [entityClaim('Q51',{references:'bad'})], [entityClaim('Q51',{mainsnak:{...q51.mainsnak,property:'P13'}})],
            [entityClaim('Q51',{mainsnak:{snaktype:'novalue',datatype:'wikibase-item'}})],
            [entityClaim('Q51',{mainsnak:{snaktype:'somevalue',datatype:'wikibase-item'}})],
            [entityClaim('Q51',{mainsnak:{...q51.mainsnak,datavalue:{type:'wikibase-entityid',value:{id:'Q51','entity-type':'item','numeric-id':52}}}})],
            [entityClaim('Q51',{mainsnak:{...q51.mainsnak,datavalue:{type:'wikibase-entityid',value:{id:'Q51','entity-type':'property','numeric-id':51}}}})],
        ]) {
            const p=prepareSnapshotWrite({...target,claims:{P12:existing}},{P12:['Q51','Q52']});
            assert.equal(p.changes.find(c=>c.property==='P12')?.action,'review');
            assert.deepEqual(selectSnapshotWriteClaims(p),[]);
        }
    });
    it('never guesses unsupported types or deletes an existing unobserved type', () => {
        const p=prepareSnapshotWrite({...target,claims:{P12:[entityClaim('Q51'),entityClaim('Q53')]}},{P12:['Q51']});
        assert.deepEqual(p.claims,[]);
        assert.equal(p.changes.find(c=>c.property==='P12')?.action,'same');
        assert.deepEqual(prepareSnapshotWrite({...target,claims:{P12:[entityClaim('Q51')]}},{}).claims,[]);
        assert.deepEqual(prepareSnapshotWrite(target,{P12:['Q51','Q51']}).claims,[]);
        assert.deepEqual(prepareSnapshotWrite({...target,claims:{P12:null as unknown as []}},{P12:['Q51']}).claims,[]);
    });
});

describe('snapshot software backfill', () => {
    const software = { P57: '1.45.0-wmf.1', P68: '8.3.37', P69: 'mysql', P70: '10.5.15-MariaDB-log' };
    it('adds the four observed strings once, never missing highest item IDs', () => {
        const plan = prepareSnapshotWrite(target, { ...software, P67: 6 });
        const selected = selectSnapshotWriteClaims(plan);
        assert.deepEqual(selected, Object.entries(software).map(([property, value]) => ({
            type: 'statement', rank: 'normal', mainsnak: { property, snaktype: 'value', datatype: 'string', datavalue: { type: 'string', value } },
        })));
        assert.equal(plan.changes.filter(c => c.action === 'review').length, 1);
        const claims = Object.fromEntries(selected.map(c => [c.mainsnak.property, [c]]));
        assert.deepEqual(selectSnapshotWriteClaims(prepareSnapshotWrite({ ...target, claims }, software)), []);
    });
    it('combines additions with GUID updates but never appends around protected claims', () => {
        const existing = claim('P69', 'postgres', 'string');
        for (const P69 of [[existing, existing], [{ ...existing, rank: 'preferred' }], [{ ...existing, references: [{}] }],
            [{ ...existing, qualifiers: { P1: [{}] } }], [{ mainsnak: { snaktype: 'novalue' } }], null as unknown as []]) {
            const claims = { P57: [claim('P57', '1.43', 'string')], P69 };
            const plan = prepareSnapshotWrite({ ...target, claims }, { ...software, P12: ['Q51'], P67: 100 });
            assert.deepEqual(selectSnapshotWriteClaims(plan).map(c => [c.mainsnak.property, c.id]), [
                ['P12', undefined], ['P57', 'Q24$P57'], ['P68', undefined], ['P70', undefined],
            ]);
            assert.equal(plan.changes.find(c => c.property === 'P69')?.action, 'review');
        }
    });
    it('retains existing software update permissions for free-form database versions', () => {
        const P70 = [claim('P70', '14.0', 'string')];
        const plan = prepareSnapshotWrite({ ...target, claims: { P70 } }, { P70: '15.2 (Debian 15.2-1)' });
        assert.deepEqual(selectSnapshotWriteClaims(plan).map(c => [c.id, c.mainsnak.datavalue.value]), [
            ['Q24$P70', '15.2 (Debian 15.2-1)'],
        ]);
    });
    it('holds invalid observations independently and never fills unreported fields', () => {
        for (const value of ['', '  ', 'unknown', '0.0', '1.0\nfoo', '<html>', 3]) {
            const plan = prepareSnapshotWrite(target, { P57: value, P68: value, P69: value, P70: value });
            assert.deepEqual(selectSnapshotWriteClaims(plan), []);
        }
        const plan = prepareSnapshotWrite(target, { P68: '8.3.1', P69: 'unknown' });
        assert.deepEqual(selectSnapshotWriteClaims(plan).map(c => c.mainsnak.property), ['P68']);
    });
});

describe('exact snapshot count backfill', () => {
    it('adds each observed nonnegative count once and holds P67', () => {
        const observed = { P58: 0, P59: 22, P60: 2, P61: 0, P62: 15, P67: 29 };
        const plan = prepareSnapshotWrite(target, observed);
        const selected = selectSnapshotWriteClaims(plan);
        assert.deepEqual(selected.map(c => [c.mainsnak.property, c.mainsnak.datavalue.value]), [
            ['P58', { amount: '+0', unit: '1' }], ['P59', { amount: '+22', unit: '1' }],
            ['P60', { amount: '+2', unit: '1' }], ['P61', { amount: '+0', unit: '1' }], ['P62', { amount: '+15', unit: '1' }],
        ]);
        assert.equal(plan.changes.find(c => c.property === 'P67')?.action, 'review');
        const claims = Object.fromEntries(selected.map(c => [c.mainsnak.property, [c]]));
        assert.deepEqual(selectSnapshotWriteClaims(prepareSnapshotWrite({ ...target, claims }, observed)), []);
    });
    it('does not add malformed, absent or protected existing counts', () => {
        for (const value of [-1, 2.5, Number.MAX_SAFE_INTEGER+1, NaN, Infinity, '0']) {
            assert.deepEqual(selectSnapshotWriteClaims(prepareSnapshotWrite(target, { P58: value })), []);
        }
        for (const P58 of [[claim('P58', { amount: '+0', unit: '1' }, 'quantity', { rank: 'deprecated' })],
            [{ mainsnak: { snaktype: 'novalue' } }], null as unknown as []]) {
            assert.deepEqual(selectSnapshotWriteClaims(prepareSnapshotWrite({ ...target, claims: { P58 } }, { P58: 10 })), []);
        }
    });
});
