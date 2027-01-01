/** Read-only snapshot collection. This never authenticates or writes to a wiki. */
export const SNAPSHOT_PROPERTIES = ['P12', 'P57', 'P58', 'P59', 'P60', 'P61', 'P62', 'P67', 'P68', 'P69', 'P70'] as const;
type SnapshotProperty = typeof SNAPSHOT_PROPERTIES[number];
type ScalarSnapshotProperty = Exclude<SnapshotProperty, 'P12'>;
export const ENTITY_TYPES = {
    'wikibase-item': 'Q51',
    'wikibase-property': 'Q52',
    'wikibase-lexeme': 'Q53',
    EntitySchema: 'Q136',
} as const;
type EntityTypeId = typeof ENTITY_TYPES[keyof typeof ENTITY_TYPES];
const ENTITY_TYPE_IDS = Object.values(ENTITY_TYPES);
type Snapshot = Partial<Record<ScalarSnapshotProperty, string | number>> & { P12?: EntityTypeId[] };
type Claim = {
    id?: string;
    rank?: string;
    qualifiers?: Record<string, unknown>;
    references?: unknown[];
    mainsnak?: { property?: string; snaktype?: string; datatype?: string; datavalue?: { type?: string; value?: unknown } };
};
type Claims = Record<string, Claim[]>;
export interface TargetWiki { id: string; site: string; claims: Claims; lastrevid?: number }
type Query = Record<string, string>;
type ApiResponse = { warnings?: unknown; batchcomplete?: boolean; error?: { code?: string; info?: string }; query?: Record<string, unknown>; continue?: Query; entities?: Record<string, { id?: string; claims?: Claims; missing?: string; lastrevid?: number }> };
const UA = 'WikibaseWorld-Addbot-Snapshot/1.0 (https://github.com/addshore/wikibase.world)';

async function getJson(api: URL, params: Query, fetchImpl: typeof fetch, retryTransient: boolean): Promise<ApiResponse> {
    const url = new URL(api);
    url.search = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params }).toString();
    const get = () => fetchImpl(url, { signal: AbortSignal.timeout(25_000), headers: { 'User-Agent': UA } });
    let response = await get();
    // Registry requests are central to the job; a transient overload should not
    // end a large run. Never retry a forbidden request or a write.
    if (retryTransient && api.hostname === 'wikibase.world' && [429, 502, 503, 504].includes(response.status)) {
        const retryAfter = response.headers.get('retry-after');
        const delay = retryAfter === null ? 5_000 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(delay) && delay <= 30_000) {
            await new Promise(resolve => setTimeout(resolve, Math.max(delay, 5_000)));
            response = await get();
        }
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (response.url && new URL(response.url).hostname !== api.hostname) throw new Error('Redirected to a different host');
    return await response.json() as ApiResponse;
}

async function request(api: URL, params: Query, fetchImpl: typeof fetch, retryTransient = true): Promise<ApiResponse> {
    const data = await getJson(api, params, fetchImpl, retryTransient);
    if (data.error) throw new Error(data.error.info || 'API error');
    return data;
}
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;
function count(value: unknown): number | undefined {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return undefined;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

/** Only explicit namespace default content models establish positive support.
 * Unknown models are ignored (not evidence of absence); malformed namespace
 * records, duplicate IDs or repeated recognised models make P12 unavailable. */
function parseEntityTypes(namespaces: unknown): EntityTypeId[] | undefined {
    if (!namespaces || typeof namespaces !== 'object' || Array.isArray(namespaces)) return undefined;
    const entries = Object.entries(namespaces);
    if (!entries.length) return undefined;
    const ids = new Set<number>();
    const models = new Set<EntityTypeId>();
    for (const [key, value] of entries) {
        const ns = record(value);
        if (typeof ns.id !== 'number' || !Number.isSafeInteger(ns.id) || String(ns.id) !== key || ids.has(ns.id) ||
            (ns.defaultcontentmodel !== undefined && (typeof ns.defaultcontentmodel !== 'string' || !ns.defaultcontentmodel.trim()))) return undefined;
        ids.add(ns.id);
        if (typeof ns.defaultcontentmodel === 'string' && Object.hasOwn(ENTITY_TYPES, ns.defaultcontentmodel)) {
            const model = ENTITY_TYPES[ns.defaultcontentmodel as keyof typeof ENTITY_TYPES];
            if (ns.id < 0 || models.has(model)) return undefined;
            models.add(model);
        }
    }
    return models.size ? ENTITY_TYPE_IDS.filter(id => models.has(id)) : undefined;
}

export function parseSiteinfo(query: Record<string, unknown>): { values: Snapshot; itemNamespace?: number; propertyNamespace?: number } {
    const general = record(query.general);
    const statistics = record(query.statistics);
    const values: Snapshot = {};
    const entityTypes = parseEntityTypes(query.namespaces);
    if (entityTypes) values.P12 = entityTypes;
    const version = text(general.generator)?.match(/^MediaWiki\s+(.+)$/)?.[1];
    if (version) values.P57 = version;
    for (const [property, key] of [['P68', 'phpversion'], ['P69', 'dbtype'], ['P70', 'dbversion']] as const) {
        const value = text(general[key]);
        if (value !== undefined) values[property] = value;
    }
    for (const [property, key] of [['P59', 'edits'], ['P60', 'users'], ['P61', 'activeusers'], ['P62', 'pages']] as const) {
        const value = count(statistics[key]);
        if (value !== undefined) values[property] = value;
    }
    let itemNamespace: number | undefined;
    let propertyNamespace: number | undefined;
    for (const namespace of Object.values(record(query.namespaces))) {
        const ns = record(namespace);
        if (ns.defaultcontentmodel === 'wikibase-item') itemNamespace = count(ns.id);
        if (ns.defaultcontentmodel === 'wikibase-property') propertyNamespace = count(ns.id);
    }
    return { values, itemNamespace, propertyNamespace };
}

/** Derive the likely API path from the recorded wiki URL, not from arbitrary HTML. */
export function apiCandidates(site: string): URL[] {
    const base = new URL(site);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Invalid site');
    const path = base.pathname.replace(/\/$/, '');
    const candidates = new Set<string>();
    if (path.endsWith('/api.php')) candidates.add(path);
    else if (path.endsWith('/index.php')) candidates.add(path.replace(/index\.php$/, 'api.php'));
    else if (/\/index\.php\//.test(path)) candidates.add(path.replace(/index\.php\/.*$/, 'api.php'));
    else {
        const wiki = path.match(/^(.*)\/wiki(?:\/.*)?$/);
        if (wiki) {
            candidates.add(`${wiki[1]}/w/api.php`);
            candidates.add(`${wiki[1]}/api.php`);
        } else if (path) {
            candidates.add(`${path}/api.php`);
            candidates.add(`${path}/w/api.php`);
        } else {
            candidates.add('/w/api.php');
            candidates.add('/api.php');
        }
    }
    // Never fall back from an explicitly nested installation to an unrelated root wiki.
    return [...candidates].map(p => new URL(p, base.origin));
}

/** A review signal, not a claim about whether or when Wikibase was removed. */
export class RepositoryNotDetected extends Error {
    constructor(readonly api: URL) {
        super('MediaWiki online, Wikibase not detected: no repository namespaces or extension and wbgetentities unrecognised');
    }
}

// Only a complete response identifying this installation warrants a second check.
// A Property alias (e.g. Semantic MediaWiki) does not establish repository support.
function needsRepositoryProbe(api: URL, data: ApiResponse): boolean {
    const { general, namespaces, extensions, statistics } = data.query ?? {};
    const site = record(general);
    if (data.warnings || data.continue || data.batchcomplete !== true || count(record(statistics).pages) === undefined ||
        typeof site.server !== 'string' || !/^(https?:)?\/\//.test(site.server) || new URL(site.server, api).origin !== api.origin ||
        typeof site.scriptpath !== 'string' || site.scriptpath + '/api.php' !== api.pathname) return false;
    const entries = Object.entries(record(namespaces));
    return Object.hasOwn(record(namespaces), '0') && entries.every(([key, value]) => {
        const { id, defaultcontentmodel: model } = record(value);
        return Number.isSafeInteger(id) && String(id) === key &&
            (model === undefined || (text(model) && !/^wikibase/i.test(String(model).trim())));
    }) && Array.isArray(extensions) && extensions.length > 0 && extensions.every(ext => {
        const name = text(record(ext).name);
        return name && !/^wikibase(?:[ _-]*repo(?:sitory)?)?$/i.test(name.trim());
    });
}

/** Collect siteinfo values and supported types, then property count and newest creation ID. */
export async function scrapeSnapshot(site: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<{ api: string; values: Snapshot; warnings: string[]; requests: number; elapsedMs: number }> {
    const started = Date.now();
    let requests = 0;
    const countedFetch: typeof fetch = (input, init) => { requests++; return fetchImpl(input, init); };
    let api: URL | undefined;
    let parsed: ReturnType<typeof parseSiteinfo> | undefined;
    let siteinfoWarned = false;
    const failures: string[] = [];
    const probes: URL[] = [];
    for (const candidate of apiCandidates(site)) {
        try {
            const data = await request(candidate, { meta: 'siteinfo', siprop: 'general|statistics|namespaces|extensions' }, countedFetch);
            const found = parseSiteinfo(data.query ?? {});
            // A generic MediaWiki may be served from the same hostname. Require a Wikibase namespace.
            if (found.itemNamespace === undefined && found.propertyNamespace === undefined) {
                if (found.values.P57 && needsRepositoryProbe(candidate, data)) probes.push(candidate);
                throw new Error('No Wikibase namespaces');
            }
            if (!found.values.P57) throw new Error('No MediaWiki version');
            siteinfoWarned = data.warnings !== undefined;
            if (siteinfoWarned || !found.values.P12) {
                for (const p of ['P59','P60','P61','P62'] as const) delete found.values[p];
            }
            api = candidate;
            parsed = found;
            break;
        } catch (error) {
            failures.push(`${candidate.pathname}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // Prefer a working repository at another candidate path. Never probe ambiguous installations.
    if (!api && probes.length === 1) {
        const probe = await getJson(probes[0], { action: 'wbgetentities', ids: 'Q1', props: 'info', uselang: 'en' },
            (url, init) => countedFetch(url, { ...init, redirect: 'error' }), false);
        if (probe.error?.code === 'badvalue' && probe.error.info === 'Unrecognized value for parameter "action": wbgetentities.' &&
            Object.keys(probe).every(key => key === 'error' || key === 'servedby')) {
            throw new RepositoryNotDetected(probes[0]);
        }
    }
    if (!api || !parsed) throw new Error(`No working Wikibase API (${failures.join('; ')})`);
    const { values, itemNamespace, propertyNamespace } = parsed;
    const warnings: string[] = [];
    if (siteinfoWarned) warnings.push('Siteinfo API warnings; counts omitted');
    if (!values.P12) warnings.push('P12 supported entity types unavailable: no unambiguous explicit namespace default content models');
    // Combine the first property page and a recent item creation in a single GET.
    // The creation log is a fallback for quiet sites; not every wiki enables it.
    const metricParams: Query = {};
    const lists: string[] = [];
    const countProperties = propertyNamespace !== undefined && !siteinfoWarned && values.P12?.includes('Q52');
    if (countProperties) {
        lists.push('allpages');
        Object.assign(metricParams, { apnamespace: String(propertyNamespace), aplimit: 'max' });
    }
    if (itemNamespace !== undefined) {
        lists.push('recentchanges');
        Object.assign(metricParams, { rcnamespace: String(itemNamespace), rctype: 'new', rclimit: '1', rcprop: 'title' });
    }
    try {
        if (!lists.length) throw new Error('No unambiguous namespace for metrics');
        const first = await request(api, { list: lists.join('|'), ...metricParams }, countedFetch);
        const latest = (first.query?.recentchanges as Array<{ title?: string }> | undefined)?.[0]?.title;
        const highestCandidate = latest?.match(/(?:^|:)Q(\d+)$/)?.[1];
        if (highestCandidate !== undefined) values.P67 = count(highestCandidate);
        if (countProperties) {
            let page = first;
            let total = 0;
            const seen = new Set<string>();
            const seenPages = new Set<number>();
            const seenTitles = new Set<string>();
            while (true) {
                const pages = page.query?.allpages;
                if (page.warnings !== undefined || !Array.isArray(pages)) {
                    warnings.push('Property count unavailable or API warnings; omitted'); break;
                }
                let malformed = false;
                for (const entry of pages) {
                    const { pageid, ns, title } = record(entry);
                    if (typeof pageid !== 'number' || !Number.isSafeInteger(pageid) || pageid <= 0 ||
                        ns !== propertyNamespace || typeof title !== 'string' || !title.trim() ||
                        seenPages.has(pageid) || seenTitles.has(title)) {
                        malformed = true; break;
                    }
                    seenPages.add(pageid);
                    seenTitles.add(title);
                }
                if (malformed) { warnings.push('Property count contains malformed or duplicate pages; omitted'); break; }
                total += pages.length;
                const continuation = page.continue;
                if (total > 50_000) { warnings.push('Property count exceeds safety cap; omitted'); break; }
                if (continuation !== undefined &&
                    (!continuation || typeof continuation !== 'object' || Array.isArray(continuation) ||
                        !Object.keys(continuation).length ||
                        Object.keys(continuation).some(key => !['continue','apcontinue', ...(page === first ? ['rccontinue'] : [])].includes(key)) ||
                        Object.values(continuation).some(token => typeof token !== 'string' || !token.trim()) ||
                        (!continuation.apcontinue && !(page === first && continuation.rccontinue)))) {
                    warnings.push('Property count malformed continuation; omitted'); break;
                }
                const next = continuation?.apcontinue;
                if (!next) { values.P58 = total; break; }
                if (total >= 50_000 || seen.size >= 1000 || seen.has(next)) { warnings.push('Property count incomplete; omitted'); break; }
                seen.add(next);
                page = await request(api, { list: 'allpages', apnamespace: String(propertyNamespace), aplimit: 'max', apcontinue: next, continue: continuation?.continue ?? '-||' }, countedFetch);
            }
        }
    } catch (error) {
        warnings.push(`Entity metrics incomplete: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (itemNamespace !== undefined && values.P67 === undefined) {
        try {
            const log = await request(api, { list: 'logevents', lenamespace: String(itemNamespace), letype: 'create', lelimit: '1', leprop: 'title' }, countedFetch);
            const latest = (log.query?.logevents as Array<{ title?: string }> | undefined)?.[0]?.title;
            const candidate = latest?.match(/(?:^|:)Q(\d+)$/)?.[1];
            if (candidate !== undefined) values.P67 = count(candidate);
        } catch (error) {
            warnings.push(`Creation log unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return { api: api.toString(), values, warnings, requests, elapsedMs: Date.now() - started };
}

function activeClaims(claims: Claim[] = []): Claim[] {
    const eligible = claims.filter(c => c.rank !== 'deprecated' && c.mainsnak?.snaktype === 'value');
    const preferred = eligible.filter(c => c.rank === 'preferred');
    return preferred.length ? preferred : eligible;
}
function valueOf(claim: Claim): unknown { return claim.mainsnak?.datavalue?.value; }
export function targetFromEntity(id: string, claims: Claims): TargetWiki | undefined {
    if (!activeClaims(claims.P3).some(c => record(valueOf(c)).id === 'Q10')) return undefined;
    const sites = [...new Set(activeClaims(claims.P1).map(c => text(valueOf(c))).filter((s): s is string => s !== undefined))];
    if (sites.length !== 1) return undefined;
    return { id, site: sites[0], claims };
}

/** Select the best P13 rank before interpreting values. A preferred unknown
 * must not expose a stale normal-rank online statement. */
export function snapshotAvailability(claims: Claims): 'eligible' | 'offline' | 'availability-review' {
    const statuses = claims.P13;
    if (statuses === undefined) return 'eligible';
    if (!Array.isArray(statuses) || statuses.some(c => !['preferred', 'normal', 'deprecated'].includes(c?.rank ?? ''))) {
        return 'availability-review';
    }
    const preferred = statuses.filter(c => c.rank === 'preferred');
    const current = preferred.length ? preferred : statuses.filter(c => c.rank === 'normal');
    if (!current.length) return 'eligible'; // No current availability recorded.
    const ids = new Set(current.map(c => c.mainsnak?.snaktype === 'value' ? record(valueOf(c)).id : undefined));
    if (ids.size !== 1) return 'availability-review';
    if (ids.has('Q57') || ids.has('Q72')) return 'offline'; // Permanently or indefinitely.
    if (ids.has('Q54') || ids.has('Q1345')) return 'eligible'; // Online or read-only.
    return 'availability-review';
}

/** Enumerate existing item pages without SPARQL, excluding redirects. */
export async function discoverItemIds(
    api: URL,
    fetchImpl: typeof fetch = globalThis.fetch,
    { retryTransient = true }: { retryTransient?: boolean } = {},
): Promise<string[]> {
    const info = await request(api, { meta: 'siteinfo', siprop: 'namespaces' }, fetchImpl, retryTransient);
    const namespace = parseSiteinfo(info.query ?? {}).itemNamespace;
    if (namespace === undefined) throw new Error('Registry has no item namespace');
    const ids = new Set<string>();
    const seen = new Set<string>();
    let continuation: Query = {};
    do {
        const page = await request(api, { list: 'allpages', apnamespace: String(namespace), aplimit: 'max', apfilterredir: 'nonredirects', ...continuation }, fetchImpl, retryTransient);
        if (page.warnings || !Array.isArray(page.query?.allpages)) throw new Error('Incomplete registry enumeration');
        for (const entry of page.query.allpages) {
            const id = text(record(entry).title)?.match(/(?:^|:)(Q[1-9]\d*)$/)?.[1];
            if (id) ids.add(id);
        }
        continuation = page.continue ?? {};
        if (continuation.apcontinue) {
            if (seen.has(continuation.apcontinue)) throw new Error('Repeated registry continuation');
            seen.add(continuation.apcontinue);
        }
    } while (continuation.apcontinue);
    return [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** Read explicit batches of registry entities, excluding redirects and ambiguous URLs. */
export async function loadTargets(api: URL, ids: string[], fetchImpl: typeof fetch = globalThis.fetch): Promise<TargetWiki[]> {
    const targets: TargetWiki[] = [];
    for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        const data = await request(api, { action: 'wbgetentities', ids: batch.join('|'), props: 'claims|info' }, fetchImpl);
        for (const id of batch) {
            const entity = data.entities?.[id];
            if (entity?.id !== id || entity.missing !== undefined || !entity.claims) continue;
            const target = targetFromEntity(id, entity.claims);
            if (target) targets.push({ ...target, lastrevid: entity.lastrevid });
        }
    }
    return targets;
}

export interface SnapshotChange { property: SnapshotProperty; current?: unknown; observed?: string | number | EntityTypeId[]; addValues?: EntityTypeId[]; action: 'add' | 'update' | 'same' | 'review' | 'unavailable'; reason?: string }
/** Set reconciliation is append-only. Existing valid other type IDs and
 * references stay untouched. Any qualified, non-normal, non-value, malformed
 * or duplicate snak is review-only, even if it describes another type. */
function planEntityTypes(existing: Claim[], observed: Snapshot['P12']): SnapshotChange {
    const current = Array.isArray(existing) ? existing.map(c => c && valueOf(c)) : existing;
    const base: SnapshotChange = { property: 'P12', observed, current, action: 'review' };
    if (observed === undefined) return { ...base, action: 'unavailable' };
    if (!Array.isArray(observed) || !observed.length || new Set(observed).size !== observed.length ||
        observed.some(id => !ENTITY_TYPE_IDS.includes(id))) return { ...base, reason: 'Invalid or ambiguous observed entity types' };
    const ids: string[] = [];
    if (!Array.isArray(existing)) return { ...base, reason: 'Malformed existing P12 statements; preserve them' };
    for (const claim of existing) {
        if (!claim || typeof claim !== 'object') return { ...base, reason: 'Malformed existing P12 statements; preserve them' };
        const snak = claim.mainsnak;
        const value = record(valueOf(claim));
        const id = value.id;
        if (claim.rank !== 'normal' || snak?.snaktype !== 'value' || snak.property !== 'P12' || snak.datatype !== 'wikibase-item' ||
            snak.datavalue?.type !== 'wikibase-entityid' || (claim.qualifiers !== undefined &&
                (claim.qualifiers === null || typeof claim.qualifiers !== 'object' || Array.isArray(claim.qualifiers) || Object.keys(claim.qualifiers).length)) ||
            (claim.references !== undefined && !Array.isArray(claim.references)) ||
            typeof id !== 'string' || !/^Q[1-9]\d*$/.test(id) || value['entity-type'] !== 'item' ||
            !Number.isSafeInteger(value['numeric-id']) || value['numeric-id'] !== Number(id.slice(1)) || ids.includes(id)) {
            return { ...base, reason: 'Ambiguous or protected existing P12 statements; preserve them' };
        }
        ids.push(id);
    }
    const addValues = observed.filter(id => !ids.includes(id));
    return { ...base, current: ids, action: addValues.length ? 'add' : 'same', ...(addValues.length && { addValues }) };
}

export function planSnapshot(claims: Claims, observed: Snapshot): SnapshotChange[] {
    return SNAPSHOT_PROPERTIES.map(property => {
        if (property === 'P12') return planEntityTypes(Object.hasOwn(claims, 'P12') ? claims.P12 : [], observed.P12);
        const value = observed[property];
        const existing = Object.hasOwn(claims, property) ? claims[property] : [];
        if (!Array.isArray(existing) || existing.some(c => !c || typeof c !== 'object')) {
            return { property, observed: value, action: 'review', reason: 'Malformed existing statements' };
        }
        const current = existing.length === 1 ? valueOf(existing[0]) : existing.map(valueOf);
        const base = { property, current, observed: value };
        if (value === undefined) return { ...base, action: 'unavailable' };
        if (!existing.length) return { ...base, action: 'add' };
        if (existing.length > 1) return { ...base, action: 'review', reason: 'Multiple existing statements; preserve them' };
        const claim = existing[0];
        const normalized = typeof value === 'number' ? count(String(record(current).amount ?? current).replace(/^\+/, '')) : current;
        if (normalized === value) return { ...base, action: 'same' };
        if (property === 'P67' && typeof normalized === 'number' && typeof value === 'number' && value < normalized) {
            return { ...base, action: 'review', reason: 'Latest creation ID is below the previous high-water mark' };
        }
        if (claim.rank !== 'normal' || claim.mainsnak?.snaktype !== 'value' || Object.keys(claim.qualifiers ?? {}).length || claim.references?.length) {
            return { ...base, action: 'review', reason: 'Existing statement has qualifiers, references, non-value or non-normal rank' };
        }
        // Match the legacy ensureNumericClaim threshold (0.5 log10 units).
        // Store the exact observed count, but avoid edits for small changes.
        // Preserve zero transitions and the independent P67 high-water guard.
        const quantity = record(current);
        if (typeof normalized === 'number' && typeof value === 'number' &&
            quantity.unit === '1' && quantity.upperBound === undefined && quantity.lowerBound === undefined &&
            normalized !== 0 && value !== 0 &&
            Math.abs(Math.log10(value) - Math.log10(normalized)) < 0.5) {
            return { ...base, action: 'same', reason: 'Numeric change below legacy logarithmic threshold (0.5)' };
        }
        return { ...base, action: 'update' };
    });
}
