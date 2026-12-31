import WBEdit from 'wikibase-edit';
import { parseImportArgs, runMetadataImport } from '../metadata-import-runner.js';
import { loadMetadata, resolveMetadataIds } from '../sources/metadata.js';
import { readCloud, readWorld, safeImportError } from '../sources/metadata-registry.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { verifyCloudCandidate } from '../cloud-import.js';
import { prepareMetadataLink, confirmMetadataLink } from '../metadata-link-write.js';
import { verifySnapshotRevision } from '../../snapshot-write.js';

async function main() {
    const options = parseImportArgs(process.argv.slice(2));
    const instance = 'https://wikibase.world';
    const api = new URL('/w/api.php', instance);
    const username = process.env.TARGET_WIKIBASE_USERNAME;
    const password = process.env.TARGET_WIKIBASE_PASSWORD;
    if (options.write && (!username || !password || (username !== 'Addbot' && !username.startsWith('Addbot@')))) {
        throw Error('Write mode requires Wikibase World Addbot credentials');
    }
    const registryFetch = createCloudRegistryFetch({
        origin: api.origin, fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
    });
    const edit = options.write ? WBEdit({ instance, wgScriptPath: 'w', credentials: { username: username!, password: password! },
        bot: true, maxlag: 5 }) : undefined;
    await runMetadataImport(options, {
        world: phase => readWorld(registryFetch(phase)),
        cloud: () => readCloud(),
        metadata: ids => loadMetadata(ids),
        direct: ids => resolveMetadataIds(ids),
        verify: async site => {
            const checked = await verifyCloudCandidate({ site, source: 'Wikibase Metadata' });
            return typeof checked.claims?.P49 === 'string' ? checked.claims.P49 : undefined;
        },
        write: edit && (async (pair, revision) => {
            const check = new URL(api);
            check.search = new URLSearchParams({ action: 'wbgetentities', ids: pair.item, props: 'info', redirects: 'no', format: 'json' }).toString();
            await verifySnapshotRevision(check, { id: pair.item, lastrevid: revision, site: '', claims: {} }, registryFetch('pre-write-recheck'));
            const response = await edit.entity.edit(prepareMetadataLink(pair, revision),
                { summary: 'Link reviewed Wikibase Metadata ID (exact Cloud site match)' });
            if (response.success !== 1 || response.entity?.id !== pair.item || !Number.isSafeInteger(response.entity.lastrevid) ||
                response.entity.lastrevid! <= revision) throw Error('Unconfirmed write; check item history before retrying');
            return response.entity.lastrevid!;
        }),
        confirm: (pair, revision) => confirmMetadataLink(pair, revision, registryFetch('pre-write-recheck')),
        emit: row => console.log(JSON.stringify(row)),
    });
}
main().catch(error => {
    console.error(safeImportError(error));
    process.exitCode = 1;
});
