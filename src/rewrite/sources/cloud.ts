import type { WikiCandidate } from '../model.js';

interface CloudApiWiki {
    id: number;
    domain: string;
    sitename?: string | null;
}

interface CloudApiResponse {
    data?: CloudApiWiki[];
    meta?: {
        current_page?: number;
        last_page?: number;
        per_page?: number;
        total?: number;
        from?: number | null;
        to?: number | null;
    };
}

export interface WikibaseCloudSourceOptions {
    endpoint?: string;
    perPage?: number;
    fetch?: typeof globalThis.fetch;
}

function isCloudApiWiki(value: unknown): value is CloudApiWiki {
    if (!value || typeof value !== 'object') return false;
    const wiki = value as Partial<CloudApiWiki>;
    return Number.isSafeInteger(wiki.id) && (wiki.id ?? 0) > 0 &&
        typeof wiki.domain === 'string' &&
        wiki.domain.length > 0 &&
        (wiki.sitename == null || typeof wiki.sitename === 'string');
}

export function shouldUseDomainAsLabel(sitename: string): boolean {
    const name = sitename.toLowerCase();
    const ignoredNames = ['test', 'testwiki', 'wikibase', 'testing'];
    return ignoredNames.includes(name) ||
        /^\d+$/.test(name) ||
        ignoredNames.some(prefix =>
            name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)),
        );
}

export function normalizeHostname(site: string): string {
    const url = new URL(site);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid wiki URL');
    return url.hostname.toLowerCase().replace(/\.$/, '');
}

function toCandidate(wiki: CloudApiWiki): WikiCandidate {
    const site = `https://${normalizeHostname(`https://${wiki.domain}`)}`;
    if (new URL(`https://${wiki.domain}`).pathname !== '/' || /[?#@/:]/.test(wiki.domain)) throw new Error('Invalid provider domain');
    const sitename = wiki.sitename?.trim() || wiki.domain;
    const useDomain = shouldUseDomainAsLabel(sitename);

    return {
        source: 'wikibase.cloud',
        site,
        label: useDomain ? wiki.domain : sitename,
        ...(!useDomain && sitename !== wiki.domain && { aliases: [wiki.domain] }),
        claims: {
            P1: site,
            P2: 'Q8',
            P3: 'Q10',
            P13: 'Q54',
            P54: String(wiki.id),
        },
    };
}

export function createWikibaseCloudSource({
    endpoint = 'https://www.wikibase.cloud/api/wiki',
    perPage = 100,
    fetch: fetchImpl = globalThis.fetch,
}: WikibaseCloudSourceOptions = {}) {
    if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
        throw new RangeError('perPage must be a positive safe integer no greater than 100');
    }

    return {
        async discover(): Promise<WikiCandidate[]> {
            const wikis: CloudApiWiki[] = [];
            const ids = new Set<number>();
            let total: number | undefined;
            let page = 1;

            while (true) {
                const url = new URL(endpoint);
                url.searchParams.set('sort', 'pages');
                url.searchParams.set('direction', 'desc');
                url.searchParams.set('page', String(page));
                url.searchParams.set('per_page', String(perPage));

                const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'WikibaseWorld-Addbot-Cloud/1.0 (https://github.com/addshore/wikibase.world)' } });
                if (!response.ok) {
                    throw new Error(`wikibase.cloud API returned HTTP ${response.status}`);
                }

                const payload = await response.json() as CloudApiResponse;
                const meta = payload.meta;
                if (!Array.isArray(payload.data) || !payload.data.every(isCloudApiWiki) ||
                    !meta || !Number.isSafeInteger(meta.total) || meta.total! <= 0 ||
                    meta.per_page !== perPage || meta.current_page !== page ||
                    meta.last_page !== Math.ceil(meta.total! / perPage) ||
                    meta.last_page < page || meta.last_page > 1000 ||
                    (total !== undefined && total !== meta.total)) {
                    throw new Error('wikibase.cloud API returned an invalid wiki list or inconsistent pagination metadata');
                }
                total = meta.total!;
                const from = (page - 1) * perPage + 1;
                const to = Math.min(page * perPage, total);
                if (meta.from !== from || meta.to !== to || payload.data.length !== to - from + 1) {
                    throw new Error(`wikibase.cloud API page ${page} was incomplete`);
                }
                for (const wiki of payload.data) {
                    if (ids.has(wiki.id)) throw new Error(`Repeated provider ID ${wiki.id} during pagination`);
                    ids.add(wiki.id);
                }
                wikis.push(...payload.data);
                if (page >= meta.last_page) break;
                page++;
            }

            return wikis
                .sort((a, b) => b.id - a.id)
                .map(toCandidate);
        },
    };
}
