import { isDeepStrictEqual } from 'node:util';
import { createWikibaseCloudSource } from '../sources/cloud.js';
import { createWikibaseWriter } from '../wikibase-writer.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { applyCloudStatus, cloudStatusGuard, createCloudStatusEdit, readCloudStatus } from '../cloud-status-write.js';
import { cloudSiteinfoUrl, loadCloudRegistry, planCloudImport, verifyCloudCandidate } from '../cloud-import.js';

async function main(args = process.argv.slice(2)) {
    const write = args.includes('--write');
    const filter = args.find(a => a.startsWith('--filter='))?.slice('--filter='.length).toLowerCase();
    const limitArg = args.find(a => a.startsWith('--limit='))?.slice('--limit='.length);
    const limit = limitArg === undefined ? undefined : Number(limitArg);
    if (new Set(args.map(a => a.split('=')[0])).size !== args.length ||
        args.some(a => a !== '--write' && !a.startsWith('--filter=') && !a.startsWith('--limit=')) ||
        (filter !== undefined && (!filter.trim() || /[\r\n]/.test(filter))) ||
        (limitArg !== undefined && (!/^[1-9]\d*$/.test(limitArg) || !Number.isSafeInteger(limit)))) {
        throw new Error('Usage: npm run import:cloud -- [--filter=example] [--limit=350] [--write]');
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
    console.error(`Complete provider listing: ${provider.length}; registry entities: ${registry.length}; ${write ? 'write-new-and-confirmed-absence' : 'dry-run'}`);
    // A historical URL must never select a live status edit for another domain.
    const selected = plan.filter(row => !filter || row.site?.toLowerCase().includes(filter) ||
        (row.action === 'absent' && !row.proposedAvailability &&
            row.registry.some(registry => registry.sites.some(site => site.toLowerCase().includes(filter)))));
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
    const pending = selected.filter(row => row.proposedAvailability?.value === 'Q57');
    let freshStatusPlans = new Map<string, typeof selected[number]>();
    let freshListingCompletedAt: string | undefined;
    if (writer && (verified.size || pending.length)) {
        const freshProvider = pending.length && cloudStatusGuard(plan, provider.length)
            ? await createWikibaseCloudSource().discover() : undefined;
        if (freshProvider) freshListingCompletedAt = new Date().toISOString();
        const refreshed = planCloudImport(freshProvider ?? provider,
            await loadCloudRegistry(api, registryFetch('pre-write-recheck'), 'pre-write-recheck'));
        const freshNew = new Map(refreshed.filter(r => r.action === 'new').map(r => [r.providerId, r.site]));
        for (const original of selected) {
            if (original.providerId && verified.has(original.providerId) &&
                freshNew.get(original.providerId) !== original.site) {
                verified.delete(original.providerId);
                original.action = 'review';
                original.reason = 'Registry or provider changed after initial plan';
            }
        }
        if (freshProvider && cloudStatusGuard(refreshed, provider.length, freshProvider.length)) {
            freshStatusPlans = new Map(refreshed.filter(r => r.proposedAvailability)
                .map(r => [r.registry[0].item, r]));
        }
    }
    const statusWrite = writer ? createCloudStatusEdit(username!, password!) : undefined;
    const statusRead = registryFetch('pre-write-recheck');
    const observedAt = new Date().toISOString();
    const summary: Record<string, number> = {};
    const absentByCategory: Record<string, number> = {};
    // Status proposals first, to use the freshly validated inventory rather
    // than waiting for potentially lengthy new-site edits.
    const ordered = [...selected.filter(r => r.proposedAvailability), ...selected.filter(r => !r.proposedAvailability)];
    for (const row of ordered) {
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
        let statusResult;
        if (row.proposedAvailability && writer && statusWrite) {
            const fresh = freshStatusPlans.get(row.registry[0].item);
            statusResult = fresh && fresh.site === row.site && fresh.providerId === row.providerId && isDeepStrictEqual(fresh.registry, row.registry)
                ? await applyCloudStatus(fresh, freshListingCompletedAt!, {
                    read: id => readCloudStatus(id, api, statusRead), edit: statusWrite,
                })
                : { action: 'held-status', reason: 'Fresh listing/registry or provider-wide guard did not confirm proposal' };
            action = statusResult.action;
        }
        summary[action] = (summary[action] ?? 0) + 1;
        if (row.absenceCategory) absentByCategory[row.absenceCategory] = (absentByCategory[row.absenceCategory] ?? 0) + 1;
        console.log(JSON.stringify({ ...row, action, ...(item && { item }), ...(statusResult && { statusResult }),
            ...(verified.has(row.providerId!) && { candidate: verified.get(row.providerId!) }),
            evidence: { provider: 'https://www.wikibase.cloud/api/wiki', listingStartedAt, listingCompletedAt, freshListingCompletedAt, observedAt, registry: api.href,
                ...(verified.has(row.providerId!) && row.site && { verifiedApi: cloudSiteinfoUrl(row.site).href }) } }));
        if (action === 'status-failed') throw Error('Stopped after uncertain Cloud status attempt; inspect plan artifact and history before retrying');
    }
    console.error(JSON.stringify(summary));
    if (summary.absent) console.error(JSON.stringify({ absentByCategory }));
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
