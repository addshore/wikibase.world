import WBEdit from 'wikibase-edit';
import { describeWriteError, observeMetadataWrite } from './metadata-write-diagnostics.js';
import { arr, itemId, obj, registrySites, type RegistryEntity } from './relationship-plan.js';
import type { World } from './sources/metadata-registry.js';

type Direction = { item?:string; property?:string; target:string; baseRevision?:number; action:string };
type Proposal = {
    source:string; target:string; sourceRoot?:string; targetRoot?:string;
    sourceApi?:string; articlePath?:string; retrieved?:string; targetRevision?:number;
    forward:{data?:Direction; community?:Direction};
    evidence:{type:string;sourceEntity?:string;sourcePageId?:number;sourceNamespace?:number;sourceRevision?:number;definitionRevision?:number;targetEntity?:string;targetRoute?:string;methods:string[]}[];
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

// Only append fixed special-page titles to a conventional local path.
// Script-style article URLs, query strings and arbitrary templates are not copied.
export function safeArticlePath(path:unknown) {
    return typeof path==='string'&&/^\/(?:[A-Za-z0-9_-]+\/)*\$1$/.test(path)?path:undefined;
}

function references(p:Proposal,property:string) {
    // Never publish arbitrary captured link URLs or formatter templates.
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
            Number.isSafeInteger(e.sourceNamespace)&&e.sourceNamespace!>=0&&e.methods.includes('ordinary-page-link');
        if(e.type!=='data'||typeof e.sourceEntity!=='string'||!/^[QPL][1-9]\d*(?:-[FS][1-9]\d*)?$/.test(e.sourceEntity))return false;
        // A page URL can be the value of a statement without naming any
        // target entity. Keep the reference on the source, not that URL.
        if(e.targetRoute==='page')return e.targetEntity===undefined&&
            e.methods.some(m=>m==='url-statement'||m==='formatter-derived');
        if(e.targetRoute==='direct-property')return p.target==='Q1'&&p.targetRoot==='https://www.wikidata.org'&&
            typeof e.targetEntity==='string'&&/^P[1-9]\d*$/.test(e.targetEntity)&&
            e.methods.some(m=>m==='url-statement'||m==='formatter-derived');
        return (e.targetRoute==='entity-iri'||e.targetRoute==='entity-page')&&
            typeof e.targetEntity==='string'&&/^[QPLE][1-9]\d*$/.test(e.targetEntity)&&
            e.methods.some(m=>['url-statement','formatter-derived','target-declaration-derived'].includes(m));
    });
    if(!support) return;
    const path=safeArticlePath(p.articlePath);
    const special=(title:string)=>api.origin+path!.replace('$1','Special:'+title);
    const revisionUrl=(revision:number)=>{
        if(path)return special('PermanentLink/'+revision);
        const params=new URLSearchParams({action:'query',revids:String(revision),prop:'revisions',rvprop:'ids|content',rvslots:'main',format:'json'});
        return api.href+'?'+params;
    };
    const urls=new Set<string>();
    if(!data&&support.methods.includes('interwiki')){
        const params=new URLSearchParams({action:'query',pageids:String(support.sourcePageId),prop:'iwlinks',iwprop:'url',iwlimit:'max',format:'json'});
        // A site-level Miraheze interwiki link can be buried in tens of
        // thousands of iwlinks. Use the exact known target's wiki name,
        // never an untrusted captured title or prefix.
        if(support.methods.includes('miraheze-site-interwiki')){
            const name=p.targetRoot?.match(/^https:\/\/([-a-z0-9]+)\.miraheze\.org$/)?.[1];
            if(!name||support.targetRoute!=='site-root')return;
            params.set('iwprefix','mh');
            params.set('iwtitle',name);
        }
        urls.add(api.href+'?'+params);
    }else if(!data&&path&&p.targetRoot){
        let target:URL;
        try { target=new URL(p.targetRoot); } catch { return; }
        if(target.origin!==p.targetRoot||target.protocol!=='https:')return;
        const params=new URLSearchParams({target:target.hostname,namespace:String(support.sourceNamespace),limit:'100'});
        urls.add(special('LinkSearch')+'?'+params);
    }else if(positive(support.sourceRevision)){
        urls.add(revisionUrl(support.sourceRevision));
    }else{
        const params=data?new URLSearchParams({action:'wbgetentities',ids:support.sourceEntity!,props:'claims',format:'json'}):
            new URLSearchParams({action:'query',pageids:String(support.sourcePageId),prop:'extlinks',ellimit:'max',format:'json'});
        urls.add(api.href+'?'+params);
    }
    if(data&&positive(support.definitionRevision)&&
        support.methods.some(m=>m==='formatter-derived'||m==='target-declaration-derived')){
        urls.add(revisionUrl(support.definitionRevision));
    }
    return [{snaks:{
        P21:[...urls].map(value=>({snaktype:'value',property:'P21',datatype:'url',datavalue:{type:'string',value}})),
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

type Addition = {
    key:string; property:string; target:string; name:string;
    references:NonNullable<ReturnType<typeof references>>;
};

function destination(target:RegistryEntity,root:string,endpoints:RegistryEntity[]) {
    const label=target.label?.trim();
    // The sandbox and production registry entries can share a label.
    const ambiguous=endpoints.some(e=>e.id!==target.id&&e.label?.trim().toLowerCase()===label?.toLowerCase());
    // Never interpolate wikitext, control characters or oversized labels.
    return !ambiguous && label && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ().'-]{0,59}$/u.test(label)
        ? label : new URL(root).hostname;
}

function editSummary(links:Addition[]) {
    const prefix='Add '+links.length+(links.length===1?' link':' links');
    const names:string[]=[], counts:string[]=[];
    for(const [property,via] of [['P55','via statements'],['P79','via wiki pages']]){
        const targets=links.filter(l=>l.property===property).map(l=>l.name);
        if(!targets.length)continue;
        counts.push(targets.length+' '+via);
        const last=targets.pop()!;
        names.push(via+' to '+(targets.length?targets.join(', ')+' and ':'')+last);
    }
    const summary=prefix+': '+names.join('; ');
    return Buffer.byteLength(summary)<=220?summary:prefix+': '+counts.join('; ');
}

function statement({property,target,references}:Addition) {
    return {type:'statement',rank:'normal',mainsnak:{
        property,snaktype:'value',datatype:'wikibase-item',
        datavalue:{type:'wikibase-entityid',value:{'entity-type':'item','numeric-id':Number(target.slice(1)),id:target}},
    },references};
}

// Compare the complete delta, not just the number of new statements. The
// server supplies GUIDs and hashes on new claims; old claims must stay intact.
function verified(before:RegistryEntity,after:RegistryEntity,links:Addition[]) {
    const remaining={...after.claims};
    for(const property of new Set(links.map(l=>l.property))){
        const previous=arr(before.claims[property]);
        const current=arr(after.claims[property]).slice();
        for(const link of links.filter(l=>l.property===property)){
            const index=current.findIndex(c=>targetId(c,property)===link.target);
            if(index<0)return false;
            const claim=obj(current.splice(index,1)[0]);
            const refs=arr(claim.references);
            const snaks=obj(obj(refs[0]).snaks);
            if(claim.type!=='statement'||claim.rank!=='normal'||claim.qualifiers||
                refs.length!==1||Object.keys(snaks).length!==2)return false;
            for(const p of ['P21','P22'] as const){
                // The server may reorder URL snaks; consume each match exactly once.
                const actual=arr(snaks[p]).slice();
                for(const expected of link.references[0].snaks[p]){
                    const index=actual.findIndex(value=>{
                        const snak=obj(value);
                        return snak.snaktype==='value'&&snak.property===p&&snak.datatype===expected.datatype&&
                            sameValue(snak.datavalue,expected.datavalue);
                    });
                    if(index<0)return false;
                    actual.splice(index,1);
                }
                if(actual.length)return false;
            }
        }
        if(!sameValue(previous,current))return false;
        if(Object.hasOwn(before.claims,property))remaining[property]=current;
        else delete remaining[property];
    }
    return sameValue(before.claims,remaining);
}

async function checkExisting(from:RegistryEntity,property:string,world:World[],deps:ForwardLinkDependencies){
    const raw=from.claims[property]??[];
    if(!Array.isArray(raw)||raw.some(c=>!targetId(c,property))){
        return {existing:new Set<string>(),reason:'Malformed existing relationship claims'};
    }
    const existing=new Set(raw.map(c=>targetId(c,property)!));
    const direct=new Set(existing);
    const known=new Set(world.filter(e=>positive(e.lastrevid)).map(e=>e.id));
    const unknown=[...existing].filter(id=>!known.has(id));
    if(unknown.length){
        const redirects=await deps.redirects?.(unknown,world);
        for(const id of unknown){
            const canonical=redirects?.get(id);
            if(canonical&&known.has(canonical))existing.add(canonical);
        }
        if(unknown.some(id=>!redirects?.has(id)||!known.has(redirects.get(id)!))){
            return {existing,direct,reason:'Unresolved legacy relationship target'};
        }
    }
    return {existing,direct};
}

/** One guarded edit per source. A failed confirmation stops the run: the
 * server might already have saved the entire batch. Never replay it. */
export async function applyForwardLinkPlans(report:ForwardLinkReport,allowlist:string[],deps:ForwardLinkDependencies) {
    if(!validForwardKeys(report.eligibleAllowlistKeys))throw Error('Invalid eligible forward additions');
    const eligible=new Set(report.eligibleAllowlistKeys);
    const keys=Array.isArray(allowlist)&&allowlist.length===0?report.eligibleAllowlistKeys:parseForwardAllowlist(allowlist);
    if(report.schema.dataProperty!=='P55'||report.schema.communityProperty!=='P79')throw Error('Unconfirmed relationship schema');
    const results=new Map<string,ResultRow>();
    const confirmed=new Map<string,{original:number;revision:number}>();
    const groups=new Map<string,string[]>();
    for(const key of keys){
        const [source]=key.split(':');
        if(!groups.has(source))groups.set(source,[]);
        groups.get(source)!.push(key);
    }
    let attempted=0,attemptedEdits=0,stopped=false;
    for(const [source,group] of groups){
        const candidates=group.flatMap(key=>{
            const [,property,target]=key.split(':');
            const held=(reason:string)=>{results.set(key,{key,action:'held',reason});return [];};
            if(!eligible.has(key))return held('Not eligible after full source scan and planning');
            const matching=report.proposals.filter(p=>p.source===source&&p.target===target);
            const p=matching.length===1?matching[0]:undefined;
            const direction=property==='P55'?p?.forward.data:p?.forward.community;
            const mode=property==='P55'?report.options.dataLinks:report.options.communityLinks;
            if(!p||!mode||!direction||direction.item!==source||direction.property!==property||
                direction.target!==target||direction.action!=='add-claim'||!positive(direction.baseRevision)||!positive(p.targetRevision)){
                return held('Not an approved positive forward addition in this report');
            }
            const refs=references(p,property);
            if(!refs)return held('No safe source evidence reference');
            const prior=confirmed.get(target);
            const targetRevision=prior?.original===p.targetRevision?prior.revision:p.targetRevision;
            return [{key,property,target,p,refs,baseRevision:direction.baseRevision,targetRevision}];
        });
        if(!candidates.length)continue;
        try{
            const world=await deps.registry();
            const registry=registrySites(world);
            const currentSource=registry.online.find(s=>s.id===source);
            const sites=new Map(registry.targets.map(s=>[s.id,s]));
            const ready=candidates.filter(({key,target,p,baseRevision,targetRevision})=>{
                const s=currentSource,t=sites.get(target);
                if(s&&t&&s.baseUrl===p.sourceRoot&&t.baseUrl===p.targetRoot&&
                    s.lastrevid===baseRevision&&t.lastrevid===targetRevision)return true;
                results.set(key,{key,action:'held',reason:'Registry identity or revision changed'});
                return false;
            });
            if(!ready.length)continue;
            const ids=[source,...new Set(ready.map(c=>c.target))];
            const fresh=await deps.claims(ids);
            const endpoints=new Map(fresh.map(e=>[e.id,e]));
            if(fresh.length!==endpoints.size||fresh.some(e=>!ids.includes(e.id)))throw Error('Unexpected endpoints');
            const merged=world.map(e=>({...e,claims:(endpoints.get(e.id)?.claims??e.claims) as World['claims']}));
            const checkedRegistry=registrySites(merged);
            const checkedSource=checkedRegistry.online.find(s=>s.id===source);
            const checked=new Map(checkedRegistry.targets.map(s=>[s.id,s.baseUrl]));
            const from=endpoints.get(source);
            const checks=new Map<string,Awaited<ReturnType<typeof checkExisting>>>();
            const links:Addition[]=[];
            for(const {key,property,target,p,refs,baseRevision,targetRevision} of ready){
                const to=endpoints.get(target);
                if(!from?.claims||!to?.claims||from.lastrevid!==baseRevision||to.lastrevid!==targetRevision){
                    results.set(key,{key,action:'held',reason:'Endpoint changed or unavailable'});continue;
                }
                if(!checkedSource||checkedSource.baseUrl!==p.sourceRoot||checked.get(target)!==p.targetRoot){
                    results.set(key,{key,action:'held',reason:'Endpoint identity no longer verified'});continue;
                }
                if(!checks.has(property))checks.set(property,await checkExisting(from,property,world,deps));
                const check=checks.get(property)!;
                if(check.existing.has(target)){
                    results.set(key,{key,action:'already-exists',...(!check.direct?.has(target)&&{reason:'Existing via redirect'})});continue;
                }
                if(check.reason){results.set(key,{key,action:'held',reason:check.reason});continue;}
                links.push({key,property,target,references:refs,name:destination(to,p.targetRoot!,fresh)});
            }
            if(!links.length||!from)continue;
            attempted+=links.length;
            attemptedEdits++;
            const revision=await deps.edit({id:source,rawMode:true,baserevid:from.lastrevid,claims:links.map(statement)},editSummary(links));
            if(!positive(revision)||revision<=from.lastrevid)throw Error('Unconfirmed write; check item history before retrying');
            const result=await deps.claims([source]);
            const after=result.length===1?result[0]:undefined;
            if(!after||after.id!==source||after.lastrevid!==revision||!verified(from,after,links)){
                throw Error('Unconfirmed write; check item history before retrying');
            }
            confirmed.set(source,{original:from.lastrevid,revision});
            for(const {key} of links)results.set(key,{key,action:'written',revision});
        }catch(error){
            for(const key of group)if(!results.has(key)){
                results.set(key,{key,action:'failed',reason:'Stopped; inspect registry and item history before retrying',diagnostic:describeWriteError(error)});
            }
            stopped=true;break;
        }
        await deps.pause?.();
    }
    const rows=keys.flatMap(key=>results.get(key)??[]);
    return {rows,attemptedEdits,verifiedEdits:confirmed.size,attempted,written:rows.filter(r=>r.action==='written').length,
        held:rows.filter(r=>r.action==='held'||r.action==='already-exists').length,
        failed:rows.filter(r=>r.action==='failed').length,unprocessed:keys.length-rows.length,stopped};
}
