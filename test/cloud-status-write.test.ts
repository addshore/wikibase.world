import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { planCloudImport, registryRow } from '../src/rewrite/cloud-import.js';
import { prepareCloudStatus, applyCloudStatus, verifyCloudStatus, cloudStatusGuard } from '../src/rewrite/cloud-status-write.js';

const stamp = '2027-01-01T12:00:00Z';
function claim(property: string, value: string | object, rank = 'normal', id?: string) {
    return { type: 'statement', rank, ...(id && { id }), mainsnak: {
        property, snaktype: 'value', datavalue: { type: typeof value === 'string' ? 'string' : 'wikibase-entityid', value },
        datatype: typeof value === 'string' ? 'string' : 'wikibase-item',
    } };
}
const item = (id: string) => ({ id, 'entity-type': 'item', 'numeric-id': Number(id.slice(1)) });
const provider = [{ source: 'wikibase.cloud', site: 'https://here.wikibase.cloud', claims: { P54: '9' } }];
function entity(status = 'Q54', rank = 'normal') {
    return { id: 'Q1', lastrevid: 10, claims: {
        P1: [claim('P1', 'https://gone.wikibase.cloud')], P2: [claim('P2', item('Q8'))], P3: [claim('P3', item('Q10'))],
        P54: [claim('P54', '1')], P13: [{ ...claim('P13', item(status), rank, 'Q1$original'), references: [{ hash: 'prior' }] }],
    } };
}
type Entity = ReturnType<typeof entity>;
type Statement = Entity['claims']['P13'][number];
function proposal(e: Entity) {
    return planCloudImport(provider, [registryRow(e.id, e.claims)]).find(r => r.proposedAvailability)!;
}
function simulate(e: Entity, data: Record<string, unknown>) {
    const after = structuredClone(e);
    after.lastrevid++;
    for (const change of data.claims as Statement[]) {
        const idx = after.claims.P13.findIndex(c => c.id === change.id);
        if (idx >= 0) after.claims.P13[idx] = change;
        else after.claims.P13.push({ ...change, id: 'Q1$new' });
    }
    return after;
}

test('append preferred Q57, retain existing P13 and every other property; repeat is a no-op', async () => {
    for (const rank of ['normal', 'preferred']) {
        const before = entity('Q54', rank);
        const row = proposal(before);
        assert.ok(row);
        let saved = before;
        let writes = 0;
        const deps = { read: async () => saved, edit: async (data: Record<string, unknown>) => {
            assert.equal(data.baserevid, 10);
            assert.equal(data.rawMode, true);
            saved = simulate(saved, data); writes++;
            return saved.lastrevid;
        } };
        assert.equal((await applyCloudStatus(row, stamp, deps)).action, 'status-updated');
        assert.equal(saved.claims.P13[0].rank, 'normal');
        assert.equal(saved.claims.P13[1].rank, 'preferred');
        assert.equal((await applyCloudStatus(row, stamp, deps)).action, 'held-status');
        assert.equal(writes, 1);
        assert.equal(proposal(saved), undefined);
    }
});

test('promote an existing Q57 once, preserve its GUID and dated evidence', () => {
    const e = entity('Q54', 'preferred');
    const original = prepareCloudStatus(proposal(e), e, stamp)!;
    const earlier = { ...original.claims.at(-1), rank: 'normal', id: 'Q1$previous' } as unknown as Statement;
    e.claims.P13.push(earlier);
    const plan = prepareCloudStatus(proposal(e), e, stamp)!;
    const after = simulate(e, plan);
    assert.equal(after.claims.P13.length, 2);
    assert.equal(after.claims.P13[1].id, 'Q1$previous');
    assert.deepEqual(after.claims.P13[1].references, earlier.references);
    assert.ok(verifyCloudStatus(e, after, 11, stamp));
    after.claims.P13[0].references = [];
    assert.equal(verifyCloudStatus(e, after, 11, stamp), false);
});

test('fail closed on stale identity and protected state, stop after uncertain write', async () => {
    const before = entity();
    const row = proposal(before);
    for (const e of [entity('Q72'), entity('Q57'), { ...before, claims: { ...before.claims, P54: [claim('P54', '2')] } }]) {
        assert.equal(prepareCloudStatus(row, e, stamp), undefined);
    }
    assert.equal((await applyCloudStatus(row, stamp, { read: async () => before, edit: async () => 11 })).action, 'status-failed');
    assert.equal((await applyCloudStatus(row, stamp, { read: async () => before, edit: async () => { throw Error('timeout'); } })).action, 'status-failed');
});

test('hold after provider-wide suspicious omissions or a shrinking listing', () => {
    const row = proposal(entity());
    const listed = { ...row, action: 'existing' as const, proposedAvailability: undefined };
    const plan = [...Array(99).fill(listed), row];
    assert.equal(cloudStatusGuard(plan, 100), true);
    assert.equal(cloudStatusGuard(plan, 99), false);
    assert.equal(cloudStatusGuard(plan, 100, 90), false);
    assert.equal(cloudStatusGuard([...Array(12).fill(row), ...Array(88).fill(listed)], 100), false);
});

test('uses best-ranked current URL; historical key matches still block; custom move stays held', () => {
    const e = entity();
    e.claims.P1 = [claim('P1', 'https://old.wikibase.cloud'), claim('P1', 'https://gone.wikibase.cloud', 'preferred')];
    assert.ok(proposal(e));
    assert.ok(prepareCloudStatus(proposal(e), e, stamp));
    assert.equal(planCloudImport([{ ...provider[0], site: 'https://old.wikibase.cloud' }], [registryRow(e.id, e.claims)]).some(r => r.proposedAvailability), false);
    e.claims.P1 = [claim('P1', 'https://gone.wikibase.cloud'), claim('P1', 'https://custom.example', 'preferred')];
    assert.equal(proposal(e), undefined);
    e.claims.P1 = [claim('P1', 'https://old.example', 'deprecated'), claim('P1', 'https://gone.wikibase.cloud')];
    assert.ok(proposal(e));
    e.claims.P1.push(claim('P1', 'https://tied.wikibase.cloud'));
    assert.equal(proposal(e), undefined);
});
