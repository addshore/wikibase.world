import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewLegacyLinks } from '../src/rewrite/legacy-link-review.js';
import { auditWikiLinks, type LinkSite } from '../src/rewrite/link-audit.js';
import { selectLinkCandidates } from '../src/rewrite/link-candidates.js';
import { runLinkDiscovery, parseOptions } from '../src/rewrite/cli/discover-links.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';

const claim=(v:string|{id:string})=>({rank:'normal',mainsnak:{snaktype:'value',datatype:typeof v==='string'?'url':'wikibase-item',datavalue:{value:v}}});
const world=(id:string,root:string,status='Q54'):World=>({id,lastrevid:1,claims:{P1:[claim(root)],P3:[claim({id:'Q10'})],P13:[claim({id:status})]}});
const profile=(id:string,baseUrl:string):LinkSite=>({
    id,baseUrl,siteinfo:{query:{general:{server:baseUrl,scriptpath:'/w',articlepath:'/wiki/$1','wikibase-conceptbaseuri':baseUrl+'/entity/'},namespaces:{
        '0':{id:0,name:'',defaultcontentmodel:'wikitext'},'120':{id:120,name:'Item',defaultcontentmodel:'wikibase-item'},'122':{id:122,name:'Property',defaultcontentmodel:'wikibase-property'},
    }}},
});
const a=world('Q100','https://a.example'),b=world('Q101','https://b.example'),c=world('Q102','https://c.example'),d=world('Q103','https://d.example','Q57'),
    wd=world('Q1','https://www.wikidata.org');
const link=(url:string,ns=120)=>({ns,pageid:1,title:ns===120?'Item:Q1':'Page',url});
test('legacy same-capture evidence reports held targets and ignored/self policy without leaking URLs',()=>{
    const source={...profile(a.id,'https://a.example'),rendered:[
        link('https://b.example/wiki/Item:Q123?secret=PRIVATE'),link('https://c.example/entity/Q9'),
        link('https://d.example/entity/Q2'),link('https://www.wikidata.org/wiki/Q3'),
        link('https://a.example/entity/Q1'),link('//c.example/wiki/Item:Q7'),
        link('https://b.example/wiki/Help',0),link('https://unregistered.example/private?token=PRIVATE'),
    ]};
    const audit=auditWikiLinks({sites:[source,{...profile(b.id,'https://b.example'),scan:false}]});
    const selection=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    const review=reviewLegacyLinks(source,[a,b,c,d,wd],audit,selection,new Set([b.id]),['rendered HTTPS link enumeration capped']);
    assert.equal(review.summary.legacyMatchedPairs,4);
    const byId=new Map(review.rows.map(r=>[r.target,r]));
    assert.equal(byId.get(c.id)?.oldEventRows,2);
    assert.equal(byId.get(c.id)?.oldStandaloneRows,1);
    assert.equal(byId.get(c.id)?.modernEvidenceRows,0);
    assert.ok(byId.get(c.id)?.reasons.includes('target-profile-not-captured'));
    assert.equal(byId.get(d.id)?.oldEventRows,0);
    assert.equal(byId.get(d.id)?.oldSyncRows,1);
    assert.equal(byId.get(wd.id)?.oldEventRows,0);
    assert.equal(byId.get(wd.id)?.oldStandaloneRows,1);
    assert.equal(byId.get(a.id)?.oldSyncRows,0);
    assert.ok(review.limits.incomplete&&review.limits.renderedCapped);
    assert.doesNotMatch(JSON.stringify(review),/PRIVATE|unregistered\.example|b\.example/);
});
test('shared hostname has no arbitrary first-match event or standalone pair; sync fan-out is visible but not promoted',()=>{
    const source={...profile(a.id,'https://a.example'),rendered:[link('https://b.example/wiki/Item:Q1')]};
    const audit=auditWikiLinks({sites:[source]});
    const selection=selectLinkCandidates(audit,{dataLinks:true,communityLinks:true});
    const review=reviewLegacyLinks(source,[a,b,world('Q104','https://b.example/path')],audit,selection,new Set(),[]);
    assert.equal(review.rows.length,2);
    for(const row of review.rows){
        assert.equal(row.oldEventRows,0);
        assert.equal(row.oldStandaloneRows,0);
        assert.equal(row.oldSyncRows,1);
        assert.ok(row.reasons.includes('ambiguous-legacy-host; no arbitrary first match'));
    }
    assert.equal(selection.candidates.length,0);
});
test('real discovery runner adds raw review evidence without expanding proposed or allowed writes',async()=>{
    const source={...profile(a.id,'https://a.example'),rendered:[link('https://c.example/entity/Q2')]};
    const report=await runLinkDiscovery(parseOptions(['--sample-fixture','--fixture=memory','--items=Q100','--limit=1']),{
        registry:async()=>[a,c],claims:async()=>[],schema:{dataProperty:'P55',communityProperty:'P79'},
        capture:async()=>({source,targets:[],complete:false,limitations:['target Q102 not verified: API HTTP 503'],checked:'2026-12-31T10:00:00Z'}),
    });
    assert.equal(report.summary.plannedPairs,0);
    const observation=report.evidence[0].observations as {legacyReview:ReturnType<typeof reviewLegacyLinks>};
    assert.equal(observation.legacyReview.summary.legacyPairsWithoutModernEvidence,1);
    assert.equal(observation.legacyReview.rows[0].target,c.id);
});
