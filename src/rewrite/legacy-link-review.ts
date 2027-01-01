import { arr, itemId, obj, registrySites } from './relationship-plan.js';
import type { LinkSite, auditWikiLinks } from './link-audit.js';
import type { selectLinkCandidates } from './link-candidates.js';
import type { World } from './sources/metadata-registry.js';

const ignoredEventHosts=new Set(['www.wikidata.org','wikibase.world','wikibase-registry.wmflabs.org','commons.wikimedia.org']);
const skippedEventSources=new Set(['Q3','Q58']);
function bestValues(claims:unknown) {
    const rows=arr(claims);
    const preferred=rows.filter(c=>obj(c).rank==='preferred');
    return (preferred.length?preferred:rows.filter(c=>obj(c).rank==='normal')).flatMap(c=>{
        const snak=obj(obj(c).mainsnak);
        return snak.snaktype==='value'?[obj(snak.datavalue).value]:[];
    });
}
function host(raw:unknown,protocolRelative=false) {
    if(typeof raw!=='string')return undefined;
    try {return new URL(protocolRelative&&raw.startsWith('//')?'https:'+raw:raw).hostname||undefined;}
    catch {return undefined;}
}

/**
 * Pure comparison with legacy hostname-level discovery, using the same
 * captured rendered rows. Not an exhaustive replay of the old queries:
 * the event job polled HTTPS ns 120|122 up to 350*500 rows; the standalone
 * tidy script requested one page of 500 without namespace/protocol filters.
 * We do not emulate its unsafe first-match selection when hosts collide.
 * This report must never supply candidates to the writer.
 */
export function reviewLegacyLinks(
    source:LinkSite, world:World[], audit:ReturnType<typeof auditWikiLinks>,
    selection:ReturnType<typeof selectLinkCandidates>, capturedTargetIds:ReadonlySet<string>,
    limitations:string[],
) {
    const byHost=new Map<string,Map<string,boolean>>();
    for(const row of world){
        if(!itemId(row.id)||!bestValues(row.claims.P3).some(v=>obj(v).id==='Q10'))continue;
        const oldEligible=!bestValues(row.claims.P13).some(v=>['Q57','Q72'].includes(String(obj(v).id)));
        for(const h of bestValues(row.claims.P1).map(v=>host(v)).filter((v):v is string=>!!v)){
            const ids=byHost.get(h)??new Map<string,boolean>();
            ids.set(row.id,oldEligible);
            byHost.set(h,ids);
        }
    }
    const online=new Set(registrySites(world).online.map(e=>e.id));
    const sourceHost=host(source.baseUrl);
    const oldSourceEligible=!!sourceHost&&byHost.get(sourceHost)?.get(source.id)===true;
    type Row={source:string;target:string;oldEventRows:number;oldStandaloneRows:number;oldSyncRows:number;knownHostRows:number;
        modernEvidenceRows:number;modernSelectedTypes:string[];reasons:string[]};
    const grouped=new Map<string,Row>();
    const reason=(row:Row,message:string)=>{if(!row.reasons.includes(message))row.reasons.push(message);};
    for(const link of source.rendered??[]){
        const h=host(link.url,true);
        if(!h)continue;
        const matches=byHost.get(h);
        if(!matches)continue;
        const oldTargets=[...matches].filter(([,eligible])=>eligible);
        for(const [target,oldEligible] of matches){
            const row=grouped.get(target)??{source:source.id,target,oldEventRows:0,oldStandaloneRows:0,oldSyncRows:0,knownHostRows:0,
                modernEvidenceRows:0,modernSelectedTypes:[],reasons:[]};
            row.knownHostRows++;
            // sync:wikis ports the event fetch query but its planner loops
            // over all known sites, not just the first hostname match, and
            // does not filter target statuses. Preserve that as review-only.
            if(target!==source.id&&[120,122].includes(link.ns)&&
                (/^https:\/\//i.test(link.url)||link.url.startsWith('//'))&&
                !ignoredEventHosts.has(h)&&!ignoredEventHosts.has(sourceHost!)&&!skippedEventSources.has(source.id)) {
                row.oldSyncRows++;
            }
            const unambiguousOld=oldTargets.length===1&&oldEligible;
            if(target===source.id)reason(row,'self-link');
            else if(!oldSourceEligible||!oldEligible)reason(row,'not-in-old-active-registry');
            else if(!unambiguousOld)reason(row,'ambiguous-legacy-host; no arbitrary first match');
            else{
                if(host(link.url,false)===h)row.oldStandaloneRows++;
                else reason(row,'protocol-relative URL not parsed by standalone legacy script');
                if(![120,122].includes(link.ns))reason(row,'outside-old-event-hardcoded-namespaces');
                else if(!/^https:\/\//i.test(link.url)&&!link.url.startsWith('//'))reason(row,'outside-old-event-HTTPS-query');
                else if(ignoredEventHosts.has(h)||ignoredEventHosts.has(sourceHost!)||skippedEventSources.has(source.id))reason(row,'ignored-by-old-event-host-or-source-policy');
                else row.oldEventRows++;
            }
            grouped.set(target,row);
        }
    }
    for(const row of grouped.values()){
        row.modernEvidenceRows=audit.links.filter(r=>r.target.site===row.target&&r.sourceSite===source.id).length;
        row.modernSelectedTypes=selection.candidates.filter(c=>c.source===source.id&&c.target===row.target).map(c=>c.type).sort();
        if(row.target!==source.id&&!online.has(row.target))reason(row,'target-not-modern-unambiguous-online-root');
        else if(row.target!==source.id&&!capturedTargetIds.has(row.target))reason(row,'target-profile-not-captured');
        if(row.modernEvidenceRows===0)reason(row,'no-modern-route-evidence-in-sample');
        else if(!row.modernSelectedTypes.length){
            const suppressed=selection.starterFilter.suppressedCommunitySupport.some(r=>r.source===source.id&&r.target===row.target);
            if(suppressed)reason(row,'starter-or-main-page-evidence-held');
            if(selection.disabled.data||selection.disabled.community)reason(row,'selection-mode-may-disable-type');
            reason(row,'observed-not-eligible-positive-data-or-community-link');
        }
        row.reasons.sort();
    }
    const rows=[...grouped.values()].sort((a,b)=>Number(a.target.slice(1))-Number(b.target.slice(1)));
    const old=rows.filter(r=>r.oldEventRows||r.oldStandaloneRows||r.oldSyncRows);
    const missing=old.filter(r=>!r.modernEvidenceRows);
    return {
        scope:'same captured rows only; review-only; not a census or a write plan',
        limits:{
            oldEvent:'HTTPS, hardcoded namespaces 120|122, up to 175000 rows',
            oldStandalone:'one unfiltered exturlusage page of up to 500 rows; captured intersection only',
            oldSync:'sync:wikis same 175000-row query, all known targets matching hostname; not a true identity match',
            modern:'bounded HTTPS main and entity namespace sample, not complete legacy scan',
            incomplete:true,
            renderedCapped:limitations.some(s=>s==='rendered HTTPS link enumeration capped'),
            targetProfilesCapped:limitations.some(s=>s==='candidate target site budget reached'),
        },
        summary:{
            knownHostPairs:rows.length,eventMatchedPairs:rows.filter(r=>r.oldEventRows).length,
            standaloneMatchedPairs:rows.filter(r=>r.oldStandaloneRows).length,syncMatchedPairs:rows.filter(r=>r.oldSyncRows).length,legacyMatchedPairs:old.length,
            legacyPairsWithModernEvidence:old.length-missing.length,legacyPairsWithoutModernEvidence:missing.length,
            legacyPairsWithSelectedType:old.filter(r=>r.modernSelectedTypes.length).length,
        },
        rows,
    };
}

/** Distinct legacy scans are provenance-aware: no inference about which
 * query contained a host, and no raw URLs or unregistered hostnames escape.
 * These observations are never considered modern data/community candidates.
 */
export function summarizeLegacyDepth(
    captured:import('./relationship-capture.js').LegacyDepthCapture,world:World[],
){
    const source=captured.source;
    const oldActive=new Map<string,Set<string>>(),all=new Map<string,Set<string>>();
    for(const row of world){
        if(!itemId(row.id)||!bestValues(row.claims.P3).some(v=>obj(v).id==='Q10'))continue;
        const eligible=!bestValues(row.claims.P13).some(v=>['Q57','Q72'].includes(String(obj(v).id)));
        for(const h of bestValues(row.claims.P1).map(v=>host(v)).filter((v):v is string=>!!v)){
            const ids=all.get(h)??new Set<string>();
            ids.add(row.id);all.set(h,ids);
            if(eligible){const current=oldActive.get(h)??new Set<string>();current.add(row.id);oldActive.set(h,current);}
        }
    }
    const online=registrySites(world).online;
    const modernOnline=new Set(online.map(e=>e.id));
    const sourceSite=online.find(e=>e.id===source);
    const sourceHost=sourceSite?host(sourceSite.baseUrl):undefined;
    const sourceSkipped=skippedEventSources.has(source)||!!sourceHost&&ignoredEventHosts.has(sourceHost);
    const validStatuses=new Set(['complete','capped','failed','throttled','not-attempted']);
    const validReasons=new Set(['page-limit','time-limit','invalid-response','request-failed','http-429']);
    function summarize(scan:import('./relationship-capture.js').LegacyScan,kind:'standalone'|'event'){
        if(!scan||!validStatuses.has(scan.status)||!Number.isSafeInteger(scan.pages)||scan.pages<0||
            scan.pages>(kind==='standalone'?1:350)||!Number.isSafeInteger(scan.rows)||scan.rows<0||scan.rows>scan.pages*500||
            !Number.isSafeInteger(scan.invalidRows)||scan.invalidRows<0||scan.invalidRows>scan.rows||
            !Array.isArray(scan.hosts)||scan.hosts.some(pair=>!Array.isArray(pair)||pair.length!==2||
                typeof pair[0]!=='string'||!pair[0]||pair[0].length>253||!Number.isSafeInteger(pair[1])||pair[1]<1)||
            new Set(scan.hosts.map(pair=>pair[0])).size!==scan.hosts.length||
            scan.hosts.reduce((sum,[,n])=>sum+n,scan.invalidRows)!==scan.rows){
            throw Error('Invalid legacy scan capture');
        }
        const pairs=new Map<string,{target:string;rows:number;legacyMatch:boolean;syncMatch:boolean;reasons:Set<string>}>();
        for(const [h,count] of scan.hosts){
            const active=oldActive.get(h),possible=all.get(h);
            for(const target of possible??[]){
                const p=pairs.get(target)??{target,rows:0,legacyMatch:false,syncMatch:false,reasons:new Set<string>()};
                p.rows+=count;
                if(target===source)p.reasons.add('self-link');
                else{
                    const allowed=kind==='standalone'||(!sourceSkipped&&!ignoredEventHosts.has(h));
                    if(!allowed)p.reasons.add('ignored-by-old-event-host-or-source-policy');
                    if(!active?.has(target))p.reasons.add('not-in-old-active-registry');
                    else if(active.size!==1)p.reasons.add('ambiguous-legacy-host; no arbitrary first match');
                    else if(allowed)p.legacyMatch=true;
                    if(kind==='event'&&allowed)p.syncMatch=true;
                    if(!modernOnline.has(target))p.reasons.add('target-not-modern-unambiguous-online-root');
                    p.reasons.add('hostname-only; no route or entity verification');
                }
                pairs.set(target,p);
            }
        }
        const rows=[...pairs.values()].sort((a,b)=>Number(a.target.slice(1))-Number(b.target.slice(1))).map(p=>({...p,reasons:[...p.reasons].sort()}));
        return {
            status:scan.status,pages:scan.pages,rowsScanned:scan.rows,invalidRows:scan.invalidRows,
            ...(scan.reason&&validReasons.has(scan.reason)&&{reason:scan.reason}),
            distinctHostCount:scan.hosts.length,knownTargetPairs:rows.length,
            legacyMatchedPairs:rows.filter(p=>p.legacyMatch).length,syncMatchedPairs:rows.filter(p=>p.syncMatch).length,
            targets:rows,
        };
    }
    return {
        scope:'legacy hostname-only review; no current target verification or edit proposals',
        standalone:summarize(captured.standalone,'standalone'),event:summarize(captured.event,'event'),
    };
}
