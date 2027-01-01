import assert from 'node:assert/strict';
import test from 'node:test';
import { captureLegacyDepth, createRelationshipTransport } from '../src/rewrite/relationship-capture.js';
import { parseOptions, runLinkDiscovery, runRelationshipCli } from '../src/rewrite/cli/discover-links.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const site={id:'Q100',baseUrl:'https://a.example',lastrevid:1};
const claim=(v:string|{id:string})=>({rank:'normal',mainsnak:{snaktype:'value',datatype:typeof v==='string'?'url':'wikibase-item',datavalue:{value:v}}});
const world=(id:string,root:string,status='Q54'):World=>({id,lastrevid:1,claims:{P1:[claim(root)],P3:[claim({id:'Q10'})],P13:[claim({id:status})]}});
const registry=[world(site.id,site.baseUrl),world('Q101','https://b.example'),world('Q102','https://c.example')];
const siteinfo={query:{general:{server:site.baseUrl,scriptpath:'/w',articlepath:'/wiki/$1'},namespaces:{
    '120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},'122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},
}}};
const payload=(urls:string[],token?:string)=>({query:{exturlusage:urls.map(url=>({url}))},...(token&&{continue:{eucontinue:token,continue:'-||'}})});

function mock(mode:'complete'|'late429'|'early429'|'invalid'|'capped'|'site429'='complete'){
    const calls:URL[]=[];
    let eventPages=0;
    const fetchImpl:typeof fetch=async(input,init)=>{
        const url=new URL(String(input));calls.push(url);
        assert.equal(url.origin,site.baseUrl);
        assert.equal(url.pathname,'/w/api.php');
        assert.equal(init?.redirect,'error');assert.ok(init?.signal);
        const q=url.searchParams;
        if(q.get('meta')==='siteinfo')return mode==='site429'?new Response('',{status:429,headers:{'Retry-After':'120'}}):Response.json(siteinfo);
        assert.equal(q.get('list'),'exturlusage');assert.equal(q.get('eulimit'),'500');
        if(!q.has('eunamespace')){
            assert.ok(!q.has('euprotocol'));assert.ok(!q.has('euprop'));
            if(mode==='early429')return new Response('',{status:429,headers:{'Retry-After':'120'}});
            return Response.json(payload(['https://b.example/page?secret=HIDDEN','https://other.example/PRIVATE'],'standalone-private-token'));
        }
        assert.equal(q.get('eunamespace'),'120|122');assert.equal(q.get('euprotocol'),'https');assert.equal(q.get('euprop'),'url');
        eventPages++;
        if(eventPages===1)return Response.json(payload(['https://b.example/entity/Q1'],'secret-cursor'));
        assert.equal(q.get('eucontinue'),'secret-cursor');assert.equal(q.get('continue'),'-||');
        if(mode==='late429')return new Response('',{status:429,headers:{'Retry-After':'120'}});
        if(mode==='invalid')return Response.json(payload(['https://c.example/entity/Q2'],'secret-cursor'));
        return Response.json(payload(['//c.example/entity/Q2']));
    };
    return {calls,ask:createRelationshipTransport(fetchImpl,async()=>{})};
}

test('legacy scan discovers later pages after exact standalone and legacy HTTPS requests, through guarded read-only runner',async()=>{
    const m=mock();
    const options=parseOptions(['--items=Q100','--legacy-pages=5']);
    const report=await runLinkDiscovery(options,{
        registry:async()=>registry,
        capture:async()=>{throw Error('must not capture modern links');},
        claims:async()=>{throw Error('must not fetch claims');},
        legacyCapture:(s,pages)=>captureLegacyDepth(s,m.ask,pages),
    });
    assert.equal(report.mode,'legacy-only-read-only');
    assert.equal(report.proposals.length,0);
    assert.equal(m.calls.length,4);
    const result=report.evidence[0].legacyDepth!;
    assert.equal(result.standalone.status,'capped');
    assert.equal(result.standalone.pages,1);
    assert.equal(result.standalone.legacyMatchedPairs,1);
    assert.equal(result.event.status,'complete');
    assert.equal(result.event.pages,2);
    assert.deepEqual(result.event.targets.map(row=>row.target),['Q101','Q102']);
    assert.doesNotMatch(JSON.stringify(report),/secret-cursor|standalone-private-token|PRIVATE|HIDDEN|other\.example/);
});

test('partial, repeated continuation, time cap and real transport 429 all stop conservatively',async()=>{
    for(const [mode,pages,status,scanned] of [['capped',1,'capped',1],['late429',5,'throttled',1],['invalid',5,'failed',1],['early429',5,'not-attempted',0],['site429',5,'not-attempted',0]] as const){
        const m=mock(mode);const capture=await captureLegacyDepth(site,m.ask,pages);
        assert.equal(capture.event.status,status);
        assert.equal(capture.event.pages,scanned);
        if(mode==='late429')assert.equal(m.calls.length,4);
        if(mode==='early429')assert.equal(m.calls.length,2);
        if(mode==='site429')assert.equal(m.calls.length,1);
        if(mode==='invalid')assert.equal(capture.event.reason,'invalid-response');
    }
    const m=mock();
    let t=0;
    const result=await captureLegacyDepth(site,m.ask,350,()=>t+=31*60*1000);
    assert.equal(result.event.status,'capped');assert.equal(result.event.reason,'time-limit');
    assert.equal(m.calls.length,2);
});

test('legacy mode is off by default, single-source only and cannot write even through direct runner',async()=>{
    assert.equal(parseOptions([]).legacyPages,undefined);
    assert.equal(parseOptions(['--items=Q100','--legacy-pages=5','--data-links=false','--community-links=false']).legacyPages,5);
    for(const args of [
        ['--legacy-pages=0','--items=Q100'],['--legacy-pages=351','--items=Q100'],
        ['--legacy-pages=5'],['--legacy-pages=5','--items=Q100,Q101'],
        ['--legacy-pages=5','--items=Q100','--write','--allowlist=Q100:P55:Q101'],
        ['--legacy-pages=5','--items=Q100','--allowlist=Q100:P55:Q101'],
    ])assert.throws(()=>parseOptions(args));
    let legacyCalls=0,modernCalls=0;
    const deps={
        registry:async()=>registry,claims:async()=>[],
        legacyCapture:async()=>{legacyCalls++;throw Error('unexpected legacy probe');},
        capture:async()=>{modernCalls++;return {source:{id:site.id,baseUrl:site.baseUrl,siteinfo},targets:[],complete:false,limitations:[],checked:'fixture'};},
    };
    await runLinkDiscovery(parseOptions(['--sample-fixture','--fixture=memory','--items=Q100']),deps);
    assert.equal(legacyCalls,0);assert.equal(modernCalls,1);
    await assert.rejects(runLinkDiscovery({...parseOptions(['--items=Q100','--legacy-pages=5']),write:true},deps));
    assert.equal(legacyCalls,0);
});

test('CLI fixture replay emits separate redacted legacy scan and never makes a network request',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'legacy-depth-'));
    const capture=await captureLegacyDepth(site,mock().ask,5);
    const filename=join(dir,'fixture.json');
    await writeFile(filename,JSON.stringify({registry,claims:[],captures:{},legacyCaptures:{[site.id]:capture}}));
    const originalFetch=globalThis.fetch,log=console.log,error=console.error;
    const messages:string[]=[];
    globalThis.fetch=async()=>{throw Error('network forbidden in fixture');};
    console.log=(x:unknown)=>{messages.push(String(x));};console.error=()=>{};
    try{
        const report=await runRelationshipCli(['--items=Q100','--legacy-pages=5','--fixture='+filename]);
        assert.equal(report.proposals.length,0);
        assert.equal(report.evidence[0].legacyDepth?.event.legacyMatchedPairs,2);
        assert.equal(messages.length,1);assert.doesNotMatch(messages[0],/other\.example|HIDDEN|secret-cursor/);
    }finally{globalThis.fetch=originalFetch;console.log=log;console.error=error;await rm(dir,{recursive:true,force:true});}
});
