import WBEdit from 'wikibase-edit';
import { describeWriteError, observeMetadataWrite } from './metadata-write-diagnostics.js';
import { arr, itemId, obj, registrySites, type RegistryEntity } from './relationship-plan.js';
import type { World } from './sources/metadata-registry.js';

type Direction = { item?:string; property?:string; target:string; baseRevision?:number; action:string };
type Proposal = {
    source:string; target:string; sourceRoot?:string; targetRoot?:string;
    sourceApi?:string; retrieved?:string; targetRevision?:number;
    forward:{data?:Direction; community?:Direction};
    evidence:{type:string;sourceEntity?:string;sourcePageId?:number;sourceNamespace?:number;sourceRevision?:number;targetEntity?:string;targetRoute?:string;methods:string[]}[];
};
export interface ForwardLinkReport {
    eligibleAllowlistKeys:string[];
    schema:{dataProperty:string;communityProperty?:string};
    options:{dataLinks:boolean;communityLinks:boolean};
    proposals:Proposal[];
}
export interface ForwardLinkDependencies {
    registry:()=>Promise<World[]>;
    claims:(ids:string[])=>Promise<RegistryEntity[]>;
    redirects?:(ids:string[],world:World[])=>Promise<ReadonlyMap<string,string>>;
    edit:(data:Record<string,unknown>,summary:string)=>Promise<number>;
    pause?:()=>Promise<void>;
}
type ResultRow = {
    key:string; action:'written'|'held'|'already-exists'|'failed';
    reason?:string; revision?:number; diagnostic?:Record<string,string|number>;
};
const keyPattern = /^Q[1-9]\d*:P(?:55|79):Q[1-9]\d*$/;
const positive = (n:unknown):n is number => typeof n==='number'&&Number.isSafeInteger(n)&&n>0;

function validForwardKeys(keys:string[]) {
    return Array.isArray(keys)&&new Set(keys).size===keys.length&&keys.every(key=>{
        if(typeof key!=='string'||!keyPattern.test(key))return false;
        const [source,,target]=key.split(':');
        return itemId(source)&&itemId(target)&&source!==target;
    });
}

export function parseForwardAllowlist(keys:string[]) {
    if(!validForwardKeys(keys)||keys.length<1||keys.length>5) {
        throw Error('Explicit allowlist must contain 1–5 unique Qsource:P55-or-P79:Qtarget pairs');
    }
    return keys;
}

export function createForwardLinkEdit(username:string,password:string) {
    if(!password||!(username==='Addbot'||username.startsWith('Addbot@'))) throw Error('Write mode requires Wikibase World Addbot credentials');
    const client=WBEdit({instance:'https://wikibase.world',wgScriptPath:'w',credentials:{username,password},
        bot:true,maxlag:5,autoRetry:false});
    return async(data:Record<string,unknown>,summary:string)=>observeMetadataWrite(async()=>{
        const result=await client.entity.edit(data,{summary});
        if(result.success!==1||!result.entity||result.entity.id!==data.id||!positive(result.entity.lastrevid)||
            result.entity.lastrevid<=Number(data.baserevid)) {
            throw Error('Unconfirmed write; check item history before retrying');
        }
        return result.entity.lastrevid;
    });
}

function references(p:Proposal,property:string) {
    // Never publish arbitrary captured link URLs or formatter templates.
    // A reference is the source's advertised Action API, with only fixed
    // parameters and captured typed IDs, and the actual retrieval day.
    if(typeof p.retrieved!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(p.retrieved)) return;
    const stamp=new Date(p.retrieved);
    if(!Number.isFinite(stamp.getTime())||stamp.toISOString().slice(0,19)!==p.retrieved.slice(0,19)) return;
    let api:URL;
    try {
        if(!p.sourceApi) return;
        api=new URL(p.sourceApi);
        if(api.origin!==p.sourceRoot||api.protocol!=='https:'||api.username||api.password||
            api.search||api.hash||!/^\/(?:[A-Za-z0-9_-]+\/)*api\.php$/.test(api.pathname)) return;
    } catch { return; }
    const data=property==='P55';
    const support=p.evidence.find(e=>{
        if(!data)return e.type==='community'&&positive(e.sourcePageId)&&
            Number.isInteger(e.sourceNamespace)&&e.methods.includes('ordinary-page-link');
        if(e.type!=='data'||typeof e.sourceEntity!=='string'||!/^[QPL][1-9]\d*(?:-[FS][1-9]\d*)?$/.test(e.sourceEntity))return false;
        // A page URL can be the value of a statement without naming any
        // target entity. Keep the reference on the source, not that URL.
        if(e.targetRoute==='page')return e.targetEntity===undefined&&
            e.methods.some(m=>m==='url-statement'||m==='formatter-derived');
        return (e.targetRoute==='entity-iri'||e.targetRoute==='entity-page')&&
            typeof e.targetEntity==='string'&&/^[QPLE][1-9]\d*$/.test(e.targetEntity)&&
            e.methods.some(m=>['url-statement','formatter-derived','target-declaration-derived'].includes(m));
    });
    if(!support) return;
    api.search=new URLSearchParams(positive(support.sourceRevision)?
        {action:'query',revids:String(support.sourceRevision),prop:'revisions',rvprop:'ids|content',rvslots:'main',format:'json'}:
        data?{action:'wbgetentities',ids:support.sourceEntity!,props:'claims',format:'json'}:
        {action:'query',pageids:String(support.sourcePageId),prop:'extlinks',ellimit:'max',format:'json'}).toString();
    return [{snaks:{
        P21:[{snaktype:'value',property:'P21',datatype:'url',datavalue:{type:'string',value:api.href}}],
        P22:[{snaktype:'value',property:'P22',datatype:'time',datavalue:{type:'time',value:{
            time:'+'+stamp.toISOString().slice(0,10)+'T00:00:00Z',timezone:0,before:0,after:0,precision:11,
            calendarmodel:'http://www.wikidata.org/entity/Q1985727',
        }}}],
    },'snaks-order':['P21','P22']}];
}

function targetId(claim:unknown,property:string) {
    const snak=obj(obj(claim).mainsnak), dv=obj(snak.datavalue), value=obj(dv.value);
    return snak.property===property&&snak.snaktype==='value'&&snak.datatype==='wikibase-item'&&
        dv.type==='wikibase-entityid'&&value['entity-type']==='item'&&itemId(value.id)&&
        value['numeric-id']===Number(value.id.slice(1))?value.id:undefined;
}
function sameValue(left:unknown,right:unknown):boolean {
    if(left===right)return true;
    if(!left||!right||typeof left!=='object'||typeof right!=='object')return false;
    if(Array.isArray(left)||Array.isArray(right))return Array.isArray(left)&&Array.isArray(right)&&
        left.length===right.length&&left.every((v,i)=>sameValue(v,right[i]));
    const a=obj(left), b=obj(right);
    return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&sameValue(a[k],b[k]));
}
function refMatches(claim:unknown,expected:ReturnType<typeof references>) {
    const actual=arr(obj(claim).references);
    // Server adds reference and snak hashes; compare semantic snak values.
    return actual.some(r=>['P21','P22'].every(p=>{
        const a=arr(obj(obj(r).snaks)[p]), b=arr(obj(expected?.[0].snaks)[p]);
        return a.length===1&&b.length===1&&obj(a[0]).snaktype==='value'&&
            obj(a[0]).property===p&&obj(a[0]).datatype===obj(b[0]).datatype&&
            sameValue(obj(a[0]).datavalue,obj(b[0]).datavalue);
    }));
}

/** Execute verified forward additions, optionally narrowed by an exact allowlist.
 * Read and write dependencies are deliberately separate; no retries of
 * uncertain edits, no inverse, count, rank, existing-reference or item edits.
 */
export async function applyForwardLinkPlans(report:ForwardLinkReport,allowlist:string[],deps:ForwardLinkDependencies) {
    // Only the current, completed scan supplies automatic candidates. The
    // five-key limit applies to manual selection, not to the scan results.
    if(!validForwardKeys(report.eligibleAllowlistKeys))throw Error('Invalid eligible forward additions');
    const eligible=new Set(report.eligibleAllowlistKeys);
    const keys=Array.isArray(allowlist)&&allowlist.length===0?report.eligibleAllowlistKeys:parseForwardAllowlist(allowlist);
    if(report.schema.dataProperty!=='P55'||report.schema.communityProperty!=='P79')throw Error('Unconfirmed relationship schema');
    const rows:ResultRow[]=[];
    const confirmed=new Map<string,{original:number;revision:number}>();
    let attempted=0,stopped=false;
    for(const key of keys) {
        const [source,property,target]=key.split(':');
        const matching=report.proposals.filter(p=>p.source===source&&p.target===target);
        const p=matching.length===1?matching[0]:undefined;
        const direction=property==='P55'?p?.forward.data:p?.forward.community;
        const held=(reason:string)=>rows.push({key,action:'held',reason});
        if(!eligible.has(key)){
            held('Not eligible after full source scan and planning');continue;
        }
        const mode=property==='P55'?report.options.dataLinks:report.options.communityLinks;
        if(!p||!mode||!direction||direction.item!==source||direction.property!==property||
            direction.target!==target||direction.action!=='add-claim'||!positive(direction.baseRevision)||!positive(p.targetRevision)) {
            held('Not an approved positive forward addition in this report');continue;
        }
        const refs=references(p,property);
        if(!refs){held('No safe source evidence reference');continue;}
        let baseRevision=direction.baseRevision,targetRevision=p.targetRevision;
        if(confirmed.get(source)?.original===baseRevision)baseRevision=confirmed.get(source)!.revision;
        if(confirmed.get(target)?.original===targetRevision)targetRevision=confirmed.get(target)!.revision;
        try {
            const world=await deps.registry();
            const sites=registrySites(world).online;
            const s=sites.find(e=>e.id===source), t=sites.find(e=>e.id===target);
            if(s?.baseUrl!==p.sourceRoot||t?.baseUrl!==p.targetRoot||s?.lastrevid!==baseRevision||t?.lastrevid!==targetRevision) {
                held('Registry identity or revision changed');continue;
            }
            const endpoints=await deps.claims([source,target]);
            const from=endpoints.find(e=>e.id===source), to=endpoints.find(e=>e.id===target);
            if(endpoints.length!==2||!from||!to||from.lastrevid!==baseRevision||to.lastrevid!==targetRevision||
                !from.claims||!to.claims) {
                held('Endpoint changed or unavailable');continue;
            }
            // Check exact source identity again on the full fresh endpoint
            // responses (not merely the IDs/revisions supplied by registry).
            const merged=world.map(e=>e.id===source?{...e,claims:from.claims as World['claims']}:
                e.id===target?{...e,claims:to.claims as World['claims']}:e);
            const checked=registrySites(merged).online;
            if(checked.find(e=>e.id===source)?.baseUrl!==p.sourceRoot||checked.find(e=>e.id===target)?.baseUrl!==p.targetRoot) {
                held('Endpoint identity no longer verified');continue;
            }
            const raw=from.claims[property]??[];
            if(!Array.isArray(raw)||raw.some(c=>!targetId(c,property))){held('Malformed existing relationship claims');continue;}
            const existing=raw.map(c=>targetId(c,property)!);
            if(existing.includes(target)){rows.push({key,action:'already-exists'});continue;}
            const known=new Set(world.filter(e=>positive(e.lastrevid)).map(e=>e.id));
            const unknown=[...new Set(existing.filter(id=>!known.has(id)))];
            if(unknown.length){
                const redirects=await deps.redirects?.(unknown,world);
                if(unknown.some(id=>redirects?.get(id)===target)){rows.push({key,action:'already-exists',reason:'Existing via redirect'});continue;}
                if(unknown.some(id=>!redirects?.has(id)||!known.has(redirects.get(id)!))){
                    held('Unresolved legacy relationship target');continue;
                }
            }
            const statement={type:'statement',rank:'normal',mainsnak:{
                property,snaktype:'value',datatype:'wikibase-item',
                datavalue:{type:'wikibase-entityid',value:{'entity-type':'item','numeric-id':Number(target.slice(1)),id:target}},
            },references:refs};
            attempted++;
            const revision=await deps.edit({id:source,rawMode:true,baserevid:baseRevision,claims:[statement]},
                'Add verified '+(property==='P55'?'statement':'wiki-page')+' link between Wikibases');
            if(!positive(revision)||revision<=baseRevision)throw Error('Unconfirmed write; check item history before retrying');
            const result=await deps.claims([source]);
            const after=result.length===1?result[0]:undefined;
            const additions=arr(after?.claims[property]).filter(c=>targetId(c,property)===target);
            // Verify exactly one appended claim, references and all previous
            // claims unchanged. Unexpected concurrent changes also stop.
            const original=Object.entries(from.claims);
            const preserved=original.every(([prop,claims])=>prop===property?
                arr(claims).every(c=>arr(after?.claims[prop]).some(n=>sameValue(c,n))):
                sameValue(claims,after?.claims[prop]));
            if(!after||after.id!==source||after.lastrevid!==revision||additions.length!==1||
                obj(additions[0]).rank!=='normal'||!refMatches(additions[0],refs)||
                arr(after.claims[property]).length!==raw.length+1||!preserved||
                Object.keys(after.claims).some(prop=>prop!==property&&!Object.hasOwn(from.claims,prop))) {
                throw Error('Unconfirmed write; check item history before retrying');
            }
            confirmed.set(source,{original:confirmed.get(source)?.original??direction.baseRevision,revision});
            rows.push({key,action:'written',revision});
        } catch(error) {
            rows.push({key,action:'failed',reason:'Stopped; inspect registry and item history before retrying',diagnostic:describeWriteError(error)});
            stopped=true;break;
        }
        if(rows.at(-1)?.action==='written') await deps.pause?.();
    }
    return {rows,attempted,written:rows.filter(r=>r.action==='written').length,
        held:rows.filter(r=>r.action==='held'||r.action==='already-exists').length,
        failed:rows.filter(r=>r.action==='failed').length,unprocessed:keys.length-rows.length,stopped};
}
