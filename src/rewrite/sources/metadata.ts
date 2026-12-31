import { Metadata429Backoff } from '../metadata-429-backoff.js';
const graphql = 'https://wikibase-metadata.wmcloud.org/graphql';
const ua = 'WikibaseWorld-Addbot-Metadata/1.0 (https://github.com/addshore/wikibase.world)';
const fields = 'id wikibaseType urls{baseUrl actionApi}';
export type Metadata = { id: string; wikibaseType: string; urls: { baseUrl: string | null; actionApi: string | null } };
const numeric = (id: unknown): id is string =>
    typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

export class MetadataReadError extends Error {}

// Error names and numeric status are the only service-controlled information
// allowed into diagnostics. Log our own phase and validated numeric IDs.
function failure(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') return 'request timed out or aborted';
    return 'request or response validation failed';
}

const batchSize = 3;
const backoff = [5_000, 15_000, 30_000];
type Sleep = (ms: number) => Promise<void>;

function retryDelay(response: Response, attempt: number, phase: string) {
    const header = response.headers.get('Retry-After');
    const delay = header === null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (delay > 120_000) throw new MetadataReadError(phase + ': Retry-After exceeds two minutes');
    return Math.max(backoff[attempt], delay || 0);
}

function reader(get: typeof fetch, sleep: Sleep, writeDeadline?: number) {
    let started = false;
    return async (query: string, phase: string) => {
        const url = new URL(graphql);
        url.searchParams.set('query', query);
        if (started) await sleep(2_000);
        started = true;
        const throttled = new Metadata429Backoff();
        let otherAttempts = 0;
        for (;;) {
            let response: Response;
            try {
                response = await get(url, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(30_000), redirect: 'error' });
            } catch (error) {
                throw new MetadataReadError(phase + ': ' + failure(error));
            }
            if (response.url && new URL(response.url).origin !== url.origin) throw new MetadataReadError(phase + ': unexpected origin');
            let reason = 'HTTP ' + response.status;
            if (response.status === 200) {
                let result;
                try { result = await response.json(); }
                catch { throw new MetadataReadError(phase + ': invalid JSON'); }
                const errors = result?.errors ?? [];
                if (Array.isArray(errors) && !errors.length && result?.data) return result.data;
                // An overloaded resolver may still return HTTP 200 and partial data.
                // Discard the whole response; retry only recognised capacity errors.
                if (!Array.isArray(errors) || !errors.length || !errors.every(e =>
                    typeof e?.message === 'string' && /too many clients already|remaining connection slots are reserved/i.test(e.message))) {
                    throw new MetadataReadError(phase + ': incomplete GraphQL response');
                }
                reason = 'GraphQL connection overload';
            } else {
                await response.body?.cancel();
                if (![429, 502, 503, 504].includes(response.status)) throw new MetadataReadError(phase + ': ' + reason);
            }
            if (writeDeadline !== undefined && response.status === 429) {
                const header = response.headers.get('Retry-After');
                const retryAfter = header === null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
                const delay = throttled.next(Math.max(0, retryAfter || 0));
                if (delay === undefined || Date.now() + delay >= writeDeadline) throw new MetadataReadError(phase + ': HTTP 429 retry budget exhausted');
                await sleep(delay);
                continue;
            }
            if (otherAttempts >= backoff.length) throw new MetadataReadError(phase + ': ' + reason + ' after ' + (otherAttempts + 1) + ' attempts');
            await sleep(retryDelay(response, otherAttempts++, phase));
        }
    };
}

function valid(row: Metadata) {
    return numeric(row?.id) && typeof row.wikibaseType === 'string' && row.urls &&
        [row.urls.baseUrl, row.urls.actionApi].every(v => v === null || typeof v === 'string');
}

/** Read the directory once, then resolve known IDs omitted from that filtered view.
 * Unresolved includes invalid IDs and explicit nulls, not failed requests or proof of deletion. */
export async function loadMetadata(ids: string[], get: typeof fetch = fetch, sleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), writeDeadline?: number) {
    const query = reader(get, sleep, writeDeadline);
    const listing = (await query('query Q{wikibaseList(pageNumber:1,pageSize:-1,wikibaseFilter:{ignoreReuse:true}){meta{totalCount}data{' + fields + '}}}', 'Metadata list')).wikibaseList;
    const listed: Metadata[] = listing?.data;
    if (!Array.isArray(listed) || !listed.length || listed.length !== listing.meta?.totalCount ||
        !listed.every(valid) || new Set(listed.map(x => x.id)).size !== listed.length) throw new MetadataReadError('Metadata list: invalid or incomplete listing');
    // The list still filters records. Resolve only known, well-formed IDs omitted from it.
    const seen = new Set(listed.map(x => x.id));
    const missing = [...new Set(ids)].filter(id => !seen.has(id));
    const { extra, unresolved } = await resolveIds(missing, query);
    return { listed, extra, unresolved };
}

export async function resolveMetadataIds(ids: string[], get: typeof fetch = fetch, sleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), writeDeadline?: number) {
    const result = await resolveIds([...new Set(ids)], reader(get, sleep, writeDeadline));
    if (result.unresolved.length) throw new MetadataReadError('Metadata recheck: unresolved direct IDs');
    return result.extra;
}

async function resolveIds(missing: string[], query: ReturnType<typeof reader>) {
    const extra: Metadata[] = [];
    const unresolved: string[] = missing.filter(id => !numeric(id));
    const direct = missing.filter(numeric);
    for (let i = 0; i < direct.length; i += batchSize) {
        const batch = direct.slice(i, i + batchSize);
        const phase = 'Metadata direct batch ' + (i / batchSize + 1) + ' (IDs ' + batch.join(', ') + ')';
        const data = await query('query Q{' + batch.map(id => 'v' + id + ':wikibase(wikibaseId:' + id + '){' + fields + '}').join(' ') + '}', phase);
        for (const id of batch) {
            const row = data['v' + id];
            if (row === null) { unresolved.push(id); continue; }
            if (!valid(row) || row.id !== id) throw new MetadataReadError(phase + ': invalid lookup for ' + id);
            extra.push(row);
        }
    }
    return { extra, unresolved };
}
