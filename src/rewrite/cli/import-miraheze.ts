import { appendFileSync } from 'node:fs';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { createRegistryGuard, readWorld, type World } from '../sources/metadata-registry.js';
import { createWikibaseWriter } from '../wikibase-writer.js';
import { farmFetch } from '../sources/miraheze.js';
import { importMiraheze, parseOptions } from '../miraheze-import.js';

async function main() {
    const options = parseOptions(process.argv.slice(2));
    const instance = 'https://wikibase.world';
    const username = process.env.TARGET_WIKIBASE_USERNAME;
    const password = process.env.TARGET_WIKIBASE_PASSWORD;
    if (options.write && (!password || !username || (username !== 'Addbot' && !username.startsWith('Addbot@')) ||
        (process.env.TARGET_WIKIBASE_URL && process.env.TARGET_WIKIBASE_URL !== instance)))
        throw Error('Write mode requires Wikibase World Addbot credentials');
    // A timed-out creation may already have succeeded. Never replay a POST.
    const writer = options.write ? createWikibaseWriter({
        instance, username: username!, password: password!, bot: true, autoRetry: false,
    }) : undefined;
    const registry = createCloudRegistryFetch({ origin: instance, fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }) });
    const guard = writer && createRegistryGuard(registry('pre-write-recheck'));
    let current: World[];
    const counts: Record<string, number> = {};
    console.error(options.write ? 'LIVE: create verified new items only' : 'DRY RUN: no edits');
    const summary = await importMiraheze(options, {
        get: farmFetch(),
        progress: message => console.error(message),
        async load() {
            await guard?.begin();
            current = await readWorld(registry('initial'), { includeInception: true });
            return current;
        },
        write: writer && guard ? {
            async refresh() {
                current = (await guard.refresh(current, new Map())).world;
                return current;
            },
            async create(candidate) {
                try {
                    const id = await writer.create(candidate);
                    if (!/^Q[1-9]\d*$/.test(id)) throw Error('Invalid creation response');
                    return id;
                }
                catch { throw Error('Unconfirmed create: ' + candidate.site + '; inspect history before retrying'); }
            },
        } : undefined,
        emit(row) {
            counts[row.action] = (counts[row.action] ?? 0) + 1;
            console.log(JSON.stringify(row));
        },
    });
    const report = JSON.stringify({ ...summary, counts }, null, 2);
    console.error(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        '## Miraheze import (' + (options.write ? 'live' : 'dry run') + ')\n\n    ' + report.replaceAll('\n', '\n    ') +
        '\n\nSee artifact for evidence. No existing items edited.\n');
}
main().catch(error => {
    console.error(error instanceof Error ? error.message.split('\n')[0] : 'Import failed');
    process.exitCode = 1;
});
