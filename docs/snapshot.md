# Addbot snapshot pilot

Collect current Wikibase software and statistics. Dry-run is the default; the guarded write pilot can update only Q24 and Q371.
This job is independent of the legacy scripts and general synchronizer.

- [GitHub Actions definition](../.github/workflows/snapshot.yml) and [workflow runs](https://github.com/addshore/wikibase.world/actions/workflows/snapshot.yml)
- [CLI entry point](../cmd/snapshot.ts), [scraper and planner](../src/snapshot.ts), [guarded writer](../src/snapshot-write.ts), [scraper tests](../test/snapshot.test.ts), [writer tests](../test/snapshot-write.test.ts)

| Property | Source field |
| --- | --- |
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

The pilot accepts up to 25 explicitly selected Wikibase World IDs per run.
It reads current claims using the Action API (`wbgetentities`), requiring an
item describing a Wikibase (P3) and one unambiguous, non-deprecated P1 URL.
No SPARQL endpoint or credentials are involved in dry-run mode.

For each wiki, it finds the likely Action API path without following a
cross-host redirect or falling back from a nested installation to another
wiki on the host. It requests `siteinfo` (general, statistics, namespaces),
then combines the first property page and latest new-item recent change
into a single API request. Remaining property pages are paginated up to
50,000; partial counts are omitted. If no recent creation is available, it
tries the creation log. Latest creation is a useful heuristic for highest ID;
lower estimates are flagged rather than replacing the previous high-water mark.

JSON lines report observed values, API location, request count, elapsed time,
and planned additions/updates, unchanged values, review cases and unavailable
fields. Multiple, qualified, sourced or non-normal-rank claims are flagged
rather than replaced. No claims are deleted. A failed scrape is not evidence
that a wiki has permanently closed.

The Action runs manually or as a bounded smoke test on the pilot branch
or when this code changes in a pull request. No scheduled run is enabled.
The workflow attaches the JSONL plan.

## Guarded write pilot

The write step uses the existing Actions secrets `WORLD_USERNAME` and
`WORLD_PASSWORD` as Addbot, only against Wikibase World, and only on Q24
and Q371. The first pilot updates existing ordinary statements in one
atomic edit per item, with a fresh revision check and `baserevid` to
detect competing edits. It does not add or delete claims or overwrite
sourced, qualified, multi-value, non-normal-rank or unusual quantity claims.
No credentials are provided to the read-only workflow or pull requests.
The one owner-approved branch push is restricted to the two named items;
manual writes subsequently require the explicit write input. No automatic
schedule is enabled. Review the write result and agree update frequency
and numeric thresholds before expanding the pilot.
