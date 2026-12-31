import { verifyCloudCandidate } from './cloud-import.js';
import { publicSnapshotFetch } from '../snapshot-network.js';

/** MediaWiki may quote title punctuation differently in articlepath and base.
 * Compare decoded path text on the exact same origin, without collapsing
 * encoded separators, fragments, query strings or credentials. */
export function sameMainPageUrl(a: string, b: unknown): boolean {
    if (typeof b !== 'string') return false;
    try {
        const x = new URL(a), y = new URL(b);
        if (x.origin !== y.origin || x.protocol !== 'https:' || x.search || y.search || x.hash || y.hash ||
            x.username || y.username || x.password || y.password || !x.pathname.startsWith('/wiki/') || !y.pathname.startsWith('/wiki/')) return false;
        if (x.pathname === y.pathname) return true;
        if (/%(?:2f|5c)/i.test(x.pathname) || /%(?:2f|5c)/i.test(y.pathname)) return false;
        return decodeURIComponent(x.pathname) === decodeURIComponent(y.pathname);
    } catch { return false; }
}

export class MetadataSiteRateLimit extends Error {
    constructor(readonly delayMs: number) { super('Siteinfo HTTP 429'); }
}
function retryAfter(response: Response) {
    const h = response.headers.get('Retry-After');
    const delay = h === null ? 0 : /^\d+$/.test(h) ? Number(h) * 1000 : Date.parse(h) - Date.now();
    return Math.max(15_000, delay || 0);
}

/** A canonical Cloud API, fetched once through the hardened public transport.
 * Reject API redirects (including same-host redirects). When siteinfo supplies
 * a path / concept URI they must agree with the Cloud URL; mainpage is the
 * advertised URL, not an independently followed HTML redirect. */
export async function verifyMetadataCandidate(site: string, get: typeof fetch = publicSnapshotFetch) {
    const root = new URL(site);
    if (root.protocol !== 'https:' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.wikibase\.cloud$/.test(root.hostname) ||
        root.pathname !== '/' || root.search || root.hash || root.username || root.password || root.port) throw Error('Invalid Cloud candidate URL');
    const checked = await verifyCloudCandidate({ site, source: 'Wikibase Metadata' }, async (url, init) => {
        const response = await get(url, { ...init, redirect: 'error' });
        if (response.status === 429) throw new MetadataSiteRateLimit(retryAfter(response));
        if (!response.ok) return response;
        const json = await response.clone().json();
        const general = json?.query?.general;
        if (!general || json?.error) throw Error('Candidate API returned no siteinfo');
        try {
            const server = new URL(general.server, root);
            if (typeof general.server !== 'string' || server.origin !== root.origin || server.pathname !== '/' ||
                server.username || server.password || server.search || server.hash) throw Error('Bad server');
        } catch { throw Error('MediaWiki reports a different hostname'); }
        if (general.scriptpath !== undefined && general.scriptpath !== '/w') throw Error('Unexpected siteinfo script path');
        if (general['wikibase-conceptbaseuri'] !== undefined &&
            general['wikibase-conceptbaseuri'] !== root.origin + '/entity/') throw Error('Unexpected Wikibase concept base URI');
        if (typeof general.mainpage !== 'string' || !general.mainpage.trim() || typeof general.articlepath !== 'string' ||
            !general.articlepath.includes('$1')) throw Error('Missing or inconsistent advertised main page');
        const advertised = new URL(general.articlepath.replace('$1', encodeURIComponent(general.mainpage.replace(/ /g, '_'))), root);
        if (advertised.origin !== root.origin || !sameMainPageUrl(advertised.href, advertised.href) || (general.base !== undefined && !sameMainPageUrl(advertised.href, general.base))) throw Error('Missing or inconsistent advertised main page');
        return response;
    });
    return typeof checked.claims?.P49 === 'string' ? checked.claims.P49 : undefined;
}
