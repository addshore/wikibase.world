import { shouldUseDomainAsLabel } from './sources/cloud.js';
import type { WikiCandidate } from './model.js';
import type { World } from './sources/metadata-registry.js';
import { registryRow } from './cloud-import.js';
import { configEvidence, confirmSource, directoryEvidence, eligible, readDirectory, readRepositories,
    siteEvidence, verifySite, type Wiki } from './sources/miraheze.js';

export function parseOptions(args: string[]) {
    const options = { write: false, limit: undefined as number | undefined, filter: '', after: '' };
    const seen = new Set<string>();
    for (const arg of args) {
        const key = arg.split('=')[0];
        if (seen.has(key)) throw Error('Repeated Miraheze option');
        seen.add(key);
        if (arg === '--write') options.write = true;
        else if (/^--limit=[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg.slice(8)))) options.limit = Number(arg.slice(8));
        else if (/^--filter=[a-z0-9._-]+$/i.test(arg)) options.filter = arg.slice(9).toLowerCase();
        else if (/^--after=[a-z0-9_-]+$/.test(arg)) options.after = arg.slice(8);
        else throw Error('Expected --limit=positive-integer, --filter=hostname-substring, --after=dbname or --write');
    }
    return options;
}

function hostname(value: string) {
    try { return new URL(value.includes('://') ? value : 'https://' + value).hostname.toLowerCase().replace(/\.$/, ''); }
    catch { return ''; }
}

// Reserve both the directory URL and the farm name, even for custom domains.
// Never treat the dbname as a permanent identifier: deleted names are reused.
function hosts(w: Wiki) {
    return [hostname(w.url), w.dbname.endsWith('wiki') ? w.dbname.slice(0, -4) + '.miraheze.org' : ''].filter(Boolean);
}
function key(domain: string) { return domain.replace(/^www\./, ''); }
function index(world: World[]) {
    const byHost = new Map<string, Set<World>>();
    for (const item of world) {
        const urls = ['P1','P49'].flatMap(p => item.claims[p] ?? []).map(c => c.mainsnak.datavalue?.value);
        for (const value of [...urls, ...item.aliases ?? []]) {
            if (typeof value !== 'string') continue;
            const host = key(hostname(value));
            if (!host) continue;
            if (!byHost.has(host)) byHost.set(host, new Set());
            byHost.get(host)!.add(item);
        }
    }
    return (wiki: Wiki) => [...new Set(hosts(wiki).flatMap(h => [...byHost.get(key(h)) ?? []]))];
}
function date(timestamp?: string) {
    return typeof timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(timestamp) &&
        Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString().replace('.000Z','Z') === timestamp
        ? timestamp.slice(0, 10) : undefined;
}
function inception(item: World) {
    const claims = item.claims.P5 ?? [];
    const value = claims[0]?.mainsnak.datavalue?.value as { time?: string; precision?: number } | undefined;
    if (claims.length === 1 && ['normal','preferred'].includes(claims[0].rank) && value?.precision === 11 &&
        typeof value.time === 'string')
        return date(value.time?.replace(/^\+/, ''));
}
function classify(w: Wiki, matches: World[], conflicts: boolean) {
    if (conflicts || matches.length > 1) return 'identity-conflict';
    if (matches.length) {
        const item = matches[0];
        const row = registryRow(item.id, item.claims);
        if (row.ranked.host !== 'Q118' || !row.types.includes('Q10') ||
            !row.ranked.site || hostname(row.ranked.site) !== hostname(w.url)) return 'review-identity';
        const started = inception(item);
        if (started && date(w.creationdate) && started !== date(w.creationdate)) return 'review-reused-name';
        if (w.deleted) {
            const confirmed = w.deleted === true && date(w.deletiondate) && started && started === date(w.creationdate) &&
                !row.ambiguous &&
                item.claims.P3[0].rank === 'normal' && row.ranked.site.replace(/\/$/, '') === w.url.replace(/\/$/, '') &&
                w.deletiondate! >= w.creationdate!;
            return confirmed ? 'review-deleted' : 'review-unconfirmed';
        }
        if (w.private) return 'private';
        if (w.closed) return 'closed';
        if (w.locked) return 'locked';
        return eligible(w) ? 'existing' : 'review-unconfirmed';
    }
    if (!eligible(w)) return 'skip';
    // Do not create on custom domains or from a non-canonical directory URL.
    if (!/^[a-z0-9]+wiki$/.test(w.dbname) || 'https://' + hosts(w)[1] !== w.url.replace(/\/$/, '') ||
        !date(w.creationdate) || Date.parse(w.creationdate!) > Date.now()) return 'review-custom-or-invalid';
    return 'new';
}

export function candidate(w: Wiki, today: string): WikiCandidate {
    const site = w.url.replace(/\/$/, '');
    const name = w.sitename.trim();
    const domain = hostname(site);
    const label = !name || name.length > 200 || /[\p{Cc}\p{Cf}<>[\]{}|]/u.test(name) ||
        shouldUseDomainAsLabel(name) ? domain : name;
    const ref = (url: string) => [{ P21: url, P22: today }];
    return { source: 'Miraheze WikiDiscover', site, label, ...(label !== domain && { aliases: [domain] }), claims: {
        P1: site, P2: 'Q118', P3: 'Q10',
        P5: { value: date(w.creationdate), references: ref(directoryEvidence(w.dbname)) },
        P13: { value: 'Q54', qualifiers: { P50: today }, references: ref(siteEvidence(site)) },
    } };
}

type Report = { action: string; [key: string]: unknown };
export async function importMiraheze(options: ReturnType<typeof parseOptions>, deps: {
    progress?: (message: string) => void;
    get: typeof fetch; load: () => Promise<World[]>; emit: (row: Report) => void;
    write?: { refresh: () => Promise<World[]>; create: (candidate: WikiCandidate) => Promise<string> };
}) {
    if (options.write !== !!deps.write) throw Error('Inconsistent write mode');
    const directory = await readDirectory(deps.get);
    const selected = directory.filter(w => !options.filter || hosts(w).some(h => h.includes(options.filter)))
        .sort((a,b) => a.dbname.localeCompare(b.dbname, 'en'));
    const hostOwners = new Map<string, Set<string>>();
    for (const w of directory) for (const host of hosts(w)) {
        if (!hostOwners.has(host)) hostOwners.set(host, new Set());
        hostOwners.get(host)!.add(w.dbname);
    }
    deps.progress?.('Directory: ' + directory.length + '; loading World');
    const world = await deps.load();
    if (!world.length && deps.write) throw Error('Empty World registry');
    const match = index(world);
    const found = new Set<string>();
    const plan = selected.map(w => {
        const matches = match(w);
        for (const item of matches) found.add(item.id);
        const action = classify(w, matches, hosts(w).some(h => hostOwners.get(h)!.size > 1));
        return { w, action, items: matches.map(m => m.id) };
    });
    // Only Meta knows which public wikis enable the repository. Never crawl
    // tens of thousands of individual wikis looking for a footer or banner.
    deps.progress?.('World: ' + world.length + '; checking ' + selected.filter(eligible).length + ' public configurations');
    const enabled = await readRepositories(deps.get, selected);
    deps.progress?.('Repository enabled: ' + enabled.size + '; verifying new candidates');
    const summary = { directory: directory.length, selected: selected.length, configured: enabled.size, checked: 0, last: '' };
    for (const { w, action, items } of plan) {
        if (action === 'skip' || (!items.length && !enabled.has(w.dbname))) continue;
        const site = w.url.replace(/\/$/, '');
        const evidence = { directory: directoryEvidence(w.dbname), ...(eligible(w) && {
            config: configEvidence([w.dbname]), repository: enabled.has(w.dbname) }) };
        const report = { dbname: w.dbname, site, items, creation: w.creationdate,
            closure: w.closuredate, deletion: w.deletiondate, evidence };
        if (action !== 'new') {
            deps.emit({ ...report, action: action === 'existing' && eligible(w) && !enabled.has(w.dbname)
                ? 'review-no-repository' : action });
            continue;
        }
        if (w.dbname.localeCompare(options.after, 'en') <= 0 || (options.limit !== undefined && summary.checked >= options.limit)) {
            deps.emit({ ...report, action: 'deferred' });
            continue;
        }
        summary.checked++;
        summary.last = w.dbname;
        deps.progress?.('Checking ' + summary.checked + ': ' + w.dbname);
        const status = await verifySite(deps.get, w, site);
        const details = { ...report, api: siteEvidence(site), checked: summary.checked };
        if (status !== 'verified') {
            deps.emit({ ...details, action: status });
            continue;
        }
        const proposed = candidate(w, new Date().toISOString().slice(0,10));
        if (!deps.write) deps.emit({ ...details, action: 'would-create', candidate: proposed });
        else {
            if (!await confirmSource(deps.get, w) || index(await deps.write.refresh())(w).length) {
                deps.emit({ ...details, action: 'review-changed' });
                continue;
            }
            const id = await deps.write.create(proposed);
            deps.emit({ ...details, action: 'created', id });
        }
    }
    for (const item of world) {
        const row = registryRow(item.id, item.claims);
        if (row.ranked.host === 'Q118' && row.types.includes('Q10') && !found.has(item.id) &&
            row.ranked.site && hostname(row.ranked.site).includes(options.filter))
            deps.emit({ action: 'unmatched-not-offline', id: item.id, site: row.ranked.site });
    }
    return summary;
}
