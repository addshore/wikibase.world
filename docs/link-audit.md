# Local Wikibase link evidence audit

This is a **read-only local prototype**, separate from the existing host-only
external-links synchronizer. It does not connect to a wiki, fetch any linked
URL, authenticate, create items, write relationships or publish a workflow.
It processes explicitly captured Action API responses and property/manifest
metadata supplied as JSON. It does not infer links are absent from incomplete
captures, or interpret a directed link as equivalence.

These are the standalone audit rules. The [link discovery workflow](relationship-discovery.md)
measures links between sites, not entity existence, and uses installation
routes instead of looking up individual destination IDs.

Run the small reproducible real example:

```sh
npm ci
npm run --silent audit:links -- --input=examples/link-audit-sample.json > link-audit-report.json
```

The fixture contains **selected public snaks and namespace/siteinfo fields**,
captured 31 December 2026. It is not a complete dump. It includes the ORS
ordinary Main Page links to Wikidata items/properties and help pages, WikiDP
P72 exact-match URL statements with matching rendered external-link records,
R74n P273 external-ID usage with its three declared formatters, World P36
external-ID and P46 string usage, a missing captured Wikidata P642 target,
and unused malformed World P44 formatter. IDs are site-local unless explicit
target metadata establishes a different site.

## Input shape

The JSON object has a `sites` array. Each entry requires a unique registry ID
and a full installation `baseUrl`. Optional fields:

- `siteinfo`: raw successful Action API `{query:{general,namespaces}}`; used
  to establish actual namespace default content models, canonical article
  route, and concept-base URI. Do not fill in guessed namespace numbers,
  names, or concept paths. Registry roots without siteinfo remain candidates.
- `entities`: map keyed by entity ID, containing captured wbgetentities
  records (including property definitions, claims, namespace, title,
  revision and page ID). Include explicit missing/redirect records to
  distinguish them from a target not looked up. A `scan:false` site supplies
  target evidence only; its entities are not scanned as link sources.
- `manifest`: successful public Wikibase manifest body. A site's explicit
  `equiv_entities.wikidata.org.properties.P1630` mapping establishes its
  formatter-role property if its advertised Action API is under the recorded
  installation. Alternatively, `formatterRoles` can contain supplied
  `{property,evidence}` entries documenting independently verified local
  role mappings. Labels alone do not establish a formatter role.
- `targetRoles`: optional explicit `{property,evidence}` role mappings for a
  property declaration that identifies an exact target installation root or
  its advertised concept-base URI by URL. Actual used entity IDs can then be
  expanded against that concept base. An unresolvable local dataset item is
  not treated as a remote target; add evidence rather than guess.
- `rendered`: captured exturlusage records with `title,ns,pageid,url` and
  optional capture name. Include ordinary namespaces as well as entity
  namespaces; these records alone do not prove structured statements.
- `captureNotes`: describe coverage, failures, pagination, or selected
  controls. Unused declarations are only unused **in the supplied capture**.

## Classification and counting

The report distinguishes:

1. An ordinary/non-entity namespace page linking to an entity route, another
   wiki page, or an unresolved external URL. Namespace content models come
   from the site's actual siteinfo, not fixed namespace numbers. A rendered
   entity-page URL without a corresponding captured snak is unattributed.
2. URL-datatype statement evidence with separate mainsnak, qualifier and
   reference slots and ranks, rather than treating all rendered links as
   mainsnak links. A literal URL mention in a string/monolingual text remains
   a mention, not a URL-datatype statement.
3. Formatter-derived actual used external-ID/string/item/property/lexeme
   values, or an explicitly declared target-site URI plus a valid actual
   entity ID. A declared template alone is not a link. Malformed or unsafe
   templates remain notices; unresolved/conflicting target installations
   or entity IDs require review. Several templates for the same used value
   and entity count as one formatter-use; alternative URLs remain visible.
   No formatter output is treated as a fetched or verified page. A normal
   local Q/P ID without explicit target metadata creates no external link.

Target recognition uses full URLs, path boundaries, siteinfo article-path
and namespace model, or the explicitly advertised concept-base URI.
For a registered, validated installation, an exact HTTP/HTTPS alternate
scheme on the same hostname and same entity route is a candidate for
normal target-ID API verification. It becomes positive evidence only
when the exact entity and its namespace are captured. This includes
Wikidata’s HTTPS entity twin of its advertised HTTP concept base. No
observed link or counterpart URL is fetched, and no equivalence is
assumed between host aliases, different paths, ordinary pages, overlapping
installations, ports, credentials, query strings, fragments, or malformed
URLs. Missing, redirected and unresolved target IDs remain review-only.

A verified entity route on one source page counts once when both HTTP
and HTTPS variants occur, preserving every original URL and underlying
statement/slot. Different paths still count separately; structured data
and independently authored community links are not conflated. Link
row counts are deduplicated; raw snak counts remain actual statement
occurrences, so two separate stored statements are visible. The scheme
review distinguishes verified alternates, duplicate route variants, and
unverified alternate targets; an HTTP URI explicitly advertised as canonical
is not itself a warning.

The JSON report includes full directional source and target identities,
source page and namespace, observed URLs, statement/slot identities and
formatter alternatives, source and target evidence confidence, review
records and declarations including those unused in the supplied data.
Rendered corroboration is merged with matching source page and exact URL or
formatter alternative, not counted as another link. A single grouped
source-page/URL row may contain multiple independently used snaks. The
summary matrix counts unique grouped URLs per method/source kind/target
kind; evidence counts and relationship rollups count snaks separately, so
overlapping categories are not additive. Relationship rows report direct
mainsnaks, formatter uses, mentions, ordinary links and candidate/missing
targets independently and are not proposed edits or equivalence mappings.

Current limitations: capture acquisition is explicit and separate; API
errors, pagination/truncation, missing entity definitions and missing
siteinfo must be recorded in the input notes. This prototype does not
enumerate every entity on large wikis, query SPARQL automatically, resolve
remote redirects, discover arbitrary local formatter-role semantics or
infer equivalences from labels. An encoded ID in a formatter is a derived
candidate URI, not a verified navigation/link or a guarantee of how a wiki
renders an external-ID value. Use actual rendered corroboration and captured
target entities where available.

## Choose data links and community links independently

The evidence audit always runs once. Its `selection` section contains separate
directional, dry-run relationship candidates for two independently selected
modes, both enabled by default:

- **Data links:** a current non-deprecated entity mainsnak (URL datatype, or
  actual used formatter/target declaration) pointing to a specific target
  entity whose existence was verified in the captured target API response.
  A qualified/source reference, text mention, unverified target entity,
  missing entity or ambiguous route is review-only. This records a data
  link, not a semantic equivalence mapping.
- **Community links:** ordinary non-entity namespace pages with observed
  rendered links to another known wiki's established page, entity route or
  exact root. Entity-target existence is not required to establish a link
  between sites, but explicit missing/unresolved redirect targets and
  ambiguous routes are held. Unattributed entity-page rendered links are
  review-only.

Both modes run through one evidence pass and retain source and target IDs,
support records, filtered counts and review/non-promoted evidence counts.
They do not infer a link in the opposite direction.

```sh
npm run --silent audit:links -- --input=examples/link-audit-sample.json --data-links=true --community-links=false
npm run --silent audit:links -- --input=examples/link-audit-sample.json --data-links=false --community-links=true
npm run --silent audit:links -- --input=examples/link-audit-sample.json --data-links=true --community-links=true
```

Neither-selected and invalid booleans are rejected, as is `--write`.
No website edits are possible. The audit still exposes original evidence
and candidate counts for modes disabled or excluded.

Use an optional JSON array of precise exclusions, each with the relationship
`type` (`data` or `community`), a source and/or target **exact captured site
ID** (not a hostname wildcard), and a reason. Rules act only on candidate
relationships of that type; they are not hardcoded and never erase evidence.
For example the [sample exclusions](../examples/link-audit-exclusions.json)
omit community links toward Wikidata (Q1), but do not omit data links:

```sh
npm run --silent audit:links -- --input=examples/link-audit-sample.json --exclusions=examples/link-audit-exclusions.json
```

A [local, uninstalled workflow design](examples/link-audit-workflow.yml)
shows the two separate checkboxes `data_links` and `community_links`.
Both are selected by default; this prototype is always dry-run and has
no secrets or writer. Any eventual implementation would add a third,
independent **Write edits (off = dry run)** checkbox rather than interpreting
either link-type checkbox as approval to edit.

The CLI can also be bundled locally into one ESM file using the existing
transitive esbuild binary, without new dependencies:

```sh
./node_modules/.bin/esbuild src/rewrite/cli/audit-links.ts --bundle --platform=node --format=esm --outfile=link-audit.mjs
node link-audit.mjs --input=examples/link-audit-sample.json --data-links=true --community-links=false
```

### Avoid counting Wikibase Cloud's stock tutorial as a community link

Many unedited Cloud homepages contain the same introductory examples:
Marie Curie, occupation, physicist, chemist and cast member, plus five
Wikidata Help/Glossary links. They are not evidence of independent projects
collaborating. The audit retains the original URL and claim evidence, but
community candidate selection distinguishes copied tutorial material:

- When source wikitext is unavailable, all ten known destinations on the
  **same source page** are a provisional fingerprint. Their support is
  held pending inspection; partial sets and unrelated URLs remain.
- Supply `pageSources` on a site with the matching page title, namespace,
  page ID, captured wikitext and revision. The filter compares normalized
  complete paragraph hashes against the repeated stock paragraphs captured
  on three independent pages. It suppresses only links occurring in those
  paragraphs. A changed paragraph remains eligible.
- The same URL may occur in both the tutorial and a genuine authored
  section. MediaWiki's exturlusage can deduplicate occurrences, so the
  source is examined for separately authored occurrences (including
  explicit interwiki entity links). When found, the support is preserved.
  This is not a full template-expanding wikitext parser.
- No example ID is globally blacklisted, and data statements, qualifiers,
  references and raw audit observations are unchanged. The optional
  `--ignore-wikidata-help=true` also suppresses ordinary Wikidata Help and
  Glossary URLs, including locale wrappers and fragments, **even outside
  the starter block**. That broader rule is off by default.
- Compare `selection.rawAvailable`, `selection.available` and
  `selection.starterFilter` for raw, eligible and held groups and per-row
  reasons. It is still a read-only local audit, not an editing workflow.

The compact real example also includes Q1470's independently captured
ordinary nonstarter link, to exercise both community selection and typed
exclusion without counting the original tutorial.
