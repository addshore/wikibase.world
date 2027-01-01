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
    const summaries:string[]=[];
    const edits:Record<string,unknown>[]=[];
    const claims=async(ids:string[]):Promise<RegistryEntity[]>=>structuredClone(world.filter(e=>ids.includes(e.id)));
    const deps={
        registry:async()=>structuredClone(world),
        claims,
        redirects:async()=>new Map<string,string>(),
        async edit(data:Record<string,unknown>,summary:string){
            summaries.push(summary);
            edits.push(data);
            const row=world.find(e=>e.id===data.id)!;
            assert.equal(row.lastrevid,data.baserevid);
            for(const value of arr(data.claims)){
                const statement=obj(value);
                const property=String(obj(statement.mainsnak).property);
                const next={...statement,id:row.id+'$new-'+property+'-'+(row.claims[property]?.length??0)} as unknown as World['claims'][string][number];
                row.claims[property]=[...(row.claims[property]??[]),next];
            }
            return ++row.lastrevid;
        },
    };
    return {world,report,proposal,edits,summaries,deps};
}

test('guarded writer only adds allowlisted forward links, a dated source reference, and verifies both links in a single revision',async()=>{
    const f=fixture();
    f.world[0].claims.P55=[claim('P55','Q4')];
    const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3','Q2:P79:Q3'],f.deps);
    assert.equal(result.written,2);
    assert.equal(result.attempted,2);
    assert.equal(result.attemptedEdits,1);
    assert.equal(result.verifiedEdits,1);
    assert.deepEqual(result.rows.map(r=>r.revision),[21,21]);
    assert.deepEqual(f.edits.map(e=>e.baserevid),[20]);
    assert.deepEqual(arr(f.edits[0].claims).map(c=>obj(obj(c).mainsnak).property),['P55','P79']);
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
    assert.equal(f.edits.length,1);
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
    assert.deepEqual(f.edits.map(e=>e.baserevid),[20]);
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
    assert.equal(result.failed,2);
    assert.equal(result.unprocessed,0);
    assert.equal(result.attemptedEdits,1);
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
    let sent:URLSearchParams|undefined;
    globalThis.fetch=async (input,init)=>{
        calls++;
        const action=new URL(String(input)).searchParams.get('action');
        if(action==='login')return Response.json(calls===1?{login:{token:'SECRET'}}:{login:{result:'Success'}},{headers:{'set-cookie':'wiki_session='+'a'.repeat(32)}});
        if(action==='query')return Response.json({query:{tokens:{csrftoken:'a'.repeat(42)}}});
        assert.equal(action,'wbeditentity');posts++;sent=new URLSearchParams(String(init?.body));
        return new Response('<html>SECRET</html>',{status:429,headers:{'Retry-After':'12','set-cookie':'SECRET'}});
    };
    try{
        const f=fixture();
        const edit=createForwardLinkEdit('Addbot','SECRET');
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3','Q2:P79:Q3'],{...f.deps,edit});
        assert.equal(result.failed,2);
        assert.equal(result.unprocessed,0);
        assert.equal(posts,1);
        assert.equal(sent?.get('baserevid'),'20');
        assert.equal(sent?.get('summary'),'Add 2 links: via statements to target.example; via wiki pages to target.example');
        assert.equal(JSON.parse(sent!.get('data')!).claims.length,2);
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

function moreLinks(){
    const f=fixture();
    const extra=structuredClone(f.proposal);
    extra.target='Q4';extra.targetRevision=40;extra.targetRoot='https://other.example';
    extra.forward.community.target='Q4';
    f.report.proposals.push(extra);
    f.report.eligibleAllowlistKeys.push('Q2:P79:Q4');
    return f;
}

test('summaries use fresh English labels, fall back to safe hosts, and reflect only accepted targets',async()=>{
    const {readRelationshipClaims}=await import('../src/rewrite/cli/discover-links.js');
    for(const variant of ['normal','unsafe','stale','long','collision','shared','missing']){
        const f=moreLinks();
        const claims=async(ids:string[])=>readRelationshipClaims(ids,async url=>{
            const params=new URL(String(url)).searchParams;
            assert.ok(params.get('props')?.includes('labels'));
            const entities=Object.fromEntries((await f.deps.claims(ids)).map(e=>{
                const name=e.id==='Q3'||(variant==='collision'&&e.id==='Q2')||(variant==='shared'&&e.id==='Q4')?
                    'Wikidata':e.id==='Q2'?'KB Test Wikibase':'Wikimedia Commons';
                const label=variant==='long'?'猫'.repeat(55)+e.id:variant==='unsafe'?'[[bad]]\n/* hi */':name;
                if(variant==='stale'&&e.id==='Q4')e.lastrevid++;
                return [e.id,{...e,type:'item',labels:{en:{value:label}}}];
            }));
            if(variant==='missing')delete entities.Q4;
            return Response.json({entities});
        },true);
        const result=await applyForwardLinkPlans(f.report,[],{...f.deps,claims});
        assert.equal(result.verifiedEdits,1);
        assert.equal(result.held,variant==='stale'||variant==='missing'?1:0);
        assert.equal(f.summaries[0],{
            normal:'Add 3 links: via statements to Wikidata; via wiki pages to Wikidata and Wikimedia Commons',
            stale:'Add 2 links: via statements to Wikidata; via wiki pages to Wikidata',
            unsafe:'Add 3 links: via statements to target.example; via wiki pages to target.example and other.example',
            missing:'Add 2 links: via statements to Wikidata; via wiki pages to Wikidata',
            collision:'Add 3 links: via statements to target.example; via wiki pages to target.example and Wikimedia Commons',
            shared:'Add 3 links: via statements to target.example; via wiki pages to target.example and other.example',
            long:'Add 3 links: 1 via statements; 2 via wiki pages',
        }[variant]);
    }
});

test('interleaved sources reuse confirmed target revisions and retain key order',async()=>{
    const f=moreLinks();
    const reverse=structuredClone(f.proposal);
    reverse.source='Q3';reverse.target='Q2';reverse.targetRevision=20;
    reverse.sourceRoot='https://target.example';reverse.sourceApi=reverse.sourceRoot+'/w/api.php';
    reverse.targetRoot='https://source.example';
    reverse.forward.data={...reverse.forward.data,item:'Q3',target:'Q2',baseRevision:30};
    f.report.proposals.push(reverse);
    f.report.eligibleAllowlistKeys.splice(1,0,'Q3:P55:Q2');
    const result=await applyForwardLinkPlans(f.report,[],f.deps);
    assert.equal(result.verifiedEdits,2);
    assert.deepEqual(result.rows.map(r=>r.revision),[21,31,21,21]);
    assert.deepEqual(result.rows.map(r=>r.key),f.report.eligibleAllowlistKeys);
});

test('missing, duplicated, mutated or extra claims stop the whole batch and leave the next source untouched',async()=>{
    for(const variant of ['missing','duplicate','old','extra','reference','rank','revision']){
        const f=moreLinks();
        f.report.eligibleAllowlistKeys.push('Q3:P55:Q4');
        const claims=async(ids:string[])=>{
            const rows=await f.deps.claims(ids);
            if(ids.length===1){
                const c=rows[0].claims;
                const last=obj(arr(c.P79)[1]);
                if(variant==='missing')arr(c.P79).pop();
                if(variant==='duplicate')arr(c.P79).push(last);
                if(variant==='old')obj(arr(c.P1)[0]).rank='deprecated';
                if(variant==='extra')c.P56=[claim('P56','Q4')];
                if(variant==='reference')last.references=obj(arr(c.P55)[0]).references;
                if(variant==='rank')last.rank='preferred';
                if(variant==='revision')rows[0].lastrevid++;
            }
            return rows;
        };
        const result=await applyForwardLinkPlans(f.report,[],{...f.deps,claims});
        assert.equal(result.failed,3,variant);
        assert.equal(result.unprocessed,1);
        assert.equal(result.verifiedEdits,0);
        assert.equal(f.edits.length,1);
    }
});

function refUrls(data:Record<string,unknown>,index:number){
    const ref=obj(arr(obj(arr(data.claims)[index]).references)[0]);
    return arr(obj(ref.snaks).P21).map(s=>obj(obj(s).datavalue).value);
}

test('cite both source and formatter revisions plus namespace-specific page search in the same edit',async()=>{
    const f=fixture(), p=f.report.proposals[0];
    p.articlePath='/site/wiki/$1';
    Object.assign(p.evidence[0],{methods:['formatter-derived'],definitionRevision:456});
    Object.assign(p.evidence[1],{sourceNamespace:4,sourceRevision:100});
    const result=await applyForwardLinkPlans(f.report,[],f.deps);
    assert.equal(result.written,2);
    assert.deepEqual(refUrls(f.edits[0],0),[
        'https://source.example/site/wiki/Special:PermanentLink/1234',
        'https://source.example/site/wiki/Special:PermanentLink/456',
    ]);
    assert.deepEqual(refUrls(f.edits[0],1),[
        'https://source.example/site/wiki/Special:LinkSearch?target=target.example&namespace=4&limit=100',
    ]);
});

test('readback allows URL reordering, not missing, duplicate or extra references',async()=>{
    for(const mode of ['reverse','missing','duplicate','extra']){
        const f=fixture(), p=f.report.proposals[0];
        p.articlePath='/wiki/$1';
        Object.assign(p.evidence[0],{methods:['target-declaration-derived'],definitionRevision:456});
        const result=await applyForwardLinkPlans(f.report,['Q2:P55:Q3'],{...f.deps,claims:async ids=>{
            const fresh=await f.deps.claims(ids);
            if(ids.length===1){
                const ref=obj(arr(obj(arr(fresh[0].claims.P55)[0]).references)[0]);
                const urls=arr(obj(ref.snaks).P21);
                assert.equal(urls.length,2);
                if(mode==='reverse')urls.reverse();
                if(mode==='missing')urls.pop();
                if(mode==='duplicate')urls[1]=urls[0];
                if(mode==='extra')urls.push(urls[0]);
            }
            return fresh;
        }});
        assert.equal(result.stopped,mode!=='reverse');
        assert.equal(result.written,mode==='reverse'?1:0);
    }
});

test('unsafe article paths use fixed API references, never captured query strings',async()=>{
    for(const path of ['//bad.example/$1','/index.php?title=$1','/wiki/../$1','/wiki/$1#secret']){
        const f=fixture(),p=f.report.proposals[0];
        p.articlePath=path;
        delete p.evidence[0].sourceRevision;
        const result=await applyForwardLinkPlans(f.report,[],f.deps);
        assert.equal(result.written,2);
        assert.deepEqual(refUrls(f.edits[0],0),['https://source.example/w/api.php?action=wbgetentities&ids=Q90&props=claims&format=json']);
        assert.deepEqual(refUrls(f.edits[0],1),['https://source.example/w/api.php?action=query&pageids=100&prop=extlinks&ellimit=max&format=json']);
    }
});

test('only verified Wikidata property IDs are accepted on the direct-property route',async()=>{
    for(const targetEntity of ['P31','Q31']){
        const f=fixture(),p=f.report.proposals[0];
        f.world[1]=entity('Q1','https://www.wikidata.org',30);
        p.target=p.forward.data!.target='Q1';
        p.targetRoot='https://www.wikidata.org';
        p.articlePath='/wiki/$1';
        Object.assign(p.evidence[0],{targetRoute:'direct-property',targetEntity});
        f.report.eligibleAllowlistKeys=['Q2:P55:Q1'];
        const result=await applyForwardLinkPlans(f.report,[],f.deps);
        assert.equal(result.written,targetEntity==='P31'?1:0);
        if(targetEntity==='P31')assert.deepEqual(refUrls(f.edits[0],0),['https://source.example/wiki/Special:PermanentLink/1234']);
    }
});

test('interwiki-only page reference resolves the source iwlinks instead of external LinkSearch',async()=>{
    const f=fixture();
    f.proposal.sourceApi='https://source.example/dt/api.php';
    f.proposal.evidence[1].methods.push('interwiki');
    const result=await applyForwardLinkPlans(f.report,['Q2:P79:Q3'],f.deps);
    assert.equal(result.written,1);
    const snaks=obj(obj(arr(obj(arr(f.edits[0].claims)[0]).references)[0]).snaks);
    const reference=new URL(String(obj(obj(arr(snaks.P21)[0]).datavalue).value));
    assert.equal(reference.pathname,'/dt/api.php');
    assert.equal(reference.searchParams.get('prop'),'iwlinks');
    assert.equal(reference.searchParams.get('iwprop'),'url');
    assert.equal(reference.searchParams.get('pageids'),'100');
});

test('fresh World guards accept offline destinations, never offline sources or reused roots',async()=>{
    const f=fixture();
    f.world[1].claims.P13=[claim('P13','Q72')];
    assert.equal((await applyForwardLinkPlans(f.report,[],f.deps)).written,2);
    const g=fixture();
    g.world[0].claims.P13=[claim('P13','Q72')];
    assert.equal((await applyForwardLinkPlans(g.report,[],g.deps)).written,0);
    const h=fixture();
    h.world[1].claims.P13=[claim('P13','Q72')];
    h.world.push(entity('Q5',h.proposal.targetRoot,50));
    assert.equal((await applyForwardLinkPlans(h.report,[],h.deps)).written,0);
});

test('proven mh site-level interwiki reference is scoped to the exact wiki name',async()=>{
    const f=fixture();
    f.proposal.targetRoot='https://fallenstar.miraheze.org';
    f.world[1]=entity('Q3',f.proposal.targetRoot,30);
    f.report.proposals[0].evidence[1].targetRoute='site-root';
    f.proposal.evidence[1].methods.push('interwiki','miraheze-site-interwiki');
    const result=await applyForwardLinkPlans(f.report,['Q2:P79:Q3'],f.deps);
    assert.equal(result.written,1);
    const reference=new URL(String(refUrls(f.edits[0],0)[0]));
    assert.equal(reference.searchParams.get('iwprefix'),'mh');
    assert.equal(reference.searchParams.get('iwtitle'),'fallenstar');
    assert.equal(reference.searchParams.get('pageids'),'100');

    const g=fixture();
    g.proposal.evidence[1].methods.push('interwiki','miraheze-site-interwiki');
    g.report.proposals[0].evidence[1].targetRoute='site-root';
    assert.equal((await applyForwardLinkPlans(g.report,['Q2:P79:Q3'],g.deps)).written,0);
});
