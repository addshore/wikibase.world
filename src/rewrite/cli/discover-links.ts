import { randomSourceIds } from '../link-batch.js';
import { compareRecordedLinks } from '../recorded-links.js';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { readWorld, type World, safeImportError,createRegistryGuard } from '../sources/metadata-registry.js';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { captureFullRelationshipSource, fullRunBudgetMs, batchSourceBudgetMs, captureLegacyDepth, createRelationshipTransport, type CaptureResult, type LegacyDepthCapture } from '../relationship-capture.js';
import { itemId, obj, registrySites, planRelationships, type RegistryEntity, type RelationshipSchema, type RegistrySite } from '../relationship-plan.js';
import { auditWikiLinks, type LinkSite } from '../link-audit.js';
import { selectLinkCandidates } from '../link-candidates.js';
import { reviewLegacyLinks, summarizeLegacyDepth } from '../legacy-link-review.js';
import {legacyRelationshipIds,parseLegacyRedirects,readLegacyRedirects} from '../relationship-redirects.js';
import {safeArticlePath,applyForwardLinkPlans,createForwardLinkEdit,parseForwardAllowlist,type ForwardLinkDependencies} from '../relationship-writer.js';

type SourceSelection = 'auto'|'random'|'sequential'|'explicit';
export interface LinkRunOptions {
    selection?:SourceSelection;
    limit:number;
    after?:string;
    items?:string[];
    dataLinks:boolean;
    communityLinks:boolean;
    fixture?:string;
    write:boolean;
    allowlist:string[];
    legacyPages?:number;
    full?:boolean;
    exhaustive?:boolean;
}
// Only report fixed input diagnostics; never print raw arguments or API errors.
class LinkOptionError extends Error {}

function sourceSelection(options:Pick<LinkRunOptions,'selection'|'after'|'items'>){
    const mode=options.selection??'auto';
    if(!['auto','random','sequential','explicit'].includes(mode))
        throw new LinkOptionError('Choose auto, random, sequential or explicit; All uses the batch workflow');
    const selection=mode==='auto'?(options.items?'explicit':options.after?'sequential':'random'):mode;
    if(selection==='explicit'?!options.items||!!options.after:
        selection==='sequential'?!!options.items:!!options.items||!!options.after)
        throw new LinkOptionError('Source selection conflicts with Items or After');
    return selection;
}

export function parseOptions(args:string[]):LinkRunOptions{
    const values=new Map<string,string>();
    for(const arg of args){
        if(arg==='--exhaustive'||arg==='--write'||arg==='--full'||arg==='--sample-fixture'){
            const key=arg.slice(2);
            if(values.has(key))throw new LinkOptionError('Repeated mode option');
            values.set(key,'true');
            continue;
        }
        const m=arg.match(/^--(selection|limit|after|items|data-links|community-links|fixture|allowlist|legacy-pages)=(.*)$/);
        if(!m||values.has(m[1])||(!m[2]&&m[1]!=='allowlist'))throw new LinkOptionError('Invalid or repeated link discovery option');
        values.set(m[1],m[2]);
    }
    const limitText=values.get('limit')??'5';
    if(!/^\d+$/.test(limitText)||Number(limitText)<1||Number(limitText)>25)throw new LinkOptionError('Limit must be 1–25');
    const limit=Number(limitText);
    const after=values.get('after');
    if(after&&!itemId(after))throw new LinkOptionError('Invalid after cursor');
    const items=values.get('items')?.split(',');
    if(items&&(after||items.length>limit||new Set(items).size!==items.length||items.some(id=>!itemId(id))))throw new LinkOptionError('Explicit sites must be unique QIDs within limit; cannot combine with after');
    const selection=(values.get('selection')??'auto') as SourceSelection;
    sourceSelection({selection,items,after});
    function flag(key:string){
        const v=values.get(key)??'true';
        if(!['true','false'].includes(v))throw new LinkOptionError(key+' must be true or false');
        return v==='true';
    }
    const dataLinks=flag('data-links'),communityLinks=flag('community-links');
    if(!dataLinks&&!communityLinks&&!values.has('legacy-pages'))throw new LinkOptionError('Select data links, community links or both');
    const write=values.has('write');
    const raw=values.get('allowlist')?.trim();
    const allowlist=raw?raw.split(',').map(key=>key.trim()):[];
    if(allowlist.length){
        try{parseForwardAllowlist(allowlist);}
        catch{throw new LinkOptionError('Allowlist must contain 1–5 unique Qsource:P55:Qtarget or Qsource:P79:Qtarget keys');}
        if(allowlist.some(key=>key.includes(':P55:')?!dataLinks:!communityLinks)){
            throw new LinkOptionError('Allowlist includes a disabled link category');
        }
    }
    if(write&&values.has('fixture'))throw new LinkOptionError('Fixture replay cannot write');
    const legacyText=values.get('legacy-pages');
    const legacyPages=legacyText===undefined?undefined:Number(legacyText);
    if(legacyText!==undefined&&(!/^\d+$/.test(legacyText)||!Number.isSafeInteger(legacyPages)||
        legacyPages!<1||legacyPages!>350||items?.length!==1||write||allowlist.length)){
        throw new LinkOptionError('Legacy depth requires 1–350 pages, one exact source QID and no write or allowlist');
    }
    // Only previous offline fixtures lack complete coverage metadata.
    // Never let a live run fall back to the old sampler.
    const sample=values.has('sample-fixture');
    if(sample&&(!values.has('fixture')||write||allowlist.length||legacyPages!==undefined||values.has('full'))){
        throw new LinkOptionError('Sample replay is only for older offline fixtures');
    }
    if(values.has('full')&&legacyPages!==undefined)throw new LinkOptionError('Choose either modern discovery or legacy review');
    const full=!sample&&legacyPages===undefined;
    const exhaustive=values.has('exhaustive');
    if(exhaustive&&!full)throw new LinkOptionError('Exhaustive mode requires modern discovery');
    return {selection,exhaustive,limit,after,items,dataLinks,communityLinks,fixture:values.get('fixture'),write,allowlist,legacyPages,full};
}

interface Fixture {
    registry:World[];
    claims:RegistryEntity[];
    captures:Record<string,CaptureResult>;
    schema?:RelationshipSchema;
    redirectResponse?:unknown;
    legacyCaptures?:Record<string,LegacyDepthCapture>;
}
export interface LinkRunDependencies {
    registry:()=>Promise<World[]>;
    capture:(site:RegistrySite,sites:RegistrySite[])=>Promise<CaptureResult>;
    legacyCapture?:(site:RegistrySite,pages:number)=>Promise<LegacyDepthCapture>;
    fullCapture?:(site:RegistrySite,sites:RegistrySite[])=>Promise<CaptureResult>;
    claims:(ids:string[])=>Promise<RegistryEntity[]>;
    redirects?:(ids:string[],world:World[])=>Promise<ReadonlyMap<string,string>>;
    schema?:RelationshipSchema;
    refreshAfterCapture?:boolean;
    chooseRandom?:(max:number)=>number;
}
const key=(s:LinkSite)=>s.id+'|'+new URL(s.baseUrl).origin;
export async function runLinkDiscovery(options:LinkRunOptions,deps:LinkRunDependencies){
    const legacyMode=options.legacyPages!==undefined;
    const fullMode=!legacyMode&&options.full!==false;
    if(fullMode&&!deps.fullCapture)throw Error('Full discovery requires a paginated collector');
    if(options.write&&(!fullMode||options.fixture))throw Error('Writes require full live scans');
    if(!fullMode&&!legacyMode&&!options.fixture)throw Error('Sampling is restricted to offline fixtures');
    if(legacyMode&&(!Number.isSafeInteger(options.legacyPages)||options.legacyPages!<1||options.legacyPages!>350||
        options.items?.length!==1||options.after||options.write||options.allowlist.length||!deps.legacyCapture)){
        throw Error('Legacy depth requires a single explicit source and no write');
    }
    const world=await deps.registry();
    const {online,targets,held}=registrySites(world);
    const sources=new Map(online.map(site=>[site.id,site]));
    const destinations=fullMode?targets:online;
    const byId=new Map(destinations.map(site=>[site.id,site]));
    const selectionMode=sourceSelection(options);
    const selected=selectionMode==='explicit'?options.items!:selectionMode==='random'?
        randomSourceIds(online.map(s=>s.id),options.limit,deps.chooseRandom):
        online.filter(s=>!options.after||Number(s.id.slice(1))>Number(options.after.slice(1))).slice(0,options.limit).map(s=>s.id);
    const captureRows:{id:string;status:string;limitations:string[];checked?:string;observations?:unknown;selection?:unknown;manifestReview?:CaptureResult['manifestReview'];formatterBackfill?:CaptureResult['formatterBackfill'];legacyDepth?:ReturnType<typeof summarizeLegacyDepth>;fullCoverage?:CaptureResult['fullCoverage']}[]=[];
    const successes:CaptureResult[]=[];
    for(const id of selected){
        const source=sources.get(id);
        if(!source){captureRows.push({id,status:'held',limitations:['not an unambiguous online HTTPS registry site']});continue;}
        try{
            if(legacyMode){
                const legacy=await deps.legacyCapture!(source,options.legacyPages!);
                if(legacy.source!==source.id||legacy.event.pages>options.legacyPages!)throw Error('captured source identity mismatch');
                const legacyDepth=summarizeLegacyDepth(legacy,world);
                const anyPages=legacy.standalone.pages+legacy.event.pages>0;
                captureRows.push({id,status:anyPages?'sampled':'held',
                    limitations:['legacy hostname-only acquisition; no modern capture or target verification'],legacyDepth});
                continue;
            }
            const captured=fullMode?await deps.fullCapture!(source,destinations):await deps.capture(source,online);
            if(fullMode&&!captured.fullCoverage)throw Error('Full discovery requires full capture evidence');
            if(key(captured.source)!==key({id,baseUrl:source.baseUrl})||!captured.source.siteinfo){
                throw Error('captured source identity mismatch');
            }
            // Registry identity is required even in replay mode. Target
            // confirmations from any other, unknown or ambiguous root don't
            // become positive relationship candidates.
            if(captured.targets.some(target=>!byId.has(target.id)||key(target)!==key(byId.get(target.id)!)||(!target.siteinfo&&!(fullMode&&target.registryOnly)))){
                throw Error('captured target identity mismatch');
            }
            successes.push(captured);
            captureRows.push({id,status:captured.complete?'observed':fullMode?'incomplete':'sampled',limitations:captured.limitations,checked:captured.checked,manifestReview:captured.manifestReview,formatterBackfill:captured.formatterBackfill,fullCoverage:captured.fullCoverage});
        }catch(error){
            // Captured external data and request errors are not printed as
            // raw arbitrary exception objects. The safe collector reports phase.
            captureRows.push({id,status:'held',limitations:[error instanceof Error&&/^(?:API HTTP \d+|API request or response validation failed|siteinfo identity or namespace mismatch|incomplete property enumeration|captured source identity mismatch|captured target identity mismatch|HTTP 429: pausing this hosting service for this run|throttled: further requests to this hosting service paused|source deadline reached|full scan deadline reached)$/.test(error.message)?error.message:'capture failed or incomplete']});
        }
    }

    const candidates:ReturnType<typeof selectLinkCandidates>['candidates']=[];
    const schemeTotals={deduplicatedRows:0,duplicateGroups:0,verifiedAlternateGroups:0,unverifiedAlternateRows:0,advertisedHttpRows:0};
    const legacyTotals={knownHostPairs:0,eventMatchedPairs:0,standaloneMatchedPairs:0,syncMatchedPairs:0,legacyMatchedPairs:0,legacyPairsWithModernEvidence:0,legacyPairsWithoutModernEvidence:0,legacyPairsWithSelectedType:0};
    // Public Actions artifacts must not publish scraped URLs, query strings,
    // arbitrary page text, formatter templates or raw API responses.
    const safeStatement=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9$#-]+$/.test(value)?value:undefined;
    const safeSupport=(support:ReturnType<typeof selectLinkCandidates>['candidates'][number]['support'][number],sourceId:string)=>{
        const site=successes.find(c=>c.source.id===sourceId)?.source;
        const prop=support.definitionProperty;
        const definition=prop&&/^P[1-9]\d*$/.test(prop)?site?.entities?.[prop]:undefined;
        const definitionRevision=definition&&definition.id===prop&&definition.type==='property'&&
            typeof definition.lastrevid==='number'&&Number.isSafeInteger(definition.lastrevid)&&definition.lastrevid>0?
            definition.lastrevid:undefined;
        const matches=site?.pageSources?.filter(page=>
            page.pageid===support.sourcePageId&&page.ns===support.sourceNamespace&&
            page.title.replace(/_/g,' ')===support.sourceTitle.replace(/_/g,' '))??[];
        return {
            rowIndex:support.rowIndex,sourceEntity:support.sourceEntity,sourcePageId:support.sourcePageId,sourceNamespace:support.sourceNamespace,
            sourceRevision:support.sourceRevision??(matches.length===1?matches[0].revision:undefined),targetEntity:support.targetEntity,targetRoute:support.targetRoute,
            definitionRevision,methods:support.methods,statements:support.statements.map(s=>({...s,statement:safeStatement(s.statement)})),
        };
    };
    const safeCandidate=(candidate:ReturnType<typeof selectLinkCandidates>['candidates'][number])=>({
        type:candidate.type,source:candidate.source,target:candidate.target,support:candidate.support.map(s=>safeSupport(s,candidate.source)),
    });
    for(const c of successes){
        const audit=auditWikiLinks({sites:[{...c.source,scan:true},...c.targets.map(t=>({...t,scan:false}))]},fullMode?'site':'entity');
        const selection=selectLinkCandidates(audit,{dataLinks:options.dataLinks,communityLinks:options.communityLinks,holdPartialStarter:true,filterReportedMainPage:true});
        const row=captureRows.find(r=>r.id===c.source.id)!;
        const legacyReview=reviewLegacyLinks(c.source,world,audit,selection,new Set(c.targets.map(t=>t.id)),c.limitations);
        for(const key of Object.keys(schemeTotals) as (keyof typeof schemeTotals)[])schemeTotals[key]+=audit.schemeReview.summary[key];
        for(const key of Object.keys(legacyTotals) as (keyof typeof legacyTotals)[])legacyTotals[key]+=legacyReview.summary[key];
        row.observations={
            source:{id:c.source.id,baseUrl:new URL(c.source.baseUrl).origin},
            summary:audit.summary,relationships:audit.relationships,
            legacyReview,
            schemeReview:audit.schemeReview,
            reviews:audit.reviews.map(r=>({sourceSite:r.sourceSite,property:r.property,statement:safeStatement(r.statement),reason:r.reason})),
            // Canonical registry identity + API entity/page and statement
            // identifiers provide evidence without republishing arbitrary URLs.
            registeredEvidence:audit.links.flatMap((r,index)=>r.target.site&&byId.has(r.target.site)?[{
                rowIndex:index,sourceSite:r.sourceSite,
                sourcePage:{ns:r.source.ns,pageid:r.source.pageid,entity:r.source.entity,revision:r.source.revision},
                targetSite:r.target.site,targetBase:byId.get(r.target.site)!.baseUrl,targetEntity:r.target.entity,
                targetRoute:r.target.kind,targetExistence:r.target.existence,targetEvidence:r.targetEvidence,structuralEvidence:r.structuralEvidence,
                evidence:r.evidence.map(e=>({method:e.method,slot:e.slot,property:e.property,statement:safeStatement(e.statement),path:e.path,rank:e.rank})),
            }]:[]),
            sourceRevisions:c.source.pageSources?.map(({ns,pageid,revision})=>({ns,pageid,revision}))??[],
        };
        row.selection={
            modes:selection.modes,rawAvailable:selection.rawAvailable,available:selection.available,
            included:selection.included,excluded:selection.excluded,disabled:selection.disabled,
            starterFilter:{...selection.starterFilter,suppressedCommunitySupport:selection.starterFilter.suppressedCommunitySupport.map(({rowIndex,source,target,reason})=>({rowIndex,source,target,reason}))},
            reviewOnlyReasons:selection.reviewOnlyReasons,nonPromotedEvidence:selection.nonPromotedEvidence,
            candidates:selection.candidates.map(safeCandidate),
        };
        candidates.push(...selection.candidates);
    }

    const ids=[...new Set(candidates.flatMap(c=>[c.source,c.target]))];
    const planningLimitations:string[]=[];
    let claims:RegistryEntity[]=[];
    try{claims=ids.length?await deps.claims(ids):[];}
    catch(error){
        if(!fullMode)throw error;
        planningLimitations.push('Registry relationship claim lookup failed; positive observations retained but current claim actions require review');
    }
    let planningWorld=world;
    if(deps.refreshAfterCapture){
        try{planningWorld=await deps.registry();}
        catch{planningLimitations.push('Registry refresh after scan failed; no writes');}
    }
    const freshRegistry=registrySites(planningWorld);
    const refreshed=new Map(freshRegistry.targets.map(s=>[s.id,s]));
    const freshSources=new Set(freshRegistry.online.map(s=>s.id));
    const current=claims.filter(c=>{
        const before=byId.get(c.id),after=refreshed.get(c.id);
        return before&&after&&before.baseUrl===after.baseUrl&&before.cloudPacing===after.cloudPacing&&after.lastrevid===c.lastrevid;
    });
    // A changed target holds only that pair. A changed source must not
    // authorize any additions, even when it remains a valid destination.
    const currentIds=new Set(current.map(c=>c.id));
    const legacyIds=legacyRelationshipIds(current,planningWorld,deps.schema?.communityProperty);
    let redirects:ReadonlyMap<string,string>=new Map();
    try{
        if(legacyIds.length&&deps.redirects)redirects=await deps.redirects(legacyIds.slice(0,100),planningWorld);
    }catch(error){
        if(!fullMode)throw error;
        planningLimitations.push('Legacy redirect lookup failed; unresolved existing targets require review');
    }
    const proposals=planRelationships(candidates,current,{schema:deps.schema,registryIds:new Set(planningWorld.map(entity=>entity.id)),redirects});
    const sourceEvidence=new Map(successes.map(c=>{
        const general=obj(obj(c.source.siteinfo?.query).general);
        const root=new URL(c.source.baseUrl).origin;
        const script=general.scriptpath;
        // Verified same-origin script path from siteinfo, never arbitrary URLs.
        const sourceApi=typeof script==='string'&&/^(?:\/[A-Za-z0-9_-]+)*$/.test(script.replace(/\/$/,''))?
            root+script.replace(/\/$/,'')+'/api.php':undefined;
        return [c.source.id,{sourceApi,articlePath:safeArticlePath(general.articlepath),retrieved:c.checked}];
    }));
    const nextAfter=selectionMode!=='sequential'?undefined:selected.at(-1)??options.after;
    const remaining=selectionMode!=='sequential'?undefined:online.filter(site=>!nextAfter||Number(site.id.slice(1))>Number(nextAfter.slice(1))).length;
    // Incomplete scans are informative, never a basis for editing. The
    // writer checks this exact list again, even for a manually typed key.
    const finished=new Set(captureRows.filter(row=>row.status==='observed').map(row=>row.id));
    const staleEndpoints=ids.filter(id=>!currentIds.has(id)||(finished.has(id)&&!freshSources.has(id)));
    const eligibleAllowlistKeys=!fullMode||planningLimitations.length?[]:proposals
        .filter(p=>finished.has(p.source)&&freshSources.has(p.source))
        .flatMap(p=>Object.values(p.forward).flatMap(direction=>
            direction?.action==='add-claim'?[p.source+':'+direction.property+':'+p.target]:[]));
    // The batch should retry stale pairs, not abandon unrelated additions.
    if(deps.refreshAfterCapture&&staleEndpoints.length)
        planningLimitations.push('Changed or missing endpoints held: '+staleEndpoints.join(', '));
    const changed=claims.filter(c=>byId.get(c.id)?.lastrevid!==c.lastrevid).map(c=>c.id);
    return {
        mode:legacyMode?'legacy-only-read-only':fullMode?'full-read-only':'read-only',
        recordedLinks:compareRecordedLinks(world, legacyMode ? [] : selected,
            captureRows.filter(row => row.status==='held').map(row => row.id), proposals),
        schema:deps.schema??{dataProperty:'P55'},
        scope:legacyMode?'legacy hostname-only observations; no modern relationship plan or writes':fullMode?'site links via registered roots and recognised routes, not destination existence; fully paginated in the selected entity/HTTP(S) scope; incomplete sources are report-only; never infer removals':'positive sampled evidence only; no deletion, negative inference or live write',
        options:{selection:selectionMode,exhaustive:options.exhaustive,limit:options.limit,after:options.after,items:options.items,dataLinks:options.dataLinks,communityLinks:options.communityLinks,allowlist:options.allowlist,legacyPages:options.legacyPages,full:options.full===true},
        registry:{eligible:online.length,held},
        selected,nextAfter,remaining,
        revisit: captureRows.filter(row=>row.status!=='observed').map(row=>row.id),
        completed: captureRows.filter(row=>row.status==='observed').map(row=>row.id),
        sampled: captureRows.filter(row=>row.status==='sampled').map(row=>row.id),
        incomplete: captureRows.filter(row=>row.status==='incomplete').map(row=>row.id),
        held: captureRows.filter(row=>row.status==='held').map(row=>row.id),
        changedRegistryItems:changed,
        ...(planningLimitations.length&&{planningLimitations}),
        eligibleAllowlistKeys,
        legacyRedirects:{verified:[...redirects].map(([from,to])=>({from,to})),unresolved:legacyIds.filter(id=>!redirects.has(id))},
        evidence:captureRows,
        proposals:proposals.map(p=>({...p,sourceRoot:byId.get(p.source)?.baseUrl,targetRoot:byId.get(p.target)?.baseUrl,...sourceEvidence.get(p.source),evidence:p.evidence.map(e=>({...safeSupport(e,p.source),type:e.type}))})),
        summary:{legacyReview:legacyTotals,schemeReview:schemeTotals,plannedPairs:proposals.length,dataPairs:proposals.filter(p=>p.types.includes('data')).length,
            communityPairs:proposals.filter(p=>p.types.includes('community')).length,
            both:proposals.filter(p=>p.types.length===2).length,
            proposedData:proposals.filter(p=>p.forward.data?.action==='add-claim').length,
            proposedCommunity:proposals.filter(p=>p.forward.community?.action==='add-claim').length,
            existingData:proposals.filter(p=>['existing-claim','existing-via-redirect'].includes(p.forward.data?.action??'')).length,
            existingCommunity:proposals.filter(p=>['existing-claim','existing-via-redirect'].includes(p.forward.community?.action??'')).length,
            existingGenericInverse:proposals.filter(p=>['existing-claim','existing-via-redirect'].includes(p.inverse.action)).length,
            heldMissingInverse:proposals.filter(p=>p.inverse.action==='held-missing-inverse').length,
            legacyP55Review:proposals.filter(p=>p.legacyP55).length,
            existingViaRedirect:proposals.reduce((n,p)=>n+Number(p.forward.data?.action==='existing-via-redirect')+Number(p.forward.community?.action==='existing-via-redirect')+Number(p.inverse.action==='existing-via-redirect'),0),
            review:proposals.filter(p=>p.forward.data?.action==='review'||p.forward.community?.action==='review'||p.inverse.action==='review'||p.legacyP55).length},
    };
}

// The community property is configured here after the registry schema is
// confirmed; historical replay can deliberately leave it unbound.
const confirmedSchema:RelationshipSchema={dataProperty:'P55',communityProperty:'P79'};

export async function verifyRelationshipSchema(get:typeof fetch,schema=confirmedSchema):Promise<RelationshipSchema>{
    const url=new URL('https://wikibase.world/w/api.php');
    const expected=[
        [schema.dataProperty,'links to Wikibase via statements'],
        ...(schema.communityProperty?[[schema.communityProperty,'links to Wikibase via wiki pages']]:[]),
    ];
    url.search=new URLSearchParams({
        action:'wbgetentities',ids:expected.map(([id])=>id).join('|'),
        props:'info|datatype|labels',languages:'en',redirects:'no',format:'json',formatversion:'2',
    }).toString();
    const response=await get(url,{redirect:'error'});
    if(response.status!==200)throw Error('Relationship property schema lookup failed');
    const payload=obj(await response.json());
    if(payload.error||payload.warnings)throw Error('Relationship property schema lookup failed');
    const entities=obj(payload.entities);
    for(const [id,label] of expected){
        const e=obj(entities[id]);
        const english=obj(obj(e.labels).en).value;
        if(e.id!==id||e.type!=='property'||e.redirects||Object.hasOwn(e,'missing')||
            typeof english!=='string'||english.trim().toLowerCase()!==label.toLowerCase()||e.datatype!=='wikibase-item'){
            throw Error('Relationship property schema does not match confirmed IDs');
        }
    }
    return schema;
}

export async function readRelationshipClaims(ids:string[],get:typeof fetch,skipUnavailable=false):Promise<RegistryEntity[]>{
    const rows:RegistryEntity[]=[];
    for(let i=0;i<ids.length;i+=50){
        const batch=ids.slice(i,i+50);
        const url=new URL('https://wikibase.world/w/api.php');
        url.search=new URLSearchParams({action:'wbgetentities',ids:batch.join('|'),props:'info|claims|labels',languages:'en|mul',redirects:'no',format:'json',formatversion:'2'}).toString();
        const response=await get(url,{headers:{'User-Agent':'WikibaseWorld-Addbot-LinkDiscovery/1.0 (https://github.com/addshore/wikibase.world)'},redirect:'error'});
        if(response.status!==200)throw Error('Registry relationship lookup failed');
        const data=obj(await response.json());
        if(data.error||data.warnings)throw Error('Registry relationship lookup failed');
        for(const id of batch){
            const e=obj(obj(data.entities)[id]);
            if(e.id!==id||e.type!=='item'||Object.hasOwn(e,'missing')||e.redirects||!Number.isSafeInteger(e.lastrevid)||!e.claims||typeof e.claims!=='object'||(Array.isArray(e.claims)&&e.claims.length!==0)){
                if(skipUnavailable)continue;
                throw Error('Incomplete registry relationship lookup');
            }
            const label=obj(obj(e.labels).en).value??obj(obj(e.labels).mul).value;
            rows.push({id,lastrevid:Number(e.lastrevid),claims:obj(e.claims),...(typeof label==='string'&&{label})});
        }
    }
    return rows;
}

/**
 * One complete registry snapshot, followed by bounded recentchanges guard
 * refreshes before each selected edit. Starting the cursor before the
 * initial read covers concurrent additions/renames over the capture period.
 * Each refresh re-reads changed entities only and retains old identity
 * blockers for tombstones. The writer also reads exact endpoints freshly.
 */
export function createGuardedLinkRegistry(
    load:()=>Promise<World[]>,
    guard:{begin:()=>Promise<unknown>;refresh:(world:World[],confirmed:ReadonlyMap<string,number>)=>Promise<{world:World[]}>},refreshInitial=false,
){
    let snapshot:World[]|undefined;
    return async()=>{
        if(!snapshot){
            await guard.begin();
            snapshot=await load();
            if(refreshInitial)snapshot=(await guard.refresh(snapshot,new Map())).world;
        }else{
            // Conservatively re-read recent changes, including our own writes.
            snapshot=(await guard.refresh(snapshot,new Map())).world;
        }
        return snapshot;
    };
}

export async function liveLinkDependencies(options:LinkRunOptions,
    sharedSnapshot?:{started:number;world:World[]},runDeadline?:number){
        // No credentials are accessed/used during a dry run. Write mode
        // is opt-in; an optional allowlist can only narrow the eligible set.
        const edit=options.write?createForwardLinkEdit(process.env.TARGET_WIKIBASE_USERNAME??'',process.env.TARGET_WIKIBASE_PASSWORD??''):undefined;
        const get=createCloudRegistryFetch({origin:'https://wikibase.world',fetch:(url,init)=>fetch(url,{...init,redirect:'error'})})('initial');
        const freshGet:typeof fetch=(url,init)=>{
            const headers=new Headers(init?.headers);
            headers.set('Cache-Control','no-cache');
            return get(url,{...init,headers,cache:'no-store'});
        };
        const deadline=options.full?runDeadline??(Date.now()+fullRunBudgetMs):undefined;
        const ask=createRelationshipTransport(undefined,undefined,deadline,sharedSnapshot?2:1);
        // Only a deliberate single-QID retry can use the full run budget.
        const sourceLimit=sharedSnapshot?batchSourceBudgetMs:options.items?.length===1?fullRunBudgetMs:batchSourceBudgetMs;
        const schema=options.legacyPages===undefined?await verifyRelationshipSchema(freshGet):confirmedSchema;
        const readLinkRegistry = () => readWorld(options.write ? freshGet : get,{includeRecordedLinks:true});
        const guard=createRegistryGuard(freshGet);
        const registry=sharedSnapshot?createGuardedLinkRegistry(async()=>sharedSnapshot.world,{
            begin:async()=>{await guard.begin(sharedSnapshot.started);},
            refresh:guard.refresh,
        },true):options.write?createGuardedLinkRegistry(readLinkRegistry,guard):readLinkRegistry;
        const claims=(ids:string[])=>readRelationshipClaims(ids,freshGet,true);
        const redirects=(ids:string[],world:World[])=>readLegacyRedirects(ids,world,freshGet);
        const dependencies:LinkRunDependencies={schema,registry,claims,redirects,refreshAfterCapture:!!sharedSnapshot,
            legacyCapture:(source,pages)=>captureLegacyDepth(source,ask,pages),
            fullCapture:(source,sites)=>captureFullRelationshipSource(source,sites,ask,options,sourceLimit,deadline),
            capture:async()=>{throw Error('Live sampling disabled');}};
        const writeDependencies:ForwardLinkDependencies|undefined=edit?{registry,claims:ids=>readRelationshipClaims(ids,freshGet,true),redirects,edit,pause:()=>new Promise(resolve=>setTimeout(resolve,1000))}:undefined;
        return {dependencies,writeDependencies};
}

export async function runRelationshipCli(args:string[]){
    const options=parseOptions(args);
    let dependencies:LinkRunDependencies;
    let writeDependencies:ForwardLinkDependencies|undefined;
    if(options.fixture){
        const fixture=JSON.parse(await readFile(options.fixture,'utf8')) as Fixture;
        dependencies={registry:async()=>fixture.registry,claims:async ids=>fixture.claims.filter(c=>ids.includes(c.id)),
            capture:async site=>{const c=fixture.captures[site.id];if(!c)throw Error('capture unavailable');return c;},schema:fixture.schema,
            legacyCapture:async site=>{const c=fixture.legacyCaptures?.[site.id];if(!c)throw Error('capture unavailable');return c;},
            fullCapture:async site=>{const c=fixture.captures[site.id];if(!c?.fullCoverage)throw Error('full capture unavailable');return c;},
            redirects:async(ids,world)=>parseLegacyRedirects(ids,fixture.redirectResponse,world)};
    }else{
        ({dependencies,writeDependencies}=await liveLinkDependencies(options));
    }
    const report=await runLinkDiscovery(options,dependencies);
    const writes=writeDependencies?await applyForwardLinkPlans(report,options.allowlist,writeDependencies):undefined;
    const delivery={...report,...(writes&&{mode:'write-verified-forward-additions',writes})};
    console.log(JSON.stringify(delivery,null,2));
    console.error(JSON.stringify({selected:report.selected,nextAfter:report.nextAfter,remaining:report.remaining,revisit:report.revisit,...report.summary,
        ...(writes&&{attemptedEdits:writes.attemptedEdits,verifiedEdits:writes.verifiedEdits,attempted:writes.attempted,written:writes.written,writeHeld:writes.held,writeFailed:writes.failed})}));
    // An empty cursor is a normal end of range. A nonempty full run that
    // didn't finish a single wiki (including a mix of held and incomplete)
    // must not look like a successful no-op. Still emit the report above.
    const noProgress=report.selected.length>0 && (options.full
        ? report.completed.length===0 : report.held.length===report.selected.length);
    if(noProgress)console.error('No selected wiki finished scanning; see the revisit list.');
    if(noProgress||writes?.failed||writes?.stopped)process.exitCode=1;
    return delivery;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
    runRelationshipCli(process.argv.slice(2)).catch(error=>{
        const safe=error instanceof LinkOptionError?'Link discovery stopped: '+error.message:safeImportError(error);
        console.error(safe==='Metadata import failed: invalid data or unexpected error'?'Link discovery stopped: invalid options, registry data or capture response':safe);
        process.exitCode=1;
    });
}
