# Availability review (dry run only)

Run **Availability review** manually with 1–20 comma-separated Wikibase World
item IDs, or run locally after `npm ci`:

    node --import tsx src/rewrite/cli/availability.ts Q1475,Q2378,Q986

No credentials, editing switch or scheduled writes. The JSON report includes
a UTC observation time, the current ranked status, decision and URLs checked.

- Previously offline sites are unchanged. Cloud and Miraheze identities
  belong to their own directory checks, not this fallback.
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
