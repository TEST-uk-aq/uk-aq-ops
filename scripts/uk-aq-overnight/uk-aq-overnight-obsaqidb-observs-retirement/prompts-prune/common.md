# UK AQ TEST: Prune Daily without the Obs AQI DB observation copy

This is stage 3 of retiring the Obs AQI DB observation copy. Prune Daily must stop comparing, repairing and recording receipts for Obs AQI DB observations. It controls permanent deletion from IngestDB, so every other safeguard must survive unchanged.

This is one pass of an unattended run. Nobody can answer questions. Your current directory holds the TEST repositories.

## Read first
- `TEST-uk-aq-ops/AGENTS.md` and `TEST-uk-aq-ops/workers/uk_aq_prune_daily/AGENTS.md`
- `TEST-uk-aq-system-docs/system_docs/r2_history/prune_daily_no_obsaqidb_observation_copy_contract.md`. This is the requirement and it takes precedence over older wording.
- The contracts it names, for everything that must stay.
- `TEST-uk-aq-system-docs/plans/2026-11-21 ObsAQIDB Observation Retirement/PLAN.md`, Stage 3 only. Background: the contract wins.
- `prune-map.md` in the earlier run folder `~/uk-aq-who-ingestdb/`, if present, is a useful map. Verify it against source.

## Limits
- Stage 3 only. Leave alone the Obs AQI DB writer, database functions and schema, stored data, partition maintenance, dashboards, Station Snapshot, WHO, Phase B publication behaviour, retention settings and schedules. Unreachable code inside Phase B that mentions Obs AQI DB stays.
- Never edit `system_docs/`, `AGENTS.md`, `CLAUDE.md`, anything under `archive/` or anything under `scripts/uk-aq-overnight/`.
- Never open credential or environment files, and never quote a secret value.
- You cannot run commands. No Git, SQL, deployment or connectors, including Luna MCP and ProjMem. The script runs the checks and tests for you.
- Separate what you verified in source from what you assume.
- Your final message is saved as the report for this pass, so put everything in it.
