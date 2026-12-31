# Wikibase Metadata import

Run Actions → Wikibase Metadata import. Manual runs are dry-run by default; the default workflow input is `limit=all`. The workflow shares the bot concurrency lock with Cloud import and snapshots. A weekly Tuesday 03:43 UTC scheduled run is disabled unless the repository variable `METADATA_IMPORT_SCHEDULED_WRITE` is explicitly set to the string `true`. No variable is created by the workflow.

It inventories all World non-redirect items (including all ranks of URL/ID statements), reads the Metadata directory and resolves known IDs omitted from that list directly. Existing IDs are never removed or changed, including legitimate multiple IDs, deprecated statements and direct-only records. Unmatched sites are **creation proposals for investigation**, not automatic creations. Historical URLs, custom domains, occupied IDs and potential collisions are review-only.

The write scope is restricted to exact default HTTPS Wikibase Cloud base URLs corroborated by a unique Cloud registry ID, identity claims, Metadata Action API URL and one live public siteinfo check confirming Wikibase namespaces, canonical server, advertised main-page URL on the same canonical origin, script path and concept base URI when present. The API must not redirect. The advertised main page is siteinfo, not an independently followed HTML redirect. A changed main-page title on that same clean /wiki/ path is recorded separately as a stale-main-page informational event; it does not block an otherwise verified P53 link. Missing, ambiguous or invalid P49 claims and unsafe or different-origin advertised paths still block linking. P49 is never changed by this importer. A Metadata ID alone is insufficient. Normal public Cloud sites named “test” are still eligible; other Metadata wiki types and non-Cloud hosts are not probed.

Examples:

```sh
npm run import:metadata -- --limit=all              # dry run
npm run import:metadata -- --limit=all --write      # all eligible, validated missing links
npm run import:metadata -- --limit=100 --write      # up to 100 candidates
npm run import:metadata -- --pairs=Q123:456 --write # exact reviewed pair
```

Write is explicit: supply a positive limit, `all`, or exact pairs. A second complete World and Metadata read must agree with the initial selection before any edits. Cloud is read once; each selected site is scraped only once, after the fresh plan in write mode. Missing direct IDs are resolved in small retryable batches, never interpreted as deleted. Individual identity/revision/availability mismatches are held and logged rather than stopping independent candidates. An incomplete directory or guard request fails closed.

A recent-changes guard takes the World server timestamp before the fresh registry read, then checks at the first candidate and every 100 candidates. It reads all continuations with a two-minute overlap and maxlag guard, re-reads changed entities in batches and recomputes collision checks. Exact revisions confirmed by this run are ignored. Deleted or redirected entities retain their old identity claims as conservative blockers. The target revision is checked immediately before each edit and supplied with the additive P53-only request. Readback requires the exact returned revision and precisely the intended single normal P53 value. The JSONL artifact records attempted pair, reported revision and confirmed link; any unconfirmed write halts subsequent writes. Library automatic POST retries are disabled, so a lost response cannot trigger a blind repeated append. No cross-user atomic uniqueness lock exists, so external edits can still race between guard checks and writes. Re-run after any interruption; completed P53 links are then occupied and not touched again.

The run checks sites sequentially, pacing by one second, with existing public DNS pinning, bounded requests and World rate-limit backoffs. A 5.5-hour internal budget leaves time for artifact upload in the six-hour job. Site HTTP 429 defers that site and backs off for at least 15s (respecting Retry-After); a longer than two-minute wait or twelve consecutive failures stops incomplete with a nonzero exit. Intentional limit remains a normal successful run. A complete artifact includes all discoveries, held reason codes, deferred count and per-pair recovery marks. No edits to other properties and no creation, deletion or replacements.

Fixture and injected writer tests exercise discovery, full selection, guard, refusal, idempotent reruns and the raw write plan without wiki credentials.
