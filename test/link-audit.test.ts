import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { auditWikiLinks, type LinkSite } from '../src/rewrite/link-audit.js';
import { selectLinkCandidates } from '../src/rewrite/link-candidates.js';

const A='https://source.example',B='https://target.example';
function site(id:string,baseUrl:string):LinkSite{
    return {id,baseUrl,siteinfo:{query:{general:{server:baseUrl,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':baseUrl+'/entity/'},namespaces:{
        '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},
        '122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},
    }}},entities:{}};
}
function snak(property:string,datatype:string,value:unknown){return {property,datatype,snaktype:'value',datavalue:{value}};}
function statement(property:string,datatype:string,value:unknown,id='s1',extra={}){return {id,rank:'normal',mainsnak:snak(property,datatype,value),...extra};}
function entity(id:string,claims:Record<string,unknown>,datatype?:string){return {id,type:id.startsWith('P')?'property':'item',ns:id.startsWith('P')?122:120,title:(id.startsWith('P')?'Property:':'Item:')+id,pageid:Number(id.slice(1))+100,lastrevid:5,claims,...(datatype&&{datatype})};}
const itemValue=(id:string)=>({id,'entity-type':id.startsWith('P')?'property':'item','numeric-id':Number(id.slice(1))});
function example(){const a=site('A',A),b=site('B',B);b.entities!.Q7=entity('Q7',{});return {a,b};}
test('distinguishes ordinary page entity and nonentity links, direct mainsnak, qualifier/reference and rendered corroboration',()=>{
    const {a,b}=example();
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','url',B+'/entity/Q7','guid',{qualifiers:{P2:[snak('P2','url',B+'/entity/Q7')]},references:[{snaks:{P2:[snak('P2','url',B+'/wiki/Help:Data')]}}]})],P3:[statement('P3','wikibase-item',itemValue('Q7'))]});
    a.rendered=[{title:'Item:Q1',ns:120,pageid:101,url:B+'/entity/Q7'},
        {title:'Main Page',ns:0,pageid:1,url:B+'/wiki/Item:Q7'},{title:'Main Page',ns:0,pageid:1,url:B+'/wiki/Help:Data'},
        {title:'Item:Q99',ns:120,pageid:199,url:B+'/entity/Q7'}];
    const r=auditWikiLinks({sites:[a,b]});
    const direct=r.links.find(x=>x.source.entity==='Q1'&&x.url.endsWith('/entity/Q7'))!;
    assert.equal(direct.target.existence,'captured');
    assert.deepEqual(direct.evidence.map(e=>[e.method,e.slot]),[['url-statement','main'],['url-statement','qualifier'],['rendered-corroboration',undefined]]);
    assert.ok(r.links.some(x=>x.evidence.some(e=>e.slot==='reference')&&x.target.kind==='page'));
    assert.ok(r.links.some(x=>x.source.title==='Main Page'&&x.target.kind==='entity-page'&&x.evidence[0].method==='ordinary-page-link'));
    assert.ok(r.links.some(x=>x.source.title==='Main Page'&&x.target.kind==='page'));
    assert.ok(r.links.some(x=>x.source.title==='Item:Q99'&&x.evidence[0].method==='entity-rendered-link'));
    assert.equal(r.links.filter(x=>x.source.entity==='Q1'&&x.url.endsWith('/entity/Q7')).length,1);
    assert.ok(!r.links.some(x=>x.evidence.some(e=>e.property==='P3')));
});
test('uses actual formatter value once; retains alternate paths and unused declarations separately',()=>{
    const {a,b}=example();
    a.manifest={api:{action:A+'/w/api.php'},equiv_entities:{'wikidata.org':{properties:{P1630:'P15'}}}};
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',B+'/entity/$1'),statement('P15','string',B+'/wiki/Item:$1'),statement('P15','string',B+'/wiki/NotAnEntity:$1'),statement('P15','string','invalid-S1')]},'external-id');
    a.entities!.P6=entity('P6',{P15:[statement('P15','string',B+'/entity/$1')]},'string');
    a.entities!.Q1=entity('Q1',{P5:[statement('P5','external-id','Q7')]});
    const r=auditWikiLinks({sites:[a,b]});
    assert.equal(r.links.length,1);
    assert.equal(r.links[0].target.entity,'Q7');
    assert.equal(r.links[0].evidence[0].alternatives?.length,3);
    assert.equal(r.links[0].evidence[0].method,'formatter-derived');
    assert.equal(r.summary.declaredUnusedInCapture,1);
    assert.ok(r.reviews.some(x=>x.reason.includes('malformed')));
});
test('explicit formatter or target declaration can map actual item/property values, never standalone local IDs',()=>{
    const {a,b}=example();
    a.formatterRoles=[{property:'P15',evidence:'explicit sampled formatter role'}];
    a.targetRoles=[{property:'P16',evidence:'explicit target site role'}];
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',B+'/entity/$1')]},'wikibase-item');
    a.entities!.P6=entity('P6',{P16:[statement('P16','url',B)]},'wikibase-property');
    a.entities!.Q1=entity('Q1',{P5:[statement('P5','wikibase-item',itemValue('Q7'))],P6:[statement('P6','wikibase-property',itemValue('P8'))],P7:[statement('P7','wikibase-item',itemValue('Q7'))]});
    const r=auditWikiLinks({sites:[a,b]});
    assert.deepEqual(r.links.map(x=>[x.target.entity,x.evidence[0].method]),[['Q7','formatter-derived'],['P8','target-declaration-derived']]);
});
test('actual formatter conflicts are review-only and placeholders in hostname are unsafe',()=>{
    const {a,b}=example(),c=site('C','https://other.example');
    a.formatterRoles=[{property:'P15',evidence:'explicit formatter'}];
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',B+'/entity/$1'),statement('P15','string',c.baseUrl+'/entity/$1')]},'external-id');
    a.entities!.P6=entity('P6',{P15:[statement('P15','string','https://$1.example/entity/Q7')]},'string');
    a.entities!.Q1=entity('Q1',{P5:[statement('P5','external-id','Q7')],P6:[statement('P6','string','target')]});
    const r=auditWikiLinks({sites:[a,b,c]});
    assert.equal(r.links.length,0);
    assert.ok(r.reviews.some(x=>x.reason.includes('ambiguous formatter target')));
    assert.ok(r.reviews.some(x=>x.reason.includes('malformed or unsafe')));
});
test('matches full installation path, rejects wrong/ambiguous roots and marks uncaptured or missing targets',()=>{
    const {a,b}=example();
    b.entities!.Q8={id:'Q8',missing:''};
    const nested=site('N',B+'/nested');nested.siteinfo={query:{general:{server:B,articlepath:'/nested/wiki/$1','wikibase-conceptbaseuri':B+'/nested/entity/'},namespaces:{120:{id:120,name:'Item',defaultcontentmodel:'wikibase-item'}}}};
    const unknown={id:'U',baseUrl:'https://unverified.example'};
    a.entities!.Q1=entity('Q1',{P1:[
        statement('P1','url',B+'/entity/Q7'),statement('P1','url',B+'/entity/Q8'),statement('P1','url',B+'/nested/entity/Q9'),
        statement('P1','url','https://unverified.example/entity/Q1'),statement('P1','url',B+'/nested/%2e%2e/entity/Q7'),
        statement('P1','url','https://target.example.evil/entity/Q7'),
    ]});
    const r=auditWikiLinks({sites:[a,b,nested,unknown]});
    assert.ok(r.links.some(x=>x.target.site==='N'&&x.target.entity==='Q9'));
    assert.ok(r.links.some(x=>x.target.existence==='missing-captured'&&x.targetEvidence==='missing-entity'));
    assert.ok(r.links.some(x=>x.target.kind==='entity-shaped-candidate'&&x.target.site==='U'));
    assert.ok(r.links.some(x=>x.target.kind==='invalid'));
    assert.ok(r.links.some(x=>x.target.kind==='external'&&x.url.includes('.evil')));
    const duplicate=site('duplicate',B);
    assert.ok(auditWikiLinks({sites:[a,b,duplicate]}).links.some(x=>x.target.kind==='ambiguous'));
});
test('non-entity literal URL mentions and historical/non-value evidence are not current mainsnak links',()=>{
    const {a,b}=example();
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','string','See '+B+'/entity/Q7')],P2:[statement('P2','url',B+'/wiki/Item:Q7','s2',{rank:'deprecated'})],P3:[{rank:'normal',mainsnak:{property:'P3',datatype:'url',snaktype:'novalue'}}]});
    const r=auditWikiLinks({sites:[a,b]});
    assert.equal(r.links.length,2);
    assert.ok(r.links.every(x=>x.structuralEvidence==='other-claim-context'));
    assert.ok(r.links.some(x=>x.evidence[0].method==='literal-url-mention'));
});
test('compact reproducible real capture demonstrates the requested distinctions',()=>{
    const r=auditWikiLinks(JSON.parse(readFileSync(new URL('../examples/link-audit-sample.json',import.meta.url),'utf8')));
    const direct=r.links.find(x=>x.sourceSite==='Q309'&&x.source.entity==='Q132118'&&x.target.entity==='Q2426')!;
    assert.equal(direct.target.existence,'captured');
    assert.ok(direct.evidence.some(e=>e.method==='rendered-corroboration'));
    const formatter=r.links.filter(x=>x.sourceSite==='Q324'&&x.source.entity==='Q2426'&&x.evidence.some(e=>e.property==='P273'&&e.method==='formatter-derived'));
    assert.equal(formatter.length,1);
    assert.equal(formatter[0].target.entity,'Q125914662');
    assert.equal(formatter[0].evidence.find(e=>e.property==='P273')?.alternatives?.length,3);
    assert.ok(r.links.some(x=>x.sourceSite==='Q3'&&x.target.site==='Q2'&&x.target.kind==='page'&&x.evidence.some(e=>e.property==='P46')));
    assert.ok(r.links.some(x=>x.sourceSite==='Q3'&&x.target.entity==='P642'&&x.target.existence==='missing-captured'));
    const ordinary=r.links.filter(x=>x.sourceSite==='Q1220'&&x.source.title==='Main Page'&&x.target.site==='Q1');
    assert.equal(ordinary.filter(x=>x.target.kind==='entity-page').length,5);
    assert.equal(ordinary.filter(x=>x.target.kind==='page').length,5);
});

test('data and community selections use separate strict support and exact typed exclusions',async()=>{
    const {selectLinkCandidates}=await import('../src/rewrite/link-candidates.js');
    const {a,b}=example();
    a.entities!.Q1=entity('Q1',{P1:[
        statement('P1','url',B+'/entity/Q7','known'),
        statement('P1','url',B+'/entity/Q99','unchecked'),
        statement('P1','url',B+'/wiki/Help:Data','nonentity'),
    ],P2:[statement('P2','string','Mention '+B+'/entity/Q7','mention')],
    P3:[statement('P3','string','reference','ref',{references:[{snaks:{P4:[snak('P4','url',B+'/entity/Q7')]}}]})]});
    a.rendered=[{title:'Main Page',ns:0,pageid:1,url:B+'/wiki/Help:Data'}, {title:'Item:Q1',ns:120,pageid:101,url:B+'/entity/Q7'}];
    const audit=auditWikiLinks({sites:[a,b]});
    const both=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    assert.deepEqual(both.available,{data:1,community:1});
    assert.deepEqual(both.included,{data:1,community:1});
    const data=both.candidates.find(c=>c.type==='data')!;
    const community=both.candidates.find(c=>c.type==='community')!;
    assert.equal(data.support.length,1);
    assert.deepEqual(data.support[0].statements.map(s=>s.statement),['known']);
    assert.equal(community.support.length,1);
    assert.deepEqual(community.support[0].methods,['ordinary-page-link']);
    assert.ok(both.nonPromotedEvidence['literal-url-mention:main']);
    assert.ok(both.nonPromotedEvidence['url-statement:reference']);
    assert.ok(both.reviewOnlyReasons['data-target-entity-not-verified']);
    assert.deepEqual(selectLinkCandidates(audit,{dataLinks:true,communityLinks:false}).included,{data:1,community:0});
    assert.deepEqual(selectLinkCandidates(audit,{dataLinks:false,communityLinks:true}).included,{data:0,community:1});
    const filtered=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true,exclusions:[{type:'community',target:'B',reason:'specific target only'}]});
    assert.deepEqual(filtered.included,{data:1,community:0});
    assert.deepEqual(filtered.excluded,{data:0,community:1});
    assert.deepEqual(filtered.excludedCandidates[0].reasons,['specific target only']);
    assert.throws(()=>selectLinkCandidates(audit,{dataLinks:false,communityLinks:false}),/Select data/);
    assert.throws(()=>selectLinkCandidates(audit,{dataLinks:true,communityLinks:true,exclusions:[{type:'community',target:'*',reason:'blanket'}]}),/exact captured/);
    assert.throws(()=>selectLinkCandidates(audit,{dataLinks:true,communityLinks:true,exclusions:[{type:'data',reason:'blanket'}]}),/exact source/);
});

test('actual CLI supports both choices, individual modes, specific exclusion, and rejects no mode/invalid/write',async()=>{
    const {spawnSync}=await import('node:child_process');
    const args=['--import','tsx','src/rewrite/cli/audit-links.ts','--input=examples/link-audit-sample.json'];
    const run=(flags:string[])=>spawnSync(process.execPath,[...args,...flags],{encoding:'utf8',maxBuffer:2_000_000});
    const base=run([]);assert.equal(base.status,0,base.stderr);
    const both=JSON.parse(base.stdout).selection;
    assert.ok(both.included.data>0&&both.included.community>0);
    for(const [flags,key] of [[['--data-links=true','--community-links=false'],'community'],[['--data-links=false','--community-links=true'],'data']] as const){
        const r=run([...flags]);assert.equal(r.status,0,r.stderr);
        const selection=JSON.parse(r.stdout).selection;
        assert.equal(selection.included[key],0);
        assert.equal(selection.disabled[key],both.available[key]);
    }
    const excluded=run(['--exclusions=examples/link-audit-exclusions.json']);
    assert.equal(excluded.status,0,excluded.stderr);
    const selected=JSON.parse(excluded.stdout).selection;
    assert.equal(selected.included.data,both.included.data);
    assert.ok(selected.excluded.community>0);
    assert.ok(selected.excludedCandidates.every((c:{type:string;target:string})=>c.type==='community'&&c.target==='Q1'));
    for(const flags of [['--data-links=false','--community-links=false'],['--data-links=yes'],['--community-links=0'],['--write'],['--data-links=true','--data-links=false']]){
        const failure=run(flags);
        assert.notEqual(failure.status,0,flags.join(' '));
        assert.equal(failure.stdout,'');
    }
});

test('stock cluster is provisional, same-page only, ordinary links only, and keeps unrelated content',async()=>{
    const {selectLinkCandidates}=await import('../src/rewrite/link-candidates.js');
    const r=JSON.parse(readFileSync(new URL('../examples/link-audit-sample.json',import.meta.url),'utf8'));
    const a=r.sites.find((x:LinkSite)=>x.id==='Q1220') as LinkSite;
    const wd=r.sites.find((x:LinkSite)=>x.id==='Q1') as LinkSite;
    const start=a.rendered!.filter(x=>x.url.startsWith('https://www.wikidata.org/'));
    assert.equal(start.length,10);
    const genuine={title:start[0].title,ns:start[0].ns,pageid:start[0].pageid,url:'https://www.wikidata.org/wiki/Q42'};
    a.rendered=[...start,genuine];
    const scan=()=>auditWikiLinks({sites:[a,wd]});
    const opts={dataLinks:true,communityLinks:true};
    let audit=scan(),sel=selectLinkCandidates(audit,opts);
    assert.equal(sel.starterFilter.provisionalPages,1);
    assert.equal(sel.starterFilter.suppressedSupportRows,10);
    assert.equal(sel.rawAvailable.community,1);
    assert.equal(sel.included.community,1);
    assert.equal(sel.candidates.find(x=>x.type==='community')!.support.length,1);
    assert.ok(audit.links.some(x=>x.url.endsWith('/Q7186')));
    // The same five IDs scattered between pages are not a cluster.
    a.rendered=[...start.map((x,i)=>i===0?{...x,title:'Different page',pageid:999}:x)];
    sel=selectLinkCandidates(scan(),opts);
    assert.equal(sel.starterFilter.suppressedSupportRows,0);
    // Partial set: no suppression, even help by default.
    a.rendered=start.slice(1);
    sel=selectLinkCandidates(scan(),opts);
    assert.equal(sel.starterFilter.suppressedSupportRows,0);
    // Opt-in broader rule inspects MyLanguage destination and locale path,
    // not the wrapper: an ordinary Special:MyLanguage/Q42 is retained.
    a.rendered=[{...genuine,url:'https://www.wikidata.org/wiki/Special:MyLanguage/Help:Item/de'},
        {...genuine,url:'https://www.wikidata.org/wiki/Wikidata:Glossary#other'},
        {...genuine,url:'https://www.wikidata.org/wiki/Special:MyLanguage/Q42'}];
    sel=selectLinkCandidates(scan(),{...opts,ignoreWikidataHelp:true});
    assert.equal(sel.starterFilter.suppressedSupportRows,2);
    assert.equal(sel.candidates.find(x=>x.type==='community')!.support.length,1);
    // Non-Wikidata Help is never suppressed by the rule.
    const b=site('B',B);a.rendered=[{...genuine,url:B+'/wiki/Help:Data'}];
    sel=selectLinkCandidates(auditWikiLinks({sites:[a,b]}),{...opts,ignoreWikidataHelp:true});
    assert.equal(sel.included.community,1);assert.equal(sel.starterFilter.suppressedSupportRows,0);
    a.rendered=start;sel=selectLinkCandidates(scan(),{dataLinks:true,communityLinks:false});
    assert.equal(sel.included.community,0);assert.equal(sel.starterFilter.suppressedSupportRows,10);
});

test('qualified formatter declarations use only the mainsnak; conflicts and incomplete or inactive declarations do not become links', () => {
    const {a,b}=example(), c=site('C','https://other.example');
    c.entities!.Q7=entity('Q7',{});
    a.formatterRoles=[{property:'P15',evidence:'corroborated formatter role'}];
    const qualified=(value:string, extra={})=>statement('P15','string',value,'qualified',{
        qualifiers:{P16:[snak('P16','url',c.baseUrl+'/entity/Q7')]}, ...extra,
    });
    a.entities!.P5=entity('P5',{P15:[qualified(B+'/entity/$1')]},'external-id');
    a.entities!.P6=entity('P6',{P15:[qualified(B+'/entity/$1'),qualified(c.baseUrl+'/entity/$1')]},'external-id');
    a.entities!.P7=entity('P7',{P15:[qualified(B+'/entity/$1',{rank:'deprecated'})]},'external-id');
    a.entities!.P8=entity('P8',{P15:[qualified('https://$1.example/entity/Q7')]},'external-id');
    a.entities!.P9=entity('P9',{P15:[qualified(B+'/entity/$1',{mainsnak:{property:'P15',snaktype:'novalue',datatype:'string'}})]},'external-id');
    a.entities!.Q1=entity('Q1',Object.fromEntries(['P5','P6','P7','P8','P9'].map(p=>[p,[statement(p,'external-id','Q7')]])));
    const result=auditWikiLinks({sites:[a,b,c]});
    const uses=result.links.flatMap(l=>l.evidence).filter(e=>e.method==='formatter-derived');
    assert.equal(uses.length,1);
    assert.equal(uses[0].property,'P5');
    assert.ok(result.reviews.some(x=>x.reason.includes('ambiguous formatter target')));
});

test('validated entity HTTPS twins including Wikidata remain narrow exact-route matches',()=>{
    const a=site('Q100',A), wd=site('Q1','https://www.wikidata.org'), other=site('Q101',B);
    for(const w of [wd,other]){
        const general=(w.siteinfo!.query as {general:Record<string,unknown>}).general;
        general['wikibase-conceptbaseuri']=w.baseUrl.replace('https:','http:')+'/entity/';
        w.entities!.Q7=entity('Q7',{});
        w.entities!.P8=entity('P8',{},'string');
    }
    wd.entities!.Q9={id:'Q9',missing:''};
    wd.entities!.Q10={...entity('Q10',{}),redirects:{from:'Q10',to:'Q7'}};
    wd.entities!.Q11={...entity('Q11',{}),ns:122}; // wrong entity namespace
    const urls=[
        'https://www.wikidata.org/entity/Q7','https://www.wikidata.org/entity/P8',
        'https://www.wikidata.org/entity/Q9','https://www.wikidata.org/entity/Q10',
        'https://www.wikidata.org/entity/Q11','https://www.wikidata.org/entity/Q12',
        'https://www.wikidata.org/entity/Q7#fragment','https://www.wikidata.org/entity/Q7?',
        'https://www.wikidata.org/entity/Q7/','https://www.wikidata.org/entity/L7',
        'https://www.wikidata.org/entity/Q7?foo=bar','https://www.wikidata.org:443/entity/Q7',
        'https://www.wikidata.org.evil/entity/Q7','https://wikidata.org/entity/Q7',
        B+'/entity/Q7','http://www.wikidata.org/entity/Q7',
    ];
    a.entities!.Q1=entity('Q1',{P1:urls.map((u,i)=>statement('P1','url',u,'s'+i))});
    const report=auditWikiLinks({sites:[a,wd,other]});
    const by=(u:string)=>report.links.find(r=>r.rawUrls.includes(u))!;
    assert.equal(by(urls[0]).target.existence,'captured');
    assert.equal(by(urls[1]).target.existence,'captured');
    assert.equal(by(urls[2]).target.existence,'missing-captured');
    assert.equal(by(urls[3]).target.existence,'redirect-captured');
    assert.equal(by(urls[4]).target.existence,'not-checked');
    assert.equal(by(urls[5]).target.existence,'not-checked');
    for(const u of [...urls.slice(6,14)])assert.notEqual(by(u).target.kind,'entity-iri');
    assert.equal(by(urls[14]).target.existence,'captured');
    assert.equal(by(urls[15]).target.existence,'captured');
    assert.ok(selectLinkCandidates(report,{dataLinks:true,communityLinks:true}).candidates.some(c=>c.type==='data'&&c.target==='Q1'));
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','url',urls[11])]});
    assert.notEqual(auditWikiLinks({sites:[a,wd]}).links[0].target.kind,'entity-iri');
    const general=(wd.siteinfo!.query as {general:Record<string,unknown>}).general;
    general['wikibase-conceptbaseuri']='http://www.wikidata.org/other/';
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','url',urls[0])]});
    assert.notEqual(auditWikiLinks({sites:[a,wd]}).links[0].target.kind,'entity-iri');
});

test('HTTP(S) scheme twins count once per verified source route, retain snaks and flag only noncanonical variants',()=>{
    const {a,b}=example();
    b.entities!.P8=entity('P8',{},'string');
    const http=B.replace('https:','http:');
    const direct=[B+'/entity/Q7',http+'/entity/Q7',B+'/wiki/Item:Q7',http+'/wiki/Item:Q7'];
    a.entities!.Q1=entity('Q1',{P1:direct.map((u,i)=>statement('P1','url',u,'scheme-'+i))});
    a.rendered=[
        {ns:0,title:'Ordinary',pageid:42,url:direct[0]},
        {ns:0,title:'Ordinary',pageid:42,url:direct[1]},
        {ns:0,title:'Ordinary',pageid:42,url:http+'/entity/Q99'}, // unverified
        {ns:0,title:'Ordinary',pageid:42,url:http+'/wiki/Ordinary'}, // not API-verified entity route
    ];
    const audit=auditWikiLinks({sites:[a,b]});
    const selection=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    const data=selection.candidates.find(c=>c.type==='data')!,community=selection.candidates.find(c=>c.type==='community')!;
    assert.equal(data.support.length,2,'concept and article paths remain distinct');
    assert.equal(data.support.flatMap(s=>s.statements).length,4,'raw statements retained');
    assert.equal(community.support.length,1);
    assert.equal(audit.schemeReview.summary.deduplicatedRows,3);
    assert.equal(audit.schemeReview.summary.duplicateGroups,3);
    assert.equal(audit.schemeReview.summary.verifiedAlternateGroups,3);
    assert.equal(audit.schemeReview.summary.unverifiedAlternateRows,1);
    assert.ok(audit.links.some(r=>r.target.entity==='Q99'&&r.targetEvidence==='candidate-only'));
    assert.ok(audit.links.some(r=>r.rawUrls.includes(http+'/wiki/Ordinary')&&r.targetEvidence==='candidate-only'));
    assert.equal(audit.relationships[0].currentUrlStatements,4,'raw snak counts remain separate from route counts');
    assert.ok(audit.schemeReview.issues.every(r=>!JSON.stringify(r).includes('://')));
    // The advertised HTTP IRI itself remains canonical and not a warning.
    (b.siteinfo!.query as {general:Record<string,unknown>}).general['wikibase-conceptbaseuri']=http+'/entity/';
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','url',http+'/entity/Q7')]});a.rendered=[];
    const canonical=auditWikiLinks({sites:[a,b]});
    assert.equal(canonical.schemeReview.summary.advertisedHttpRows,1);assert.equal(canonical.schemeReview.issues.length,0);
});

test('single verified alternate scheme has review reason; unverified twins never become positive typed candidates',()=>{
    const {a,b}=example(),http=B.replace('https:','http:');
    a.entities!.Q1=entity('Q1',{P1:[statement('P1','url',http+'/entity/Q7')]});
    const verified=auditWikiLinks({sites:[a,b]});
    assert.equal(verified.schemeReview.issues[0].reason,'http-noncanonical-variant');
    assert.equal(verified.schemeReview.summary.duplicateGroups,0);
    assert.equal(selectLinkCandidates(verified,{dataLinks:true,communityLinks:true}).candidates.length,1);
    b.entities={};
    const unknown=auditWikiLinks({sites:[a,b]});
    assert.equal(unknown.schemeReview.issues[0].reason,'alternate-scheme-target-unverified');
    assert.equal(selectLinkCandidates(unknown,{dataLinks:true,communityLinks:true}).candidates.length,0);
});

test('alternate scheme recognition refuses overlapping installations, credentials, ports and query/fragment paths',()=>{
    const {a,b}=example(),http=B.replace('https:','http:');
    const urls=[http+'/entity/Q7',http+'/entity/Q7?x=1',http+'/entity/Q7#',http+'/entity/Q7/',
        'http://user@target.example/entity/Q7','http://target.example:80/entity/Q7','http://www.target.example/entity/Q7'];
    a.entities!.Q1=entity('Q1',{P1:urls.map((u,i)=>statement('P1','url',u,'guard-'+i))});
    const alone=auditWikiLinks({sites:[a,b]});
    assert.equal(alone.links.find(r=>r.rawUrls.includes(urls[0]))?.target.existence,'captured');
    for(const u of urls.slice(1))assert.notEqual(alone.links.find(r=>r.rawUrls.includes(u))?.target.existence,'captured');
    const overlapping=site('Q102',B+'/entity'); // same host, different installation path
    const collision=auditWikiLinks({sites:[a,b,overlapping]});
    assert.equal(collision.links.find(r=>r.rawUrls.includes(urls[0]))?.target.kind,'ambiguous');
});

test('site discovery counts advertised destinations without claiming page existence or weakening entity audits',()=>{
    const a=site('Q100',A),b=site('Q2',B);
    b.entities!.Q8={id:'Q8',missing:true};
    b.entities!.Q9={id:'Q9',redirects:{from:'Q9',to:'Q7'}};
    const twin=B.replace('https:','http:')+'/entity/Q7';
    const routes=['/entity/Q7','/entity/Q8','/wiki/Item:Q9','/wiki/Article','/wiki/File:Photo.jpg','/wiki/Category:History'];
    const rejected=['','/not-wiki/Item:Q1','/wiki/','/wiki/Item:broken','/wiki/Item:Q0','/wiki/Item:Q7?x=1',
        '/wiki/Item:Q7#frag','/wiki/https%3A%2F%2Fother.example%2FQ7','/wiki/%00','/entity/Q0','/entity/Q7/','/entity/Q7#frag'];
    a.entities!.Q1=entity('Q1',{P1:[
        ...[...routes,...rejected].map(path=>statement('P1','url',B+path,path)),
        statement('P1','url',twin,'twin'),
        statement('P1','url',B+'/wiki/Old','old',{rank:'deprecated'}),
        statement('P1','url','https://target.example.invalid/wiki/Article','other'),
        statement('P1','url',A+'/wiki/Article','self'),
    ],P2:[statement('P2','string','see '+B+'/wiki/Article','ref',{
        references:[{snaks:{P3:[snak('P3','url',B+'/wiki/Only_in_ref')]}}],
    })]});
    a.rendered=[{ns:120,pageid:101,title:'Item:Q1',url:B+'/wiki/File:Photo.jpg'},
        {ns:0,pageid:1,title:'Home',url:B+'/wiki/Item:Q9'}];
    const modes={dataLinks:true,communityLinks:true};
    const strict=selectLinkCandidates(auditWikiLinks({sites:[a,b]}),modes);
    assert.deepEqual(strict.included,{data:0,community:0});
    const audit=auditWikiLinks({sites:[a,b]},'site');
    const selection=selectLinkCandidates(audit,modes);
    assert.deepEqual(selection.included,{data:1,community:1});
    const data=selection.candidates.find(c=>c.type==='data')!;
    assert.deepEqual(data.support.map(s=>s.url),routes.map(path=>B+path));
    assert.equal(selection.candidates.find(c=>c.type==='community')!.support.length,1);
    assert.equal(audit.schemeReview.summary.deduplicatedRows,1);
    assert.equal(audit.summary.missingCapturedTargets,1);
    assert.equal(audit.relationships.find(p=>p.targetSite==='Q2')!.capturedEntityTargets,0);
});

test('only a real identifier value with a clean formatter route makes a page link',()=>{
    const {a,b}=example();
    a.formatterRoles=[{property:'P15',evidence:'explicit formatter'}];
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',B+'/wiki/Category:$1')]},'external-id');
    a.entities!.P6=entity('P6',{P15:[statement('P15','string',B+'/wiki/File:$1')]},'external-id');
    a.entities!.Q1=entity('Q1',{P5:[
        statement('P5','external-id','Radio_Towers'),statement('P5','external-id','https://other.example/wiki/Other'),
    ]});
    const sel=selectLinkCandidates(auditWikiLinks({sites:[a,b]},'site'),{dataLinks:true,communityLinks:true});
    assert.deepEqual(sel.included,{data:1,community:0});
    assert.deepEqual(sel.candidates[0].support.map(r=>r.url),[B+'/wiki/Category:Radio_Towers']);
});

test('canonical Wikidata direct-property IRIs are positive route evidence, not inferred equivalences',()=>{
    const a=site('Q8',A), b=site('Q1','https://www.wikidata.org');
    const general=(b.siteinfo!.query as {general:Record<string,unknown>}).general;
    general['wikibase-conceptbaseuri']='http://www.wikidata.org/entity/';
    const predicate='http://www.wikidata.org/prop/direct/P31';
    a.entities!.P1=entity('P1',{P2:[statement('P2','url',predicate),statement('P2','url',predicate.replace('http:','https:'))]},'string');
    const result=auditWikiLinks({sites:[a,b]},'site');
    assert.equal(result.links.length,1);
    assert.equal(result.links[0].target.kind,'direct-property');
    assert.equal(result.links[0].target.entity,'P31');
    assert.equal(result.links[0].target.existence,'not-checked');
    assert.equal(result.links[0].rawUrls.length,2);
    assert.equal(result.schemeReview.summary.deduplicatedRows,1);
    assert.equal(selectLinkCandidates(result,{dataLinks:true,communityLinks:true}).candidates[0].support.length,1);
    assert.equal(selectLinkCandidates(auditWikiLinks({sites:[a,b]}),{dataLinks:true,communityLinks:true}).candidates.length,0);

    for(const raw of ['/prop/direct/P0','/prop/direct/Q31','/prop/P31','/prop/statement/P31','/prop/direct/P31/','/prop/direct/P31?x=1','/prop/direct/P31#x','/prop/direct/%5031','/prop/direct/P99999999999999999999999999999999999']){
        a.entities!.P1=entity('P1',{P2:[statement('P2','url','https://www.wikidata.org'+raw)]},'string');
        assert.equal(selectLinkCandidates(auditWikiLinks({sites:[a,b]},'site'),{dataLinks:true,communityLinks:true}).candidates.length,0,raw);
    }
    a.entities!.P1=entity('P1',{P2:[statement('P2','url',predicate)]},'string');
    const opts={dataLinks:true,communityLinks:true};
    const count=(target:LinkSite,extra:LinkSite[]=[])=>selectLinkCandidates(auditWikiLinks({sites:[a,target,...extra]},'site'),opts).candidates.length;
    assert.equal(count({...b,id:'Q99'}),0);
    assert.equal(count({...b,siteinfo:undefined}),0);
    assert.equal(count(b,[{...b,id:'Q99'}]),0);
    assert.equal(count(b,[{id:'Q99',baseUrl:'https://www.wikidata.org/prop/'}]),0);
    delete (b.siteinfo!.query as {namespaces:Record<string,unknown>}).namespaces['122'];
    assert.equal(count(b),0);
    const c=site('Q1',B);
    a.entities!.P1=entity('P1',{P2:[statement('P2','url',B+'/prop/direct/P31')]},'string');
    assert.equal(count(c),0);
});

test('direct-property formatters can count actual uses without promoting declarations or incidental mentions',()=>{
    const a=site('Q8',A),b=site('Q1','https://www.wikidata.org');
    a.formatterRoles=[{property:'P15',evidence:'explicit formatter role'}];
    const predicate=b.baseUrl+'/prop/direct/P31';
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',b.baseUrl+'/prop/direct/$1')]},'external-id');
    a.entities!.Q1=entity('Q1',{P5:[statement('P5','external-id','P31')],P7:[statement('P7','string',predicate)],P8:[
        statement('P8','url',predicate,'deprecated',{rank:'deprecated'}),
        statement('P8','url','https://else.example/','qual',{qualifiers:{P8:[snak('P8','url',predicate)]}})]});
    assert.equal(selectLinkCandidates(auditWikiLinks({sites:[a,b]},'site'),{dataLinks:true,communityLinks:true}).candidates[0].support[0].methods.join(','),'formatter-derived');
    assert.deepEqual(selectLinkCandidates(auditWikiLinks({sites:[a,b]},'site'),{dataLinks:true,communityLinks:true}).candidates[0].support.map(s=>s.sourceEntity),['Q1']);
});

test('mixed direct-property and property entity formatters still recognize one used destination',()=>{
    const a=site('Q8',A),b=site('Q1','https://www.wikidata.org');
    a.formatterRoles=[{property:'P15',evidence:'explicit formatter role'}];
    a.entities!.P5=entity('P5',{P15:[statement('P15','string',b.baseUrl+'/prop/direct/$1'),statement('P15','string',b.baseUrl+'/entity/$1')]},'external-id');
    a.entities!.Q1=entity('Q1',{P5:[statement('P5','external-id','P31')]});
    const result=auditWikiLinks({sites:[a,b]},'site');
    assert.equal(result.links[0].evidence[0].alternatives?.length,2);
    assert.equal(selectLinkCandidates(result,{dataLinks:true,communityLinks:true}).candidates[0].support.length,1);
});

test('verified File index script routes admit scan page selectors, never arbitrary query actions',()=>{
    const {a,b}=example();
    const query=b.siteinfo!.query as {namespaces:Record<string,unknown>};
    query.namespaces['6']={id:6,name:'File',canonical:'File'};
    const good=B+'/w/index.php?title=File:Dictionary.djvu&page=289';
    const bad=[
        B+'/other/index.php?title=File:Dictionary.djvu&page=289',
        good+'&action=delete',good+'&title=File:X.jpg',good+'&page=3',
        B+'/w/index.php?title=File:Dictionary.djvu&page=0',
        B+'/w/index.php?title=Item:Q7',B+'/w/index.php?title=File:'
    ];
    a.entities!.Q1=entity('Q1',{P1:[good,...bad].map((v,i)=>statement('P1','url',v,'s'+i))});
    a.rendered=[{title:'Main Page',ns:0,pageid:1,url:good}];
    const audit=auditWikiLinks({sites:[a,b]},'site');
    const selected=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    assert.deepEqual(selected.included,{data:1,community:1});
    assert.deepEqual(selected.candidates.map(c=>c.support.length),[1,1]);
});
