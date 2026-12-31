import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRecordedLinks } from '../src/rewrite/recorded-links.js';
import { readWorldEntities, type World } from '../src/rewrite/sources/metadata-registry.js';
import { runLinkDiscovery, parseOptions } from '../src/rewrite/cli/discover-links.js';

function wiki(id:string, forward:string[]=[], inverse:string[]=[]):World {
    const target=(property:string)=>(id:string)=>({
        rank:'normal',
        mainsnak:{snaktype:'value',datatype:'wikibase-item',property,datavalue:{
            type:'wikibase-entityid',value:{'entity-type':'item','numeric-id':Number(id.slice(1)),id},
        }},
    });
    return {id,lastrevid:2,claims:{P55:forward.map(target('P55')),P56:inverse.map(target('P56'))}};
}

test('retain both recorded halves in the initial read only when requested; no extra fetch',async()=>{
    let calls=0;
    const get:typeof fetch=async()=>{
        calls++;
        return Response.json({entities:{
            Q1:{type:'item',...wiki('Q1',['Q2'])},
            Q2:{type:'item',id:'Q2',lastrevid:2,claims:[]},
        }});
    };
    const rows=await readWorldEntities(['Q1','Q2'],get,false,{includeRecordedLinks:true});
    assert.equal(calls,1);
    assert.deepEqual(rows.map(e=>e?.claims),[wiki('Q1',['Q2']).claims,wiki('Q2').claims]);
    const original=await readWorldEntities(['Q1','Q2'],get);
    assert.deepEqual(original[0]?.claims,{});
    assert.equal(compareRecordedLinks(original as World[],[],[],[]).available,false);
});

test('normalize incoming-only, outgoing-only and reciprocal records without double counting',()=>{
    const rows=[wiki('Q1',['Q2','Q2','Q3'],['Q3']),wiki('Q2',[],['Q1']),wiki('Q3')];
    const report=compareRecordedLinks(rows,['Q1'],[],[{source:'Q1',target:'Q2',types:['data','community']}]);
    assert.equal(report.available,true);
    assert.deepEqual([report.totalPairs,report.recordedAtBothEnds,report.forwardOnly,report.inverseOnly],[3,1,1,1]);
    assert.deepEqual([report.selectedPairs,report.confirmedPairs],[2,1]);
    assert.deepEqual(report.pairs,[
        {source:'Q1',target:'Q2',forward:2,inverse:1,evidence:'both'},
        {source:'Q1',target:'Q3',forward:1,inverse:0,evidence:'not-confirmed-in-sample'},
        {source:'Q3',target:'Q1',forward:0,inverse:1,evidence:'not-selected'},
    ]);
});

test('even when a source is held, retain recorded relationships without leaking raw values or proposing any writes',async()=>{
    const world=[wiki('Q1',['Q2','not an ID']),wiki('Q2'),wiki('Q3',[],['Q1'])];
    const report=await runLinkDiscovery(parseOptions(['--sample-fixture','--fixture=memory','--items=Q1']),{
        registry:async()=>world,
        capture:async()=>{throw Error('ineligible')},
        claims:async()=>{throw Error('no positive selected')},
    });
    assert.equal(report.recordedLinks.available,true);
    assert.equal(report.recordedLinks.invalidStatements,1);
    assert.equal(report.recordedLinks.totalPairs,2);
    assert.ok(report.recordedLinks.pairs.every(p=>p.evidence==='source-held'));
    assert.deepEqual(report.eligibleAllowlistKeys,[]);
    assert.deepEqual(report.proposals,[]);
    assert.equal(JSON.stringify(report).includes('not an ID'),false);
});
