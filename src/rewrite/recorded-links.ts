import { itemId, obj } from './relationship-plan.js';
import type { World } from './sources/metadata-registry.js';

type Census = { source:string; target:string; forward:number; inverse:number };
type Observation = { source:string; target:string; types:readonly string[] };

/**
 * Inventory, never evidence. Older runs wrote outgoing statements and/or
 * generic backlinks. A backlink on B naming A is the very same A → B pair.
 * Neither its existence nor its absence from a sample authorizes a write.
 */
export function compareRecordedLinks(
    world: readonly World[],
    selected: readonly string[],
    held: readonly string[],
    observations: readonly Observation[],
) {
    // Early replay fixtures retained identity properties only. Don't present
    // those missing fields as proof that the registry had no links.
    if (!world.length || world.some(row => !Array.isArray(row.claims.P55) || !Array.isArray(row.claims.P56))) {
        return { available:false as const, reason:'link claims not captured in registry snapshot' };
    }

    const pairs = new Map<string,Census>();
    let invalidStatements = 0;
    for (const {id,claims} of world) {
        for (const property of ['P55','P56'] as const) {
            for (const statement of claims[property]) {
                const snak = obj(obj(statement).mainsnak);
                const value = obj(obj(snak.datavalue).value);
                if (!itemId(id) || snak.snaktype !== 'value' || snak.property !== property ||
                    snak.datatype !== 'wikibase-item' || value['entity-type'] !== 'item' ||
                    !itemId(value.id) || value['numeric-id'] !== Number(value.id.slice(1))) {
                    invalidStatements++;
                    continue;
                }
                const [source,target] = property === 'P55' ? [id,value.id] : [value.id,id];
                const key = source + ':' + target;
                const pair = pairs.get(key) ?? {source,target,forward:0,inverse:0};
                if (property === 'P55') pair.forward++; else pair.inverse++;
                pairs.set(key,pair);
            }
        }
    }

    const included = new Set(selected);
    const unavailable = new Set(held);
    const observed = new Map(observations.map(p => [p.source+':'+p.target,p.types]));
    const rows = [...pairs.entries()].map(([key,pair]) => {
        const types = observed.get(key);
        const evidence = !included.has(pair.source) ? 'not-selected'
            : unavailable.has(pair.source) ? 'source-held'
            : types?.includes('data') ? (types.includes('community') ? 'both' : 'statement')
            : types?.includes('community') ? 'page' : 'not-confirmed-in-sample';
        return {...pair,evidence};
    });
    const selectedPairs = rows.filter(p => included.has(p.source));
    return {
        available:true as const, invalidStatements,
        scope:'All recorded P55/P56 pairs at initial read, any rank. Only selected sources and enabled modes tested. Never a removal plan.',
        totalPairs:rows.length,
        recordedAtBothEnds:rows.filter(p => p.forward && p.inverse).length,
        forwardOnly:rows.filter(p => p.forward && !p.inverse).length,
        inverseOnly:rows.filter(p => p.inverse && !p.forward).length,
        selectedPairs:selectedPairs.length,
        confirmedPairs:selectedPairs.filter(p => ['statement','page','both'].includes(p.evidence)).length,
        pairs:rows,
    };
}
