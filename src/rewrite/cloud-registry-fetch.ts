import { Metadata429Backoff, metadata429Delays } from './metadata-429-backoff.js';
import type { RegistryReadPhase } from './cloud-import.js';

const MIN_INTERVAL_MS = 2_000;
const DEFAULT_BACKOFF_MS = [15_000, 30_000, 60_000];
const MAX_REQUEST_TIME_MS = 180_000;

interface CloudRegistryFetchOptions {
    origin: string;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (message: string) => void;
    backoffMs?: readonly number[];
    maxRequestTimeMs?: number;
    retryAfterFloor?: boolean;
    deadlineMs?: number;
    metadata429?: boolean;
}

/** Parse only the server's two documented forms; never print its raw header. */
function retryAfter(response: Response, now: number): { delay?: number; description: string } {
    const header = response.headers.get('Retry-After');
    if (header === null) return { description: 'Retry-After absent' };
    if (/^\d+$/.test(header)) {
        const delay = Number(header) * 1000;
        return { delay, description: Number.isFinite(delay) ? `Retry-After ${delay / 1000}s` : 'Retry-After exceeds supported wait' };
    }
    const date = Date.parse(header);
    if (Number.isFinite(date)) return { delay: Math.max(0, date - now), description: `Retry-After ${new Date(date).toUTCString()}` };
    return { description: 'Retry-After invalid' };
}

function requestLabel(url: URL): string {
    if (url.searchParams.get('action') === 'wbgetentities') {
        const ids = url.searchParams.get('ids')?.split('|') ?? [];
        if (ids.length && ids.every(id => /^Q[1-9]\d*$/.test(id))) return `entity batch ${ids[0]}–${ids.at(-1)} (${ids.length} IDs)`;
        return 'entity batch';
    }
    return url.searchParams.get('list') === 'allpages' ? 'item enumeration' : 'namespace lookup';
}

/** Share one serialized, rate-limited GET transport across both Cloud import
 * registry passes. This is not the transport for candidate verification or
 * the writer. Only HTTP 429 is retried, within a bounded deadline. */
export function createCloudRegistryFetch({
    origin,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    log = message => console.error(message),
    backoffMs = DEFAULT_BACKOFF_MS,
    maxRequestTimeMs = MAX_REQUEST_TIME_MS,
    retryAfterFloor = false,
    deadlineMs = Infinity,
    metadata429 = false,
}: CloudRegistryFetchOptions): (phase: RegistryReadPhase) => typeof fetch {
    const expectedOrigin = new URL(origin).origin;
    let nextStart = 0;
    let queue = Promise.resolve();

    return phase => (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (method.toUpperCase() !== 'GET' || init?.body != null || url.origin !== expectedOrigin ||
            url.username || url.password || !['query', 'wbgetentities'].includes(url.searchParams.get('action') ?? '')) {
            throw new Error('Cloud registry transport accepts same-origin read-only API GETs only');
        }
        const prefix = `Registry read [${phase}] ${requestLabel(url)}: HTTP 429`;
        const execute = async (): Promise<Response> => {
            const deadline = Math.min(now() + maxRequestTimeMs, deadlineMs);
            let lastResponse: Response | undefined;
            const metadataBackoff = metadata429 ? new Metadata429Backoff() : undefined;
            for (let attempt = 0; ; attempt++) {
                const pacingDelay = Math.max(0, nextStart - now());
                if (pacingDelay >= deadline - now()) {
                    if (lastResponse) {
                        log(`${prefix}; elapsed retry budget, stopping`);
                        return lastResponse;
                    }
                    throw new Error('Registry GET time budget exhausted before request');
                }
                if (pacingDelay) await sleep(pacingDelay);
                const remaining = deadline - now();
                if (remaining <= 0) {
                    if (lastResponse) {
                        log(`${prefix}; elapsed retry budget, stopping`);
                        return lastResponse;
                    }
                    throw new Error('Registry GET time budget exhausted before request');
                }
                nextStart = now() + MIN_INTERVAL_MS;
                // The Cloud registry callers supply one per-request timeout
                // signal. Use a fresh per-attempt timeout instead: the original
                // 25s/30s signal may already have expired during backoff.
                const attemptTimeout = url.searchParams.get('action') === 'wbgetentities' ? 30_000 : 25_000;
                const response = await fetchImpl(input, { ...init, signal: AbortSignal.timeout(Math.min(attemptTimeout, remaining)) });
                if (response.status !== 429 || (response.url && new URL(response.url).origin !== expectedOrigin)) return response;
                const retry = retryAfter(response, now());
                const metadataDelay = metadataBackoff?.next(retry.delay);
                if (metadataBackoff ? metadataDelay === undefined : attempt >= backoffMs.length) {
                    log(`${prefix}; ${retry.description}; retry limit reached, stopping`);
                    return response;
                }
                const delay = metadataBackoff ? metadataDelay! : Math.max(retry.delay ?? backoffMs[attempt], retryAfterFloor ? backoffMs[attempt] : 0, nextStart - now(), 0);
                if (delay >= deadline - now()) {
                    log(`${prefix}; ${retry.description}; delay exceeds remaining retry budget, stopping`);
                    return response;
                }
                log(`${prefix}; ${retry.description}; retry ${attempt + 1}/${metadataBackoff ? metadata429Delays.length : backoffMs.length} in ${Math.ceil(delay / 1000)}s`);
                lastResponse = response;
                // Discard the throttled body to release the connection before
                // the next GET; the final failure still returns its headers.
                try { await response.body?.cancel(); } catch { /* response is already unusable */ }
                if (metadataBackoff) nextStart = now() + delay; // exact 429 cooldown, ordinary reads remain paced
                if (delay) await sleep(delay);
            }
        };
        const result = queue.then(execute);
        queue = result.then(() => undefined, () => undefined);
        return result;
    };
}
