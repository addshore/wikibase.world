import { createWikibaseCloudSource } from '../sources/cloud.js';
import { createWikibaseWriter } from '../wikibase-writer.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { cloudSiteinfoUrl, loadCloudRegistry, planCloudImport, verifyCloudCandidate } from '../cloud-import.js';

async function main(args = process.argv.slice(2)) {
    const write = args.includes('--write');
    const filter = args.find(a => a.startsWith('--filter='))?.slice('--filter='.length).toLowerCase();
    const limitArg = args.find(a => a.startsWith('--limit='))?.slice('--limit='.length);
    const limit = limitArg === undefined ? undefined : Number(limitArg);
    if (args.some(a => a !== '--write' && !a.startsWith('--filter=') && !a.startsWith('--limit=')) ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
        throw new Error('Usage: npm run import:cloud -- [--filter=example] [--limit=25] [--write]');
    }
    const instance = process.env.TARGET_WIKIBASE_URL ?? 'https://wikibase.world';
    const api = new URL('/w/api.php', instance);
    const username = process.env.TARGET_WIKIBASE_USERNAME;
    const password = process.env.TARGET_WIKIBASE_PASSWORD;
    if (write && (instance !== 'https://wikibase.world' || !password || !username || (username !== 'Addbot' && !username.startsWith('Addbot@')))) {
        throw new Error('Write mode requires Wikibase World Addbot credentials');
    }
    const writer = write ? createWikibaseWriter({ instance, username: username!, password: password!, bot: true }) : undefined;
    const listingStartedAt = new Date().toISOString();
    const provider = await createWikibaseCloudSource().discover();
    const listingCompletedAt = new Date().toISOString();
    console.error(`Complete provider listing: ${provider.length} sites; loading registry`);
    const registryFetch = createCloudRegistryFetch({ origin: api.origin });
    const registry = await loadCloudRegistry(api, registryFetch('initial'));
    const plan = planCloudImport(provider, registry);
    console.error(`Complete provider listing: ${provider.length}; registry entities: ${registry.length}; ${write ? 'write-new-only' : 'dry-run'}`);
    const selected = plan.filter(row => !filter || row.site?.toLowerCase().includes(filter) ||
        (row.action === 'absent' && row.registry.some(registry => registry.sites.some(site => site.toLowerCase().includes(filter)))));
    const newCandidates = selected.filter(row => row.action === 'new').slice(0, limit);
    const verified = new Map<string, Awaited<ReturnType<typeof verifyCloudCandidate>>>();
    for (const row of newCandidates) {
        try {
            verified.set(row.providerId!, await verifyCloudCandidate(row.candidate!));
        } catch (error) {
            row.action = 'review';
            row.reason = `New site verification failed: ${error instanceof Error ? error.message : String(error)}`;
        }
    }
    // Re-read the registry after verification, before any writes, to detect changes while
    // planning. There is no database-wide lock against other users' simultaneous creations.
    if (writer && verified.size) {
        const refreshed = planCloudImport(provider, await loadCloudRegistry(api, registryFetch('pre-write-recheck'), 'pre-write-recheck'));
        for (const row of refreshed) {
            if (row.providerId && row.action !== 'new' && verified.has(row.providerId)) {
                verified.delete(row.providerId);
                const original = selected.find(r => r.providerId === row.providerId && r.action === 'new');
                if (original) Object.assign(original, row, { action: 'review', reason: 'Registry changed after initial plan' });
            }
        }
    }
    const observedAt = new Date().toISOString();
    const summary: Record<string, number> = {};
    const absentByCategory: Record<string, number> = {};
    for (const row of selected) {
        let action: string = row.action;
        let item: string | undefined;
        if (row.action === 'new') {
            const candidate = verified.get(row.providerId!);
            if (!candidate) action = 'deferred';
            else if (writer) {
                item = await writer.create(candidate);
                action = 'created';
                await new Promise(resolve => setTimeout(resolve, 1000));
            } else action = 'would-create';
        }
        summary[action] = (summary[action] ?? 0) + 1;
        if (row.absenceCategory) absentByCategory[row.absenceCategory] = (absentByCategory[row.absenceCategory] ?? 0) + 1;
        console.log(JSON.stringify({ ...row, action, ...(item && { item }),
            ...(verified.has(row.providerId!) && { candidate: verified.get(row.providerId!) }),
            evidence: { provider: 'https://www.wikibase.cloud/api/wiki', listingStartedAt, listingCompletedAt, observedAt, registry: api.href,
                ...(verified.has(row.providerId!) && row.site && { verifiedApi: cloudSiteinfoUrl(row.site).href }) } }));
    }
    console.error(JSON.stringify(summary));
    if (summary.absent) console.error(JSON.stringify({ absentByCategory }));
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
