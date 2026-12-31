# Wikibase Metadata import

Run Actions → Wikibase Metadata import. It is manual and dry-run by default, and uses the same bot concurrency group as the other imports and snapshot jobs. No independent audit workflow.

It inventories all World non-redirect items (including all ranks of URL/ID statements), reads the Metadata directory and resolves known IDs omitted from that list directly. Existing IDs are never removed or changed, including legitimate multiple IDs, deprecated statements and direct-only records. Unmatched sites are **creation proposals for investigation**, not automatic creations. Historical URLs, custom domains, multiple IDs, and potential collisions are review-only.

The initial write scope is deliberately restricted to exact default HTTPS Wikibase Cloud base URLs corroborated by a unique Cloud registry ID, Metadata Action API URL, Wikibase World claims and a live public siteinfo check confirming Wikibase and the recorded advertised main-page URL (siteinfo; it does not follow the main-page redirect). This uses the Cloud directory once as independent identity evidence. A Metadata ID alone is insufficient. Verification is capped at 25 candidates per run; the full discovery report is preserved in the artifact.

Example dry run:

```sh
npm run import:metadata -- --limit=10
```

Review the JSONL artifact and copy only the exact pairs approved by a human (e.g. Q123:456). To write, set the `pairs` input and check `write`; `limit` must be at least the number of pairs. No "write all" mode. A second complete registry and Metadata read, direct ID recheck and fresh siteinfo verification must agree with the initial selection before any edits. Target revision is checked immediately before each edit and sent with the additive P53-only request. Read back the exact returned revision and require exactly the intended single normal P53 value. The JSONL artifact records each attempted pair, reported write revision, and confirmed link; an unconfirmed write stops subsequent writes. No writes to other properties, no deletions or replacements, and no creation yet. A failed or ambiguous write stops the run; review the artifact and entity history before retrying. External edits can still race between registry enumeration and writes; there is no dataset-wide lock against other editors.

The reader fails closed on incomplete responses; missing directory entries never establish unavailability. Fixture and injected writer tests exercise discovery, refusal and the write plan without wiki credentials.
