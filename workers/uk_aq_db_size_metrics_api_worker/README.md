# uk_aq DB + R2 metrics API Worker

Cloudflare Worker (`uk-aq-db-r2-metrics-api`) that exposes:

- DB size metrics API for dashboard trend reads.
- R2 History committed-day API (manifest-based).

Endpoint:

- `GET /v1/db-size-metrics`
- aliases: `GET /db-size-metrics`, `GET /`
- `GET /v1/r2-history-days`
- alias: `GET /r2-history-days`
- `GET /v1/r2-history-counts`
- alias: `GET /r2-history-counts`

Query params:

- `lookback_days` (optional, default `28`, clamped `1..120`)
- `token` (optional; only used if `UK_AQ_DB_SIZE_API_TOKEN` is configured)

Response shape:

- `generated_at`
- `lookback_days`
- `db_size_metrics` (same row shape as `uk_aq_public.uk_aq_db_size_metrics_hourly`)
- `schema_size_metrics` (same row shape as `uk_aq_public.uk_aq_schema_size_metrics_hourly`)
- `r2_domain_size_metrics` (same row shape as `uk_aq_public.uk_aq_r2_domain_size_metrics_hourly`)
- `oldest_by_label`
- `db_size_metrics_error`
- `schema_size_metrics_error`
- `r2_domain_size_metrics_error`

R2 history-days query params:

- `max_days` (optional; default `120`, clamped `0..3660`; `0` = no lookback filter)
- `max_keys` (optional; default `1000`, clamped `100..1000`)
- `strict_manifests` (optional; default `false`; when `true`, verifies top-level day manifest exists with `HEAD` per day)
- `token` (optional; only used if `UK_AQ_DB_SIZE_API_TOKEN` is configured)

R2 history-days response shape:

- `generated_at`
- `bucket`
- `max_days`
- `max_keys`
- `strict_manifests`
- `prefixes.observations`
- `prefixes.aqilevels` (v1/v2 only)
- `domains.observations.days` (`YYYY-MM-DD` day list from R2 domain day prefixes)
- `domains.aqilevels.days` (v1/v2 only)
- `domains.<domain>.min_day_utc`
- `domains.<domain>.max_day_utc`
- `domains.<domain>.day_count`
- `sources.<domain>` (`cloudflare_r2_history_index` or `cloudflare_r2_manifest_scan`)
- `domain_versions` / `domain_version_labels` (the independently resolved observation and legacy AQI layouts)
- `domain_status` (`canonical`, `legacy_manual`, or `retired_legacy_optional`)
- `index_prefixes` / `index_keys` (per-domain index authority)

R2 history-counts query params:

- `from_day` (`YYYY-MM-DD`, optional; defaults to last 31 days ending today UTC)
- `to_day` (`YYYY-MM-DD`, optional; defaults to today UTC)
- `grain` (`day` or `month`, default `day`)
- `connector_ids` (optional CSV filter, for example `1,3,6,7`)
- `token` (optional; only used if `UK_AQ_DB_SIZE_API_TOKEN` is configured)

R2 history-counts response shape:

- `generated_at`
- `bucket`
- `from_day_utc`
- `to_day_utc`
- `grain`
- `connector_ids_requested`
- `bucket_count`
- `range_day_count`
- `index_prefix`
- `domain_versions` / `domain_version_labels`
- `domain_status` (`canonical`, `legacy_manual`, or `retired_legacy_optional`)
- `index_prefixes.observations` / `index_prefixes.aqilevels` (AQI field in v1/v2 only)
- `index_keys.observations`
- `index_keys.aqilevels` (v1/v2 only)
- `domains.observations` / `domains.aqilevels` (AQI field in v1/v2 only)
  - `generated_at`
  - `min_day_utc`
  - `max_day_utc`
  - `day_count`
  - `total_rows`
  - `first_day_summary_fields`
  - `connector_row_counts_found`
- `connector_evidence_complete` (v3; true only for unfiltered, validated observation counts)
- `connectors[]`
  - `connector_id`
  - `observations_total_rows`
  - `aqilevels_total_rows` (v1/v2 only)
  - `total_rows`
  - `buckets[]`
    - `bucket_key`
    - `bucket_start_day_utc`
    - `bucket_end_day_utc`
    - `calendar_day_count`
    - `observations_rows`
    - `observations_present_days`
    - `observations_avg_rows_per_day`
    - `aqilevels_rows` (v1/v2 only)
    - `aqilevels_present_days` (v1/v2 only)
    - `aqilevels_avg_rows_per_day` (v1/v2 only)
    - `total_rows`
    - `total_avg_rows_per_day`

Behavior:

- Reads from each configured DB view `uk_aq_public.uk_aq_db_size_metrics_hourly`:
  - ingest (`SUPABASE_URL` + `SB_SECRET_KEY`)
  - obs_aqidb (`OBS_AQIDB_SUPABASE_URL` + `OBS_AQIDB_SECRET_KEY`)
- Merges and sorts rows by `bucket_hour`.
- Preserves null `oldest_observed_at` values as null (dashboard can render placeholder `>=--/--/----`).
- Reads schema-size rows from obs_aqidb public view:
  - `uk_aq_public.uk_aq_schema_size_metrics_hourly`
- Reads R2-domain size rows from ingestdb public view:
  - `uk_aq_public.uk_aq_r2_domain_size_metrics_hourly`
- PostgREST reads are paginated (`limit`/`offset`, 1000 rows per page) so larger lookback windows still include newest buckets when the project row cap is 1000.
- The history-days and history-counts routes use `UK_AQ_R2_HISTORY_VERSION` to resolve the active layout. With v3 active, authenticated requests for `read_version=v1` or `read_version=v2` return HTTP 410 with `history_generation_retired` before storage access. Absent `read_version` or explicit `v3` selects the normal v3 layout. The older v1/v2 configurations retain their version overrides.
- For `v1`, the calendar day checks use:
  - `history/_index/observations_latest.json`
  - `history/_index/aqilevels_latest.json`
  - `history/v1/observations/day_utc=YYYY-MM-DD/`
  - `history/v1/aqilevels/hourly/day_utc=YYYY-MM-DD/`
  - v1 index prefix is configurable via `UK_AQ_R2_HISTORY_INDEX_PREFIX`.
- For `v2`, the calendar day checks use:
  - `history/_index_v2/observations_timeseries_latest.json`
  - `history/_index_v2/aqilevels_hourly_data_timeseries_latest.json`
  - `history/v2/observations/day_utc=YYYY-MM-DD/`
  - `history/v2/aqilevels/hourly/data/day_utc=YYYY-MM-DD/`
  - v2 paths are configurable via `UK_AQ_R2_HISTORY_INDEX_V2_PREFIX`, `UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX`, and `UK_AQ_R2_HISTORY_V2_AQILEVELS_HOURLY_DATA_PREFIX`.
- For `v3`, observation calendar and count reads use the immutable shared observation-generation layout:
  - `history/_index_v3/observations_timeseries_latest.json`
  - `history/v3/observations/day_utc=YYYY-MM-DD/`
  - the Worker does not accept a separate v3 observation-prefix override and does not fall back to v2 or v1 observations.
  - calculated AQI/aqilevel R2 is not a v3 product. V3 dashboard metrics do not read the retired v2 AQI index or scan its data prefix. Their responses omit AQI-only fields; v1/v2 retain their legacy diagnostics.
- For `/v1/r2-history-counts`, reads the same version-selected derived R2 history index files and aggregates
  connector row counts by day or month entirely in-memory.
- In `read_version=v2`, connector counts come from
  `history/_index_v2/*_latest.json` `day_summaries[].connectors[].row_count`.
  If a v2 latest index is still on the old shape without `connectors`, the
  response includes a warning that the v2 latest index must be rebuilt instead
  of silently treating missing connector summaries as genuine zero rows.
- In `read_version=v3`, an API-boundary adapter sums canonical
  `day_summaries[].scoped_roots[].row_count` entries by connector into the
  existing dashboard connector-count response shape. It does not alter the v3 index format.
- For v1/v2, if an index file is missing or invalid for a domain, falls back to a domain day-prefix scan for that same resolved domain only:
  - lists `day_utc=YYYY-MM-DD/` common prefixes under the domain;
  - filters by `max_days` and excludes future dates.
- V3 requires the selected canonical observation index and reports missing or invalid authority as an error. The history-days enrichment adapter can still verify v3 observation day presence with a physical observation-prefix scan.
- Optional strict mode (`strict_manifests=true`):
  - verifies `<prefix>/day_utc=YYYY-MM-DD/manifest.json` exists via `HEAD` per day;
  - use for diagnostics when you need strict committed-manifest confirmation.

## Required secrets / vars

- `SUPABASE_URL`
- `SB_SECRET_KEY`
- `OBS_AQIDB_SUPABASE_URL`
- `OBS_AQIDB_SECRET_KEY`

Optional:

- `UK_AQ_PUBLIC_SCHEMA` (default `uk_aq_public`)
- `UK_AQ_DB_SIZE_API_TOKEN` (if set, caller must send `Authorization: Bearer <token>`)
- `CFLARE_R2_ENDPOINT` (required for `/v1/r2-history-days`)
- `CFLARE_R2_BUCKET` (default bucket for `/v1/r2-history-days`)
- `CFLARE_R2_REGION` (default `auto`)
- `CFLARE_R2_ACCESS_KEY_ID` (required for `/v1/r2-history-days`)
- `CFLARE_R2_SECRET_ACCESS_KEY` (required for `/v1/r2-history-days`)
- `UK_AQ_R2_HISTORY_VERSION` (required `v1`, `v2`, or `v3`, canonical observation-history selector. Note: old `UK_AQ_R2_HISTORY_READ_VERSION` is deprecated and rejected by active runtime guards.)
- `UK_AQ_R2_HISTORY_OBSERVATIONS_PREFIX` (v1 default `history/v1/observations`)
- `UK_AQ_R2_HISTORY_AQILEVELS_PREFIX` (v1 default `history/v1/aqilevels/hourly`)
- `UK_AQ_R2_HISTORY_INDEX_PREFIX` (v1 default `history/_index`)
- `UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX` (v2 default `history/v2/observations`)
- `UK_AQ_R2_HISTORY_V2_AQILEVELS_HOURLY_DATA_PREFIX` (v2 default `history/v2/aqilevels/hourly/data`)
- `UK_AQ_R2_HISTORY_INDEX_V2_PREFIX` (v2 default `history/_index_v2`)

## Deploy (manual)

```bash
cd workers/uk_aq_db_size_metrics_api_worker
wrangler deploy
```

Set secrets:

```bash
wrangler secret put SUPABASE_URL
wrangler secret put SB_SECRET_KEY
wrangler secret put OBS_AQIDB_SUPABASE_URL
wrangler secret put OBS_AQIDB_SECRET_KEY
wrangler secret put UK_AQ_DB_SIZE_API_TOKEN
wrangler secret put CFLARE_R2_ENDPOINT
wrangler secret put CFLARE_R2_BUCKET
wrangler secret put CFLARE_R2_REGION
wrangler secret put CFLARE_R2_ACCESS_KEY_ID
wrangler secret put CFLARE_R2_SECRET_ACCESS_KEY
wrangler secret put UK_AQ_R2_HISTORY_VERSION
```

The deployment workflow supplies only `UK_AQ_R2_HISTORY_VERSION` for history
routing. Canonical v3 observation paths are derived in code from the shared
generation contract; generic v1 prefix variables are not injected into a v3
deployment.
