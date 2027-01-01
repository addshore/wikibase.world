import { pathToFileURL } from 'node:url';
import { discoverItemIds, loadTargets, RepositoryNotDetected, scrapeSnapshot, snapshotAvailability } from '../src/snapshot.js';
import { createSnapshotWriter, prepareSnapshotWrite, selectSnapshotWriteClaims } from '../src/snapshot-write.js';
import { publicSnapshotFetch } from '../src/snapshot-network.js';

export async function runSnapshotCli(argv: string[], fixture?: { fetch: typeof fetch; siteFetch: typeof fetch }) {
    const get = fixture?.fetch ?? fetch;
    const siteFetch = fixture?.siteFetch ?? publicSnapshotFetch;
    const write = argv.includes('--write');
    if (fixture && write) throw new Error('Fixture mode is read-only');
    const all = argv.includes('--all');
    const option = argv.find(arg => arg.startsWith('--items='));
    if ((all === Boolean(option)) || argv.length !== (write ? 2 : 1)) throw new Error('Usage: npm run snapshot -- (--all | --items=Q1,Q13,Q24) [--write]');
    const api = new URL(process.env.TARGET_WIKIBASE_API ?? 'https://wikibase.world/w/api.php');
    if (write && api.href !== 'https://wikibase.world/w/api.php') throw new Error('Writes are restricted to Wikibase World');
    if (write && process.env.TARGET_WIKIBASE_USERNAME !== 'Addbot' && !process.env.TARGET_WIKIBASE_USERNAME?.startsWith('Addbot@')) {
        throw new Error('Snapshot writes require the Addbot bot account');
    }
    const writer = write ? createSnapshotWriter(process.env.TARGET_WIKIBASE_USERNAME ?? '', process.env.TARGET_WIKIBASE_PASSWORD ?? '') : undefined;
    const ids = all ? await discoverItemIds(api, get) : [...new Set(option!.slice('--items='.length).split(','))];
    if (!ids.length || (!all && ids.length > 25) || ids.some(id => !/^Q[1-9]\d*$/.test(id))) throw new Error('Supply 1–25 comma-separated item IDs or --all');
    console.error(`${ids.length} registry item IDs to inspect (${write ? 'write' : 'read-only'} mode)`);
    let successes = 0;
    let failed = 0;
    let skipped = 0;
    let offline = 0;
    let review = 0;
    let written = 0;
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < ids.length; i += 25) {
        const batch = ids.slice(i, i + 25);
        const candidates = await loadTargets(api, batch, get);
        for (const id of batch.filter(id => !candidates.some(t => t.id === id))) {
            skipped++;
            console.log(JSON.stringify({ id, status: 'ineligible', reason: 'Missing, not a Wikibase, or ambiguous site URL' }));
        }
        const targets = candidates.filter(({ id, site, claims }) => {
            const status = snapshotAvailability(claims);
            if (status === 'eligible') return true;
            if (status === 'offline') offline++;
            else review++;
            const reason = status === 'offline' ? 'Marked offline on Wikibase World' : 'Conflicting or unknown P13 availability';
            console.log(JSON.stringify({ id, site, status, reason }));
            return false;
        });
        // Fetch only four sites at a time; writes remain serialized.
        for (let j = 0; j < targets.length; j += 4) {
            const group = targets.slice(j, j + 4);
            const results = await Promise.allSettled(group.map(target => scrapeSnapshot(target.site, siteFetch)));
            for (let k = 0; k < group.length; k++) {
                const target = group[k];
                const result = results[k];
                if (result.status === 'rejected') {
                    failed++;
                    console.log(JSON.stringify({ id: target.id, site: target.site, status: 'skipped',
                        ...(result.reason instanceof RepositoryNotDetected && { review: 'wikibase-not-detected', api: result.reason.api.href }),
                        reason: result.reason instanceof Error ? result.reason.message : String(result.reason) }));
                    continue;
                }
                const snapshot = result.value;
                const plan = prepareSnapshotWrite(target, snapshot.values);
                try {
                    const claims = selectSnapshotWriteClaims(plan);
                    const edit = writer ? await writer(target, claims) : undefined;
                    successes++;
                    if (edit?.written) written++;
                    console.log(JSON.stringify({ id: target.id, site: target.site, status: 'ok', ...snapshot, changes: plan.changes, ...(edit && { result: edit }) }));
                    if (edit?.written) await wait(1000);
                } catch (error) {
                    console.log(JSON.stringify({ id: target.id, site: target.site, status: 'write-failed', reason: error instanceof Error ? error.message : String(error) }));
                    // Stop on an uncertain POST or a registry preflight problem, never blindly retry.
                    throw error;
                }
            }
        }
    }
    console.error(JSON.stringify({ inspected: ids.length, successes, failed, skipped, offline, review, written }));
    if (!successes && offline !== ids.length) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runSnapshotCli(process.argv.slice(2));
