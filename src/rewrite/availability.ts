import { setTimeout as sleep } from 'node:timers/promises';
import { publicSnapshotFetch, validateSnapshotUrl } from '../snapshot-network.js';
import { discoverItemIds, parseSiteinfo, snapshotAvailability } from '../snapshot.js';
import { readCloud } from './sources/metadata-registry.js';
import { api as miraApi, eligible, parseDirectory, readRepositories, type Wiki } from './sources/miraheze.js';
import { createCloudRegistryFetch } from './cloud-registry-fetch.js';
import { registryRow } from './cloud-import.js';

interface Entity {
    id: string;
    labels?: { en?: { value: string } };
    claims: Parameters<typeof registryRow>[1];
}
type Evidence = { url: string; status?: number };
const hold = (reason: string) => ({ outcome: 'hold', reason });
const api = '?action=query&meta=siteinfo&siprop=general%7Cnamespaces%7Cextensions&format=json&formatversion=2';

function currentRepository(claims: Entity['claims']): boolean {
    const types = claims.P3 ?? [];
    const preferred = types.filter(c => c.rank === 'preferred');
    const current = preferred.length ? preferred : types.filter(c => c.rank === 'normal');
    return current.some(c => c.mainsnak?.snaktype === 'value' &&
        (c.mainsnak.datavalue?.value as { id?: string } | undefined)?.id === 'Q10');
}
function inception(claims: Entity['claims']): string | undefined {
    const values = (claims.P5 ?? []).filter(c => c.rank !== 'deprecated');
    const preferred = values.filter(c => c.rank === 'preferred');
    const best = preferred.length ? preferred : values;
    const v = best[0]?.mainsnak?.datavalue?.value as { time?: string; precision?: number } | undefined;
    if (best.length !== 1 || best[0].mainsnak?.snaktype !== 'value' || v?.precision !== 11 ||
        !v.time || !/^\+\d{4}-\d\d-\d\dT00:00:00Z$/.test(v.time)) return undefined;
    return v.time.slice(1, 11);
}

async function assess(row: ReturnType<typeof registryRow>, get: typeof fetch, evidence: Evidence[]) {
    const { site, availability } = row.ranked;
    if (availability === 'Q72' || availability === 'Q57')
        return { outcome: 'unchanged', reason: 'Already offline; no new statement or recovery inferred' };
    if (cloud(row) || row.ids.length || row.hosts.includes('Q8')) return hold('Use the Wikibase Cloud import');
    if (mira(row) || row.hosts.includes('Q118')) return hold('Use the Miraheze directory');
    if (!site || row.ambiguous || row.types[0] !== 'Q10' || !['Q54','Q1345'].includes(row.currentStatus ?? ''))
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

type Row = ReturnType<typeof registryRow>;
type Provider<T> = { values?: T; error?: string };
const offline = (row: Row) => ['Q57', 'Q72'].includes(row.ranked.availability ?? '');
const hostName = (site: string) => new URL(site).hostname.toLowerCase();
const canonical = (site: string) => new URL(site).href.replace(/\/$/, '').replace(/^http:/, 'https:');
const cloud = (row: Row) => row.ranked.host === 'Q8' || !!row.ranked.site?.match(/^https?:\/\/[^/]+\.wikibase\.cloud\/?$/);
const mira = (row: Row) => row.ranked.host === 'Q118' || !!row.ranked.site?.match(/^https?:\/\/[^/]+\.miraheze\.org\/?$/);
function miraName(row: Row): string | undefined {
    let host: string | undefined;
    try { host = row.ranked.site && hostName(row.ranked.site); } catch { return undefined; }
    const match = host?.match(/^([a-z0-9_-]+)\.miraheze\.org$/);
    return match && match[1] + 'wiki' || undefined;
}

async function directories(rows: Row[], get: typeof fetch) {
    const cloudResult: Provider<Awaited<ReturnType<typeof readCloud>>> = {};
    const miraResult: Provider<Wiki[]> = {};
    if (rows.some(cloud)) {
        try { cloudResult.values = await readCloud(get); }
        catch (error) { cloudResult.error = error instanceof Error && /HTTP \d{3}/.test(error.message) ? error.message : 'Cloud directory unavailable or incomplete'; }
    }
    const names = [...new Set(rows.filter(mira).map(miraName).filter((v): v is string => !!v))];
    if (names.length) {
        try {
            const records: Wiki[] = [];
            for (let i = 0; i < names.length; i += 50) {
                const batch = names.slice(i, i + 50);
                const response = await get(miraApi({ list: 'wikidiscover', wdwikis: batch.join('|'), wdstate: 'all', wdprop: 'sitename|url|creationdate|closuredate|deletiondate', wdlimit: '50' }));
                if (!response.ok) throw Error('HTTP ' + response.status);
                const data = await response.json();
                if (!data.batchcomplete || data.error || data.warnings || data.continue) throw Error('Incomplete WikiDiscover response');
                const recordsBatch = parseDirectory(data.query?.wikidiscover, 50);
                if (recordsBatch.some(w => !batch.includes(w.dbname))) throw Error('Unexpected WikiDiscover names');
                records.push(...recordsBatch.filter(eligible));
            }
            const enabled = await readRepositories(get, records);
            miraResult.values = records.filter(w => enabled.has(w.dbname));
        } catch (error) {
            // Never fall back to hundreds of blocked per-wiki requests.
            miraResult.error = error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? error.message : 'Miraheze directory or configuration unavailable or incomplete';
        }
    }
    return { cloudResult, miraResult };
}

async function recovery(row: Row, claims: Entity['claims'], get: typeof fetch, evidence: Evidence[], providers: Awaited<ReturnType<typeof directories>>) {
    const site = row.ranked.site;
    if (!site || !offline(row) || row.types.length !== 1 || row.types[0] !== 'Q10' || row.sites.length !== 1 || row.hosts.length > 1 || row.ids.length > 1)
        return hold('Need an unambiguous offline Wikibase URL');
    const url = new URL(site);
    validateSnapshotUrl(url);
    if (url.search || url.hash) return hold('Check base URL before probing');
    if (cloud(row)) {
        const directory = providers.cloudResult;
        if (directory.error) return { outcome: 'provider-unavailable', reason: directory.error };
        const matches = directory.values?.filter(w => canonical(w.url) === canonical(site) || w.id === row.ranked.providerId) ?? [];
        if (!matches.length) return { outcome: 'unchanged', reason: 'Not found in complete Cloud directory' };
        if (matches.length !== 1 || canonical(matches[0].url) !== canonical(site) ||
            matches[0].id !== row.ranked.providerId) return hold('Cloud URL or ID has changed; verify identity manually');
    } else if (mira(row)) {
        const directory = providers.miraResult;
        if (directory.error) return { outcome: 'provider-unavailable', reason: directory.error };
        const name = miraName(row);
        if (!name) return hold('Custom Miraheze URL: database name needs independent verification');
        const match = directory.values?.find(w => w.dbname === name);
        if (!match) return { outcome: 'unchanged', reason: 'Not in eligible Miraheze repository listings' };
        if (canonical(match.url) !== canonical(site)) return hold('Miraheze URL changed; verify identity manually');
        const recorded = inception(claims);
        const created = match.creationdate?.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) && match.creationdate.slice(0, 10);
        if (recorded && created && recorded !== created) return {
            outcome: 'review',
            proposed: 'Possible name reuse; verify identity before updating P13 (availability status)',
            reason: 'Recorded P5 (inception) ' + recorded + ' differs from Miraheze creation date ' + created,
        };
    }
    const base = url.href.replace(/\/$/, '');
    for (const suffix of (cloud(row) || mira(row) ? ['/w/api.php' + api] : ['/api.php' + api, '/w/api.php' + api])) {
        const ref: Evidence = { url: base + suffix };
        evidence.push(ref);
        const response = await get(ref.url);
        ref.status = response.status;
        if (response.status === 404) continue;
        if (!response.ok) return hold('HTTP ' + response.status + ' does not establish recovery');
        const data = await response.json().catch(() => undefined);
        const g = data?.query?.general;
        if (data?.batchcomplete !== true || data.error || data.warnings || data.continue ||
            !g?.server || hostName(new URL(g.server, url).href) !== url.hostname ||
            (mira(row) && g.wikiid !== miraName(row))) return hold('Unexpected API response or identity mismatch');
        const info = parseSiteinfo(data.query);
        if ((!Array.isArray(data.query.extensions) || !data.query.extensions.some((ext: {name?: string}) => ext?.name === 'WikibaseRepository')) ||
            (info.itemNamespace === undefined && info.propertyNamespace === undefined))
            return hold('MediaWiki reachable, local Wikibase repository not confirmed');
        return { outcome: 'review', proposed: 'Possible return; verify identity before updating P13 (availability status)',
            reason: 'Live same-host Wikibase Repository and local entity namespace observed; the name or domain may have been reused' };
    }
    return { outcome: 'unchanged', reason: 'Repository return not confirmed' };
}

/** No writer, credentials or --write mode. Online checks defer to host importers;
 * recovery checks use directory presence as a cheap gate, not proof of identity. */
export async function reviewAvailability(input: string, fetchImpl = publicSnapshotFetch, pause = () => sleep(1250)) {
    const selection = input.trim();
    const all = selection === 'online' || selection === 'offline';
    let ids = all ? [] : selection.split(',').map(id => id.trim());
    if (!all && (ids.length > 20 || ids.some(id => !/^Q[1-9]\d{0,11}$/.test(id)) || new Set(ids).size !== ids.length))
        throw Error('Supply 1–20 distinct comma-separated Wikibase World QIDs, online or offline');
    const get: typeof fetch = async url => {
        await pause();
        return fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { 'User-Agent': 'WikibaseWorld-Availability/1.0 (https://github.com/addshore/wikibase.world)' } });
    };
    // Registry uses the existing bounded 429 retry transport, separate from
    // the single-attempt source probes. Test fixtures need no real backoff.
    const world = createCloudRegistryFetch({
        origin: 'https://wikibase.world', fetch: get, metadata429: true,
        ...(fetchImpl !== publicSnapshotFetch && { sleep: pause }),
    })('initial');
    if (all) ids = await discoverItemIds(new URL('https://wikibase.world/w/api.php'), world, { retryTransient: false });
    if (!ids.length) throw Error('Empty registry enumeration');
    const entities: Entity[] = [];
    for (let i = 0; i < ids.length; i += 25) {
        const batch = ids.slice(i, i + 25);
        const params = new URLSearchParams({ action: 'wbgetentities', ids: batch.join('|'), props: 'labels|claims',
            languages: 'en', format: 'json', formatversion: '2' });
        const response = await world('https://wikibase.world/w/api.php?' + params);
        if (!response.ok) throw Error('World registry HTTP ' + response.status);
        const data = await response.json();
        if (!data.entities || data.error || data.warnings || data.continue ||
            batch.some(id => data.entities[id]?.id !== id || !data.entities[id].claims))
            throw Error('Incomplete World registry response');
        entities.push(...batch.map(id => data.entities[id]));
    }
    const ranked = entities.map(entity => ({ entity, row: registryRow(entity.id, entity.claims) }));
    const selected = ranked.filter(({ row, entity }) => !all || (currentRepository(entity.claims) &&
        (selection === 'offline' ? offline(row) : !cloud(row) && !mira(row) && snapshotAvailability(entity.claims) === 'eligible' &&
            ['Q54','Q1345'].includes(row.ranked.availability ?? ''))));
    const providers = await directories(selected.map(e => e.row).filter(offline), get);
    const results = [];
    for (const { entity, row } of selected) {
        const evidence: Evidence[] = [];
        const decision = !currentRepository(entity.claims) ? hold('No current Wikibase instance-of statement') : await (offline(row) ? recovery(row, entity.claims, get, evidence, providers) : assess(row, get, evidence))
            .catch(() => hold('Invalid URL, redirect or request failure'));
        results.push({ id: entity.id, label: entity.labels?.en?.value, site: row.ranked.site, current: row.ranked.availability,
            ...decision, evidence });
    }
    return { dryRun: true, checked: new Date().toISOString(), selection, registryItems: ids.length,
        providerReferences: { cloud: 'https://www.wikibase.cloud/api/wiki', miraheze: 'https://meta.miraheze.org/wiki/Special:WikiDiscover' },
        providerErrors: { cloud: providers.cloudResult.error, miraheze: providers.miraResult.error }, results };
}
