import { publicSnapshotFetch, validateSnapshotUrl } from '../snapshot-network.js';
import { linkPropertyIds, auditWikiLinks, formatterBackfillCandidates, formatterDefinitionHosts, type LinkSite, type PageSource, type RenderedLink } from './link-audit.js';
import { arr, obj, type RegistrySite } from './relationship-plan.js';
import { discover } from './link-property-discovery.mjs';
import { Metadata429Backoff } from './metadata-429-backoff.js';
import { manifestQuality } from './link-manifest-quality.mjs';

const agent = 'WikibaseWorld-Addbot-LinkDiscovery/1.0 (https://github.com/addshore/wikibase.world)';
const idPattern = /^[PQL][1-9]\d*$/;
const batchSize = 50;
export function linkRequestInterval(site:RegistrySite){
    const host=new URL(site.baseUrl).hostname;
    return site.cloudPacing||host==='wikibase.cloud'||host.endsWith('.wikibase.cloud')?1250:500;
}
const pageBudget = 5;
const targetSiteBudget = 12;
const targetEntityBudget = 50;
const backfillPropertyBudget = 5;
const backfillEntityBudget = 50;
const pause = (ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
type Obj = Record<string,unknown>;
type Params = Record<string,string>;
export interface CaptureResult {
    source: LinkSite;
    targets: LinkSite[];
    complete: boolean;
    limitations: string[];
    checked: string;
    manifestReview?: {status:string;issues:{property:string;target:string;severity:string;reasons:string[]}[]};
    formatterBackfill?: FormatterBackfillResult;
    fullCoverage?: FullCoverage;

}
interface Profile {
    site: LinkSite;
    api: URL;
    namespaces: Record<string,Obj>;
}

class CaptureError extends Error {}
export function createRelationshipTransport(get: typeof fetch = publicSnapshotFetch, sleep = pause, deadlineMs?:number, pacingMultiplier=1) {
    // Cache only a successful siteinfo response within this run. Source
    // and destination roles validate their requirements independently;
    // in particular we never share mutable source entities between scans.
    const siteinfo=new Map<string,Obj>();
    let lastRequest = -Infinity;
    let lastInterval=0;
    const throttled = new Set<string>();
    let recovered429=false;
    const interval=(site:RegistrySite)=>Math.max(linkRequestInterval(site)*(linkRequestInterval(site)===1250?pacingMultiplier:1),recovered429?1250:0);
    const request = async (site:RegistrySite,endpoint:URL,params?:Params,sourceDeadlineMs?:number):Promise<Obj>=>{
        const root=new URL(site.baseUrl);
        let url=new URL(endpoint);
        validateSnapshotUrl(url);
        if(root.origin!==url.origin||url.protocol!=='https:'||url.username||url.password||url.port||
            !(url.pathname==='/'&&!params||/^\/(?:[A-Za-z0-9_-]+\/)*(?:api\.php|rest\.php\/wikibase-manifest\/v0\/manifest)$/.test(url.pathname))){
            throw new CaptureError('unsafe or unregistered API endpoint');
        }
        const service=linkRequestInterval(site)===1250?'wikibase.cloud':root.hostname;
        if(throttled.has(service))throw new CaptureError('throttled: further requests to this hosting service paused');
        // Share pacing, siteinfo and 429 state across sources. Only this
        // deadline changes, including while verifying a source's targets.
        const end=Math.min(deadlineMs??Infinity,sourceDeadlineMs??Infinity);
        const expired=()=>new CaptureError(end===deadlineMs?'full scan deadline reached':'source deadline reached');
        if(Date.now()>=end)throw expired();
        if(params)url.search=new URLSearchParams({...params,format:'json',formatversion:'2'}).toString();
        const cacheKey=params?.action==='query'&&params.meta==='siteinfo'?site.id+'|'+url.href:undefined;
        if(cacheKey&&siteinfo.has(cacheKey))return siteinfo.get(cacheKey)!;
        const backoff=new Metadata429Backoff();
        const homepage=url.pathname==='/'&&!params;
        let redirects=0;
        let response:Response;
        for(;;){
            // Pace globally, including transitions between custom domains
            // and the shared Cloud infrastructure.
            const delay=Math.max(0,Math.max(lastInterval,interval(site))-(Date.now()-lastRequest));
            if(Date.now()+delay>=end)throw expired();
            if(delay)await sleep(delay);
            const start=Date.now();
            if(start>=end)throw expired();
            lastRequest=start;
            lastInterval=interval(site);
            const timeout=Math.min(25_000,end-lastRequest);
            try{
                response=await get(url,{headers:{'User-Agent':agent},redirect:homepage?'manual':'error',signal:AbortSignal.timeout(timeout)});
            }catch(error){
                if(Date.now()>=end)throw expired();
                throw error;
            }
            if(homepage&&[301,302,303,307,308].includes(response.status)){
                const location=response.headers.get('Location');
                if(!location||redirects++>=3)throw new CaptureError('homepage redirect limit');
                const next=new URL(location,url);
                validateSnapshotUrl(next);
                if(next.origin!==root.origin)throw new CaptureError('homepage redirect leaves registered origin');
                url=next;
                continue;
            }
            if(response.status!==429)break;
            recovered429=true;
            const header=response.headers.get('Retry-After');
            const retryAfter=header===null?0:/^\d+$/.test(header.trim())?Number(header.trim())*1000:Date.parse(header)-Date.now();
            const chosen=backoff.next(Math.max(0,retryAfter));
            const wait=chosen===undefined?undefined:Math.max(chosen,interval(site)-(Date.now()-lastRequest));
            // Never retry early, even at a deadline. If recovery fails,
            // hold the remaining scans rather than hammer shared hosts.
            if(wait===undefined||Date.now()+wait>=end){
                throttled.add(service);
                console.warn('HTTP 429 on '+(/^[Q][1-9]\d*$/.test(site.id)?site.id:'registered site')+': retry budget or deadline exhausted; pausing hosting service');
                throw new CaptureError('HTTP 429: pausing this hosting service for this run');
            }
            console.warn('HTTP 429 on '+(/^Q[1-9]\d*$/.test(site.id)?site.id:'registered site')+': retry in '+Math.ceil(wait/1000)+' seconds');
            try{await response.body?.cancel();}catch{/* discarded response */}
            await sleep(wait);
        }
        if(Date.now()>=end)throw expired();
        if(response.status!==200)throw new CaptureError('API HTTP '+response.status);
        if(response.url&&new URL(response.url).origin!==root.origin)throw new CaptureError('unexpected response origin');
        // Only the registered HTTPS root may be read as HTML, for EditURI discovery.
        if(homepage)return {html:await response.text(),link:response.headers.get('Link'),finalUrl:response.url||url.href};
        const payload=obj(await response.json());
        if(Date.now()>=end)throw expired();
        if(payload.error||payload.warnings)throw new CaptureError('API error or warning');
        if(cacheKey)siteinfo.set(cacheKey,payload);
        return payload;
    };
    return Object.assign(request,{minimumInterval:interval});
}

type Requester = (site:RegistrySite,endpoint:URL,params?:Params,sourceDeadlineMs?:number)=>Promise<Obj>;
type PacedRequester=Requester & {minimumInterval?:(site:RegistrySite)=>number};
function safeReason(error:unknown) {
    return error instanceof CaptureError?error.message:'API request or response validation failed';
}

// MediaInfo repositories (notably Commons) expose a local Wikibase
// concept base and file pages, but no Item/Property namespaces. Verify
// their own advertised routes as destinations only, never as Q/P sources.
function mediaRepository(general:Obj,namespaces:Record<string,Obj>,root:URL) {
    const file=namespaces['6'];
    return general['wikibase-conceptbaseuri']===root.origin+'/entity/'&&
        obj(obj(general['wikibase-propertytypes']).commonsMedia).valuetype==='string'&&
        file?.id===6&&(file.canonical==='File'||file.name==='File');
}

async function profile(site:RegistrySite,ask:Requester,role:'source'|'destination'='source'):Promise<Profile>{
    const root=new URL(site.baseUrl);
    const paths=['/w/api.php','/api.php'];
    let last:unknown;
    for(let i=0;i<=2;i++){
        if(i===2){
            // Standard endpoints failed. The wiki homepage advertises its real
            // script location via EditURI. Never follow an arbitrary advertised host.
            try{
                const page=await ask(site,new URL('/',root));
                const href=String(page.link??'').match(/<([^>]+)>;\s*rel="EditURI"/i)?.[1]??
                    String(page.html??'').match(/<link\b[^>]*rel="EditURI"[^>]*href="([^"]+)"/i)?.[1];
                if(!href)break;
                const advertised=new URL(href.replace(/&amp;/g,'&'),String(page.finalUrl));
                if(advertised.origin!==root.origin||advertised.hash||advertised.username||advertised.password||
                    !/^\/(?:[A-Za-z0-9_-]+\/)*api\.php$/.test(advertised.pathname)||
                    paths.includes(advertised.pathname))break;
                paths.push(advertised.pathname);
            }catch(error){
                if(error instanceof CaptureError&&/429|deadline|throttled/.test(error.message))throw error;
                break;
            }
        }
        const path=paths[i];

        const api=new URL(path,root);
        try{
            const data=await ask(site,api,{action:'query',meta:'siteinfo',siprop:'general|namespaces'});
            const query=obj(data.query),general=obj(query.general);
            const namespaces=Object.fromEntries(Object.entries(obj(query.namespaces)).map(([key,val])=>[key,obj(val)]));
            const counts=['wikibase-item','wikibase-property'].map(model=>
                Object.values(namespaces).filter(n=>n.defaultcontentmodel===model).length);
            const pagesOnly=role==='destination'&&counts.every(count=>count===0)&&mediaRepository(general,namespaces,root);
            if(typeof general.server!=='string'||!/^(https?:)?\/\//i.test(general.server)||
                new URL(general.server,root).origin!==root.origin||
                typeof general.scriptpath!=='string'||general.scriptpath.replace(/\/$/,'')+'/api.php'!==path||
                typeof general.articlepath!=='string'||
                (!pagesOnly&&counts.some(count=>count!==1))){
                throw new CaptureError('siteinfo identity or namespace mismatch');
            }
            return {site:{id:site.id,baseUrl:site.baseUrl,siteinfo:data,entities:{}},api,namespaces};
        }catch(error){
            last=error;
            if(error instanceof CaptureError&&/429|deadline|throttled/.test(error.message))throw error;
        }
    }
    throw new CaptureError('API discovery tried '+paths.join(', ')+': '+safeReason(last));
}

function idForTitle(title:string,namespace:Obj):string|undefined{
    const names=[namespace.name,namespace.canonical].filter(n=>typeof n==='string') as string[];
    for(const name of names){
        const prefix=name?name+':':'';
        if(!title.startsWith(prefix))continue;
        const id=title.slice(prefix.length);
        if(idPattern.test(id))return id;
    }
    return undefined;
}

function nextToken(payload:Obj,key:string,seen:Set<string>):Params|undefined{
    if(!payload.continue)return undefined;
    const continuation=obj(payload.continue);
    if(Object.keys(continuation).some(k=>k!==key&&k!=='continue')||typeof continuation[key]!=='string'||
        typeof continuation.continue!=='string'||seen.has(continuation[key])){
        throw new CaptureError('unexpected or repeating API continuation');
    }
    seen.add(continuation[key]);
    return {[key]:continuation[key],continue:continuation.continue};
}

async function listProperties(source:RegistrySite,p:Profile,ask:Requester){
    const namespace=Object.values(p.namespaces).find(n=>n.defaultcontentmodel==='wikibase-property')!;
    let continuation:Params|undefined={};
    const ids=new Set<string>(),seen=new Set<string>();
    for(let i=0;i<pageBudget&&continuation;i++){
        const data=await ask(source,p.api,{action:'query',list:'allpages',apnamespace:String(namespace.id),aplimit:String(batchSize),apfilterredir:'nonredirects',...continuation});
        const values=obj(data.query).allpages;
        if(!Array.isArray(values))throw new CaptureError('incomplete property enumeration');
        for(const raw of values){
            const page=obj(raw);
            const id=typeof page.title==='string'&&page.ns===namespace.id?idForTitle(page.title,namespace):undefined;
            if(!id||!id.startsWith('P')||ids.has(id))throw new CaptureError('invalid or duplicate property enumeration');
            ids.add(id);
        }
        continuation=nextToken(data,'apcontinue',seen);
    }
    return {ids:[...ids],complete:!continuation};
}

async function getEntities(site:RegistrySite,p:Profile,ids:string[],ask:Requester,includeClaims=true,claimsOnly=false){
    for(let i=0;i<ids.length;i+=batchSize){
        const batch=[...new Set(ids.slice(i,i+batchSize))];
        if(!batch.length)continue;
        const data=await ask(site,p.api,{action:'wbgetentities',ids:batch.join('|'),props:claimsOnly?'info|claims':includeClaims?'info|claims|datatype|labels|aliases':'info',languages:'en',redirects:'no'});
        const entities=obj(data.entities);
        for(const id of batch){
            const e=obj(entities[id]);
            if(e.id!==id)throw new CaptureError('missing or mismatched entity response');
            if(Object.hasOwn(e,'missing')||e.redirects){p.site.entities![id]=e;continue;}
            const kind=id.startsWith('P')?'property':id.startsWith('Q')?'item':'lexeme';
            const expected=Object.values(p.namespaces).find(n=>n.defaultcontentmodel==='wikibase-'+kind);
            if(e.type!==kind||!expected||e.ns!==expected.id||typeof e.title!=='string'||
                idForTitle(e.title,expected)!==id||(includeClaims&&((!Array.isArray(e.claims)&&(!e.claims||typeof e.claims!=='object'))||
                (Array.isArray(e.claims)&&e.claims.length))))throw new CaptureError('entity type/content namespace mismatch');
            p.site.entities![id]=e;
        }
    }
}

async function renderedLinks(source:RegistrySite,p:Profile,ask:Requester){
    const scannedNamespaces=Object.values(p.namespaces).filter(n=>n.id===0||
        ['wikibase-item','wikibase-property','wikibase-lexeme'].includes(String(n.defaultcontentmodel))).map(n=>String(n.id));
    let continuation:Params|undefined={};
    const links:RenderedLink[]=[],seen=new Set<string>();
    // Keep the unsupported HTTP-only part explicit. Target URI aliases
    // advertised over HTTP may still be found through structured statements.
    for(let i=0;i<pageBudget&&continuation;i++){
        const data=await ask(source,p.api,{action:'query',list:'exturlusage',euprotocol:'https',eunamespace:scannedNamespaces.join('|'),euprop:'title|ids|url',eulimit:String(batchSize),...continuation});
        const rows=obj(data.query).exturlusage;
        if(!Array.isArray(rows))throw new CaptureError('incomplete rendered link enumeration');
        for(const raw of rows){
            const row=obj(raw);
            if(typeof row.url!=='string'||typeof row.title!=='string'||typeof row.ns!=='number'||!scannedNamespaces.includes(String(row.ns))||typeof row.pageid!=='number')throw new CaptureError('invalid rendered link');
            links.push({url:row.url,title:row.title,ns:row.ns,pageid:row.pageid});
        }
        continuation=nextToken(data,'eucontinue',seen);
    }
    return {links,complete:!continuation};
}

async function capturePageSources(source:RegistrySite,p:Profile,ask:Requester,limitations:string[],full=false){
    // Fetch wikitext for suspicious partial or complete tutorial examples,
    // not for all ordinary pages. A half-set is not evidence of authorship.
    const mainpage=obj(obj(p.site.siteinfo?.query).general).mainpage;
    const normalizeTitle=(title:string)=>title.replace(/_/g,' ').trim();
    const sourceIds=new Set<number>();
    for(const row of p.site.rendered??[]){
        if(row.ns!==0||row.pageid===undefined)continue;
        // The workflow has a deliberate per-destination main-page policy;
        // source wikitext is unnecessary there, but still useful elsewhere.
        if(typeof mainpage==='string'&&normalizeTitle(row.title)===normalizeTitle(mainpage))continue;
        try{
            const url=new URL(row.url);
            if(['www.wikidata.org','wikidata.org'].includes(url.hostname)&&
                /(?:Q7186|Q169470|Q593644|P106|P161|Help:|Wikidata:Glossary)/i.test(decodeURIComponent(url.pathname)))sourceIds.add(row.pageid);
        }catch{ /* unrecognized URL stays raw evidence */ }
    }
    const selected=full?[...sourceIds]:[...sourceIds].slice(0,batchSize);
    if(!selected.length)return;
    const sources:PageSource[]=[];
    try{
      for(let i=0;i<selected.length;i+=batchSize){
        const pageids=selected.slice(i,i+batchSize);
        const response=await ask(source,p.api,{action:'query',prop:'revisions',rvprop:'ids|content',rvslots:'main',pageids:pageids.join('|')});
        const pages=obj(response.query).pages;
        if(!Array.isArray(pages))throw new CaptureError('no source wikitext');
        for(const raw of pages){
            const page=obj(raw),rev=obj(arr(page.revisions)[0]),slot=obj(obj(rev.slots).main);
            if(typeof page.title==='string'&&page.ns===0&&typeof page.pageid==='number'&&pageids.includes(page.pageid)&&
                typeof slot.content==='string'&&slot.contentmodel==='wikitext'){
                sources.push({title:page.title,ns:0,pageid:page.pageid,wikitext:slot.content,
                    revision:typeof rev.revid==='number'?rev.revid:undefined});
            }
        }
      }
        if(sources.length!==sourceIds.size)limitations.push('not all suspicious starter pages have source evidence');
    }catch(error){
        limitations.push('starter-page source unavailable: '+safeReason(error));
    }
    p.site.pageSources=sources;
}

function propertyMap(p:Profile):Record<string,Obj>{
    return Object.fromEntries(Object.entries(p.site.entities??{}).filter(([,e])=>e.type==='property'&&!Object.hasOwn(e,'missing')&&!e.redirects));
}

function formatterRoles(discovery: ReturnType<typeof discover>, id: string) {
    return arr(obj(discovery.formatterRolesBySite)[id]).flatMap(raw=>{
        const r=obj(raw);return typeof r.property==='string'&&typeof r.evidence==='string'?
            [{property:r.property,evidence:r.evidence}]:[];
    });
}

async function detectFormatterRoles(source:RegistrySite,p:Profile,ask:Requester,limitations:string[]){
    const map=propertyMap(p);
    const blind=discover({[source.id]:map});
    let chosen=blind;
    // Manifest is optional; claims always scanned blind first. Validate
    // identity before considering declarations, and quarantine role conflicts.
    try{
        const manifestUrl=new URL(p.api.pathname.replace(/api\.php$/,'rest.php/wikibase-manifest/v0/manifest'),p.api.origin);
        const manifest=await ask(source,manifestUrl);
        const action=obj(manifest.api).action;
        if(typeof action!=='string'||! /^(https?:)?\/\//i.test(action)||new URL(action,p.api.origin).href!==p.api.href){
            throw new CaptureError('manifest Action API mismatch');
        }
        const root=manifest.root_script_url;
        if(typeof root!=='string'||! /^(https?:)?\/\//i.test(root)||new URL(root,p.api.origin).href.replace(/\/$/,'')!==p.api.href.replace(/\/api\.php$/,'')){
            throw new CaptureError('manifest root mismatch');
        }
        const normalized={...manifest,root_script_url:new URL(root,p.api.origin).href,api:{...obj(manifest.api),action:p.api.href}};
        const assisted=discover({[source.id]:map},{},{[source.id]:normalized});
        const quality=manifestQuality(source.id,map,blind,assisted);
        if(quality.status==='hold-conflicted-manifest')limitations.push('manifest bootstrap contradiction; independent evidence only');
        else chosen=assisted;
        if(quality.issues.length)limitations.push('manifest mapping disagreement; contested properties withheld');
        // No disputed formatter may be used as a bootstrap.
        p.site.formatterRoles=formatterRoles(chosen,source.id).filter(role=>!quality.heldProperties.includes(role.property));
        return {status:quality.status,issues:quality.issues.map(issue=>({
            property:issue.declaredProperty,target:issue.declaredTarget,severity:issue.severity,reasons:issue.reasons,
        }))};
    }catch(error){
        // Manifest availability is not required or evidence of site failure.
        limitations.push('manifest unavailable or invalid: '+safeReason(error));
        p.site.formatterRoles=formatterRoles(blind,source.id);
        return {status:'unavailable-or-invalid',issues:[]};
    }
}

interface FormatterBackfillResult {
    candidateProperties:number;
    inspectedProperties:number;
    attemptedAdditionalEntities:number;
    checkedAdditionalEntities:number;
    additionalSourceEntities:number;
    properties:{property:string;targets:string[];backlinkRows:number;qualifyingEntities:number;partial:boolean;reason?:string}[];
}

/** A backlink may reflect a label, qualifier, reference or page-text
 * mention. Require an actual non-deprecated mainsnak of the declared local
 * datatype; do not treat backlink existence as data evidence. */
function actualFormatterClaims(entity:Obj,property:string,datatype:string){
    return arr(obj(entity.claims)[property]).filter(raw=>{
        const claim=obj(raw),snak=obj(claim.mainsnak),value=obj(snak.datavalue);
        if(!['normal','preferred'].includes(String(claim.rank))||snak.property!==property||
            snak.snaktype!=='value'||snak.datatype!==datatype)return false;
        if(datatype==='string'||datatype==='external-id')return value.type==='string'&&typeof value.value==='string'&&value.value.length>0;
        const expected=datatype==='wikibase-item'?'Q':datatype==='wikibase-property'?'P':datatype==='wikibase-lexeme'?'L':undefined;
        const entityValue=obj(value.value);
        return expected!==undefined&&value.type==='wikibase-entityid'&&typeof entityValue.id==='string'&&
            idPattern.test(entityValue.id)&&entityValue.id.startsWith(expected)&&
            entityValue['entity-type']===datatype.slice('wikibase-'.length)&&entityValue['numeric-id']===Number(entityValue.id.slice(1));
    });
}

async function backfillFormatterUses(source:RegistrySite,p:Profile,targets:Profile[],ask:Requester,limitations:string[]):Promise<FormatterBackfillResult>{
    const candidates=formatterBackfillCandidates(p.site,targets.map(t=>t.site));
    const result:FormatterBackfillResult={candidateProperties:candidates.length,inspectedProperties:0,attemptedAdditionalEntities:0,checkedAdditionalEntities:0,additionalSourceEntities:0,properties:[]};
    if(candidates.length>backfillPropertyBudget)limitations.push('formatter usage property budget reached');
    const namespaceIds=Object.values(p.namespaces).filter(n=>
        ['wikibase-item','wikibase-property','wikibase-lexeme'].includes(String(n.defaultcontentmodel))).map(n=>String(n.id));
    const checked=new Map<string,Obj>();
    const attemptedIds=new Set<string>();
    const added=new Set<string>();
    for(const candidate of candidates.slice(0,backfillPropertyBudget)){
        const definition=p.site.entities?.[candidate.property];
        const row={...candidate,backlinkRows:0,qualifyingEntities:0,partial:false,reason:undefined as string|undefined};
        result.properties.push(row);
        if(!definition||typeof definition.title!=='string'||typeof definition.datatype!=='string')continue;
        if(attemptedIds.size>=backfillEntityBudget){
            row.partial=true;row.reason='source entity budget reached';
            continue;
        }
        result.inspectedProperties++;
        try{
            // A single bounded page per selected formatter property, using
            // the local property's verified title and entity namespaces.
            const response=await ask(source,p.api,{action:'query',list:'backlinks',bltitle:definition.title,
                blnamespace:namespaceIds.join('|'),blfilterredir:'nonredirects',bllimit:String(batchSize)});
            const backlinks=obj(response.query).backlinks;
            if(!Array.isArray(backlinks))throw new CaptureError('incomplete formatter backlink enumeration');
            if(backlinks.length>batchSize)row.partial=true;
            row.backlinkRows=Math.min(backlinks.length,batchSize);
            if(nextToken(response,'blcontinue',new Set()))row.partial=true;
            const observations=new Map<string,{pageid:number;ns:number;title:string}>();
            for(const raw of backlinks.slice(0,batchSize)){
                const page=obj(raw),ns=p.namespaces[String(page.ns)];
                const kind=String(ns?.defaultcontentmodel),prefix=kind==='wikibase-item'?'Q':kind==='wikibase-property'?'P':kind==='wikibase-lexeme'?'L':undefined;
                const id=prefix&&typeof page.title==='string'?idForTitle(page.title,ns):undefined;
                if(!id||!id.startsWith(prefix!)||!namespaceIds.includes(String(page.ns))||
                    !Number.isSafeInteger(page.pageid)||Number(page.pageid)<1||observations.has(id))throw new CaptureError('invalid formatter backlink result');
                observations.set(id,{pageid:Number(page.pageid),ns:Number(page.ns),title:String(page.title)});
            }
            const missing=[...observations.keys()].filter(id=>!p.site.entities?.[id]&&!attemptedIds.has(id));
            const requested=missing.slice(0,Math.max(0,backfillEntityBudget-attemptedIds.size));
            if(requested.length<missing.length)row.partial=true;
            // Keep backlink-only records isolated until actual property-use
            // evidence is confirmed. Never promote mere backlink metadata.
            const isolated:Profile={...p,site:{...p.site,entities:{}}};
            for(const id of requested)attemptedIds.add(id);
            await getEntities(source,isolated,requested,ask);
            for(const id of requested)checked.set(id,isolated.site.entities![id]);
            for(const [id,observation] of observations){
                const entity=checked.get(id)??p.site.entities?.[id];
                if(!entity||Object.hasOwn(entity,'missing')||entity.redirects||entity.pageid!==observation.pageid||
                    entity.ns!==observation.ns||entity.title!==observation.title||(!Number.isSafeInteger(entity.lastrevid)||Number(entity.lastrevid)<1))continue;
                const claims=actualFormatterClaims(entity,candidate.property,definition.datatype);
                if(!claims.length)continue;
                row.qualifyingEntities++;
                if(!p.site.entities?.[id]||added.has(id)){
                    // Only sampled qualifying property claims are retained
                    // on new entities. Other captures (including rendered
                    // entities) remain intact and deduplicate by page/URL.
                    p.site.entities![id]={...entity,claims:{...obj(p.site.entities?.[id]?.claims),[candidate.property]:claims}};
                    added.add(id);
                }
            }
        }catch(error){
            row.partial=true;row.reason=safeReason(error);
        }
    }
    result.attemptedAdditionalEntities=attemptedIds.size;
    result.checkedAdditionalEntities=checked.size;
    result.additionalSourceEntities=added.size;
    if(result.properties.some(row=>row.partial)||candidates.length>backfillPropertyBudget)limitations.push('bounded formatter backlink usage sample incomplete');
    return result;
}

function referencedHosts(source:LinkSite){
    const hosts=new Set<string>();
    for(const value of [...Object.values(source.entities??{}),...(source.rendered??[])]){
        const data=JSON.stringify(value);
        for(const match of data.matchAll(/https?:\/\/([a-z0-9.-]+)(?=[/:?#"\\]|$)/ig))hosts.add(match[1].toLowerCase());
    }
    return hosts;
}

export async function captureRelationshipSource(
    source:RegistrySite, registry:RegistrySite[], ask:Requester,
    modes:{dataLinks:boolean;communityLinks:boolean;exhaustive?:boolean}={dataLinks:true,communityLinks:true},
):Promise<CaptureResult>{
    const p=await profile(source,ask);
    const limitations:string[]=[];
    let manifestReview:CaptureResult['manifestReview'];
    if(modes.dataLinks){
        const properties=await listProperties(source,p,ask);
        if(!properties.complete)limitations.push('property enumeration capped');
        await getEntities(source,p,properties.ids,ask);
    }
    const rendered=await renderedLinks(source,p,ask);
    p.site.rendered=rendered.links;
    if(!rendered.complete)limitations.push('rendered HTTPS link enumeration capped');
    if(modes.dataLinks){
        // Decode entity pages only using their actual source namespace metadata.
        const ids=new Set<string>();
        for(const row of rendered.links){
            const ns=p.namespaces[String(row.ns)];
            if(!ns||!['wikibase-item','wikibase-property','wikibase-lexeme'].includes(String(ns.defaultcontentmodel)))continue;
            const id=idForTitle(row.title,ns);
            if(id&&!p.site.entities![id])ids.add(id);
        }
        if(ids.size>targetEntityBudget)limitations.push('rendered source entity lookup capped');
        await getEntities(source,p,[...ids].slice(0,targetEntityBudget),ask);
        // Definitions missing from the bounded initial property list are looked
        // up only if referenced in captured source claims.
        const missing=new Set<string>();
        for(const e of Object.values(p.site.entities!))for(const property of Object.keys(obj(e.claims))){
            if(/^P[1-9]\d*$/.test(property)&&!p.site.entities![property])missing.add(property);
        }
        if(missing.size>targetEntityBudget)limitations.push('referenced source property lookup capped');
        await getEntities(source,p,[...missing].slice(0,targetEntityBudget),ask);
        manifestReview=await detectFormatterRoles(source,p,ask,limitations);
    }
    if(modes.communityLinks)await capturePageSources(source,p,ask,limitations);

    const hosts=referencedHosts(p.site);
    const formatterHosts=modes.dataLinks?formatterDefinitionHosts(p.site):new Set<string>();
    const matching=registry.filter(s=>s.id!==source.id&&hosts.has(new URL(s.baseUrl).hostname))
        .sort((a,b)=>Number(formatterHosts.has(new URL(b.baseUrl).hostname))-Number(formatterHosts.has(new URL(a.baseUrl).hostname)));
    if(matching.length>targetSiteBudget)limitations.push('candidate target site budget reached');
    const targetProfiles:Profile[]=[];
    for(const target of matching.slice(0,targetSiteBudget)){
        try{
            targetProfiles.push(await profile(target,ask));
        }catch(error){
            limitations.push('target '+target.id+' not verified: '+safeReason(error));
        }
    }
    // Siteinfo is already validated: discover formatter target routes
    // without visiting the formatter URLs, then sample actual local uses.
    const formatterBackfill=modes.dataLinks?await backfillFormatterUses(source,p,targetProfiles,ask,limitations):undefined;

    const targets:LinkSite[]=[];
    for(const targetProfile of targetProfiles){
        const target=matching.find(site=>site.id===targetProfile.site.id)!;
        try{
            const preliminary=auditWikiLinks({sites:[p.site,{...targetProfile.site,scan:false}]});
            // Prioritize actual structured use over mere navigation links
            // when the verified target entity budget is reached.
            const priority=(row:typeof preliminary.links[number])=>row.structuralEvidence!=='current-mainsnak'?0:
                row.evidence.some(e=>e.slot==='main'&&e.method==='formatter-derived')?2:1;
            const ordered=[...preliminary.links].sort((a,b)=>priority(b)-priority(a));
            const desired=ordered.filter(row=>(modes.dataLinks&&row.structuralEvidence==='current-mainsnak'&&row.sourceEvidence==='entity-api-and-namespace')||
                (modes.communityLinks&&row.sourceEvidence==='non-entity-namespace'));
            const targetIds=[...new Set(desired.flatMap(row=>row.target.site===target.id&&
                row.target.entity&&idPattern.test(row.target.entity)?[row.target.entity]:[]))];
            if(targetIds.length>targetEntityBudget)limitations.push('target entity budget reached ('+target.id+')');
            await getEntities(target,targetProfile,targetIds.slice(0,targetEntityBudget),ask,false);
            targets.push({...targetProfile.site,scan:false});
        }catch(error){
            limitations.push('target '+target.id+' not verified: '+safeReason(error));
        }
    }
    // Always sampled: rendered links cannot expose every hidden claim or
    // every non-rendering formatter, even when an exturlusage cursor ends.
    limitations.push('bounded property/HTTPS rendered sample; no complete claim census');
    return {source:p.site,targets,complete:false,limitations,checked:new Date().toISOString(),manifestReview,formatterBackfill};
}

export type LegacyScanStatus='complete'|'capped'|'failed'|'throttled'|'not-attempted';
export interface LegacyScan {
    status:LegacyScanStatus;
    pages:number;
    rows:number;
    invalidRows:number;
    hosts:[string,number][];
    reason?:'page-limit'|'time-limit'|'invalid-response'|'request-failed'|'http-429';
}
export interface LegacyDepthCapture {
    source:string;
    standalone:LegacyScan;
    event:LegacyScan;
}
const legacyTimeBudgetMs=30*60*1000;
function emptyLegacyScan():LegacyScan{return {status:'not-attempted',pages:0,rows:0,invalidRows:0,hosts:[]};}
function legacyFailure(error:unknown):Pick<LegacyScan,'status'|'reason'>{
    if(error instanceof CaptureError&&/429|throttled/.test(error.message))return {status:'throttled',reason:'http-429'};
    return {status:'failed',reason:error instanceof CaptureError&&/invalid|continuation|incomplete/.test(error.message)?'invalid-response':'request-failed'};
}
function legacyURLs(payload:Obj){
    const rows=obj(payload.query).exturlusage;
    if(!Array.isArray(rows)||rows.length>500||rows.some(r=>typeof obj(r).url!=='string'))throw new CaptureError('invalid legacy exturlusage response');
    return rows.map(r=>String(obj(r).url));
}
function collectLegacyHosts(scan:LegacyScan,counts:Map<string,number>,payload:Obj,protocolRelative:boolean){
    const urls=legacyURLs(payload);
    scan.rows+=urls.length;
    for(const raw of urls){
        try{
            const host=new URL(protocolRelative&&raw.startsWith('//')?'https:'+raw:raw).hostname;
            if(!host||host.length>253){scan.invalidRows++;continue;}
            counts.set(host,(counts.get(host)??0)+1);
        }catch{scan.invalidRows++;}
    }
}
/**
 * Explicit legacy-only depth acquisition. Reuses the proven source API and
 * paced public transport. Never passes these observations into modern
 * structured candidate selection and never fetches an observed destination.
 * Each request still has the shared 25-second timeout; the total extra scan
 * has a 30-minute admission budget, preserving time for artifact upload.
 */
export async function captureLegacyDepth(
    source:RegistrySite,ask:Requester,pages:number,now=Date.now,
):Promise<LegacyDepthCapture>{
    if(!Number.isSafeInteger(pages)||pages<1||pages>350)throw Error('Legacy pages must be 1–350');
    const deadline=now()+legacyTimeBudgetMs;
    const standalone=emptyLegacyScan(),event=emptyLegacyScan();
    let p:Profile;
    try{p=await profile(source,ask);}
    catch(error){
        const reason=legacyFailure(error).reason;
        standalone.reason=reason;event.reason=reason;
        return {source:source.id,standalone,event};
    }
    // Exact old standalone query: protocol and namespace defaults; one page.
    try{
        const data=await ask(source,p.api,{action:'query',list:'exturlusage',eulimit:'500'});
        const counts=new Map<string,number>();
        collectLegacyHosts(standalone,counts,data,false);
        standalone.hosts=[...counts];
        standalone.pages=1;
        const token=nextToken(data,'eucontinue',new Set());
        standalone.status=token?'capped':'complete';
        if(token)standalone.reason='page-limit';
    }catch(error){Object.assign(standalone,legacyFailure(error));}
    if(standalone.status==='throttled'){
        event.reason='http-429';
        return {source:source.id,standalone,event};
    }
    let continuation:Params|undefined={};
    const seen=new Set<string>();
    const counts=new Map<string,number>();
    try{
        while(continuation&&event.pages<pages){
            if(now()>=deadline){
                event.status='capped';event.reason='time-limit';break;
            }
            const data=await ask(source,p.api,{action:'query',list:'exturlusage',euprotocol:'https',
                eunamespace:'120|122',euprop:'url',eulimit:'500',...continuation});
            const next=nextToken(data,'eucontinue',seen);
            collectLegacyHosts(event,counts,data,true);
            event.pages++;
            continuation=next;
        }
        if(event.status==='not-attempted'){
            event.status=continuation?'capped':'complete';
            if(continuation)event.reason='page-limit';
        }
    }catch(error){Object.assign(event,legacyFailure(error));}
    event.hosts=[...counts];
    return {source:source.id,standalone,event};
}

interface FullPhase {
    status:'complete'|'incomplete'|'not-requested';
    pages:number;
    rows:number;
    listed?:number;
    reason?:string;
}
export interface FullCoverage {
    index?:FullPhase & {properties:number; candidates:number};
    entities:Record<string,FullPhase>;
    rendered:Record<string,FullPhase>;
    starterSources:'complete'|'incomplete'|'not-requested';
    targets:{matched:number;profilesVerified:number;entitiesRequested:number;entitiesChecked:number;complete:boolean};
    stopped?:'http-429'|'deadline'|'source-deadline'|'size';
    budget?:{limitMs:number; elapsedMs:number; minFetchMs?:number};
}
const newFullPhase=():FullPhase=>({status:'incomplete',pages:0,rows:0});
export const fullRunBudgetMs=40*60*1000;
export const batchSourceBudgetMs=5*60*1000;

/** Traverse all backlink pages for each group. A property page with no
 * links may omit linkshere, but the page itself must still be present. */
async function indexCandidates(source:RegistrySite,p:Profile,ask:Requester,wanted:string[],namespaces:Obj[],
    index:FullPhase,candidates:Map<string,Obj>,checkTime:()=>void){
    const lhnamespace=namespaces.map(n=>Number(n.id)).sort((a,b)=>a-b).join('|');
    const pageIds=new Map<number,string>();
    for(let i=0;i<wanted.length;i+=batchSize){
        const batch=wanted.slice(i,i+batchSize);
        const titles=batch.map(id=>p.site.entities![id].title).join('|');
        const seen=new Set<string>();
        let continuation:Params|undefined={};
        while(continuation){
            const data=await ask(source,p.api,{action:'query',prop:'linkshere',titles,lhnamespace,
                lhshow:'!redirect',lhlimit:'500',lhprop:'pageid|title',...continuation});
            const pages=obj(data.query).pages;
            const remaining=new Set(batch);
            if(!Array.isArray(pages)||pages.length!==batch.length)throw new CaptureError('incomplete property backlink response');
            let rows=0;
            for(const raw of pages){
                const page=obj(raw);
                const property=batch.find(id=>p.site.entities![id].title===page.title);
                if(!property||!remaining.delete(property)||page.ns!==p.site.entities![property].ns||
                    !Number.isSafeInteger(page.pageid)||page.pageid!==p.site.entities![property].pageid||
                    Object.hasOwn(page,'missing')||('linkshere' in page&&!Array.isArray(page.linkshere))){
                    throw new CaptureError('property backlink identity mismatch');
                }
                for(const entry of arr(page.linkshere)){
                    const row=obj(entry),ns=namespaces.find(n=>n.id===row.ns);
                    const id=ns&&typeof row.title==='string'?idForTitle(row.title,ns):undefined;
                    const prefix=ns?.defaultcontentmodel==='wikibase-property'?'P':ns?.defaultcontentmodel==='wikibase-item'?'Q':'L';
                    const pid=Number(row.pageid);
                    if(!id||!id.startsWith(prefix)||!Number.isSafeInteger(row.pageid)||pid<1||
                        (pageIds.has(pid)&&pageIds.get(pid)!==id)||++rows>500)throw new CaptureError('invalid backlink source');
                    pageIds.set(pid,id);
                    const previous=prefix==='P'?p.site.entities![id]:candidates.get(id);
                    if((prefix==='P'&&!previous)||(previous&&(previous.pageid!==pid||previous.title!==row.title))){
                        throw new CaptureError('conflicting backlink source');
                    }
                    if(prefix!=='P')candidates.set(id,row);
                }
            }
            index.pages++;index.rows+=rows;
            checkTime();
            continuation=nextToken(data,'lhcontinue',seen);
            if(!continuation&&data.batchcomplete!==true)throw new CaptureError('backlink batch never completed');
        }
    }
}

/**
 * Uncapped pagination within selected source, supported entity namespaces
 * and HTTP(S) main/entity pages. Deadline and 429 are explicit incomplete
 * outcomes, never evidence of absence. Keep accumulated positive observations
 * if a later page or target API fails.
 */
export async function captureFullRelationshipSource(
    source:RegistrySite,registry:RegistrySite[],request:PacedRequester,
    modes:{dataLinks:boolean;communityLinks:boolean;exhaustive?:boolean}={dataLinks:true,communityLinks:true},
    limitMs=batchSourceBudgetMs,runDeadline=Infinity,
):Promise<CaptureResult>{
    const started=Date.now();
    const sourceDeadline=started+limitMs;
    const end=Math.min(sourceDeadline,runDeadline);
    const ask:Requester=(site,endpoint,params)=>request(site,endpoint,params,sourceDeadline);
    const p=await profile(source,ask);
    const limitations:string[]=[];
    const budget:NonNullable<FullCoverage['budget']>={limitMs:Math.max(0,end-started),elapsedMs:0};
    const coverage:FullCoverage={budget,entities:{},rendered:{},starterSources:'not-requested',
        targets:{matched:0,profilesVerified:0,entitiesRequested:0,entitiesChecked:0,complete:false}};
    function recordStop(reason:string){
        if(/429|throttled/.test(reason))coverage.stopped='http-429';
        else if(reason.includes('source deadline'))coverage.stopped='source-deadline';
        else if(reason.includes('deadline'))coverage.stopped='deadline';
    }
    function failed(phase:string,error:unknown){
        const reason=safeReason(error);
        recordStop(reason);
        limitations.push(phase+': '+reason);
        return reason;
    }
    const models=['wikibase-property','wikibase-item','wikibase-lexeme'];
    // List non-redirect IDs before fetching claims. Page counts include
    // unrelated content, and a high QID need not mean a dense namespace.
    const pending=new Map<string,string[]>();
    const indexed=modes.exhaustive===false;
    let queuedFetches=0;
    function checkTime(fetches:number){
        // Even if the first fetch starts immediately, batches must be paced.
        const minFetchMs=Math.max(0,fetches-1)*(request.minimumInterval?.(source)??linkRequestInterval(source));
        if(minFetchMs>0&&Date.now()+minFetchMs>=end){
            budget.minFetchMs=minFetchMs;
            coverage.stopped='size';
            throw new CaptureError('listed entities cannot fit remaining time');
        }
    }
    for(const model of models){
        const ns=Object.values(p.namespaces).filter(n=>n.defaultcontentmodel===model);
        const phase=coverage.entities[model]=newFullPhase();
        if(!modes.dataLinks||(!ns.length&&model==='wikibase-lexeme')){
            phase.status='not-requested';phase.reason=modes.dataLinks?'namespace not installed':'data links disabled';continue;
        }
        if(coverage.stopped){phase.reason='scan stopped';continue;}
        try{
            if(ns.length!==1||!Number.isSafeInteger(ns[0].id))throw new CaptureError('entity namespace missing or ambiguous');
            if(indexed&&model!=='wikibase-property')continue;
            const seen=new Set<string>(),ids=new Set<string>();
            phase.listed=0;
            let continuation:Params|undefined={};
            const prefix=model==='wikibase-property'?'P':model==='wikibase-item'?'Q':'L';
            while(continuation){
                const data=await ask(source,p.api,{action:'query',list:'allpages',apnamespace:String(ns[0].id),
                    aplimit:'500',apfilterredir:'nonredirects',...continuation});
                const rows=obj(data.query).allpages;
                if(!Array.isArray(rows)||rows.length>500)throw new CaptureError('incomplete entity enumeration');
                const next=nextToken(data,'apcontinue',seen);
                for(const raw of rows){
                    const row=obj(raw);
                    const id=typeof row.title==='string'&&row.ns===ns[0].id?idForTitle(row.title,ns[0]):undefined;
                    if(!id||!id.startsWith(prefix)||ids.has(id))throw new CaptureError('invalid or duplicate entity enumeration');
                    ids.add(id);
                }
                phase.pages++;
                phase.listed=ids.size;
                checkTime(queuedFetches+Math.ceil(ids.size/batchSize));
                continuation=next;
            }
            pending.set(model,[...ids]);
            queuedFetches+=Math.ceil(ids.size/batchSize);
        }catch(error){phase.reason=failed(model,error);}
    }
    // All namespaces share the same clock. Never fetch a partial list as
    // though it represented a full namespace or publish a partial scan.
    for(const [model,ids] of pending){
        const phase=coverage.entities[model];
        if(coverage.stopped){phase.reason='scan stopped';continue;}
        try{
            await getEntities(source,p,ids,ask);
            phase.status='complete';
        }catch(error){phase.reason=failed(model,error);}
        const entities=p.site.entities!;
        phase.rows=ids.filter(id=>entities[id]&&!Object.hasOwn(entities[id],'missing')&&!entities[id].redirects).length;
        if(phase.rows!==ids.length && phase.status==='complete'){
            phase.status='incomplete';
            phase.reason=failed(model,new CaptureError('entity disappeared or redirected during scan'));
        }
    }
    let manifestReview:CaptureResult['manifestReview'];
    if(modes.dataLinks&&!coverage.stopped){
        manifestReview=await detectFormatterRoles(source,p,ask,limitations);
        limitations.forEach(recordStop);
    }
    if(indexed&&modes.dataLinks&&!coverage.stopped&&coverage.entities['wikibase-property'].status==='complete'&&
        models.slice(1).every(m=>!coverage.entities[m].reason||coverage.entities[m].status==='not-requested')){
        const index=coverage.index={...newFullPhase(),properties:0,candidates:0};
        const candidates=new Map<string,Obj>();
        try{
            const properties=Object.values(p.site.entities!);
            if(properties.some(e=>typeof e.datatype!=='string'||!e.datatype))throw new CaptureError('missing property datatype');
            const wanted=linkPropertyIds(p.site);
            index.properties=wanted.length;
            const namespaces=Object.values(p.namespaces).filter(n=>models.includes(String(n.defaultcontentmodel)));
            await indexCandidates(source,p,ask,wanted,namespaces,index,candidates,()=>{
                index.candidates=candidates.size;
                checkTime(Math.ceil(candidates.size/batchSize));
            });
            index.status='complete';
            // Backlinks include qualifiers, references and incidental mentions.
            // Use real main statements as evidence, never the index itself.
            await getEntities(source,p,[...candidates.keys()].sort(),ask,true,true);
            for(const [id,row] of candidates){
                const e=p.site.entities![id];
                if(e.redirects||Object.hasOwn(e,'missing')||e.title!==row.title||e.pageid!==row.pageid||
                    e.ns!==row.ns||!Number.isSafeInteger(e.lastrevid)||Number(e.lastrevid)<1){
                    throw new CaptureError('backlink source identity mismatch');
                }
            }
            for(const model of models.slice(1)){
                const phase=coverage.entities[model];
                if(phase.status==='not-requested')continue;
                const ns=namespaces.find(n=>n.defaultcontentmodel===model)!;
                phase.rows=phase.listed=[...candidates.values()].filter(row=>row.ns===ns.id).length;
                phase.status='complete';
            }
        }catch(error){
            index.status='incomplete';
            index.reason=failed('linkshere',error);
        }
    }
    const scannedNamespaces=Object.values(p.namespaces).filter(n=>indexed
        ? modes.communityLinks&&n.id===0&&!models.includes(String(n.defaultcontentmodel))&&n.defaultcontentmodel!=='EntitySchema'
        : n.id===0||models.includes(String(n.defaultcontentmodel))).map(n=>String(n.id));
    p.site.rendered=[];
    for(const protocol of ['https','http']){
        const phase=coverage.rendered[protocol]=newFullPhase();
        if(!scannedNamespaces.length){phase.status='not-requested';continue;}
        if(coverage.stopped){phase.reason='scan stopped';continue;}
        try{
            const seen=new Set<string>();
            let continuation:Params|undefined={};
            while(continuation){
                const data=await ask(source,p.api,{action:'query',list:'exturlusage',euprotocol:protocol,
                    eunamespace:scannedNamespaces.join('|'),euprop:'title|ids|url',eulimit:'500',...continuation});
                const rows=obj(data.query).exturlusage;
                if(!Array.isArray(rows)||rows.length>500)throw new CaptureError('incomplete rendered link enumeration');
                const next=nextToken(data,'eucontinue',seen);
                const batch:RenderedLink[]=[];
                for(const raw of rows){
                    const row=obj(raw);
                    if(typeof row.url!=='string'||typeof row.title!=='string'||!Number.isSafeInteger(row.ns)||
                        !scannedNamespaces.includes(String(row.ns))||!Number.isSafeInteger(row.pageid)||Number(row.pageid)<1){
                        throw new CaptureError('invalid rendered link');
                    }
                    batch.push({url:row.url.startsWith('//')?protocol+':'+row.url:row.url,title:row.title,ns:Number(row.ns),pageid:Number(row.pageid)});
                }
                p.site.rendered.push(...batch);phase.pages++;phase.rows+=batch.length;
                continuation=next;
            }
            phase.status='complete';
        }catch(error){phase.reason=failed('rendered '+protocol,error);}
    }
    if(modes.communityLinks&&scannedNamespaces.includes('0')&&!models.includes(String(p.namespaces['0']?.defaultcontentmodel))&&p.namespaces['0']?.defaultcontentmodel!=='EntitySchema'){
        const phase=coverage.rendered.interwiki=newFullPhase();
        if(!coverage.stopped){
            // exturlusage omits internal MediaWiki interwiki markup. Resolve
            // via the local wiki, rather than guessing prefix/destination.
            // Only main namespace page links are eligible, never entity JSON.
            try{
                const seen=new Set<string>();
                let continuation:Params|undefined={};
                const existing=new Set(p.site.rendered.map(row=>row.pageid+'|'+row.url));
                while(continuation){
                    const data=await ask(source,p.api,{action:'query',generator:'allpages',gapnamespace:'0',
                        gaplimit:'50',gapfilterredir:'nonredirects',prop:'iwlinks',iwprop:'url',iwlimit:'500',...continuation});
                    const query=obj(data.query);
                    if(query.pages!==undefined&&!Array.isArray(query.pages))throw new CaptureError('invalid interwiki page enumeration');
                    for(const raw of arr(query.pages)){
                        const page=obj(raw);
                        if(page.ns!==0||typeof page.title!=='string'||!Number.isSafeInteger(page.pageid)||Number(page.pageid)<1||
                            (page.iwlinks!==undefined&&!Array.isArray(page.iwlinks)))throw new CaptureError('invalid interwiki page');
                        for(const entry of arr(page.iwlinks)){
                            const link=obj(entry);
                            if(typeof link.url!=='string'||typeof link.prefix!=='string'||typeof link.title!=='string')
                                throw new CaptureError('invalid interwiki link');
                            phase.rows++;
                            // iwlinks returns content interwiki links, not langlinks.
                            // Only resolved HTTP(S) URLs can be relationship evidence.
                            if(!/^https?:\/\//i.test(link.url))continue;
                            const key=page.pageid+'|'+link.url;
                            if(existing.has(key))continue;
                            existing.add(key);
                            p.site.rendered.push({title:page.title,ns:0,pageid:Number(page.pageid),url:link.url,capture:'interwiki'});
                        }
                    }
                    phase.pages++;
                    if(!data.continue){
                        if(data.batchcomplete!==true)throw new CaptureError('truncated interwiki response');
                        break;
                    }
                    const token=obj(data.continue),key=JSON.stringify(token);
                    if(typeof token.continue!=='string'||!Object.keys(token).some(k=>k==='gapcontinue'||k==='iwcontinue')||
                        Object.entries(token).some(([k,v])=>!['continue','gapcontinue','iwcontinue'].includes(k)||typeof v!=='string')||seen.has(key))
                        throw new CaptureError('unexpected or repeating interwiki continuation');
                    seen.add(key);
                    continuation=token as Params;
                }
                phase.status='complete';
            }catch(error){phase.reason=failed('interwiki',error);}
        }else phase.reason='scan stopped';
    }
    if(modes.communityLinks){
        if(!coverage.stopped){
            const before=limitations.length;
            await capturePageSources(source,p,ask,limitations,true);
            coverage.starterSources=limitations.length===before?'complete':'incomplete';
            limitations.slice(before).forEach(recordStop);
        }else coverage.starterSources='incomplete';
    }

    const hosts=referencedHosts(p.site);
    const formatterHosts=modes.dataLinks?formatterDefinitionHosts(p.site):new Set<string>();
    const matching=registry.filter(s=>s.id!==source.id&&hosts.has(new URL(s.baseUrl).hostname))
        .sort((a,b)=>Number(formatterHosts.has(new URL(b.baseUrl).hostname))-Number(formatterHosts.has(new URL(a.baseUrl).hostname)));
    coverage.targets.matched=matching.length;
    // The relationship is between installations, not a claim that a
    // destination entity exists. Never send observed IDs to a target.
    const targets:LinkSite[]=[];
    for(const target of matching){
        if(coverage.stopped)break;
        try{
            const destination=await profile(target,ask,'destination');
            targets.push({...destination.site,scan:false});
            coverage.targets.profilesVerified++;
        }catch(error){failed('target '+target.id,error);}
    }
    coverage.targets.complete=coverage.targets.profilesVerified===matching.length;
    budget.elapsedMs=Date.now()-started;
    const complete=!coverage.stopped&&Object.values(coverage.entities).every(x=>x.status!=='incomplete')&&
        coverage.index?.status!=='incomplete'&&Object.values(coverage.rendered).every(x=>x.status!=='incomplete')&&coverage.starterSources!=='incomplete'&&coverage.targets.complete;
    // "Complete" refers to this explicit acquisition scope, not all RDF
    // semantics, namespace content models, third-party installations or
    // time consistency across a long series of Action API requests.
    return {source:p.site,targets,complete,limitations,checked:new Date().toISOString(),manifestReview,fullCoverage:coverage};
}
