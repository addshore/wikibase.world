import { setTimeout as sleep } from 'node:timers/promises';
import { publicSnapshotFetch, validateSnapshotUrl } from '../snapshot-network.js';
import { registryRow } from './cloud-import.js';

interface Entity {
    id: string;
    labels?: { en?: { value: string } };
    claims: Parameters<typeof registryRow>[1];
}
type Evidence = { url: string; status?: number };
const hold = (reason: string) => ({ outcome: 'hold', reason });
const api = '?action=query&meta=siteinfo&siprop=general%7Cnamespaces&format=json&formatversion=2';

async function assess(row: ReturnType<typeof registryRow>, get: typeof fetch, evidence: Evidence[]) {
    const { site, availability } = row.ranked;
    if (availability === 'Q72' || availability === 'Q57')
        return { outcome: 'unchanged', reason: 'Already offline; no new statement or recovery inferred' };
    if (row.ids.length || row.hosts.includes('Q8')) return hold('Use the Wikibase Cloud import');
    if (row.hosts.includes('Q118')) return hold('Use the Miraheze directory');
    if (!site || row.ambiguous || row.types[0] !== 'Q10' || row.currentStatus !== 'Q54')
        return hold('Need an unambiguous online Wikibase site');
    const url = new URL(site);
    validateSnapshotUrl(url);
    if (url.search || url.hash || /(^|\.)(wikibase\.cloud|miraheze\.org)\.?$/.test(url.hostname))
        return hold('Check provider or base URL before probing');
    const base = url.href.replace(/\/$/, '');
    // Missing API paths alone are common on installations with custom script paths.
    // A redirect, positive, blocked, partial or unknown response vetoes a proposal.
    let plainMissing = true;
    for (const suffix of ['/api.php' + api, '/w/api.php' + api, '/']) {
        const ref: Evidence = { url: base + suffix };
        evidence.push(ref);
        const response = await get(ref.url);
        ref.status = response.status;
        if (response.status === 200 && suffix !== '/') {
            const data = await response.json().catch(() => undefined);
            const general = data?.query?.general;
            if (!data?.error && !data?.warnings && !data?.continue && data?.batchcomplete === true &&
                typeof general?.server === 'string' && general.sitename &&
                new URL(general.server, url).hostname === url.hostname) {
                return { outcome: 'reachable', reason: 'MediaWiki siteinfo responded on this host; not proof of repository identity' };
            }
            return hold('Unexpected API response; check for a challenge, login or site move');
        }
        if (response.status !== 404) return hold('HTTP ' + response.status + ' is not evidence of absence');
        // Do not classify HTML (including a missing article), JSON API errors,
        // challenge pages or proxy error messages as absence.
        const text = (await response.text()).trim();
        if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/plain') ||
            text.length > 80 || !/^(?:404[ :–-]+)?(?:(?:page|resource) )?not found[.!]?$/i.test(text))
            plainMissing = false;
    }
    if (!plainMissing) return hold('Unrecognised 404; check manually');
    return { outcome: 'review', proposed: 'P13 (availability status) → Q72 (offline indefinitely)',
        reason: 'Root and both API paths returned plain 404s. Confirm independently before changing status.' };
}

/** No writer, credentials or --write mode. Host inventories belong to their importers. */
export async function reviewAvailability(input: string, fetchImpl = publicSnapshotFetch, pause = () => sleep(500)) {
    const ids = input.split(',').map(id => id.trim());
    if (ids.length > 20 || ids.some(id => !/^Q[1-9]\d{0,11}$/.test(id)) || new Set(ids).size !== ids.length)
        throw Error('Supply 1–20 distinct comma-separated Wikibase World QIDs');
    const get: typeof fetch = async url => {
        await pause();
        return fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { 'User-Agent': 'WikibaseWorld-Availability/1.0 (https://github.com/addshore/wikibase.world)' } });
    };
    const params = new URLSearchParams({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels|claims',
        languages: 'en', format: 'json', formatversion: '2' });
    const response = await get('https://wikibase.world/w/api.php?' + params);
    if (!response.ok) throw Error('World registry HTTP ' + response.status);
    const data = await response.json();
    if (!data.entities || data.error || data.warnings || data.continue ||
        ids.some(id => data.entities[id]?.id !== id || !data.entities[id].claims))
        throw Error('Incomplete World registry response');
    const results = [];
    for (const id of ids) {
        const entity: Entity = data.entities[id];
        const row = registryRow(id, entity.claims);
        const evidence: Evidence[] = [];
        const decision = await assess(row, get, evidence).catch(() => hold('Invalid URL, redirect or request failure'));
        results.push({ id, label: entity.labels?.en?.value, site: row.ranked.site, current: row.ranked.availability,
            ...decision, evidence });
    }
    return { dryRun: true, checked: new Date().toISOString(), results };
}
