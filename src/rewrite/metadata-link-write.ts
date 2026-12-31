import { MetadataReadError } from './sources/metadata.js';
import { describeWriteError, responseDiagnostic, MetadataWriteDiagnosticError } from './metadata-write-diagnostics.js';
import type { Pair } from './metadata-import-runner.js';

/** Claim-only raw append: no clearing or pre-existing claim GUID. */
export function prepareMetadataLink(pair: Pair, revision: number) {
    if (!/^Q[1-9]\d*$/.test(pair.item) || !/^[1-9]\d*$/.test(pair.id) ||
        !Number.isSafeInteger(Number(pair.id)) || !Number.isSafeInteger(revision) || revision < 1) throw new MetadataReadError('Invalid Metadata write target');
    return { id: pair.item, rawMode: true, baserevid: revision, claims: [{
        type: 'statement', rank: 'normal',
        mainsnak: { property: 'P53', snaktype: 'value', datatype: 'external-id', datavalue: { type: 'string', value: pair.id } },
    }] };
}

export async function confirmMetadataLink(pair: Pair, revision: number, fetchImpl: typeof fetch) {
    const api = new URL('https://wikibase.world/w/api.php');
    api.search = new URLSearchParams({ action: 'wbgetentities', ids: pair.item, props: 'info|claims', redirects: 'no',
        format: 'json', formatversion: '2' }).toString();
    const failed = (diagnostic: Record<string, string | number>) => new MetadataWriteDiagnosticError(diagnostic, 'Readback failed for ' + pair.item + ':' + pair.id + ' after reported revision ' + revision + '; inspect history before retrying');
    let observed = {};
    try {
        const response = await fetchImpl(api, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000),
            headers: { 'User-Agent': 'WikibaseWorld-Addbot-Metadata/1.0 (https://github.com/addshore/wikibase.world)', 'Cache-Control': 'no-cache' } });
        observed = responseDiagnostic(response);
        if (response.status !== 200) throw failed({ classification: 'http', ...observed });
        const payload = await response.json();
        const entity = payload?.entities?.[pair.item];
        const claims = entity?.claims?.P53;
        const snak = Array.isArray(claims) && claims.length === 1 ? claims[0]?.mainsnak : undefined;
        if (payload?.error || entity?.id !== pair.item || entity.lastrevid !== revision ||
            claims?.[0]?.rank !== 'normal' || snak?.property !== 'P53' || snak?.snaktype !== 'value' ||
            snak?.datatype !== 'external-id' || snak?.datavalue?.type !== 'string' ||
            snak?.datavalue?.value !== pair.id) throw failed({ ...describeWriteError({ body: payload }), classification: payload?.error ? 'mediawiki-api' : 'readback-mismatch', ...observed, ...(Number.isSafeInteger(entity?.lastrevid) && entity.lastrevid > 0 ? { observedRevision: entity.lastrevid } : {}) });
    } catch (error) {
        if (error instanceof MetadataWriteDiagnosticError) throw error;
        throw failed({ ...describeWriteError(error), ...observed });
    }
}
