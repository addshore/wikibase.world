# Addbot Wikibase snapshots

Collect current Wikibase software, statistics and supported entity types. Dry-run is the default; explicitly enabled writes add or update software, add or update exact counts and append confirmed missing supported types on all eligible Wikibases or selected items.
This job is independent of the legacy scripts and general synchronizer.

- [GitHub Actions definition](../.github/workflows/snapshot.yml) and [workflow runs](https://github.com/addshore/wikibase.world/actions/workflows/snapshot.yml)
- [CLI entry point](../cmd/snapshot.ts), [scraper and planner](../src/snapshot.ts), [guarded writer](../src/snapshot-write.ts), [scraper tests](../test/snapshot.test.ts), [writer tests](../test/snapshot-write.test.ts)

| Property | Source field |
| --- | --- |
| [P12 – supported entity types](https://wikibase.world/wiki/Property:P12) | siteinfo namespaces.defaultcontentmodel; append missing positively observed types only |
| [P57 – MediaWiki version](https://wikibase.world/wiki/Property:P57) | siteinfo general.generator |
| [P58 – number of properties](https://wikibase.world/wiki/Property:P58) | allpages in the property namespace |
| [P59 – number of edits](https://wikibase.world/wiki/Property:P59) | siteinfo statistics.edits |
| [P60 – number of users](https://wikibase.world/wiki/Property:P60) | siteinfo statistics.users |
| [P61 – number of active users](https://wikibase.world/wiki/Property:P61) | siteinfo statistics.activeusers |
| [P62 – number of pages](https://wikibase.world/wiki/Property:P62) | siteinfo statistics.pages |
| [P67 – highest item ID](https://wikibase.world/wiki/Property:P67) | latest new-item Recent Changes event, with creation-log fallback (heuristic) |
| [P68 – PHP version](https://wikibase.world/wiki/Property:P68) | siteinfo general.phpversion |
| [P69 – database type](https://wikibase.world/wiki/Property:P69) | siteinfo general.dbtype |
| [P70 – database version](https://wikibase.world/wiki/Property:P70) | siteinfo general.dbversion |

## Run

```sh
npm ci
npm run snapshot -- --items=Q1,Q13,Q24,Q371
```

Use `--all` to enumerate the registry's non-redirect item pages; alternatively select up to 25 explicit IDs.
It reads current claims using the Action API (`wbgetentities`), requiring an
item describing a Wikibase (P3) and one unambiguous, non-deprecated P1 URL.
No SPARQL endpoint or credentials are involved in dry-run mode.

For both selections, the same registry read checks P13 (availability) **before**
contacting a site. Preferred statements win over normal; deprecated ones are ignored.
Online and read-only wikis stay eligible, as do sites with no current status.
The report separates permanently or indefinitely offline sites (`offline`)
from conflicting or unrecognised statuses (`availability-review`). Neither group
is contacted or edited. A selection consisting entirely of offline sites is a
successful no-op. Snapshots never change availability.

External wiki requests allow only public HTTP(S) addresses, pin DNS resolutions, and follow only same-host redirects. For each wiki, it finds the likely Action API path without following a
cross-host redirect or falling back from a nested installation to another
wiki on the host. It requests `siteinfo` (general, statistics, namespaces),
then combines the first property page and latest new-item recent change
into a single API request. Remaining property pages are paginated up to
50,000; malformed, duplicate, warned or partial counts are omitted. If no recent creation is available, it
tries the creation log. Latest creation is a useful heuristic for highest ID;
lower estimates are flagged rather than replacing the previous high-water mark.
P12 is inferred only from explicit namespace default content models
(`wikibase-item` → Item/Q51, `wikibase-property` → Property/Q52,
`wikibase-lexeme` → Lexeme/Q53, `EntitySchema` → EntitySchema/Q136).
Namespace names or numbers do not establish support. Malformed namespace
responses or duplicate recognised models make P12 unavailable; unknown
models are ignored, and absence is never evidence a previously recorded
type is unsupported. No extra API request is needed. Distinct normal
item-valued P12 claims (including other types and existing references) are
preserved, and only missing confirmed IDs are appended. Duplicate,
qualified, conflicting, non-value, malformed or non-normal-rank claims
are review-only. P12 makes no changes to other claims.
Numeric snapshot claims retain the legacy logarithmic update threshold
(Math.abs(log10(observed) - log10(current)) >= 0.5, roughly a 3.16-fold
change). Zero/non-zero transitions are updated, except that lower P67
estimates still require review. The exact observed value is stored when
an update is warranted; values are not rounded. Below-threshold observations are reported as unchanged
with a reason in the JSONL output.

Software statements (P57, P68, P69, P70) are added if absent or updated
when different, using the same siteinfo request. New versions must start with
a positive major and numeric minor version; release suffixes are accepted.
Unknown database engines and malformed values are held for review on additions.
Existing software statements retain the previous guarded update policy.
Absent fields do not produce writes.


JSON lines report observed values, API location, request count, elapsed time,
and planned additions/updates, unchanged values, review cases and unavailable
fields. Multiple, qualified, sourced or non-normal-rank scalar claims are flagged
rather than replaced. P12 is handled as an append-only set as described above. No claims are deleted. A failed scrape is not evidence
that a wiki has permanently closed.

The Action runs on main every Monday at 03:00 UK local time
(Europe/London), with `--all --write` using the existing guarded write path.
Manual runs remain dry-run by default, with an explicit write checkbox.
Pull requests run tests only. The actual snapshot and Cloud import jobs share
a concurrency group so they cannot overlap and pending runs are queued;
PR tests do not use that group. Scheduled starts are best-effort and the
existing fail-closed write rules and timeout remain in place, including on
rate-limit errors. The workflow attaches a
JSONL artifact including skipped/failed items and edits. Four scrapes run
concurrently; writes are serial and paced.

## Guarded writes

The write step uses the existing Actions secrets `WORLD_USERNAME` and
`WORLD_PASSWORD` as Addbot, only against Wikibase World. It updates existing
ordinary statements in one atomic edit per item, with a fresh revision
check and `baserevid` to detect competing edits. Dry runs apply the same selection as writes.
Missing P58–P62 counts are added when observed and valid, including zero. Missing P67 highest item IDs are review-only since they are heuristic. The writer never deletes claims or overwrites
sourced, qualified, multi-value, non-normal-rank or unusual quantity claims. Automatic POST retries are disabled to avoid duplicating a claim after a lost write response. Unreachable wikis are skipped. An uncertain
write stops the run; inspect history before rerunning. No credentials are
provided to pull requests or read-only runs.

Select `all` and check `write` in the Actions workflow to run the full job.
