# Wikibase link discovery workflow

The manual workflow scans five source registry Wikibases by default
(1–25 configurable), with independent data and community checkboxes.
Default is a **dry run**, with no credentials. A positively observed
source → target data link belongs to P55 (links to Wikibase via statements);
a positively observed community link belongs separately to P79 (links to
Wikibase via wiki pages). Neither type is a subset of the other; a pair
may have both. Existing generic P56 (linked from Wikibase) is reported
only: no inverse additions or changes are approved in this pilot.
Historic P55 with page-only sampled evidence is flagged for review, not
silently treated as an old data link or migrated.

Source order is stable ascending item number. Use the reported `nextAfter`
as the next run's `after`; or select exact QIDs in `items` to revisit a
partial/failed source. The cursor is a source selection cursor only, **not a
proof of complete claim enumeration**. All samples are explicitly partial.
The report lists sampled/held source IDs and registry identity exclusions,
so a later review can choose what needs a different scanning budget.

The live acquisition path reads the current Wikibase World registry, rejects
ambiguous hosts and non-root/non-HTTPS installations, uses the existing
public-address-pinned transport with no redirects, and validates the claimed
server, API script path, and actual default-content-model namespaces before
fetching a site. It tries only conventional registered API endpoints;
formatted and observed link URLs are never fetched. Manifest retrieval is
optional and uses the fixed same-installation REST path. It reads the
properties and HTTPS exturlusage in bounded pages, then reads actual
source entities mentioned by entity-page links and referenced property
definitions. A site with a large set of properties/entities or URL links
is sampled, not exhausted. Non-rendered claims may be missed.

For target verification, it considers only unambiguous online registered
hosts appearing in captured URL strings/templates, reads siteinfo and the
specific target entities from the same guarded API, and requires known
target entity existence for data links. There are caps of five pages of 50
properties/rendered links each, 50 additional source entity/definition
lookups, 12 candidate target sites and 50 target entities per target.
Sources are processed sequentially with pacing; a 429 pauses further
external requests for the run. Missing siteinfo or partial responses
are held, never treated as negative evidence.

Independent property-role discovery runs first, even when a manifest exists.
Manifest bootstrap declarations require a matching origin/action/root
and compatible property datatype. Explicit contradictions in critical
roles quarantine manifest inference. A disputed mapping is not used to
identify a formatter automatically. Actual observed structured data links
are preserved. No local item or property ID is assumed to be a remote ID.
For starter links, suspicious ordinary page URLs trigger bounded wikitext
readback; confirmed stock paragraphs are excluded; partial recognizable
starter fingerprints are held if source is unavailable rather than
mistaken for authored content. Non-stock links and duplicate destinations
outside copied paragraphs survive. See [link-audit.md](link-audit.md).

The planner reads both current registry endpoints for each positive
directional pair after capture; any changed base revision is review-only.
Existing malformed, nonvalue, duplicate or protected statements require
review. A legacy outgoing relation whose destination is outside the current
nonredirect registry can hide a redirect to a supposedly missing target;
new claims on that direction are held until this is reviewed. The live
workflow validates the confirmed P55/P79 IDs, English labels and item-valued
datatype via read-only Action API before planning. No qualifier type or
count property is written. Existing statements are never modified, merged,
split, moved or deleted. Missing sampled evidence is never a deletion signal.

## Optional guarded forward additions

Run a dry scan first and inspect the proposed rows and evidence. To add a
small number of these links, rerun the same source selection with the
write checkbox on and copy up to five exact
`Qsource:P55:Qtarget` or `Qsource:P79:Qtarget` keys from the dry report
into the allowlist (comma-separated). The same selected category must
remain enabled. There is no automatic write-all option and no scheduled
run. The job receives Addbot credentials only when write is checked.

The writer accepts only presently verified missing forward claims from
that run, not arbitrary allowlist keys. After the initial registry load
it refreshes recent changes before each write (rather than reloading every
site). It then freshly re-reads the exact registry endpoint items and
verifies canonical identity and base revisions, including any confirmed
own previous edits and legacy redirects. Writes include P21 source
evidence (a verified source Action API and captured page/entity
identifier or revision) and P22 retrieval day, not a raw scraped URL.
No sample counts are stored as total counts. Each edit is read back,
and unknown response or mismatch stops the run without blind retry.
The public artifact lists attempted/written/held/failed keys and reasons.

## Local invocation

```sh
npm run --silent discover:links -- --limit=5 > link-discovery.json
npm run --silent discover:links -- --after=Q1470 --limit=5
npm run --silent discover:links -- --items=Q1284,Q2801,Q2921 --limit=5
npm run --silent discover:links -- --data-links=true --community-links=false
# Example only: re-scan reviewed sites and add at most approved exact forward edges
# npm run --silent discover:links -- --items=Q309 --write --allowlist=Q309:P55:Q1
```

A local offline replay accepts `--fixture=path.json`, with `registry` (raw
registry identity rows), `claims` (raw current registry endpoint claims)
and `captures` (per QID: source LinkSite, target LinkSites, timestamp,
complete boolean and limitations). It executes the same candidate selection,
cursor, pair grouping and claim planning as the live read-only CLI. It does
not perform network requests. Mock transport tests separately exercise
the acquisition path. The fixture may supply an explicit historical schema (community property
can be absent). Fixture mode cannot write.

Public report artifacts contain canonical registered-site IDs/base URLs, source
namespace/page/entity/revision IDs, target entity IDs and structural evidence
methods/statement IDs, plus aggregate reasons. They intentionally omit raw
external URLs, query strings, source wikitext and API responses.

### Legacy redirects and relationship strength

For an old relationship value omitted from the current nonredirect registry
enumeration, the planner requests up to 100 exact Item titles in bounded
batches through Wikibase World's read-only Action API. Only an unambiguous
direct redirect to a known terminal item at the verified registry revision
is accepted. A relationship matching a proposed canonical target through a
redirect is explicitly reported as existing via redirect, not duplicated.
Unrelated verified redirects no longer block additions for the direction;
unknown, changed, chained, fragmented or otherwise ambiguous redirects
still do.

Each directional observation also reports per-type sample lower bounds:
distinct deduplicated link observations, distinct source entities, distinct
ordinary source pages, and total distinct source entities/pages. These are
counted before artifact redaction. P55 and P79 have distinct support
metrics: neither count is a subset of the other. The legacy P56 inverse
reports the same observations in the original source direction, not new
independent evidence; do not add those counts again.
No count property is written and no existing statements are merged or split
to attach counts. Per-type quantities are evidence only for this pilot.

The workflow additionally uses the source's own siteinfo.general.mainpage
title (spaces/underscores normalized). On that actual page it ignores each
of the ten known stock Wikidata destinations individually, even if only one
is present. Other destinations on the same page and occurrences on different
pages survive; copied paragraphs on other pages can still be confirmed by
wikitext. No main-page title is guessed if the API omitted it. The ordinary
offline audit CLI retains its original stricter copied-paragraph behavior.
