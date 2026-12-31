import { pathToFileURL } from 'node:url';
import WBEdit from 'wikibase-edit';
import { parseImportArgs, runMetadataImport, runBudgetMs } from '../metadata-import-runner.js';
import { loadMetadata, resolveMetadataIds } from '../sources/metadata.js';
import { readCloud, readWorld, readWorldEntities, safeImportError, createRegistryGuard } from '../sources/metadata-registry.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { verifyMetadataCandidate } from '../metadata-verify.js';
import { prepareMetadataLink, confirmMetadataLink } from '../metadata-link-write.js';
import { observeMetadataWrite, describeWriteError, responseDiagnostic, MetadataWriteDiagnosticError } from '../metadata-write-diagnostics.js';
import { metadata429Get } from '../metadata-429-backoff.js';
import { verifySnapshotRevision } from '../../snapshot-write.js';

export async function runMetadataCli(args: string[], fixture?: { fetch: typeof fetch; siteFetch: typeof fetch }) {
    const options = parseImportArgs(args);
    const writeDeadline = Date.now() + runBudgetMs;
    if (fixture && options.write) throw Error('Fixture mode is read-only');
    const get = fixture?.fetch ?? fetch;
    const sleep = fixture ? async () => {} : undefined;
    const instance = 'https://wikibase.world';
    const api = new URL('/w/api.php', instance);
    const username = process.env.TARGET_WIKIBASE_USERNAME;
    const password = process.env.TARGET_WIKIBASE_PASSWORD;
    if (options.write && (!username || !password || (username !== 'Addbot' && !username.startsWith('Addbot@')))) {
        throw Error('Write mode requires Wikibase World Addbot credentials');
    }
    const registryFetch = createCloudRegistryFetch({
        origin: api.origin, fetch: (url, init) => get(url, { ...init, redirect: 'error' }),
        ...(options.write && { metadata429: true, maxRequestTimeMs: 360_000, deadlineMs: writeDeadline }),
        ...(sleep && { sleep, now: (() => { let t = Date.now(); return () => t += 2200; })() }),
    });
    const edit = options.write ? WBEdit({ instance, wgScriptPath: 'w', credentials: { username: username!, password: password! },
        bot: true, maxlag: 5, autoRetry: false }) : undefined;
    await runMetadataImport(options, {
        world: phase => readWorld(registryFetch(phase)),
        cloud: () => readCloud(options.write ? metadata429Get(get, writeDeadline, sleep) : get),
        metadata: ids => loadMetadata(ids, get, sleep, options.write ? writeDeadline : undefined),
        verify: site => verifyMetadataCandidate(site, fixture?.siteFetch),
        current: edit && (async (pair, revision) => {
            const check = new URL(api);
            check.search = new URLSearchParams({ action: 'wbgetentities', ids: pair.item, props: 'info', redirects: 'no', format: 'json' }).toString();
            let observed = {};
            try {
                await verifySnapshotRevision(check, { id: pair.item, lastrevid: revision, site: '', claims: {} }, (input, init) => {
                    const headers = new Headers(init?.headers);
                    headers.set('Cache-Control', 'no-cache');
                    return registryFetch('pre-write-recheck')(input, { ...init, headers, cache: 'no-store' }).then(response => { observed = responseDiagnostic(response); return response; });
                }, undefined, false); // registry transport owns the entire 429 retry budget
                return true;
            } catch (error) {
                if (error instanceof Error && error.message === 'Base revision changed; not writing') return false;
                throw new MetadataWriteDiagnosticError({ ...describeWriteError(error), ...observed });
            }
        }),
        write: edit && (async (pair, revision) => observeMetadataWrite(async () => {
            const response = await edit.entity.edit(prepareMetadataLink(pair, revision),
                { summary: 'Link Wikibase Metadata ID (verified exact Cloud site match)' });
            if (response.success !== 1 || response.entity?.id !== pair.item || !Number.isSafeInteger(response.entity.lastrevid) ||
                response.entity.lastrevid! <= revision) throw Error('Unconfirmed write; check item history before retrying');
            return response.entity.lastrevid!;
        })),
        recheck429: edit && (async pair => {
            const [world] = await readWorldEntities([pair.item], (input, init) => {
                const headers = new Headers(init?.headers);
                headers.set('Cache-Control', 'no-cache');
                return registryFetch('pre-write-recheck')(input, { ...init, headers, cache: 'no-store' });
            });
            const [metadata] = await resolveMetadataIds([pair.id], (input, init) => get(input, { ...init, cache: 'no-store' }), sleep, writeDeadline);
            if (!world || !metadata) throw new MetadataWriteDiagnosticError({ classification: 'retry-identity-unavailable' });
            return { world, metadata };
        }),
        guard: edit && createRegistryGuard(registryFetch('pre-write-recheck')),
        confirm: (pair, revision) => confirmMetadataLink(pair, revision, registryFetch('pre-write-recheck')),
        emit: row => console.log(JSON.stringify(row)),
        backoff: fixture ? async () => {} : ms => new Promise(resolve => setTimeout(resolve, ms)),
        pause: fixture ? async () => {} : () => new Promise(resolve => setTimeout(resolve, 1_000)),
        progress: text => console.error(text),
    });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runMetadataCli(process.argv.slice(2)).catch(error => {
    console.error(safeImportError(error));
    process.exitCode = 1;
});
