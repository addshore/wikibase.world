import { planMetadataImport, knownIds, type Inputs } from './metadata-import.js';
import { MetadataReadError, type Metadata } from './sources/metadata.js';
import type { World } from './sources/metadata-registry.js';

export type Pair = { item: string; id: string };
export interface ImportOptions { pairs: Pair[]; limit: number; write: boolean }
export function parseImportArgs(args: string[]): ImportOptions {
    if (args.some(a => a !== '--write' && !a.startsWith('--pairs=') && !a.startsWith('--limit=')) ||
        new Set(args.map(a => a.split('=')[0])).size !== args.length) throw new MetadataReadError('Invalid Metadata import arguments');
    const raw = args.find(a => a.startsWith('--pairs='))?.slice(8) ?? '';
    const pairs = raw ? raw.split(',').map(p => {
        if (!/^Q[1-9]\d*:[1-9]\d*$/.test(p) || !Number.isSafeInteger(Number(p.split(':')[1]))) throw new MetadataReadError('Pairs must use Q123:456 format');
        const [item, id] = p.split(':');
        return { item, id };
    }) : [];
    const limit = Number(args.find(a => a.startsWith('--limit='))?.slice(8) ?? '10');
    const write = args.includes('--write');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25 || pairs.length > limit ||
        (write && !pairs.length) || new Set(pairs.map(p => p.item)).size !== pairs.length ||
        new Set(pairs.map(p => p.id)).size !== pairs.length) throw new MetadataReadError('Use 1–25 unique reviewed pairs within the limit; write requires explicit pairs');
    return { pairs, limit, write };
}
type Plan = ReturnType<typeof planMetadataImport>['results'][number];
type MetadataResult = Awaited<ReturnType<typeof import('./sources/metadata.js').loadMetadata>>;
interface Dependencies {
    world: (phase: 'initial' | 'pre-write-recheck') => Promise<World[]>;
    cloud: () => Promise<Inputs['cloud']>;
    metadata: (ids: string[]) => Promise<MetadataResult>;
    direct: (ids: string[]) => Promise<Metadata[]>;
    verify: (url: string) => Promise<string | undefined>;
    write?: (pair: Pair, revision: number) => Promise<number>;
    confirm?: (pair: Pair, revision: number) => Promise<void>;
    emit: (row: Record<string, unknown>) => void;
}
function samePlan(original: Plan, row: Plan | undefined) {
    return row?.outcome === 'candidate-link' && original.id === row.id && original.item === row.item &&
        original.revision === row.revision && original.cloudId === row.cloudId && original.url === row.url && original.api === row.api;
}
export async function runMetadataImport(options: ImportOptions, deps: Dependencies) {
    const world = await deps.world('initial');
    const cloud = await deps.cloud();
    const metadata = await deps.metadata(knownIds(world));
    const report = planMetadataImport({ world, cloud, metadata });
    deps.emit({ action: 'summary', observedAt: new Date().toISOString(), ...report.summary });
    for (const row of report.results) deps.emit({ action: row.outcome, ...row });
    for (const issue of report.issues) deps.emit({ action: 'review-unresolved', ...issue });
    const candidates = report.results.filter(row => row.outcome === 'candidate-link');
    const selected = options.pairs.length ? options.pairs.map(pair => {
        const row = candidates.find(r => r.id === pair.id && r.item === pair.item);
        if (!row) throw new MetadataReadError('Reviewed pair no longer eligible: ' + pair.item + ':' + pair.id);
        return row;
    }) : candidates.slice(0, options.limit);
    if (!options.write && !options.pairs.length) deps.emit({ action: 'deferred', count: candidates.length - selected.length });
    const verified: Plan[] = [];
    for (const row of selected) {
        try {
            const page = await deps.verify(row.url!);
            const w = world.find(w => w.id === row.item)!;
            if (!page || page !== w.claims.P49[0].mainsnak.datavalue?.value) throw new MetadataReadError('Main page mismatch');
            verified.push(row);
            deps.emit({ ...row, action: 'verified-link', verifiedMainPage: page });
        } catch {
            deps.emit({ ...row, action: 'review-verification-failed' });
            if (options.write) throw new MetadataReadError('Reviewed candidate failed live verification: ' + row.item);
        }
    }
    if (!options.write) return;
    if (!deps.write || !deps.confirm || verified.length !== options.pairs.length) throw new MetadataReadError('Missing writer or verification');
    // Read direct IDs first, then the whole registry again; any failed read aborts
    // before edits. All selected candidates must still match their base revision.
    const direct = await deps.direct(verified.map(r => r.id));
    for (const row of verified) {
        const m = direct.find(m => m.id === row.id);
        if (!m || m.urls.baseUrl !== row.url || m.urls.actionApi !== row.api || m.wikibaseType !== row.metadataType) throw new MetadataReadError('Metadata identity changed: ' + row.id);
    }
    const refreshedWorld = await deps.world('pre-write-recheck');
    const latestMetadata = await deps.metadata(knownIds(refreshedWorld));
    const refreshed = planMetadataImport({ world: refreshedWorld, cloud, metadata: latestMetadata });
    for (const row of verified) {
        if (!samePlan(row, refreshed.results.find(r => r.id === row.id))) throw new MetadataReadError('Registry changed: ' + row.item);
    }
    for (const row of verified) {
        const page = await deps.verify(row.url!);
        const w = refreshedWorld.find(w => w.id === row.item)!;
        if (!page || page !== w.claims.P49[0].mainsnak.datavalue?.value) throw new MetadataReadError('Live verification changed: ' + row.item);
    }
    for (const row of verified) {
        const pair = { item: row.item!, id: row.id };
        deps.emit({ action: 'attempting-link', ...pair, baseRevision: row.revision });
        const revision = await deps.write(pair, row.revision!);
        deps.emit({ action: 'write-reported', ...pair, revision });
        await deps.confirm(pair, revision);
        deps.emit({ action: 'linked', ...pair, revision });
    }
}
