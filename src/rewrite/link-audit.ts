/** Offline evidence analysis only. No target URL is fetched or treated as an equivalence assertion. */
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown): string | undefined => typeof v === 'string' && v.length ? v : undefined;
const modelKinds: Record<string, string> = { 'wikibase-item': 'item', 'wikibase-property': 'property', 'wikibase-lexeme': 'lexeme', EntitySchema: 'entityschema' };
const idKind = (id: string) => /^Q[1-9]\d*$/.test(id) ? 'item' : /^P[1-9]\d*$/.test(id) ? 'property' :
    /^L[1-9]\d*$/.test(id) ? 'lexeme' : /^E[1-9]\d*$/.test(id) ? 'entityschema' : undefined;
export interface RenderedLink { title: string; ns: number; pageid?: number; url: string; capture?: string; interwiki?: { prefix:string; title:string } }
interface Role { property: string; evidence: string }
export interface PageSource {title:string;ns:number;pageid?:number;wikitext:string;revision?:number}
export interface LinkSite {
    id: string; baseUrl: string; registryOnly?: boolean; siteinfo?: Obj; manifest?: Obj;
    entities?: Record<string, Obj>; rendered?: RenderedLink[]; pageSources?:PageSource[];
    formatterRoles?: Role[]; targetRoles?: Role[]; captureNotes?: string[]; scan?: boolean;
}
export interface LinkAuditInput { sites: LinkSite[] }
interface Namespace { id: number; name: string; canonical?: string; model?: string; kind?: string }
interface Profile { siteRoutes?:boolean; site: LinkSite; base: URL; concept?: URL; article?: string; api?: URL; namespaces: Map<number, Namespace>; valid: boolean }
function url(value: unknown): URL | undefined {
    const s = str(value);
    if (!s || !/^https?:\/\//i.test(s) || /[\s\\\u0000-\u001f\u007f]/u.test(s)) return undefined;
    try {
        const authority=s.match(/^https?:\/\/([^/?#]+)/i)?.[1];
        if(!authority||authority.includes(':')||authority.includes('@'))return undefined;
        const u = new URL(s);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(s.replace(/^https?:\/\/[^/?#]+/i,'').split(/[?#]/)[0])) return undefined;
        return u;
    } catch { return undefined; }
}
function boundary(base: URL, target: URL) {
    const p = base.pathname.replace(/\/$/, '');
    return base.origin === target.origin && (target.pathname === p || target.pathname.startsWith(p + '/'));
}
function profile(site: LinkSite): Profile {
    const base = url(site.baseUrl);
    if (!base || base.search || base.hash) throw Error('Invalid site base for ' + site.id);
    const query = obj(site.siteinfo?.query ?? site.siteinfo);
    const general = obj(query.general);
    let server: URL | undefined;
    try { if (str(general.server)) server = url(new URL(String(general.server), base).href); } catch { /* no source profile */ }
    const namespaces = new Map<number, Namespace>();
    const valid = !!server && server.origin === base.origin;
    if (valid) for (const [key, raw] of Object.entries(obj(query.namespaces))) {
        const n = obj(raw);
        if (!Number.isSafeInteger(n.id) || String(n.id) !== key || typeof n.name !== 'string' || namespaces.has(Number(n.id))) continue;
        const model = str(n.defaultcontentmodel);
        namespaces.set(Number(n.id), { id: Number(n.id), name: n.name, canonical: str(n.canonical), model, kind: model ? modelKinds[model] : undefined });
    }
    const concept = valid ? url(general['wikibase-conceptbaseuri']) : undefined;
    // A different scheme can be explicitly advertised (Wikidata uses http IRIs);
    // a foreign hostname or unrelated nested installation cannot borrow identity.
    const validConcept = concept && concept.hostname === base.hostname && !concept.search && !concept.hash &&
        concept.pathname.endsWith('/') && boundary(new URL(base.pathname, concept.origin), concept) ? concept : undefined;
    const article = valid && typeof general.articlepath === 'string' && general.articlepath.startsWith('/') &&
        !general.articlepath.startsWith('//') && general.articlepath.split('$1').length === 2 && !/[?#\\]/.test(general.articlepath) &&
        boundary(base, new URL(general.articlepath.replace('$1','Example'), base.origin)) ? general.articlepath : undefined;
    const scriptpath = valid&&typeof general.scriptpath==='string'&&general.scriptpath.startsWith('/')&&!general.scriptpath.startsWith('//')&&
        !/[?#\\]/.test(general.scriptpath)?url(base.origin+general.scriptpath.replace(/\/$/,'')+'/api.php'):undefined;
    const api=scriptpath&&boundary(base,scriptpath)?scriptpath:undefined;
    return { site, base, namespaces, valid, concept: validConcept, article, api };
}
export type LinkScheme='http'|'https';
export interface Target { canonicalScheme?:LinkScheme; schemeVariant?:'verified'|'unverified'; kind: 'entity-iri' | 'entity-page' | 'direct-property' | 'page' | 'site-root' | 'site-path-candidate' | 'entity-shaped-candidate' | 'external' | 'ambiguous' | 'invalid'; site?: string; entity?: string; entityKind?: string; existence?: 'captured' | 'not-checked' | 'missing-captured' | 'redirect-captured'; evidence: string }
function hasModel(p: Profile, kind: string) { return [...p.namespaces.values()].some(n => n.kind === kind); }
function targetEntity(p: Profile, kind: 'entity-iri'|'entity-page'|'direct-property', id: string): Target {
    const expected = idKind(id)!;
    const e = p.site.entities?.[id];
    const exists = !!e && e.id === id && e.type === expected && !Object.hasOwn(e,'missing') && !e.redirects &&
        p.namespaces.get(Number(e.ns))?.kind === expected;
    return { kind, site: p.site.id, entity: id, entityKind: expected, existence: exists ? 'captured' : e?.id===id&&Object.hasOwn(e,'missing')?'missing-captured':e?.redirects?'redirect-captured':'not-checked',
        evidence: kind === 'direct-property' ? 'canonical Wikidata direct-property predicate route and property namespace model' : kind === 'entity-iri' ? 'advertised concept base URI and namespace content model' : 'advertised article path and namespace content model' };
}
function scheme(u:URL):LinkScheme{return u.protocol==='http:'?'http':'https';}
// Require a clean, exactly spelled opposite-scheme route: no credentials,
// explicit ports (including default ones), query/fragment, or normalization
// of path/host spelling. The siteinfo route, not an observed URL or redirect,
// supplies the registered counterpart. No counterpart URL is fetched.
function exactSchemeTwin(raw:string,u:URL,canonical:URL){
    return raw===u.href&&!u.search&&!u.hash&&u.href===u.origin+u.pathname&&
        u.hostname===canonical.hostname&&u.protocol!==canonical.protocol&&
        u.host===canonical.host&&boundary(new URL(canonical.pathname,u.origin),u);
}
function withScheme(target:Target,canonical:URL,twin:boolean,siteRoutes=false):Target{
    return {...target,canonicalScheme:scheme(canonical),...(twin&&{
        schemeVariant:siteRoutes||target.existence==='captured'?'verified':'unverified',
        evidence:siteRoutes?'exact advertised entity route on alternate scheme; page existence not required':
            'same exact siteinfo entity route on alternate HTTP(S) scheme; API entity evidence required',
    })};
}
function filePage(u:URL,names:(string|undefined)[]){
    if(u.searchParams.getAll('title').length!==1||u.hash||
        [...u.searchParams.keys()].some(k=>k!=='title'&&k!=='page')||
        u.searchParams.getAll('page').length>1||(u.searchParams.has('page')&&!/^[1-9]\d*$/.test(u.searchParams.get('page')!)))return false;
    const title=u.searchParams.get('title')!.replace(/_/g,' ');
    return names.some(name=>name&&title.toLowerCase().startsWith(name.toLowerCase()+':'))&&
        !!title.slice(title.indexOf(':')+1).trim()&&!/[\\\u0000-\u001f\u007f]/.test(title)&&!/:\/\//.test(title);
}
// Matching a World URL is evidence of a site relationship, not evidence
// that this server is up, supports a namespace, or contains a given page.
// Keep these conventional paths separate from siteinfo-backed entity audits.
function registryRoute(p:Profile,u:URL,raw:string):Target|undefined{
    if(u.host!==p.base.host||p.base.pathname!=='/'||p.base.protocol!=='https:')return;
    const site=p.site.id;
    const held:Target={kind:'site-path-candidate',site,evidence:'unrecognised route at registered root'};
    const wikidata=site==='Q1'&&p.base.hostname==='www.wikidata.org';
    const commons=site==='Q2'&&p.base.hostname==='commons.wikimedia.org';
    const evidence='current registered root and conventional wiki route';
    // URL parsing can silently normalise an encoded or malformed host.
    if(!raw.startsWith(u.origin+'/')&&raw!==u.origin)return held;
    const noSuffix=u.href===u.origin+u.pathname;
    if(noSuffix&&u.pathname==='/')return {kind:'site-root',site,evidence};
    // Preserve the narrowly scoped Commons scan-page route. Never guess a
    // script location for other installations or accept arbitrary actions.
    if(commons&&u.pathname==='/w/index.php'&&filePage(u,['File']))return {kind:'page',site,evidence};
    if(!noSuffix)return held;
    const direct=wikidata&&u.pathname.match(/^\/prop\/direct\/(P[1-9]\d*)$/);
    const iri=u.pathname.match(/^\/entity\/([QPLE][1-9]\d*)$/);
    const page=u.pathname.match(/^\/wiki\/(?:(Item|Property|Lexeme|EntitySchema):)?([QPLE][1-9]\d*)$/);
    const entity=direct?direct[1]:iri?.[1]??page?.[2];
    if(entity){
        if(commons||raw!==u.href||!Number.isSafeInteger(Number(entity.slice(1)))||
            (page?.[1]&&page[1].toLowerCase()!==idKind(entity)))return held;
        const canonicalScheme=wikidata&&!page?'http':'https';
        return {kind:direct?'direct-property':iri?'entity-iri':'entity-page',site,entity,entityKind:idKind(entity),
            existence:'not-checked',canonicalScheme,...(canonicalScheme!==scheme(u)&&{schemeVariant:'verified'}),evidence};
    }
    if(!u.pathname.startsWith('/wiki/'))return held;
    let title:string;
    try{title=decodeURIComponent(u.pathname.slice(6)).replace(/_/g,' ');}catch{return held;}
    if(!title.trim()||title.startsWith('/')||/[\\\u0000-\u001f\u007f?#]/.test(title)||/:\/\//.test(title)||
        /^(?:item:|property:|lexeme:|entityschema:|[QPLE]\d)/i.test(title))return held;
    return {kind:'page',site,evidence};
}
function targetInProfile(p: Profile, u: URL, raw: string): Target | undefined {
    if(p.siteRoutes&&p.site.registryOnly&&p.site.scan===false)return registryRoute(p,u,raw);
    // Wikidata's direct-property IRIs identify RDF predicates, not the
    // property entity IRI itself. Recognise the precise upstream route as
    // link evidence only; don't infer equivalent properties or invent other
    // installations' RDF routes. Require verified canonical site identity.
    const direct=u.pathname.match(/^\/prop\/direct\/(P[1-9]\d*)$/);
    if(direct&&Number.isSafeInteger(Number(direct[1].slice(1)))&&
        p.site.id==='Q1'&&p.valid&&p.base.href==='https://www.wikidata.org/'&&
        p.api?.href==='https://www.wikidata.org/w/api.php'&&
        (p.concept?.href==='http://www.wikidata.org/entity/'||p.concept?.href==='https://www.wikidata.org/entity/')&&
        u.hostname==='www.wikidata.org'&&raw===u.href&&u.href===u.origin+u.pathname&&hasModel(p,'property')){
        const canonical=new URL('/prop/direct/',p.concept.origin);
        return withScheme(targetEntity(p,'direct-property',direct[1]),canonical,u.protocol!==canonical.protocol,p.siteRoutes);
    }
    const conceptTwin=!!p.valid&&!!p.api&&!!p.concept&&exactSchemeTwin(raw,u,p.concept);
    if(p.concept&&((boundary(p.concept,u)&&u.origin===p.concept.origin)||conceptTwin)&&!u.search&&!u.hash&&u.href===u.origin+u.pathname){
        const id=u.pathname.slice(p.concept.pathname.length);
        const k=idKind(id);
        if(k&&hasModel(p,k))return withScheme(targetEntity(p,'entity-iri',id),p.concept,conceptTwin,p.siteRoutes);
    }
    const articleTwin=!!p.valid&&!!p.api&&exactSchemeTwin(raw,u,p.base);
    if (!boundary(p.base,u)&&!articleTwin) {
        // The concept URI may explicitly use http while article URLs are https.
        // Treat same advertised concept-origin alternate routes as candidates,
        // not verified article routes and not evidence of a different wiki.
        if (p.concept && p.concept.origin === u.origin && boundary(new URL(p.base.pathname,u.origin),u)) {
            return {kind:'site-path-candidate',site:p.site.id,evidence:'alternate route on explicitly advertised concept origin; article scheme/path unconfirmed'};
        }
        return undefined;
    }
    // MediaWiki's advertised script directory supports canonical File: page
    // links even when a scan-page selector is present (Commons DjVu/PDF).
    // Keep this intentionally narrow: no arbitrary action, redirect, or title.
    if(p.valid&&p.api&&u.origin===p.base.origin&&u.pathname===p.api.pathname.replace(/api\.php$/,'index.php')){
        const file=p.namespaces.get(6);
        if(file&&filePage(u,[file.name,file.canonical]))
            return {kind:'page',site:p.site.id,evidence:'advertised MediaWiki File page script route'};
    }
    if (p.article && (u.origin === p.base.origin||articleTwin)) {
        const [prefix,suffix] = p.article.split('$1');
        if (u.pathname.startsWith(prefix) && (!suffix || u.pathname.endsWith(suffix))) {
            const part = u.pathname.slice(prefix.length, suffix ? -suffix.length : undefined);
            let title: string;
            try { title = decodeURIComponent(part).replace(/_/g,' '); } catch { return {kind:'invalid',evidence:'malformed encoded title'}; }
            const colon = title.indexOf(':');
            const prefixName = colon >= 0 ? title.slice(0,colon) : '';
            const id = colon >= 0 ? title.slice(colon+1) : title;
            const matching = [...p.namespaces.values()].filter(n => colon < 0 ? n.id === 0 :
                [n.name,n.canonical].some(name => name && name.toLowerCase() === prefixName.toLowerCase()));
            const expected = idKind(id);
            if (!u.search && !u.hash && u.href===u.origin+u.pathname && matching.length === 1 && expected && matching[0].kind === expected) return withScheme(targetEntity(p,'entity-page',id),p.base,articleTwin,p.siteRoutes);
            // Nonentity pages on a different scheme are not API-verified
            // entity routes, and their scheme equivalence is not assumed.
            if(articleTwin)return {kind:'site-path-candidate',site:p.site.id,evidence:'alternate scheme on registered site; ordinary page route not verified'};
            if ((expected||/^L[1-9]\d*-[FS][1-9]\d*$/.test(id)) && (matching.some(n=>n.kind) || /^(item|property|lexeme|entityschema)$/i.test(prefixName))) return {kind:'entity-shaped-candidate',site:p.site.id,entity:id,entityKind:expected,evidence:'entity-shaped title not confirmed by target namespace or canonical route'};
            // Don't let malformed entity routes or an expanded full URL
            // masquerade as a regular article in site-level discovery.
            if(p.siteRoutes&&(!title.trim()||/[\\\u0000-\u001f\u007f]/.test(title)||
                /https?:\/\//i.test(title)||title.startsWith('/')||matching.some(n=>n.kind)||
                /^(?:item|property|lexeme|entityschema)$/i.test(prefixName))){
                return {kind:'site-path-candidate',site:p.site.id,evidence:'not a clean ordinary page title'};
            }
            return {kind:'page',site:p.site.id,evidence:'advertised article path; no confirmed entity title'};
        }
    }
    if (!articleTwin&&u.pathname.replace(/\/$/,'') === p.base.pathname.replace(/\/$/,'') && !u.search && !u.hash) return {kind:'site-root',site:p.site.id,evidence:'exact recorded site root'};
    if (/\/(?:entity|wiki)\/(?:[A-Za-z]+:)?[QPLE][1-9]\d*\/?$/.test(u.pathname)) return {kind:'entity-shaped-candidate',site:p.site.id,evidence:'recorded site path but no confirmed entity route'};
    return {kind:'site-path-candidate',site:p.site.id,evidence:'URL under recorded installation path, not an established wiki page'};
}
// Miraheze's mh: interwiki form can intentionally name an entire site,
// with its resolved article path ending in /wiki/. This is not an empty
// article title if the source API supplies the exact matching wiki name.
// Do not grant the same exception to ordinary URLs or guessed prefixes.
function mirahezeInterwikiRoot(link:RenderedLink):string|undefined {
    const iw=link.interwiki;
    if(link.capture!=='interwiki'||iw?.prefix!=='mh'||!/^[-a-z0-9]+$/.test(iw.title))return;
    const root='https://'+iw.title+'.miraheze.org';
    if(link.url===root+'/wiki/')return root+'/';
}
function resolveTarget(profiles: Profile[], raw: string): Target {
    const u = url(raw);
    if (!u) return {kind:'invalid',evidence:'not a clean HTTP(S) URL'};
    const matches = profiles.flatMap(p => {const t=targetInProfile(p,u,raw);return t?[{p,t}]:[];});
    if (!matches.length) return {kind:'external',evidence:'outside captured site profiles'};
    const strongest = matches.filter(m=>['entity-iri','entity-page','direct-property'].includes(m.t.kind));
    const considered = strongest.length ? strongest : matches.filter(m=>m.p.base.pathname.length===Math.max(...matches.map(x=>x.p.base.pathname.length)));
    if (new Set(considered.map(m=>m.p.site.id)).size !== 1) return {kind:'ambiguous',evidence:'multiple registry sites claim target route'};
    // Identical recorded roots cannot be disambiguated just because one has richer siteinfo.
    const chosen = considered[0];
    if (profiles.some(p=>p.site.id!==chosen.p.site.id&&(p.base.origin===chosen.p.base.origin||(chosen.t.schemeVariant&&p.base.hostname===chosen.p.base.hostname))&&p.base.pathname.replace(/\/$/,'')===chosen.p.base.pathname.replace(/\/$/,''))) return {kind:'ambiguous',evidence:'multiple registry items share the installation root'};
    if((chosen.t.schemeVariant||chosen.t.kind==='direct-property')&&profiles.some(p=>p.site.id!==chosen.p.site.id&&p.base.hostname===u.hostname&&
        boundary(new URL(p.base.pathname,u.origin),u)))return {kind:'ambiguous',evidence:'alternate scheme overlaps another recorded installation'};
    return chosen.t;
}
interface SourcePage { title: string; ns: number; pageid?: number; entity?: string; kind: string; model?: string; revision?: number }
function sourcePage(p: Profile, title: string, ns: number, pageid?: number, entity?: Obj): SourcePage {
    const n = p.namespaces.get(ns);
    const rawId = str(entity?.id);
    const rawKind = str(entity?.type);
    const kind = n ? n.kind ?? 'page' : 'unknown-namespace';
    const titles = rawId && n ? [n.name,n.canonical].filter(x=>x!==undefined).map(name=>name?name+':'+rawId:rawId) : [];
    return {title,ns,pageid,kind: rawId && (kind !== rawKind || idKind(rawId)!==rawKind || !titles.includes(title)) ? 'ambiguous-source' : kind, model:n?.model,
        ...(rawId && {entity:rawId, revision:Number(entity?.lastrevid)||undefined})};
}
type Slot = 'main'|'qualifier'|'reference';
interface Evidence { method: string; slot?: Slot; property?: string; statement?: string; path?: string; rank?: string; datatype?: string; value?: string; template?: string; roleEvidence?: string; alternatives?: {url:string;target:Target}[]; capture?: string; mirahezeSiteRoot?: boolean; }
interface LinkRow { sourceSite: string; source: SourcePage; url: string; rawUrls: string[]; target: Target; evidence: Evidence[]; direction: 'same-site'|'outbound'; }
interface Review {sourceSite:string; source?:SourcePage; property?:string; statement?:string; reason:string; details?:unknown}
function cleanEntityRoute(raw:string){
    const u=url(raw);
    return u&&raw===u.href&&u.href===u.origin+u.pathname?u:undefined;
}
function verifiedRouteKey(row:LinkRow,siteRoutes:boolean){
    const u=cleanEntityRoute(row.url);
    if(!u||!row.rawUrls.includes(row.url)||(!siteRoutes&&row.target.existence!=='captured')||!row.target.site||!row.target.entity||
        !row.target.canonicalScheme||!['entity-iri','entity-page','direct-property'].includes(row.target.kind))return undefined;
    return JSON.stringify([row.sourceSite,row.source.ns,row.source.title,row.source.pageid??null,
        row.target.site,row.target.entity,row.target.kind,u.host,u.pathname]);
}
/** Preserve all underlying snaks and source URL spellings, but count a
 * verified entity route once for a single source page. No alias or
 * path normalization is part of this grouping.
 */
function groupSchemeTwins(input:LinkRow[],siteRoutes:boolean){
    const grouped:LinkRow[]=[],byKey=new Map<string,LinkRow>();
    let deduplicatedRows=0;
    for(const row of input){
        const key=verifiedRouteKey(row,siteRoutes),previous=key?byKey.get(key):undefined;
        if(!previous){
            const copy={...row,rawUrls:[...row.rawUrls],evidence:[...row.evidence]};
            grouped.push(copy);if(key)byKey.set(key,copy);
            continue;
        }
        // The key differs only by scheme; prefer the siteinfo-advertised
        // spelling if it was observed, preserve every raw variant.
        for(const raw of row.rawUrls)if(!previous.rawUrls.includes(raw))previous.rawUrls.push(raw);
        for(const evidence of row.evidence)if(!previous.evidence.some(e=>JSON.stringify(e)===JSON.stringify(evidence)))previous.evidence.push(evidence);
        const u=cleanEntityRoute(row.url);
        if(u&&scheme(u)===row.target.canonicalScheme){previous.url=row.url;previous.target=row.target;}
        deduplicatedRows++;
    }
    return {grouped,deduplicatedRows};
}
function schemeObservations(rows:LinkRow[],profiles:Profile[],deduplicatedRows:number,siteRoutes:boolean){
    const issues:{
        source:string;target:string;sourceEntity?:string;sourcePageId?:number;sourceNamespace:number;sourceRevision?:number;
        targetEntity:string;canonicalScheme:LinkScheme;observedSchemes:LinkScheme[];
        verified:boolean;reason:'duplicate-scheme-variants'|'http-noncanonical-variant'|'https-twin-of-advertised-http'|'alternate-scheme-target-unverified';
        statements:{property?:string;statement?:string;path?:string;observedSchemes:LinkScheme[]}[];
    }[]=[];
    let advertisedHttpRows=0,duplicateGroups=0,verifiedAlternateGroups=0,unverifiedAlternateRows=0;
    for(const row of rows){
        if(!row.target.site||!row.target.entity||!row.target.canonicalScheme)continue;
        const primary=cleanEntityRoute(row.url);
        if(!primary)continue;
        const observed=new Set<LinkScheme>();
        for(const raw of row.rawUrls){
            const u=cleanEntityRoute(raw);
            if(!u||u.host!==primary.host||u.pathname!==primary.pathname)continue;
            const target=raw===row.url?row.target:resolveTarget(profiles,raw);
            if(target.site===row.target.site&&target.entity===row.target.entity&&
                ['entity-iri','entity-page','direct-property'].includes(target.kind))observed.add(scheme(u));
        }
        const canonical=row.target.canonicalScheme;
        const alternate=[...observed].some(s=>s!==canonical);
        if(!alternate){if(canonical==='http'&&observed.has('http'))advertisedHttpRows++;continue;}
        const verified=siteRoutes||row.target.existence==='captured';
        const duplicate=observed.size>1&&verified;
        if(duplicate)duplicateGroups++;
        if(verified)verifiedAlternateGroups++;else unverifiedAlternateRows++;
        issues.push({
            source:row.sourceSite,target:row.target.site,sourceEntity:row.source.entity,sourcePageId:row.source.pageid,
            sourceNamespace:row.source.ns,sourceRevision:row.source.revision,targetEntity:row.target.entity,
            canonicalScheme:canonical,observedSchemes:[...observed].sort(),verified,
            reason:!verified?'alternate-scheme-target-unverified':duplicate?'duplicate-scheme-variants':
                canonical==='https'?'http-noncanonical-variant':'https-twin-of-advertised-http',
            statements:row.evidence.filter(e=>e.statement&&/^[A-Za-z0-9$#-]+$/.test(e.statement)).map(e=>{
                const urls=e.method==='url-statement'&&e.value?[e.value]:(e.alternatives??[]).map(a=>a.url);
                const observedSchemes=[...new Set(urls.flatMap(raw=>{
                    const u=cleanEntityRoute(raw);
                    return u&&u.host===primary.host&&u.pathname===primary.pathname?[scheme(u)]:[];
                }))].sort();
                return {property:e.property,statement:e.statement,path:e.path,observedSchemes};
            }),
        });
    }
    return {summary:{deduplicatedRows,duplicateGroups,verifiedAlternateGroups,unverifiedAlternateRows,advertisedHttpRows},issues};
}

function qualifiedSnaks(entity: Obj) {
    const result: {snak:Obj;slot:Slot;statement:string;path:string;rank:string;property:string}[]=[];
    for (const [p, raw] of Object.entries(obj(entity.claims))) for (const [i, statement] of arr(raw).entries()) {
        const st=obj(statement), rank=str(st.rank)??'unknown', guid=str(st.id)??p+'#'+i;
        const add=(snak:unknown,slot:Slot,path:string,expected:string) => {
            const s=obj(snak), property=str(s.property);
            if (property===expected && /^P[1-9]\d*$/.test(property)) result.push({snak:s,slot,statement:guid,path,rank,property});
        };
        add(st.mainsnak,'main',p+'/'+i,p);
        for (const [q, snaks] of Object.entries(obj(st.qualifiers))) for (const [j,s] of arr(snaks).entries()) add(s,'qualifier',p+'/'+i+'/qualifier/'+q+'/'+j,q);
        for (const [j, reference] of arr(st.references).entries()) for (const [q,snaks] of Object.entries(obj(obj(reference).snaks))) for (const [k,s] of arr(snaks).entries()) add(s,'reference',p+'/'+i+'/reference/'+j+'/'+q+'/'+k,q);
    }
    return result;
}
function roleList(p: Profile, kind:'formatter'|'target'): Role[] {
    const configured = kind==='formatter'?p.site.formatterRoles??[]:p.site.targetRoles??[];
    const roles = [...configured];
    const manifest = p.site.manifest;
    if (kind==='formatter' && manifest && str(obj(manifest.api).action)) {
        const action=url(obj(manifest.api).action);
        const mapped=str(obj(obj(obj(manifest.equiv_entities)['wikidata.org']).properties).P1630);
        if (action && p.api && action.href===p.api.href && mapped && /^P[1-9]\d*$/.test(mapped)) roles.push({property:mapped,evidence:'Wikibase manifest equiv_entities.wikidata.org.properties.P1630'});
    }
    return roles.filter(r=>/^P[1-9]\d*$/.test(r.property)&&typeof r.evidence==='string'&&r.evidence.trim());
}
interface Declaration { property: string; templates: {value:string;evidence:string}[]; targets:{value:string;evidence:string}[]; invalid: boolean; malformedTemplates:number; uses:number }
function declarations(p: Profile) {
    const map=new Map<string,Declaration>();
    const roles=[...roleList(p,'formatter').map(r=>({...r,kind:'template' as const})),...roleList(p,'target').map(r=>({...r,kind:'target' as const}))];
    for(const [id,e] of Object.entries(p.site.entities??{})) {
        if(e.type!=='property'||e.id!==id||!/^P[1-9]\d*$/.test(id)||Object.hasOwn(e,'missing')||e.redirects)continue;
        const d:Declaration={property:id,templates:[],targets:[],invalid:false,malformedTemplates:0,uses:0};
        for(const role of roles) for(const st of arr(obj(e.claims)[role.property])) {
            const statement=obj(st), s=obj(statement.mainsnak), v=obj(s.datavalue), value=str(v.value);
            if(statement.rank!=='normal'||s.snaktype!=='value'||!value||!['url','string'].includes(String(s.datatype))||
                (role.kind!=='template'&&Object.keys(obj(statement.qualifiers)).length)) {d.invalid=true;continue;}
            // Qualifiers on a complete formatter template are not interpreted.
            // Competing, malformed or otherwise unsafe URLs still fail the
            // same expansion and target-identity checks below.
            (role.kind==='template'?d.templates:d.targets).push({value,evidence:role.evidence+' ('+role.property+')'});
            if(role.kind==='template'&&!expandFormatter(value,'Sample'))d.malformedTemplates++;
        }
        if(d.templates.length||d.targets.length||d.invalid)map.set(id,d);
    }
    return map;
}
/** Index candidates, not evidence. Do not narrow to known destination
 * hosts: the audit must resolve the real value and installation first. */
export function linkPropertyIds(site:LinkSite){
    const declared=declarations(profile(site));
    return Object.keys(site.entities??{}).filter(id=>id.startsWith('P')&&
        (site.entities![id].datatype==='url'||declared.has(id)));
}

function expandFormatter(template:string, value:string): string|undefined {
    if(template.split('$1').length!==2)return undefined;
    const marker='WB_LINK_PLACEHOLDER';
    const sample=url(template.replace('$1',marker));
    if(!sample||sample.hostname.includes(marker.toLowerCase())||sample.hash.includes(marker)||
        !(sample.pathname.includes(marker)||sample.search.includes(marker)))return undefined;
    try { return url(template.replace('$1',encodeURIComponent(value)))?.href; } catch { return undefined; }
}
/** Fixed formatter hosts are a priority hint for the bounded siteinfo
 * budget, never an authorization to probe a site outside the registry. */
export function formatterDefinitionHosts(source:LinkSite){
    const hosts=new Set<string>();
    for(const declaration of declarations(profile(source)).values()){
        if(declaration.invalid)continue;
        for(const template of declaration.templates){
            const expanded=expandFormatter(template.value,'Q123');
            if(expanded)hosts.add(new URL(expanded).hostname);
        }
    }
    return hosts;
}

/**
 * Plan bounded source-property usage discovery from the same formatter
 * declarations and target route checks used by the link audit.
 * Synthetic values establish only that a template can form an entity
 * route on a verified registered installation. They are never evidence of
 * real usage or entity existence, and no URL is fetched here.
 */
export function formatterBackfillCandidates(source:LinkSite, targets:LinkSite[]) {
    const sourceProfile=profile(source);
    const profiles=[sourceProfile,...targets.map(profile)];
    const result:{property:string;targets:string[]}[]=[];
    for(const [property,declaration] of declarations(sourceProfile)){
        const datatype=source.entities?.[property]?.datatype;
        if(declaration.invalid||!declaration.templates.length||
            !['external-id','string','wikibase-item','wikibase-property','wikibase-lexeme'].includes(String(datatype)))continue;
        const probes=datatype==='wikibase-item'?['Q123']:
            datatype==='wikibase-property'?['P123']:
            datatype==='wikibase-lexeme'?['L123']:['Q123','P123','L123','123'];
        const possibleSites=new Set<string>();
        for(const probe of probes){
            const alternatives=declaration.templates.flatMap(template=>{
                const expanded=expandFormatter(template.value,probe);
                return expanded?[{url:expanded,target:resolveTarget(profiles,expanded)}]:[];
            });
            const entityRoutes=alternatives.filter(a=>['entity-iri','entity-page','direct-property'].includes(a.target.kind));
            const allSites=new Set(alternatives.map(a=>a.target.site??a.url));
            const allEntities=new Set(entityRoutes.map(a=>a.target.site+'|'+a.target.entity));
            if(allSites.size!==1||allEntities.size!==1)continue;
            const target=entityRoutes[0]?.target.site;
            if(target&&target!==source.id)possibleSites.add(target);
        }
        if(possibleSites.size===1)result.push({property,targets:[...possibleSites]});
    }
    return result.sort((a,b)=>Number(a.property.slice(1))-Number(b.property.slice(1)));
}

function literalUrls(value:string):string[] {return [...new Set(value.match(/https?:\/\/[^\s<>"']+/giu)??[])];}
function entityValue(s:Obj):string|undefined{
    const v=obj(obj(s.datavalue).value),id=str(v.id),kind=id&&idKind(id);
    return id&&kind===v['entity-type']&&Number(v['numeric-id'])===Number(id.slice(1))?id:undefined;
}
function classifyTarget(target:Target,siteRoutes:boolean) {
    if(!siteRoutes&&target.existence==='missing-captured')return 'missing-entity';
    if(!siteRoutes&&target.existence==='redirect-captured')return 'redirect-unresolved';
    if(target.schemeVariant==='unverified')return 'candidate-only';
    if(['entity-iri','entity-page','direct-property','page','site-root'].includes(target.kind))return 'specific-route';
    return target.kind==='external'?'external-url':'candidate-only';
}

// Standalone entity audits still need entity evidence. Discovery only
// establishes that the source links to a verified installation's route.
export function auditWikiLinks(input:LinkAuditInput,scope:'entity'|'site'='entity') {
    const siteRoutes=scope==='site';
    if(!Array.isArray(input.sites)||!input.sites.length||new Set(input.sites.map(s=>s.id)).size!==input.sites.length)throw Error('Supply distinct site profiles');
    const profiles=input.sites.map(site=>({...profile(site),siteRoutes}));
    const rows=new Map<string,LinkRow>(), reviews:Review[]=[], declared:unknown[]=[];
    for(const p of profiles){
        if(p.site.scan===false)continue;
        const declarationRoleIds=new Set([...roleList(p,'formatter'),...roleList(p,'target')].map(r=>r.property));
        const decl=declarations(p);
        const byPage=new Map<string,SourcePage>();
        // Index rendered corroboration by page and normalized destination.
        // A full census can have thousands of rows; avoid rescanning the
        // whole graph for every rendered external link. Stable insertion
        // order preserves the previous first-compatible-row behavior.
        const rowOrder=new Map<LinkRow,number>(),byDestination=new Map<string,Set<LinkRow>>();
        const destinationKey=(source:SourcePage,destination:string)=>[source.ns,source.title,destination].join('\u0000');
        const index=(row:LinkRow,destination:string)=>{
            const key=destinationKey(row.source,destination);
            const matches=byDestination.get(key)??new Set<LinkRow>();
            matches.add(row);byDestination.set(key,matches);
        };
        const put=(source:SourcePage,raw:string,evidence:Evidence,targetOverride?:Target,destinationOverride?:string)=>{
            const target=targetOverride??resolveTarget(profiles,raw);
            const normalized=url(raw)?.href??raw;
            const key=[p.site.id,source.ns,source.title,source.pageid??'',destinationOverride??normalized].join('\u0000');
            let row=rows.get(key);
            if(!row){row={sourceSite:p.site.id,source,url:normalized,rawUrls:[],target,evidence:[],direction:target.site===p.site.id?'same-site':'outbound'};rows.set(key,row);rowOrder.set(row,rowOrder.size);index(row,destinationOverride??normalized);}
            if(!row.rawUrls.includes(raw))row.rawUrls.push(raw);
            if(!row.evidence.some(e=>JSON.stringify(e)===JSON.stringify(evidence)))row.evidence.push(evidence);
            for(const alternative of evidence.alternatives??[])index(row,alternative.url);
        };
        for(const [id,entity] of Object.entries(p.site.entities??{})){
            if(entity.id!==id||Object.hasOwn(entity,'missing')||entity.redirects||typeof entity.title!=='string'||!Number.isSafeInteger(entity.ns))continue;
            const source=sourcePage(p,entity.title,Number(entity.ns),Number(entity.pageid)||undefined,entity);
            byPage.set(source.ns+'|'+source.title,source);
            for(const e of qualifiedSnaks(entity)){
                const s=e.snak, datatype=str(s.datatype),value=obj(s.datavalue).value;
                if(s.snaktype!=='value'||!datatype)continue;
                // A formatter or target declaration is evidence about a property,
                // not an observed connection until a value actually uses it.
                if(entity.type==='property'&&e.slot==='main'&&declarationRoleIds.has(e.property))continue;
                const definition=p.site.entities?.[e.property];
                const common={slot:e.slot,property:e.property,statement:e.statement,path:e.path,rank:e.rank,datatype};
                if(definition&&definition.datatype&&definition.datatype!==datatype){
                    reviews.push({sourceSite:p.site.id,source,property:e.property,statement:e.statement,reason:'snak datatype conflicts with property definition'});continue;
                }
                if(datatype==='url'&&typeof value==='string'){
                    put(source,value,{...common,method:'url-statement',value});
                    continue;
                }
                const literal=typeof value==='string'?value:datatype==='monolingualtext'?str(obj(value).text):undefined;
                if(literal)for(const mention of literalUrls(literal))put(source,mention,{...common,method:'literal-url-mention',value:mention});
                const d=decl.get(e.property);
                if(!d)continue;
                const actual=['external-id','string'].includes(datatype)?str(value):['wikibase-item','wikibase-property','wikibase-lexeme'].includes(datatype)?entityValue(s):undefined;
                if(!actual)continue;
                d.uses++;
                if(d.invalid||e.rank==='deprecated'||e.rank==='unknown'){
                    reviews.push({sourceSite:p.site.id,source,property:e.property,statement:e.statement,reason:'non-current or ambiguous formatter declaration'});continue;
                }
                const alternatives:{url:string;target:Target;template:string;roleEvidence:string}[]=[];

                for(const template of d.templates){
                    const expanded=expandFormatter(template.value,actual);
                    if(expanded)alternatives.push({url:expanded,target:resolveTarget(profiles,expanded),template:template.value,roleEvidence:template.evidence});
                    else {reviews.push({sourceSite:p.site.id,source,property:e.property,statement:e.statement,reason:'malformed or unsafe formatter template',details:template.value});}
                }
                for(const declaredTarget of d.targets){
                    const target=resolveTarget(profiles,declaredTarget.value);
                    const targetProfile=profiles.find(x=>x.site.id===target.site);
                    const declaredUrl=url(declaredTarget.value);
                    if(!targetProfile||!declaredUrl||!idKind(actual))continue;
                    // Only an explicit concept prefix can supply a missing
                    // route without siteinfo. Do not invent it from a root.
                    const concept=targetProfile.concept??(siteRoutes&&targetProfile.site.registryOnly&&
                        declaredUrl.href===declaredUrl.origin+'/entity/'?declaredUrl:undefined);
                    if(!concept||(target.kind!=='site-root'&&declaredUrl.href!==concept.href))continue;
                    const expanded=new URL(actual,concept).href;
                    alternatives.push({url:expanded,target:resolveTarget(profiles,expanded),template:declaredTarget.value,roleEvidence:declaredTarget.evidence});
                }
                const distinct=[...new Map(alternatives.map(a=>[a.url,a])).values()];
                const entities=distinct.filter(a=>['entity-iri','entity-page','direct-property'].includes(a.target.kind));
                const valid=distinct.filter(a=>['entity-iri','entity-page','direct-property','page','site-root'].includes(a.target.kind));
                const sites=new Set(distinct.map(a=>a.target.site??a.url));
                const entityIds=new Set(entities.map(a=>a.target.site+'|'+a.target.entity));
                if(!distinct.length||sites.size>1||entityIds.size>1||(!entities.length&&valid.length>1)){
                    reviews.push({sourceSite:p.site.id,source,property:e.property,statement:e.statement,reason:'missing or ambiguous formatter target',details:distinct});continue;
                }
                const chosen=entities.find(a=>a.target.kind==='entity-iri')??entities[0]??valid[0]??distinct[0];
                put(source,chosen.url,{...common,method:d.templates.length?'formatter-derived':'target-declaration-derived',value:actual,
                    template:chosen.template,roleEvidence:chosen.roleEvidence,alternatives:distinct.map(a=>({url:a.url,target:a.target}))});
            }
        }
        for(const link of p.site.rendered??[]){
            if(!Number.isSafeInteger(link.ns)||typeof link.title!=='string'||typeof link.url!=='string')continue;
            const found=byPage.get(link.ns+'|'+link.title);
            const source=found&&(!found.pageid||!link.pageid||found.pageid===link.pageid)?found:sourcePage(p,link.title,link.ns,link.pageid);
            const method=source.kind==='page'?'ordinary-page-link':['item','property','lexeme','entityschema'].includes(source.kind)?'entity-rendered-link':'unattributed-rendered-link';
            // Corroborate a structured or formatter alternative without a second edge.
            // The root observation deduplicates the mh: site's link with
            // an ordinary root link from the same page. Keep the actual
            // resolved URL in the evidence for traceability.
            const observed=mirahezeInterwikiRoot(link)??link.url;
            const normalized=url(observed)?.href??observed;
            const match=[...(byDestination.get(destinationKey(source,normalized))??[])]
                .filter(r=>!r.source.pageid||!source.pageid||r.source.pageid===source.pageid)
                .sort((a,b)=>rowOrder.get(a)!-rowOrder.get(b)!)[0];
            if(match){
                const corroboration:Evidence={method:'rendered-corroboration',capture:link.capture,value:link.url};
                if(!match.evidence.some(e=>JSON.stringify(e)===JSON.stringify(corroboration)))match.evidence.push(corroboration);
                if(!match.rawUrls.includes(link.url))match.rawUrls.push(link.url);
            }else if(observed!==link.url){
                const target=resolveTarget(profiles,observed);
                put(source,link.url,{method,capture:link.capture,value:link.url,mirahezeSiteRoot:true},target,normalized);
            }else put(source,link.url,{method,capture:link.capture});
        }
        for(const d of decl.values())declared.push({site:p.site.id,property:d.property,actualUses:d.uses,scope:'captured snaks only',templates:d.templates,targets:d.targets,invalid:d.invalid,malformedTemplates:d.malformedTemplates});
    }
    const {grouped,deduplicatedRows}=groupSchemeTwins([...rows.values()],siteRoutes);
    const schemeReview=schemeObservations(grouped,profiles,deduplicatedRows,siteRoutes);
    const links=grouped.map(r=>({
        ...r,
        sourceEvidence: ['item','property','lexeme','entityschema'].includes(r.source.kind)&&r.source.entity?'entity-api-and-namespace':
            r.source.kind==='page'?'non-entity-namespace':'unattributed-or-ambiguous-source',
        targetEvidence: classifyTarget(r.target,siteRoutes),
        // Evidence records distinguish structural role, rank, and generated vs
        // rendered observation; no candidate implies external entity existence.
        structuralEvidence: r.evidence.some(e=>e.slot==='main'&&['normal','preferred'].includes(e.rank??'')&&['url-statement','formatter-derived','target-declaration-derived'].includes(e.method))?
            'current-mainsnak':r.evidence.some(e=>e.slot)?'other-claim-context':'rendered-only',
    }));
    const counts:Record<string,number>={}, evidenceCounts:Record<string,number>={}, matrix:Record<string,number>={};
    type PairSummary={sourceSite:string;targetSite:string;direction:string;uniquePageUrls:number;ordinaryPageUrls:number;
        currentUrlStatements:number;currentFormatterUses:number;qualifierReferenceSnaks:number;literalMentions:number;
        unattributedRenderedUrls:number;specificRoutes:number;capturedEntityTargets:number;candidateRoutes:number;missingTargets:number};
    const pairs=new Map<string,PairSummary>();
    for(const r of links)for(const e of new Set(r.evidence.map(e=>e.method))) counts[e]=(counts[e]??0)+1;
    for(const r of links)for(const e of r.evidence)evidenceCounts[e.method]=(evidenceCounts[e.method]??0)+1;
    for(const r of links){
        for(const method of new Set(r.evidence.map(e=>e.method))){
            const key=[r.source.kind,method,r.target.kind].join('|');
            matrix[key]=(matrix[key]??0)+1;
        }
        if(!r.target.site)continue;
        const key=r.sourceSite+'|'+r.target.site;
        let pair=pairs.get(key);
        if(!pair){pair={sourceSite:r.sourceSite,targetSite:r.target.site,direction:r.direction,uniquePageUrls:0,ordinaryPageUrls:0,
            currentUrlStatements:0,currentFormatterUses:0,qualifierReferenceSnaks:0,literalMentions:0,
            unattributedRenderedUrls:0,specificRoutes:0,capturedEntityTargets:0,candidateRoutes:0,missingTargets:0};pairs.set(key,pair);}
        pair.uniquePageUrls++;
        if(r.evidence.some(e=>e.method==='ordinary-page-link'))pair.ordinaryPageUrls++;
        if(r.sourceEvidence==='entity-api-and-namespace'){
            pair.currentUrlStatements+=r.evidence.filter(e=>e.method==='url-statement'&&e.slot==='main'&&['normal','preferred'].includes(e.rank??'')).length;
            pair.currentFormatterUses+=r.evidence.filter(e=>['formatter-derived','target-declaration-derived'].includes(e.method)&&e.slot==='main'&&['normal','preferred'].includes(e.rank??'')).length;
        }
        pair.qualifierReferenceSnaks+=r.evidence.filter(e=>e.slot==='qualifier'||e.slot==='reference').length;
        pair.literalMentions+=r.evidence.filter(e=>e.method==='literal-url-mention').length;
        if(r.evidence.some(e=>['entity-rendered-link','unattributed-rendered-link'].includes(e.method)))pair.unattributedRenderedUrls++;
        if(r.targetEvidence==='specific-route')pair.specificRoutes++;
        if(r.target.existence==='captured')pair.capturedEntityTargets++;
        if(r.targetEvidence==='candidate-only')pair.candidateRoutes++;
        if(r.target.existence==='missing-captured')pair.missingTargets++;
    }
    return {siteRoutes,schemeReview,summary:{sites:profiles.length,uniqueSourcePageUrls:links.length,methods:counts,evidenceCounts,matrix,review:reviews.length,
        missingCapturedTargets:links.filter(r=>r.target.existence==='missing-captured').length,declaredFormatters:declared.length,declaredUnusedInCapture:declared.filter(d=>obj(d).actualUses===0).length,
        scope:'captured evidence only; no negative inference, target fetches or equivalence assertions'},links,relationships:[...pairs.values()],reviews,declarations:declared,
        captures:input.sites.map(s=>({site:s.id,notes:s.captureNotes??[]})),
        pageSources:input.sites.flatMap(s=>(s.pageSources??[]).map(p=>({...p,site:s.id}))),
        reportedMainPages:input.sites.flatMap(s=>{
            const general=obj(obj(s.siteinfo?.query??s.siteinfo).general);
            return typeof general.mainpage==='string'&&general.mainpage.trim()?[{site:s.id,title:general.mainpage}]:[];
        })};
}
