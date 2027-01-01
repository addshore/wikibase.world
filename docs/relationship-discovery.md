# Wikibase link discovery workflow

By default the manual workflow picks five distinct eligible wikis at random.
Set the limit to choose a different number, or select All. The two checkboxes
control statement links and page links independently.
The default is a **property-first dry run**, with no credentials. Limit is a count
of wikis, never a per-wiki sample budget. To repeat a specific selection for writing, use the reported QIDs in Items. Only completed sources can produce eligible keys. A positively observed
source → target data link belongs to P55 (links to Wikibase via statements);
a positively observed community link belongs separately to P79 (links to
Wikibase via wiki pages). Neither type is a subset of the other; a pair
may have both. Existing generic P56 (linked from Wikibase) is reported
only: no inverse additions or changes are approved in this pilot.
Historic P55 with page-only evidence is flagged for review, not
silently treated as an old data link or migrated.

Auto chooses Random if Items and After are blank, Explicit if Items are supplied, or Sequential if After is supplied.
Sequential source order is stable ascending item number (blank After starts at the beginning). Use the reported `nextAfter`
as the next run's `after`; or select exact QIDs in `items` to revisit a
partial/failed source. The cursor is a source selection cursor only, **not a
proof of complete claim enumeration**. Check `completed`, `incomplete`
and `held` in the artifact, and use `revisit` for unfinished wikis.
Random limits above 25 (up to 6400) and All call the existing batch matrix.
All ignores the default limit; large random and All reject single-job-only restrictions.
All requires the default (or blank) limit. Both matrix modes require no Items, After, Allowlist,
Legacy pages or Exhaustive flags. The manual batch workflow remains available.
Incomplete sources retain positive observations for review, but are
excluded from both the write-key list and the writer itself.

The live acquisition path reads the current Wikibase World registry, rejects
ambiguous hosts and non-root/non-HTTPS installations, uses the existing
public-address-pinned transport with no redirects, and validates the claimed
server, API script path, and actual default-content-model namespaces before
fetching a site. It tries only conventional registered API endpoints;
formatted and observed link URLs are never fetched. Manifest retrieval is
optional and uses the fixed same-installation REST path. Every selected source is
scanned through all API pages within the scope described below, including
HTTP and HTTPS page links and top-level claims on properties and indexed
source entities. Use `--exhaustive` to compare against all entity pages.

### What the link proves

The question is **does this site link to that installation?**, not whether
each destination still exists. Only online sources are scanned. Full discovery
makes **no requests to destinations**. Instead, match the observed host
against a single current Wikibase World HTTPS root (preferred, otherwise
normal), regardless of availability. Historical and shared host collisions
still block attribution. Check only the exact root (page links), conventional
`/wiki/Title` and `/entity/ID` routes, and narrowly scoped Wikidata predicate
and Commons file routes. No custom path guessing, redirect following or
namespace/existence claims about destinations. Unrecognised routes are held
individually; they do not invalidate unrelated links from that source.

- A current URL statement pointing at a Commons file, category or a MaRDI
  article is a **statement** link. A used, unambiguous formatter can also
  supply the URL. A formatter declaration alone is not a link.
- Wikidata's exact `/prop/direct/P…` RDF predicate URLs are recognized
  as a separate direct-property route only for the verified Q1 registry
  entry and canonical host. They count as link
  evidence, not an assertion that two properties are equivalent. Canonical
  HTTP and exact HTTPS twins count once; unknown RDF paths on other
  installations do not qualify.
- An independently authored ordinary page link is a **wiki-page** link,
  even when it points to an entity. A rendered URL on an entity does not
  become a second wiki-page link.
- A missing or redirected destination title can still establish a site
  link. This is not a working-link or entity-equivalence assertion.
  Unrecognised paths, ambiguous hosts and malformed entity routes do not
  qualify. References and qualifiers alone are insufficient.
- Commons file and category links qualify without admitting Commons
  as a source with local Item and Property namespaces.

The artifact records the route kind separately from any captured evidence
of page existence. The standalone [entity audit](link-audit.md) still uses
its stricter target-entity checks. Before writing, Addbot still re-reads
the two **Wikibase World** items, not the individual destination pages.

Within each worker, sources are processed sequentially: requests are spaced at least 0.5 seconds off Cloud and 1.25 seconds on Cloud. Cloud custom domains and unresolved historical Cloud hosting hints are paced conservatively; a single current non-Cloud host overrides historical hints (but not a wikibase.cloud hostname). A 429 triggers bounded retry waits (1, 2, 5, 15, 30, 60, 60, 60 seconds, respecting Retry-After; at most three one-minute waits). Subsequent requests use the slower pace. If another wait would exceed the deadline, retry budget or one-minute maximum, requests to that hosting service stop for the run, while independent hosts can continue. Missing siteinfo or partial responses
are held, never treated as negative evidence.

Independent property-role discovery runs first, even when a manifest exists.
Manifest bootstrap declarations require a matching origin/action/root
and compatible property datatype. Explicit contradictions in critical
roles quarantine manifest inference. A disputed mapping is not used to
identify a formatter automatically. Actual observed structured data links
are preserved. Qualifiers on a complete active formatter URL (for example,
language of work) are ignored for resolving its template. They are not
additional link evidence or a way to choose between conflicting URLs.
Other role, rank, malformed-template and target-identity checks are unchanged.
No local item or property ID is assumed to be a remote ID. Exact HTTP(S)
scheme twins for a validated same-host entity route can be recognized
through the site’s exact advertised routes, including Wikidata’s advertised
HTTP concept base (see [link-audit.md](link-audit.md)). Identical verified
source-page/entity routes count once, keeping raw snak evidence distinct.
The JSON artifact and job summary include scheme-variant counts and
review-only examples with registry/source/target entity and statement IDs,
not scraped URLs. Advertised canonical HTTP IRIs are not warnings. No
extra counterpart probes or URL changes are performed.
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
split, moved or deleted. Missing evidence is never a deletion signal.

## Legacy coverage comparison (review only)

The old event-driven tidy job and the older `sync:wikis` links action
queried HTTPS `exturlusage` in hardcoded namespace IDs 120 and 122,
up to 350 pages of 500 rows. They ignored Wikidata, Wikibase World,
the old registry and Wikimedia Commons as source or target hosts; Q3
and Q58 were skipped as sources. The event processor also accepted
`wiki.formattedExternalIdDomains`, but no producer of that field exists
in the available source tree or local shallow history. Its domain-based
pairing did not verify a target route or actual entity use. A separate
`cmd/tidy/fetch-external-links.js` asked for one unfiltered page of 500
rows, without those ignored-host exclusions. The old event and standalone
processors chose the first registered matching hostname; the rewritten
`sync:wikis` helper could match multiple registry items with the same
hostname.

The new report contains `observations.legacyReview` for each selected
source and corresponding aggregate counts in `summary.legacyReview`.
It matches **only already-captured rendered rows** against the known
registry hostnames, reports the old code paths separately, and gives
reasons when a host-level match lacks modern route evidence or does not
qualify as a typed positive relationship. Ambiguous hostnames are not
resolved by arbitrary ordering, and self links, unknown
installations, starter-page holds and disabled categories remain
review-only. The report includes item IDs and counts, never the raw
captured URLs. It cannot supply any new candidate or trigger an edit.
Existing P55/P56 claims are not changed. A hostname match is not
evidence of a data statement or even a working target wiki.

The comparison intentionally makes no extra HTTP requests. Modern
discovery includes the main and actual entity namespaces, not the entire
wiki. Absence is never a deletion signal. To replay several saved fixture captures and count unique
sources using their richest rendered capture, run:

```sh
node --import tsx cmd/compare-legacy-links.ts capture1.json capture2.json
```

This command uses the same discovery runner without network, and
outputs only registry IDs and aggregate review counts. For overlapping
source captures, an equal-size sample in the later input wins.

## Optional guarded forward additions

**Write edits** is off by default. With it off, the workflow only reports
results, even if you supply an allowlist. With it on:

- **Blank allowlist**: attempt all eligible missing forward links for the
  selected sources and enabled categories. The source limit counts wikis,
  not edits. A single wiki can produce more than five additions.
- **Optional allowlist**: restrict edits to 1–5 exact comma-separated keys
  such as `Qsource:P55:Qtarget` or `Qsource:P79:Qtarget`. Copy these from a
  dry run for a targeted edit. Invalid keys or disabled categories fail
  validation. A key that is no longer eligible is held, never substituted.

Every write run scans afresh. No eligible additions means no edits. This
workflow is manual; only write runs receive Addbot credentials.

The writer accepts only presently verified missing forward claims from
that run, not arbitrary allowlist keys. After the initial registry load
it refreshes recent changes before each write (rather than reloading every
site). It then freshly re-reads the exact registry endpoint items and
verifies canonical identity and base revisions, including any confirmed
own previous edits and legacy redirects. Valid additions for a source item
share one edit across both link types. Stale or duplicate targets are
skipped independently. Short summaries name the destinations; longer ones
give counts by type. Each statement has its own dated reference:

- P55 (links to Wikibase via statements): cite the source entity revision
  via Special:PermanentLink. For a derived link, include the revision
  of the property defining the formatter or target when available.
- P79 (links to Wikibase via wiki pages): Special:LinkSearch on the source
  wiki shows the destination hostname across schemes, filtered to the
  observed source namespace. This is a live search, not a frozen result.
- Reuse captured siteinfo and revisions. If the advertised article path
  is unsupported or the source entity lacks a revision, use a fixed query
  on the verified source Action API instead. Never copy scraped URLs.
  Keep all P21 URLs together with one P22 retrieval day. Readback checks
  the exact URL set including multiplicity, independent of order.

No sample counts are stored as total counts. Each edit is read back,
and unknown response or mismatch stops the run without blind retry.
The artifact reports edit totals separately from statement totals and
lists each key with its result and shared revision on success. An uncertain
edit marks all submitted keys failed, even if the server may have saved them.

## Local invocation

```sh
npm run --silent discover:links -- --limit=5 > link-discovery.json
npm run --silent discover:links -- --after=Q1470 --limit=5
npm run --silent discover:links -- --items=Q1284,Q2801,Q2921 --limit=5
npm run --silent discover:links -- --data-links=true --community-links=false
# Write all verified missing forward links from the selected site:
# npm run --silent discover:links -- --items=Q309 --write
# Or restrict the same run to a single addition:
# npm run --silent discover:links -- --items=Q309 --write --allowlist=Q309:P55:Q1
```

A local offline replay accepts `--fixture=path.json`, with `registry` (raw
registry identity rows), `claims` (raw current registry endpoint claims)
and `captures` (per QID: source LinkSite, target LinkSites, timestamp,
complete boolean, fullCoverage and limitations). It executes the same candidate selection,
cursor, pair grouping and claim planning as the live read-only CLI. It does
not perform network requests. Mock transport tests separately exercise
the acquisition path. The fixture may supply an explicit historical schema (community property
can be absent). Fixture mode cannot write. Legacy offline samples without
coverage metadata require the explicit `--sample-fixture` flag.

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

Each directional observation also reports per-type observations in the selected scope:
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

### Non-rendered formatter property uses

The full scan reads local entity claims even when identifiers do not
appear in the rendered URL index. It reconstructs links using verified
property semantics and actual non-deprecated main snaks. Formatter
declarations alone are not evidence. The former bounded backlink fallback
is only needed for old offline captures and comparisons.

For example the Fort Breendonk Wikibase uses external-ID P50 with local
formatter P3 to link to Wikidata. Its ordinary homepage link to Wikidata
says nothing about those data statements; the independent formatter use
scan can recover both directions of evidence for that source→target pair.
The regression fixture contains three publicly observed values, including
two distinct source entities referring to the same Wikidata entity Q36.
Distinct source links count as separate observations even with one shared
target ID, while a formatted statement and its duplicate rendered URL
are still one observation. No sample count is written as a total.

### Previously recorded links

The link job keeps the existing P55 (links to Wikibase via statements)
and P56 (linked from Wikibase) claims from its initial registry response.
This does not add network requests. In `recordedLinks.pairs`, a P55 on A
naming B and a P56 on B naming A are **one** recorded A → B pair. Their
separate occurrence counts remain visible, including one-sided records
and duplicates. No statement provenance or current link type is inferred
from those old values. All ranks are included for inventory purposes.

The comparison covers recorded pairs even when a source is outside this
batch, held, or has no positive evidence. Matching uses exact registry
IDs, not hostname guesses or inferred redirects. A pair not confirmed in
a limited scan is **not** a removal candidate. These records never feed
the writer. Offline fixtures without both claim arrays on every registry
item report the inventory as unavailable, not zero.

### Optional deeper legacy-only review

To investigate what the legacy hostname scans would have returned for
one exact registry site, set the dispatch field **legacy_pages** to a
number from 1 to 350 (for example, 5), with one QID in **items** and
**write** off. Leave the field blank for normal discovery; its request
budget is unchanged. This mode is independent of the data/community
switches and does not run modern property/entity/target verification
or make any write proposals:

```sh
npm run --silent discover:links -- --items=Q268 --limit=1 --legacy-pages=5
```

After verifying the registered source's Action API it requests the old
standalone query (one unfiltered page of 500 with API-default protocol
and namespaces) and, separately, up to the requested number of 500-row
HTTPS pages in old hardcoded namespaces 120 and 122. Continuation uses
both API tokens and rejects repeating/malformed tokens. The existing
same-origin, public-address-pinned transport paces requests, retains its
25-second request timeout, and uses the same bounded 429 recovery.
A 30-minute scan admission budget limits this opt-in diagnostic. The
report distinguishes complete, capped, failed, throttled and not-attempted
queries and keeps already observed positive hostname counts on a
partial scan. A completed HTTPS scan is still not a full claim census.

The public artifact shows only registry QIDs, host-match counts and
review reasons, not arbitrary hostnames, URLs, or continuation tokens.
The standby legacy query always stops after the first page, just as the
old standalone command did; it may be capped even when the paged event
query completes. No target site requests, edits, inverse additions or
automatic links follow this diagnostic. For offline replay, supply an
explicit fixture with `legacyCaptures` keyed by source QID containing
the separately captured scan metadata and internal hostname counts.

## Full acquisition for both dry runs and writes

No checkbox or command-line flag is needed. To run locally:

```sh
npm run --silent discover:links -- --items=Q268,Q3931 --limit=2
```

The source selection and data/community switches still apply. The optional
`--full` spelling is retained as a compatibility alias. Both ordinary modes
follow all pages within the following scope. A time limit, rate limit or
missing page produces an incomplete scan, not a smaller successful sample:

- Enumerate every local nonredirect Property (500 per allpages request).
  Read all of their statements, including the property pages as data sources.
  Identify URL properties and properties with formatter or target declarations
  using the existing role checks. No new labels imply link semantics.
- For groups of up to 50 such properties, exhaust linkshere (500 rows per
  response) across Item, Property and installed Lexeme namespaces. Deduplicate
  source IDs and read their real claims in batches of 50 with wbgetentities.
  A backlink is not evidence: references, qualifiers and other mentions
  alone never qualify. A missing or inconsistent page blocks the source.
- For community links, exhaust both HTTPS and HTTP exturlusage (500 rows per
  request) in namespace 0 only if it isn't an entity namespace.
- **Comparison** (CLI `--exhaustive`) instead lists every nonredirect entity
  in supported namespaces and includes rendered entity URLs. Use this to
  check for stale or missing index entries, which property-first cannot
  detect. A completed index traversal is not an entity census. Neither
  method publishes counts or treats missing evidence as grounds for removal.
- Every suspicious ordinary starter page needing source content, in
  50-page batches, using the same conservative starter policy.
- Matching **unambiguous registered destinations**, resolved locally.
  Target profile and entity request/check counters are zero for new scans.

Entity, rendered protocol, starter and target coverage are reported
individually. Complete means the selected acquisition scope exhausted
its cursors and checked its identified targets; it does not mean a
transactional snapshot or all possible semantic connections. Unsupported
namespace/content models, nested lexeme form/sense statements (as distinct
from top-level Lexeme claims), non-HTTP(S) links, unrecognized formatter
semantics, external/unverified or ambiguous installations, and changes
made during a long scan remain outside a complete-coverage claim. The
normal manifest/formatter and starter/identity checks still apply; old
hostname matches alone never become typed relationships.

A normal batch gives each source **up to five minutes**, for
source acquisition. Enter one explicit QID in `items` to retry a slow
source with the remaining run budget; `limit=1` alone is not a retry.
There is no checkpoint. Retries start over. Keep the `revisit` list even
when advancing the cursor. A nonempty full run with no completed source
fails after producing its report. Completing a scan with zero links is fine.

During ID listing, add up the 50-ID batches needed per namespace. Even
with zero network latency and the first request free, N fetches require
at least (N − 1) × the current request interval. If this no longer fits, stop listing
and report `size` without fetching those claims. This is a time lower
bound, **not** a link count. Neither site-wide page totals nor maximum
item IDs reliably count entities. Small sources can still hit the
`source-deadline` during slow requests or long URL enumerations.
Both cases are incomplete, not evidence that a link is missing.

A run-wide 40-minute external-request admission deadline (25-second
per-request maximum, shortened at deadline) leaves time within the one-hour
workflow to produce the report. Unrecoverable HTTP 429 pauses the affected hosting service for the run (all Cloud sites together, other installations by hostname).
Malformed/repeated cursors, missing source entities and unfinished phases are marked incomplete, with valid earlier
observations retained. A source that cannot be profiled is held. Very
large sites may need a separate run and still may exceed the runtime
budget. No incomplete or completed scan authorizes deleting existing links.

Default offline fixture replay requires captured full-coverage
metadata; an ordinary bounded fixture is held rather than mislabeled
as exhaustive.

## Manual batches across the registry

Use **Wikibase link discovery batch** in Actions for large runs. This is a
manual workflow only. Choose Random (default) with a limit of 250 distinct
wikis, or All to select every currently eligible source, ignoring the limit.
The selection is random without replacement within one run; no previous-run
bookmarks, sampled claims or scheduled triggers. The existing link-discovery
workflow still accepts specific IDs, a cursor, and the comparison options.

Leave Write edits unticked to dry-run. Tick it only for verified forward
additions. Every shard scans its assigned sources in full and writes its
own completed source immediately; no separate approval/merge of proposals.
At most two shards run concurrently. Normally each gets 15 sites, with a
90-minute scan budget and 120-minute job timeout. The existing five-minute
source limit remains; retry slow sites individually in the original workflow.
Cloud requests are conservatively paced across the two runners; each
worker independently handles rate limits and uses the 429 recovery policy.

The planner reads one registry snapshot and stores only the identity fields
needed for reconciliation, including historical host blockers and the
initial server timestamp. Workers refresh recent changes since that time
before scanning and before edits. Plans older than 14 days are rejected rather than relying on potentially expired recent changes. Positive evidence is replanned against
fresh revisions; changed identity or stale endpoint claims are held. Each
source belongs to exactly one shard; only source-local forward additions
are allowed. The regular and batch link workflows cannot overlap. Other
bot workflows retain their own locks; existing identity/revision verification
may defer a source if other edits touch it.

Use each worker's summary or the final batch summary for completed and
revisit IDs and proposed/written additions. Missing or unfinished shards
are reported as revisit, not considered complete. The evidence artifacts
contain the per-source reports; the final summary downloads only the small
shard summaries. Re-running failed jobs uses the original plan and fresh
guards; duplicate additions are not written again. A full sweep may span
many hours and is not a promise to finish sites that exceed budgets or
throttle. No counts, deletion or inference from missing links are written.

### Nonstandard Action API paths and interwiki links

The full link job first tries /w/api.php and /api.php. If neither is a verified
local repository it reads the registered site's homepage once to discover the
MediaWiki EditURI. It accepts a public same-origin HTTPS script path and
rechecks the advertised server, script path and entity namespace models. It
never sends requests to an arbitrary advertised host. This handles DataTrek's
/dt/api.php without a per-wiki override.

Namespace-zero pages can also use interwiki markup (e.g. [[wikidata:Q624005]]).
The full scan resolves these links using generator=allpages and prop=iwlinks
with iwprop=url, respecting continuation, throttling and the same time budget.
It treats the returned URL as ordinary page evidence, not entity statement
support, and applies the existing starter filtering. A page/URL already found
through exturlusage is not counted twice. A resolved `mh:fallenstar` link to
`https://fallenstar.miraheze.org/wiki/` is evidence of a site-level link,
but only when the source API provides that exact prefix, wiki name and URL.
A plain empty article URL is not evidence; an explicit site-root URL on the
same source page is not counted again. Site-level interwiki API references
use `iwprefix=mh` and the exact wiki name in `iwtitle`, so the cited link is
visible even on a page with thousands of other interwiki links. For interwiki-only page evidence the
reference uses the source page's iwlinks API response, since Special:LinkSearch
only shows ordinary external URLs. Interwiki coverage is recorded separately.

On a verified installation, links to File pages via its advertised index.php
script (including a positive page selector for scanned documents) are also
recognized. Arbitrary query routes, actions and non-File titles remain held.
