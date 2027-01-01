/** Metadata write-mode HTTP 429 policy: eight waits, never above a minute,
 * and stop after three one-minute waits even if the server requests them
 * before the scheduled final three attempts. A longer Retry-After is a
 * stop condition, not permission to retry early. */
export const metadata429Delays = [1000, 2000, 5000, 15_000, 30_000, 60_000, 60_000, 60_000] as const;
export class Metadata429Backoff {
    private attempt = 0;
    private minuteWaits = 0;

    next(retryAfterMs = 0): number | undefined {
        if (this.attempt >= metadata429Delays.length || this.minuteWaits >= 3 ||
            !Number.isFinite(retryAfterMs) || retryAfterMs > 60_000) return;
        const delay = Math.max(metadata429Delays[this.attempt++], retryAfterMs);
        if (delay === 60_000) this.minuteWaits++;
        return delay;
    }
}

/** For Metadata write-mode GETs not using the registry transport (e.g.
 * the Cloud directory). Return the last 429 unchanged when exhausted. */
export function metadata429Get(get: typeof fetch, deadline: number,
    sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): typeof fetch {
    return async (input, init) => {
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (method.toUpperCase() !== 'GET') throw new Error('Metadata rate-limit recovery accepts GET only');
        const backoff = new Metadata429Backoff();
        for (;;) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error('Metadata GET deadline reached');
            const response = await get(input, { ...init, signal: AbortSignal.timeout(Math.min(30_000, remaining)) });
            if (response.status !== 429) return response;
            const header = response.headers.get('Retry-After');
            const retryAfter = header === null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
            const delay = backoff.next(Math.max(0, retryAfter || 0));
            if (delay === undefined || Date.now() + delay >= deadline) return response;
            try { await response.body?.cancel(); } catch { /* response will be discarded */ }
            await sleep(delay);
        }
    };
}
