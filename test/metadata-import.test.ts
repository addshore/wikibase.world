import assert from 'node:assert/strict';
import test from 'node:test';
import { planMetadataImport as audit, type Inputs } from '../src/rewrite/metadata-import.js';
import { loadMetadata, type Metadata } from '../src/rewrite/sources/metadata.js';
import { readCloud, readWorld, safeImportError as safeAuditError, type World } from '../src/rewrite/sources/metadata-registry.js';
import { runMetadataImport, parseImportArgs } from '../src/rewrite/metadata-import-runner.js';

const root = 'https://sample-project.wikibase.cloud';
function record(id = '13', url = root): Metadata {
    return { id, wikibaseType: 'CLOUD', urls: { baseUrl: url, actionApi: url + '/w/api.php' } };
}
function claim(datatype: string, value: string, rank = 'normal') {
    return { rank, mainsnak: { datatype, snaktype: 'value',
        datavalue: { value: datatype === 'wikibase-item' ? { id: value } : value } } };
}
function inputs(): Inputs {
    const w: World = { id: 'Q5', lastrevid: 123, claims: {
        P1: [claim('url', root + '/')], P49: [claim('url', root + '/wiki/Main_Page')],
        P3: [claim('wikibase-item', 'Q10')], P2: [claim('wikibase-item', 'Q8')],
        P54: [claim('external-id', '7')], P13: [claim('wikibase-item', 'Q54')],
    } };
    return { world: [w], cloud: [{ id: '7', url: root }], metadata: { listed: [record()], extra: [] } };
}

test('one strict Cloud match is a candidate, not a creation or write', () => {
    const data = inputs();
    assert.equal(audit(data).results[0].outcome, 'candidate-link');
    data.world[0].claims.P53 = [claim('external-id', '13')];
    assert.equal(audit(data).results[0].outcome, 'existing-url');
});

test('ambiguous local identity, historical claims, occupied IDs, status and no-value all block matching', () => {
    for (const change of [
        { P1: [claim('url', root, 'deprecated')] }, { P1: [claim('url', root), claim('url', root + '/foo')] },
        { P53: [claim('external-id', '82', 'deprecated')] }, { P53: [{ rank: 'normal', mainsnak: { datatype: 'external-id', snaktype: 'novalue' } }] },
        { P3: [] }, { P2: [] }, { P13: [claim('wikibase-item', 'Q57')] }, { P54: [claim('external-id', '8')] },
        { P49: [claim('url', root + '.other/wiki/Home')] },
    ]) {
        const data = inputs();
        Object.assign(data.world[0].claims, change);
        assert.equal(audit(data).summary.counts['candidate-link'], undefined);
    }
});

test('paths, prefix domains, scheme, ports, credentials and malformed URLs are not matches', () => {
    for (const url of [root + '/base', root + '.org', root.replace('https:', 'http:'), root + ':1234',
        'https://fake@' + root.slice(8), 'blar', 'https://', root + '?a=b', root + '/a/..']) {
        const data = inputs();
        data.metadata.listed[0].urls.baseUrl = url;
        assert.notEqual(audit(data).results[0].outcome, 'candidate-link');
    }
});

test('cross-source host and ID collisions are held', () => {
    for (const change of [
        (d: Inputs) => d.world.push({ ...d.world[0], id: 'Q9' }),
        (d: Inputs) => d.world.push({ id: 'Q9', lastrevid: 1, claims: { P54: d.world[0].claims.P54 } }),
        (d: Inputs) => d.metadata.listed.push(record('14', root + '/')),
        (d: Inputs) => d.cloud.push({ id: '8', url: root }),
        (d: Inputs) => { d.metadata.listed[0].urls.actionApi = null; },
    ]) {
        const data = inputs();
        change(data);
        assert.equal(audit(data).summary.counts['candidate-link'], undefined);
    }
});

function replies(...payloads: unknown[]): typeof fetch {
    return async (url, init) => {
        assert.equal(new URL(String(url)).origin, 'https://wikibase-metadata.wmcloud.org');
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.method ?? 'GET', 'GET');
        assert.ok(payloads.length);
        return Response.json(payloads.shift());
    };
}

const list = { data: { wikibaseList: { meta: { totalCount: 1 }, data: [record()] } } };
test('a filtered-out ID is resolved directly and participates in collision checks', async () => {
    const data = inputs();
    data.world[0].claims.P53 = [claim('external-id', '75')];
    data.metadata = await loadMetadata(['13', '75'], replies(list, { data: { v75: record('75') } }), async () => {});
    const report = audit(data);
    assert.equal(report.summary.directOnly, 1);
    assert.deepEqual(report.results.map(r => r.outcome), ['review-host', 'review-existing']);
    assert.deepEqual(report.issues, []);
});

test('null direct lookup remains an unresolved issue', async () => {
    const data = inputs();
    data.world[0].claims.P53 = [claim('external-id', '75')];
    data.metadata = await loadMetadata(['75'], replies(list, { data: { v75: null } }), async () => {});
    assert.equal(audit(data).issues[0].reason, 'unresolved');
});

test('incomplete GraphQL, duplicate IDs, invalid aliases and mismatched totals fail closed', async () => {
    for (const payload of [{ ...list, errors: [{}] }, { data: { wikibaseList: { meta: { totalCount: 2 }, data: [record()] } } },
        { data: { wikibaseList: { meta: { totalCount: 2 }, data: [record(), record()] } } }]) {
        await assert.rejects(loadMetadata([], replies(payload)));
    }
    await assert.rejects(loadMetadata(['75'], replies(list, { data: { v75: record('76') } })));
    await assert.rejects(loadMetadata(['75'], replies(list, { data: {} })));
});

test('the CLI rejects --write before it can read any source', async () => {
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/rewrite/cli/import-metadata.ts', '--write'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /explicit positive limit/);
});

const timeout = () => { throw new DOMException('https://secret:password@redacted.example/', 'TimeoutError'); };
const badJson = () => new Response('private response text', { status: 200 });
const inaccessible = () => new Response('server error with private data', { status: 503 });
async function verifyFailure(action: Promise<unknown>, expected: string) {
    await assert.rejects(action, (error: unknown) => {
        assert.equal(safeAuditError(error), expected);
        return true;
    });
}

test('Metadata list and direct batch errors identify the failed phase without service text', async () => {
    await verifyFailure(loadMetadata([], timeout), 'Metadata list: request timed out or aborted');
    await verifyFailure(loadMetadata([], async () => badJson()), 'Metadata list: invalid JSON');
    await verifyFailure(loadMetadata([], async () => inaccessible(), async () => {}), 'Metadata list: HTTP 503 after 4 attempts');
    await verifyFailure(loadMetadata(['75'], replies(list, { errors: [{ message: 'Private service text' }], data: {} })),
        'Metadata direct batch 1 (IDs 75): incomplete GraphQL response');
    await verifyFailure(loadMetadata(['75'], async (url, init) => {
        if (new URL(String(url)).searchParams.get('query')!.includes('wikibaseList')) return replies(list)(url, init);
        return timeout();
    }), 'Metadata direct batch 1 (IDs 75): request timed out or aborted');
});

test('World namespace, allpages and entity-batch errors identify phase without service details', async () => {
    await verifyFailure(readWorld(timeout), 'World namespace lookup: request timed out or aborted');
    const namespace = { query: { namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } } } };
    const allpages = { query: { allpages: [{ title: 'Item:Q5' }] } };
    function worldReplies(...responses: Response[]): typeof fetch {
        return async () => responses.shift() ?? timeout();
    }
    await verifyFailure(readWorld(worldReplies(Response.json(namespace), inaccessible())), 'World allpages page 1: HTTP 503');
    await verifyFailure(readWorld(worldReplies(Response.json(namespace), Response.json(allpages), badJson())),
        'World entity batch 1 (IDs Q5): invalid JSON');
    await verifyFailure(readWorld(worldReplies(Response.json(namespace), Response.json(allpages))),
        'World entity batch 1 (IDs Q5): request timed out or aborted');
});

test('Cloud pagination failures identify the page and suppress remote details', async () => {
    await verifyFailure(readCloud(timeout), 'Cloud page 1: request timed out or aborted');
    await verifyFailure(readCloud(async () => inaccessible()), 'Cloud page 1: HTTP 503');
    await verifyFailure(readCloud(async () => Response.json({ error: 'secret service reply' })),
        'Cloud page 1: request or response validation failed');
    await verifyFailure(readCloud(async url => {
        if (new URL(String(url)).searchParams.get('page') !== '1') return timeout();
        return Response.json({
            data: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, domain: 'wiki' + i + '.wikibase.cloud' })),
            meta: { current_page: 1, last_page: 2, per_page: 100, total: 101, from: 1, to: 100 },
        });
    }), 'Cloud page 2: request timed out or aborted');
    assert.equal(safeAuditError(new Error('secret')), 'Metadata import failed: invalid data or unexpected error');
});

test('existing multiple valid IDs are preserved and never overwritten', () => {
    const data = inputs();
    data.world[0].claims.P53 = [claim('external-id', '13'), claim('external-id', '14')];
    data.metadata.listed.push(record('14'));
    assert.deepEqual(audit(data).results.map(r => r.outcome), ['existing-url', 'existing-url']);
});

test('URL-like aliases and www variants are collision guards, never positive matches', () => {
    const data = inputs();
    data.world.push({ id: 'Q9', lastrevid: 3, aliases: ['www.sample-project.wikibase.cloud'], claims: {} });
    assert.equal(audit(data).results[0].outcome, 'review-host');
});

test('write is explicit and uniquely bounded', () => {
    for (const args of [['--write'], ['--write', '--pairs=Q1:2,Q1:3'], ['--write', '--pairs=Q1:2,Q2:2'],
        ['--limit=0'], ['--limit=1', '--pairs=Q1:2,Q2:3'], ['--pairs=Q1:0'], ['--write', '--write']]) {
        assert.throws(() => parseImportArgs(args));
    }
    assert.deepEqual(parseImportArgs([]), { pairs: [], limit: 'all', write: false });
    assert.deepEqual(parseImportArgs(['--limit=all','--write']), { pairs: [], limit: 'all', write: true });
    assert.equal(parseImportArgs(['--limit=900','--write']).limit, 900);
});

function fixture() {
    const first = inputs();
    const second = structuredClone(first);
    const writes: unknown[] = [];
    const emitted: Record<string, unknown>[] = [];
    return { first, second, writes, emitted, deps: {
        world: async (phase: string) => phase === 'initial' ? first.world : second.world,
        cloud: async () => first.cloud,
        metadata: async () => ({ ...first.metadata, unresolved: [] }),
        current: async () => true,
        guard: { begin: async () => {}, refresh: async (world: World[]) => ({ world, changed: 0 }) },
        verify: async (_site: string) => root + '/wiki/Main_Page',
        write: async (pair: unknown, revision: number) => { writes.push({ pair, revision }); return revision + 1; },
        confirm: async () => {},
        emit: (r: Record<string, unknown>) => emitted.push(r),
    } };
}

test('same entry point dry-runs without writes and writes only explicit validated pairs', async () => {
    const f = fixture();
    await runMetadataImport(parseImportArgs([]), f.deps);
    assert.deepEqual(f.writes, []);
    assert.ok(f.emitted.some(r => r.action === 'verified-link' && r.item === 'Q5'));
    await runMetadataImport(parseImportArgs(['--write', '--pairs=Q5:13']), f.deps);
    assert.deepEqual(f.writes, [{ pair: { item: 'Q5', id: '13' }, revision: 123 }]);
});

test('hold stale revision, ID collision, no-value or verification failure without writing', async () => {
    for (const mutate of [
        (f: ReturnType<typeof fixture>) => f.second.world[0].lastrevid++,
        (f: ReturnType<typeof fixture>) => f.second.world.push({ id: 'Q8', lastrevid: 1, claims: { P53: [claim('external-id', '13')] } }),
        (f: ReturnType<typeof fixture>) => f.second.world[0].claims.P53 = [{ rank: 'normal', mainsnak: { snaktype: 'novalue', datatype: 'external-id' } }],
        (f: ReturnType<typeof fixture>) => { f.deps.verify = async () => 'https://foreign.wikibase.cloud/wiki/Missing'; },
        (f: ReturnType<typeof fixture>) => { f.deps.current = async () => false; },
    ]) {
        const f = fixture();
        mutate(f);
        await runMetadataImport(parseImportArgs(['--write', '--pairs=Q5:13']), f.deps);
        assert.deepEqual(f.writes, []);
    }
});

test('a readback failure logs attempted pair and reported revision but no confirmed link', async () => {
    const f = fixture();
    f.deps.confirm = async () => { throw Error('readback failed'); };
    await assert.rejects(runMetadataImport(parseImportArgs(['--write', '--pairs=Q5:13']), f.deps));
    assert.ok(f.emitted.some(r => r.action === 'attempting-link' && r.item === 'Q5' && r.id === '13'));
    assert.ok(f.emitted.some(r => r.action === 'write-reported' && r.revision === 124));
    assert.equal(f.emitted.some(r => r.action === 'linked'), false);
});

test('raw edit contains only P53 append, and readback accepts exact revision and single intended value', async () => {
    const { prepareMetadataLink, confirmMetadataLink } = await import('../src/rewrite/metadata-link-write.js');
    const pair = { item: 'Q5', id: '13' };
    const data = prepareMetadataLink(pair, 123);
    assert.deepEqual(data, { id: 'Q5', rawMode: true, baserevid: 123, claims: [{
        type: 'statement', rank: 'normal',
        mainsnak: { property: 'P53', snaktype: 'value', datatype: 'external-id', datavalue: { type: 'string', value: '13' } },
    }] });
    const accepted = { id: 'Q5', lastrevid: 124, claims: { P53: data.claims } };
    const get = (entity: unknown): typeof fetch => async url => {
        assert.equal(new URL(String(url)).searchParams.get('redirects'), 'no');
        return Response.json({ entities: { Q5: entity } });
    };
    await confirmMetadataLink(pair, 124, get(accepted));
    for (const entity of [{ ...accepted, lastrevid: 125 }, { ...accepted, id: 'Q6' },
        { ...accepted, claims: { P53: [...data.claims, ...data.claims] } },
        { ...accepted, claims: { P53: [] } }]) {
        await assert.rejects(confirmMetadataLink(pair, 124, get(entity)), /Q5:13.*124/);
    }
});

test('automatic full plan verifies each candidate once and holds individual failures, no repeated directory reads per item', async () => {
    const f = fixture();
    for (let i = 6; i < 306; i++) {
        const site = 'https://candidate-' + i + '.wikibase.cloud';
        const item = structuredClone(f.first.world[0]);
        item.id = 'Q' + i;
        item.claims.P1 = [claim('url', site)];
        item.claims.P49 = [claim('url', site + '/wiki/Main_Page')];
        item.claims.P54 = [claim('external-id', String(i + 1000))];
        f.first.world.push(item);
        f.second.world.push(structuredClone(item));
        f.first.cloud.push({ id: String(i + 1000), url: site });
        f.first.metadata.listed.push(record(String(i + 10000), site));
    }
    let reads = 0;
    let verifies = 0;
    const prior = f.deps.metadata;
    f.deps.metadata = async () => { reads++; return prior(); };
    f.deps.verify = async site => {
        verifies++;
        if (site.includes('candidate-6.')) return site + '/not-wiki/Wrong';
        return new URL('/wiki/Main_Page', site).href;
    };
    await runMetadataImport(parseImportArgs(['--limit=all', '--write']), f.deps);
    assert.equal(f.writes.length, 300);
    assert.equal(reads, 2);
    assert.equal(verifies, 301);
    assert.equal(f.emitted.filter(r => r.action === 'review-verification-failed').length, 1);
});

test('public Cloud user test names remain eligible, non-Cloud types are held', () => {
    const data = inputs();
    const site = 'https://sandbox.wikibase.cloud';
    data.world[0].claims.P1 = [claim('url', site)];
    data.world[0].claims.P49 = [claim('url', site + '/wiki/Main_Page')];
    data.cloud[0].url = site;
    data.metadata.listed[0] = record('13', site);
    assert.equal(audit(data).results[0].outcome, 'candidate-link');
    data.metadata.listed[0].wikibaseType = 'TEST';
    assert.equal(audit(data).results[0].reason, 'identity-or-status');
});

test('incomplete refreshed Metadata aborts before verification or edits', async () => {
    const f = fixture();
    let reads = 0;
    const prior = f.deps.metadata;
    f.deps.metadata = async () => { if (++reads === 2) throw Error('partial'); return prior(); };
    await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all','--write']), f.deps));
    assert.deepEqual(f.writes, []);
});

test('guard reads server-clock overlap, full continuation and external changed entities; ignores exact own revision', async () => {
    const { createRegistryGuard } = await import('../src/rewrite/sources/metadata-registry.js');
    const world = inputs().world;
    const times = ['2026-12-31T09:00:00Z','2026-12-31T09:01:00Z','2026-12-31T09:01:01Z'];
    const payloads = [
        { curtimestamp: times[0] },
        { curtimestamp: times[1], query: { recentchanges: [{ title: 'Item:Q5', revid: 124, timestamp: times[1] }, { title: 'Item:Q9', revid: 32, timestamp: times[1] }] }, continue: { continue: '-||', rccontinue: 'x' } },
        { curtimestamp: times[2], query: { recentchanges: [{ title: 'Item:Q10', revid: 33, timestamp: times[2] }] } },
        { entities: { Q9: { id: 'Q9', type: 'item', lastrevid: 32, claims: { P53: [claim('external-id', '13')] } }, Q10: { missing: '' } } },
    ];
    const urls: URL[] = [];
    const guard = createRegistryGuard(async url => {
        urls.push(new URL(String(url)));
        return Response.json(payloads.shift());
    });
    await guard.begin();
    const result = await guard.refresh(world, new Map([['Q5',124]]));
    assert.equal(urls[1].searchParams.get('rcstart'), '2026-12-31T08:58:00Z');
    assert.equal(urls[2].searchParams.get('rccontinue'), 'x');
    assert.equal(urls[3].searchParams.get('ids'), 'Q9|Q10');
    assert.equal(result.changed, 2);
    assert.equal(audit({ ...inputs(), world: result.world }).results[0].outcome, 'review-existing');
});

test('guard fails closed on incomplete or repeated recentchanges pages', async () => {
    const { createRegistryGuard } = await import('../src/rewrite/sources/metadata-registry.js');
    const timestamp = '2026-12-31T09:00:00Z';
    let calls = 0;
    const guard = createRegistryGuard(async () => Response.json(++calls === 1 ? { curtimestamp: timestamp } :
        { curtimestamp: timestamp, query: { recentchanges: [] }, continue: { continue: '-||', rccontinue: 'repeat' } }));
    await guard.begin();
    await assert.rejects(guard.refresh(inputs().world, new Map()), /invalid continuation/);
});

test('guard holds a newly reused ID or host and continues independent candidates', async () => {
    const f = fixture();
    const other = structuredClone(f.first.world[0]);
    other.id = 'Q6';
    other.claims.P1 = [claim('url', 'https://another-project.wikibase.cloud')];
    other.claims.P49 = [claim('url', 'https://another-project.wikibase.cloud/wiki/Main_Page')];
    other.claims.P54 = [claim('external-id', '8')];
    f.first.world.push(other);
    f.second.world.push(structuredClone(other));
    f.first.cloud.push({ id: '8', url: 'https://another-project.wikibase.cloud' });
    f.first.metadata.listed.push(record('14', 'https://another-project.wikibase.cloud'));
    await runMetadataImport(parseImportArgs(['--limit=all','--write']), {
        ...f.deps,
        verify: async s => s + '/wiki/Main_Page',
        guard: {
            begin: async () => {},
            refresh: async world => ({ world: [...world, { id: 'Q8', lastrevid: 1, claims: { P53: [claim('external-id', '13')] } }], changed: 1 }),
        },
    });
    assert.deepEqual(f.writes, [{ pair: { item: 'Q6', id: '14' }, revision: 123 }]);
});

test('siteinfo strict concept base, script path, empty advertised Main Page, redirect and absent Wikibase namespaces', async () => {
    const { verifyMetadataCandidate } = await import('../src/rewrite/metadata-verify.js');
    const payload = { query: { general: { server: root, generator: 'MediaWiki 1.43.0', scriptpath: '/w', mainpage: 'Main Page',
        articlepath: '/wiki/$1', base: root + '/wiki/Main_Page', 'wikibase-conceptbaseuri': root + '/entity/' },
    namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' }, 122: { id: 122, defaultcontentmodel: 'wikibase-property' } } } };
    assert.equal(await verifyMetadataCandidate(root, async (_url, init) => {
        assert.equal(init?.redirect, 'error');
        return Response.json(payload);
    }), root + '/wiki/Main_Page');
    for (const general of [
        { scriptpath: '/other' }, { 'wikibase-conceptbaseuri': 'https://different.wikibase.cloud/entity/' },
        { mainpage: '' }, { base: root + '/wiki/Missing' },
    ]) {
        await assert.rejects(verifyMetadataCandidate(root, async () => Response.json({
            query: { ...payload.query, general: { ...payload.query.general, ...general } },
        })));
    }
    await assert.rejects(verifyMetadataCandidate(root, async () => Response.json({ query: { ...payload.query, namespaces: {} } })));
    await assert.rejects(verifyMetadataCandidate(root, async () => new Response('', { status: 429 })), /429/);
});

test('public snapshot transport redirect policy rejects strict identity redirects without changing default', async () => {
    const { snapshotRedirectTarget } = await import('../src/snapshot-network.js');
    const current = new URL(root + '/w/api.php');
    const redirect = new Response(null, { status: 302, headers: { location: '/other' } });
    assert.equal(snapshotRedirectTarget(current, redirect)?.href, root + '/other');
    assert.throws(() => snapshotRedirectTarget(current, redirect, 'error'), /Unexpected API redirect/);
    assert.equal(snapshotRedirectTarget(current, new Response('{}'), 'error'), null);
});

test('rerunning automatic import on confirmed post-write state does not verify or write the occupied P53 again', async () => {
    const f = fixture();
    let verification = 0;
    const deps = {
        ...f.deps,
        world: async () => structuredClone(f.first.world),
        verify: async () => { verification++; return root + '/wiki/Main_Page'; },
        write: async (pair: { item: string; id: string }, revision: number) => {
            const w = f.first.world.find(w => w.id === pair.item)!;
            w.claims.P53 = [claim('external-id', pair.id)];
            w.lastrevid = revision + 1;
            return w.lastrevid;
        },
    };
    await runMetadataImport(parseImportArgs(['--limit=all', '--write']), deps);
    assert.equal(f.first.world[0].claims.P53[0].mainsnak.datavalue?.value, '13');
    await runMetadataImport(parseImportArgs(['--limit=all', '--write']), deps);
    assert.equal(verification, 1);
    assert.equal(f.emitted.filter(r => r.action === 'linked').length, 1);
});

test('equivalent MediaWiki title punctuation encoding is accepted but encoded path separators or foreign origins are not', async () => {
    const { sameMainPageUrl } = await import('../src/rewrite/metadata-verify.js');
    assert.equal(sameMainPageUrl(root + '/wiki/Project%3AHome', root + '/wiki/Project:Home'), true);
    assert.equal(sameMainPageUrl(root + '/wiki/Caf%C3%A9', root + '/wiki/Café'), true);
    assert.equal(sameMainPageUrl(root + '/wiki/A%2FB', root + '/wiki/A/B'), false);
    assert.equal(sameMainPageUrl(root + '/wiki/Main_Page', 'https://elsewhere.wikibase.cloud/wiki/Main_Page'), false);
    assert.equal(sameMainPageUrl(root + '/wiki/Main_Page', root + '/wiki/Main_Page?x=1'), false);
});

test('rate limit honours long Retry-After by stopping incomplete, rather than probing next site', async () => {
    const { MetadataSiteRateLimit } = await import('../src/rewrite/metadata-verify.js');
    const f = fixture();
    let probes = 0;
    await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all']), {
        ...f.deps,
        verify: async () => { probes++; throw new MetadataSiteRateLimit(180_000); },
    }), /Metadata import incomplete/);
    assert.equal(probes, 1);
    assert.ok(f.emitted.some(r=>r.action==='run-incomplete'));
});

test('same-origin main-page title changes are informational and P53 is still linked', async () => {
    const f = fixture();
    f.deps.verify = async () => root + '/wiki/Bonvenon_!';
    await runMetadataImport(parseImportArgs(['--limit=all', '--write']), f.deps);
    const drift = f.emitted.find(r => r.action === 'stale-main-page');
    assert.equal(drift?.recordedMainPage, root + '/wiki/Main_Page');
    assert.equal(drift?.observedMainPage, root + '/wiki/Bonvenon_!');
    assert.equal(f.emitted.filter(r => r.action === 'verified-link').length, 1);
    assert.deepEqual(f.writes, [{ pair: { item: 'Q5', id: '13' }, revision: 123 }]);
    assert.equal(f.first.world[0].claims.P49[0].mainsnak.datavalue?.value, root + '/wiki/Main_Page');
});

test('encoded equivalent titles do not produce a drift report', async () => {
    const f = fixture();
    f.first.world[0].claims.P49 = [claim('url', root + '/wiki/Project:Home')];
    f.second.world[0].claims.P49 = [claim('url', root + '/wiki/Project:Home')];
    f.deps.verify = async () => root + '/wiki/Project%3AHome';
    await runMetadataImport(parseImportArgs(['--limit=all']), f.deps);
    assert.equal(f.emitted.filter(r => r.action === 'stale-main-page').length, 0);
    assert.equal(f.emitted.filter(r => r.action === 'verified-link').length, 1);
});

test('malformed, unsafe, missing, ambiguous and different-path main-page claims stay held', async () => {
    for (const bad of [
        root + '/wiki/', root + '/other/Main_Page', root + '/wiki/Main_Page?x=1', root + '/wiki/Main_Page#section',
        root + '/wiki/Main_Page?', root + '/wiki/%', root + '/wiki/A%2FB', root + '/wiki/A%5CB', root + '/wiki/%2e%2e/Main_Page',
        root + '/wiki/../wiki/Home', root + '/wiki//Home', root + '/wiki/ ', root + '/wiki/%00',
        'https://foreign.wikibase.cloud/wiki/Home', root.replace('https:', 'http:') + '/wiki/Home',
    ]) {
        const f = fixture();
        f.first.world[0].claims.P49 = [claim('url', bad)];
        f.second.world[0].claims.P49 = [claim('url', bad)];
        assert.equal(audit(f.first).results[0].outcome, 'review-link', bad);
        await runMetadataImport(parseImportArgs(['--limit=all','--write']), f.deps);
        assert.deepEqual(f.writes, []);
        // Also reject an invalid advertised URL when the recorded P49 is valid.
        const g = fixture();
        g.deps.verify = async () => bad;
        await runMetadataImport(parseImportArgs(['--limit=all','--write']), g.deps);
        assert.deepEqual(g.writes, []);
    }
    for (const bad of [[], [claim('url', root + '/wiki/Main_Page'), claim('url', root + '/wiki/Other')]]) {
        const f = fixture();
        f.first.world[0].claims.P49 = bad;
        assert.equal(audit(f.first).results[0].outcome, 'review-link');
    }
});

test('write failure emits bounded stage, counts and diagnostics then stops without retry', async () => {
    for (const scenario of [
        { stage: 'write-request', error: Object.assign(Error('SECRET message'), { status: 503, headers: new Headers({ 'Retry-After': '31', Authorization: 'SECRET' }), context: { body: 'SECRET' } }), expected: { httpStatus: 503, retryAfterSeconds: 31 } },
        { stage: 'write-request', error: Object.assign(Error('SECRET response'), { name: 'maxlag', statusCode: 500, body: { error: { code: 'maxlag', lag: 9.1, info: 'SECRET' } } }), expected: { mediawikiCode: 'maxlag', libraryStatus: 500, maxlagSeconds: 9.1 } },
        { stage: 'write-request', error: Object.assign(Error('https://SECRET'), { name: 'SECRET', statusCode: 'SECRET', headers: { 'retry-after': 'SECRET' }, body: { error: { code: 'SECRET' } } }), expected: {} },
        { stage: 'pre-write-revision-check', error: Object.assign(new TypeError('SECRET'), { cause: { code: 'ECONNRESET' } }), expected: { networkCode: 'ECONNRESET' } },
        { stage: 'readback-confirmation', error: new Error('SECRET'), expected: { reportedRevision: 124 } },
    ]) {
        const f = fixture();
        const progress: string[] = [];
        let attempts = 0;
        const deps = { ...f.deps, progress: (m: string) => progress.push(m),
            current: async () => { if (scenario.stage === 'pre-write-revision-check') throw scenario.error; return true; },
            write: async () => { attempts++; if (scenario.stage === 'write-request') throw scenario.error; return 124; },
            confirm: async () => { if (scenario.stage === 'readback-confirmation') throw scenario.error; },
        };
        await assert.rejects(runMetadataImport(parseImportArgs(['--write','--pairs=Q5:13']), deps), /write failure/);
        const failure = f.emitted.find(r => r.action === 'write-failed')!;
        assert.ok(failure);
        assert.equal(failure.item,'Q5'); assert.equal(failure.id,'13'); assert.equal(failure.stage,scenario.stage);
        assert.equal(failure.baseRevision,123); assert.equal(failure.linked,0); assert.equal(failure.checked,1); assert.equal(failure.unprocessed,0);
        for (const [k,v] of Object.entries(scenario.expected)) assert.equal(failure[k],v);
        assert.equal(attempts, scenario.stage === 'pre-write-revision-check' ? 0 : 1);
        assert.equal(f.emitted.filter(r=>r.action==='linked').length,0);
        assert.equal(f.emitted.at(-1)?.action,'run-incomplete');
        assert.ok(progress.some(m=>m.includes('write-failed')));
        assert.ok(!JSON.stringify([f.emitted, progress]).includes('SECRET'));
    }
});

test('readback diagnostics preserve HTTP and revision mismatches without body data', async () => {
    const { confirmMetadataLink } = await import('../src/rewrite/metadata-link-write.js');
    const { describeWriteError } = await import('../src/rewrite/metadata-write-diagnostics.js');
    const pair = { item: 'Q5', id: '13' };
    const check = async (response: Response, expected: Record<string,unknown>) => {
        await assert.rejects(confirmMetadataLink(pair,124,async ()=> response), (error: unknown) => {
            const diag = describeWriteError(error);
            for (const [k,v] of Object.entries(expected)) assert.equal(diag[k],v);
            assert.ok(!JSON.stringify(diag).includes('SECRET'));
            return true;
        });
    };
    await check(new Response('SECRET',{status:429,headers:{'Retry-After':'90'}}),{httpStatus:429,retryAfterSeconds:90});
    await check(Response.json({entities:{Q5:{id:'Q5',lastrevid:125,claims:{}}},password:'SECRET'}),{httpStatus:200,classification:'readback-mismatch',observedRevision:125});
    await check(Response.json({error:{code:'maxlag',lag:11,info:'SECRET'}}),{httpStatus:200,classification:'mediawiki-api',mediawikiCode:'maxlag',maxlagSeconds:11});
});

test('failure summary distinguishes confirmed, held, failed and unprocessed pairs', async () => {
    const f = fixture();
    for (let i=6; i<=8; i++) {
        const site = 'https://candidate-' + i + '.wikibase.cloud';
        const item = structuredClone(f.first.world[0]);
        item.id = 'Q'+i;
        item.claims.P1 = [claim('url',site)];
        item.claims.P49 = [claim('url',site+'/wiki/Main_Page')];
        item.claims.P54 = [claim('external-id',String(i+1000))];
        f.first.world.push(item);
        f.second.world.push(structuredClone(item));
        f.first.cloud.push({ id:String(i+1000),url:site });
        f.first.metadata.listed.push(record(String(i+10000),site));
    }
    const attempted: string[] = [];
    await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all','--write']), {
        ...f.deps,
        verify: async site => site.includes('candidate-6.') ? undefined : new URL('/wiki/Main_Page',site).href,
        write: async (pair,revision) => { attempted.push(pair.item); if (pair.item==='Q7') throw Error('lost response'); return revision+1; },
    }), /write failure/);
    assert.deepEqual(attempted,['Q5','Q7']);
    const row=f.emitted.find(r=>r.action==='write-failed')!;
    assert.deepEqual([row.selected,row.checked,row.linked,row.held,row.unprocessed],[4,3,1,1,1]);
});

test('a real edit HTTP 429 retries only after cooldown, exact fresh identity and final revision checks', async () => {
    const { MetadataWriteDiagnosticError } = await import('../src/rewrite/metadata-write-diagnostics.js');
    const f = fixture();
    const events: string[] = [];
    const waits: number[] = [];
    let t = 0;
    let attempt = 0;
    await runMetadataImport(parseImportArgs(['--limit=all','--write']), {
        ...f.deps,
        now: () => t,
        backoff: async ms => { waits.push(ms); t += ms; events.push('wait'); },
        guard: { ...f.deps.guard, refresh: async world => { events.push('guard'); return { world, changed: 0 }; } },
        recheck429: async () => { events.push('fresh'); return { world: structuredClone(f.first.world[0]), metadata: structuredClone(f.first.metadata.listed[0]) }; },
        verify: async () => { events.push('verify'); return root+'/wiki/Main_Page'; },
        current: async () => { events.push('current'); return true; },
        write: async (_,revision) => { events.push('post'); attempt++; if (attempt < 3) throw new MetadataWriteDiagnosticError({ httpStatus:429, requestAction:'wbeditentity', retryAfterSeconds: attempt === 1 ? 4 : 1 }); return revision+1; },
        confirm: async (_,revision) => { assert.equal(revision,124); events.push('confirm'); },
    });
    assert.deepEqual(waits,[4000,2000]);
    assert.deepEqual(events,['guard','verify','current','post','wait','verify','guard','fresh','current','post','wait','verify','guard','fresh','current','post','confirm']);
    assert.equal(f.emitted.filter(r=>r.action==='write-rate-limited').length,2);
    assert.equal(f.emitted.filter(r=>r.action==='linked').length,1);
});

test('a saved exact link is recovered and read back after 429 without another POST', async () => {
    const { MetadataWriteDiagnosticError } = await import('../src/rewrite/metadata-write-diagnostics.js');
    const f=fixture();
    let posts=0, confirmations=0;
    await runMetadataImport(parseImportArgs(['--limit=all','--write']), {
        ...f.deps, backoff: async()=>{},
        write: async ()=>{ posts++; throw new MetadataWriteDiagnosticError({httpStatus:429, requestAction:'wbeditentity'}); },
        recheck429: async()=>{const w=structuredClone(f.first.world[0]);w.lastrevid=124;w.claims.P53=[claim('external-id','13')];return {world:w,metadata:f.first.metadata.listed[0]};},
        confirm: async(_,revision)=>{ confirmations++;assert.equal(revision,124); },
    });
    assert.equal(posts,1);assert.equal(confirmations,1);
    assert.ok(f.emitted.some(r=>r.action==='write-recovered'));
    assert.ok(f.emitted.some(r=>r.action==='linked'&&r.recovered===true));
});

test('no replay for uncertain or conflicting recovery states, excessive delay, and synthetic/auth 429', async () => {
    const { MetadataWriteDiagnosticError } = await import('../src/rewrite/metadata-write-diagnostics.js');
    for(const kind of ['occupied','new-revision','metadata-changed','identity-changed','site-changed','collision','no-proof','check-changed','excessive','synthetic','auth','network']){
        const f=fixture();let posts=0,checks=0,guardCalls=0,siteCalls=0;
        const diagnostic: Record<string,string|number> = kind==='synthetic'?{libraryStatus:429,requestAction:'wbeditentity'}:
            kind==='auth'?{httpStatus:429,requestAction:'login'}:
                kind==='network'?{classification:'network',requestAction:'wbeditentity'}:{httpStatus:429,requestAction:'wbeditentity',retryAfterSeconds:kind==='excessive'?30000:0};
        await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all','--write']), {
            ...f.deps,backoff:async()=>{},
            verify:async()=>{siteCalls++;return kind==='site-changed'&&siteCalls>1?'https://different.wikibase.cloud/wiki/Main_Page':root+'/wiki/Main_Page';},
            guard:{...f.deps.guard, refresh:async world=>{guardCalls++;return {world:kind==='collision'&&guardCalls>1?[...world,{id:'Q99',lastrevid:1,claims:{P53:[claim('external-id','13')]}}]:world,changed:0};}},
            current:async()=>{checks++;return kind!=='check-changed'||checks===1;},
            write:async()=>{posts++;throw new MetadataWriteDiagnosticError(diagnostic);},
            recheck429:async()=>{
                if(kind==='no-proof') throw Error('no fresh response');
                const world=structuredClone(f.first.world[0]), metadata=structuredClone(f.first.metadata.listed[0]);
                if(kind==='occupied')world.claims.P53=[claim('external-id','999')];
                if(kind==='new-revision')world.lastrevid++;
                if(kind==='metadata-changed')metadata.urls.baseUrl='https://different.wikibase.cloud';
                if(kind==='identity-changed')world.claims.P54=[claim('external-id','999')];
                return {world,metadata};
            },
        }),/write failure/,kind);
        assert.equal(posts,1,kind);
        assert.ok(!f.emitted.some(r=>r.action==='linked'),kind);
    }
});

test('actual guarded writer recovery and throttled readback only retry the needed request', async () => {
    const { default: WBEdit }=await import('wikibase-edit');
    const { observeMetadataWrite }=await import('../src/rewrite/metadata-write-diagnostics.js');
    const { confirmMetadataLink, prepareMetadataLink }=await import('../src/rewrite/metadata-link-write.js');
    const { createCloudRegistryFetch }=await import('../src/rewrite/cloud-registry-fetch.js');
    const f=fixture(),original=globalThis.fetch;
    let auth=0,posts=0,gets=0,t=0;
    const waits:number[]=[];
    globalThis.fetch=async input=>{
        const action=new URL(String(input)).searchParams.get('action');
        if(action==='login') return Response.json(++auth===1?{login:{token:'SECRET'}}:{login:{result:'Success'}},{headers:{'set-cookie':'wiki_session='+'a'.repeat(32)}});
        if(action==='query')return Response.json({query:{tokens:{csrftoken:'a'.repeat(42)}}});
        assert.equal(action,'wbeditentity');
        posts++;
        if(posts===1)return new Response('<html>SECRET</html>',{status:429,headers:{'Retry-After':'12'}});
        return Response.json({success:1,entity:{id:'Q5',lastrevid:124}});
    };
    const wait=async(ms:number)=>{waits.push(ms);t+=ms;};
    const get= createCloudRegistryFetch({origin:'https://wikibase.world',now:()=>t,sleep:wait,log:()=>{},
        metadata429:true,maxRequestTimeMs:360000,
        fetch:async(input,init)=>{
            assert.equal(new URL(String(input)).searchParams.get('action'),'wbgetentities');
            assert.equal(init?.method??'GET','GET');gets++;
            if(gets===1)return new Response('<html>SECRET</html>',{status:429,headers:{'Retry-After':'18'}});
            return Response.json({entities:{Q5:{id:'Q5',lastrevid:124,claims:{P53:prepareMetadataLink({item:'Q5',id:'13'},123).claims}}}});
        }});
    try{
        const edit=WBEdit({instance:'https://wikibase.world',wgScriptPath:'w',credentials:{username:'Addbot',password:'SECRET'},bot:true,maxlag:5,autoRetry:false});
        await runMetadataImport(parseImportArgs(['--limit=all','--write']),{
            ...f.deps,now:()=>t,backoff:wait,
            write:async(pair,revision)=>observeMetadataWrite(async()=>{
                const response=await edit.entity.edit(prepareMetadataLink(pair,revision));
                assert.equal(response.success,1);return response.entity!.lastrevid!;
            }),
            recheck429:async()=>({world:structuredClone(f.first.world[0]),metadata:structuredClone(f.first.metadata.listed[0])}),
            confirm:(pair,rev)=>confirmMetadataLink(pair,rev,get('pre-write-recheck')),
        });
        assert.equal(posts,2);assert.equal(gets,2);assert.deepEqual(waits,[12000,18000]);
        assert.equal(f.emitted.filter(r=>r.action==='linked').length,1);
        assert.ok(!JSON.stringify(f.emitted).includes('SECRET'));
    } finally {globalThis.fetch=original;}
});

test('siteinfo 429 during edit recovery waits and then refreshes identity before replay', async () => {
    const { MetadataSiteRateLimit }=await import('../src/rewrite/metadata-verify.js');
    const { MetadataWriteDiagnosticError }=await import('../src/rewrite/metadata-write-diagnostics.js');
    const f=fixture();let calls=0,posts=0;const waits:number[]=[];
    await runMetadataImport(parseImportArgs(['--limit=all','--write']),{
        ...f.deps,backoff:async ms=>{waits.push(ms);},
        write:async()=>{if(++posts===1)throw new MetadataWriteDiagnosticError({httpStatus:429,requestAction:'wbeditentity'});return 124;},
        verify:async()=>{if(++calls===2)throw new MetadataSiteRateLimit(15000,18000);return root+'/wiki/Main_Page';},
        recheck429:async()=>{assert.equal(calls,3);return {world:f.first.world[0],metadata:f.first.metadata.listed[0]};},
    });
    assert.equal(posts,2);assert.deepEqual(waits,[1000,18000]);
    assert.ok(f.emitted.some(r=>r.action==='retry-site-rate-limited'));
});

test('permanent edit throttling is bounded by eight progressive cooldowns and stops incomplete', async () => {
    const { MetadataWriteDiagnosticError }=await import('../src/rewrite/metadata-write-diagnostics.js');
    const f=fixture();let posts=0,t=0;const waits:number[]=[];
    await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all','--write']),{
        ...f.deps,now:()=>t,backoff:async ms=>{waits.push(ms);t+=ms;},
        write:async()=>{posts++;throw new MetadataWriteDiagnosticError({httpStatus:429,requestAction:'wbeditentity'});},
        recheck429:async()=>({world:f.first.world[0],metadata:f.first.metadata.listed[0]}),
    }),/write failure/);
    assert.equal(posts,9);assert.deepEqual(waits,[1000,2000,5000,15000,30000,60000,60000,60000]);
    assert.equal(f.emitted.filter(r=>r.action==='write-rate-limited').length,8);
    assert.equal(f.emitted.at(-1)?.action,'run-incomplete');
});

test('the next independent edit does not inherit a pacing penalty after recovery', async () => {
    const { MetadataWriteDiagnosticError }=await import('../src/rewrite/metadata-write-diagnostics.js');
    const f=fixture(),other=structuredClone(f.first.world[0]);
    const site='https://another-project.wikibase.cloud';
    other.id='Q6';other.claims.P1=[claim('url',site)];other.claims.P49=[claim('url',site+'/wiki/Main_Page')];other.claims.P54=[claim('external-id','8')];
    f.first.world.push(other);f.second.world.push(structuredClone(other));f.first.cloud.push({id:'8',url:site});f.first.metadata.listed.push(record('14',site));
    const waits:number[]=[];const posts:string[]=[];
    await runMetadataImport(parseImportArgs(['--limit=all','--write']),{
        ...f.deps,backoff:async ms=>{waits.push(ms);},
        verify:async s=>new URL('/wiki/Main_Page',s).href,
        write:async pair=>{posts.push(pair.item);if(posts.length===1)throw new MetadataWriteDiagnosticError({httpStatus:429,requestAction:'wbeditentity'});return 124;},
        recheck429:async()=>({world:f.first.world[0],metadata:f.first.metadata.listed[0]}),
    });
    assert.deepEqual(posts,['Q5','Q5','Q6']);
    assert.deepEqual(waits,[1000]);
});

test('HTTP Retry-After sixty seconds stops after three such cooldowns and rejects a longer header', async () => {
    const { MetadataWriteDiagnosticError }=await import('../src/rewrite/metadata-write-diagnostics.js');
    for (const [seconds, expected] of [[60,[60000,60000,60000]],[61,[]]] as const){
        const f=fixture(),waits:number[]=[];let posts=0;
        await assert.rejects(runMetadataImport(parseImportArgs(['--limit=all','--write']),{
            ...f.deps,backoff:async ms=>{waits.push(ms);},
            write:async()=>{posts++;throw new MetadataWriteDiagnosticError({httpStatus:429,requestAction:'wbeditentity',retryAfterSeconds:seconds});},
            recheck429:async()=>({world:f.first.world[0],metadata:f.first.metadata.listed[0]}),
        }),/write failure/);
        assert.deepEqual(waits,expected);assert.equal(posts,expected.length+1);
    }
});

test('metadata preflight does not amplify exhausted 429 but retains other transient handling', async () => {
    const { verifySnapshotRevision }=await import('../src/snapshot-write.js');
    const target={id:'Q5',lastrevid:123,site:'',claims:{}};
    const url=new URL('https://wikibase.world/w/api.php');
    let reads=0,waits=0;
    await assert.rejects(verifySnapshotRevision(url,target,async()=>{reads++;return new Response('',{status:429});},async()=>{waits++;},false),/HTTP 429/);
    assert.equal(reads,1);assert.equal(waits,0);
    reads=0;
    await verifySnapshotRevision(url,target,async()=>++reads===1?new Response('',{status:503}):Response.json({entities:{Q5:{id:'Q5',lastrevid:123}}}),async()=>{waits++;},false);
    assert.equal(reads,2);assert.equal(waits,1);
});
