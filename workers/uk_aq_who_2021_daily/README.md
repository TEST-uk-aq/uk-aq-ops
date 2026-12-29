# UK AQ WHO 2021 daily batch

This directory owns the direct GitHub Actions batch for private WHO 2021
derived status in Obs AQI DB. It does not start an HTTP server.

The batch:

- recalculates yesterday and the day before yesterday on every normal daily run;
- takes recent observations and readiness evidence from IngestDB, with validated
  R2 v2 observations as the exact-day fallback;
- never reads Obs AQI DB observations, which remains the home of all WHO
  results, summaries and run records;
- selects historical backfill sources from actual storage authority: validated
  R2 when a target day manifest exists, or IngestDB when that top-level
  manifest is absent and IngestDB can show it still holds the window;
- selects the following `00:00` boundary independently, including mixed
  validated-R2/IngestDB crossover days;
- preserves the 18-valid-hour daily rule and 274-valid-day period rule;
- refreshes rolling-year and last-complete-year status through the existing
  service-role RPCs;
- writes parquet before JSON, and dated JSON before the latest JSON pointer;
- compares stable logical hashes with existing R2 objects and skips unchanged
  writes;
- writes a bounded local report for every normal outcome and failure where
  technically possible;
- uploads that report through the Dropbox API under
  `${UK_AQ_DROPBOX_ROOT}/who_2021/`.

## Entrypoints

- `main.ts`: direct WHO calculation and publication batch.
- `upload_report.ts`: uploads the completed bounded report to Dropbox.
- `who_2021_daily_core.ts`: database settings, date, readiness, RPC payload and
  stable JSON logic.
- `ingest_source.ts`: IngestDB source-day read and validation, coverage evidence
  and the Core identity check.
- `supabase_rpc.ts`: service-role RPC and table-read client.
- `who_2021_parquet.ts`: Arrow/parquet conversion.
- `r2_objects.ts`: signed R2 comparison and conditional PUT.
- `r2_observations.ts`: signed R2 manifest/parquet validation and hour-ending
  daily aggregation.
- `report.ts`: bounded report construction and atomic local write.

The GitHub workflow is `.github/workflows/uk_aq_who_2021_daily.yml`.
Cloudflare Scheduler is the only schedule authority.

## Run modes

- `daily`: always targets yesterday and the day before yesterday. IngestDB is
  used when readiness passes; otherwise the exact day is taken from R2.
- `backfill`: requires `UK_AQ_WHO_2021_START_DAY_UTC` and
  `UK_AQ_WHO_2021_END_DAY_UTC`, resolves validated R2 and IngestDB authority
  per day, commits one day at a time, and rejects ranges longer than 31
  inclusive days.
- `dry_run`: reads IngestDB only, never R2, and calculates counts without
  database upserts or R2 writes. A day without IngestDB coverage is reported as
  unavailable. Ranges longer than 366 inclusive days are rejected.

For hour-ending GOV.UK AURN data, a `day_utc` window is
`(day 00:00, next day 00:00]`.
When R2 is authoritative, its partition for `day` contributes only `01:00`
through `23:00`; the following `00:00` boundary comes from validated R2 when
the `day + 1` top-level manifest exists, or from IngestDB when that initial
manifest is absent. Any R2 partition whose top-level manifest exists must pass
the existing v2 day/connector/pollutant manifest and parquet checks.

## IngestDB source

`uk_aq_public.uk_aq_rpc_who_2021_source_day_v1` returns one day's readiness,
daily input, boundary rows and coverage evidence as a single result. A failed or
incomplete response is never written.

Coverage needs a finished window, no sign that Prune Daily has removed needed
rows, and at least one eligible timeseries for every pollutant. A full day also
needs stored rows in all 24 hours and for at least half of each pollutant's
eligible timeseries. A boundary needs a row at exactly `00:00` for at least half.
In `daily` mode readiness decides, and only the Prune evidence also blocks.

The IngestDB and Obs AQI DB eligible timeseries sets are compared on every day
read. A difference is reported as `core_identity_mismatch`: nothing is written
from that IngestDB input, and the run ends `failed` after its other work.

## Required runtime configuration

Database (all four are required in every run mode):

- `SUPABASE_URL` and `SB_SECRET_KEY` (IngestDB)
- `OBS_AQIDB_SUPABASE_URL` and `OBS_AQIDB_SECRET_KEY` (Obs AQI DB)

Each URL must be a plain `https` origin. The two databases must have different
hosts and keys, and one database's settings never stand in for the other's.
`UK_AQ_PUBLIC_SCHEMA` applies to Obs AQI DB only.

R2 for backfill, daily fallback, JSON publication, or parquet publication:

- `CFLARE_R2_ENDPOINT`
- `CFLARE_R2_BUCKET`
- `CFLARE_R2_REGION` (default `auto`)
- `CFLARE_R2_ACCESS_KEY_ID`
- `CFLARE_R2_SECRET_ACCESS_KEY`

Dropbox report upload:

- `DROPBOX_APP_KEY`
- `DROPBOX_APP_SECRET`
- `DROPBOX_REFRESH_TOKEN`
- `UK_AQ_DROPBOX_ROOT`

WHO defaults:

- `UK_AQ_WHO_2021_SOURCE_NETWORK_CODE=gov_uk_aurn`
- `UK_AQ_WHO_2021_CONNECTOR_ID=1`
- `UK_AQ_WHO_2021_POLLUTANT_CODES=pm25,pm10,no2`
- `UK_AQ_WHO_2021_MIN_VALID_HOURS_PER_DAY=18`
- `UK_AQ_WHO_2021_MIN_VALID_DAYS=274`
- `UK_AQ_WHO_2021_MIN_FINAL_HOUR_COVERAGE_RATIO=0.9`
- `UK_AQ_WHO_2021_READINESS_GATE_ENABLED=true`
- `UK_AQ_WHO_2021_SUMMARY_REFRESH_ENABLED=true`
- `UK_AQ_WHO_2021_DAILY_LOOKBACK_DAYS=2`
- `UK_AQ_WHO_2021_CHUNK_DAYS=31`
- `UK_AQ_WHO_2021_R2_BACKFILL_MAX_DAYS=31`
- `UK_AQ_WHO_2021_RPC_RETRIES=3`
- `UK_AQ_WHO_2021_R2_PUBLISH_ENABLED=false` (set `true` for publication)
- `UK_AQ_WHO_2021_PARQUET_R2_WRITE_ENABLED=false` (set `true` for archive writes)

`refresh_summaries` uses a mode-aware workflow default: `true` for `daily`,
`false` for `backfill` and `dry_run`. Backfill JSON and derived parquet
publication remain off unless explicitly enabled.

The diagnostic Supabase egress caller label is
`uk_aq_who_2021_daily_github_actions`.

## Outputs

Local report:

```text
tmp/uk_aq_who_2021_daily_report.json
```

Public JSON:

```text
history/v2/who_2021/summaries/as_of_day_utc=YYYY-MM-DD/who_2021_summary.json
history/v2/who_2021/latest_who_2021.json
```

Derived parquet uses the existing `history/v2/who_2021/` daily, rolling-year
and calendar-year partition paths returned by
`uk_aq_rpc_who_2021_r2_parquet_rows`.

## Local structural command

```bash
deno check \
  workers/uk_aq_who_2021_daily/main.ts \
  workers/uk_aq_who_2021_daily/upload_report.ts
```

Do not use a local run as a substitute for the required real TEST workflow
operation.


## Configured R2 output prefix

`UK_AQ_WHO_2021_R2_PREFIX` is required. Explicitly configure
`history/v2/who_2021/` during preparation and `who_2021/` only at an approved
cut-over. Historical path examples above describe the old root. This setting
changes derived output paths only; `UK_AQ_R2_HISTORY_VERSION` continues selecting
observation input independently.

The existing six-argument Parquet-row RPC remains unchanged. The publisher
validates its legacy WHO keys and maps their relative paths to the configured
root before validation, logical hashing, comparison, publishing and reporting.
Existing calculations, Parquet-before-dated-JSON-before-latest ordering,
processing reports and Dropbox report uploads remain unchanged. No dataset
snapshot, post-publication backup, restore tool or new backup flag is introduced.
See [the cut-over procedure](../../docs/runbooks/who-2021-storage-cutover.md).
