# Miraheze import

Run **Miraheze import** on main (manual only). Leave **Write edits** unchecked
for the first run. The [workflow](../.github/workflows/miraheze-import.yml)
uploads a JSONL report and never changes existing items. It replaces the
paste-based importer; Google and URL lists remain in Rewrite Wiki Import.

    npm run import:miraheze -- --filter=99sts --limit=1
    npm run import:miraheze -- --limit=25 --after=99stswiki

- Filter is an optional case-insensitive hostname substring. The directory
  and Wikibase World registry are always read in full for collision checks.
- Limit is an optional positive integer cap on new candidates to verify; default is all (blank or `all` in the workflow). It is **not** the
  number of directory entries or configuration records to read. Resume
  after the summary's last database name in English sort order. An
  unverified site consumes a slot. Retry it directly with a hostname
  filter and no after value. On interruption, rerunning from the beginning
  is safe: existing records do not consume slots.
- Only enable writes after inspecting the dry run. Locally this requires
  --write and the TARGET_WIKIBASE_USERNAME and TARGET_WIKIBASE_PASSWORD
  Addbot credentials for https://wikibase.world. A write run discovers
  candidates afresh, not from a previous artifact.

## Evidence and safeguards

1. Read Miraheze Meta's [WikiDiscover API](https://meta.miraheze.org/w/api.php?action=paraminfo&modules=query%2Bwikidiscover&format=json)
   in pages of 500. Even a full page can say batchcomplete; advance the
   offset until a short or empty page. Reject repeated databases, warnings,
   invalid counts and unexpected continuation. Offset pagination is not an
   atomic snapshot; absence is **never** evidence of deletion.
2. Ask [ManageWiki](https://meta.miraheze.org/w/api.php?action=paraminfo&modules=query%2Bwikiconfig&format=json)
   for extensions on public, open, unlocked sites in groups of 50. A
   missing response stops the import. Only wikibaserepository qualifies,
   not wikibaseclient. An existing record here means matched in World,
   **not** that we contacted or confirmed the running software on that site.
3. Reserve directory and default hosts against each other and World URLs,
   main pages and aliases including historical ranks. New custom domains
   need review. For unambiguous new default hosts only, query siteinfo
   on the advertised HTTPS host without redirects, checking server, main
   page origin, script path, sitename, database identity, WikibaseRepository
   and a local wikibase-item or wikibase-property default content model.
   Requests across the farm are serialized at least 1.25 seconds apart,
   with bounded 429 backoff. A 403, 404, redirect or timeout cannot mark
   anything offline.
4. In live mode recheck directory and configuration for each creation and
   refresh changes in World since the registry scan. Stop on write error;
   check history before retrying. This is not a lock against concurrent
   third-party edits. New items record URL, host, site type, sourced
   inception date and dated, sourced online status. A hostname alias is
   included when the label uses the site name.

The report separates closed/private/locked, unmatched, identity conflicts,
reused names, missing repository configuration and failed probes. Only an
explicit deletion with timestamp, matching URL, host, site type and matching
day-precision inception can produce review-deleted. This is **not** a claim
of permanent deletion. Existing statuses are always review-only.
