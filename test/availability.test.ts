import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { reviewAvailability } from '../src/rewrite/availability.js';

function claim(value: unknown, rank = 'normal') {
    return { rank, mainsnak: { snaktype: 'value', datavalue: { value } } };
}
const losh = { P1: [claim('https://losh.ose-germany.de')], P3: [claim({ id: 'Q10' })], P13: [claim({ id: 'Q54' })] };
async function check(responses: number[], overrides = {}, body = '404 page not found\n') {
    const requests: string[] = [];
    const result = await reviewAvailability(' Q1475\r\n', async (url, init) => {
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.method ?? 'GET', 'GET');
        if (!requests.length && String(url).startsWith('https://wikibase.world/w/api.php?'))
            return Response.json({ entities: { Q1475: { id: 'Q1475', claims: { ...losh, ...overrides } } } });
        requests.push(String(url));
        const status = responses.shift();
        if (!status) throw Error('unavailable');
        return new Response(body, { status });
    }, async () => {});
    assert.equal(result.dryRun, true);
    assert.equal(requests.length, result.results[0].evidence.length);
    return result.results[0];
}

test('LOSH: only corroborated plain 404s warrant review, never permanent deletion', async () => {
    const row = await check([404, 404, 404]);
    assert.equal(row.outcome, 'review');
    assert.deepEqual(row.evidence.map(e => new URL(e.url).pathname), ['/api.php', '/w/api.php', '/']);
    assert.ok('proposed' in row && String(row.proposed).includes('Q72'));
    for (const status of [200, 301, 401, 403, 429, 500, 503, 0]) {
        assert.equal((await check([404, 404, status])).outcome, 'hold');
    }
    for (const body of ['Wiki not found', '<title>404 Not Found</title>', '{"error":"404 Not Found"}', 'Access denied'])
        assert.equal((await check([404, 404, 404], {}, body)).outcome, 'hold');
    assert.equal((await check([404, 404, 404], {}, 'Not found')).outcome, 'review');
});

test('skip ranked offline history, hosted wikis, ambiguous and unsafe URLs before probing', async () => {
    for (const status of ['Q72', 'Q57']) {
        const result = await check([], { P13: [...losh.P13, claim({ id: status }, 'preferred')] });
        assert.equal(result.outcome, 'hold');
        assert.equal(result.evidence.length, 1);
    }
    for (const overrides of [{ P2: [claim({ id: 'Q8' })] }, { P2: [claim({ id: 'Q118' })] },
        { P54: [claim('151')] }, { P1: [claim('https://abc.miraheze.org')] },
        { P1: [claim('https://127.0.0.1')] }, { P13: [...losh.P13, claim({ id: 'Q72' })] }]) {
        const result = await check([], overrides);
        assert.equal(result.outcome, 'hold');
        assert.equal(result.evidence.length, 0);
    }
});

test('reject malformed, unbounded and incomplete batches', async () => {
    for (const ids of ['', 'Q1,Q1', 'Q1\nQ2', '--write', Array.from({ length: 21 }, (_, i) => 'Q' + (i + 1)).join(',')])
        await assert.rejects(reviewAvailability(ids, async () => assert.fail()), /1–20/);
    await assert.rejects(reviewAvailability('Q1', async () => Response.json({ entities: {} })), /Incomplete/);
});

test('only accept positive same-host siteinfo, not challenge pages or unrelated domains', async () => {
    const info = (server: string) => JSON.stringify({ batchcomplete: true, query: { general: { server, sitename: 'LOSH' } } });
    assert.equal((await check([200], {}, info('//losh.ose-germany.de'))).outcome, 'reachable');
    assert.equal((await check([200], {}, info('https://other.example'))).outcome, 'hold');
    assert.equal((await check([200], {}, '<title>Sign in</title>')).outcome, 'hold');
});

test('full offline selection recognises local repository returns and stops at blocked provider index', async () => {
    const rows = [
        { id: 'Q1', claims: { ...losh, P13: [claim({ id: 'Q57' })] } },
        { id: 'Q2', claims: { ...losh, P1: [claim('https://abc.miraheze.org')], P2: [claim({ id: 'Q118' })], P13: [claim({ id: 'Q72' })] } },
        { id: 'Q3', claims: losh },
    ];
    const calls: string[] = [];
    const namespaces = { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } };
    const report = await reviewAvailability('offline', async input => {
        const url = new URL(String(input)); calls.push(url.href);
        if (url.hostname === 'wikibase.world') {
            if (url.searchParams.has('meta')) return Response.json({ query: { namespaces } });
            if (url.searchParams.has('list')) return Response.json({ query: { allpages: rows.map(r => ({ title: 'Item:' + r.id })) } });
            return Response.json({ entities: Object.fromEntries(rows.map(r => [r.id, r])) });
        }
        if (url.hostname === 'meta.miraheze.org') return new Response('', { status: 403 });
        assert.equal(url.hostname, 'losh.ose-germany.de');
        return Response.json({ batchcomplete: true, query: { general: { server: 'https://losh.ose-germany.de' }, namespaces, extensions: [{ name: 'WikibaseRepository' }] } });
    }, async () => {});
    assert.equal(report.registryItems, 3);
    assert.deepEqual(report.results.map(r => r.outcome), ['review','provider-unavailable']);
    assert.equal(report.providerErrors.miraheze, 'HTTP 403');
    assert.equal(calls.filter(u => u.includes('meta.miraheze.org')).length, 1);
});

test('offline Cloud returns require matching provider ID and URL before siteinfo', async () => {
    for (const match of [true, false]) {
        const row = { id: 'Q1', claims: { ...losh, P1: [claim('https://abc.wikibase.cloud')], P2: [claim({ id: 'Q8' })], P54: [claim('5')], P13: [claim({ id: 'Q57' })] } };
        let siteCalls = 0;
        const report = await reviewAvailability('Q1', async input => {
            const url = new URL(String(input));
            if (url.hostname === 'wikibase.world') return Response.json({ entities: { Q1: row } });
            if (url.hostname === 'www.wikibase.cloud') return Response.json({ data: [{ id: match ? 5 : 6, domain: 'abc.wikibase.cloud' }], meta: {
                current_page: 1, last_page: 1, per_page: 100, total: 1, from: 1, to: 1,
            } });
            assert.equal(url.hostname, 'abc.wikibase.cloud');
            siteCalls++;
            return Response.json({ batchcomplete: true, query: { general: { server: url.origin }, namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } }, extensions: [{ name: 'WikibaseRepository' }] } });
        }, async () => {});
        assert.equal(report.results[0].outcome, match ? 'review' : 'hold');
        assert.equal(siteCalls, match ? 1 : 0);
    }
});

test('registry retries 429, catches Miraheze inception mismatch and skips retired Wikibase types', async () => {
    const rows = [
        { id:'Q1', claims: {...losh, P1:[claim('https://abc.miraheze.org')], P2:[claim({id:'Q118'})], P13:[claim({id:'Q72'})],
            P5:[claim({time:'+2020-01-01T00:00:00Z',precision:11})]} },
        { id:'Q2', claims: {...losh, P3:[claim({id:'Q10'},'deprecated')]} },
    ];
    let throttled = false;
    const report = await reviewAvailability('Q1,Q2', async input => {
        const u = new URL(String(input));
        if (u.hostname === 'wikibase.world') {
            if (!throttled) {
                throttled = true;
                return new Response('', { status:429, headers:{'Retry-After':'0'} });
            }
            return Response.json({entities:Object.fromEntries(rows.map(r=>[r.id,r]))});
        }
        assert.equal(u.hostname,'meta.miraheze.org');
        if (u.searchParams.get('list') === 'wikiconfig')
            return Response.json({batchcomplete:true,query:{wikiconfig:[{name:'abcwiki',private:false,closed:false,extensions:['wikibaserepository']}]}});
        return Response.json({batchcomplete:true,query:{wikidiscover:{count:1,wikis:{abcwiki:{dbname:'abcwiki',url:'https://abc.miraheze.org',sitename:'ABC',public:true,private:false,active:true,creationdate:'2026-01-01T00:00:00Z'}}}}});
    },async()=>{});
    assert.equal(report.results[0].outcome,'review');
    assert.match(report.results[0].reason,/2020-01-01.*2026-01-01/);
    assert.equal(report.results[1].outcome,'hold');
    assert.equal(report.results[1].evidence.length,0);
    assert.equal(throttled,true);
});
