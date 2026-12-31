import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { applyForwardLinkPlans, createForwardLinkEdit, parseForwardAllowlist, type ForwardLinkReport } from '../src/rewrite/relationship-writer.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import { obj, arr, type RegistryEntity } from '../src/rewrite/relationship-plan.js';

function claim(property:string,id:string) {
    return {id:'Q2$old',type:'statement',rank:'normal',mainsnak:{
        property,snaktype:'value',datatype:'wikibase-item',datavalue:{type:'wikibase-entityid',
            value:{id,'entity-type':'item','numeric-id':Number(id.slice(1))}},
    }};
}
function entity(id:string,base:string,revision:number):World {
    return {id,lastrevid:revision,claims:{
        P1:[{rank:'normal',mainsnak:{snaktype:'value',datatype:'url',datavalue:{value:base}}}],
        P3:[claim('P3','Q10')],P13:[claim('P13','Q54')],
    }};
}
function fixture() {
    const world=[entity('Q2','https://source.example',20),entity('Q3','https://target.example',30),entity('Q4','https://other.example',40)];
    const proposal={
        source:'Q2',target:'Q3',sourceRoot:'https://source.example',targetRoot:'https://target.example',
        sourceApi:'https://source.example/w/api.php',retrieved:'2026-12-31T10:20:30.000Z',targetRevision:30,
        evidence:[
            {type:'data',sourceEntity:'Q90',sourceRevision:1234,targetEntity:'Q10',targetRoute:'entity-iri',methods:['url-statement']},
            {type:'community',sourcePageId:100,sourceNamespace:0,methods:['ordinary-page-link']},
        ],
        forward:{
            data:{item:'Q2',property:'P55',target:'Q3',baseRevision:20,action:'add-claim'},
            community:{item:'Q2',property:'P79',target:'Q3',baseRevision:20,action:'add-claim'},
        },
    };
    const report:ForwardLinkReport={eligibleAllowlistKeys:['Q2:P55:Q3','Q2:P79:Q3'],schema:{dataProperty:'P55',communityProperty:'P79'},options:{dataLinks:true,communityLinks:true},proposals:[proposal]};
    const edits:Record<string,unknown>[]=[];
    const claims=async(ids:string[]):Promise<RegistryEntity[]>=>structuredClone(world.filter(e=>ids.includes(e.id)));
    const deps={
        registry:async()=>structuredClone(world),
        claims,
        redirects:async()=>new Map<string,string>(),
        async edit(data:Record<string,unknown>){
            edits.push(data);
            const row=world.find(e=>e.id===data.id)!;
            assert.equal(row.lastrevid,data.baserevid);
            const statement=obj(arr(data.claims)[0]);
            const property=String(obj(statement.mainsnak).property);
            // Simulate MediaWiki assigning a statement GUID while preserving
            // all existing claims and the supplied semantic reference data.
            const next={...statement,id:row.id+'$new-'+property} as unknown as World['claims'][string][number];
            row.claims[property]=[...(row.claims[property]??[]),next];
            return ++row.lastrevid;
        },
    };
    return {world,report,proposal,edits,deps};
}

test('guarded writer only adds allowlisted forward links, a dated source reference, and verifies both writes at current revisions',async()=>{
    const f=fixture();
    f.world[0].claims.P55=[claim('P55','Q4')];
    const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3','Q2:P79:Q3'],f.deps);
    assert.equal(result.written,2);
    assert.equal(result.attempted,2);
    assert.deepEqual(f.edits.map(e=>e.baserevid),[20,21]);
    assert.deepEqual(f.edits.map(e=>obj(obj(arr(e.claims)[0]).mainsnak).property),['P55','P79']);
    const snaks=obj(obj(arr(obj(arr(f.edits[0].claims)[0]).references)[0]).snaks);
    const reference=new URL(String(obj(obj(arr(snaks.P21)[0]).datavalue).value));
    assert.equal(reference.origin,'https://source.example');
    assert.equal(reference.searchParams.get('revids'),'1234');
    assert.equal(obj(obj(obj(arr(snaks.P22)[0]).datavalue).value).time,'+2026-12-31T00:00:00Z');
    assert.equal(f.world[0].claims.P55.length,2);
    assert.equal(f.world[0].claims.P55[0].mainsnak.datavalue?.value && obj(f.world[0].claims.P55[0].mainsnak.datavalue.value).id,'Q4');
    assert.equal(f.world[1].claims.P56,undefined);
    const rerun=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],f.deps);
    assert.equal(rerun.written,0);
    assert.equal(f.edits.length,2);
});

test('automatic selection writes every eligible key, even beyond five, with fresh base revisions',async()=>{
    const f=fixture();
    for(const n of [5,6]){
        const target='Q'+n,root='https://target'+n+'.example';
        f.world.push(entity(target,root,n*10));
        const p=structuredClone(f.proposal);
        p.target=target;p.targetRoot=root;p.targetRevision=n*10;
        for(const direction of Object.values(p.forward)){
            direction.target=target;
            f.report.eligibleAllowlistKeys.push('Q2:'+direction.property+':'+target);
        }
        f.report.proposals.push(p);
    }
    const result=await applyForwardLinkPlans(f.report,[],f.deps);
    assert.equal(result.written,6);
    assert.deepEqual(result.rows.map(row=>row.key),f.report.eligibleAllowlistKeys);
    assert.deepEqual(f.edits.map(e=>e.baserevid),[20,21,22,23,24,25]);
});

test('automatic selection never falls back to proposals, and an explicit key restricts edits',async()=>{
    const f=fixture();
    f.report.eligibleAllowlistKeys=[];
    const empty=await applyForwardLinkPlans(f.report,[],f.deps);
    assert.deepEqual(empty.rows,[]);
    assert.equal(empty.attempted,0);
    f.report.eligibleAllowlistKeys=['Q2:P55:Q3','Q2:P79:Q3'];
    const one=await applyForwardLinkPlans(f.report,['Q2:P79:Q3'],f.deps);
    assert.equal(one.written,1);
    assert.equal(one.rows[0].key,'Q2:P79:Q3');
    assert.equal(f.edits.length,1);
    assert.equal(f.world[0].claims.P55,undefined);
});

test('automatic selection still checks keys, enabled categories and fresh revisions',async()=>{
    const f=fixture();
    f.report.eligibleAllowlistKeys.push('Q2:P56:Q3');
    await assert.rejects(applyForwardLinkPlans(f.report,[],f.deps),/Invalid eligible/);
    f.report.eligibleAllowlistKeys.pop();
    f.report.options.communityLinks=false;
    f.world[0].lastrevid++;
    const result=await applyForwardLinkPlans(f.report,[],f.deps);
    assert.equal(result.held,2);
    assert.equal(f.edits.length,0);
});

test('exact already-existing and legacy redirect relationships are never duplicated',async()=>{
    for(const old of ['Q3','Q199']){
        const f=fixture();
        f.world[0].claims.P55=[claim('P55',old)];
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],{
            ...f.deps,redirects:async()=>new Map([['Q199','Q3']]),
        });
        assert.equal(result.rows[0].action,'already-exists');
        assert.equal(f.edits.length,0);
    }
});

test('stale revisions, stale identity, malformed/unknown claims, no evidence and unselected plan actions do not edit',async()=>{
    const cases=[
        (f:ReturnType<typeof fixture>)=>{f.world[1].lastrevid++;},
        (f:ReturnType<typeof fixture>)=>{f.world[1].claims.P1[0].mainsnak.datavalue!.value='https://moved.example';},
        (f:ReturnType<typeof fixture>)=>{f.world[2].claims.P1[0].mainsnak.datavalue!.value='https://source.example';},
        (f:ReturnType<typeof fixture>)=>{f.world[0].claims.P55=[claim('P55','Q199')];},
        (f:ReturnType<typeof fixture>)=>{f.world[0].claims.P55=[{rank:'normal',mainsnak:{snaktype:'novalue',datatype:'wikibase-item'}}];},
        (f:ReturnType<typeof fixture>)=>{f.proposal.sourceApi='https://attacker.example/api.php';},
        (f:ReturnType<typeof fixture>)=>{f.proposal.sourceApi='https://source.example/api.php?token=SECRET';},
        (f:ReturnType<typeof fixture>)=>{f.proposal.retrieved='2026-02-31T10:20:30.000Z';},
        (f:ReturnType<typeof fixture>)=>{f.proposal.evidence=[];},
        (f:ReturnType<typeof fixture>)=>{f.proposal.forward.data.action='existing-claim';},
        (f:ReturnType<typeof fixture>)=>{f.report.options.dataLinks=false;},
    ];
    for(const change of cases){
        const f=fixture();change(f);
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],f.deps);
        assert.equal(result.rows[0].action,'held');
        assert.equal(f.edits.length,0);
    }
});

test('failed readback prevents later edits and never replays an uncertain write',async()=>{
    const f=fixture();
    const deps={...f.deps,claims:async(ids:string[])=>ids.length===1?[]:f.deps.claims(ids)};
    const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3','Q2:P79:Q3'],deps);
    assert.equal(result.failed,1);
    assert.equal(result.unprocessed,1);
    assert.equal(result.attempted,1);
    assert.equal(result.written,0);
    assert.equal(f.edits.length,1);
});

test('strict bounded allowlist and schema, no inverse or accidental write',async()=>{
    for(const input of [[],['Q2:P56:Q3'],['Q2:P55:Q2'],['Q2:P55:Q3','Q2:P55:Q3'],Array.from({length:6},(_,i)=>'Q2:P55:Q'+(i+3))]){
        assert.throws(()=>parseForwardAllowlist(input));
    }
    const f=fixture();
    const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q4'],f.deps);
    assert.equal(result.written,0);
    assert.throws(()=>createForwardLinkEdit('Addagent','password'));
});

test('actual wikibase-edit adapter never retries HTML429 and retains sanitized diagnostics',async()=>{
    const original=globalThis.fetch;
    let calls=0,posts=0;
    globalThis.fetch=async input=>{
        calls++;
        const action=new URL(String(input)).searchParams.get('action');
        if(action==='login')return Response.json(calls===1?{login:{token:'SECRET'}}:{login:{result:'Success'}},{headers:{'set-cookie':'wiki_session='+'a'.repeat(32)}});
        if(action==='query')return Response.json({query:{tokens:{csrftoken:'a'.repeat(42)}}});
        assert.equal(action,'wbeditentity');posts++;
        return new Response('<html>SECRET</html>',{status:429,headers:{'Retry-After':'12','set-cookie':'SECRET'}});
    };
    try{
        const f=fixture();
        const edit=createForwardLinkEdit('Addbot','SECRET');
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3','Q2:P79:Q3'],{...f.deps,edit});
        assert.equal(result.failed,1);
        assert.equal(result.unprocessed,1);
        assert.equal(posts,1);
        assert.equal(result.rows[0].diagnostic?.httpStatus,429);
        assert.equal(result.rows[0].diagnostic?.retryAfterSeconds,12);
        assert.ok(!JSON.stringify(result).includes('SECRET'));
    } finally {globalThis.fetch=original;}
});

test('real discovery runner only passes additions from completed source scans to the writer',async()=>{
    const {runLinkDiscovery,parseOptions}=await import('../src/rewrite/cli/discover-links.js');
    const f=fixture();
    const siteinfo=(base:string)=>({query:{general:{server:base,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':base+'/entity/'},namespaces:{
        '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},'122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},
    }}});
    const item=(id:string,claims:Record<string,unknown>,datatype?:string)=>({
        id,type:id.startsWith('P')?'property':'item',ns:id.startsWith('P')?122:120,
        title:(id.startsWith('P')?'Property:':'Item:')+id,pageid:Number(id.slice(1))+100,lastrevid:1234,
        claims,...(datatype&&{datatype}),
    });
    const source={
        id:'Q2',baseUrl:'https://source.example',siteinfo:siteinfo('https://source.example'),
        entities:{P1:item('P1',{},'url'),Q90:item('Q90',{P1:[{
            id:'Q90$test',rank:'normal',mainsnak:{property:'P1',snaktype:'value',datatype:'url',
                datavalue:{type:'string',value:'https://target.example/entity/Q10'}},
        }]})},
    };
    const target={id:'Q3',baseUrl:'https://target.example',siteinfo:siteinfo('https://target.example'),
        entities:{Q10:item('Q10',{})}};
    const options=parseOptions(['--items=Q2','--limit=1','--community-links=false','--write']);
    const report=await runLinkDiscovery(options,{
        registry:f.deps.registry,claims:f.deps.claims,schema:{dataProperty:'P55',communityProperty:'P79'},
        capture:async()=>{throw Error('unexpected sample');},
        fullCapture:async()=>({source,targets:[target],complete:true,limitations:[],checked:'2026-12-31T10:20:30.000Z',
            fullCoverage:{entities:{},rendered:{},starterSources:'not-requested',targets:{matched:1,profilesVerified:1,entitiesRequested:1,entitiesChecked:1,complete:true}}}),
    });
    assert.equal(report.summary.proposedData,1);
    const result=await applyForwardLinkPlans(report,options.allowlist,f.deps);
    assert.equal(result.written,1);
    assert.equal(result.failed,0);
});

test('manually typing an ineligible key cannot bypass the completion guard',async()=>{
    const f=fixture();
    f.report.eligibleAllowlistKeys=[];
    const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],f.deps);
    assert.equal(result.held,1);
    assert.equal(result.written,0);
    assert.equal(f.edits.length,0);
});

test('only a supported page route can justify a data edit without a destination entity ID',async()=>{
    for(const [route,method,expected] of [
        ['page','url-statement',1],['page','formatter-derived',1],['page','ordinary-page-link',0],
        ['site-path-candidate','url-statement',0],['entity-iri','url-statement',0],['site-root','url-statement',0],
    ] as const){
        const f=fixture();
        f.report.proposals[0].evidence=[{type:'data',sourceEntity:'Q90',sourceRevision:1234,
            targetRoute:route,methods:[method]}];
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],f.deps);
        assert.equal(result.written,expected);
        assert.equal(f.edits.length,expected);
        if(expected){
            const serialized=JSON.stringify(f.edits[0]);
            assert.ok(serialized.includes('source.example/w/api.php?action=query&revids=1234'));
            assert.ok(!serialized.includes('target.example'));
        }
    }
});
