import { loadTargets, scrapeSnapshot } from '../src/snapshot.js';
import { createSnapshotWriter, PILOT_ITEMS, prepareSnapshotWrite } from '../src/snapshot-write.js';

const argv = process.argv.slice(2);
const write = argv.includes('--write');
const option = argv.find(arg => arg.startsWith('--items='));
if (!option || argv.length !== (write ? 2 : 1)) throw new Error('Usage: npm run snapshot -- --items=Q1,Q13,Q24 [--write]');
const ids = [...new Set(option.slice('--items='.length).split(','))];
if (!ids.length || ids.length > 25 || ids.some(id => !/^Q\d+$/.test(id))) throw new Error('Supply 1–25 comma-separated item IDs');
const api = new URL(process.env.TARGET_WIKIBASE_API ?? 'https://wikibase.world/w/api.php');
if (write && (api.href !== 'https://wikibase.world/w/api.php' || ids.some(id => !PILOT_ITEMS.includes(id as typeof PILOT_ITEMS[number])))) {
    throw new Error('Write pilot is restricted to Q24 and Q371 on Wikibase World');
}
if (write && process.env.TARGET_WIKIBASE_USERNAME !== 'Addbot' && !process.env.TARGET_WIKIBASE_USERNAME?.startsWith('Addbot@')) {
    throw new Error('Write pilot requires the Addbot bot account');
}
const writer = write ? createSnapshotWriter(process.env.TARGET_WIKIBASE_USERNAME ?? '', process.env.TARGET_WIKIBASE_PASSWORD ?? '') : undefined;
const targets = await loadTargets(api, ids);
let failed = ids.length !== targets.length;
for (const id of ids.filter(id => !targets.some(t => t.id === id))) {
    console.log(JSON.stringify({ id, status: 'skipped', reason: 'Missing, not a Wikibase, or ambiguous site URL' }));
}
let successes = 0;
for (const target of targets) {
    try {
        const snapshot = await scrapeSnapshot(target.site);
        const plan = prepareSnapshotWrite(target, snapshot.values);
        // The first live pilot only updates existing claims. New claims can
        // be enabled later after reviewing this batch.
        if (writer) {
            for (const change of plan.changes.filter(change => change.action === 'add')) {
                change.action = 'review';
                change.reason = 'First write pilot updates existing claims only';
            }
        }
        const result = writer ? await writer(target, plan.claims.filter(claim => claim.id)) : undefined;
        successes++;
        console.log(JSON.stringify({ id: target.id, site: target.site, ...snapshot, changes: plan.changes, ...(result && { result }) }));
    } catch (error) {
        failed = true;
        console.log(JSON.stringify({ id: target.id, site: target.site, status: 'skipped', reason: error instanceof Error ? error.message : String(error) }));
        // Stop the write pilot on any uncertain edit failure. Do not retry blindly.
        if (write) break;
    }
}
console.error(write ? 'Write pilot: only explicitly selected pilot items.' : 'Dry run: no authentication, writes, or schedule.');
if (!successes || (write && failed)) process.exitCode = 1;
