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
})('initial'), options: { includeRecordedLinks?: boolean; includeInception?: boolean } = {}) {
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
    return (await readWorldEntities(ids, get, false, options)).filter((w): w is World => w !== null);
}

/** Strict batched entity lookup. Only guard reads may accept explicit tombstones. */
export async function readWorldEntities(ids: string[], get: typeof fetch, allowMissing = false, options: { includeRecordedLinks?: boolean; includeInception?: boolean } = {}): Promise<(World | null)[]> {
    const world: (World | null)[] = [];
    for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        const url = new URL(api);
        url.search = new URLSearchParams({ action: 'wbgetentities', ids: batch.join('|'), redirects: 'no',
            props: 'info|claims|aliases', format: 'json', formatversion: '2' }).toString();
        const phase = 'World entity batch ' + (i / 50 + 1) + ' (IDs ' + batch.join(', ') + ')';
        const payload = await readResponse(url, get, phase);
        for (const id of batch) {
            const entity = payload?.entities?.[id];
            if (allowMissing && !payload?.error && entity && (entity.missing !== undefined || entity.redirect !== undefined)) {
                world.push(null);
                continue;
            }
            if (payload?.error || entity?.id !== id || entity.type !== 'item' || !entity.claims || typeof entity.claims !== 'object' ||
                (Array.isArray(entity.claims) && entity.claims.length !== 0) ||
                !Number.isSafeInteger(entity.lastrevid) || entity.lastrevid < 1) throw new RegistryReadError(phase + ': invalid or incomplete entity ' + id);
            const properties = ['P1', 'P2', 'P3', 'P13', 'P49', 'P53', 'P54'];
            if (options.includeInception) properties.push('P5');
            if (properties.some(p => entity.claims[p] !== undefined && (!Array.isArray(entity.claims[p]) ||
                entity.claims[p].some((c: World['claims'][string][number]) => !c?.mainsnak || typeof c.rank !== 'string' ||
                    typeof c.mainsnak.snaktype !== 'string' || typeof c.mainsnak.datatype !== 'string')))) {
                throw new RegistryReadError(phase + ': malformed identity claims for ' + id);
            }
            // The link workflow can inventory both halves without another API
            // pass: wbgetentities already returned every claim. Record absence
            // explicitly, but never silently erase a malformed collection.
            const linkClaims: World['claims'] = {};
            if (options.includeRecordedLinks) {
                for (const property of ['P55','P56']) {
                    const raw = entity.claims[property];
                    if (raw !== undefined && !Array.isArray(raw)) {
                        throw new RegistryReadError(phase + ': malformed relationship claims for ' + id);
                    }
                    linkClaims[property] = raw ?? [];
                }
            }
            world.push({ id, lastrevid: entity.lastrevid, aliases: Object.values(entity.aliases ?? {}).flatMap(a => Array.isArray(a) ? a.map(v => v?.value).filter(v => typeof v === 'string') : []), claims: { ...linkClaims, ...Object.fromEntries(
                properties.filter(p => entity.claims[p]).map(p => [p, entity.claims[p]])) } });
        }
    }
    return world;
}

const overlapMs = 120_000;
function timestamp(value: unknown): number {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
        throw new RegistryReadError('World recent changes: invalid server timestamp');
    }
    return Date.parse(value);
}
function dateString(ms: number) { return new Date(ms).toISOString().replace('.000Z', 'Z'); }

/** Start a cursor before the fresh registry pass. Each guard retains two
 * minutes of overlap, fully consumes continuation, and re-reads all changed
 * entities except exact revisions already confirmed by this particular run.
 * A deleted/redirected item keeps its old identities as conservative blockers. */
export function createRegistryGuard(get: typeof fetch) {
    let cursor: number | undefined;
    let started: number | undefined;
    return {
        async begin(snapshotStarted?: number) {
            const url = new URL(api);
            url.search = new URLSearchParams({ action: 'query', curtimestamp: '1', maxlag: '5', format: 'json', formatversion: '2' }).toString();
            const payload = await readResponse(url, get, 'World recent changes clock');
            if (payload?.error) throw new RegistryReadError('World recent changes clock: API error');
            const serverNow=timestamp(payload?.curtimestamp);
            if(snapshotStarted!==undefined&&(!Number.isSafeInteger(snapshotStarted)||snapshotStarted>serverNow||snapshotStarted<serverNow-14*86400000))
                throw new RegistryReadError('World recent changes guard: invalid snapshot start');
            cursor = (snapshotStarted??serverNow) - overlapMs;
            started=snapshotStarted??serverNow;
        },
        snapshotStarted(){if(started===undefined)throw new RegistryReadError('World guard not initialized');return started;},
        async refresh(world: World[], confirmed: ReadonlyMap<string, number>) {
            if (cursor === undefined) throw new RegistryReadError('World recent changes guard not initialized');
            const changed = new Set<string>();
            const seen = new Set<string>();
            let continuation: Record<string, string> = {};
            let firstTime: number | undefined;
            do {
                const url = new URL(api);
                url.search = new URLSearchParams({ action: 'query', list: 'recentchanges', rcnamespace: '120',
                    rcprop: 'title|ids|timestamp', rctype: 'edit|new|log', rcstart: dateString(cursor), rcdir: 'newer',
                    rclimit: 'max', curtimestamp: '1', maxlag: '5', format: 'json', formatversion: '2', ...continuation }).toString();
                const payload = await readResponse(url, get, 'World recent changes guard');
                if (payload?.error || !Array.isArray(payload?.query?.recentchanges)) throw new RegistryReadError('World recent changes guard: incomplete result');
                const serverTime = timestamp(payload.curtimestamp);
                if (serverTime < cursor) throw new RegistryReadError('World recent changes guard: server clock went backwards');
                if (firstTime === undefined) firstTime = serverTime;
                for (const rc of payload.query.recentchanges) {
                    const id = typeof rc.title === 'string' ? rc.title.match(/^Item:(Q[1-9]\d*)$/)?.[1] : undefined;
                    if (!id) throw new RegistryReadError('World recent changes guard: invalid or hidden item title');
                    const changedAt = timestamp(rc.timestamp);
                    if (changedAt < cursor || changedAt > serverTime) throw new RegistryReadError('World recent changes guard: unexpected change timestamp');
                    if (rc.revid !== confirmed.get(id) || !confirmed.has(id)) changed.add(id);
                }
                continuation = payload.continue ?? {};
                if (Object.keys(continuation).length) {
                    if (typeof continuation.rccontinue !== 'string' || typeof continuation.continue !== 'string' ||
                        Object.keys(continuation).some(k => !['rccontinue', 'continue'].includes(k)) ||
                        seen.has(continuation.rccontinue)) throw new RegistryReadError('World recent changes guard: invalid continuation');
                    seen.add(continuation.rccontinue);
                }
            } while (continuation.rccontinue);
            cursor = Math.max(cursor, firstTime! - overlapMs);
            const ids = [...changed];
            const rows = await readWorldEntities(ids, get, true);
            const map = new Map(world.map(w => [w.id, w]));
            for (let i = 0; i < ids.length; i++) {
                const row = rows[i];
                const old = map.get(ids[i]);
                if (row) map.set(row.id, row);
                else if (old) map.set(old.id, { ...old, lastrevid: -1 });
            }
            return { world: [...map.values()], changed: ids.length };
        },
    };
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
