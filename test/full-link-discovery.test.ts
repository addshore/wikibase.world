import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureFullRelationshipSource, createRelationshipTransport } from '../src/rewrite/relationship-capture.js';
import { auditWikiLinks } from '../src/rewrite/link-audit.js';
import { selectLinkCandidates } from '../src/rewrite/link-candidates.js';
import { parseOptions, runLinkDiscovery, runRelationshipCli } from '../src/rewrite/cli/discover-links.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import type { RegistrySite } from '../src/rewrite/relationship-plan.js';

const src:RegistrySite={id:'Q100',baseUrl:'https://source.example',lastrevid:1};
const targets=Array.from({length:13},(_,i)=>({id:'Q'+(101+i),baseUrl:'https://target'+i+'.example',lastrevid:i+2}));
const registry=[src,...targets];
const claim=(v:string|{id:string})=>({rank:'normal',mainsnak:{snaktype:'value',datatype:typeof v==='string'?'url':'wikibase-item',datavalue:{value:v}}});
const world=registry.map(r=>({id:r.id,lastrevid:r.lastrevid,claims:{P1:[claim(r.baseUrl)],P3:[claim({id:'Q10'})],P13:[claim({id:'Q54'})]}})) satisfies World[];
function siteinfo(base:string){
    return {query:{general:{server:base,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':base.replace('https:','http:')+'/entity/'},namespaces:{
        '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},
        '122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},'146':{id:146,name:'Lexeme',defaultcontentmodel:'wikibase-lexeme'},
    }}};
}
function item(id:string,claims:Record<string,unknown[]>={},datatype?:string){
    const type=id.startsWith('P')?'property':id.startsWith('L')?'lexeme':'item';
    const ns=type==='property'?122:type==='lexeme'?146:120;
    return {id,type,ns,title:type[0].toUpperCase()+type.slice(1)+':'+id,pageid:Number(id.slice(1))+ns*1000,lastrevid:20,claims,...(datatype&&{datatype})};
}
function statement(url:string){
    return {rank:'normal',mainsnak:{property:'P1',datatype:'url',snaktype:'value',datavalue:{type:'string',value:url}}};
}
function scripted(stop?:'429'|'bad-token'|'target-failure'){
    const calls:URL[]=[];
    let itemPages=0,httpsPages=0;
    const mock:typeof fetch=async(input,init)=>{
        const u=new URL(String(input));calls.push(u);
        assert.ok(registry.some(s=>s.baseUrl===u.origin));assert.equal(init?.redirect,'error');
        const q=u.searchParams;
        if(u.pathname.includes('manifest'))return new Response('',{status:404});
        if(stop==='target-failure'&&u.origin===targets[0].baseUrl)return new Response('',{status:503});
        assert.equal(u.pathname,'/w/api.php');
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(u.origin));
        if(q.get('list')==='allpages'){
            assert.equal(u.origin,src.baseUrl);assert.equal(q.get('aplimit'),'500');
            assert.equal(q.get('apfilterredir'),'nonredirects');
            const ns=Number(q.get('apnamespace'));
            if(ns===122)return Response.json({query:{allpages:[{ns,title:'Property:P1'}]}});
            if(ns===146)return Response.json({query:{allpages:[{ns,title:'Lexeme:L1'}]}});
            assert.equal(ns,120);itemPages++;
            if(itemPages===2&&stop==='429')return new Response('',{status:429});
            if(itemPages>1)assert.equal(q.get('apcontinue'),'item-'+(itemPages-1));
            return Response.json({query:{allpages:[{ns,title:'Item:Q'+itemPages}]},
                ...(itemPages<6&&{continue:{apcontinue:stop==='bad-token'&&itemPages===2?'item-1':'item-'+itemPages,continue:'-||'}})});
        }
        if(q.get('list')==='exturlusage'){
            assert.equal(u.origin,src.baseUrl);assert.equal(q.get('eulimit'),'500');
            assert.equal(q.get('eunamespace'),'0|120|122|146');
            if(q.get('euprotocol')==='http')return Response.json({query:{exturlusage:[{ns:0,pageid:20,title:'Ordinary',url:'http://target0.example/entity/Q70'}]}});
            assert.equal(q.get('euprotocol'),'https');httpsPages++;
            return Response.json({query:{exturlusage:[{ns:0,pageid:40+httpsPages,title:'Ordinary '+httpsPages,url:'https://target0.example/wiki/Item:Q'+httpsPages}]},
                ...(httpsPages<6&&{continue:{eucontinue:'row-'+httpsPages,continue:'-||'}})});
        }
        if(q.get('action')==='wbgetentities'){
            const ids=q.get('ids')!.split('|');assert.ok(ids.length<=50);
            if(u.origin===src.baseUrl){
                return Response.json({entities:Object.fromEntries(ids.map(id=>[id,id==='P1'?item(id,{},'url'):
                    id==='Q6'?item(id,{P1:[
                        ...Array.from({length:60},(_,i)=>statement('http://target0.example/entity/Q'+(i+1))),
                        ...targets.slice(1).map(t=>statement(t.baseUrl+'/wiki/Item:Q1')),
                    ]}):item(id)]))});
            }
            throw Error('unexpected destination entity lookup');
        }
        throw Error('unexpected mock request');
    };
    return {calls,ask:createRelationshipTransport(mock,async()=>{})};
}

test('full collector traverses beyond old five pages, 12 sites and 50 target IDs; HTTP and lexeme coverage explicit',async()=>{
    const m=scripted();
    const capture=await captureFullRelationshipSource(src,registry,m.ask);
    assert.equal(capture.complete,true);
    assert.equal(capture.fullCoverage?.entities['wikibase-item'].pages,6);
    assert.equal(capture.fullCoverage?.entities['wikibase-item'].rows,6);
    assert.equal(capture.fullCoverage?.entities['wikibase-lexeme'].rows,1);
    assert.equal(capture.fullCoverage?.rendered.https.pages,6);
    assert.equal(capture.fullCoverage?.rendered.http.rows,1);
    assert.equal(capture.fullCoverage?.targets.profilesVerified,13);
    assert.equal(capture.fullCoverage?.targets.entitiesChecked,0);
    assert.equal(capture.fullCoverage?.targets.entitiesRequested,0);
    const remote=m.calls.filter(u=>u.origin!==src.baseUrl);
    assert.equal(remote.length,13);
    assert.ok(remote.every(u=>u.searchParams.get('meta')==='siteinfo'));
    assert.equal(capture.targets.length,13);
    const report=await runLinkDiscovery(parseOptions(['--full','--items=Q100']),{
        registry:async()=>world,claims:async ids=>world.filter(r=>ids.includes(r.id)),
        capture:async()=>{throw Error('default sampling must not run');},
        fullCapture:async()=>capture,schema:{dataProperty:'P55',communityProperty:'P79'},
    });
    assert.equal(report.mode,'full-read-only');assert.deepEqual(report.completed,['Q100']);
    assert.equal(report.summary.dataPairs,13);assert.equal(report.summary.communityPairs,1);
    assert.ok(report.eligibleAllowlistKeys.includes('Q100:P55:Q101'));
    const pair=report.proposals.find(p=>p.target==='Q101')!;
    assert.equal(pair.supportByType.data.distinctLinkRows,60);
    const unplanned=await runLinkDiscovery(parseOptions(['--full','--items=Q100']),{
        registry:async()=>world,claims:async()=>{throw Error('registry read unavailable');},
        capture:async()=>{throw Error('default sampling must not run');},
        fullCapture:async()=>capture,schema:{dataProperty:'P55',communityProperty:'P79'},
    });
    assert.equal(unplanned.summary.dataPairs,13);
    assert.equal(unplanned.summary.proposedData,0);
    assert.ok(unplanned.planningLimitations?.length);
    assert.deepEqual(unplanned.eligibleAllowlistKeys,[]);
});

test('late 429, repeating cursor and failed destination profile retain partial observations and never claim complete',async()=>{
    for(const stop of ['429','bad-token','target-failure'] as const){
        const m=scripted(stop);
        const capture=await captureFullRelationshipSource(src,registry,m.ask);
        assert.equal(capture.complete,false);
        const coverage=capture.fullCoverage!;
        if(stop==='429'){
            assert.equal(coverage.stopped,'http-429');
            assert.equal(coverage.entities['wikibase-item'].rows,1);
            assert.equal(coverage.rendered.https.status,'incomplete');
            assert.ok(capture.source.entities?.Q1);
            assert.ok(!m.calls.some(u=>u.searchParams.get('list')==='exturlusage'));
        }else if(stop==='bad-token'){
            assert.equal(coverage.entities['wikibase-item'].status,'incomplete');
            assert.equal(coverage.entities['wikibase-item'].pages,1);
        }else{
            assert.equal(coverage.targets.complete,false);
            assert.equal(coverage.targets.profilesVerified,12);
            assert.ok(!capture.targets.some(t=>t.id==='Q101'));
        }
    }
});

test('both live modes require the full collector; only old offline fixtures can opt out',async()=>{
    for(const args of [['--sample-fixture'],['--sample-fixture','--fixture=x','--write','--allowlist=Q100:P55:Q101'],['--full','--legacy-pages=5','--items=Q100']])assert.throws(()=>parseOptions(args));
    assert.equal(parseOptions([]).full,true);
    assert.equal(parseOptions(['--write','--allowlist=Q100:P55:Q101']).full,true);
    const m=scripted();
    let fullCalls=0;
    const deps={registry:async()=>world,claims:async()=>[],capture:async()=>({source:{id:src.id,baseUrl:src.baseUrl,siteinfo:siteinfo(src.baseUrl)},targets:[],complete:false,limitations:[],checked:'fixture'}),fullCapture:async()=>{fullCalls++;return captureFullRelationshipSource(src,registry,m.ask);}};
    await assert.rejects(runLinkDiscovery({...parseOptions(['--items=Q100','--write']),full:false},deps),/full live scans/);
    await runLinkDiscovery(parseOptions(['--items=Q100']),deps);
    assert.equal(fullCalls,1);
    const write=await runLinkDiscovery(parseOptions(['--items=Q100','--write']),{
        ...deps,schema:{dataProperty:'P55',communityProperty:'P79'},claims:async()=>world,
        fullCapture:async()=>captureFullRelationshipSource(src,registry,scripted('target-failure').ask),
    });
    assert.deepEqual(write.incomplete,['Q100']);
    assert.deepEqual(write.eligibleAllowlistKeys,[]);
    assert.ok(write.summary.dataPairs>0);
    let requests=0;
    const ask=createRelationshipTransport(async()=>{requests++;return Response.json(siteinfo(src.baseUrl));},async()=>{},Date.now()-1);
    await assert.rejects(captureFullRelationshipSource(src,registry,ask),/deadline/);
    assert.equal(requests,0);
});

test('actual CLI fixture replay distinguishes completed source scan and refuses sampled capture in full mode',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'full-link-'));
    const m=scripted();
    const capture=await captureFullRelationshipSource(src,registry,m.ask);
    const filename=join(dir,'fixture.json');
    await writeFile(filename,JSON.stringify({registry:world,claims:world,schema:{dataProperty:'P55',communityProperty:'P79'},captures:{[src.id]:capture}}));
    const oldFetch=globalThis.fetch,oldLog=console.log,oldError=console.error;
    const messages:string[]=[];
    globalThis.fetch=async()=>{throw Error('fixture must not perform network');};console.log=(v:unknown)=>{messages.push(String(v));};console.error=()=>{};
    try{
        const report=await runRelationshipCli(['--items=Q100','--fixture='+filename]);
        assert.equal(report.mode,'full-read-only');assert.equal(report.summary.dataPairs,13);
        assert.equal(messages.length,1);assert.ok(!messages[0].includes('http://target0.example/entity/Q70'));
        const {fullCoverage:_,...sample}=capture;
        void _;
        await writeFile(filename,JSON.stringify({registry:world,claims:world,captures:{[src.id]:sample}}));
        const oldExit=process.exitCode;
        try{
            const rejected=await runRelationshipCli(['--items=Q100','--fixture='+filename]);
            assert.deepEqual(rejected.held,['Q100']);assert.equal(rejected.proposals.length,0);
        }finally{process.exitCode=oldExit;}
    }finally{globalThis.fetch=oldFetch;console.log=oldLog;console.error=oldError;await rm(dir,{recursive:true,force:true});}
});

test('full collector reuses the Wikidata profile for HTTPS twins without requesting any target IDs',async()=>{
    const wd={id:'Q1',baseUrl:'https://www.wikidata.org',lastrevid:5};
    const requested:string[]=[];
    const mock:typeof fetch=async(input)=>{
        const url=new URL(String(input)),q=url.searchParams;
        assert.ok([src.baseUrl,wd.baseUrl].includes(url.origin));
        if(url.pathname.includes('manifest'))return new Response('',{status:404});
        assert.equal(url.pathname,'/w/api.php');
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(url.origin));
        if(q.get('list')==='allpages'){
            const ns=Number(q.get('apnamespace'));
            return Response.json({query:{allpages:ns===120?[{ns,title:'Item:Q1'}]:ns===122?[{ns,title:'Property:P1'}]:[]}});
        }
        if(q.get('list')==='exturlusage')return Response.json({query:{exturlusage:[]}});
        if(q.get('action')==='wbgetentities'){
            const ids=q.get('ids')!.split('|');
            if(url.origin===wd.baseUrl){
                requested.push(...ids);
                return Response.json({entities:Object.fromEntries(ids.map(id=>[id,item(id)]))});
            }
            return Response.json({entities:Object.fromEntries(ids.map(id=>[id,id==='P1'?item(id,{},'url'):item(id,{P1:[
                statement(wd.baseUrl+'/entity/Q7'),statement(wd.baseUrl+'/entity/P8'),
                statement(wd.baseUrl+'/entity/Q9#fragment'),
            ]})]))});
        }
        throw Error('unexpected request');
    };
    let profiles=0;
    const ask=createRelationshipTransport(async(input,init)=>{
        const u=new URL(String(input));
        if(u.origin===wd.baseUrl&&u.searchParams.get('meta')==='siteinfo')profiles++;
        return mock(input,init);
    },async()=>{});
    for(let i=0;i<2;i++){
        const capture=await captureFullRelationshipSource(src,[src,wd],ask);
        assert.equal(capture.complete,true);
        const audit=auditWikiLinks({sites:[capture.source,...capture.targets]},'site');
        const links=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
        assert.deepEqual(links.candidates[0].support.map(s=>s.targetEntity),['Q7','P8']);
        assert.equal(audit.schemeReview.summary.verifiedAlternateGroups,2);
        assert.equal(audit.relationships[0].capturedEntityTargets,0);
    }
    assert.deepEqual(requested,[]);
    assert.equal(profiles,1);
});

test('a local MediaInfo repository can be a file/category destination, not an Item source',async()=>{
    const media=targets[0];
    const repo={query:{general:{
        server:media.baseUrl,scriptpath:'/w',articlepath:'/wiki/$1',
        'wikibase-conceptbaseuri':media.baseUrl+'/entity/',
        'wikibase-propertytypes':{commonsMedia:{valuetype:'string'}},
    },namespaces:{0:{id:0,name:''},6:{id:6,name:'File'},14:{id:14,name:'Category'}}}};
    const mock:typeof fetch=async input=>{
        const u=new URL(String(input)),q=u.searchParams;
        if(u.origin===media.baseUrl){
            assert.equal(q.get('meta'),'siteinfo');
            return Response.json(repo);
        }
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(src.baseUrl));
        if(q.get('list')==='allpages'){
            const ns=Number(q.get('apnamespace'));
            return Response.json({query:{allpages:ns===120?[{ns,title:'Item:Q1'}]:[]}});
        }
        if(q.get('action')==='wbgetentities')return Response.json({entities:{Q1:item('Q1',{P1:[
            statement(media.baseUrl+'/wiki/Category:Towers'),statement(media.baseUrl+'/wiki/File:A.jpg'),
            statement(media.baseUrl+'/entity/Q123'),statement(media.baseUrl+'/wiki/Item:Q123'),
        ]})}});
        if(q.get('list')==='exturlusage')return Response.json({query:{exturlusage:[]}});
        return new Response('',{status:404});
    };
    const ask=createRelationshipTransport(mock,async()=>{});
    const c=await captureFullRelationshipSource(src,registry,ask);
    assert.equal(c.complete,true);
    const audit=auditWikiLinks({sites:[c.source,...c.targets]},'site');
    const selection=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    assert.deepEqual(selection.included,{data:1,community:0});
    assert.deepEqual(selection.candidates[0].support.map(row=>row.targetRoute),['page','page']);
    await assert.rejects(captureFullRelationshipSource(media,registry,ask),/identity or namespace/);
    repo.query.general['wikibase-conceptbaseuri']='https://other.example/entity/';
    const foreign=await captureFullRelationshipSource(src,registry,createRelationshipTransport(mock,async()=>{}));
    assert.equal(foreign.complete,false);
    assert.equal(foreign.targets.length,0);
});
