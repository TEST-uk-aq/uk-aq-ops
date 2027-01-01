# Latest Snapshot Durable Object

The private Worker owns normal Latest Snapshot processing. Its one-minute cron
invokes one SQLite-backed Durable Object. The owner reads Core metadata and
authoritative Latest Snapshot state from R2, consumes the dedicated Pub/Sub
subscription, and persists state before acknowledging messages. It publishes the
PM2.5, PM10 and NO2 products and manifest using the existing R2 layout. The
five-second alarm cadence keeps a bounded warm lease between eligible runs.

The [deployment workflow](../../.github/workflows/uk_aq_latest_snapshot_do_deploy.yml)
runs on relevant pushes to `main` and by manual dispatch. It reuses the deployed
Worker name, the `LatestSnapshotOwner` class, the `LATEST_SNAPSHOT_OWNER`
binding and the `v1` migration. The Cloudflare Worker secret
`UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON` stays in place.

| Required GitHub variable | Purpose |
| --- | --- |
| `UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME` | Existing environment-local private Worker name |
| `UK_AQ_LATEST_SNAPSHOT_OWNER` | `cloudflare` enables cron and owner processing. `off` and `cloud-run` deploy paused. |
| `UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID` | Environment-local Cloudflare account |
| `CFLARE_R2_BUCKET` | Existing authoritative R2 bucket for state, products and Core metadata |
| `GCP_PROJECT_ID` | Project holding the dedicated Latest Snapshot subscription |
| `UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION` | Dedicated subscription name or full path in that project |
| `UK_AQ_R2_HISTORY_VERSION` | Observation history generation used to derive the Core prefix |

The GitHub secret `UK_AQ_R2_CLOUDFLARE_API_TOKEN` authenticates the deploy.
The deployed Worker uses its existing Pub/Sub service-account secret at runtime.
Optional GitHub variables are `UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS`
(default `86400`), `UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE` (default
`failures`) and `UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_ENABLED` (legacy fallback
when report mode is unset).

See [OWNER_MIGRATION.md](OWNER_MIGRATION.md) for initial TEST deployment,
retirement, exclusive handover, rollback and private manual rebuild.
