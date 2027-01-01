// Offline comparison harness. Explicit saved capture files only; no
// authentication, external fetch, raw captured URLs, or writes.
import { readFile } from 'node:fs/promises';
import { runLinkDiscovery, parseOptions } from '../src/rewrite/cli/discover-links.js';
import { parseLegacyRedirects } from '../src/rewrite/relationship-redirects.js';
import type { reviewLegacyLinks } from '../src/rewrite/legacy-link-review.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';
import type { RegistryEntity, RelationshipSchema } from '../src/rewrite/relationship-plan.js';
import type { CaptureResult } from '../src/rewrite/relationship-capture.js';

type Review=ReturnType<typeof reviewLegacyLinks>;
type Fixture={registry:World[];claims:RegistryEntity[];captures:Record<string,CaptureResult>;schema?:RelationshipSchema;redirectResponse?:unknown};
if(process.argv.length<3)throw Error('Give one or more saved relationship capture fixtures');
const sources=new Map<string,{review:Review;rendered:number}>();
const held=new Set<string>();
for(const file of process.argv.slice(2)){
    const fixture=JSON.parse(await readFile(file,'utf8')) as Fixture;
    const ids=Object.keys(fixture.captures);
    for(let offset=0;offset<ids.length;offset+=25){
        const batch=ids.slice(offset,offset+25);
        const report=await runLinkDiscovery(parseOptions(['--items='+batch.join(','),'--limit='+batch.length]),{
            registry:async()=>fixture.registry,
            claims:async requested=>fixture.claims.filter(row=>requested.includes(row.id)),
            capture:async site=>fixture.captures[site.id],
            redirects:async(requested,world)=>parseLegacyRedirects(requested,fixture.redirectResponse,world),
            schema:fixture.schema,
        });
        for(const row of report.evidence){
            const review=(row.observations as {legacyReview?:Review}|undefined)?.legacyReview;
            if(!review){held.add(row.id);continue;}
            // Retain the richest rendered capture per source, and use the
            // last supplied fixture for ties (later corrected context).
            const rendered=fixture.captures[row.id].source.rendered?.length??0;
            if((sources.get(row.id)?.rendered??-1)<=rendered)sources.set(row.id,{review,rendered});
        }
    }
}
const summary:Record<string,number>={},missing:Review['rows']=[];
let renderedRows=0;
for(const {review,rendered} of sources.values()){
    renderedRows+=rendered;
    for(const [key,count] of Object.entries(review.summary))summary[key]=(summary[key]??0)+count;
    missing.push(...review.rows.filter(row=>(row.oldEventRows||row.oldStandaloneRows||row.oldSyncRows)&&!row.modernEvidenceRows));
}
console.log(JSON.stringify({
    scope:'explicit saved captures, one richest rendered sample per source; no full historical coverage or writes',
    sources:sources.size,sourcesWithRenderedRows:[...sources.values()].filter(s=>s.rendered>0).length,renderedRows,
    held:[...held].filter(id=>!sources.has(id)),summary,legacyPairsWithoutModernEvidence:missing,
},null,2));
