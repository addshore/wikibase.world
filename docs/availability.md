# Availability review (dry run only)

Run **Availability review** manually with `online`, `offline`, or 1–20 comma-separated Wikibase World
item IDs, or run locally after `npm ci`:

    node --import tsx src/rewrite/cli/availability.ts Q1475,Q2378,Q986

No credentials or editing switch. Wednesday 05:23 UTC checks current online
and read-only standalone wikis; the first day of each month at 05:23 UTC
checks both offline statuses for possible returns. Neither scheduled nor
manual runs make edits. Both full selections enumerate the complete registry through the existing bounded HTTP 429 retry transport; historical or deprecated Wikibase types are not probed. The JSON report includes
a UTC observation time, the current ranked status, decision and URLs checked.

- Cloud and Miraheze online identities belong to their own directory importers.
  Offline recovery checks reuse the complete Cloud list and match both URL
  and numeric ID; Miraheze checks batches of 50 known default-domain
  database names via WikiDiscover and ManageWiki. Custom Miraheze addresses
  without known database names are held. A provider failure stops that
  directory check and is reported separately, not treated as absence.
- Directory presence is only a gate to a siteinfo request. A detected local
  entity namespace and Wikibase Repository extension warrant human review,
  not an automatic return to online: names and domains can be reused. A mismatch between a recorded day-precision P5 (inception) and the Miraheze directory creation date is explicitly reported as possible name reuse without probing the new site.
- For other unambiguous online Wikibases the job checks the common Action API
  paths, then the recorded base URL. Same-host siteinfo indicates reachable
  MediaWiki, not necessarily an active Wikibase repository. It stops as soon as the evidence is
  inconclusive. 403, redirects, timeouts, errors and unrecognised pages never
  establish absence; nor does a successful HTTP response prove recovery.
- Three short plain-text not-found responses with HTTP 404, as observed at LOSH, propose
  P13 (availability status) → Q72 (offline indefinitely) for review only.
  These paths share infrastructure and can fail together. Confirm separately
  at another time or on another network before changing the preferred rank.
  Retain prior status history. Never infer permanent deletion from these URLs.

See [Cloud import](cloud-import.md) for provider-specific recommendations.
