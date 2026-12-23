import { loadTargets, planSnapshot, scrapeSnapshot } from '../src/snapshot.js';

const argv = process.argv.slice(2);
const option = argv.find(arg => arg.startsWith('--items='));
if (!option || argv.length !== 1) throw new Error('Usage: npm run snapshot -- --items=Q1,Q13,Q24 (read-only)');
const ids = [...new Set(option.slice('--items='.length).split(','))];
if (!ids.length || ids.length > 25 || ids.some(id => !/^Q\d+$/.test(id))) throw new Error('Supply 1–25 comma-separated item IDs');
const api = new URL(process.env.TARGET_WIKIBASE_API ?? 'https://wikibase.world/w/api.php');
const targets = await loadTargets(api, ids);
for (const id of ids.filter(id => !targets.some(t => t.id === id))) {
    console.log(JSON.stringify({ id, status: 'skipped', reason: 'Missing, not a Wikibase, or ambiguous site URL' }));
}
let successes = 0;
for (const target of targets) {
    try {
        const snapshot = await scrapeSnapshot(target.site);
        successes++;
        console.log(JSON.stringify({ id: target.id, site: target.site, ...snapshot, changes: planSnapshot(target.claims, snapshot.values) }));
    } catch (error) {
        console.log(JSON.stringify({ id: target.id, site: target.site, status: 'skipped', reason: error instanceof Error ? error.message : String(error) }));
    }
}
console.error('Dry run: no authentication, writes, or schedule.');
if (!successes) process.exitCode = 1;
