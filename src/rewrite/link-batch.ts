import { randomInt } from 'node:crypto';
import { itemId,obj,registrySites } from './relationship-plan.js';
import type { World } from './sources/metadata-registry.js';

export const defaultRandomSize=250;
export const workerScanMs=90*60000;
const shardSize=15,maxShards=256;
export interface LinkBatchPlan {
    version:1;
    started:number;
    selection:'all'|'random';
    size:number;
    world:World[];
    eligible:number;
    held:{id:string;reason:string}[];
    selected:string[];
    shards:{shard:number;items:string[]}[];
}

// Only fields needed for reconciliation/routing, including historical
// host blockers. Strip labels, aliases, references, qualifiers and claims
// outside this schema. A nonroot/malformed current URL remains ineligible;
// for historical URLs preserve the parsed hostname so ambiguity is not lost.
function sanitizedUrl(v:unknown){
    if(typeof v!=='string')return undefined;
    try{
        const u=new URL(v);
        if(!u.hostname)return undefined;
        const scheme=u.protocol==='https:'?'https:':'http:';
        const safeRoot=scheme+'//'+u.hostname;
        return /^https:\/\/[a-z0-9.-]+\/?$/i.test(v)?u.origin:safeRoot+'/nonroot';
    }catch{return undefined;}
}
export function sanitizeRegistry(world:World[]):World[]{
    const seen=new Set<string>();
    return world.map(e=>{
        if(!itemId(e.id)||seen.has(e.id)||!Number.isSafeInteger(e.lastrevid)||e.lastrevid<1)throw Error('Invalid snapshot item');
        seen.add(e.id);
        const claims:World['claims']={};
        const wiki=e.claims.P3?.some(c=>obj(obj(c.mainsnak.datavalue).value).id==='Q10');
        for(const p of ['P1','P2','P3','P13','P54','P55','P56']){
            if(!wiki&&p==='P1')continue;
            const raw=e.claims[p];
            if(raw===undefined)continue;
            if(!Array.isArray(raw))throw Error('Invalid snapshot claims');
            claims[p]=raw.map(c=>{
                const m=obj(c.mainsnak),dv=obj(m.datavalue),v=dv.value;
                const rank=['preferred','normal','deprecated'].includes(c.rank)?c.rank:'invalid';
                const snaktype=['value','novalue','somevalue'].includes(String(m.snaktype))?String(m.snaktype):'invalid';
                const datatype=p==='P1'?'url':p==='P54'?'external-id':'wikibase-item';
                const id=obj(v).id;
                const value=p==='P1'?sanitizedUrl(v):p==='P54'?(typeof v==='string'&&/^\d{1,20}$/.test(v)?v:undefined):
                    itemId(id)?{id,'entity-type':'item','numeric-id':Number(id.slice(1))}:undefined;
                // For recorded link census, retain malformed markers rather
                // than turning an invalid statement into a valid relationship.
                const valid=!['P55','P56'].includes(p)||(m.property===p&&m.datatype===datatype&&
                    itemId(id)&&obj(v)['entity-type']==='item'&&obj(v)['numeric-id']===Number(id.slice(1)));
                return {rank,mainsnak:{snaktype:valid?snaktype:'invalid',datatype,
                    ...(valid&&{property:p}),...(value!==undefined&&{datavalue:{value}})}};
            });
        }
        return {id:e.id,lastrevid:e.lastrevid,claims};
    });
}
/** Select distinct sites without replacement; never sample inside a site. */
export function randomSourceIds(eligible:string[],size:number,choose:(max:number)=>number=randomInt){
    const ids=[...eligible];
    if(!Number.isSafeInteger(size)||size<1)throw Error('Invalid selection limit');
    for(let i=ids.length-1;i>0;i--){
        const j=choose(i+1);
        if(!Number.isSafeInteger(j)||j<0||j>i)throw Error('Invalid random index');
        [ids[i],ids[j]]=[ids[j],ids[i]];
    }
    return ids.slice(0,size);
}

export function buildLinkBatch(world:World[],started:number,selection:'all'|'random',size:number,
    choose:(max:number)=>number=randomInt):LinkBatchPlan{
    if(!Number.isSafeInteger(started)||started<=0||!Number.isSafeInteger(size)||size<1)throw Error('Invalid batch settings');
    if(!world.length)throw Error('Empty registry snapshot');
    const cleaned=sanitizeRegistry(world);
    const {online,targets,held}=registrySites(cleaned);
    const original=registrySites(world);
    if(JSON.stringify(online)!==JSON.stringify(original.online)||JSON.stringify(targets)!==JSON.stringify(original.targets))throw Error('Registry projection changed eligible identity');
    if(selection!=='all'&&selection!=='random')throw Error('Invalid batch selection');
    const eligibleIds=online.map(s=>s.id);
    const ids=selection==='random'?randomSourceIds(eligibleIds,size,choose):eligibleIds;
    const shards=[];
    const chunk=Math.max(shardSize,Math.ceil(ids.length/maxShards));
    if(chunk>25)throw Error('Too many sources for one matrix; use random mode');
    for(let i=0;i<ids.length;i+=chunk)shards.push({shard:shards.length,items:ids.slice(i,i+chunk)});
    return {version:1,started,selection,size,world:cleaned,eligible:online.length,held,selected:ids,shards};
}
export function validateLinkBatch(plan:LinkBatchPlan){
    if(plan.version!==1||!Number.isSafeInteger(plan.started)||plan.started<=0||
        !Array.isArray(plan.world)||!Array.isArray(plan.shards)||!Array.isArray(plan.selected)||
        plan.shards.length>maxShards)throw Error('Invalid batch plan');
    if(!plan.world.length)throw Error('Empty registry snapshot');
    const world=sanitizeRegistry(plan.world);
    const valid=new Set(registrySites(world).online.map(s=>s.id));
    if(!['all','random'].includes(plan.selection)||!Number.isSafeInteger(plan.size)||plan.size<1||
        plan.selected.length!==(plan.selection==='all'?valid.size:Math.min(plan.size,valid.size))||plan.eligible!==valid.size||new Set(plan.selected).size!==plan.selected.length||
        plan.selected.some(id=>!valid.has(id))||plan.shards.some((s,i)=>s.shard!==i||!Array.isArray(s.items)||!s.items.length||s.items.length>25)||
        JSON.stringify(plan.shards.flatMap(s=>s.items))!==JSON.stringify(plan.selected))throw Error('Invalid batch partition');
    return {...plan,world};
}
