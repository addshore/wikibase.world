import { MetadataReadError } from './metadata.js';
export const numeric = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
import { discoverItemIds } from '../../snapshot.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { createWikibaseCloudSource } from './cloud.js';

const api = new URL('https://wikibase.world/w/api.php');
const ua = 'WikibaseWorld-Addbot-MetadataImport/1.0 (https://github.com/addshore/wikibase.world)';
export type World = { id: string; lastrevid: number; aliases?: string[]; claims: Record<string, {
    rank: string; mainsnak: { snaktype: string; datatype: string; datavalue?: { value: string | { id: string } } };
}[]> };
class RegistryReadError extends Error {}

// Error names and numeric status are the only service-controlled information
// allowed into diagnostics. Log our own phase and validated numeric IDs.
function failure(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') return 'request timed out or aborted';
    return 'request or response validation failed';
}

async function readResponse(url: URL, get: typeof fetch, phase: string) {
    let response: Response;
    try {
        response = await get(url, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(90_000), redirect: 'error' });
    } catch (error) {
        throw new RegistryReadError(phase + ': ' + failure(error));
    }
    if (response.status !== 200) throw new RegistryReadError(phase + ': HTTP ' + response.status);
    if (response.url && new URL(response.url).origin !== url.origin) throw new RegistryReadError(phase + ': unexpected origin');
    try { return await response.json(); }
    catch { throw new RegistryReadError(phase + ': invalid JSON'); }
}

export async function readWorld(get = createCloudRegistryFetch({
    origin: api.origin, fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
})('initial')) {
    let phase = 'World namespace lookup';
    let page = 0;
    let ids: string[];
    try {
        ids = await discoverItemIds(api, async (input, init) => {
            const url = new URL(String(input));
            if (url.searchParams.get('list') === 'allpages') phase = 'World allpages page ' + ++page;
            const response = await get(input, init);
            if (response.status !== 200) throw new RegistryReadError(phase + ': HTTP ' + response.status);
            return response;
        }, { retryTransient: false });
    } catch (error) {
        if (error instanceof RegistryReadError) throw error;
        throw new RegistryReadError(phase + ': ' + failure(error));
    }
    if (!ids.length) throw new RegistryReadError(phase + ': empty registry');
    const world: World[] = [];
    for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        const url = new URL(api);
        url.search = new URLSearchParams({ action: 'wbgetentities', ids: batch.join('|'), redirects: 'no',
            props: 'info|claims|aliases', format: 'json', formatversion: '2' }).toString();
        phase = 'World entity batch ' + (i / 50 + 1) + ' (IDs ' + batch.join(', ') + ')';
        const payload = await readResponse(url, get, phase);
        for (const id of batch) {
            const entity = payload?.entities?.[id];
            if (payload?.error || entity?.id !== id || entity.type !== 'item' || !entity.claims || typeof entity.claims !== 'object' ||
                (Array.isArray(entity.claims) && entity.claims.length !== 0) ||
                !Number.isSafeInteger(entity.lastrevid) || entity.lastrevid < 1) throw new RegistryReadError(phase + ': invalid or incomplete entity ' + id);
            world.push({ id, lastrevid: entity.lastrevid, aliases: Object.values(entity.aliases ?? {}).flatMap(a => Array.isArray(a) ? a.map(v => v?.value).filter(v => typeof v === 'string') : []), claims: Object.fromEntries(
                ['P1', 'P2', 'P3', 'P13', 'P49', 'P53', 'P54'].filter(p => entity.claims[p]).map(p => [p, entity.claims[p]])) });
        }
    }
    return world;
}

export async function readCloud(get: typeof fetch = fetch) {
    let page = '1';
    try {
        const sites = await createWikibaseCloudSource({ fetch: async (url, init) => {
            const candidate = new URL(String(url)).searchParams.get('page') ?? '';
            page = numeric(candidate) ? candidate : 'unknown';
            const response = await get(url, { ...init, redirect: 'error' });
            if (response.status !== 200) throw new RegistryReadError('Cloud page ' + page + ': HTTP ' + response.status);
            return response;
        } }).discover();
        return sites.map(s => ({ id: String(s.claims?.P54), url: s.site }));
    } catch (error) {
        if (error instanceof RegistryReadError) throw error;
        throw new RegistryReadError('Cloud page ' + page + ': ' + failure(error));
    }
}

export function safeImportError(error: unknown) {
    return error instanceof RegistryReadError || error instanceof MetadataReadError ? error.message : 'Metadata import failed: invalid data or unexpected error';
}
