import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createCloudRegistryFetch } from '../src/rewrite/cloud-registry-fetch.js';
import { loadCloudRegistry } from '../src/rewrite/cloud-import.js';

const origin = 'https://wikibase.world';
const api = new URL('/w/api.php', origin);
const request = (query: string) => new URL(`/w/api.php?${query}`, origin);
const entityUrl = request('action=wbgetentities&ids=Q1%7CQ2');
const namespaceUrl = request('action=query&meta=siteinfo');
const pagesUrl = request('action=query&list=allpages');

function harness(handler: (input: URL, init?: RequestInit, clock?: { now: number }) => Response | Promise<Response>) {
    const clock = { now: Date.parse('2026-12-30T16:00:00Z') };
    const zero = clock.now;
    const starts: number[] = [];
    const waits: number[] = [];
    const logs: string[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const transport = createCloudRegistryFetch({
        origin,
        fetch: async (input, init) => {
            starts.push(clock.now - zero);
            signals.push(init?.signal);
            return handler(new URL(String(input)), init, clock);
        },
        now: () => clock.now,
        sleep: async ms => { waits.push(ms); clock.now += ms; },
        log: msg => logs.push(msg),
    });
    return { transport, starts, waits, logs, signals };
}

describe('paced Cloud registry GET transport', () => {
    it('serializes and paces namespace, enumeration and entity GETs across both passes', async () => {
        const { transport, starts } = harness(() => Response.json({}));
        const initial = transport('initial');
        const recheck = transport('pre-write-recheck');
        await Promise.all([initial(namespaceUrl), initial(pagesUrl), initial(entityUrl), recheck(namespaceUrl), recheck(entityUrl)]);
        assert.deepEqual(starts, [0, 2000, 4000, 6000, 8000]);
    });

    it('retries the no-header incident with 15-second backoff during the real two-pass registry read', async () => {
        const items = Array.from({ length: 3209 }, (_, i) => `Q${i + 1}`);
        let pass = 0;
        let incident = false;
        let batch = 0;
        const { transport, starts, logs, waits } = harness(url => {
            const p = url.searchParams;
            if (p.get('siprop') === 'namespaces') {
                pass++;
                batch = 0;
                return Response.json({ query: { namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } } } });
            }
            if (p.get('list') === 'allpages') {
                const offset = Number(p.get('apcontinue') ?? 0);
                return Response.json({
                    query: { allpages: items.slice(offset, offset + 500).map(id => ({ title: `Item:${id}` })) },
                    ...(offset + 500 < items.length && { continue: { apcontinue: String(offset + 500), continue: '-||' } }),
                });
            }
            const ids = p.get('ids')!.split('|');
            if (pass === 2 && batch === 24 && !incident) {
                incident = true;
                return new Response('untrusted throttling body', { status: 429 });
            }
            batch++;
            return Response.json({ entities: Object.fromEntries(ids.map(id => [id, { id, claims: {} }])) });
        });
        assert.equal((await loadCloudRegistry(api, transport('initial'))).length, 3209);
        assert.equal((await loadCloudRegistry(api, transport('pre-write-recheck'), 'pre-write-recheck')).length, 3209);
        assert.equal(incident, true);
        assert.equal(starts.length, 147); // 73 per pass, plus one retry
        assert.ok(starts.slice(1).every((start, i) => start - starts[i] >= 2000));
        assert.ok(waits.includes(15_000));
        assert.deepEqual(logs, ['Registry read [pre-write-recheck] entity batch Q1201–Q1250 (50 IDs): HTTP 429; Retry-After absent; retry 1/3 in 15s']);
    });

    it('backs off 15, 30 and 60 seconds and returns the final 429 unchanged', async () => {
        const { transport, starts, logs, signals } = harness(() => new Response('limited', { status: 429 }));
        const originalSignal = AbortSignal.timeout(30_000);
        const result = await transport('pre-write-recheck')(entityUrl, { signal: originalSignal });
        assert.equal(result.status, 429);
        assert.deepEqual(starts, [0, 15_000, 45_000, 105_000]);
        assert.equal(signals.length, 4);
        assert.ok(signals.every(signal => signal && signal !== originalSignal));
        assert.equal(new Set(signals).size, 4);
        assert.match(logs[3], /retry limit reached, stopping/);
        assert.equal(await result.text(), 'limited'); // final response remains available to diagnostics
    });

    it('honours Retry-After seconds and HTTP-date values, respecting pacing', async () => {
        let count = 0;
        const { transport, starts, logs } = harness(() => {
            count++;
            if (count === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '7' } });
            if (count === 2) return new Response(null, { status: 429, headers: { 'Retry-After': 'Wed, 30 Dec 2026 16:00:20 GMT' } });
            if (count === 3) return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
            return Response.json({});
        });
        assert.equal((await transport('initial')(entityUrl)).status, 200);
        assert.deepEqual(starts, [0, 7000, 20_000, 22_000]);
        assert.match(logs[0], /Retry-After 7s; retry 1\/3 in 7s/);
        assert.match(logs[1], /retry 2\/3 in 13s/);
    });

    it('does not retry early when Retry-After or elapsed time exceeds the deadline', async () => {
        for (const header of ['181', 'Wed, 30 Dec 2026 16:03:01 GMT', '99999999999999999999999999999']) {
            const { transport, starts, waits, logs } = harness(() => new Response(null, { status: 429, headers: { 'Retry-After': header } }));
            assert.equal((await transport('initial')(entityUrl)).status, 429);
            assert.deepEqual(starts, [0]);
            assert.deepEqual(waits, []);
            assert.match(logs[0], /delay exceeds remaining retry budget, stopping/);
        }
        const { transport, starts, logs } = harness((_url, _init, clock) => {
            clock!.now += 30_000;
            return new Response(null, { status: 429 });
        });
        assert.equal((await transport('initial')(entityUrl)).status, 429);
        assert.deepEqual(starts, [0, 45_000, 105_000]);
        assert.match(logs.at(-1)!, /delay exceeds remaining retry budget, stopping/);
    });

    it('uses conservative fallback for malformed Retry-After without logging it', async () => {
        let count = 0;
        const { transport, starts, logs } = harness(() => ++count === 1 ?
            new Response('private body', { status: 429, headers: { 'Retry-After': 'secret invalid value' } }) :
            Response.json({}));
        assert.equal((await transport('initial')(entityUrl)).status, 200);
        assert.deepEqual(starts, [0, 15_000]);
        assert.match(logs[0], /Retry-After invalid/);
        assert.doesNotMatch(logs[0], /secret|private body/);
    });

    it('does not let snapshot enumeration amplify exhausted retries or retry a non-429', async () => {
        const throttled = harness(() => new Response(null, { status: 429 }));
        await assert.rejects(loadCloudRegistry(api, throttled.transport('initial')), /Registry read \[initial\].*HTTP 429/);
        assert.deepEqual(throttled.starts, [0, 15_000, 45_000, 105_000]);

        const unavailable = harness(() => new Response(null, { status: 503 }));
        await assert.rejects(loadCloudRegistry(api, unavailable.transport('initial')), /Registry read \[initial\].*HTTP 503/);
        assert.deepEqual(unavailable.starts, [0]);
    });

    it('preserves the final pre-write batch/status diagnostics and stops before any caller can write', async () => {
        const { transport, starts } = harness(url => {
            if (url.searchParams.get('siprop')) return Response.json({ query: { namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } } } });
            if (url.searchParams.get('list')) return Response.json({ query: { allpages: [{ title: 'Item:Q1' }, { title: 'Item:Q2' }] } });
            return new Response('not logged', { status: 429, headers: { 'Retry-After': '999' } });
        });
        await assert.rejects(loadCloudRegistry(api, transport('pre-write-recheck'), 'pre-write-recheck'),
            /Registry read \[pre-write-recheck\] batch 1\/1 \(IDs: Q1, Q2\): Could not read registry batch \(HTTP 429; Retry-After: 999\)/);
        assert.deepEqual(starts, [0, 2000, 4000]);
    });

    it('does not retry other HTTP or network errors and rejects writes and off-origin requests before fetching', async () => {
        const failure = harness(() => new Response(null, { status: 503 }));
        assert.equal((await failure.transport('initial')(entityUrl)).status, 503);
        assert.deepEqual(failure.starts, [0]);
        const redirected = new Response(null, { status: 429 });
        Object.defineProperty(redirected, 'url', { value: 'https://another.example/w/api.php' });
        const wrongHost = harness(() => redirected);
        assert.equal(await wrongHost.transport('initial')(entityUrl), redirected);
        assert.deepEqual(wrongHost.starts, [0]);

        const network = harness(() => { throw new TypeError('network failed'); });
        await assert.rejects(network.transport('initial')(entityUrl), /network failed/);
        assert.deepEqual(network.starts, [0]);

        const safe = harness(() => { throw new Error('Unexpected underlying fetch'); });
        const get = safe.transport('initial');
        assert.throws(() => get(entityUrl, { method: 'POST' }), /read-only/);
        assert.throws(() => get(request('action=wbeditentity')), /read-only/);
        assert.throws(() => get(new URL('https://another.example/w/api.php?action=query')), /read-only/);
        assert.deepEqual(safe.starts, []);
    });
});

it('Metadata-only transport can extend 429 cooldowns and respect an absolute deadline', async () => {
    let t=0,calls=0;
    const waits:number[]=[];
    const transport=createCloudRegistryFetch({origin,now:()=>t,sleep:async ms=>{waits.push(ms);t+=ms;},log:()=>{},
        metadata429:true,maxRequestTimeMs:360_000,deadlineMs:100_000,
        fetch:async()=>{calls++;return new Response('limited',{status:429,headers:{'Retry-After':'0'}});}});
    const response=await transport('initial')(entityUrl);
    assert.equal(response.status,429);
    assert.deepEqual(waits,[1000,2000,5000,15000,30000]);assert.equal(calls,6);
});

it('Metadata write-mode reads stop after eight retries, three 60s waits, or a larger header', async () => {
    for (const {header,expected} of [
        {header:'0',expected:[1000,2000,5000,15000,30000,60000,60000,60000]},
        {header:'60',expected:[60000,60000,60000]},
        {header:'61',expected:[]},
        {header:'4',expected:[4000,4000,5000,15000,30000,60000,60000,60000]},
    ]){
        let t=0,calls=0;const waits:number[]=[];
        const get=createCloudRegistryFetch({origin,now:()=>t,sleep:async ms=>{t+=ms;waits.push(ms);},log:()=>{},metadata429:true,maxRequestTimeMs:360000,
            fetch:async()=>{calls++;return new Response('limited',{status:429,headers:{'Retry-After':header}});}});
        assert.equal((await get('initial')(entityUrl)).status,429);
        assert.equal(calls,expected.length+1);assert.deepEqual(waits,expected);
    }
});
