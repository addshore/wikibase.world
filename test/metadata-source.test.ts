import assert from 'node:assert/strict';
import test from 'node:test';
import { loadMetadata } from '../src/rewrite/sources/metadata.js';

const row = (id: string) => ({ id, wikibaseType: 'SUITE', urls: { baseUrl: 'https://site.example', actionApi: null } });
const list = { data: { wikibaseList: { meta: { totalCount: 1 }, data: [row('1')] } } };
const errors = [{ message: 'PostgreSQL: sorry, too many clients already (private details)' }];
function fixture(...results: unknown[]) {
    const calls: string[] = [];
    const waits: number[] = [];
    const get: typeof fetch = async url => {
        calls.push(String(url));
        const next = results.shift();
        return next instanceof Response ? next : Response.json(next);
    };
    return { calls, waits, run: (ids: string[]) => loadMetadata(ids, get, async ms => { waits.push(ms); }) };
}

test('retry a partial HTTP 200 batch without keeping any partial rows or skipping the next batch', async () => {
    const f = fixture(list, { data: { v2: row('99'), v3: null }, errors },
        { data: { v2: row('2'), v3: null, v4: row('4') } }, { data: { v5: row('5') } });
    const result = await f.run(['1', '2', '3', '4', '5', '2', 'invalid']);
    assert.deepEqual(result, { listed: [row('1')], extra: [row('2'), row('4'), row('5')], unresolved: ['invalid', '3'] });
    assert.deepEqual(f.waits, [2000, 5000, 2000]);
    assert.equal(f.calls[1], f.calls[2]);
    assert.deepEqual(f.calls.map(x => [...new URL(x).searchParams.get('query')!.matchAll(/v(\d+):wikibase/g)].map(m => m[1])),
        [[], ['2', '3', '4'], ['2', '3', '4'], ['5']]);
});

test('persistent null-data overload fails the entire read with safe context', async () => {
    const f = fixture(list, ...Array(4).fill({ data: null, errors }));
    await assert.rejects(f.run(['75']), { message: 'Metadata direct batch 1 (IDs 75): GraphQL connection overload after 4 attempts' });
    assert.deepEqual(f.waits, [2000, 5000, 15000, 30000]);
    assert.equal(f.calls.length, 5);
});

test('honour Retry-After and stop rather than retry too early', async () => {
    const busy = (value: string) => new Response(null, { status: 429, headers: { 'Retry-After': value } });
    const f = fixture(busy('42'), list);
    await f.run([]);
    assert.deepEqual(f.waits, [42000]);
    await assert.rejects(fixture(busy('300')).run([]), /Retry-After/);
});

test('reject incomplete lists, unexpected errors and missing or swapped ID aliases', async () => {
    for (const data of [[row('1')], [row('1'), row('1')]]) {
        await assert.rejects(fixture({ data: { wikibaseList: { data, meta: { totalCount: 2 } } } }).run([]), /incomplete listing/);
    }
    for (const reply of [{ data: {} }, { data: { v2: row('3') } }, { data: { v2: null }, errors: [{ message: 'unknown' }] }]) {
        const f = fixture(list, reply);
        await assert.rejects(f.run(['2']), /Metadata direct batch/);
        assert.equal(f.calls.length, 2);
    }
});

test('Metadata write-mode source HTTP 429 uses the same bounded policy', async () => {
    for(const {header,expected} of [
        {header:'0',expected:[1000,2000,5000,15000,30000,60000,60000,60000]},
        {header:'60',expected:[60000,60000,60000]},
        {header:'61',expected:[]},
        {header:'4',expected:[4000,4000,5000,15000,30000,60000,60000,60000]},
    ]){
        const waits:number[]=[];let calls=0;
        await assert.rejects(loadMetadata([],async()=>{calls++;return new Response('limited',{status:429,headers:{'Retry-After':header}});},async ms=>{waits.push(ms);},Date.now()+360000), /429 retry budget exhausted/);
        assert.equal(calls,expected.length+1);assert.deepEqual(waits,expected);
    }
});

test('Cloud directory GETs in Metadata write mode use the bounded policy and fresh signals', async () => {
    const { metadata429Get }=await import('../src/rewrite/metadata-429-backoff.js');
    const waits:number[]=[];const signals:(AbortSignal|null|undefined)[]=[];let calls=0;
    const get=metadata429Get(async(_,init)=>{signals.push(init?.signal);calls++;return new Response('',{status:429,headers:{'Retry-After':'60'}});},Date.now()+360000,async ms=>{waits.push(ms);});
    assert.equal((await get('https://www.wikibase.cloud/api', {signal:AbortSignal.timeout(10)})).status,429);
    assert.equal(calls,4);assert.deepEqual(waits,[60000,60000,60000]);assert.equal(new Set(signals).size,4);
});
