## Your pass: independent verification (read only)

You did not write this code. Judge it against the contracts, not against the design or the implementer's report. Read `changes.diff` and `checks.txt` in the run folder, then the changed files in full, and `checks-before.txt` to tell new failures from old ones.

Try to show that each of these is wrong:
- no path in any run mode still reads Obs AQI DB observations, or falls back to them;
- a failed, partial or truncated IngestDB read can never reach the upsert, where a missing series would overwrite earlier results with `not_enough_data`;
- hour-ending window and following-midnight boundary, hourly average before daily mean, value filters and eligibility;
- readiness per pollutant: window, ratio, and empty or failed results counting as not ready;
- backfill keeps R2 first and fails closed on R2 integrity errors, and uses IngestDB only with coverage evidence;
- `dry_run` reads IngestDB only, passes `p_dry_run` true and writes no status rows or publications;
- eligible set mismatches are reported, never silently dropped;
- the two clients use only their own settings, and no secret can reach a log or report;
- SQL is valid PostgreSQL, grants `service_role` only, sets a safe `search_path`, and the migration matches the canonical file;
- the workflow still works for every run mode and its task health steps are unchanged.

Then give a table of every MUST in the three future sections: met, not met or cannot tell, with file and line.

For each finding give an ID, severity, file and line, the exact trigger, what would go wrong and a small fix. Finding nothing is a valid result.

End with one plain line: `VERDICT: FIX` if anything needs changing, otherwise `VERDICT: PASS`.
