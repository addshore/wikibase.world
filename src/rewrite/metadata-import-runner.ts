import { planMetadataImport, knownIds, type Inputs } from './metadata-import.js';
import { MetadataReadError } from './sources/metadata.js';
import { sameMainPageUrl, validCloudMainPage, MetadataSiteRateLimit } from './metadata-verify.js';
import { describeWriteError } from './metadata-write-diagnostics.js';
import type { World } from './sources/metadata-registry.js';

export type Pair = { item: string; id: string };
export interface ImportOptions { pairs: Pair[]; limit: number | 'all'; write: boolean }
export function parseImportArgs(args: string[]): ImportOptions {
    if (args.some(a => a !== '--write' && !a.startsWith('--pairs=') && !a.startsWith('--limit=')) ||
        new Set(args.map(a => a.split('=')[0])).size !== args.length) throw new MetadataReadError('Invalid Metadata import arguments');
    const raw = args.find(a => a.startsWith('--pairs='))?.slice(8) ?? '';
    const pairs = raw ? raw.split(',').map(p => {
        if (!/^Q[1-9]\d*:[1-9]\d*$/.test(p) || !Number.isSafeInteger(Number(p.split(':')[1]))) throw new MetadataReadError('Pairs must use Q123:456 format');
        const [item, id] = p.split(':');
        return { item, id };
    }) : [];
    const limitArg = args.find(a => a.startsWith('--limit='))?.slice(8);
    const limit = limitArg === 'all' ? 'all' : Number(limitArg ?? '10');
    const write = args.includes('--write');
    if ((limit !== 'all' && (!Number.isSafeInteger(limit) || limit < 1 || pairs.length > limit)) ||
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
const runBudgetMs = 5.5 * 60 * 60 * 1000;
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
        try { page = await deps.verify(row.url!); }
        catch (error) {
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
                    if (!await deps.current!(pair, row.revision!)) {
                        held++;
                        deps.emit({ ...pair, action: 'review-registry-changed', reason: 'target-revision-changed' });
                    } else {
                        deps.emit({ action: 'attempting-link', ...pair, baseRevision: row.revision });
                        stage = 'write-request';
                        revision = await deps.write!(pair, row.revision!);
                        deps.emit({ action: 'write-reported', ...pair, revision });
                        stage = 'readback-confirmation';
                        await deps.confirm!(pair, revision);
                        deps.emit({ action: 'linked', ...pair, revision });
                        confirmed.set(pair.item, revision);
                        linked++;
                    }
                } catch (error) {
                    const diagnostic = describeWriteError(error);
                    const nextStep = stage === 'pre-write-revision-check' ? 'No write attempted for this pair; inspect artifact and rerun' :
                        'Write may have succeeded; inspect item history and current P53 before rerunning. No automatic write retries.';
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
