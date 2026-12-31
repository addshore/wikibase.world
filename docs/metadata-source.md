# Reading Wikibase Metadata

Use `loadMetadata(knownIds)` from `src/rewrite/sources/metadata.ts` for discovery and matching in the same pass.
This is a source adapter, not a job. No schedule, wiki writes or credentials are needed.

- `listed`: one validated directory response with the reuse filter off. This still excludes some installations.
- `extra`: records returned by direct lookup for existing IDs absent from the directory.
- `unresolved`: malformed IDs or explicit nulls. Keep existing claims for review. Do not infer deletion.

Direct reads are serial, at most three IDs per request, with two seconds between batches. A GraphQL connection overload can return HTTP 200 with null or partial data. Discard that response and retry the same query after 5, 15 and 30 seconds. HTTP 429/502/503/504 follow the same policy. Longer Retry-After delays take precedence; a wait over two minutes stops the read. A rejected read must never be used as an empty or partial source.
