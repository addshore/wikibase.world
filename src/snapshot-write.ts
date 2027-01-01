import WBEdit from 'wikibase-edit';
import { planSnapshot, type TargetWiki, type SnapshotChange } from './snapshot.js';

type Observed = Parameters<typeof planSnapshot>[1];
type RawClaim = {
    id?: string;
    type: 'statement';
    rank: 'normal';
    mainsnak: {
        snaktype: 'value';
        property: string;
        datatype: 'string' | 'quantity' | 'wikibase-item';
        datavalue: { type: 'string' | 'quantity' | 'wikibase-entityid'; value: string | { amount: string; unit: '1' } | { id: string; 'entity-type': 'item'; 'numeric-id': number } };
    };
};
const softwareProperties = new Set(['P57', 'P68', 'P69', 'P70']);

// Accept release suffixes (e.g. 1.45.0-wmf.1, 10.5.15-MariaDB-log)
// but never persist blank strings, placeholders or arbitrary response text.
function validSoftware(property: string, value: unknown): boolean {
    if (typeof value !== 'string' || value.length > 255 || value !== value.trim()) return false;
    if (property === 'P69') return /^(mysql|mariadb|postgres|sqlite|mssql|oracle)$/i.test(value);
    return /^[1-9]\d*\.\d+[a-zA-Z0-9.+_~:-]*$/.test(value);
}

/** Build an atomic claim-only edit; never remove or clear any claim. */
export function prepareSnapshotWrite(target: TargetWiki, observed: Observed): { changes: SnapshotChange[]; claims: RawClaim[] } {
    const changes = planSnapshot(target.claims, observed);
    const claims: RawClaim[] = [];
    for (const change of changes) {
        if (change.action !== 'add' && change.action !== 'update') continue;
        const { property, observed: value } = change;
        if (property === 'P12') {
            for (const id of change.addValues ?? []) {
                claims.push({ type: 'statement', rank: 'normal', mainsnak: {
                    snaktype: 'value', property, datatype: 'wikibase-item',
                    datavalue: { type: 'wikibase-entityid', value: { id, 'entity-type': 'item', 'numeric-id': Number(id.slice(1)) } },
                } });
            }
            continue;
        }
        const datatype = softwareProperties.has(property) ? 'string' : 'quantity';
        if (change.action === 'add' && datatype === 'string' && !validSoftware(property, value)) {
            change.action = 'review';
            change.reason = 'Unrecognised software value';
            continue;
        }
        if ((datatype === 'string' && typeof value !== 'string') ||
            (datatype === 'quantity' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0))) {
            change.action = 'review';
            change.reason = 'Unexpected observation datatype';
            continue;
        }
        const existing = target.claims[property]?.[0];
        if (change.action === 'update') {
            if (!existing?.id?.startsWith(target.id + '$') || existing.mainsnak?.datatype !== datatype) {
                change.action = 'review';
                change.reason = 'Missing claim identifier or unexpected datatype';
                continue;
            }
            if (datatype === 'quantity') {
                const old = existing.mainsnak?.datavalue?.value as { unit?: string; upperBound?: string; lowerBound?: string };
                if (old?.unit !== '1' || old.upperBound !== undefined || old.lowerBound !== undefined) {
                    change.action = 'review';
                    change.reason = 'Unusual quantity unit or bounds';
                    continue;
                }
            }
        }
        claims.push({
            ...(change.action === 'update' && { id: existing!.id }),
            type: 'statement',
            rank: 'normal',
            mainsnak: {
                snaktype: 'value',
                property,
                datatype,
                datavalue: { type: datatype, value: datatype === 'quantity' ? { amount: '+' + value, unit: '1' } : String(value) },
            },
        });
    }
    return { changes, claims };
}

/** Add observed software, supported types and exact counts; never add a heuristic highest ID. */
export function selectSnapshotWriteClaims(plan: ReturnType<typeof prepareSnapshotWrite>): RawClaim[] {
    const canAdd = (property: string) => property === 'P12' || softwareProperties.has(property) || ['P58','P59','P60','P61','P62'].includes(property);
    for (const change of plan.changes) {
        if (change.action !== 'add' || canAdd(change.property)) continue;
        change.action = 'review';
        change.reason = 'Highest item ID is a heuristic; missing statements need review';
    }
    return plan.claims.filter(claim => claim.id || canAdd(claim.mainsnak.property));
}

export async function verifySnapshotRevision(api: URL, target: TargetWiki, fetchImpl: typeof fetch = globalThis.fetch, sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)), retry429 = true): Promise<void> {
    const check = () => fetchImpl(api, { signal: AbortSignal.timeout(25_000), headers: { 'User-Agent': 'WikibaseWorld-Addbot-Snapshot/1.0 (https://github.com/addshore/wikibase.world)' } });
    let before = await check();
    if ((retry429 && before.status === 429) || [502, 503, 504].includes(before.status)) {
        const retryAfter = before.headers.get('retry-after');
        const delay = retryAfter === null ? 5_000 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(delay) && delay <= 30_000) {
            await sleep(Math.max(delay, 5_000));
            before = await check();
        }
    }
    if (!before.ok) throw new Error(`Unable to confirm current revision (HTTP ${before.status}); not writing`);
    const current = (await before.json() as { entities?: Record<string, { id?: string; lastrevid?: number }> }).entities?.[target.id];
    if (current?.id !== target.id || current.lastrevid !== target.lastrevid) throw new Error('Base revision changed; not writing');
}

export function createSnapshotWriter(username: string, password: string, instance = 'https://wikibase.world', wgScriptPath = 'w') {
    if (!username || !password) throw new Error('Missing snapshot write credentials');
    const edit = WBEdit({ instance, wgScriptPath, credentials: { username, password }, bot: true, maxlag: 5, autoRetry: false,
        userAgent: 'WikibaseWorld-Addbot-Snapshot/1.0 (https://github.com/addshore/wikibase.world)' });
    return async (target: TargetWiki, claims: RawClaim[]) => {
        if (!claims.length) return { written: 0, revision: target.lastrevid };
        if (!Number.isSafeInteger(target.lastrevid) || target.lastrevid! <= 0) throw new Error('Missing base revision; not writing');
        // Wikibase can merge some edits based on an older revision; explicitly check the
        // current revision immediately before writing, and still send baserevid for
        // changes to the same statements that race with the POST.
        const api = new URL(instance.replace(/\/$/, '') + (wgScriptPath ? '/' + wgScriptPath : '') + '/api.php');
        api.search = new URLSearchParams({ action: 'wbgetentities', ids: target.id, props: 'info', format: 'json' }).toString();
        await verifySnapshotRevision(api, target);
        const response = await edit.entity.edit({
            id: target.id,
            rawMode: true,
            baserevid: target.lastrevid,
            claims,
        }, { summary: 'Update software, statistics and supported entity types from the wiki Action API (snapshot)' });
        if (response.success !== 1 || response.entity?.id !== target.id || !response.entity.lastrevid) {
            throw new Error('Did not receive a confirmed entity revision; check history before retrying');
        }
        return { written: claims.length, revision: response.entity.lastrevid };
    };
}
