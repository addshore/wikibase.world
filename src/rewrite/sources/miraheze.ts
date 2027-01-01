import { publicSnapshotFetch } from '../../snapshot-network.js';
import { metadata429Get } from '../metadata-429-backoff.js';

export type Wiki = {
    dbname: string; url: string; sitename: string; creationdate?: string;
    active?: boolean; inactive?: boolean | 'exempt'; public?: boolean; private?: boolean;
    closed?: boolean; locked?: boolean; deleted?: boolean; deletiondate?: string; closuredate?: string;
};
export const meta = 'https://meta.miraheze.org/w/api.php';
const ua = 'WikibaseWorld-Addbot-Miraheze/1.0 (https://github.com/addshore/wikibase.world)';
export const api = (params: Record<string, string>, base = meta) =>
    base + '?' + new URLSearchParams({ action: 'query', ...params, format: 'json', formatversion: '2' });
const properties = 'sitename|url|creationdate|closuredate|deletiondate';
export const directoryEvidence = (name: string) =>
    api({ list: 'wikidiscover', wdwikis: name, wdstate: 'all', wdprop: properties });
export const configEvidence = (names: string[]) =>
    api({ list: 'wikiconfig', wcfwikis: names.join('|'), wcfprop: 'extensions' });
export const siteEvidence = (site: string) =>
    api({ meta: 'siteinfo', siprop: 'general|namespaces|extensions' }, site + '/w/api.php');

// One queue across the farm, not a separate rate budget for every subdomain.
export function farmFetch(): typeof fetch {
    let next = 0;
    return metadata429Get(async (url, init) => {
        if (Date.now() < next) await new Promise(resolve => setTimeout(resolve, next - Date.now()));
        next = Date.now() + 1250;
        return publicSnapshotFetch(url, init);
    }, Date.now() + 75 * 60_000);
}

async function query(get: typeof fetch, url: string) {
    const response = await get(url, { redirect: 'error', headers: { 'User-Agent': ua } });
    if (response.status === 429) throw new RateLimited();
    if (response.status !== 200) throw new Error('HTTP ' + response.status);
    const body = await response.json().catch(() => { throw new Error('Non-JSON Miraheze response'); });
    if (body?.batchcomplete !== true || body.continue || body.error || body.errors || body.warnings || !body.query)
        throw new Error('Incomplete Miraheze API response');
    return body.query;
}
class RateLimited extends Error {
    constructor() { super('Miraheze HTTP 429 backoff exhausted'); }
}

export function parseDirectory(data: { count: number; wikis?: Record<string, Wiki> }, limit: number) {
    const entries = Object.entries(data?.wikis ?? {});
    if (data?.count !== entries.length || entries.length > limit ||
        entries.some(([name, w]) => !/^[a-z0-9_-]+$/.test(name) || w?.dbname !== name ||
            typeof w.url !== 'string' || typeof w.sitename !== 'string' ||
            (w.public === true) === (w.private === true))) throw new Error('Malformed WikiDiscover page');
    return entries.map(([, wiki]) => wiki);
}

export async function readDirectory(get: typeof fetch, pageSize = 500) {
    const entries = new Map<string, Wiki>();
    // WikiDiscover applies SQL LIMIT before testing count > limit. Full pages
    // therefore return batchcomplete without a continuation token.
    for (;;) {
        const url = api({ list: 'wikidiscover', wdlimit: String(pageSize), wdoffset: String(entries.size),
            wdstate: 'all', wdprop: properties });
        const rows = parseDirectory((await query(get, url)).wikidiscover, pageSize);
        for (const row of rows) {
            if (entries.has(row.dbname)) throw new Error('Overlapping WikiDiscover pages; retry');
            entries.set(row.dbname, row);
        }
        if (!entries.size || entries.size > 100_000) throw new Error('Unexpected WikiDiscover size');
        if (rows.length < pageSize) return [...entries.values()];
    }
}

export function eligible(w: Wiki) {
    return w.public === true && !w.private && !w.closed && !w.deleted && !w.locked &&
        (w.active === true || w.inactive === true || w.inactive === 'exempt');
}

export async function readRepositories(get: typeof fetch, wikis: Wiki[]) {
    const enabled = new Set<string>();
    const names = wikis.filter(eligible).map(w => w.dbname);
    for (let i = 0; i < names.length; i += 50) {
        const batch = names.slice(i, i + 50);
        const rows = (await query(get, configEvidence(batch))).wikiconfig;
        const pending = new Set(batch);
        if (!Array.isArray(rows)) throw new Error('Missing ManageWiki configuration');
        for (const row of rows) {
            if (!pending.delete(row?.name) || row.private !== false || row.closed !== false ||
                !Array.isArray(row.extensions) || row.extensions.some((e: unknown) => typeof e !== 'string'))
                throw new Error('Unexpected ManageWiki configuration; retry');
            if (row.extensions.includes('wikibaserepository')) enabled.add(row.name);
        }
        if (pending.size) throw new Error('Incomplete ManageWiki batch');
    }
    return enabled;
}

export async function confirmSource(get: typeof fetch, wiki: Wiki) {
    const rows = parseDirectory((await query(get, directoryEvidence(wiki.dbname))).wikidiscover, 1);
    const current = rows[0];
    return current?.dbname === wiki.dbname && current.url === wiki.url &&
        current.sitename === wiki.sitename && current.creationdate === wiki.creationdate &&
        (await readRepositories(get, rows)).has(wiki.dbname);
}

// The extension alone is not enough: some installations expose no local
// repository. Namespace labels such as "Property" also occur on unrelated wikis.
export async function verifySite(get: typeof fetch, wiki: Wiki, site: string) {
    try {
        const { general: g, namespaces, extensions } = await query(get, siteEvidence(site));
        if (g?.server !== site || g.wikiid !== wiki.dbname || g.sitename !== wiki.sitename || g.scriptpath !== '/w' ||
            typeof g.base !== 'string' || new URL(g.base).origin !== site) return 'identity-mismatch';
        if (g.readonly) return 'read-only';
        if (!Array.isArray(extensions) || !extensions.some(e => e?.name === 'WikibaseRepository') ||
            !Object.values(namespaces ?? {}).some(ns => ns && typeof ns === 'object' &&
                'id' in ns && Number.isSafeInteger(ns.id) && Number(ns.id) >= 0 &&
                'defaultcontentmodel' in ns && (ns.defaultcontentmodel === 'wikibase-item' || ns.defaultcontentmodel === 'wikibase-property')))
            return 'no-local-repository';
        return 'verified';
    } catch (error) {
        if (error instanceof RateLimited) throw error;
        return error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? 'unverified-' + error.message.slice(5) : 'unverified';
    }
}
