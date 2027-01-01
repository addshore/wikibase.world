import { planMetadataImport, knownIds, type Inputs } from './metadata-import.js';
import { MetadataReadError } from './sources/metadata.js';
import { sameMainPageUrl, validCloudMainPage, MetadataSiteRateLimit } from './metadata-verify.js';
import { Metadata429Backoff } from './metadata-429-backoff.js';
import { describeWriteError, MetadataWriteDiagnosticError } from './metadata-write-diagnostics.js';
import type { World } from './sources/metadata-registry.js';

export type Pair = { item: string; id: string };
export interface ImportOptions { pairs: Pair[]; limit: number | 'all'; write: boolean }
export function parseImportArgs(args: string[]): ImportOptions {
    if (args.some(a => a !== '--write' && !a.startsWith('--pairs=') && !a.startsWith('--limit=')) ||
        new Set(args.map(a => a.split('=')[0])).size !== args.length) throw new MetadataReadError('Invalid Metadata import arguments');
    const raw = args.find(a => a.startsWith('--pairs='))?.slice(8) ?? '';
    if (args.includes('--pairs=')) throw new MetadataReadError('Omit --pairs for automatic selection');
    const pairs = raw ? raw.split(',').map(p => {
        if (!/^Q[1-9]\d*:[1-9]\d*$/.test(p) || !Number.isSafeInteger(Number(p.split(':')[1]))) throw new MetadataReadError('Pairs must use Q123:456 format');
        const [item, id] = p.split(':');
        return { item, id };
    }) : [];
    const limitArg = args.find(a => a.startsWith('--limit='))?.slice(8);
    const limit = limitArg === undefined || limitArg === 'all' ? 'all' : Number(limitArg);
    const write = args.includes('--write');
    if ((limit !== 'all' && (!/^[1-9]\d*$/.test(limitArg!) || !Number.isSafeInteger(limit) || pairs.length > limit)) ||
        (write && !pairs.length && limitArg === undefined) || new Set(pairs.map(p => p.item)).size !== pairs.length ||
        new Set(pairs.map(p => p.id)).size !== pairs.length) throw new MetadataReadError('Use unique reviewed pairs or an explicit positive limit (or all) for automatic writes');
    return { pairs, limit, write };
}
type Plan = ReturnType<typeof planMetadataImport>['results'][number];
type MetadataResult = Awaited<ReturnType<typeof import('./sources/metadata.js').loadMetadata>>;
interface Dependencies {
    world: (phase: 'initial' | 'pre-write-recheck') => Promise<World[]>;
    cloud: () => Promise<Inputs['cloud']>;
    metadata: (ids: string[]) => Promise<MetadataResult>;
    verify: (url: string) => Promise<string | undefined>;
    // Return false only for a confirmed changed revision, not a failing request.
    current?: (pair: Pair, revision: number) => Promise<boolean>;
    write?: (pair: Pair, revision: number) => Promise<number>;
    confirm?: (pair: Pair, revision: number) => Promise<void>;
    // Exact uncached target and Metadata ID fetch, used only for a throttled POST.
    recheck429?: (pair: Pair) => Promise<{ world: World; metadata: MetadataResult['listed'][number] }>;
    emit: (row: Record<string, unknown>) => void;
    guard?: {
        begin(): Promise<void>;
        refresh(world: World[], confirmed: ReadonlyMap<string, number>): Promise<{ world: World[]; changed: number }>;
    };
    pause?: () => Promise<void>;
    backoff?: (ms: number) => Promise<void>;
    now?: () => number;
    progress?: (message: string) => void;
}
function samePlan(original: Plan, row: Plan | undefined) {
    return row?.outcome === 'candidate-link' && original.id === row.id && original.item === row.item &&
        original.revision === row.revision && original.cloudId === row.cloudId && original.url === row.url && original.api === row.api;
}

// Never expose arbitrary response text or URLs. Verification reasons are fixed,
// controlled codes from the caller, or an opaque unavailable/invalid result.
function failureReason(error: unknown) {
    const e = error as { name?: string; code?: string; message?: string };
    if (['AbortError', 'TimeoutError'].includes(e?.name ?? '')) return 'timeout';
    if (['EAI_AGAIN', 'ENOTFOUND'].includes(e?.code ?? '')) return 'dns-unavailable';
    if (e?.message === 'Non-public DNS address') return 'non-public-dns';
    if (e?.message === 'Redirected to a different host') return 'cross-host-redirect';
    if (e?.message === 'Unexpected API redirect') return 'api-redirect';
    if (e?.message === 'Unexpected siteinfo script path') return 'scriptpath-mismatch';
    if (e?.message === 'Unexpected Wikibase concept base URI') return 'conceptbaseuri-mismatch';
    if (e?.message === 'Missing or inconsistent advertised main page') return 'advertised-main-page-mismatch';
    if (e?.message === 'Siteinfo HTTP 429') return 'api-rate-limited';
    if (e?.message === 'Candidate API unavailable or redirected') return 'api-unavailable-or-redirected';
    if (e?.message === 'Candidate API returned no siteinfo') return 'missing-siteinfo';
    if (e?.message === 'Candidate has no confirmed Wikibase namespaces') return 'missing-wikibase-namespaces';
    if (e?.message === 'MediaWiki reports a different hostname') return 'siteinfo-host-mismatch';
    return 'verification-unavailable';
}
function safeMainPage(value: unknown): string | null {
    return typeof value === 'string' && sameMainPageUrl(value, value) ? value : null;
}
export const runBudgetMs = 5.5 * 60 * 60 * 1000;
const recoveryReserveMs = 120_000;
const waitBudget = (now: number, started: number, delay: number) =>
    Number.isFinite(delay) && delay >= 0 && now - started + delay + recoveryReserveMs < runBudgetMs;
function exactP53(w: World, id: string) {
    const claims = w.claims.P53;
    return claims?.length === 1 && claims[0].rank === 'normal' &&
        claims[0].mainsnak.snaktype === 'value' && claims[0].mainsnak.datatype === 'external-id' &&
        claims[0].mainsnak.datavalue?.value === id;
}
/** Retry only siteinfo throttling during recovery, before refreshing
 * the registry and exact target so cooldowns do not age the proof. */
async function reverifyRateLimitedSite(deps: Dependencies, row: Plan, pair: Pair,
    diagnostic: Record<string, string | number>, canWait: (ms: number) => boolean,
    progress: (message: string) => void): Promise<string | undefined> {
    const cooldown = new Metadata429Backoff();
    for (let siteRetry = 0; ; siteRetry++) {
        try { return await deps.verify(row.url!); }
        catch (siteError) {
            if (!(siteError instanceof MetadataSiteRateLimit) || !deps.backoff) throw siteError;
            const siteDelay = cooldown.next(siteError.retryAfterMs);
            if (siteDelay === undefined || !canWait(siteDelay)) {
                throw new MetadataWriteDiagnosticError({ ...diagnostic, classification: 'site-rate-limit-exhausted-or-budget' });
            }
            deps.emit({ action: 'retry-site-rate-limited', ...pair, cooldownSeconds: siteDelay / 1000, attempt: siteRetry + 1 });
            progress('Site check rate limited for ' + pair.item + ':' + pair.id + '; cooling down ' + siteDelay / 1000 + 's');
            await deps.backoff!(siteDelay);
            if (!canWait(0)) throw new MetadataWriteDiagnosticError({ classification: 'time-budget' });
        }
    }
}

/** A fresh proof permits exactly one next attempt or confirms an already
 * present exact link. Any mismatch is an uncertain write, never a retry. */
async function recoverRateLimitedLink(deps: Dependencies, row: Plan, pair: Pair,
    diagnostic: Record<string, string | number>, currentWorld: World[], currentMetadata: MetadataResult,
    cloud: Inputs['cloud'], confirmed: ReadonlyMap<string, number>, canWait: (ms: number) => boolean,
    progress: (message: string) => void) {
    const newPage = await reverifyRateLimitedSite(deps, row, pair, diagnostic, canWait, progress);
    // Refresh global collision guards and explicitly
    // reread the target, not just the change feed.
    const update = await deps.guard!.refresh(currentWorld, confirmed);
    const fresh = await deps.recheck429!(pair);
    const world = [...update.world.filter(w => w.id !== pair.item), fresh.world];
    const hasLink = exactP53(fresh.world, pair.id);
    if (fresh.world.id !== pair.item || fresh.metadata.id !== pair.id ||
        !Number.isSafeInteger(fresh.world.lastrevid) || fresh.world.lastrevid < row.revision! ||
        (fresh.world.claims.P53?.length && !hasLink) ||
        (!hasLink && fresh.world.lastrevid !== row.revision!) ||
        (hasLink && fresh.world.lastrevid <= row.revision!)) {
        throw new MetadataWriteDiagnosticError({ ...diagnostic, classification: 'retry-target-conflict' });
    }
    // If this link was saved despite the response,
    // remove just its exact claim in a temporary
    // model so the same collision/identity checks
    // run before confirming it. Never edit that model.
    const checkWorld = hasLink ? world.map(w => w.id === pair.item ?
        { ...w, claims: { ...w.claims, P53: [] } } : w) : world;
    const metadata = { ...currentMetadata,
        listed: currentMetadata.listed.map(m => m.id === pair.id ? fresh.metadata : m),
        extra: currentMetadata.extra.map(m => m.id === pair.id ? fresh.metadata : m) };
    const replan = planMetadataImport({ world: checkWorld, cloud, metadata });
    const matching = replan.results.find(r => r.id === row.id);
    if (!samePlan({ ...row, revision: fresh.world.lastrevid }, matching)) {
        throw new MetadataWriteDiagnosticError({ ...diagnostic, classification: 'retry-identity-conflict' });
    }
    if (!validCloudMainPage(newPage, row.url!) ||
        !validCloudMainPage(fresh.world.claims.P49[0].mainsnak.datavalue?.value, row.url!)) {
        throw new MetadataWriteDiagnosticError({ ...diagnostic, classification: 'retry-site-verification-failed' });
    }
    return { world, metadata, recoveredRevision: hasLink ? fresh.world.lastrevid : undefined };
}

export async function runMetadataImport(options: ImportOptions, deps: Dependencies) {
    const now = deps.now ?? Date.now;
    const started = now();
    const progress = deps.progress ?? (() => {});
    progress('Reading complete registry, Cloud and Metadata directories');
    const world = await deps.world('initial');
    const cloud = await deps.cloud();
    const metadata = await deps.metadata(knownIds(world));
    const report = planMetadataImport({ world, cloud, metadata });
    deps.emit({ action: 'summary', observedAt: new Date().toISOString(), ...report.summary });
    for (const row of report.results) deps.emit({ action: row.outcome, ...row });
    for (const issue of report.issues) deps.emit({ action: 'review-unresolved', ...issue });
    const candidates = report.results.filter(row => row.outcome === 'candidate-link');
    let selected = options.pairs.length ? options.pairs.flatMap(pair => {
        const row = candidates.find(r => r.id === pair.id && r.item === pair.item);
        if (!row) deps.emit({ action: 'review-ineligible-pair', ...pair, reason: 'not-an-unambiguous-missing-link' });
        return row ? [row] : [];
    }) : options.limit === 'all' ? candidates : candidates.slice(0, options.limit);
    if (!options.pairs.length && selected.length < candidates.length) deps.emit({ action: 'deferred', count: candidates.length - selected.length, reason: 'limit' });
    progress('Selected ' + selected.length + ' candidate links');
    let currentWorld = world;
    let currentMetadata = metadata;
    if (options.write && selected.length) {
        if (!deps.write || !deps.confirm || !deps.current || !deps.guard) throw new MetadataReadError('Missing guarded writer');
        // Fresh complete datasets before writes. No per-candidate directory lookup
        // and no double site scrape: each candidate must agree with both plans.
        progress('Re-reading complete World and Metadata directories before edits');
        await deps.guard.begin();
        currentWorld = await deps.world('pre-write-recheck');
        currentMetadata = await deps.metadata(knownIds(currentWorld));
        const refreshed = planMetadataImport({ world: currentWorld, cloud, metadata: currentMetadata });
        selected = selected.filter(row => {
            if (samePlan(row, refreshed.results.find(r => r.id === row.id))) return true;
            deps.emit({ ...row, action: 'review-registry-changed', reason: 'identity-or-revision-changed' });
            return false;
        });
    }
    let byItem = new Map(currentWorld.map(w => [w.id, w]));
    let eligible = new Map(selected.map(row => [row.id, row]));
    const confirmed = new Map<string, number>();
    let consecutiveUnavailable = 0;
    let checked = 0;
    let linked = 0;
    let held = 0;
    let incomplete: string | undefined;
    for (const row of selected) {
        // Leave at least 30 minutes of the Actions six-hour deadline for orderly
        // termination and artifact upload. Do not start another write after it.
        if (incomplete || now() - started >= runBudgetMs || consecutiveUnavailable >= 12) {
            const reason = incomplete ?? (consecutiveUnavailable >= 12 ? 'consecutive-site-unavailability' : 'time-budget');
            incomplete = reason;
            deps.emit({ action: 'deferred', count: selected.length - checked, reason });
            progress('Stopping safely: ' + reason);
            break;
        }
        if (options.write && deps.guard && checked % 100 === 0) {
            const update = await deps.guard.refresh(currentWorld, confirmed);
            currentWorld = update.world;
            byItem = new Map(currentWorld.map(w => [w.id, w]));
            const refreshed = planMetadataImport({ world: currentWorld, cloud, metadata: currentMetadata });
            eligible = new Map(refreshed.results.map(row => [row.id, row]));
            deps.emit({ action: 'registry-guard', checked, changedItems: update.changed });
        }
        checked++;
        if (options.write && !samePlan(row, eligible.get(row.id))) {
            held++;
            deps.emit({ ...row, action: 'review-registry-changed', reason: 'changed-since-preflight' });
            continue;
        }
        await deps.pause?.();
        let page: string | undefined;
        try {
            page = options.write
                ? await reverifyRateLimitedSite(deps, row, { item: row.item!, id: row.id }, {}, ms => waitBudget(now(), started, ms), progress)
                : await deps.verify(row.url!);
        }
        catch (error) {
            if (options.write && error instanceof MetadataWriteDiagnosticError && error.diagnostic.classification === 'site-rate-limit-exhausted-or-budget') {
                incomplete = 'site-rate-limit-exhausted-or-budget';
                held++;
                deps.emit({ ...row, action: 'review-verification-failed', reason: incomplete });
                continue;
            }
            const reason = failureReason(error);
            if (['timeout', 'dns-unavailable', 'verification-unavailable', 'api-unavailable-or-redirected', 'api-rate-limited'].includes(reason)) consecutiveUnavailable++;
            else consecutiveUnavailable = 0;
            held++;
            deps.emit({ ...row, action: 'review-verification-failed', reason });
            if (error instanceof MetadataSiteRateLimit) {
                if (error.delayMs > 120_000) incomplete = 'site-retry-after-exceeds-two-minutes';
                else await deps.backoff?.(error.delayMs);
            } else if (consecutiveUnavailable >= 3) await deps.backoff?.(5_000);
            if (checked % 25 === 0) progress('Checked ' + checked + '/' + selected.length + '; linked ' + linked + '; held ' + held);
            continue;
        }
        consecutiveUnavailable = 0;
        const w = byItem.get(row.item!)!;
        const recorded = w.claims.P49[0].mainsnak.datavalue?.value;
        if (!validCloudMainPage(page, row.url!) || !validCloudMainPage(recorded, row.url!)) {
            held++;
            deps.emit({ ...row, action: 'review-verification-failed', reason: 'invalid-main-page-identity',
                recordedMainPage: safeMainPage(recorded), observedMainPage: safeMainPage(page) });
        } else {
            if (!sameMainPageUrl(page, recorded)) {
                deps.emit({ ...row, action: 'stale-main-page', reason: 'same-origin-advertised-title-changed',
                    recordedMainPage: recorded, observedMainPage: page });
            }
            deps.emit({ ...row, action: 'verified-link', verifiedMainPage: page });
            if (options.write) {
                const pair = { item: row.item!, id: row.id };
                let stage = 'pre-write-revision-check';
                let revision: number | undefined;
                try {
                    // Keep normal pacing in the existing per-site pause; no
                    // persistent penalty after a throttle has cleared.
                    if (!waitBudget(now(), started, 0)) throw new MetadataWriteDiagnosticError({ classification: 'time-budget' });
                    if (!await deps.current!(pair, row.revision!)) {
                        held++;
                        deps.emit({ ...pair, action: 'review-registry-changed', reason: 'target-revision-changed' });
                    } else {
                        let recovered = false;
                        const cooldown = new Metadata429Backoff();
                        for (let retry = 0; ; retry++) {
                            if (!waitBudget(now(), started, 0)) throw new MetadataWriteDiagnosticError({ classification: 'time-budget' });
                            deps.emit({ action: 'attempting-link', ...pair, baseRevision: row.revision, attempt: retry + 1 });
                            stage = 'write-request';
                            try {
                                revision = await deps.write!(pair, row.revision!);
                                deps.emit({ action: 'write-reported', ...pair, revision });
                                break;
                            } catch (error) {
                                const diagnostic = describeWriteError(error);
                                // Distinguish observed HTTP 429 on wbeditentity
                                // from synthetic library status and auth errors.
                                if (diagnostic.httpStatus !== 429 || diagnostic.requestAction !== 'wbeditentity' ||
                                    !deps.recheck429 || !deps.backoff) throw error;
                                const delay = cooldown.next(typeof diagnostic.retryAfterSeconds === 'number' ? diagnostic.retryAfterSeconds * 1000 : 0);
                                if (delay === undefined || !waitBudget(now(), started, delay)) throw new MetadataWriteDiagnosticError({
                                    ...diagnostic, classification: 'write-rate-limit-exhausted-or-budget' });
                                deps.emit({ action: 'write-rate-limited', ...pair, baseRevision: row.revision, attempt: retry + 1,
                                    ...diagnostic, cooldownSeconds: delay / 1000 });
                                progress('Write rate limited for ' + pair.item + ':' + pair.id + '; cooling down ' + delay / 1000 + 's before fresh identity checks');
                                stage = 'write-rate-limit-recheck';
                                await deps.backoff(delay);
                                if (!waitBudget(now(), started, 0)) throw new MetadataWriteDiagnosticError({ classification: 'time-budget' });
                                const recovery = await recoverRateLimitedLink(deps, row, pair, diagnostic,
                                    currentWorld, currentMetadata, cloud, confirmed,
                                    ms => waitBudget(now(), started, ms), progress);
                                currentWorld = recovery.world;
                                currentMetadata = recovery.metadata;
                                byItem = new Map(currentWorld.map(w => [w.id, w]));
                                eligible = new Map(planMetadataImport({ world: currentWorld, cloud, metadata: currentMetadata }).results.map(r => [r.id,r]));
                                if (recovery.recoveredRevision !== undefined) {
                                    revision = recovery.recoveredRevision;
                                    recovered = true;
                                    deps.emit({ action: 'write-recovered', ...pair, revision, reason: 'exact-link-found-after-429' });
                                    break;
                                }
                                // Check again immediately before the next POST;
                                // never send a second POST on an inconclusive read.
                                if (!waitBudget(now(), started, 0) || !await deps.current!(pair, row.revision!)) {
                                    throw new MetadataWriteDiagnosticError({ ...diagnostic, classification: 'retry-revision-conflict-or-time-budget' });
                                }
                            }
                        }
                        stage = 'readback-confirmation';
                        await deps.confirm!(pair, revision!);
                        deps.emit({ action: 'linked', ...pair, revision, ...(recovered && { recovered: true }) });
                        confirmed.set(pair.item, revision!);
                        linked++;
                    }
                } catch (error) {
                    const diagnostic = describeWriteError(error);
                    const nextStep = stage === 'pre-write-revision-check' ? 'No write attempted for this pair; inspect artifact and rerun' :
                        'Write may have succeeded; inspect item history and current P53 before rerunning. No further writes attempted; automatic retry is restricted to proven safe HTTP 429 recovery.';
                    const failure = { action: 'write-failed', ...pair, stage, baseRevision: row.revision,
                        ...(revision !== undefined && { reportedRevision: revision }), ...diagnostic,
                        selected: selected.length, checked, linked, held, unprocessed: selected.length - checked, nextStep };
                    deps.emit(failure);
                    progress('Metadata import stopped: ' + JSON.stringify(failure));
                    deps.emit({ action: 'run-incomplete', reason: 'write-failed', selected: selected.length,
                        checked, linked, held, unprocessed: selected.length - checked, elapsedMs: now() - started });
                    throw new MetadataReadError('Metadata import incomplete: write failure; inspect artifact and item history before rerunning');
                }
            }
        }
        if (checked % 25 === 0) progress('Checked ' + checked + '/' + selected.length + '; linked ' + linked + '; held ' + held);
    }
    deps.emit({ action: incomplete ? 'run-incomplete' : 'run-complete', ...(incomplete && { reason: incomplete }), selected: selected.length, checked, linked, held, elapsedMs: now() - started });
    progress('Completed ' + checked + '/' + selected.length + '; linked ' + linked + '; held ' + held);
    if (incomplete) throw new MetadataReadError('Metadata import incomplete: ' + incomplete + '; inspect artifact and rerun');
}
