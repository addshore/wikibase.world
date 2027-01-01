import { discoverItemIds, parseSiteinfo } from '../snapshot.js';
import { publicSnapshotFetch } from '../snapshot-network.js';
import type { WikiCandidate } from './model.js';
import { normalizeHostname } from './sources/cloud.js';

const UA = 'WikibaseWorld-Addbot-Cloud/1.0 (https://github.com/addshore/wikibase.world)';
type Claim = { rank?: string; mainsnak?: { snaktype?: string; datatype?: string; datavalue?: { type?: string; value?: unknown } } };
type Claims = Record<string, Claim[]>;
type RankedIdentity = { site?: string; host?: string; providerId?: string; availability?: string };
type RegistryRow = { item: string; ranked: RankedIdentity; hosts: string[]; ids: string[]; sites: string[]; status: string[]; currentStatus?: string; types: string[]; ambiguous: boolean; rankedAbsenceEligible?: true };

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


// Best-rank observations govern current identity for absence reports. They never relax the stricter
// identity checks used for matching or creating items.
function rankedValue(claims: Claim[] = [], item = false): string | undefined {
    const preferred = claims.filter(c => c.rank === 'preferred');
    const best = preferred.length ? preferred : claims.filter(c => c.rank === 'normal');
    if (best.length !== 1 || best[0].mainsnak?.snaktype !== 'value') return undefined;
    const value = best[0].mainsnak.datavalue?.value;
    if (!item) return typeof value === 'string' && value ? value : undefined;
    if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && /^Q[1-9]\d*$/.test(value.id)) return value.id;
    return undefined;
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
    const ranked = {
        site: rankedValue(claims.P1),
        host: rankedValue(claims.P2, true),
        providerId: rankedValue(claims.P54),
        availability: rankedValue(claims.P13, true),
    };
    // Absence classification alone may use best-ranked current identity
    // alongside historical values. All values still block matching/creation.
    const historicalIdentityValid = ['P1', 'P2', 'P3'].every(p =>
        (claims[p] ?? []).every(c => ['normal', 'preferred', 'deprecated'].includes(c.rank ?? '') &&
            c.mainsnak?.snaktype === 'value')) &&
        sites.every(site => {
            try { normalizeHostname(site); return !new URL(site).port; } catch { return false; }
        }) && [...hosts, ...types].every(id => /^Q[1-9]\d*$/.test(id));
    const rankedAbsenceEligible = ambiguous && !selectedStatus.ambiguous && historicalIdentityValid &&
        !!ranked.site && ranked.host === 'Q8' && rankedValue(claims.P3, true) === 'Q10' &&
        claims.P54?.length === 1 && ids.length === 1 && !!ranked.providerId &&
        ['normal', 'preferred'].includes(claims.P54[0].rank ?? '') &&
        claims.P54[0].mainsnak?.snaktype === 'value';
    return { item, ranked, sites, ids, hosts, status, ...(selectedStatus.current && { currentStatus: selectedStatus.current }), types, ambiguous,
        ...(rankedAbsenceEligible && { rankedAbsenceEligible: true }) };
}

export type RegistryReadPhase = 'initial' | 'pre-write-recheck';

// Only emit recognized error kinds/codes, not a fetch exception's arbitrary
// message (which may contain URLs or other sensitive request details).
function readErrorKind(error: unknown): string {
    if (!(error instanceof Error)) return 'Unknown error';
    const names = ['Error', 'TypeError', 'AbortError', 'TimeoutError', 'SyntaxError', 'FetchError'];
    const name = names.includes(error.name) ? error.name : 'Error';
    const cause = error.cause as { code?: unknown } | undefined;
    const codes = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
        'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'];
    return typeof cause?.code === 'string' && codes.includes(cause.code) ? `${name} (${cause.code})` : name;
}

function responseDetails(response: Response): string {
    const retryAfter = response.headers.get('Retry-After');
    if (retryAfter === null) return `HTTP ${response.status}`;
    // Retry-After is either delta-seconds or an HTTP date. Do not log
    // arbitrary header values or response bodies.
    const date = Date.parse(retryAfter);
    const safeValue = /^\d{1,9}$/.test(retryAfter) ? retryAfter :
        Number.isFinite(date) ? new Date(date).toUTCString() : '(invalid value)';
    return `HTTP ${response.status}; Retry-After: ${safeValue}`;
}

/** Direct Action API reads, avoiding stale query-service data or collapsing duplicate claims. */
export async function loadCloudRegistry(
    api: URL,
    fetchImpl: typeof fetch = globalThis.fetch,
    phase: RegistryReadPhase = 'initial',
): Promise<RegistryRow[]> {
    const prefix = `Registry read [${phase}]`;
    let ids: string[];
    try {
        // The Cloud registry transport owns its bounded retry budget. Do not nest retries.
        ids = await discoverItemIds(api, fetchImpl, { retryTransient: false });
    } catch (error) {
        const knownMessages = ['Registry has no item namespace', 'Incomplete registry enumeration', 'Repeated registry continuation', 'Redirected to a different host', 'API error'];
        const reason = error instanceof Error && (/^HTTP \d{3}$/.test(error.message) || knownMessages.includes(error.message))
            ? error.message : readErrorKind(error);
        throw new Error(`${prefix}: Item enumeration failed before registry batches (${reason})`);
    }
    if (!ids.length) throw new Error(`${prefix}: Registry item listing unexpectedly empty`);
    const rows: RegistryRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
        const batch = ids.slice(offset, offset + 50);
        const context = `${prefix} batch ${offset / 50 + 1}/${Math.ceil(ids.length / 50)} (IDs: ${batch.join(', ')}):`;
        const url = new URL(api);
        url.search = new URLSearchParams({ action: 'wbgetentities', ids: batch.join('|'), props: 'claims', redirects: 'no', format: 'json', formatversion: '2' }).toString();
        let response: Response;
        try {
            response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': UA } });
        } catch (error) {
            throw new Error(`${context} Could not read registry batch (HTTP status unavailable; ${readErrorKind(error)})`);
        }
        const details = responseDetails(response);
        if (!response.ok) throw new Error(`${context} Could not read registry batch (${details})`);
        if (response.url && new URL(response.url).origin !== api.origin) {
            throw new Error(`${context} Could not read registry batch (${details}; unexpected response origin)`);
        }
        let payload: { error?: unknown; warnings?: unknown; continue?: unknown; entities?: Record<string, { id?: string; claims?: Claims }> };
        try {
            payload = await response.json() as typeof payload;
        } catch {
            throw new Error(`${context} Incomplete registry batch (${details}; invalid JSON)`);
        }
        if (!payload || payload.error || payload.warnings || payload.continue || !payload.entities) {
            throw new Error(`${context} Incomplete registry batch (${details}; ${payload?.error ? 'API error' : 'missing entities'})`);
        }
        for (const item of batch) {
            const entity = payload.entities[item];
            if (entity?.id !== item || !entity.claims) throw new Error(`${context} Incomplete registry entity ${item} (${details})`);
            try {
                rows.push(registryRow(item, entity.claims));
            } catch (error) {
                throw new Error(`${context} Could not read registry entity ${item} (${details}; ${readErrorKind(error)})`);
            }
        }
    }
    return rows;
}

export type AbsenceCategory = 'cloud-domain-check' | 'custom-domain-check' | 'not-current' | 'ambiguous';
export type CloudPlan = {
    action: 'existing' | 'new' | 'review' | 'absent';
    reason: string;
    absenceCategory?: AbsenceCategory;
    proposedAvailability?: { property: 'P13'; value: 'Q57'; requiresFreshConfirmation: true };
    site?: string;
    providerId?: string;
    registry: RegistryRow[];
    candidate?: WikiCandidate;
};

/** Determine which absent rows qualify for guarded confirmation. */
function assessAbsence(
    row: RegistryRow,
    domains: Map<string, RegistryRow[]>,
    ids: Map<string, RegistryRow[]>,
): { absenceCategory: AbsenceCategory; detail: string } {
    const { ranked } = row;
    if (ranked.host && ranked.host !== 'Q8') {
        return { absenceCategory: 'not-current', detail: 'Current ranked host is not Wikibase Cloud; historical identity only' };
    }
    if (ranked.availability === 'Q57') {
        return { absenceCategory: 'not-current', detail: 'Current ranked availability is already permanently offline' };
    }
    const strictIdentity = !row.ambiguous && row.hosts.length === 1 && row.hosts[0] === 'Q8' &&
        row.types.length === 1 && row.types[0] === 'Q10' && row.sites.length === 1;
    if ((!strictIdentity && !row.rankedAbsenceEligible) || row.currentStatus !== 'Q54' ||
        row.ids.length !== 1 || !ranked.providerId || !/^[1-9]\d*$/.test(ranked.providerId) || !ranked.site) {
        return { absenceCategory: 'ambiguous', detail: 'Current Cloud identity or active status is not unambiguous; not a status-check candidate' };
    }
    const hostname = normalizeHostname(ranked.site);
    if (domains.get(hostname)?.length !== 1 || ids.get(ranked.providerId)?.length !== 1) {
        return { absenceCategory: 'ambiguous', detail: 'Duplicate/conflicting registry hostname or provider ID; not a status-check candidate' };
    }
    // A default Cloud wiki uses one subdomain label, not an arbitrary string
    // containing wikibase.cloud (nor the provider's root domain).
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.wikibase\.cloud$/.test(hostname)) {
        return { absenceCategory: 'cloud-domain-check', detail: 'Current default Cloud hostname; repeat complete inventory before writing' };
    }
    return { absenceCategory: 'custom-domain-check', detail: 'Custom or non-default hostname; independent URL/installation verification needed' };
}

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
        const { absenceCategory, detail } = assessAbsence(row, domains, ids);
        // Both keys are absent from the complete listing (matched excludes
        // moves/reuse). Only propose deletion for an unambiguous default origin.
        const deletion = absenceCategory === 'cloud-domain-check' &&
            /^https:\/\/[a-z0-9-]+\.wikibase\.cloud\/?$/i.test(row.ranked.site!);
        results.push({
            action: 'absent', absenceCategory,
            ...(deletion && { proposedAvailability: { property: 'P13', value: 'Q57', requiresFreshConfirmation: true } as const }),
            reason: deletion
                ? 'Default Cloud domain and ID both absent; propose P13 (availability status) → Q57 (offline permanently), subject to fresh confirmation.'
                : `Absent from public provider list; NOT proof of deletion, review only. ${detail}`,
            site: row.ranked.site, providerId: row.ranked.providerId, registry: [row],
        });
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
