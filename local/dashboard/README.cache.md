# Local dashboard MySQL cache and rolling history

This runbook covers the MacBook Pro-hosted local dashboard only. Hosted Cloudflare dashboards keep their existing cloud/API adapters and never depend on this MySQL instance.

The authoritative architecture is defined in `uk-aq-system-docs/system_docs/dashboards/local_mysql_cache.md`. MySQL contains derived, rebuildable dashboard data only. Supabase/PostgreSQL, Cloudflare/R2, the serving-generation descriptor and other documented upstream systems remain authoritative.

## Environment boundary

TEST uses `uk_aq_dashboard_test`. A later separately authorised LIVE rollout uses `uk_aq_dashboard_live`. The HTTP dashboard is SELECT-only. The background refresher has SELECT, INSERT, UPDATE and DELETE only on the dashboard cache tables. Root/admin credentials must not be inherited by either process.

The local dashboard and refresher use separate ignored files:

```text
.env.dashboard-cache.reader
.env.dashboard-cache.writer
```

with:

```dotenv
UK_AQ_ENV_NAME=test
UK_AQ_DASHBOARD_MYSQL_ENABLED=true
UK_AQ_DASHBOARD_MYSQL_DATABASE=uk_aq_dashboard_test
UK_AQ_DASHBOARD_MYSQL_SOCKET=/tmp/mysql.sock
UK_AQ_DASHBOARD_MYSQL_USER=uk_aq_dashboard_test_reader
UK_AQ_DASHBOARD_MYSQL_PASSWORD=REPLACE_LOCALLY
```

The writer file uses `uk_aq_dashboard_test_writer` and its own password. Keep both mode `600`. Normal authoritative upstream credentials remain in `.env`.

## Oracle MySQL boot prerequisite

The dashboard LaunchAgents depend on the existing Oracle MySQL installation at
`/usr/local/mysql`; they must never try to start MySQL with `sudo`. Before
installing/reloading the dashboard agents, `local/launchd/install_launchd.sh`
validates the Oracle plist and requires
`system/com.oracle.oss.mysql.mysqld` to be registered and `/tmp/mysql.sock` to
exist.

If the plist exists but the service is absent from the system launchd domain,
stop any manually started server and register the existing Oracle daemon once:

```bash
sudo /usr/local/mysql/support-files/mysql.server stop
sudo launchctl enable system/com.oracle.oss.mysql.mysqld
sudo launchctl bootstrap system /Library/LaunchDaemons/com.oracle.oss.mysql.mysqld.plist
sudo launchctl kickstart -k system/com.oracle.oss.mysql.mysqld
```

Confirm the persistent state before installing the dashboard agents:

```bash
sudo launchctl print-disabled system | grep 'com.oracle.oss.mysql.mysqld'
sudo launchctl print system/com.oracle.oss.mysql.mysqld
/usr/local/mysql/bin/mysqladmin --protocol=socket --socket=/tmp/mysql.sock ping
ls -l /tmp/mysql.sock
```

Use `mysqladmin ping` for this check. The Oracle `mysql.server status` helper
derives a hostname PID-file name, while this LaunchDaemon deliberately owns
`/usr/local/mysql/data/mysqld.local.pid`.

Do not install a second LaunchDaemon or replace Oracle MySQL with Homebrew.

## Canonical schema

The canonical TEST/LIVE-compatible DDL is:

```text
../TEST-uk-aq-schema/schemas/local_mysql/dashboard_cache.sql
```

It contains the current materialised-product table plus these rolling derived tables:

| Table | Purpose | Retention |
|---|---|---|
| `dashboard_cache` | current materialised dashboard/metric/R2/coverage products | current generation/product |
| `dashboard_sync_state` | local sync watermarks and safe status, including independent minute, recent-day and R2 account state | current state |
| `daily_task_runs` | Daily Tasks history used by Latest and All runs | rolling 30 days |
| `service_egress_metrics_minute` | measured Supabase/service egress minute aggregates | current UTC day |
| `service_egress_metrics_daily`, `service_egress_daily_status` | verified completed-day aggregates and source status | rolling 12 calendar months |
| `db_size_metrics_hourly` | IngestDB and ObsAQIDB size history | rolling 30 days |
| `schema_size_metrics_hourly` | ObsAQIDB schema-size history | rolling 30 days |
| `r2_usage_hourly` | hourly Cloudflare/R2 account-usage snapshots | rolling 30 days from deployment |
| `ingest_runs` | dispatcher/connector ingest-run history | rolling 30 days |

No observations, stations or timeseries are mirrored into this database.

## Apply the additive TEST schema

Stop the TEST cache refresher before pulling/applying a schema change so new code cannot attempt tables that do not yet exist:

```bash
launchctl bootout \
  "gui/$(id -u)/co.uk.chronicillnesschannel.aq.dashboard-cache.test"
```

Pull TEST Schema and TEST Ops in their respective checkouts. Before starting the runtime, validate only structural viability:

```bash
python3 -m py_compile \
  local/dashboard/server/uk_aq_dashboard_cache.py \
  local/dashboard/server/uk_aq_dashboard_cache_refresh.py \
  local/dashboard/server/uk_aq_dashboard_rolling_cache.py
```

Then apply the canonical additive DDL to the explicit TEST database:

```bash
mysqlroot --database=uk_aq_dashboard_test \
  < ../TEST-uk-aq-schema/schemas/local_mysql/dashboard_cache.sql
```

The existing `dashboard_cache` remains in place because the DDL uses `CREATE TABLE IF NOT EXISTS`; the new rolling tables are added alongside it.

## Least-privilege grants

The existing TEST reader/writer initially had privileges only on `dashboard_cache`. Grant the new tables explicitly:

```sql
GRANT SELECT ON uk_aq_dashboard_test.dashboard_sync_state TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.daily_task_runs TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.service_egress_metrics_minute TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.db_size_metrics_hourly TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.schema_size_metrics_hourly TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.r2_usage_hourly TO 'uk_aq_dashboard_test_reader'@'localhost';
GRANT SELECT ON uk_aq_dashboard_test.ingest_runs TO 'uk_aq_dashboard_test_reader'@'localhost';

GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.dashboard_sync_state TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.daily_task_runs TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.service_egress_metrics_minute TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.db_size_metrics_hourly TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.schema_size_metrics_hourly TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.r2_usage_hourly TO 'uk_aq_dashboard_test_writer'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON uk_aq_dashboard_test.ingest_runs TO 'uk_aq_dashboard_test_writer'@'localhost';
```

Do not replace these with database-wide grants. `dashboard_cache` keeps its existing reader/writer grants.

## Rolling collection behaviour

The background refresher runs independently of the browser.

- Dashboard current summary: every 5 minutes. Its recent ingest-run input is first synchronised into rolling `ingest_runs` using a `created_at` watermark with overlap.
- Daily task runs: every 5 minutes. Initial collection hydrates the retained window; later runs use an `updated_at` watermark with overlap. Latest and All runs are both served from the same local relational rows.
- History Integrity Daily Task summaries use a narrow defensive compaction of `backup_readiness` in this derived cache. Complete nested `writer_runs`, prior run summaries and other writer evidence are excluded, while the backup decision, counts and compact running-run identities remain. Other task summaries are not byte-truncated or generically rewritten.
- Egress minute metrics sync every five minutes using the current UTC-day watermark and a 25-minute mutable overlap. That overlap accommodates the 15-minute telemetry batch and the next sync.
- Egress for the previous three completed UTC days is reconciled hourly. Older history is compared with upstream day status daily. The writer rereads aggregate rows only for changed or missing verified days and checks source status before and after fetching those rows.
- Initial older-history hydration checks one window of up to 28 dates every five minutes. A failed hydration window waits an hour before retrying. The cursor survives process restarts in `~/Library/Caches/uk-aq/dashboard-test/egress-history-state.json`. After the final window, a full retained-range status comparison establishes older-history freshness and the 24-hour cadence. Missing or dirty dates remain visible as incomplete.
- Minute, recent-day and older-history freshness have independent 15-minute, two-hour and 26-hour tolerances. Local render and history selection read MySQL. Last-known data can remain available with a warning when a source read fails.
- DB-size and schema-size metrics: hourly, with at least two recent hours re-read and upserted. Normal chart rendering reads MySQL.
- R2 account usage and billing verification run hourly, including after collection failures and when renewal is unverified. The separate **Refresh R2 metrics** button queues an immediate Cloudflare collection and coalesces with an active attempt. Browser reads can show expired billing metadata immediately without changing when the writer runs.
- Dashboard self-telemetry uploads every 15 minutes per enabled long-running process. Each upload preserves the original UTC-minute buckets. The buffer holds at most 2,000 metric keys and drains in batches of up to 500. At the limit, observations for new keys are dropped and counted in the next upload diagnostic. Failed or ambiguous writes are discarded. Graceful shutdown attempts a final flush.
- Storage coverage/calendar: retains its existing six-hour materialised cadence and serving-generation rules. Its **Refresh** button creates an environment-local request identity and returns promptly; the browser uses short status polls while the writer associates a post-acceptance rebuild with that identity. On success the browser reads the newly published MySQL product. The existing calendar and last successful snapshot remain visible/in place if that update fails or times out.

Retention pruning happens only inside a successful sync transaction. A failed upstream read must not erase the previously successful local history.

## Daily Tasks Refresh

For a selected day inside the 30-day retained window, the Daily Tasks Refresh action performs a complete authoritative source read for that day through the writer process, reconciles that day's `daily_task_runs` rows, then returns the requested Latest or All runs view from MySQL. The HTTP process remains SELECT-only.

Latest and All runs are therefore display modes over the same local rows. Latest is derived locally per task rather than relying on a previously cached source rank. A selected day outside local retention uses the existing direct authoritative route.

## R2 latency

Local R2 account usage is published to `r2_usage_hourly`. The browser polls
the local result for up to two minutes after a manual request. Each collection
uses the configured Cloudflare account directly. A valid storage snapshot can
remain available when Class A/B operations are unavailable. The known billing
period expires at its existing deadline, and a failed collection retains the
previous storage snapshot and source timestamp. The selected-generation R2
history window and storage calendar are collected independently.
[R2 billing-period reporting](../../docs/R2_BILLING_PERIOD_REPORTING.md)

## Deploy the refresh isolation change to the MacBook Pro TEST checkout

After approval and merge, run from the existing TEST Ops checkout. Keep the
existing TEST `.env`, reader/writer files, Oracle MySQL socket and LaunchAgents.
The deployed daily egress cache tables and reader/writer grants must already
be available. The refresh isolation change uses the existing schema and
configuration. Telemetry acceptance requires the existing
`UK_AQ_SERVICE_EGRESS_METRICS_ENABLED` setting to be enabled for TEST.

```bash
git status --short
git fetch origin main
git switch main
git merge --ff-only origin/main
.venv/bin/python3 -m py_compile \
  local/dashboard/server/uk_aq_dashboard_{api_core,cache,cache_refresh,rolling_cache}.py
launchctl kickstart -k "gui/$(id -u)/uk.co.ukaq.dashboard-cache.test"
launchctl kickstart -k "gui/$(id -u)/uk.co.ukaq.dashboard.test"
tail -F logs/dashboard_cache_test.log logs/dashboard_test.log
```

These are the installed MacBook Pro TEST LaunchAgent labels, verified by the operator on 30 November 2026. The older `co.uk.chronicillnesschannel.aq.*` plist templates elsewhere in this runbook are legacy installation examples, not the labels of the currently installed services. Do not bootstrap a second copy alongside the existing agents. Use `launchctl list | grep -i dashboard` to confirm the installed labels before restarting.

Record the previously deployed revision before updating. For rollback, restore
the frontend and Python files from that approved revision together and restart
both TEST agents. Retain the local MySQL data and older-history cursor.

### Real TEST acceptance

1. Record the deployed SHA, UTC cutover time and a matched pre-change TEST
   baseline. Check both processes are running. Open Operations and record
   `local_mysql` provenance. Repeat ordinary page polling, history range
   selection and the general Operations refresh. Check that these actions
   add no egress synchronisation or R2 account attempts.
2. Observe at least two scheduled `product=r2_account` attempts roughly an
   hour apart. Away from an egress due time, click **Refresh R2 metrics**.
   Confirm an immediate Cloudflare attempt, a pending-to-complete response,
   and the resulting snapshot, warning and update time. Click again while
   a collection is active and verify one attempt serves both requests.
   Check the writer and gateway logs for extra egress or size syncs around the
   click. If renewal is naturally unverified or a collection naturally fails,
   check that Class A/B counts are withheld as appropriate, retained storage
   has its original timestamp, and automatic retries remain hourly. Record
   unobserved failure or rollover cases as pending.
3. Follow the UTC-stamped `egress_minute`, `egress_recent` and `egress_history`
   writer lines. Check five-minute incremental reads, hourly reconciliation
   of the previous three UTC dates and daily older-history status comparison
   once hydration completes. Verify bounded hydration progress and use a
   normal restart to check that its cursor resumes. Unchanged older days
   should produce no aggregate pulls. Compare representative verified source
   days and all additive counters with MySQL. Check that dirty or missing
   dates show incomplete coverage, midnight keeps Today and completed days
   separate, and a warning for one source leaves healthy data visible.
4. Check `dashboard_service_egress_upload` in both logs after real metered
   activity. Non-empty uploads should occur on the process's 15-minute
   schedule, with original UTC-minute attribution and route, project and
   outcome dimensions. Check batch counts, errors, drops and the absence of
   telemetry for the upload RPC itself. Confirm Daily Tasks, DB/schema sizes,
   the storage calendar and other Operations panels still work.
5. In Supabase logs, compare identical UTC windows for the same TEST projects
   and comparable workload. Count `uk_aq_service_egress_daily_status`,
   `uk_aq_service_egress_metrics_daily`, `uk_aq_service_egress_metrics_minute`
   and `uk_aq_rpc_service_egress_metrics_batch_upsert` requests and estimate
   raw log size using the same message and attributes method for both windows.
   Record one-off hydration, request failures and any missing evidence
   separately. Check organisation-wide billed log ingestion in Supabase for
   a complete ordinary UTC day where available. The target is at most
   30 MB/day, preferably about 25 MB/day or less.

## First real TEST operation after schema apply

After the schema and grants are applied, run one foreground refresh:

```bash
local/scripts/run_dashboard.sh --cache-refresh --once
```

This is the first functional acceptance operation, not a pre-deployment test. On success, inspect the rolling tables and sync state, then reinstall/start the background LaunchAgent:

```bash
cp local/launchd/co.uk.chronicillnesschannel.aq.dashboard-cache.test.plist \
  "$HOME/Library/LaunchAgents/"

launchctl bootstrap \
  "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/co.uk.chronicillnesschannel.aq.dashboard-cache.test.plist"

launchctl kickstart -k \
  "gui/$(id -u)/co.uk.chronicillnesschannel.aq.dashboard.test"
```

Real TEST acceptance should confirm: warm local reads report `local_mysql`; Daily Tasks Latest and All runs use the retained relational cache; Daily Tasks Refresh causes a source reconciliation and writer log entry; incremental sync watermarks advance without repeatedly downloading full history windows; DB/schema/egress charts read local history; R2 normal rendering stays fast even when the Cloudflare collector is slow; failed collection retains prior successful local data; and the hosted dashboard remains independent of the Pro/MySQL runtime.

After repairing the Oracle LaunchDaemon, acceptance also requires a real Mac
reboot. Without manually starting MySQL, verify the system service is loaded,
MySQL reports running, `/tmp/mysql.sock` exists, both TEST LaunchAgents reconnect
and Operations data becomes current.

No LIVE database or runtime change is authorised by this runbook.
