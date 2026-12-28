# UK AQ TEST: WHO 2021 recent observations from IngestDB

This is stage 2 of retiring the Obs AQI DB observation copy. The WHO 2021 job must take its recent observations and readiness evidence from IngestDB instead of Obs AQI DB. Obs AQI DB stays the home of all WHO results, summaries and run records.

This is one pass of an unattended overnight run. Nobody can answer questions. Your current directory holds the TEST repositories.

## Read first
- `TEST-uk-aq-ops/AGENTS.md` and `TEST-uk-aq-schema/AGENTS.md`
- In `TEST-uk-aq-system-docs/system_docs/who_2021/`: `contract.md`, `source_selection_contract.md`, `source_selection_interfaces.md` and `source_selection_operations.md`. The sections headed "Future IngestDB recent observation source" are the requirement for this work.
- `TEST-uk-aq-system-docs/plans/2026-11-21 ObsAQIDB Observation Retirement/PLAN.md`, Stage 2 only. The plan is background. Where it differs from a contract, the contract wins: say so in your report.

## Limits
- Stage 2 only. Leave alone Prune Daily, the Obs AQI DB observation writer, dashboards, Station Snapshot, existing Obs AQI DB functions that would later be retired, published output paths and schedules.
- Never edit `system_docs/`, `AGENTS.md`, `CLAUDE.md`, anything under `archive/` or anything under `scripts/uk-aq-overnight/`.
- Never open credential or environment files, and never quote a secret value.
- No Git, SQL execution, deployment or connectors are available. Do not try to reach them, including Luna MCP and ProjMem.
- Separate what you verified in source from what you assume.
- Your final message is saved as the report for this pass, so put everything in it.
