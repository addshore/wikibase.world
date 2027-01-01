import { starterCommunityFilter } from './community-starter.js';
import type { auditWikiLinks } from './link-audit.js';

type Audit = ReturnType<typeof auditWikiLinks>;
type Row = Audit['links'][number];
export type RelationshipType = 'data' | 'community';
export interface LinkExclusion {
    type: RelationshipType;
    source?: string;
    target?: string;
    reason: string;
}
export interface LinkSelectionOptions {
    dataLinks: boolean;
    communityLinks: boolean;
    ignoreWikidataHelp?:boolean;
    holdPartialStarter?:boolean;
    filterReportedMainPage?:boolean;
    exclusions?: LinkExclusion[];
}
interface Support {
    rowIndex: number;
    sourceTitle: string;
    sourceEntity?: string;
    sourcePageId?: number;
    sourceNamespace?: number;
    sourceRevision?: number;
    definitionProperty?: string;
    url: string;
    targetEntity?: string;
    targetRoute: Row['target']['kind'];
    methods: string[];
    statements: { statement?: string; property?: string; path?: string }[];
}
interface Candidate {
    type: RelationshipType;
    source: string;
    target: string;
    support: Support[];
}
function checkedExclusions(raw: unknown, sites: Set<string>): LinkExclusion[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw Error('Exclusions must be a JSON array');
    return raw.map(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid exclusion');
        const r = value as Record<string, unknown>;
        if (!['data','community'].includes(String(r.type)) || typeof r.reason !== 'string' || !r.reason.trim() ||
            (!r.source && !r.target) || Object.keys(r).some(k => !['type','source','target','reason'].includes(k))) {
            throw Error('Each exclusion needs data/community type, exact source and/or target, and reason');
        }
        for (const key of ['source','target'] as const) if (r[key] !== undefined &&
            (typeof r[key] !== 'string' || !sites.has(r[key] as string))) throw Error('Exclusion source/target must be an exact captured site ID');
        return { type: r.type as RelationshipType, ...(typeof r.source==='string' && { source: r.source }),
            ...(typeof r.target==='string' && { target: r.target }), reason: r.reason } as LinkExclusion;
    });
}
function dataEvidence(row: Row,siteRoutes:boolean) {
    if(row.sourceEvidence!=='entity-api-and-namespace'||row.targetEvidence!=='specific-route')return [];
    const entity=['entity-iri','entity-page','direct-property'].includes(row.target.kind);
    // A URL in a statement is still a statement link when it points to
    // an article, file or category. Never promote an arbitrary host or root.
    if(!entity&&!(siteRoutes&&row.target.kind==='page'))return [];
    if(!siteRoutes&&row.target.existence!=='captured')return [];
    return row.evidence.filter(e => e.slot === 'main' && ['normal','preferred'].includes(e.rank ?? '') &&
        ['url-statement','formatter-derived','target-declaration-derived'].includes(e.method));
}
function communityEvidence(row: Row) {
    // Community is a relationship between wiki sites, not proof that the
    // linked entity exists. The target wiki route must be established, not
    // a guess from a hostname or entity-shaped URL. Entity audits can
    // additionally exclude missing or unresolved redirect targets.
    if (row.sourceEvidence !== 'non-entity-namespace' || row.targetEvidence !== 'specific-route' ||
        !['entity-iri','entity-page','direct-property','page','site-root'].includes(row.target.kind)) return [];
    return row.evidence.filter(e => e.method === 'ordinary-page-link');
}
function reviewReason(row: Row,siteRoutes:boolean) {
    if (row.direction === 'same-site') return 'same-site-not-relationship';
    if (!row.target.site) return 'unresolved-or-outside-registry-target';
    if (row.targetEvidence !== 'specific-route') return 'unconfirmed-or-missing-target-route';
    if (row.sourceEvidence === 'unattributed-or-ambiguous-source') return 'ambiguous-source';
    if (!siteRoutes && row.sourceEvidence === 'entity-api-and-namespace' && row.target.existence !== 'captured') return 'data-target-entity-not-verified';
    return 'no-eligible-mainsnak-or-ordinary-page-evidence';
}
/** Produce separate, non-equivalence directional relationship proposals.
 * No data or community candidate is actually written. The audit evidence
 * remains visible even when a mode or exact exclusion filters proposals. */
export function selectLinkCandidates(audit: Audit, options: LinkSelectionOptions) {
    if (typeof options.dataLinks !== 'boolean' || typeof options.communityLinks !== 'boolean' ||
        (!options.dataLinks && !options.communityLinks)) throw Error('Select data links, community links or both');
    const exclusions = checkedExclusions(options.exclusions, new Set(audit.captures.map(c=>c.site)));
    const groups = new Map<string,Candidate>();
    const filtered=starterCommunityFilter(audit.links,audit.pageSources,options.ignoreWikidataHelp??false,options.holdPartialStarter??false,options.filterReportedMainPage?audit.reportedMainPages:[]);
    const rawCommunityGroups=new Set<string>();
    const filterReasons: Record<string,number> = {};
    const suppressedCommunitySupport:{rowIndex:number;source:string;target:string;url:string;reason:string}[]=[];
    const reviewOnlyReasons: Record<string,number> = {};
    const nonPromotedEvidence: Record<string,number> = {};
    for (const [rowIndex,row] of audit.links.entries()) {
        const data = row.target.site && row.direction !== 'same-site' ? dataEvidence(row,audit.siteRoutes) : [];
        const rawCommunity = row.target.site && row.direction !== 'same-site' ? communityEvidence(row) : [];
        const filterReason=filtered.reasons.get(rowIndex);
        if(rawCommunity.length&&row.target.site){
            rawCommunityGroups.add(JSON.stringify(['community',row.sourceSite,row.target.site]));
            if(filterReason){filterReasons[filterReason]=(filterReasons[filterReason]??0)+1;
                suppressedCommunitySupport.push({rowIndex,source:row.sourceSite,target:row.target.site,url:row.url,reason:filterReason});}
        }
        const community=filterReason?[]:rawCommunity;
        if (!data.length && !community.length) {
            const reason = filterReason??reviewReason(row,audit.siteRoutes);
            reviewOnlyReasons[reason] = (reviewOnlyReasons[reason] ?? 0) + 1;
        }
        const promoted = new Set([...data,...community]);
        for (const e of row.evidence) if (!promoted.has(e)) {
            const key = e.slot ? e.method + ':' + e.slot : e.method;
            nonPromotedEvidence[key] = (nonPromotedEvidence[key] ?? 0) + 1;
        }
        for (const [type,evidence] of [['data',data],['community',community]] as const) {
            if (!evidence.length || !row.target.site) continue;
            const key = JSON.stringify([type,row.sourceSite,row.target.site]);
            let group = groups.get(key);
            if (!group) { group = { type,source:row.sourceSite,target:row.target.site,support:[] }; groups.set(key,group); }
            group.support.push({ rowIndex,sourceTitle:row.source.title,sourceEntity:row.source.entity,sourcePageId:row.source.pageid,sourceNamespace:row.source.ns,sourceRevision:row.source.revision,url:row.url,
                targetEntity:row.target.entity,targetRoute:row.target.kind,methods:[...new Set(evidence.flatMap(e=>e.capture==='interwiki'?[e.method,'interwiki',...(e.mirahezeSiteRoot?['miraheze-site-interwiki']:[])]: [e.method]))],
                // Cite the property carrying the template, not the formatter role itself.
                definitionProperty:evidence.find(e=>e.method==='formatter-derived'||e.method==='target-declaration-derived')?.property,
                statements:evidence.filter(e=>e.statement).map(e=>({statement:e.statement,property:e.property,path:e.path})) });
        }
    }
    const all = [...groups.values()];
    const enabled = (type: RelationshipType) => type === 'data' ? options.dataLinks : options.communityLinks;
    const excluded: (Candidate & { reasons: string[] })[] = [];
    const candidates: Candidate[] = [];
    for (const c of all.filter(c=>enabled(c.type))) {
        const matched = exclusions.filter(r=>r.type===c.type&&(!r.source||r.source===c.source)&&(!r.target||r.target===c.target));
        if (matched.length) excluded.push({...c,reasons:matched.map(r=>r.reason)});
        else candidates.push(c);
    }
    const counts = (rows: Candidate[]) => ({data:rows.filter(x=>x.type==='data').length,community:rows.filter(x=>x.type==='community').length});
    return { modes:{dataLinks:options.dataLinks,communityLinks:options.communityLinks},
        rawAvailable:{data:counts(all).data,community:rawCommunityGroups.size},
        starterFilter:{matchedPages:filtered.matchedPages,confirmedPages:filtered.confirmedPages,provisionalPages:filtered.provisionalPages,preservedDuplicateRows:filtered.preservedDuplicateRows,reasons:filterReasons,suppressedSupportRows:suppressedCommunitySupport.length,
            removedCommunityGroups:[...rawCommunityGroups].filter(key=>!groups.has(key)).length,suppressedCommunitySupport},
        available:counts(all),included:counts(candidates),excluded:counts(excluded),disabled:counts(all.filter(c=>!enabled(c.type))),
        reviewOnlyReasons,nonPromotedEvidence,exclusionRules:exclusions,candidates,excludedCandidates:excluded,
        scope:'dry-run candidates only; directional links, not equivalence assertions or wiki edits' };
}
