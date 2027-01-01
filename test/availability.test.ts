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
        assert.equal(result.outcome, 'unchanged');
        assert.equal(result.evidence.length, 0);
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
