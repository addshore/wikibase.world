import { arr, itemId, obj, type RegistryEntity } from './relationship-plan.js';
import type { World } from './sources/metadata-registry.js';

const limit = 100;
const batchSize = 25;
const titleId = (title: unknown) => typeof title === 'string' ? title.match(/^Item:(Q[1-9]\d*)$/)?.[1] : undefined;

/** IDs omitted by the current nonredirect registry enumeration may be old
 * redirects. Look up only relationships already on the proposed endpoints;
 * never fetch arbitrary pages or follow an observed external URI. */
export function legacyRelationshipIds(entities: RegistryEntity[], world: World[], communityProperty?:string) {
    const known = new Set(world.map(row => row.id));
    const ids = new Set<string>();
    for (const entity of entities) {
        for (const property of ['P55', 'P56', ...(communityProperty?[communityProperty]:[])]) {
            for (const claim of arr(entity.claims[property])) {
                const snak = obj(obj(claim).mainsnak);
                const value = obj(obj(snak.datavalue).value);
                if (snak.snaktype === 'value' && snak.property === property &&
                    snak.datatype === 'wikibase-item' && obj(snak.datavalue).type === 'wikibase-entityid' &&
                    itemId(value.id) && value['entity-type'] === 'item' &&
                    value['numeric-id'] === Number(value.id.slice(1)) && !known.has(value.id)) {
                    ids.add(value.id);
                }
            }
        }
    }

    return [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/**
 * Interpret a same-origin MediaWiki Action API query response. Accept only
 * a direct, unambiguous Item redirect to a currently known Wikibase site
 * item, backed by a terminal item page at the same captured revision.
 * Chains, external redirects, fragments, ambiguous/missing pages, changed
 * revisions and malformed responses remain unverified.
 */
export function parseLegacyRedirects(requested: string[], payload: unknown, world: World[]): Map<string, string> {
    const raw = obj(payload);
    if (raw.error || raw.warnings || raw.continue || raw.batchcomplete !== true) return new Map();
    const query = obj(raw.query);
    const redirects = query.redirects;
    const pages = query.pages;
    if (!Array.isArray(redirects) || !Array.isArray(pages) || query.interwiki || query.normalized) return new Map();

    const known = new Map(world.filter(row =>
        arr(row.claims.P3).some(claim => {
            const snak = obj(obj(claim).mainsnak);
            return snak.snaktype === 'value' && obj(obj(snak.datavalue).value).id === 'Q10';
        }),
    ).map(row => [row.id, row]));
    const requestedIds = new Set(requested);
    const targets = new Map<string, string>();
    for (const from of requestedIds) {
        const rows = redirects.map(obj).filter(row => row.from === 'Item:' + from);
        if (rows.length !== 1 || rows[0].tofragment || Object.hasOwn(rows[0], 'tointerwiki')) continue;
        const target = titleId(rows[0].to);
        const canonical = target ? known.get(target) : undefined;
        if (!target || target === from || !canonical || requestedIds.has(target)) continue;
        // The returned page must be a terminal canonical item rather than
        // a redirect chain or missing/invalid item with a convenient title.
        if (redirects.map(obj).some(row => row.from === 'Item:' + target)) continue;
        const candidates = pages.map(obj).filter(page => page.title === 'Item:' + target);
        if (candidates.length !== 1) continue;
        const page = candidates[0];
        if (page.ns !== 120 || page.contentmodel !== 'wikibase-item' ||
            Object.hasOwn(page, 'missing') || Object.hasOwn(page, 'invalid') || Object.hasOwn(page, 'redirect') ||
            !Number.isSafeInteger(page.pageid) || Number(page.pageid) < 1 ||
            !Number.isSafeInteger(page.lastrevid) || page.lastrevid !== canonical.lastrevid) continue;
        targets.set(from, target);
    }
    return targets;
}

export async function readLegacyRedirects(ids: string[], world: World[], get: typeof fetch) {
    const result = new Map<string, string>();
    // At most four bounded batches on the same serialized registry
    // transport. An unavailable response leaves only those IDs unresolved.
    const selected = ids.slice(0, limit);
    for (let i = 0; i < selected.length; i += batchSize) {
        const batch = selected.slice(i, i + batchSize);
        const url = new URL('https://wikibase.world/w/api.php');
        url.search = new URLSearchParams({
            action: 'query',
            titles: batch.map(id => 'Item:' + id).join('|'),
            redirects: '1',
            prop: 'info',
            format: 'json',
            formatversion: '2',
        }).toString();
        try {
            const response = await get(url, {
                headers: { 'User-Agent': 'WikibaseWorld-Addbot-LinkDiscovery/1.0 (https://github.com/addshore/wikibase.world)' },
                redirect: 'error',
            });
            if (response.status !== 200 || (response.url && new URL(response.url).origin !== url.origin)) break;
            const parsed = parseLegacyRedirects(batch, await response.json(), world);
            for (const [from, to] of parsed) result.set(from, to);
        } catch {
            break;
        }
    }
    return result;
}
