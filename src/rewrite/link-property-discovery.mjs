
const labels = {
    identifier: new Set(['wikidata entity identifier','wikidata entity id','wikidata item id','wikidata property id','wikidata id','wikidata mapping','wikidata identifier','wikidata uri','wikidata equivalent id','wikidata property']),
    exact: new Set(['exact match','same as','equivalent property','identical property','equivalent to','equivalent property in wikidata']),
    formatter: new Set(['formatter url','url formatter','formatter uri','uri formatter']),
};
const datatypes = {
    identifier: new Set(['external-id','string','url']),
    exact: new Set(['url','string']),
    formatter: new Set(['url','string']),
};
const normalize = value => typeof value==='string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ') : '';
const nameSet = e => [...new Set([e?.labels?.en?.value,...(Array.isArray(e?.aliases?.en)?e.aliases.en.map(x=>x?.value):[])].map(normalize).filter(Boolean))];
const entityId = s => typeof s==='string' && /^[PQ][1-9]\d*$/.test(s);
export function wikidataUri(value) {
    if(typeof value!=='string'||!/^https?:\/\/(?:www\.)?wikidata\.org\//i.test(value)||/[\s\\?#]/u.test(value))return null;
    try{
        const u=new URL(value);
        if(u.username||u.password||u.port||!['www.wikidata.org','wikidata.org'].includes(u.hostname)||u.search||u.hash)return null;
        const rawPath=value.replace(/^https?:\/\/(?:www\.)?wikidata\.org/i,'');
        if(/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)||/%(?:2f|5c)/i.test(rawPath))return null;
        const path=decodeURIComponent(u.pathname);
        const id=path.match(/^\/entity\/([PQ][1-9]\d*)$/)?.[1]??
            path.match(/^\/wiki\/Property:(P[1-9]\d*)$/)?.[1]??path.match(/^\/wiki\/(Q[1-9]\d*)$/)?.[1];
        return id?{id,uri:value,kind:id.startsWith('P')?'property':'item',hostVariant:u.hostname==='wikidata.org'?'bare-host':'www'}:null;
    }catch{return null}
}
function expand(template,value){
    if(typeof template!=='string'||template.split('$1').length!==2||!/^https?:\/\//i.test(template))return null;
    try{
        const marker='SEED_ROLE_VALUE';
        const u=new URL(template.replace('$1',marker));
        if(u.username||u.password||u.port||u.hostname.toLowerCase().includes(marker.toLowerCase())||u.hash.includes(marker)||
            !(u.pathname.includes(marker)||u.search.includes(marker)))return null;
        return template.replace('$1',encodeURIComponent(value));
    }catch{return null}
}
// Formatter qualifiers (e.g. language of work) do not invalidate a complete
// URL template. Other property-role evidence retains the existing qualifier guard.
function statements(map,property,allowQualifiedFormatter = false){
    const out=[];
    for(const [subject,e] of Object.entries(map)){
        if(e?.id!==subject||e?.type!=='property'||!/^P[1-9]\d*$/.test(subject))continue;
        for(const [i,c] of (Array.isArray(e.claims?.[property])?e.claims[property]:[]).entries()){
            const s=c?.mainsnak;
            if(!['normal','preferred'].includes(c?.rank)||s?.property!==property||s.snaktype!=='value'||
                s.datatype!==map[property]?.datatype||s.datavalue?.type!=='string'||typeof s.datavalue.value!=='string'||
                (!allowQualifiedFormatter && Object.keys(c.qualifiers??{}).length))continue;
            out.push({subject,property,statement:c.id??subject+'/'+property+'/'+i,rank:c.rank,value:s.datavalue.value});
        }
    }
    return out;
}
function targetStatus(id,map,localType){
    const e=map[id];
    if(!e)return {existence:'unchecked',compatibility:'unchecked'};
    if(Object.hasOwn(e,'missing'))return {existence:'missing',compatibility:'unchecked'};
    if(e.redirects||e.id!==id)return {existence:'redirect-or-mismatch',compatibility:'unchecked'};
    if(e.type!==(id.startsWith('P')?'property':'item'))return {existence:'type-mismatch',compatibility:'unchecked'};
    return {existence:'captured',label:e.labels?.en?.value,datatype:e.datatype,
        compatibility:id.startsWith('P')&&e.datatype&&localType?(e.datatype===localType?'same-datatype':'datatype-mismatch'):'unchecked'};
}
function manifestInfo(site,raw,map){
    if(raw===undefined)return {declarations:[],status:'not-supplied'};
    const wrapped=Object.hasOwn(raw,'data'),manifest=wrapped?raw.data:raw;
    if(wrapped&&raw.http!==200)throw Error('Manifest capture not successful for '+site);
    const clean=value=>{
        if(typeof value!=='string'||!/^https?:\/\//i.test(value))throw Error('Invalid manifest URL for '+site);
        const u=new URL(value);
        if(u.username||u.password||u.search||u.hash)throw Error('Unsafe manifest URL for '+site);
        return u;
    };
    const action=clean(manifest?.api?.action),script=clean(manifest?.root_script_url);
    if(action.origin!==script.origin||action.pathname!==script.pathname.replace(/\/$/,'')+'/api.php')throw Error('Manifest action API does not match root script for '+site);
    if(wrapped){
        const capture=clean(raw.url);
        if(capture.origin!==script.origin||capture.pathname!==script.pathname.replace(/\/$/,'')+'/rest.php/wikibase-manifest/v0/manifest')throw Error('Manifest capture does not match advertised installation for '+site);
    }
    const mappings=manifest?.equiv_entities?.['wikidata.org']?.properties??{};
    if(!mappings||typeof mappings!=='object'||Array.isArray(mappings))throw Error('Invalid manifest role map for '+site);
    const declarations=[],unmatched=[];
    for(const [target,local] of Object.entries(mappings)){
        if(!/^P[1-9]\d*$/.test(target)||typeof local!=='string'||!/^P[1-9]\d*$/.test(local)||map[local]?.id!==local||map[local]?.type!=='property'){
            unmatched.push({target,local,reason:'No matching captured local property or invalid property ID'});continue;
        }
        declarations.push({site,property:local,target,mode:'manifest-declaration',actionApi:action.href});
    }
    return {status:'validated',actionApi:action.href,association:'caller-associated site name; manifest capture/action/root and local property IDs validated',declarations,unmatched};
}
export function discover(sites,targets={},manifests={}){
    const roles=[],manifestDeclarations=[],manifestChecks=[],pairs=new Map(),itemPairs=new Map(),labelsByName=new Map();
    for(const [site,map] of Object.entries(sites)){
        const manifest=manifestInfo(site,manifests[site],map);
        manifestChecks.push({site,...manifest});
        manifestDeclarations.push(...manifest.declarations.map(d=>({...d,targetStatus:targetStatus(d.target,targets,map[d.property]?.datatype)})));
        const candidates=[];
        for(const [id,e] of Object.entries(map)){
            if(e?.id!==id||e?.type!=='property'||!/^P[1-9]\d*$/.test(id))continue;
            const names=nameSet(e);
            for(const name of names){
                if(!labelsByName.has(name))labelsByName.set(name,[]);
                labelsByName.get(name).push({site,property:id,datatype:e.datatype});
            }
            for(const [role,seed] of Object.entries(labels)){
                const hits=names.filter(n=>seed.has(n));
                if(hits.length)candidates.push({site,property:id,label:e.labels?.en?.value,datatype:e.datatype,role,seedMatches:hits,
                    compatibleDatatype:datatypes[role].has(e.datatype),uses:statements(map,id,role==='formatter'),corroboration:[],accepted:false});
            }
        }
        // Manifest can identify known roles even when the local English
        // labels are absent/localized. Still enforce datatype and check usage.
        for(const d of manifest.declarations){
            const role=d.target==='P1630'?'formatter':d.target==='P2888'?'exact':null;
            if(!role)continue;
            let c=candidates.find(c=>c.property===d.property&&c.role===role);
            if(!c){const e=map[d.property];c={site,property:d.property,label:e.labels?.en?.value,datatype:e.datatype,role,seedMatches:[],
                compatibleDatatype:datatypes[role].has(e.datatype),uses:statements(map,d.property,role==='formatter'),corroboration:[],accepted:false};candidates.push(c);}
            if(c.compatibleDatatype&&manifest.declarations.filter(x=>x.property===d.property).length===1){c.accepted=true;c.corroboration.push({kind:'manifest-role-declaration',target:d.target,actionApi:d.actionApi});}
        }
        const formatters=candidates.filter(c=>c.role==='formatter'&&c.compatibleDatatype);
        for(const c of formatters){
            const valid=c.uses.filter(u=>expand(u.value,'P1630'));
            if(valid.length){c.accepted=true;c.corroboration.push({kind:'used-formatter-template',count:valid.length});}
        }
        // URI is a broader label than URL: accept it for bootstrapping only.
        // It must map explicitly to P1630 (not an RDF concept URI property)
        // before its templates can be used in the actual link classifier.
        const provisionalUris = formatters.filter(c =>
            c.seedMatches.length && c.seedMatches.every(n => n === 'formatter uri' || n === 'uri formatter') &&
            !c.corroboration.some(e => e.kind === 'manifest-role-declaration'));
        const wdIds=candidates.filter(c=>c.role==='identifier'&&c.compatibleDatatype);
        const exacts=candidates.filter(c=>c.role==='exact'&&c.compatibleDatatype);
        for(const c of [...wdIds,...exacts]){
            const direct=c.uses.map(u=>({...u,target:wikidataUri(u.value)})).filter(u=>u.target);
            if(direct.length){c.accepted=true;c.corroboration.push({kind:'actual-explicit-wikidata-uri',count:direct.length,propertyTargets:direct.filter(u=>u.target.kind==='property').length});}
        }
        const refreshIdentifierTemplates = () => {
            for(const c of wdIds){
                c.wdTemplates = [];
                c.corroboration = c.corroboration.filter(x => x.kind !== 'formatter-declares-wikidata-target');
                c.accepted = c.corroboration.length > 0;
                const templates=formatters.filter(f=>f.accepted).flatMap(f=>f.uses.filter(u=>u.subject===c.property).map(u=>({...u,formatterRole:f.property})));
                const wdTemplates=templates.filter(t=>wikidataUri(expand(t.value,'P1630'))?.id==='P1630'||wikidataUri(expand(t.value,'Q42'))?.id==='Q42');
                const foreign=templates.some(t=>{const expanded=expand(t.value,'Q42');if(!expanded)return false;
                    try{return !['www.wikidata.org','wikidata.org'].includes(new URL(expanded).hostname);}catch{return true;}});
                if(wdTemplates.length&&!foreign){c.accepted=true;c.wdTemplates=wdTemplates;c.corroboration.push({kind:'formatter-declares-wikidata-target',templates:wdTemplates.map(t=>({property:t.formatterRole,value:t.value,statement:t.statement}))});}
            }
        };
        refreshIdentifierTemplates();
        const directMappings=()=>{
            const result=[];
            for(const c of [...wdIds,...exacts].filter(c=>c.accepted))for(const u of c.uses){
                const target=wikidataUri(u.value);
                if(target){result.push({site,sourceProperty:u.subject,target:target.id,mode:'direct-wikidata-uri',evidence:u,role:c.role,roleProperty:c.property,uri:target.uri});continue;}
                if(c.role!=='identifier'||!entityId(u.value)||!c.wdTemplates?.length)continue;
                const urls=c.wdTemplates.map(t=>({template:t.value,uri:expand(t.value,u.value)})).filter(v=>wikidataUri(v.uri)?.id===u.value);
                if(urls.length)result.push({site,sourceProperty:u.subject,target:u.value,mode:'formatter-backed-wikidata-id',evidence:u,role:c.role,roleProperty:c.property,templates:urls});
            }
            return result;
        };
        // Bootstrap exact-match and formatter roles from explicitly corroborated
        // mappings to the known Wikidata role IDs. No local property numbers.
        let mapped=directMappings();
        // Discard speculative URI roles that lack a real local property mapping
        // to Wikidata P1630, or contradict another explicit mapping. Then
        // recompute identifier expansions without those roles.
        for (const c of provisionalUris) {
            const targets = new Set([
                ...mapped.filter(m => m.sourceProperty === c.property).map(m => m.target),
                ...manifest.declarations.filter(d => d.property === c.property).map(d => d.target),
            ]);
            if (targets.size !== 1 || !targets.has('P1630')) {
                c.accepted = false;
                c.corroboration = [];
            }
        }
        refreshIdentifierTemplates();
        mapped = directMappings();
        for(const c of candidates){
            if(!c.compatibleDatatype)continue;
            const target=c.role==='formatter'?'P1630':c.role==='exact'?'P2888':null;
            const proofs=mapped.filter(m=>m.sourceProperty===c.property&&m.target===target);
            if(proofs.length && (!provisionalUris.includes(c) || c.accepted)){c.accepted=true;c.corroboration.push({kind:'explicit-mapping-to-wikidata-role',target,evidence:proofs.map(p=>({mode:p.mode,statement:p.evidence.statement,roleProperty:p.roleProperty}))});}
        }
        mapped=directMappings();
        for(const m of mapped){
            const dest=m.target[0]==='P'?pairs:itemPairs,key=JSON.stringify([site,m.sourceProperty,m.target]);
            if(!dest.has(key))dest.set(key,{site,property:m.sourceProperty,localLabel:map[m.sourceProperty]?.labels?.en?.value,localDatatype:map[m.sourceProperty]?.datatype,
                target:m.target,targetStatus:targetStatus(m.target,targets,map[m.sourceProperty]?.datatype),evidence:[]});
            const row=dest.get(key);
            if(!row.evidence.some(e=>e.evidence.statement===m.evidence.statement&&e.roleProperty===m.roleProperty))row.evidence.push(m);
        }
        roles.push(...candidates.map(({uses,wdTemplates,...c})=>({...c,formatterTemplateCount:wdTemplates?.length??0,actualUses:uses.length,
            compatibleDatatype:c.compatibleDatatype,accepted:c.accepted,reason:c.accepted?'label/datatype plus independent actual usage or role mapping':
                !c.compatibleDatatype?'label candidate; incompatible datatype':'label candidate only; no corroboration'})));
    }
    for(const d of manifestDeclarations){
        const row=pairs.get(JSON.stringify([d.site,d.property,d.target]));
        if(row)(row.manifestEvidence??=[]).push(d);
    }
    const propertyPairs=[...pairs.values()], itemTargets=[...itemPairs.values()];
    const combined=new Map();
    for(const p of propertyPairs){
        const key=JSON.stringify([p.site,p.property]);
        if(!combined.has(key))combined.set(key,new Map());
        combined.get(key).set(p.target,{target:p.target,statementEvidence:p.evidence.length,manifestDeclared:!!p.manifestEvidence,targetStatus:p.targetStatus});
    }
    for(const d of manifestDeclarations){
        const key=JSON.stringify([d.site,d.property]);
        if(!combined.has(key))combined.set(key,new Map());
        if(!combined.get(key).has(d.target))combined.get(key).set(d.target,{target:d.target,statementEvidence:0,manifestDeclared:true,targetStatus:d.targetStatus});
    }
    const conflicts=[...combined.entries()].filter(([,m])=>m.size>1).map(([key,m])=>{
        const [site,property]=JSON.parse(key);return {site,property,targets:[...m.values()],reason:'multiple distinct Wikidata target properties; review, no chosen winner'};
    });
    const conflicted=new Set(conflicts.map(c=>JSON.stringify([c.site,c.property])));
    for(const p of propertyPairs)if(conflicted.has(JSON.stringify([p.site,p.property])))p.conflict=true;
    // The user's only trusted label-only seeds: exact English *labels*,
    // not aliases or substrings, on an item-valued property; no duplicate
    // label in the same installation or contradictory explicit evidence.
    const labelAlignmentChecks=[],trustedLabelOnlyAlignments=[];
    for(const [site,map] of Object.entries(sites))for(const [label,target] of [['instance of','P31'],['subclass of','P279']]){
        const matching=Object.entries(map).filter(([id,e])=>e?.id===id&&e?.type==='property'&&normalize(e?.labels?.en?.value)===label);
        for(const [property,e] of matching){
            const key=JSON.stringify([site,property]);
            const explicit=[...(combined.get(key)?.keys()??[]),...itemTargets.filter(p=>p.site===site&&p.property===property).map(p=>p.target)];
            const status=targetStatus(target,targets,e.datatype);
            const row={site,property,target,label,datatype:e.datatype,targetStatus:status,explicitTargets:[...new Set(explicit)]};
            let decision;
            if(matching.length!==1)decision='review-duplicate-exact-label';
            else if(e.datatype!=='wikibase-item')decision='review-incompatible-datatype';
            else if(explicit.some(t=>t!==target))decision='review-contradictory-explicit-evidence';
            else if(['missing','redirect-or-mismatch','type-mismatch'].includes(status.existence)||status.compatibility==='datatype-mismatch')decision='review-target-status';
            else if(explicit.includes(target))decision='already-explicitly-mapped';
            else{decision='trusted-label-only';trustedLabelOnlyAlignments.push({...row,evidence:'user-approved exact English label seed; separate from statement/manifest mappings'});}
            labelAlignmentChecks.push({...row,decision});
        }
    }
    const formatterRolesBySite={};
    const exactMatchRolesBySite={};
    for(const r of roles)if(r.accepted&&['formatter','exact'].includes(r.role)&&!conflicted.has(JSON.stringify([r.site,r.property]))){
        const dest=r.role==='formatter'?formatterRolesBySite:exactMatchRolesBySite;
        (dest[r.site]??=[]).push({property:r.property,evidence:r.corroboration.map(e=>e.kind+(e.target?' '+e.target:'')).join('; ')});
    }
    const targetGroups=new Map();
    for(const p of propertyPairs){
        if(!targetGroups.has(p.target))targetGroups.set(p.target,[]);
        targetGroups.get(p.target).push(p);
    }
    const groups=[...targetGroups.entries()].flatMap(([target,rows])=>{
        if(new Set(rows.map(r=>r.site)).size<2)return [];
        const eligible=rows.filter(r=>!['missing','redirect-or-mismatch','type-mismatch'].includes(r.targetStatus.existence)&&r.targetStatus.compatibility!=='datatype-mismatch'&&!r.conflict);
        return [{target,scope:'inferred overlap via independently expressed Wikidata property mappings, not cross-site equivalence',
            members:rows.map(r=>({site:r.site,property:r.property,label:r.localLabel,datatype:r.localDatatype,status:r.targetStatus,conflict:!!r.conflict})),
            compatibleOverlap:new Set(eligible.map(r=>r.site)).size>=2,
            allCheckedCompatible:eligible.length===rows.length&&eligible.every(r=>r.targetStatus.existence==='captured'&&r.targetStatus.compatibility==='same-datatype') }];
    });
    const labelOverlaps=[...labelsByName.entries()].filter(([,members])=>new Set(members.map(m=>m.site)).size>=2)
        .map(([label,members])=>({label,members,scope:'name-only search hint, not a Wikidata mapping'}));
    const counts={};
    for(const p of propertyPairs){const k=p.targetStatus.existence+'|'+p.targetStatus.compatibility;counts[k]=(counts[k]??0)+1;}
    return {summary:{sites:Object.keys(sites).length,properties:Object.values(sites).reduce((a,m)=>a+Object.keys(m).length,0),
        roleCandidates:roles.length,corroboratedRoles:roles.filter(r=>r.accepted).length,uniquePropertyPairs:propertyPairs.length,
        uniqueItemTargets:itemTargets.length,manifestDeclarations:manifestDeclarations.length,manifestCorroboratedPairs:propertyPairs.filter(p=>p.manifestEvidence).length,manifestOnlyDeclarations:manifestDeclarations.filter(d=>!pairs.has(JSON.stringify([d.site,d.property,d.target]))).length,conflicts:conflicts.length,trustedLabelOnlyAlignments:trustedLabelOnlyAlignments.length,sharedPropertyGroups:groups.length,compatibleOverlapGroups:groups.filter(g=>g.compatibleOverlap).length,
        allCheckedCompatibleGroups:groups.filter(g=>g.allCheckedCompatible).length,labelOverlapHints:labelOverlaps.length,targetStatusCounts:counts,
        note:'Read-only property-list evidence; names identify likely roles only, direct mappings remain claims not asserted equivalence; shared groups are inferred overlap.'},
        roles,propertyPairs,itemTargets,groups,labelOverlaps,manifestDeclarations,manifestChecks,conflicts,trustedLabelOnlyAlignments,labelAlignmentChecks,formatterRolesBySite,exactMatchRolesBySite};
}
