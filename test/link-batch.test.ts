import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,writeFile,rm,readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildLinkBatch,validateLinkBatch } from '../src/rewrite/link-batch.js';
import { planBatchCli,processShard } from '../src/rewrite/cli/link-batch.js';
import { parseOptions } from '../src/rewrite/cli/discover-links.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import type { LinkRunDependencies } from '../src/rewrite/cli/discover-links.js';
const snak=(value:string|{id:string})=>({rank:'normal',mainsnak:{snaktype:'value',datatype:typeof value==='string'?'url':'wikibase-item',datavalue:{value}}});
const site=(i:number):World=>({id:'Q'+i,lastrevid:i,aliases:['unpublished alias'],claims:{
    P1:[snak('https://wiki'+i+'.example')],P3:[snak({id:'Q10'})],P13:[snak({id:'Q54'})],
    P55:[],P56:[],P49:[snak('https://private.example/page?secret=secret')]}});
test('all 2848 or random 250 distinct sources partitioned within matrix limits; no registry claims leaked',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'link-batch-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const registry=Array.from({length:2848},(_,i)=>site(i+1));
    const unavailable=site(3000);unavailable.claims.P1=[snak('https://secret.example/path?secret=secret')];
    registry.push(unavailable);
    const fixture=join(dir,'fixture.json');
    await writeFile(fixture,JSON.stringify({world:registry,started:12345}));
    const all=await planBatchCli(['all','',join(dir,'all.json'),fixture]);
    assert.equal(all.selected.length,2848);assert.equal(all.shards.length,190);
    assert.deepEqual(all.shards.flatMap(s=>s.items),all.selected);
    assert.equal(validateLinkBatch(all).eligible,2848);
    assert.ok(!JSON.stringify(all).includes('secret=secret'));
    assert.ok(!JSON.stringify(all).includes('private.example'));
    assert.ok(!JSON.stringify(all).includes('unpublished alias'));
    const random=await planBatchCli(['random','250',join(dir,'random.json'),fixture]);
    assert.equal(random.selected.length,250);
    assert.equal(random.shards.length,17);
    assert.equal(new Set(random.selected).size,250);
    assert.equal(validateLinkBatch(random).selected.length,250);
    assert.equal((JSON.parse(await readFile(join(dir,'all.json'),'utf8')) as typeof all).selected.length,2848);
    const truncated=structuredClone(all);truncated.shards.pop();truncated.selected=truncated.shards.flatMap(x=>x.items);
    assert.throws(()=>validateLinkBatch(truncated),/Invalid batch partition/);
    const overlap=structuredClone(random);overlap.shards[1].items[0]=overlap.shards[0].items[0];
    assert.throws(()=>validateLinkBatch(overlap),/Invalid batch partition/);
    const max=buildLinkBatch([site(1),site(2)],12345,'random',250,()=>0);
    assert.equal(max.selected.length,2);
});

test('shard keeps earlier progress and revisits incomplete or deadline sources; independent completed sources continue',async t=>{
    let now=100;
    t.mock.method(Date,'now',()=>now);
    const world=[site(1),site(2),site(3)];
    const opts=parseOptions(['--limit=1']);
    const deps:LinkRunDependencies={
        registry:async()=>world,
        capture:async()=>{throw Error('sampling disabled');},
        claims:async()=>[],
        fullCapture:async source=>{
            if(source.id==='Q2')now=200;
            return {source:{...source,siteinfo:{query:{general:{server:source.baseUrl,scriptpath:'/w',articlepath:'/wiki/$1'},namespaces:{}}}},
                targets:[],complete:source.id==='Q1',limitations:[],checked:new Date().toISOString(),
                fullCoverage:{entities:{},rendered:{},starterSources:'complete',targets:{matched:0,profilesVerified:0,entitiesRequested:0,entitiesChecked:0,complete:true}}};
        }
    };
    const rows:string[]=[];
    const result=await processShard(['Q1','Q2','Q3'],opts,deps,undefined,150,async r=>{rows.push(r.selected[0]);});
    assert.deepEqual(result.completed,['Q1']);assert.deepEqual(result.revisit,['Q2','Q3']);assert.deepEqual(rows,['Q1','Q2']);
    await assert.rejects(processShard(['Q1'],{...opts,write:true},deps,undefined,150,async()=>{}),/credential mismatch/);
});

test('fresh planning in shard accepts target revision change without identity drift, but holds changed host',async()=>{
    const {obj,arr}=await import('../src/rewrite/relationship-plan.js');
    const old=site(1),target=site(2);
    const registry=[old,target];
    const opts=parseOptions(['--limit=1','--write']);
    const snapshot=(id:string,baseUrl:string)=>({id,baseUrl,siteinfo:{query:{general:{server:baseUrl,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':baseUrl+'/entity/'},namespaces:{
        '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},'122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'}
    }}}});
    let drift=false,edits=0;
    const fresh=async(ids:string[])=>structuredClone(registry.filter(e=>ids.includes(e.id)));
    const deps:LinkRunDependencies={registry:async()=>structuredClone(registry),claims:fresh,refreshAfterCapture:true,
        capture:async()=>{throw Error('No sampling');},schema:{dataProperty:'P55',communityProperty:'P79'},
        fullCapture:async()=>{
            target.lastrevid++;
            if(drift)target.claims.P1=[snak('https://moved.example')];
            const base='https://wiki1.example',dest='https://wiki2.example';
            return {source:{...snapshot('Q1',base),entities:{
                P1:{id:'P1',type:'property',ns:122,title:'Property:P1',datatype:'url',claims:{},pageid:2,lastrevid:2},
                Q8:{id:'Q8',type:'item',ns:120,title:'Item:Q8',pageid:8,lastrevid:8,claims:{P1:[{rank:'normal',mainsnak:{
                    property:'P1',snaktype:'value',datatype:'url',datavalue:{type:'string',value:dest+'/entity/Q8'}
                }}]}}
            }},targets:[snapshot('Q2',dest)],complete:true,limitations:[],checked:'2027-01-01T00:00:00Z',fullCoverage:{
                entities:{},rendered:{},starterSources:'complete',targets:{matched:1,profilesVerified:1,entitiesRequested:0,entitiesChecked:0,complete:true}
            }};
        }
    };
    const writer={registry:deps.registry,claims:fresh,edit:async(data:Record<string,unknown>)=>{
        assert.equal(data.id,'Q1');assert.equal(data.baserevid,old.lastrevid);
        const statements=arr(data.claims);
        assert.equal(statements.length,1);
        old.claims.P55=[{...obj(statements[0]),id:'Q1$new'} as unknown as World['claims'][string][number]];
        edits++;return ++old.lastrevid;
    }};
    const result=await processShard(['Q1'],opts,deps,writer,Date.now()+60000,async()=>{});
    assert.equal(result.written,1);assert.equal(edits,1);
    const again=await processShard(['Q1'],opts,deps,writer,Date.now()+60000,async()=>{});
    assert.equal(again.written,0);assert.equal(edits,1);
    old.claims.P55=[];
    drift=true;
    const held=await processShard(['Q1'],opts,deps,writer,Date.now()+60000,async()=>{});
    assert.deepEqual(held.revisit,['Q1']);assert.equal(edits,1);
});

test('delayed worker begins refresh at planner timestamp with overlap, not worker clock',async()=>{
    const {createRegistryGuard}=await import('../src/rewrite/sources/metadata-registry.js');
    const now='2027-01-01T01:00:00Z',started=Date.parse('2027-01-01T00:00:00Z');
    const calls:URL[]=[];
    const guard=createRegistryGuard(async input=>{
        const u=new URL(String(input));calls.push(u);
        return Response.json(u.searchParams.has('list')?{curtimestamp:now,query:{recentchanges:[]}}:{curtimestamp:now});
    });
    await guard.begin(started);
    assert.equal(guard.snapshotStarted(),started);
    await guard.refresh([site(1)],new Map());
    assert.equal(calls[1].searchParams.get('rcstart'),'2026-12-31T23:58:00Z');
    await assert.rejects(guard.begin(started-15*86400000),/invalid snapshot start/);
});
