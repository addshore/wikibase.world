import assert from 'node:assert/strict';
import test from 'node:test';
import { planMetadataImport as audit, type Inputs } from '../src/rewrite/metadata-import.js';
import { loadMetadata, type Metadata } from '../src/rewrite/sources/metadata.js';
import { readCloud, readWorld, safeImportError as safeAuditError, type World } from '../src/rewrite/sources/metadata-registry.js';
import { runMetadataImport, parseImportArgs } from '../src/rewrite/metadata-import-runner.js';

const root = 'https://example.wikibase.cloud';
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
    assert.match(result.stderr, /write requires explicit pairs/);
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
    data.world.push({ id: 'Q9', lastrevid: 3, aliases: ['www.example.wikibase.cloud'], claims: {} });
    assert.equal(audit(data).results[0].outcome, 'review-host');
});

test('write is explicit and uniquely bounded', () => {
    for (const args of [['--write'], ['--write', '--pairs=Q1:2,Q1:3'], ['--write', '--pairs=Q1:2,Q2:2'],
        ['--limit=200'], ['--limit=1', '--pairs=Q1:2,Q2:3'], ['--pairs=Q1:0'], ['--write', '--write']]) {
        assert.throws(() => parseImportArgs(args));
    }
    assert.deepEqual(parseImportArgs([]), { pairs: [], limit: 10, write: false });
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
        direct: async () => first.metadata.listed,
        verify: async () => root + '/wiki/Main_Page',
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

test('write stops before edits on stale revision, ID collision, no-value, direct lookup drift or verification failure', async () => {
    for (const mutate of [
        (f: ReturnType<typeof fixture>) => f.second.world[0].lastrevid++,
        (f: ReturnType<typeof fixture>) => f.second.world.push({ id: 'Q8', lastrevid: 1, claims: { P53: [claim('external-id', '13')] } }),
        (f: ReturnType<typeof fixture>) => f.second.world[0].claims.P53 = [{ rank: 'normal', mainsnak: { snaktype: 'novalue', datatype: 'external-id' } }],
        (f: ReturnType<typeof fixture>) => { f.deps.direct = async () => [record('13', 'https://different.wikibase.cloud')]; },
        (f: ReturnType<typeof fixture>) => { f.deps.verify = async () => root + '/wiki/Missing'; },
        (f: ReturnType<typeof fixture>) => { f.deps.direct = async () => { throw Error('overload'); }; },
    ]) {
        const f = fixture();
        mutate(f);
        await assert.rejects(runMetadataImport(parseImportArgs(['--write', '--pairs=Q5:13']), f.deps));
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
