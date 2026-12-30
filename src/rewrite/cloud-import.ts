import { discoverItemIds, parseSiteinfo } from '../snapshot.js';
import { publicSnapshotFetch } from '../snapshot-network.js';
import type { WikiCandidate } from './model.js';
import { normalizeHostname } from './sources/cloud.js';

const UA = 'WikibaseWorld-Addbot-Cloud/1.0 (https://github.com/addshore/wikibase.world)';
type Claim = { rank?: string; mainsnak?: { snaktype?: string; datatype?: string; datavalue?: { type?: string; value?: unknown } } };
type Claims = Record<string, Claim[]>;
type RegistryRow = { item: string; hosts: string[]; ids: string[]; sites: string[]; status: string[]; currentStatus?: string; types: string[]; ambiguous: boolean };

function claimTexts(claims: Claim[] = []): string[] {
    return claims.map(c => {
        const value = c.mainsnak?.datavalue?.value;
        if (typeof value === 'string') return value;
        if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') return value.id;
        return '';
    });
}


// A single preferred status represents the current observation; normal ranks
// can retain the previous distinct statuses. Do not infer a current status
// from statement order or dates, or from deprecated/non-value snaks.
function selectCurrentStatus(claims: Claim[] = []): { current?: string; ambiguous: boolean } {
    if (!claims.length) return { ambiguous: false };
    const values = claims.map(claim => {
        const snak = claim.mainsnak;
        const value = snak?.datavalue?.value;
        if (snak?.snaktype !== 'value' || (snak.datatype !== undefined && snak.datatype !== 'wikibase-item') ||
            (snak.datavalue?.type !== undefined && snak.datavalue.type !== 'wikibase-entityid') ||
            !value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
            !/^Q[1-9]\d*$/.test(value.id) || !['normal', 'preferred'].includes(claim.rank ?? '')) {
            return undefined;
        }
        return value.id;
    });
    if (values.some(value => value === undefined) || new Set(values).size !== claims.length) return { ambiguous: true };
    if (claims.length === 1) return { current: values[0], ambiguous: false };
    const preferred = claims.map((claim, index) => claim.rank === 'preferred' ? index : -1).filter(index => index !== -1);
    return preferred.length === 1 ? { current: values[preferred[0]], ambiguous: false } : { ambiguous: true };
}

/** Index every recorded value, even deprecated ones: they may identify historical installations.
 * Any multi-valued, non-normal or non-value identity claim needs human review. */
export function registryRow(item: string, claims: Claims): RegistryRow {
    const sites = claimTexts(claims.P1);
    const hosts = claimTexts(claims.P2);
    const ids = claimTexts(claims.P54);
    const status = claimTexts(claims.P13);
    const selectedStatus = selectCurrentStatus(claims.P13);
    const types = claimTexts(claims.P3);
    let ambiguous = selectedStatus.ambiguous || ['P1', 'P2', 'P3', 'P54'].some(p =>
        (claims[p]?.length ?? 0) > 1 || (claims[p] ?? []).some(c => c.rank !== 'normal' || c.mainsnak?.snaktype !== 'value'),
    );
    for (const site of sites) {
        try { normalizeHostname(site); if (new URL(site).port) ambiguous = true; } catch { ambiguous = true; }
    }
    return { item, sites, ids, hosts, status, ...(selectedStatus.current && { currentStatus: selectedStatus.current }), types, ambiguous };
}

/** Direct Action API reads, avoiding stale query-service data or collapsing duplicate claims. */
export async function loadCloudRegistry(api: URL, fetchImpl: typeof fetch = globalThis.fetch): Promise<RegistryRow[]> {
    const ids = await discoverItemIds(api, fetchImpl);
    if (!ids.length) throw new Error('Registry item listing unexpectedly empty');
    const rows: RegistryRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
        const batch = ids.slice(offset, offset + 50);
        const url = new URL(api);
        url.search = new URLSearchParams({ action: 'wbgetentities', ids: batch.join('|'), props: 'claims', format: 'json', formatversion: '2' }).toString();
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': UA } });
        if (!response.ok || (response.url && new URL(response.url).origin !== api.origin)) throw new Error('Could not read registry batch');
        const payload = await response.json() as { error?: unknown; entities?: Record<string, { id?: string; claims?: Claims }> };
        if (payload.error || !payload.entities) throw new Error('Incomplete registry batch');
        for (const item of batch) {
            const entity = payload.entities[item];
            if (entity?.id !== item || !entity.claims) throw new Error(`Incomplete registry entity ${item}`);
            rows.push(registryRow(item, entity.claims));
        }
    }
    return rows;
}

export type CloudPlan = {
    action: 'existing' | 'new' | 'review' | 'absent';
    reason: string;
    site?: string;
    providerId?: string;
    registry: RegistryRow[];
    candidate?: WikiCandidate;
};

/** Only a unique matching hostname AND provider ID establishes identity. */
export function planCloudImport(candidates: WikiCandidate[], rows: RegistryRow[]): CloudPlan[] {
    if (!candidates.length) throw new Error('Provider listing unexpectedly empty');
    const domains = new Map<string, RegistryRow[]>();
    const ids = new Map<string, RegistryRow[]>();
    const providerDomains = new Map<string, WikiCandidate[]>();
    const providerIds = new Set<string>();
    function add<T>(map: Map<string, T[]>, key: string, value: T) {
        map.set(key, [...(map.get(key) ?? []), value]);
    }
    for (const row of rows) {
        for (const host of new Set(row.sites.flatMap(site => {
            try { return [normalizeHostname(site)]; } catch { return []; }
        }))) add(domains, host, row);
        for (const id of new Set(row.ids.filter(Boolean))) add(ids, id, row);
    }
    for (const candidate of candidates) {
        add(providerDomains, normalizeHostname(candidate.site), candidate);
        const id = String(candidate.claims?.P54);
        if (!/^\d+$/.test(id) || providerIds.has(id)) throw new Error('Duplicate or missing provider ID');
        providerIds.add(id);
    }
    const results: CloudPlan[] = [];
    const matched = new Set<string>();
    for (const candidate of candidates) {
        const domain = normalizeHostname(candidate.site);
        const providerId = String(candidate.claims?.P54);
        const registry = [...new Set([...(domains.get(domain) ?? []), ...(ids.get(providerId) ?? [])])];
        registry.forEach(row => matched.add(row.item));
        const base = { site: candidate.site, providerId, registry, candidate };
        if (providerDomains.get(domain)!.length !== 1) {
            results.push({ ...base, action: 'review', reason: 'Multiple provider IDs share a hostname' });
        } else if (!registry.length) {
            results.push({ ...base, action: 'new', reason: 'No registry hostname or provider ID match' });
        } else if (registry.length !== 1) {
            results.push({ ...base, action: 'review', reason: 'Duplicate or conflicting registry identity' });
        } else {
            const row = registry[0];
            if (row.ambiguous || row.hosts[0] !== 'Q8' || row.types[0] !== 'Q10' ||
                row.ids[0] !== providerId || !domains.get(domain)?.includes(row)) {
                results.push({ ...base, action: 'review', reason: 'Hostname, provider ID, type, host or status mismatch/ambiguity' });
            } else if (row.currentStatus !== 'Q54') {
                results.push({ ...base, action: 'review', reason: 'Listed by provider but registry activity status is not active' });
            } else {
                results.push({ ...base, action: 'existing', reason: 'Unique hostname and provider ID match; no edits' });
            }
        }
    }
    for (const row of rows) {
        if ((!row.hosts.includes('Q8') && !row.ids.some(Boolean)) || matched.has(row.item) || (!row.ambiguous && row.currentStatus === 'Q57')) continue;
        results.push({ action: 'absent', reason: 'Absent from public provider list; NOT proof of deletion, review only', site: row.sites[0], providerId: row.ids[0], registry: [row] });
    }
    return results;
}

export function cloudSiteinfoUrl(site: string): URL {
    const api = new URL('/w/api.php', site);
    api.search = new URLSearchParams({ action: 'query', meta: 'siteinfo', siprop: 'namespaces|general', format: 'json', formatversion: '2' }).toString();
    return api;
}

/** Only verify genuinely new sites; use same-host public requests with no credentials.
 * Cloud directory presence alone is not proof of a live MediaWiki/Wikibase. */
export async function verifyCloudCandidate(
    candidate: WikiCandidate,
    fetchImpl: typeof fetch = publicSnapshotFetch,
    now: () => Date = () => new Date(),
): Promise<WikiCandidate> {
    const api = cloudSiteinfoUrl(candidate.site);
    const response = await fetchImpl(api, { signal: AbortSignal.timeout(25_000), headers: { 'User-Agent': UA } });
    if (!response.ok || (response.url && normalizeHostname(response.url) !== normalizeHostname(candidate.site))) throw new Error('Candidate API unavailable or redirected');
    const payload = await response.json() as { error?: unknown; query?: Record<string, unknown> };
    if (payload.error || !payload.query) throw new Error('Candidate API returned no siteinfo');
    const info = parseSiteinfo(payload.query);
    if (!info.values.P57 || info.itemNamespace === undefined || info.propertyNamespace === undefined) throw new Error('Candidate has no confirmed Wikibase namespaces');
    const general = payload.query.general as { server?: string; mainpage?: string; articlepath?: string };
    if (!general.server || normalizeHostname(new URL(general.server, candidate.site).toString()) !== normalizeHostname(candidate.site)) throw new Error('MediaWiki reports a different hostname');
    // Record when the successful siteinfo observation was made, not when
    // the provider listing started or the item was eventually created.
    const day = now().toISOString().slice(0, 10);
    const claims: NonNullable<WikiCandidate['claims']> = {
        ...candidate.claims,
        P13: {
            value: 'Q54',
            rank: 'normal',
            qualifiers: { P50: day },
            references: [{ P21: api.href, P22: day }],
        },
    };
    delete claims.P49;
    if (general.mainpage && general.articlepath?.includes('$1')) {
        const mainPage = new URL(general.articlepath.replace('$1', encodeURIComponent(general.mainpage.replace(/ /g, '_'))), candidate.site);
        if (mainPage.origin === new URL(candidate.site).origin) claims.P49 = mainPage.toString();
    }
    return { ...candidate, claims };
}
