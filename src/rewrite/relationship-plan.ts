import type { selectLinkCandidates } from './link-candidates.js';
import type { World } from './sources/metadata-registry.js';

export type RegistryEntity = { id: string; lastrevid: number; label?: string; claims: Record<string, unknown> };
type Candidate = ReturnType<typeof selectLinkCandidates>['candidates'][number];
export const itemId = (value: unknown): value is string =>
    typeof value === 'string' && /^Q[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value.slice(1)));
type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj =>
    v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
export const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const value = (claim: unknown) => obj(obj(obj(claim).mainsnak).datavalue).value;
const rank = (claim: unknown) => obj(claim).rank;

function currentClaims(claims: unknown): unknown[] {
    const valid = arr(claims);
    const preferred = valid.filter(c => rank(c) === 'preferred');
    return preferred.length ? preferred : valid.filter(c => rank(c) === 'normal');
}
function currentValues(claims: unknown): unknown[] {
    return currentClaims(claims).map(c => obj(obj(c).mainsnak).snaktype === 'value' ? value(c) : undefined);
}
export interface RegistrySite { id: string; baseUrl: string; lastrevid: number; cloudPacing?: boolean }
/** A destination only needs an unambiguous current Wikibase identity.
 * Only an online installation may be scanned as a source.
 * All duplicate recorded roots are held, even if one is online and another
 * is historical. Nonroot installations need explicit manual verification. */
export function registrySites(world: World[]): { online: RegistrySite[]; targets: RegistrySite[]; held: {id:string;reason:string}[] } {
    const byRoot = new Map<string, Set<string>>();
    for (const entity of world) {
        // A user, project or extension may have a homepage on a wiki;
        // that does not make it a second Wikibase installation.
        // Include historical site typing to avoid ignoring reused hosts.
        if (!arr(entity.claims.P3).some(c=>obj(value(c)).id==='Q10')) continue;
        for (const raw of arr(entity.claims.P1).map(value)) {
            try {
                if (typeof raw !== 'string') continue;
                const u = new URL(raw);
                const key = u.hostname;
                const ids = byRoot.get(key) ?? new Set<string>();
                ids.add(entity.id);
                byRoot.set(key, ids);
            } catch { /* malformed identity cannot establish a host */ }
        }
    }

    const online: RegistrySite[] = [], targets: RegistrySite[] = [], held: {id:string;reason:string}[] = [];
    for (const entity of world) {
        if (!itemId(entity.id)||entity.lastrevid===-1) continue;
        if (!currentValues(entity.claims.P3).some(v => obj(v).id === 'Q10')) continue;
        const statuses = currentValues(entity.claims.P13);
        const isOnline = statuses.length === 1 && obj(statuses[0]).id === 'Q54';

        const urls = currentValues(entity.claims.P1);
        if (urls.length !== 1 || typeof urls[0] !== 'string' ||
            !/^https:\/\/[a-z0-9.-]+\/?$/i.test(urls[0])) {
            if (isOnline) held.push({id:entity.id,reason:'ambiguous or nonroot HTTPS site URL'});
            continue;
        }
        const u = new URL(urls[0]);
        if (byRoot.get(u.hostname)?.size !== 1) {
            if (isOnline) held.push({id:entity.id,reason:'ambiguous registry hostname'});
            continue;
        }
        // Current host identifies Cloud custom domains. Historical IDs and
        // ambiguous hosting claims are conservative pacing hints only.
        const hosts=currentValues(entity.claims.P2);
        const historicalCloud=arr(entity.claims.P2).some(c=>obj(value(c)).id==='Q8')||
            arr(entity.claims.P54).some(c=>obj(obj(c).mainsnak).snaktype==='value');
        const knownNonCloud=hosts.length===1&&itemId(obj(hosts[0]).id)&&obj(hosts[0]).id!=='Q8';
        const cloudPacing=hosts.some(h=>obj(h).id==='Q8')||(!knownNonCloud&&historicalCloud);
        const site={id:entity.id,baseUrl:u.origin,lastrevid:entity.lastrevid,...(cloudPacing&&{cloudPacing})};
        targets.push(site);
        if (isOnline) online.push(site);
    }
    online.sort((a,b)=>Number(a.id.slice(1))-Number(b.id.slice(1)));
    return { online, targets, held };
}

export interface RelationshipSchema { dataProperty: 'P55'; communityProperty?: string }
export interface RelationshipOptions {
    schema?: RelationshipSchema;
    registryIds?: ReadonlySet<string>;
    redirects?: ReadonlyMap<string,string>;
}
function itemValue(raw:unknown): string|undefined {
    const v=obj(raw);
    return itemId(v.id)&&v['entity-type']==='item'&&v['numeric-id']===Number(v.id.slice(1))?v.id:undefined;
}
export interface DirectionPlan {
    item?:string;
    property?:string;
    target:string;
    baseRevision?:number;
    action:string;
    reason?:string;
    claim?:string;
    existingTarget?:string;
    canonicalTarget?:string;
}
function inspectDirection(
    entity:RegistryEntity | undefined, property:string | undefined, target:string,
    registryIds?:ReadonlySet<string>, redirects?:ReadonlyMap<string,string>,
):DirectionPlan {
    const base={item:entity?.id, property, target, baseRevision:entity?.lastrevid};
    if (!property) return {...base,action:'unbound-property',reason:'Community link property is not configured in this capture'};
    if (!entity) return {...base,action:'review',reason:'Registry endpoint not captured'};
    const claims=entity.claims[property] ?? [];
    if (!Array.isArray(claims)) return {...base,action:'review',reason:'Malformed existing claims'};

    // No addition if a non-value or malformed old claim might have
    // represented the same relationship.
    if (claims.some(c=>{
        const snak=obj(obj(c).mainsnak);
        return !itemValue(value(c))||snak.snaktype!=='value'||snak.property!==property||
            snak.datatype!=='wikibase-item'||obj(snak.datavalue).type!=='wikibase-entityid';
    })) {
        return {...base,action:'review',reason:'Nonvalue or malformed relationship claims'};
    }

    const canonicalTarget=(claim:unknown)=>{
        const id=itemValue(value(claim));
        return id ? redirects?.get(id)??id : undefined;
    };
    const matches=claims.filter(c=>canonicalTarget(c)===target);
    if (matches.length>1) return {...base,action:'review',reason:'Duplicate relationship statements'};
    if (!matches.length && registryIds && claims.some(c=>!registryIds.has(canonicalTarget(c)!))) {
        return {...base,action:'review',reason:'Existing relationship points outside current nonredirect registry; check redirect or deleted target before adding'};
    }
    if (!matches.length) return {...base,action:'add-claim'};

    const claim=obj(matches[0]);
    const existingTarget=itemValue(value(claim));
    if(existingTarget!==target) {
        return {...base,action:'existing-via-redirect',existingTarget,canonicalTarget:target,
            reason:'Existing statement resolves to canonical item; do not add duplicate'};
    }
    if (claim.rank!=='normal'||typeof claim.id!=='string'||!/^[A-Za-z0-9$-]+$/.test(claim.id)) {
        return {...base,action:'review',reason:'Existing relationship is not a normal identified claim'};
    }
    // Never change rank, qualifiers, references or value of existing claims.
    return {...base,action:'existing-claim',claim:claim.id};
}

/** One source→target pair can have both categories, and its inverse is a
 * representation of the same observed direction, not independently observed
 * opposite-direction evidence. No deletes or changes to existing claims. */
export function planRelationships(candidates:Candidate[], registry:RegistryEntity[], options:RelationshipOptions = {}) {
    const schema=options.schema??{dataProperty:'P55' as const};
    if(schema.dataProperty!=='P55'||(schema.communityProperty&&(!/^P[1-9]\d*$/.test(schema.communityProperty)||
        ['P55','P56'].includes(schema.communityProperty)))){
        throw Error('Invalid separate relationship property schema');
    }
    const byId=new Map(registry.map(e=>[e.id,e]));
    const pairs=new Map<string,Candidate[]>();
    for(const c of candidates){
        if(!itemId(c.source)||!itemId(c.target)||c.source===c.target)continue;
        const key=c.source+'|'+c.target;
        const rows=pairs.get(key)??[];rows.push(c);pairs.set(key,rows);
    }
    return [...pairs.values()].map(rows=>{
        const {source,target}=rows[0];
        const types=[...new Set(rows.map(r=>r.type))].sort();
        // Count before artifact redaction. Distinct audit row indexes are
        // unique original grouped page/URL observations in this source scan.
        // One statement rendered again or multiple formatter alternatives
        // are not additional rows. Entity IDs and ordinary page IDs (with
        // namespace/title fallback) establish a separate breadth measure.
        const evidence=[...new Map(rows.flatMap(row=>row.support.map(support=>[
            row.type+'|'+support.rowIndex,{...support,type:row.type},
        ] as const))).values()];
        const supportByType=Object.fromEntries(types.map(type=>{
            const related=evidence.filter(row=>row.type===type);
            const entities=new Set(related.flatMap(row=>row.sourceEntity?[row.sourceEntity]:[]));
            const pages=new Set(related.filter(row=>!row.sourceEntity).map(row=>
                row.sourcePageId!==undefined?'page:'+row.sourcePageId:
                    JSON.stringify([row.sourceNamespace,row.sourceTitle]),
            ));
            return [type,{
                distinctLinkRows:related.length,
                distinctSourceEntities:entities.size,
                distinctSourcePages:pages.size,
                distinctSources:entities.size+pages.size,
            }];
        }));
        const observation={observedSource:source,observedTarget:target,
            supportScope:'observed links within the captured scope, not site-wide totals',supportByType};
        const inspect=(item:string,property:string|undefined,other:string)=>
            inspectDirection(byId.get(item),property,other,options.registryIds,options.redirects);
        const forwardData=types.includes('data')?inspect(source,schema.dataProperty,target):undefined;
        const forwardCommunity=types.includes('community')?inspect(source,schema.communityProperty,target):undefined;
        for(const direction of [forwardData,forwardCommunity]){
            if(direction?.action==='add-claim'&&!byId.has(target)){
                direction.action='review';direction.reason='Current target registry endpoint not captured';
            }
        }
        const inverse=inspect(target,'P56',source);
        // The generic inverse is legacy information, not a typed inverse.
        // Even a clearly missing inverse is not approved for this workflow.
        if(inverse.action==='add-claim'){
            inverse.action='held-missing-inverse';
            inverse.reason='Typed inverse policy has not been agreed';
        }
        const legacyP55=types.includes('community')&&!types.includes('data')?
            inspect(source,'P55',target):undefined;
        const legacyAmbiguous=legacyP55&&['existing-claim','existing-via-redirect','review'].includes(legacyP55.action)?
            {...legacyP55,action:'review-legacy-p55',
                reason:'Existing legacy P55 may not distinguish data from community; no data evidence selected or observed in this capture'}:undefined;
        return {
            source,target,types,evidence,...observation,
            targetRevision:byId.get(target)?.lastrevid,
            forward:{
                ...(forwardData&&{data:{...forwardData,supportScope:observation.supportScope,support:supportByType.data}}),
                ...(forwardCommunity&&{community:{...forwardCommunity,supportScope:observation.supportScope,support:supportByType.community}}),
            },
            inverse:{...inverse,...observation},
            ...(legacyAmbiguous&&{legacyP55:legacyAmbiguous}),
        };
    });
}
