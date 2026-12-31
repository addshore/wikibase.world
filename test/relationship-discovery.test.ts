import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOptions, runLinkDiscovery } from '../src/rewrite/cli/discover-links.js';
import { createRelationshipTransport, captureRelationshipSource } from '../src/rewrite/relationship-capture.js';
import { planRelationships, registrySites } from '../src/rewrite/relationship-plan.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import type { LinkSite } from '../src/rewrite/link-audit.js';

const item=(id:string)=>({id,'entity-type':'item','numeric-id':Number(id.slice(1))});
const claim=(value:string|ReturnType<typeof item>,rank='normal')=>({id:'claim-guid',rank,mainsnak:{snaktype:'value',datatype:typeof value==='string'?'url':'wikibase-item',datavalue:{value}}});
const relation=(id:string,property='P55')=>({id:'claim-guid',rank:'normal',mainsnak:{property,snaktype:'value',datatype:'wikibase-item',datavalue:{type:'wikibase-entityid',value:item(id)}}});
const world=(id:string,host:string):World=>({id,lastrevid:10,claims:{P1:[claim(host)],P3:[claim(item('Q10'))],P13:[claim(item('Q54'))]}});
const a=world('Q1','https://a.example'), b=world('Q2','https://b.example');
const siteinfo=(base:string)=>({query:{general:{server:base,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':base+'/entity/'},namespaces:{
    '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},'122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},
}}});
const entity=(id:string,claims:Record<string,unknown>,datatype?:string)=>({id,type:id.startsWith('P')?'property':'item',
    ns:id.startsWith('P')?122:120,title:(id.startsWith('P')?'Property:':'Item:')+id,pageid:Number(id.slice(1))+100,lastrevid:42,claims,...(datatype&&{datatype})});
const source:LinkSite={id:'Q1',baseUrl:'https://a.example',siteinfo:siteinfo('https://a.example'),
    entities:{P1:entity('P1',{},'url'),Q2:entity('Q2',{P1:[{...claim('https://b.example/entity/Q7'),mainsnak:{...claim('https://b.example/entity/Q7').mainsnak,property:'P1'}}]})},
    rendered:[{ns:0,title:'Main Page',pageid:1,url:'https://b.example/wiki/Item:Q7'}]};
const target:LinkSite={id:'Q2',baseUrl:'https://b.example',siteinfo:siteinfo('https://b.example'),entities:{Q7:entity('Q7',{})}};
const opts=parseOptions([]);

test('bounded cursor is stable; explicit IDs, switches and read-only rejection',async()=>{
    const w=[world('Q10','https://c.example'),b,a];
    const calls:string[]=[];
    const deps={registry:async()=>w,claims:async()=>w,capture:async(s:{id:string})=>{
        calls.push(s.id);
        if(s.id!=='Q1')throw Error('capture unavailable');
        return {source,targets:[target],complete:false,limitations:['sample'],checked:'fixture'};
    }};
    const one=await runLinkDiscovery({...opts,limit:1},deps);
    assert.deepEqual(one.selected,['Q1']);assert.equal(one.nextAfter,'Q1');assert.equal(one.remaining,2);
    assert.equal(one.summary.plannedPairs,1);assert.equal(one.summary.both,1);assert.equal(one.summary.proposedData,1);
    const two=await runLinkDiscovery({...opts,limit:1,after:one.nextAfter},deps);
    assert.deepEqual(two.selected,['Q2']);assert.deepEqual(two.held,['Q2']);assert.equal(two.nextAfter,'Q2');
    assert.deepEqual(calls,['Q1','Q2']);
    assert.equal((await runLinkDiscovery({...opts,items:['Q1'],communityLinks:false},deps)).summary.communityPairs,0);
    assert.equal((await runLinkDiscovery({...opts,items:['Q1'],dataLinks:false},deps)).summary.dataPairs,0);
    for(const args of [['--write'],['--limit=0'],['--limit=26'],['--after=foo'],['--data-links=false','--community-links=false'],['--items=Q1','--after=Q2']]){
        assert.throws(()=>parseOptions(args));
    }
});

test('separate data and community properties; legacy inverse held, no duplicate, drift and nonvalue guarded',async()=>{
    const report=await runLinkDiscovery({...opts,items:['Q1']},{
        registry:async()=>[a,b],claims:async()=>[a,b],
        capture:async()=>({source,targets:[target],complete:false,limitations:[],checked:'fixture'}),
    });
    const selection=report.evidence[0].selection as {candidates: Parameters<typeof planRelationships>[0]};
    const candidate=selection.candidates;
    const existing={...a,claims:{...a.claims,P55:[relation('Q2')]}};
    const schema={dataProperty:'P55' as const,communityProperty:'P99'};
    const unbound=planRelationships(candidate,[existing,b])[0];
    assert.equal(unbound.forward.data?.action,'existing-claim');
    assert.equal(unbound.forward.community?.action,'unbound-property');
    assert.equal(unbound.inverse.action,'held-missing-inverse');
    const bound=planRelationships(candidate,[existing,b],{schema})[0];
    assert.equal(bound.forward.data?.action,'existing-claim');
    assert.equal(bound.forward.community?.action,'add-claim');
    assert.equal(bound.inverse.action,'held-missing-inverse');
    const communityOnly=planRelationships(candidate.filter(c=>c.type==='community'),[existing,b],{schema})[0];
    assert.equal(communityOnly.forward.data,undefined);
    assert.equal(communityOnly.legacyP55?.action,'review-legacy-p55');
    assert.equal(communityOnly.forward.community?.action,'add-claim');
    const duplicate={...existing,claims:{...existing.claims,P55:[relation('Q2'),relation('Q2')]}};
    assert.equal(planRelationships(candidate,[duplicate,b],{schema})[0].forward.data?.action,'review');
    const nonvalue={...existing,claims:{...existing.claims,P55:[{rank:'normal',mainsnak:{snaktype:'novalue'}}]}};
    assert.equal(planRelationships(candidate,[nonvalue,b],{schema})[0].forward.data?.action,'review');
    const legacy={...a,claims:{...a.claims,P55:[relation('Q999')]}};
    assert.equal(planRelationships(candidate,[legacy,b],{schema,registryIds:new Set(['Q1','Q2'])})[0].forward.data?.action,'review');
    const drift=await runLinkDiscovery({...opts,items:['Q1']},{
        registry:async()=>[a,b],claims:async()=>[{...a,lastrevid:11},b],
        capture:async()=>({source,targets:[target],complete:false,limitations:[],checked:'fixture'}),
    });
    assert.equal(drift.proposals[0].forward.data?.action,'review');assert.deepEqual(drift.changedRegistryItems,['Q1']);
});
test('ambiguous historical host never becomes source or target',()=>{
    const duplicate=world('Q3','https://a.example');
    duplicate.claims.P13=[claim(item('Q55'))];
    const rows=registrySites([a,b,duplicate]);assert.deepEqual(rows.online.map(s=>s.id),['Q2']);
    assert.equal(rows.held[0].id,'Q1');
    // An item about a user whose homepage lives on a wiki is not a duplicate installation.
    duplicate.claims.P3=[claim(item('Q11'))];
    assert.deepEqual(registrySites([a,b,duplicate]).online.map(s=>s.id),['Q1','Q2']);
});

test('collector reads only registered guarded APIs; checks actual source and target entity; no observed URL follows',async()=>{
    const called:URL[]=[];
    const fetchImpl:typeof fetch=async(input,init)=>{
        const url=new URL(String(input));called.push(url);
        assert.equal(init?.redirect,'error');
        const host=url.origin,query=url.searchParams, action=query.get('action');
        assert.ok(['https://a.example','https://b.example'].includes(host));
        if(url.pathname.endsWith('/manifest'))return new Response('',{status:404});
        assert.equal(url.pathname,'/w/api.php');
        if(query.get('meta')==='siteinfo')return Response.json(siteinfo(host));
        if(query.get('list')==='allpages')return Response.json({query:{allpages:[{ns:122,title:'Property:P1'}]}});
        if(query.get('list')==='exturlusage')return Response.json({query:{exturlusage:[...source.rendered!,{ns:120,title:'Item:Q2',pageid:102,url:'https://outside.example/entity/Q9'}]}});
        if(action==='wbgetentities'){
            const ids=query.get('ids')!.split('|');
            return Response.json({entities:Object.fromEntries(ids.map(id=>[id,host==='https://a.example'?source.entities![id]:target.entities![id]]))});
        }
        throw Error('unexpected request');
    };
    const get=createRelationshipTransport(fetchImpl,async()=>{});
    const sites=registrySites([a,b]).online;
    const result=await captureRelationshipSource(sites[0],sites,get);
    const report=await runLinkDiscovery({...opts,items:['Q1']},{registry:async()=>[a,b],claims:async()=>[a,b],capture:async()=>result});
    assert.equal(report.summary.both,1);
    assert.equal(result.complete,false);
    assert.ok(called.some(u=>u.searchParams.get('ids')==='Q7'&&u.origin==='https://b.example'));
    assert.ok(!called.some(u=>u.hostname==='outside.example'));
    assert.ok(!JSON.stringify(report).includes('outside.example'));
    assert.ok(!JSON.stringify(report).includes('/entity/Q7'));
    await assert.rejects(()=>get(sites[0],new URL('https://outside.example/w/api.php'),{action:'query'}),/unsafe/);
});

test('transport stops following site requests after HTTP 429',async()=>{
    let called=0;
    const get=createRelationshipTransport(async()=>{called++;return new Response('',{status:429});},async()=>{});
    const s=registrySites([a]).online[0];
    await assert.rejects(()=>get(s,new URL(s.baseUrl+'/w/api.php'),{action:'query'}),/429/);
    await assert.rejects(()=>get(s,new URL(s.baseUrl+'/w/api.php'),{action:'query'}),/paused/);
    assert.equal(called,1);
});

test('actual CLI replay is read-only, prints sanitized positive evidence and accepts explicit QIDs',async()=>{
    const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
    const {tmpdir}=await import('node:os');
    const {join}=await import('node:path');
    const {spawnSync}=await import('node:child_process');
    const dir=mkdtempSync(join(tmpdir(),'wb-link-replay-'));
    try{
        const fixture=join(dir,'fixture.json');
        writeFileSync(fixture,JSON.stringify({registry:[a,b],claims:[a,b],
            captures:{Q1:{source,targets:[target],complete:false,limitations:['fixture'],checked:'fixture'}}}));
        const cli=['--import','tsx','src/rewrite/cli/discover-links.ts','--fixture='+fixture,'--items=Q1','--limit=5'];
        const result=spawnSync(process.execPath,cli,{encoding:'utf8',maxBuffer:2_000_000});
        assert.equal(result.status,0,result.stderr);
        const report=JSON.parse(result.stdout);
        assert.equal(report.mode,'read-only');assert.equal(report.summary.both,1);
        assert.ok(!result.stdout.includes('/entity/Q7'));
        assert.ok(!result.stdout.includes('/wiki/Item:Q7'));
        const reject=spawnSync(process.execPath,[...cli,'--write'],{encoding:'utf8'});
        assert.notEqual(reject.status,0);
    }finally{rmSync(dir,{recursive:true,force:true});}
});

test('critical manifest role contradiction held; generic disagreement does not invalidate unrelated declarations',async()=>{
    const {manifestQuality}=await import('../src/rewrite/link-manifest-quality.mjs');
    const props={P3:{datatype:'wikibase-item'}, P7:{datatype:'wikibase-property'}};
    const blind={propertyPairs:[{site:'Q1',property:'P7',target:'P279'}],
        trustedLabelOnlyAlignments:[{site:'Q1',property:'P3',target:'P279'}]};
    const assisted={manifestDeclarations:[{site:'Q1',property:'P3',target:'P2888'}]};
    const critical=manifestQuality('Q1',props,blind,assisted);
    assert.equal(critical.status,'hold-conflicted-manifest');assert.deepEqual(critical.heldProperties,['P3']);
    const generic=manifestQuality('Q1',props,blind,{manifestDeclarations:[{site:'Q1',property:'P7',target:'P1647'}]});
    assert.equal(generic.status,'review-disagreeing-mappings');assert.deepEqual(generic.heldProperties,['P7']);
});

test('strict legacy redirects require terminal same-registry canonical target at matching revision',async()=>{
    const {parseLegacyRedirects,legacyRelationshipIds,readLegacyRedirects}=await import('../src/rewrite/relationship-redirects.js');
    const valid={batchcomplete:true,query:{redirects:[{from:'Item:Q3914',to:'Item:Q2'}],pages:[
        {title:'Item:Q2',ns:120,contentmodel:'wikibase-item',pageid:21,lastrevid:10},
    ]}};
    assert.deepEqual([...parseLegacyRedirects(['Q3914'],valid,[a,b])],[['Q3914','Q2']]);
    const old={...a,claims:{...a.claims,P55:[relation('Q3914')]}};
    assert.deepEqual(legacyRelationshipIds([old],[a,b]),['Q3914']);
    for(const change of [
        (x:typeof valid)=>{x.query.pages[0].lastrevid=11;},
        (x:typeof valid)=>{x.query.pages[0].ns=0;},
        (x:typeof valid)=>{x.query.redirects[0].to='https://external.example/Item:Q2';},
        (x:typeof valid)=>{Object.assign(x.query.redirects[0],{tofragment:'section'});},
        (x:typeof valid)=>{x.query.redirects.push({from:'Item:Q3914',to:'Item:Q3'});},
        (x:typeof valid)=>{x.query.redirects.push({from:'Item:Q2',to:'Item:Q3'});},
        (x:typeof valid)=>{Object.assign(x.query.pages[0],{missing:true});},
    ]){
        const modified=structuredClone(valid);change(modified);
        assert.equal(parseLegacyRedirects(['Q3914'],modified,[a,b]).size,0);
    }
    const get:typeof fetch=async(input,init)=>{
        const url=new URL(String(input));assert.equal(url.origin,'https://wikibase.world');
        assert.equal(url.pathname,'/w/api.php');assert.equal(url.searchParams.get('titles'),'Item:Q3914');
        assert.equal(init?.redirect,'error');
        return Response.json(valid);
    };
    assert.deepEqual([...await readLegacyRedirects(['Q3914'],[a,b],get)],[['Q3914','Q2']]);
    const report=await runLinkDiscovery({...opts,items:['Q1']},{
        registry:async()=>[a,b],claims:async()=>[old,b],
        redirects:async()=>new Map([['Q3914','Q2']]),
        capture:async()=>({source,targets:[target],complete:false,limitations:[],checked:'fixture'}),
    });
    assert.equal(report.proposals[0].forward.data?.action,'existing-via-redirect');
    assert.equal(report.summary.proposedData,0);
    assert.deepEqual(report.legacyRedirects.verified,[{from:'Q3914',to:'Q2'}]);
});

test('unrelated verified legacy redirect unblocks a new direction and strength counts before redaction',async()=>{
    const third=world('Q3','https://c.example');
    const old={...a,claims:{...a.claims,P55:[relation('Q3914')]}};
    const report=await runLinkDiscovery({...opts,items:['Q1']},{
        registry:async()=>[a,b,third],claims:async()=>[old,b],
        redirects:async()=>new Map([['Q3914','Q3']]),
        capture:async()=>({source,targets:[target],complete:false,limitations:[],checked:'fixture'}),
    });
    assert.equal(report.proposals[0].forward.data?.action,'add-claim');
    const count=report.proposals[0].supportByType;
    assert.deepEqual(count.data,{distinctLinkRows:1,distinctSourceEntities:1,distinctSourcePages:0,distinctSources:1});
    assert.deepEqual(count.community,{distinctLinkRows:1,distinctSourceEntities:0,distinctSourcePages:1,distinctSources:1});
    assert.deepEqual(report.proposals[0].forward.data?.support,report.proposals[0].inverse.supportByType.data);
    const selection=report.evidence[0].selection as {candidates:Parameters<typeof planRelationships>[0]};
    // Repeat a deduplicated observation in the input: count once, even
    // though a redacted support row no longer carries its original URL.
    const candidates=selection.candidates.map(c=>({...c,support:[...c.support,...c.support]}));
    const counted=planRelationships(candidates,[a,b])[0];
    assert.deepEqual(counted.supportByType,count);
    assert.equal(counted.evidence.length,2);
});

test('one stock destination on advertised main page is excluded, other same-page and other-page links preserved',async()=>{
    const wd:LinkSite={id:'Q2',baseUrl:'https://www.wikidata.org',siteinfo:siteinfo('https://www.wikidata.org'),
        entities:{Q7186:entity('Q7186',{}),Q7:entity('Q7',{})}};
    const wb=world('Q2','https://www.wikidata.org');
    const s:LinkSite={...source,siteinfo:{query:{...siteinfo('https://a.example').query,
        general:{...siteinfo('https://a.example').query.general,mainpage:'Welcome_Page'}}},
        entities:{P1:entity('P1',{},'url'),Q2:entity('Q2',{P1:[{...claim('https://www.wikidata.org/entity/Q7186'),mainsnak:{...claim('https://www.wikidata.org/entity/Q7186').mainsnak,property:'P1'}}]})},
        rendered:[
            {ns:0,title:'Welcome Page',pageid:1,url:'https://www.wikidata.org/wiki/Item:Q7186'},
            {ns:0,title:'Welcome Page',pageid:1,url:'https://www.wikidata.org/wiki/Item:Q7'},
            {ns:0,title:'Research',pageid:2,url:'https://www.wikidata.org/wiki/Item:Q7186'},
        ]};
    const report=await runLinkDiscovery({...opts,items:['Q1']},{registry:async()=>[a,wb],claims:async()=>[a,wb],
        capture:async()=>({source:s,targets:[wd],complete:false,limitations:[],checked:'fixture'})});
    const selection=report.evidence[0].selection as {starterFilter:{reasons:Record<string,number>}};
    assert.equal(selection.starterFilter.reasons['reported-main-page-starter-destination'],1);
    const p=report.proposals[0];
    assert.equal(p.supportByType.data.distinctLinkRows,1);
    assert.equal(p.supportByType.community.distinctLinkRows,2);
    assert.equal(p.supportByType.community.distinctSourcePages,2);
    assert.equal(p.forward.community?.support.distinctSources,2);
});

test('confirmed separate property schema verifies property IDs, labels and datatype',async()=>{
    const {verifyRelationshipSchema}=await import('../src/rewrite/cli/discover-links.js');
    const schema={entities:{
        P55:{id:'P55',type:'property',datatype:'wikibase-item',labels:{en:{value:'links to Wikibase via statements'}}},
        P99:{id:'P99',type:'property',datatype:'wikibase-item',labels:{en:{value:'links to Wikibase via wiki pages'}}},
    }};
    const get:typeof fetch=async(input,init)=>{
        const url=new URL(String(input));assert.equal(url.origin,'https://wikibase.world');
        assert.equal(url.searchParams.get('ids'),'P55|P99');
        assert.equal(init?.redirect,'error');
        return Response.json(schema);
    };
    assert.deepEqual(await verifyRelationshipSchema(get,{dataProperty:'P55',communityProperty:'P99'}),{dataProperty:'P55',communityProperty:'P99'});
    schema.entities.P55.datatype='string';
    await assert.rejects(()=>verifyRelationshipSchema(get,{dataProperty:'P55',communityProperty:'P99'}),/schema does not match/);
});

test('write-mode guard-backed registry loads full inventory once then refreshes changed records',async()=>{
    const {createGuardedLinkRegistry}=await import('../src/rewrite/cli/discover-links.js');
    let loads=0,begins=0,refreshes=0;
    const registry=createGuardedLinkRegistry(async()=>{loads++;return [a,b];},{
        begin:async()=>{begins++;},
        refresh:async(world)=>{refreshes++;return {world:world.map(row=>row.id==='Q1'?{...row,lastrevid:row.lastrevid+1}:row)};},
    });
    assert.equal((await registry())[0].lastrevid,10);
    assert.equal((await registry())[0].lastrevid,11);
    assert.equal((await registry())[0].lastrevid,12);
    assert.equal(loads,1);assert.equal(begins,1);assert.equal(refreshes,2);
});

test('write opt-in requires exact selected-category allowlist, cannot write fixture or exceed five',()=>{
    assert.equal(parseOptions([]).write,false);
    assert.equal(parseOptions(['--allowlist=Q1:P55:Q2']).write,false);
    const plan=parseOptions(['--write','--allowlist=Q1:P55:Q2,Q1:P79:Q2']);
    assert.equal(plan.write,true);assert.deepEqual(plan.allowlist,['Q1:P55:Q2','Q1:P79:Q2']);
    for(const args of [
        ['--write'],['--write','--allowlist=Q1:P56:Q2'],
        ['--write','--data-links=false','--allowlist=Q1:P55:Q2'],
        ['--write','--fixture=x','--allowlist=Q1:P55:Q2'],
        ['--write','--allowlist=Q1:P55:Q2,Q1:P55:Q3,Q1:P55:Q4,Q1:P55:Q5,Q1:P55:Q6,Q1:P55:Q7'],
    ])assert.throws(()=>parseOptions(args));
});
