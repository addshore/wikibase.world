import WBEdit from 'wikibase-edit';
import { isDeepStrictEqual } from 'node:util';
import { describeWriteError, observeMetadataWrite } from './metadata-write-diagnostics.js';
import { registryRow, type CloudPlan } from './cloud-import.js';

type Entity = { id: string; lastrevid: number; claims: Parameters<typeof registryRow>[1] };
type Claim = Entity['claims'][string][number] & { mainsnak?: { property?: string }; id?: string; type?: string; references?: unknown[] };
type Dependencies = {
    read: (id: string) => Promise<Entity>;
    edit: (data: Record<string, unknown>, summary: string) => Promise<number>;
};

const listingUrl = 'https://www.wikibase.cloud/api/wiki';
const current = (claim: Claim) => (claim.mainsnak?.datavalue?.value as { id?: string })?.id;
const validRevision = (n: number) => Number.isSafeInteger(n) && n > 0;

function reference(observedAt: string) {
    const date = new Date(observedAt).toISOString().slice(0, 10);
    return { snaks: {
        P21: [{ property: 'P21', snaktype: 'value', datatype: 'url', datavalue: { type: 'string', value: listingUrl } }],
        P22: [{ property: 'P22', snaktype: 'value', datatype: 'time', datavalue: { type: 'time', value: {
            time: '+' + date + 'T00:00:00Z', timezone: 0, before: 0, after: 0, precision: 11,
            calendarmodel: 'http://www.wikidata.org/entity/Q1985727',
        } } }],
    }, 'snaks-order': ['P21', 'P22'] };
}

/** Must receive a proposed absence from the completely validated fresh plan.
 * Use a full entity read for GUIDs and reference history; never synthesize or
 * replace historical status statements. Only one atomic P13 edit. */
export function prepareCloudStatus(row: CloudPlan, entity: Entity, observedAt: string) {
    if (row.action !== 'absent' || row.absenceCategory !== 'cloud-domain-check' || row.proposedAvailability?.value !== 'Q57' ||
        row.registry.length !== 1 || entity.id !== row.registry[0].item || !validRevision(entity.lastrevid)) return;
    if (!isDeepStrictEqual(registryRow(entity.id, entity.claims), row.registry[0])) return;
    const statuses: Claim[] = entity.claims.P13 ?? [];
    if (!statuses.length || statuses.some(c => !c.id?.startsWith(entity.id + '$') || c.type !== 'statement') ||
        new Set(statuses.map(c => c.id)).size !== statuses.length) return;
    const previous = statuses.find(c => current(c) === 'Q57');
    const refs = reference(observedAt);
    const oldRefs = previous?.references ?? [];
    const append = !oldRefs.some(r => hasEvidence(r, refs));
    const changed: Claim[] = statuses.filter(c => c.rank === 'preferred' && c !== previous)
        .map(c => ({ ...c, rank: 'normal' }));
    // Reference records carry server-generated hashes. Append new evidence to
    // the existing claim rather than replacing prior evidence.
    const deleted: Claim = previous ? {
        ...previous, rank: 'preferred', references: [...oldRefs, ...(append ? [refs] : [])],
    } : { type: 'statement', rank: 'preferred', mainsnak: {
        property: 'P13', datatype: 'wikibase-item', snaktype: 'value',
        datavalue: { type: 'wikibase-entityid', value: { 'entity-type': 'item', 'numeric-id': 57, id: 'Q57' } },
    }, references: [refs] };
    return { id: entity.id, rawMode: true, baserevid: entity.lastrevid, claims: [...changed, deleted] };
}

function hasEvidence(actual: unknown, expected: ReturnType<typeof reference>) {
    const ref = actual as { snaks?: Record<string, { datavalue?: unknown; property?: string; snaktype?: string; datatype?: string }[]> };
    return !!ref?.snaks && Object.keys(ref.snaks).length === 2 &&
        Object.entries(expected.snaks).every(([key, snaks]) => {
            const candidates = ref.snaks?.[key];
            return candidates?.length === 1 && candidates[0].property === key &&
                candidates[0].snaktype === 'value' && candidates[0].datatype === snaks[0].datatype &&
                isDeepStrictEqual(candidates[0].datavalue, snaks[0].datavalue);
        });
}

export function verifyCloudStatus(before: Entity, after: Entity, revision: number, observedAt: string) {
    if (after.id !== before.id || after.lastrevid !== revision || revision <= before.lastrevid) return false;
    const { P13: old, ...otherBefore } = before.claims;
    const { P13: updated, ...otherAfter } = after.claims;
    if (!isDeepStrictEqual(otherBefore, otherAfter) || !Array.isArray(updated)) return false;
    const oldClaims: Claim[] = old ?? [], newClaims: Claim[] = updated;
    const previous = oldClaims.find(c => current(c) === 'Q57');
    const matches = newClaims.filter(c => current(c) === 'Q57');
    if (matches.length !== 1 || newClaims.length !== oldClaims.length + Number(!previous) ||
        newClaims.filter(c => c.rank === 'preferred').length !== 1) return false;
    const deletion = matches[0];
    if (!deletion.id?.startsWith(before.id + '$') || deletion.rank !== 'preferred' || deletion.type !== 'statement' ||
        deletion.mainsnak?.property !== 'P13' || deletion.mainsnak.snaktype !== 'value' || deletion.mainsnak.datatype !== 'wikibase-item' ||
        deletion.mainsnak.datavalue?.type !== 'wikibase-entityid' ||
        !isDeepStrictEqual(deletion.mainsnak.datavalue.value, { 'entity-type': 'item', 'numeric-id': 57, id: 'Q57' })) return false;
    const newRefs = deletion.references ?? [];
    const oldRefs = previous?.references ?? [];
    const ref = reference(observedAt);
    const append = !oldRefs.some(r => hasEvidence(r, ref));
    if (newRefs.length !== oldRefs.length + Number(append) ||
        !isDeepStrictEqual(newRefs.slice(0, oldRefs.length), oldRefs) ||
        (append && !hasEvidence(newRefs.at(-1), ref))) return false;
    if (previous) {
        const { references: _a, rank: _b, ...a } = previous;
        const { references: _c, rank: _d, ...b } = deletion;
        if (!isDeepStrictEqual(a, b)) return false;
    } else if ('qualifiers' in deletion) return false;
    return oldClaims.filter(c => c !== previous).every(c => {
        const fresh = newClaims.filter(n => n.id === c.id);
        return fresh.length === 1 && isDeepStrictEqual(fresh[0], { ...c, rank: c.rank === 'preferred' ? 'normal' : c.rank });
    });
}

/** Guard against provider-wide failure masquerading as a tiny complete
 * listing. Current Cloud mass outage is a review case, not many edits. */
export function cloudStatusGuard(plan: CloudPlan[], providerCount: number, freshCount = providerCount) {
    const proposals = plan.filter(r => r.proposedAvailability?.value === 'Q57').length;
    const active = plan.filter(r => r.action === 'existing').length;
    return Math.min(providerCount, freshCount) >= 100 && proposals <= (active + proposals) * 0.1 &&
        Math.abs(providerCount - freshCount) <= providerCount * 0.05;
}

export async function applyCloudStatus(row: CloudPlan, observedAt: string, deps: Dependencies) {
    const item = row.registry[0]?.item;
    try {
        const before = await deps.read(item);
        const data = prepareCloudStatus(row, before, observedAt);
        if (!data) return { action: 'held-status', reason: 'Current identity, status, or history changed' };
        const revision = await deps.edit(data, 'Set availability status to offline permanently (Cloud domain and ID absent from provider listing)');
        if (!validRevision(revision) || !verifyCloudStatus(before, await deps.read(item), revision, observedAt))
            throw Error('Unconfirmed write; check item history before retrying');
        return { action: 'status-updated', revision, item };
    } catch (error) {
        return { action: 'status-failed', reason: 'Stopped; inspect item history before retrying', diagnostic: describeWriteError(error), item };
    }
}

export async function readCloudStatus(item: string, api: URL, fetchImpl: typeof fetch): Promise<Entity> {
    const url = new URL(api);
    url.search = new URLSearchParams({ action: 'wbgetentities', ids: item, props: 'info|claims', redirects: 'no',
        format: 'json', formatversion: '2' }).toString();
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'WikibaseWorld-Addbot-Cloud/1.0 (https://github.com/addshore/wikibase.world)' } });
    if (!response.ok || (response.url && new URL(response.url).origin !== api.origin)) throw Error('Cloud status read failed');
    const body = await response.json();
    const entity = body?.entities?.[item];
    if (body.error || body.warnings || body.continue || !entity?.claims || entity.id !== item || !validRevision(entity.lastrevid))
        throw Error('Cloud status read incomplete');
    return entity;
}

export function createCloudStatusEdit(username: string, password: string) {
    const edit = WBEdit({ instance: 'https://wikibase.world', wgScriptPath: 'w', credentials: { username, password },
        bot: true, autoRetry: false, maxlag: 5 });
    return async (data: Record<string, unknown>, summary: string) => observeMetadataWrite(async () => {
        const result = await edit.entity.edit(data, { summary });
        if (result.success !== 1 || result.entity?.id !== data.id || !validRevision(result.entity?.lastrevid ?? 0))
            throw Error('Unconfirmed write; check item history before retrying');
        return result.entity!.lastrevid!;
    });
}
