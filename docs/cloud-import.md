# Wikibase Cloud import

[GitHub Actions workflow](../.github/workflows/cloud-import.yml) ·
[CLI](../src/rewrite/cli/import-cloud.ts) ·
[Planner](../src/rewrite/cloud-import.ts)

This is independent of the general rewrite importer and snapshot workflow.

```sh
npm ci
npm run import:cloud -- --limit=10
npm run import:cloud -- --filter=example.wikibase.cloud
```

Manual runs default to a read-only dry run against Wikibase World and verify
all new candidates. Blank or `all` in the workflow means all; optionally set a positive integer limit to cap new-site verification. Confirmed absence/status updates are not capped by this limit.

Scheduled runs are at 12:17 UK local time (Europe/London) on alternate UK
calendar dates starting 1 January 2027. GitHub triggers a lightweight daily
gate; it permits the importer only on eligible dates, including across
month/year boundaries and daylight-saving changes. Scheduled runs explicitly
enable Addbot write mode for all eligible candidates, subject to existing verification and safety gates.
GitHub scheduled starts are best-effort. The actual import and snapshot jobs
share a concurrency group: no two run together, and pending jobs are queued
rather than replaced. Skipped gates and snapshot PR tests do not use that
group.
The filter and limit only select output/verification after obtaining a full
provider listing and registry inventory. Every plan row includes evidence and
matching registry items in the JSONL artifact.

- The public [Cloud directory API](https://www.wikibase.cloud/api/wiki) reports
  provider ID, hostname and site name, with pagination metadata. Fetch all
  pages (maximum 100 per request), reject missing/empty/inconsistent pages,
  changed totals and repeated IDs. A failed listing yields no write plan.
- Read Wikibase World's Action API directly (not SPARQL) to include all recorded
  provider IDs and hostnames, including historical/conflicting values.
- **Existing:** a unique exact provider ID (P54) and normalized hostname (P1),
  hosted by Q8, type Q10 and active Q54. A single normal or preferred
  availability status is current; one preferred statement may coexist with
  distinct normal historical statuses, regardless of order. Other or malformed
  rank combinations remain review-only. No update and no request to the site.
- **New:** neither ID nor hostname occurs in the registry. Verify only those
  new sites using the public Action API; require Wikibase namespaces and
  the expected host. Use the provider name/domain, P1 site, P2 host,
  P3 type, P13 active, P54 provider ID and P49 main-page URL when confirmed.
  The new P13 statement is normal rank, with P50 (as of) set to the UTC day
  of successful verification and one reference containing the exact siteinfo
  API URL (P21) and that same date (P22). The dry run shows this same claim.
- **Review:** duplicate/conflicting identity, missing ID, changed host/domain,
  differing activity status or failed candidate verification. Never merge,
  modify a conflicting P54 or reactivate a historical installation.
- **Absent:** an existing Cloud-linked installation that is not present in
  the complete public listing, except those already marked permanently
  offline. The listing is not evidence of deletion for custom domains, unclear identity or historical hosting. For an exact default Cloud origin, both the numeric ID and domain missing from two complete listings is treated as deletion under the Cloud policy.
  Existing absence rows are separated in the artifact and Actions summary by
  recommended follow-up:
  - **cloud-domain-check:** uniquely identified current active Cloud wiki on
    an exact single-label `*.wikibase.cloud` hostname. For HTTPS root URLs,
    if both the unique hostname and numeric ID are absent, report a
    `proposedAvailability` of P13 (availability status) →
    Q57 (offline permanently). The report retains the listing URL and
    timestamps. The write run repeats the complete provider listing and registry
    check before applying proposals; it requires consistent identity and holds
    status writes if the inventory shrinks/grows by >5%, has <100 records, or
    >10% of known active default sites are proposed for deletion.
    Existing historical URL/host/type claims remain blockers when found in
    the listing, while the unique best-ranked current identity determines
    eligibility. A custom current URL or host is held.
    Each status edit uses the fresh entity revision, adds/promotes Q57 at
    preferred rank, preserves previous statements and evidence, adds the
    provider listing URL and observation date (not a deletion date), and
    verifies the saved revision and claim delta. Any uncertain attempt stops
    the run; the new-site limit never truncates absence proposals.
  - **custom-domain-check:** equally unambiguous current Cloud identity on
    a custom/non-default hostname; independent URL and installation
    verification is needed.
  - **not-current:** the currently ranked host is not Cloud (historical
    Cloud identity) or the currently ranked status is permanently offline.
  - **ambiguous:** identity, hosting, provider ID, hostname or current status
    is unclear, so it is not a status-check candidate.

  Full recorded site, host, ID and status values remain visible; the ranked
  hints are for this report only and never weaken matching protections.
  The importer does not probe existing sites in any category.
- **Deferred:** a new candidate outside the verification limit.

Only write mode creates verified new items or applies confirmed default-domain status updates; it is enabled automatically for
scheduled runs or explicitly via the manual checkbox. It requires
Wikibase World Addbot credentials (`TARGET_WIKIBASE_USERNAME`,
`TARGET_WIKIBASE_PASSWORD`), provided by workflow secrets. Before creation,
the registry is re-read for conflicts introduced while verifying. This does
not lock out other users' simultaneously created items. A failed registry read
(in either the initial or pre-write recheck pass) still stops the import:
the error identifies the pass, failing batch number and item IDs, HTTP
status if available, and Retry-After if provided, without response bodies.
Both registry passes share a serialized GET transport, with at least two
seconds between request starts (including namespace, enumeration and entity
reads). On HTTP 429 it retries up to three times: respect Retry-After in
seconds or HTTP-date form, otherwise wait 15, 30 and 60 seconds. A single
request's entire retry budget is three minutes; a Retry-After delay that
exceeds the remaining budget stops the run, never retries early. Each
attempt retains its own timeout. Cloud registry enumeration uses this same
429-only retry policy instead of the snapshot helper's nested retries.
Other non-429 errors stop the read; retries and final failures are logged.
The writer is not passed this transport. Apart from the guarded default-domain
availability updates above, no existing statements are edited, deleted or merged.

For lifecycle decisions, inspect the evidence in the report and separately
confirm the identity and state of an installation. Do not use the retired
legacy `cmd/import-cloud.js` to apply lifecycle changes.
