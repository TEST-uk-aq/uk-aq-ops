# UK AQ Ops Dashboard API Worker

Cloudflare Worker API for the hosted UK AQ ops dashboard.

R2 Class A/B reporting requires `UK_AQ_R2_BILLING_SUBSCRIPTION_ID` and an
account-scoped Billing Read credential (existing read token or optional
`UK_AQ_R2_BILLING_API_TOKEN`). The R2 start comes from Billable Usage v1/info; an end is used only when all
usable monthly account subscriptions agree and match that start. Otherwise the
reported start is retained and current operations are unavailable. See
[R2 billing-period reporting](../../docs/R2_BILLING_PERIOD_REPORTING.md) for the
source cross-check, direct/upstream cache guards, configuration/deployment and
TEST acceptance. Billing failures leave the existing Standard storage display
available and operation counts explicitly unavailable.

## Purpose

- Keep browser code static and secret-free.
- Preserve the existing dashboard `/api/*` contract used by the local UI.
- Support two runtime modes:
  - `upstream` proxy mode (when `DASHBOARD_UPSTREAM_BASE_URL` points to another backend)
  - `direct` online mode (when upstream is unset, or when upstream points to the same hostname)
- Provide additional structured status/history routes for hosted monitoring clients.

## Route sets

Compatibility routes (for existing dashboard parity):

- `GET /api/config`
- `GET /api/snapshot`
- `GET /api/dashboard`
- `GET /api/storage_coverage`
- `GET /api/r2_metrics`
- `GET /api/r2_connector_counts`
- `POST /api/connectors`
- `POST /api/dispatcher_settings`

Edge caching is enabled for compatibility `GET` routes to reduce upstream backend hits:

- `/api/config`: 10 minutes
- `/api/snapshot`: 30 seconds
- `/api/dashboard`: 60 seconds
- `/api/storage_coverage`: 5 minutes
- `/api/r2_metrics`: 5 minutes
- `/api/r2_connector_counts`: 5 minutes

Cache bypass:

- add `?force=1` (or `refresh=1` / `nocache=1`) to bypass edge cache
- `t=<timestamp>` or `ts=<timestamp>` also bypasses cache

Structured routes (JSON envelope):

- `GET /api/health`
- `GET /api/status/summary`
- `GET /api/status/feeds`
- `GET /api/status/db`
- `GET /api/status/history`
- `GET /api/history/manifests`
- `GET /api/history/runs`
- `GET /api/station-snapshot-v2/search-stations`
- `GET /api/station-snapshot-v2/rows`

Station snapshot v2 selects timeseries through the canonical
`timeseries.observed_property_id -> observed_properties.code` relationship.
Derived/index series without a canonical observed property are excluded from
raw pollutant selection. ObsAQIDB observation-history and AQI reads are
independent, so an unavailable observation view does not suppress valid AQI
rows. R2 observation reads follow the stable observations-history generation
descriptor; the separate legacy AQI history read remains explicitly v2.

Envelope response shape:

```json
{
  "ok": true,
  "generatedAt": "2026-04-08T12:00:00Z",
  "data": {}
}
```

Failure shape:

```json
{
  "ok": false,
  "generatedAt": "2026-04-08T12:00:00Z",
  "error": {
    "code": "UPSTREAM_UNREACHABLE",
    "message": "Failed to reach upstream API"
  }
}
```

## Required environment

Direct online mode:

- `SUPABASE_URL`
- `SB_SECRET_KEY`

Optional direct-mode data sources:

- `OBS_AQIDB_SUPABASE_URL`
- `OBS_AQIDB_SECRET_KEY`
- `UK_AQ_DB_SIZE_API_URL`
- `UK_AQ_DB_SIZE_API_TOKEN`
- `UK_AQ_R2_HISTORY_DAYS_API_URL`
- `UK_AQ_R2_HISTORY_DAYS_API_TOKEN`
- `UK_AQ_R2_HISTORY_COUNTS_API_URL`
- `UK_AQ_R2_HISTORY_COUNTS_API_TOKEN`
- `UK_AQ_OBSERVS_HISTORY_R2_API_URL` and `UK_AQ_OBSERVS_HISTORY_R2_API_TOKEN`: stable service authority; the workflow maps the existing upstream secret. History selection uses `/v1/history-generation`, accepts v2/v3, and ignores the dashboard history-version environment snapshot.
- `UK_AQ_AQI_HISTORY_R2_API_URL` and `UK_AQ_AQI_HISTORY_R2_API_TOKEN`: optional legacy calculated AQI source for descriptor-selected v2 only. The workflow maps the existing upstream secret when the legacy URL is configured.
- `STATION_HISTORY`: private service binding to the existing `UK_AQ_STATION_HISTORY_WORKER_NAME`. The v3 snapshot shows the calculated AQI head for the selected physical timeseries and reports its coverage separately. ObsAQIDB AQI remains available as a fallback and as `obsaqidb_aqi` when a calculated row overlaps. The v3 raw R2 comparison independently uses the existing exact observation reader for up to the most recent seven days, within its page and row budgets. The response reports partial or unavailable coverage for each source.
- `UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX` (optional; routing comes from the selected generation descriptor under `_ops/checkpoints/r2_history_backup_state_v2/observation_generation=v2|v3`; coverage reads `root.json` and its observation month shards)
- `UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID` or `CLOUDFLARE_ACCOUNT_ID`
- `UK_AQ_R2_CLOUDFLARE_API_TOKEN` or `CFLARE_API_READ_TOKEN`
- Dropbox optional fields (`DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`) for `/api/operations_dropbox_mtime`

Storage calendar IngestDB evidence uses
`uk_aq_public.uk_aq_rpc_observation_day_presence_v1(date,date)` through the
existing IngestDB POST/auth/schema-profile helpers. All requested UTC dates
are checked in complete chunks of at most 366 days, with strict response
validation and five-minute evidence caching. Ordinary timestamp cache-busting
does not force a new source lookup; explicit Refresh does. The
`ingest_coverage` metadata preserves check/expiry timestamps and errors.
The four independent observation flags are `ingest`, `obs_aqi_observs`,
`r2_observs` and `dropbox_observs`: true, false or null when unavailable.
No R2 flag suppresses IngestDB. Hosted ObsAQIDB observations use its existing
day-count summary, not an oldest-date span. Local fingerprints remain unchanged.
See [the Stage 2 handover](../../docs/handovers/2026-11-06-storage-coverage-calendar.md)
for local-only status, deployment acceptance, failed-refresh behaviour and rollback.

R2 history API fallback behavior:

- If `UK_AQ_R2_HISTORY_DAYS_API_URL` is unset, the worker derives it from `UK_AQ_DB_SIZE_API_URL` origin as `/v1/r2-history-days`.
- If `UK_AQ_R2_HISTORY_COUNTS_API_URL` is unset, the worker derives it from `UK_AQ_R2_HISTORY_DAYS_API_URL` (or `UK_AQ_DB_SIZE_API_URL`) origin as `/v1/r2-history-counts`.
- `UK_AQ_R2_HISTORY_DAYS_API_TOKEN` falls back to `UK_AQ_DB_SIZE_API_TOKEN`.
- `UK_AQ_R2_HISTORY_COUNTS_API_TOKEN` falls back to `UK_AQ_R2_HISTORY_DAYS_API_TOKEN`, then `UK_AQ_DB_SIZE_API_TOKEN`.
- `/api/storage_coverage` includes `r2_history_read_version`,
  `r2_history_read_version_effective`, `r2_history_days_bucket`,
  `r2_history_days_error`, `r2_backup_window`, `r2_backup_window_error`,
  `dropbox_backup_state_path`, `dropbox_backup_state_source`,
  `dropbox_backup_state_cache_key`,
  `dropbox_backup_observations_earliest_day`,
  `dropbox_backup_observations_latest_day`, and related warning fields so the
  hosted dashboard can show the active R2 history source and the current
  hierarchical v2 Dropbox checkpoint source. Retired calculated AQI calendar
  fields are removed; unrelated legacy v2 window metrics remain compatible.
- With a v2/v3 serving descriptor, the storage coverage calendar does not use
  version-blind Supabase R2 day/window fallbacks. If the selected history-days API is
  unavailable, R2 presence is null (unknown) instead of being filled from
  v1-derived RPC data.
- With a v2/v3 serving descriptor, Dropbox checkpoint day coverage is only
  counted for days also returned by the explicit selected-generation R2 history-days API. A
  stale checkpoint that claims 2025 v2 days is warned about and ignored for the
  coverage calendar.
- `/api/r2_connector_counts` forwards the active read version to the R2 metrics API as `read_version`.

Optional upstream proxy mode:

- `DASHBOARD_UPSTREAM_BASE_URL`
- `DASHBOARD_UPSTREAM_BEARER_TOKEN`

## Local check

```bash
cd workers/uk_aq_dashboard_online_api_worker
npm install
npm run check
```

## Deploy

```bash
cd workers/uk_aq_dashboard_online_api_worker
npx wrangler deploy
```

## Local cache separation

This Cloudflare Worker has no MySQL dependency. It retains existing cloud/API adapters and optional upstream mode; this change does not enable a proxy through the Mac. The local Python dashboard alone may use the persistent MySQL cache/refresher. Both resolve the stable observations-history generation descriptor. Existing cache keys include that generation so a cutover cannot reuse the previous generation's payload.
