import assert from 'node:assert/strict';
import test from 'node:test';
import { discover } from '../src/rewrite/link-property-discovery.mjs';

const snak = (property:string, value:string, datatype = 'string') => ({
    rank: 'normal',
    mainsnak: { property, snaktype: 'value', datatype, datavalue: { type:'string', value } },
});
const property = (id:string, label:string, datatype:string, claims = {}) => ({
    id, type:'property', datatype, labels:{en:{value:label}}, claims,
});
const maps = (mapping = 'P1630', extra: ReturnType<typeof snak>[] = []) => ({
    P6: property('P6', 'Wikidata Entity ID', 'external-id', {
        P7:[snak('P7', 'http://www.wikidata.org/entity/$1')],
        P8:[snak('P8', 'https://www.wikidata.org/entity/$1')],
    }),
    P7: property('P7', 'formatter URI', 'string', { P6:[snak('P6', mapping,'external-id'), ...extra] }),
    P8: property('P8', 'formatter URI for RDF', 'string', { P6:[snak('P6','P1921','external-id')] }),
});
test('formatter URI label may bootstrap from an actual explicit P1630 mapping; RDF-only is not a formatter', () => {
    const result = discover({source: maps()});
    assert.deepEqual((result.formatterRolesBySite as Record<string,{property:string}[]>).source.map(x => x.property), ['P7']);
    assert.ok(result.propertyPairs.some(x => x.property === 'P7' && x.target === 'P1630'));
});
test('ambiguous URI role is not exported without P1630 evidence or with conflicting mappings', () => {
    const withoutMapping = maps();
    withoutMapping.P7.claims = {};
    for (const data of [withoutMapping, maps('P1921'), maps('P1630', [snak('P6','P1921','external-id')])]) {
        assert.equal((discover({source:data}).formatterRolesBySite as Record<string,unknown>).source, undefined);
    }
});

test('qualified complete formatter URI can bootstrap, but a qualified role mapping is not newly trusted', () => {
    const data = maps();
    const qualifiedTemplate = {...snak('P7','http://www.wikidata.org/entity/$1'), qualifiers:{P9:[snak('P9','en')]}};
    data.P6.claims = {P7:[qualifiedTemplate]};
    const roles=(discover({source:data}).formatterRolesBySite as Record<string,{property:string}[]>).source;
    assert.deepEqual(roles.map(x => x.property), ['P7']);
    data.P7.claims = {P6:[{...snak('P6','P1630','external-id'), qualifiers:{P9:[snak('P9','en')]}}]};
    assert.equal((discover({source:data}).formatterRolesBySite as Record<string,unknown>).source,undefined);
});
