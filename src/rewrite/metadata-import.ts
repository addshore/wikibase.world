import { validCloudMainPage } from './metadata-verify.js';
import { registryRow } from './cloud-import.js';
import { type Metadata } from './sources/metadata.js';
import { numeric, type World } from './sources/metadata-registry.js';

export type Inputs = {
    world: World[];
    cloud: { id: string; url: string }[];
    metadata: { listed: Metadata[]; extra: Metadata[] };
};

function values(item: World, p: string): string[] {
    return (item.claims[p] ?? []).map(c => {
        const v = c.mainsnak.datavalue?.value;
        return typeof v === 'string' ? v : v?.id ?? '';
    });
}

export function knownIds(world: World[]) {
    return world.flatMap(w => values(w, 'P53'));
}

// A hosting domain is a review key, not an installation ID. Do not fold
// www, paths, scheme, ports or substrings together to make a match.
function host(url: string | null) {
    if (!url) return '';
    try {
        const u = new URL(url);
        return /^https?:$/.test(u.protocol) ? u.hostname.replace(/\.$/, '') : '';
    } catch { return ''; }
}

// Only report public URL components. Never dereference a returned URL.
function publicUrl(url: string | null) {
    if (!url || !host(url)) return null;
    const u = new URL(url);
    if (u.username || u.password || u.search || u.hash) return null;
    return url;
}

function cleanRoot(url: string | null) {
    const h = host(url);
    const root = 'https://' + h;
    if (!h.endsWith('.wikibase.cloud') || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.wikibase\.cloud$/.test(h)) return '';
    return url === root || url === root + '/' ? root : '';
}

function index<T>(rows: T[], keys: (row: T) => string[]) {
    const result = new Map<string, T[]>();
    for (const row of rows) {
        for (const key of new Set(keys(row).filter(Boolean))) {
            if (!result.has(key)) result.set(key, []);
            result.get(key)!.push(row);
        }
    }
    return (key: string) => result.get(key) ?? [];
}

function singleNormal(item: World, p: string, datatype: string) {
    const claims = item.claims[p];
    return claims?.length === 1 && claims[0].rank === 'normal' && claims[0].mainsnak.snaktype === 'value' &&
        claims[0].mainsnak.datatype === datatype;
}

function eligible(w: World, m: Metadata, root: string) {
    const row = registryRow(w.id, w.claims);
    return root && !row.ambiguous && row.currentStatus === 'Q54' && row.types[0] === 'Q10' &&
        row.hosts[0] === 'Q8' && numeric(row.ids[0]) && !w.claims.P53?.length &&
        singleNormal(w, 'P1', 'url') && singleNormal(w, 'P54', 'external-id') &&
        singleNormal(w, 'P3', 'wikibase-item') && singleNormal(w, 'P2', 'wikibase-item') &&
        cleanRoot(row.sites[0]) === root && m.wikibaseType === 'CLOUD' && m.urls.actionApi === root + '/w/api.php' &&
        singleNormal(w, 'P49', 'url') && validCloudMainPage(values(w, 'P49')[0], root);
}

export function planMetadataImport({ world, cloud, metadata: { listed, extra } }: Inputs) {
    const records = [...listed, ...extra].sort((a, b) => Number(a.id) - Number(b.id));
    for (const list of [world, cloud, listed, records]) {
        if (!list.length || new Set(list.map(r => r.id)).size !== list.length) throw new Error('Empty or repeated source IDs');
    }
    const listedIds = new Set(listed.map(m => m.id));
    const byId = new Map(records.map(m => [m.id, m]));
    // Include other item types and deprecated claims in the collision guards.
    const holders = index(world, w => values(w, 'P53'));
    const key = (domain: string) => domain.replace(/^www\./, '');
    // URL-like aliases and historical URL claims are collision guards only,
    // not positive identification evidence.
    const local = index(world, w => [...values(w, 'P1'), ...values(w, 'P49'),
        ...(w.aliases ?? []).map(a => /^https?:\/\//.test(a) ? a : /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(a) ? 'https://' + a : '')].map(u => key(host(u))));

    const remote = index(records, m => [key(host(m.urls.baseUrl)), key(host(m.urls.actionApi))]);
    const provider = index(cloud, c => [host(c.url)]);
    const cloudHolders = index(world, w => values(w, 'P54'));

    const results = records.map((m): {
        id: string; listed: boolean; url: string | null; candidates: string[]; idsOnHost: string[];
        metadataType: string; api: string | null; outcome: string; holders?: string[];
        item?: string; revision?: number; cloudId?: string; worldUrl?: string | null; reason?: string;
    } => {
        const id = m.id;
        const url = m.urls.baseUrl;
        const domain = host(url);
        const root = cleanRoot(url);
        const used = holders(id);
        const peers = local(key(domain));
        const candidates = peers.map(w => w.id);
        const idsOnHost = remote(key(domain)).map(r => r.id);
        const evidence = { id, listed: listedIds.has(id), url: publicUrl(url), candidates, idsOnHost,
            metadataType: m.wikibaseType, api: publicUrl(m.urls.actionApi) };
        if (used.length) {
            const w = used[0];
            const matches = used.length === 1 && (w.claims.P53 ?? []).some(c => c.rank === 'normal' && c.mainsnak.snaktype === 'value' && c.mainsnak.datavalue?.value === id) &&
                singleNormal(w, 'P1', 'url') && values(w, 'P3').includes('Q10') &&
                domain && url && publicUrl(url) && values(w, 'P1')[0].replace(/\/$/, '') === url.replace(/\/$/, '') &&
                peers.length === 1 && idsOnHost.every(peerId => holders(peerId).length === 1 && holders(peerId)[0].id === w.id);
            return { ...evidence, outcome: matches ? 'existing-url' : 'review-existing', holders: used.map(x => x.id) };
        }
        if (!domain) return { ...evidence, outcome: 'invalid-url' };
        if (idsOnHost.length !== 1 || peers.length > 1) return { ...evidence, outcome: 'review-host' };
        if (!peers.length) return { ...evidence, outcome: 'investigate-unmatched' };
        const w = peers[0];
        const cid = values(w, 'P54')[0];
        const reason = w.claims.P53?.length ? 'occupied' : !root ? 'custom-or-path' :
            !eligible(w, m, root) ? 'identity-or-status' :
                provider(domain).length !== 1 || provider(domain)[0].id !== cid || provider(domain)[0].url !== root ||
                cloudHolders(cid).length !== 1 ? 'cloud-mismatch' : undefined;
        return { ...evidence, item: w.id, revision: w.lastrevid, cloudId: numeric(cid) ? cid : undefined, worldUrl: publicUrl(values(w, 'P1')[0]),
            outcome: reason ? 'review-link' : 'candidate-link', reason };
    });

    const issues = world.flatMap(w => values(w, 'P53').filter(id => !byId.has(id)).map(id =>
        ({ item: w.id, id, reason: numeric(id) ? 'unresolved' : 'invalid-or-nonvalue' })));
    const sites = world.filter(w => values(w, 'P3').includes('Q10'));
    const covered = new Set(results.flatMap(r => r.candidates));
    const noHostMatch = sites.filter(w => !covered.has(w.id)).map(w => w.id);
    const counts: Record<string, number> = {};
    for (const row of results) counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
    return { summary: { world: world.length, sites: sites.length, cloud: cloud.length, listed: listed.length,
        directOnly: extra.length, issues: issues.length, noHostMatch: noHostMatch.length, counts }, results, issues, noHostMatch };
}
