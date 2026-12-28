## Your pass: design (read only)

Produce the implementation design that the next pass will follow exactly.

1. Trace every way the WHO job reads Obs AQI DB observations, directly or through a database function. Include readiness, daily refresh, chunked `dry_run`, boundary observations and boundary identity. Read the SQL definitions, not only the worker.
2. Inspect the existing IngestDB `uk_aq_public` functions and their grants. Reuse one where it truly meets the contract. Otherwise design the smallest new interface, with exact signatures, return columns, grants, and the canonical file and migration that own it.
3. Settle, with exact rules:
   - how truncated, partial or failed reads are detected so they never reach the upsert;
   - what evidence shows IngestDB holds a full WHO window;
   - how a difference between the IngestDB and Obs AQI DB eligible timeseries sets is detected without reading Obs AQI DB observations;
   - how each run mode reports its target and boundary sources, and who reads the current source values (search `TEST-uk-aq-ops` and `TEST-uk-aq.github.io`).
4. Settle the configuration. The worker needs `SUPABASE_URL` and `SB_SECRET_KEY` for IngestDB, added to the WHO run step only. The same workflow already sets `SUPABASE_URL` to the Obs AQI DB address in its task health steps: leave those as they are and make sure neither database's settings can stand in for the other's. Check any other caller of the worker.
5. List every MUST in the three future sections and say which step satisfies it.

Where the contract leaves a choice open, take the safer option and record it. Use STOP only if the contract cannot be met as written.

Give the steps in order, by file and function, then the risks and the choices you made.

End your report with these two blocks, as plain text with no formatting:

FILES:
TEST-uk-aq-ops/path/to/file
TEST-uk-aq-schema/path/to/file
END FILES
VERDICT: PROCEED

Use `VERDICT: STOP` instead if work must not start. The FILES block is the complete list of files that may be edited or created: the next pass cannot write to anything else. List one path per line, including new files by their final names (a migration is `schemas/migrations/YYYYMMDD_NNN_ingest_<name>.sql`), READMEs and existing tests that will need changing.
