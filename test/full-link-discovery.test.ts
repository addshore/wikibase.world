import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batchSourceBudgetMs, fullRunBudgetMs, captureFullRelationshipSource, createRelationshipTransport } from '../src/rewrite/relationship-capture.js';
import { auditWikiLinks } from '../src/rewrite/link-audit.js';
import { selectLinkCandidates } from '../src/rewrite/link-candidates.js';
import { parseOptions, runLinkDiscovery, runRelationshipCli } from '../src/rewrite/cli/discover-links.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import type { RegistrySite } from '../src/rewrite/relationship-plan.js';

const src:RegistrySite={id:'Q100',baseUrl:'https://source.example',lastrevid:1,cloudPacing:true};
const targets=Array.from({length:13},(_,i)=>({id:'Q'+(101+i),baseUrl:'https://target'+i+'.example',lastrevid:i+2}));
const registry=[src,...targets];
const claim=(v:string|{id:string})=>({rank:'normal',mainsnak:{snaktype:'value',datatype:typeof v==='string'?'url':'wikibase-item',datavalue:{value:v}}});
const world=registry.map(r=>({id:r.id,lastrevid:r.lastrevid,claims:{P1:[claim(r.baseUrl)],P3:[claim({id:'Q10'})],...(r.id===src.id&&{P2:[claim({id:'Q8'})]}),P13:[claim({id:'Q54'})]}})) satisfies World[];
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
function scripted(stop?:'429'|'bad-token'|'late-error'){
    const calls:URL[]=[];
    let itemPages=0,httpsPages=0;
    const mock:typeof fetch=async(input,init)=>{
        const u=new URL(String(input));calls.push(u);
        assert.ok(registry.some(s=>s.baseUrl===u.origin));assert.equal(init?.redirect,'error');
        const q=u.searchParams;
        if(u.pathname.includes('manifest'))return new Response('',{status:404});
        if(stop==='late-error'&&q.get('euprotocol')==='http')return new Response('',{status:503});
        assert.equal(u.pathname,'/w/api.php');
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(u.origin));
        if(q.get('list')==='allpages'){
            assert.equal(u.origin,src.baseUrl);assert.equal(q.get('aplimit'),'500');
            assert.equal(q.get('apfilterredir'),'nonredirects');
            const ns=Number(q.get('apnamespace'));
            if(ns===122)return Response.json({query:{allpages:[{ns,title:'Property:P1'}]}});
            if(ns===146)return Response.json({query:{allpages:[{ns,title:'Lexeme:L1'}]}});
            assert.equal(ns,120);itemPages++;
            if(itemPages===2&&stop==='429')return new Response('',{status:429,headers:{'Retry-After':'120'}});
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
    assert.equal(capture.fullCoverage?.targets.matched,13);
    assert.equal(capture.fullCoverage?.targets.entitiesChecked,0);
    assert.equal(capture.fullCoverage?.targets.entitiesRequested,0);
    const remote=m.calls.filter(u=>u.origin!==src.baseUrl);
    assert.equal(remote.length,0);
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

test('late 429 and repeating cursor retain partial observations and never claim complete',async()=>{
    for(const stop of ['429','bad-token'] as const){
        const m=scripted(stop);
        const capture=await captureFullRelationshipSource(src,registry,m.ask);
        assert.equal(capture.complete,false);
        const coverage=capture.fullCoverage!;
        if(stop==='429'){
            assert.equal(coverage.stopped,'http-429');
            assert.equal(coverage.entities['wikibase-item'].listed,1);
            assert.equal(coverage.entities['wikibase-item'].rows,0);
            assert.equal(coverage.rendered.https.status,'incomplete');
            assert.ok(!m.calls.some(u=>u.searchParams.get('action')==='wbgetentities'));
            await assert.rejects(captureFullRelationshipSource({...targets[0],cloudPacing:true},registry,m.ask),/throttled/);
            assert.ok(!m.calls.some(u=>u.searchParams.get('list')==='exturlusage'));
        }else{
            assert.equal(coverage.entities['wikibase-item'].status,'incomplete');
            assert.equal(coverage.entities['wikibase-item'].pages,1);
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
        fullCapture:async()=>captureFullRelationshipSource(src,registry,scripted('late-error').ask),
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

test('full collector matches registered Wikidata routes for HTTPS twins without requesting any target IDs',async()=>{
    const wd={id:'Q1',baseUrl:'https://www.wikidata.org',lastrevid:5};
    const requested:string[]=[];
    const mock:typeof fetch=async(input)=>{
        const url=new URL(String(input)),q=url.searchParams;
        assert.ok([src.baseUrl,wd.baseUrl].includes(url.origin));
        if(url.pathname.includes('manifest'))return new Response('',{status:404});
        assert.equal(url.pathname,'/w/api.php');
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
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
    assert.equal(profiles,0);
});

test('a local MediaInfo repository can be a file/category destination, not an Item source',async()=>{
    const media={id:'Q2',baseUrl:'https://commons.wikimedia.org',lastrevid:3};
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
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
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
    const c=await captureFullRelationshipSource(src,[src,media],ask);
    assert.equal(c.complete,true);
    const audit=auditWikiLinks({sites:[c.source,...c.targets]},'site');
    const selection=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    assert.deepEqual(selection.included,{data:1,community:0});
    assert.deepEqual(selection.candidates[0].support.map(row=>row.targetRoute),['page','page']);
    await assert.rejects(captureFullRelationshipSource(media,registry,ask),/identity or namespace/);
});

test('large first source is deferred before claims, but remains a usable target for the next wiki',async t=>{
    let now=1000000;
    t.mock.method(Date,'now',()=>now);
    const requests:URL[]=[];
    let pages=0;
    const get:typeof fetch=async input=>{
        const u=new URL(String(input)),q=u.searchParams;
        requests.push(u);
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(u.origin));
        if(q.get('list')==='allpages'){
            const ns=Number(q.get('apnamespace'));
            if(u.origin===src.baseUrl){
                assert.equal(ns,122);
                const start=pages++*500;
                return Response.json({query:{allpages:Array.from({length:500},(_,i)=>({ns,title:'Property:P'+(start+i+1)}))},
                    continue:{apcontinue:'batch-'+pages,continue:'-||'}});
            }
            return Response.json({query:{allpages:ns===120?[{ns,title:'Item:Q1'}]:[]}});
        }
        if(q.get('action')==='wbgetentities')return Response.json({entities:{
            Q1:item('Q1',{P1:[statement(src.baseUrl+'/entity/Q15')]}),
        }});
        if(q.get('list')==='exturlusage')return Response.json({query:{exturlusage:[]}});
        return new Response('',{status:404});
    };
    const ask=createRelationshipTransport(get,async delay=>{now+=delay;},now+fullRunBudgetMs);
    const report=await runLinkDiscovery(parseOptions(['--selection=sequential','--limit=2','--write']),{
        registry:async()=>world,claims:async ids=>world.filter(r=>ids.includes(r.id)),
        capture:async()=>{throw Error('No sampling');},
        fullCapture:(site,sites)=>captureFullRelationshipSource(site,sites,ask),
    });
    assert.deepEqual(report.incomplete,['Q100']);
    assert.deepEqual(report.revisit,['Q100']);
    assert.deepEqual(report.completed,['Q101']);
    assert.deepEqual(report.eligibleAllowlistKeys,['Q101:P55:Q100']);
    const c=report.evidence[0].fullCoverage!;
    assert.equal(c.stopped,'size');
    assert.equal(c.budget?.limitMs,300000);
    assert.equal(c.budget?.elapsedMs,27500);
    assert.equal(c.budget?.minFetchMs,273750);
    assert.equal(c.entities['wikibase-property'].listed,11000);
    assert.equal(c.entities['wikibase-property'].rows,0);
    assert.equal(pages,22);
    assert.equal(requests.filter(u=>u.origin===src.baseUrl).length,23);
    assert.equal(requests.filter(u=>u.searchParams.get('action')==='wbgetentities').length,1);
});

test('source timeouts stop URL pagination, not the next source; global deadline still wins',async t=>{
    let now=1000000;
    t.mock.method(Date,'now',()=>now);
    const calls:number[]=[];
    const get:typeof fetch=async input=>{
        calls.push(now);
        const u=new URL(String(input)),q=u.searchParams;
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(u.origin));
        assert.equal(q.get('list'),'exturlusage');
        return Response.json({query:{exturlusage:[]},...(u.origin===src.baseUrl&&{
            continue:{eucontinue:'next-'+calls.length,continue:'-||'},
        })});
    };
    const runEnd=now+fullRunBudgetMs;
    const ask=createRelationshipTransport(get,async delay=>{now+=delay;},runEnd);
    const onlyPages={communityLinks:true,dataLinks:false};
    const first=await captureFullRelationshipSource(src,registry,ask,onlyPages);
    assert.equal(first.fullCoverage?.stopped,'source-deadline');
    assert.equal(first.complete,false);
    assert.equal(calls.length,batchSourceBudgetMs/1250);
    const second=await captureFullRelationshipSource({...targets[0],cloudPacing:true},registry,ask,onlyPages);
    assert.ok(second.complete);
    assert.ok(calls.every((time,i)=>!i||time-calls[i-1]>=1250));
    now=runEnd-1000;
    const final=await captureFullRelationshipSource({...targets[1],cloudPacing:true},registry,ask,onlyPages,fullRunBudgetMs,runEnd);
    assert.equal(final.fullCoverage?.stopped,'deadline');
    assert.equal(final.fullCoverage?.budget?.limitMs,1000);
    assert.equal(final.complete,false);
});

test('a 429 during claim fetching retains earlier evidence and prevents further requests',async()=>{
    const get:typeof fetch=async input=>{
        const u=new URL(String(input)),q=u.searchParams;
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(u.origin));
        if(q.get('list')==='allpages'){
            const ns=Number(q.get('apnamespace'));
            return Response.json({query:{allpages:ns===120?Array.from({length:51},(_,i)=>({ns,title:'Item:Q'+(i+1)})):[]}});
        }
        if(q.get('ids')==='Q51')return new Response('',{status:429,headers:{'Retry-After':'120'}});
        return Response.json({entities:Object.fromEntries(q.get('ids')!.split('|').map(id=>[id,item(id)]))});
    };
    const ask=createRelationshipTransport(get,async()=>{});
    const result=await captureFullRelationshipSource(src,registry,ask);
    assert.equal(result.complete,false);
    assert.equal(result.fullCoverage?.stopped,'http-429');
    assert.equal(result.fullCoverage?.entities['wikibase-item'].rows,50);
    assert.ok(result.source.entities?.Q1);
    await assert.rejects(captureFullRelationshipSource({...targets[0],cloudPacing:true},registry,ask),/throttled/);
});

test('CLI fails if all selected sources were incomplete or held, not at the end of the cursor',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'no-link-progress-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const filename=join(dir,'fixture.json');
    const capture=await captureFullRelationshipSource(src,registry,scripted('429').ask);
    await writeFile(filename,JSON.stringify({registry:world,claims:world,captures:{[src.id]:capture}}));
    const oldExit=process.exitCode;
    t.after(()=>{process.exitCode=oldExit;});
    t.mock.method(console,'log',()=>{});
    t.mock.method(console,'error',()=>{});
    const result=await runRelationshipCli(['--items=Q100,Q101','--fixture='+filename]);
    assert.deepEqual(result.incomplete,['Q100']);
    assert.deepEqual(result.held,['Q101']);
    assert.equal(process.exitCode,1);
    process.exitCode=0;
    const empty=await runRelationshipCli(['--after=Q999','--fixture='+filename]);
    assert.deepEqual(empty.selected,[]);
    assert.equal(process.exitCode,0);
});

function indexedMock(problem?:'missing'|'loop'|'changed'|'ambiguous'|'truncated'){
    const calls:URL[]=[];
    const mock:typeof fetch=async input=>{
        const url=new URL(String(input)),q=url.searchParams;
        calls.push(url);
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true});
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(url.origin));
        if(url.pathname.includes('manifest'))return new Response('',{status:404});
        const props=[item('P1',{},'url'),item('P2',{},'url'),item('P3',{},'wikibase-item')];
        if(q.get('list')==='allpages'){
            assert.equal(q.get('apnamespace'),'122');
            return Response.json({query:{allpages:props}});
        }
        if(q.get('list')==='exturlusage'){
            assert.equal(q.get('eunamespace'),'0');
            return Response.json({query:{exturlusage:[]}});
        }
        if(q.get('prop')==='linkshere'){
            assert.equal(q.get('titles'),'Property:P1|Property:P2');
            assert.equal(q.get('lhnamespace'),'120|122|146');
            const more=q.has('lhcontinue');
            const rows=more?[item('Q1'),item('L1')]:Array.from({length:50},(_,i)=>item('Q'+(i+1)));
            if(problem==='ambiguous'&&more)rows[0].pageid++;
            const pages=props.slice(0,problem==='missing'?1:2).map((p,i)=>i===Number(more)?{...p,linkshere:rows}:p);
            return Response.json({query:{pages},batchcomplete:more&&problem!=='truncated',...((!more||problem==='loop')&&{continue:{lhcontinue:'next',continue:'-||'}})});
        }
        assert.equal(q.get('action'),'wbgetentities');
        const ids=q.get('ids')!.split('|');
        const entities=Object.fromEntries(ids.map(id=>{
            const e=props.find(p=>p.id===id)??item(id,id==='Q1'?{P1:[statement(targets[0].baseUrl+'/entity/Q2')]}:{});
            if(problem==='changed'&&id==='Q1')e.pageid++;
            return [id,e];
        }));
        return Response.json({entities});
    };
    return {ask:createRelationshipTransport(mock,async()=>{}),calls};
}

test('property-first reads all backlink pages and deduplicates across properties; only confirmed statements qualify',async()=>{
    const opts=parseOptions(['--items=Q100']);
    assert.equal(opts.exhaustive,false);
    assert.equal(parseOptions(['--exhaustive']).exhaustive,true);
    assert.throws(()=>parseOptions(['--exhaustive','--legacy-pages=1','--items=Q100']));
    const m=indexedMock();
    const c=await captureFullRelationshipSource(src,registry,m.ask,opts);
    assert.ok(c.complete,c.limitations.join(','));
    assert.deepEqual(c.fullCoverage?.index,{status:'complete',properties:2,pages:2,rows:52,candidates:51});
    const batches=m.calls.filter(u=>u.searchParams.has('ids')).map(u=>u.searchParams.get('ids')!.split('|').length);
    assert.deepEqual(batches,[3,50,1]);
    const audit=auditWikiLinks({sites:[c.source,...c.targets]},'site');
    assert.deepEqual(selectLinkCandidates(audit,opts).candidates.map(v=>v.target),['Q101']);
});

test('missing backlink pages, repeated tokens and inconsistent identities cannot qualify for writes',async()=>{
    const opts=parseOptions(['--items=Q100','--write']);
    for(const issue of ['missing','loop','ambiguous','changed','truncated'] as const){
        const m=indexedMock(issue);
        const c=await captureFullRelationshipSource(src,registry,m.ask,opts);
        assert.equal(c.complete,false,issue);
        assert.equal(c.fullCoverage?.index?.status,'incomplete');
        const report=await runLinkDiscovery(opts,{registry:async()=>world,claims:async()=>world,capture:async()=>c,fullCapture:async()=>c});
        assert.deepEqual(report.eligibleAllowlistKeys,[]);
    }
});

test('non-Cloud pacing is 500ms, conservative Cloud pacing 1250ms including transitions, and Retry-After respected',async t=>{
    let now=1000000;
    t.mock.method(Date,'now',()=>now);
    const calls:number[]=[];
    let rateLimit=false;
    const mock:typeof fetch=async()=>{
        calls.push(now);
        if(rateLimit){rateLimit=false;return new Response('',{status:429,headers:{'Retry-After':'3'}});}
        return Response.json({query:{}});
    };
    const ask=createRelationshipTransport(mock,async ms=>{now+=ms;});
    const call=(site:RegistrySite)=>ask(site,new URL(site.baseUrl+'/w/api.php'),{action:'query'});
    const off=targets[0],cloud={...targets[1],baseUrl:'https://example.wikibase.cloud'};
    await call(off);await call(off);
    assert.deepEqual(calls.map(n=>n-calls[0]),[0,500]);
    await call(cloud);await call(src);await call(off);
    assert.deepEqual(calls.map(n=>n-calls[0]),[0,500,1750,3000,4250]);
    rateLimit=true;
    await call(off);await call(off);
    assert.deepEqual(calls.map(n=>n-calls[0]),[0,500,1750,3000,4250,4750,7750,9000]);
    assert.equal(ask.minimumInterval(off),1250);
});

test('repeated 429s exhaust bounded waits; deadline forbids an early retry',async t=>{
    let now=1000000;
    t.mock.method(Date,'now',()=>now);
    let called=0;
    const get:typeof fetch=async input=>{called++;
        if(String(input).startsWith(targets[1].baseUrl))return Response.json({query:{}});
        return new Response('',{status:429});
    };
    const ask=createRelationshipTransport(get,async ms=>{now+=ms;});
    const off=targets[0],endpoint=new URL(off.baseUrl+'/w/api.php');
    await assert.rejects(ask(off,endpoint,{action:'query'}),/429/);
    assert.equal(called,9);
    await assert.rejects(ask(off,endpoint,{action:'query'}),/throttled/);
    const limited=createRelationshipTransport(get,async ms=>{now+=ms;},now+800);
    await assert.rejects(limited(off,endpoint,{action:'query'}),/429/);
    assert.equal(called,10);
    const independent=targets[1];
    await ask(independent,new URL(independent.baseUrl+'/w/api.php'),{action:'query'});
    assert.equal(called,11);
});

test('historical Cloud IDs and host claims conservatively slow custom domains without affecting identity',async()=>{
    const {registrySites}=await import('../src/rewrite/relationship-plan.js');
    const {linkRequestInterval}=await import('../src/rewrite/relationship-capture.js');
    const sites=registrySites(world).online;
    assert.equal(linkRequestInterval(sites.find(s=>s.id===src.id)!),1250);
    assert.equal(linkRequestInterval(sites.find(s=>s.id===targets[0].id)!),500);
    const old=world[1];
    const c={rank:'deprecated',mainsnak:{snaktype:'value',datatype:'string',datavalue:{value:'123'}}};
    const hosted=registrySites([{...old,claims:{...old.claims,P54:[c]}}]).online[0];
    assert.equal(linkRequestInterval(hosted),1250);
    assert.equal(hosted.baseUrl,targets[0].baseUrl);
    const formerlyCloud=registrySites([{...old,claims:{...old.claims,P54:[c],P2:[
        {...claim({id:'Q118'}),rank:'preferred'},{...claim({id:'Q8'}),rank:'deprecated'},
    ]}}]).online[0];
    assert.equal(linkRequestInterval(formerlyCloud),500);
    const ambiguous=registrySites([{...old,claims:{...old.claims,P54:[c],P2:[
        claim({id:'Q118'}),claim({id:'Q8'}),
    ]}}]).online[0];
    assert.equal(linkRequestInterval(ambiguous),1250);
});

test('full discovery resolves interwiki page links, deduplicates explicit URLs, and discovers nonstandard script path',async()=>{
    const commons={id:'Q2',baseUrl:'https://commons.wikimedia.org',lastrevid:3};
    const wd={id:'Q1',baseUrl:'https://www.wikidata.org',lastrevid:4};
    const file=commons.baseUrl+'/w/index.php?title=File:Dictionary.djvu&page=289';
    const mapped=wd.baseUrl+'/wiki/Item:Q7';
    const seen:URL[]=[];
    const mock:typeof fetch=async input=>{
        const u=new URL(String(input)),q=u.searchParams;
        seen.push(u);
        if(u.origin===src.baseUrl){
            if(u.pathname==='/w/api.php'||u.pathname==='/api.php')return new Response('',{status:404});
            if(u.pathname==='/')return new Response('',{status:301,headers:{Location:'/wiki/Main_Page'}});
            if(u.pathname==='/wiki/Main_Page')return new Response('<link rel="EditURI" type="application/rsd+xml" href="/dt/api.php?action=rsd">');
            assert.equal(u.pathname,'/dt/api.php');
        }
        if(q.get('meta')==='siteinfo'){
            const profile=siteinfo(u.origin);
            if(u.origin===src.baseUrl)profile.query.general.scriptpath='/dt';
            if(u.origin===commons.baseUrl)Object.assign(profile.query.namespaces,{'6':{id:6,name:'File'}});
            return Response.json(profile);
        }
        if(q.get('list')==='exturlusage')return Response.json({query:{exturlusage:q.get('euprotocol')==='https'?[{ns:0,pageid:1,title:'Main Page',url:file}]:[]}});
        if(q.get('prop')==='iwlinks'){
            const row={ns:0,pageid:1,title:'Main Page'};
            const more=q.has('iwcontinue');
            return Response.json({batchcomplete:more,query:{pages:[{...row,iwlinks:[{prefix:'wikidata',url:mapped,title:'Item:Q7'},{prefix:'commons',url:file,title:'File:Dictionary.djvu'}]}]},
                ...(!more&&{continue:{iwcontinue:'next',gapcontinue:'Main Page',continue:'gapcontinue||'}})});
        }
        throw Error('unexpected request '+u.href);
    };
    const c=await captureFullRelationshipSource(src,[src,wd,commons],createRelationshipTransport(mock,async()=>{}),{dataLinks:false,communityLinks:true});
    assert.equal(c.complete,true);
    assert.equal(c.fullCoverage?.rendered.interwiki.pages,2);
    assert.equal(c.source.rendered?.length,2);
    assert.equal(c.source.rendered?.find(r=>r.url===mapped)?.capture,'interwiki');
    const selection=selectLinkCandidates(auditWikiLinks({sites:[c.source,...c.targets]},'site'),{dataLinks:false,communityLinks:true});
    assert.equal(selection.included.community,2);
    assert.ok(selection.candidates.find(x=>x.target==='Q1')?.support[0].methods.includes('interwiki'));
    assert.ok(seen.some(u=>u.pathname==='/dt/api.php'&&u.searchParams.get('meta')==='siteinfo'));
    const fixtureWorld=[src,wd,commons].map(r=>({id:r.id,lastrevid:r.lastrevid,claims:{P1:[claim(r.baseUrl)],P3:[claim({id:'Q10'})],P13:[claim({id:'Q54'})]}}));
    const dir=await mkdtemp(join(tmpdir(),'interwiki-cli-'));
    try{
        const filename=join(dir,'fixture.json');
        await writeFile(filename,JSON.stringify({registry:fixtureWorld,claims:fixtureWorld,schema:{dataProperty:'P55',communityProperty:'P79'},captures:{[src.id]:c}}));
        const saved=console.log;
        console.log=()=>{};
        try{
            const report=await runRelationshipCli(['--items=Q100','--data-links=false','--fixture='+filename]);
            assert.equal(report.summary.communityPairs,2);
            assert.equal(report.proposals.find(p=>p.target==='Q1')?.sourceApi,src.baseUrl+'/dt/api.php');
        }finally{console.log=saved;}
    }finally{await rm(dir,{recursive:true,force:true});}

});

test('homepage fallback refuses cross-origin or HTTPS downgrade at every redirect hop',async()=>{
    for(const location of ['https://other.example/wiki/Main_Page','http://source.example/wiki/Main_Page']){
        const requests:URL[]=[];
        const mock:typeof fetch=async input=>{
            const u=new URL(String(input));requests.push(u);
            if(u.pathname==='/')return new Response('',{status:301,headers:{Location:location}});
            return new Response('',{status:404});
        };
        await assert.rejects(captureFullRelationshipSource(src,registry,createRelationshipTransport(mock,async()=>{})),/API discovery tried/);
        assert.deepEqual(requests.map(u=>u.pathname),['/w/api.php','/api.php','/']);
    }
});

test('offline destinations count, but cannot be sources; reused or changed hosts hold only their own links',async()=>{
    const rows=structuredClone(world);
    rows[1].claims.P13=[claim({id:'Q72'})];
    rows.push({...structuredClone(rows[2]),id:'Q300',claims:{...rows[2].claims,
        P1:[claim('https://new.example'),{...claim(targets[1].baseUrl),rank:'deprecated'}]}});
    const changed=structuredClone(rows);
    changed[3].claims.P1=[claim('https://moved.example')];
    let read=0;
    const m=scripted();
    const result=await runLinkDiscovery(parseOptions(['--items=Q100,Q101','--write']),{
        registry:async()=>read++?changed:rows,refreshAfterCapture:true,
        claims:async ids=>rows.filter(r=>ids.includes(r.id)),
        capture:async()=>{throw Error('no samples');},
        fullCapture:(s,sites)=>captureFullRelationshipSource(s,sites,m.ask),
        schema:{dataProperty:'P55',communityProperty:'P79'},
    });
    assert.ok(m.calls.every(u=>u.origin===src.baseUrl));
    assert.deepEqual(result.completed,['Q100']);
    assert.deepEqual(result.held,['Q101']);
    assert.ok(result.eligibleAllowlistKeys.includes('Q100:P55:Q101'));
    assert.ok(result.eligibleAllowlistKeys.includes('Q100:P79:Q101'));
    assert.ok(!result.proposals.some(p=>p.target==='Q102'));
    assert.equal(result.proposals.find(p=>p.target==='Q103')?.forward.data?.action,'review');
    assert.ok(!result.eligibleAllowlistKeys.includes('Q100:P55:Q103'));
    assert.ok(result.eligibleAllowlistKeys.includes('Q100:P55:Q104'));
});

test('registry matching rejects unrecognised paths, query tricks, empty interwiki titles and malformed entities',()=>{
    const root=targets[0].baseUrl;
    const urls=['/wiki/','/wiki/%2F','/wiki/Item:P4','/wiki/Item:Q4?x','/wiki/Item:https%3A%2F%2Fexample.org',
        '/wiki/../wiki/Example','/path/wiki/Example','/entity/Q4#foo','/prop/direct/P1','/w/index.php?title=File:X.jpg',
        '/wiki/Main_Page','/entity/Q2'].map(path=>root+path);
    const source={...src,siteinfo:siteinfo(src.baseUrl),rendered:urls.map(url=>({url,pageid:1,ns:0,title:'Examples'}))};
    const audit=auditWikiLinks({sites:[source,{...targets[0],registryOnly:true,scan:false}]},'site');
    const links=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    assert.deepEqual(links.candidates[0].support.map(s=>s.url),urls.slice(-2));
});

test('mh: site-level interwiki evidence uses matching resolved host and does not duplicate an explicit root URL',async()=>{
    const fallen={id:'Q301',baseUrl:'https://fallenstar.miraheze.org',lastrevid:1};
    const other={id:'Q302',baseUrl:'https://other.miraheze.org',lastrevid:1};
    const row={ns:0,title:'List of all wikis',pageid:1221};
    const match={prefix:'mh',title:'fallenstar',url:fallen.baseUrl+'/wiki/'};
    const mock:typeof fetch=async input=>{
        const u=new URL(String(input)),q=u.searchParams;
        assert.equal(u.origin,src.baseUrl);
        if(q.get('meta')==='siteinfo')return Response.json(siteinfo(src.baseUrl));
        if(q.get('list')==='exturlusage')return Response.json({query:{exturlusage:q.get('euprotocol')==='https'?[
            {...row,url:fallen.baseUrl},{...row,url:match.url},{...row,url:other.baseUrl+'/wiki/'}]:[]}});
        if(q.get('prop')==='iwlinks')return Response.json({batchcomplete:true,query:{pages:[{...row,iwlinks:[
            match,match,{prefix:'other',title:'other',url:other.baseUrl+'/wiki/'},
            {...match,url:other.baseUrl+'/wiki/'},
            {prefix:'mh',title:'other',url:other.baseUrl+'/wiki/?x=1'},
            {prefix:'mh',title:'other',url:other.baseUrl+'/wiki/#x'},
            {prefix:'mh',title:'other',url:'https://user@other.miraheze.org/wiki/'},
            {prefix:'mh',title:'other',url:other.baseUrl+'/wiki/../wiki/'},
        ]}]}});
        throw Error('unexpected request '+u.href);
    };
    const c=await captureFullRelationshipSource(src,[src,fallen,other],createRelationshipTransport(mock,async()=>{}),{dataLinks:false,communityLinks:true});
    assert.ok(c.complete);
    const a=auditWikiLinks({sites:[c.source,...c.targets]},'site');
    const selection=selectLinkCandidates(a,{dataLinks:false,communityLinks:true});
    assert.equal(selection.included.community,1);
    assert.equal(selection.candidates[0].target,fallen.id);
    assert.equal(selection.candidates[0].support.length,1);
    // Same explicit API evidence without a normal root link still works.
    const source={...c.source,rendered:c.source.rendered?.filter(r=>r.url!==fallen.baseUrl)};
    const alone=selectLinkCandidates(auditWikiLinks({sites:[source,...c.targets]},'site'),{dataLinks:false,communityLinks:true});
    assert.deepEqual(alone.candidates.map(c=>c.target),[fallen.id]);
    assert.equal(alone.candidates[0].support[0].sourcePageId,1221);
    assert.equal(alone.candidates[0].support[0].url,match.url);
    assert.ok(alone.candidates[0].support[0].methods.includes('interwiki'));
    assert.ok(alone.candidates[0].support[0].methods.includes('miraheze-site-interwiki'));
    // Duplicate recorded identities are never disambiguated by mh: syntax.
    const ambiguous=selectLinkCandidates(auditWikiLinks({sites:[source,...c.targets,{...fallen,id:'Q303',registryOnly:true,scan:false}]},'site'),{dataLinks:false,communityLinks:true});
    assert.equal(ambiguous.included.community,0);
});
