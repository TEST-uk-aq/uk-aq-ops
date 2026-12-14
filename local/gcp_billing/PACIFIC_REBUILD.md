# Rebuild the TEST billing copy on Pacific charge dates

Run on the MacBook Pro after the operator authorises TEST installation and deletion. This procedure clears the four derived MySQL billing tables and their active TEST Dropbox archive. Keep the original BigQuery exports, credentials, unrelated files and historical controller evidence. Use the same collector runtime directory throughout so its locks and publication journal stay authoritative.

## Confirm the original history

Set these values from the installed TEST configuration. Use the existing private MySQL administrator login path and an authorised TEST BigQuery identity. Check the project, dataset, account, socket, archive root and view consumers locally. Do not enable other environments.

```bash
umask 077
OPS='/absolute/path/to/TEST-uk-aq-ops'
SCHEMA='/absolute/path/to/TEST-uk-aq-schema'
BILLING_RUNTIME='/absolute/path/to/uk-aq-gcp-billing/TEST'
TEST_ARCHIVE='/absolute/Dropbox/Apps/github-uk-air-quality-networks/TEST/gcp_billing'
TEST_ACCOUNT='FROM_TEST_CONFIG'
TEST_PROJECT='FROM_TEST_CONFIG'
TEST_DATASET='FROM_TEST_CONFIG_FULL_PROJECT_DOT_DATASET'
TEST_LOCATION='FROM_TEST_CONFIG'
TEST_SOCKET='/absolute/path/to/mysql.sock'
TEST_BYTES=1073741824  # Use the reviewed TEST per-query cap.
TEST_EXPORT_SUFFIX="${TEST_ACCOUNT//-/_}"
TEST_STANDARD="$TEST_DATASET.gcp_billing_export_v1_$TEST_EXPORT_SUFFIX"
TEST_DETAILED="$TEST_DATASET.gcp_billing_export_resource_v1_$TEST_EXPORT_SUFFIX"
TEST_CHECK_CUTOFF="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
test_mysql() {
  mysql --login-path=local-admin --protocol=SOCKET --socket="$TEST_SOCKET" \
    --database=uk_aq_gcp_billing_test "$@"
}
test_bq() {
  bq --project_id="$TEST_PROJECT" --location="$TEST_LOCATION" query \
    --use_legacy_sql=false --maximum_bytes_billed="$TEST_BYTES" "$@"
}
test_mysql --execute="
  SELECT DATABASE(), CURRENT_USER();
  SELECT source_kind, earliest_usage_date, backfill_last_date, watermark_at, last_success_at FROM sync_state;
  SELECT 'standard' AS source, MIN(usage_date), MAX(usage_date) FROM daily_costs
  UNION ALL SELECT 'detailed', MIN(usage_date), MAX(usage_date) FROM resource_daily_costs;"
for raw in "$TEST_STANDARD" "$TEST_DETAILED"; do
  bq --location="$TEST_LOCATION" show --format=prettyjson "$raw" || break
  history_sql="SELECT DATE_TRUNC(DATE(usage_start_time, 'America/Los_Angeles'), MONTH) AS usage_month,
    MIN(DATE(usage_start_time, 'America/Los_Angeles')) AS first_pacific,
    MAX(DATE(usage_start_time, 'America/Los_Angeles')) AS last_pacific,
    MIN(DATE(usage_start_time)) AS first_utc, MAX(DATE(usage_start_time)) AS last_utc,
    MIN(usage_start_time) AS first_usage_instant_utc, MAX(usage_start_time) AS last_usage_instant_utc,
    MAX(export_time) AS newest_export_utc, COUNT(*) AS row_count,
    COUNTIF(billing_account_id IS DISTINCT FROM @account) AS wrong_account
    FROM \`$raw\` WHERE export_time <= @cutoff GROUP BY 1 ORDER BY 1"
  history_args=(--parameter="account:STRING:$TEST_ACCOUNT" --parameter="cutoff:TIMESTAMP:$TEST_CHECK_CUTOFF")
  test_bq --dry_run "${history_args[@]}" "$history_sql" || break
  test_bq "${history_args[@]}" "$history_sql" || break
done
```

Require both source results, the expected account, zero wrong-account rows, and coverage consistent with the recorded original UTC history and export retention. Review the first and last dates, omissions and partial boundaries independently for each source. The first Pacific date can be the previous calendar day. Stop if the available originals cannot reconstruct any required history or the reviewed query cap is insufficient. Record bounds, cutoff and dry-run estimates before proceeding.

## Stop collection and reset the derived copy

```bash
TEST_BILLING_JOB="gui/$(id -u)/co.uk.ukaq.gcp-billing.test"
TEST_BILLING_PLIST="$HOME/Library/LaunchAgents/co.uk.ukaq.gcp-billing.test.plist"
launchctl print "$TEST_BILLING_JOB"
launchctl bootout "$TEST_BILLING_JOB"
test_mysql --execute="
  SELECT IS_FREE_LOCK('uk_aq_gcp_billing_test_collector') AS lock_is_free;
  SELECT run_id, source_kind FROM sync_runs WHERE status='running';"
test ! -e "$BILLING_RUNTIME/publication.json"
```

Confirm the launchd job is unloaded, the lock is free, no collector or billing-led run is active, and all billing consumers are drained. Disable the dashboard Billing reader by temporarily removing its setting from the private TEST dashboard config and restarting the local service. Disable the private TEST MCP billing approval and reload the existing tunnel. Withhold billing evidence capabilities from runs and suspend any Dropbox billing report consumption for the rebuild. Keep unrelated dashboard pages and controller state available.

If publication is pending or an attempt remains marked running, run the pre-upgrade deployed collector once against its existing configuration and runtime via `--environment TEST --config "$BILLING_RUNTIME/config.json" --runtime-root "$BILLING_RUNTIME" --source all incremental` (or that deployment's existing `--env-file`). Its normal recovery consults the committed run before touching files. Check both the journal and running attempts again. Stop on unresolved recovery.

Install the reviewed TEST code. In the private TEST JSON, change only the source view names to `uk_aq_billing_standard_pacific_v2` and `uk_aq_billing_detailed_pacific_v2`. Dotenv derives these names automatically. Keep the original account, raw tables and destinations. The configured earliest date is a Standard history safeguard. Discovery can start earlier and determines each source's actual first and last Pacific dates.

```bash
cd "$OPS" || exit 1
COLLECTOR_CONFIG=(--config "$BILLING_RUNTIME/config.json")
# For the existing dotenv installation use:
# COLLECTOR_CONFIG=(--env-file "$OPS/.env.gcp_billing")
test_collector() {
  "$OPS/.venv-gcp-billing/bin/python" "$OPS/local/gcp_billing/collector.py" \
    --environment TEST --runtime-root "$BILLING_RUNTIME" "${COLLECTOR_CONFIG[@]}" "$@"
}
test_collector validate || exit 1
for source in standard detailed; do
  test_collector --source "$source" render-views || exit 1
done
```

Review both definitions and the exact TEST destination inventory. The reset helper takes the existing runtime and MySQL locks, checks the selected account/database and archive binding, refuses a pending journal or unexpected archive entries, and deletes only known billing output under that root and rows from the four tables. Operators should review and resolve an unfamiliar entry before retrying. Inspect the scoped inventory with
`find "$TEST_ARCHIVE" -mindepth 1 -print`.

```bash
test_collector reset-derived --confirm-account "$TEST_ACCOUNT" --confirm-archive "$TEST_ARCHIVE" || exit 1
test_mysql --execute="
  SELECT 'daily_costs' AS table_name, COUNT(*) AS rows_left FROM daily_costs
  UNION ALL SELECT 'resource_daily_costs', COUNT(*) FROM resource_daily_costs
  UNION ALL SELECT 'sync_state', COUNT(*) FROM sync_state
  UNION ALL SELECT 'sync_runs', COUNT(*) FROM sync_runs;"
test_mysql < "$SCHEMA/schemas/migrations/20261214_001_local_mysql_gcp_billing_pacific_generation.sql" || exit 1
```

Expect `status=reset`, four zero counts and an empty archive root. Keep the same table names and grants. Apply the following two reviewed DDL statements with the authorised TEST view administrator. Give the existing collector read access to the two Pacific views if its current grant is view-specific. Give approved direct TEST evidence identities access only to their reviewed Pacific view. Keep their previous least-privilege job settings.

```bash
for source in standard detailed; do
  view_sql="$(test_collector --source "$source" render-views)" || exit 1
  test_bq "$view_sql" || exit 1
done
```

The two v1 view definitions can remain available to existing dependants. The collector checks exact SQL tokens, ordered columns and location before collecting.
The Pacific views expose date-basis and generation columns for authorised direct TEST evidence reads.

## Backfill, catch up and reconcile

```bash
test_collector --source standard backfill
test_collector --source detailed backfill
test_mysql --execute="SELECT source_kind, usage_date_basis, billing_generation, earliest_usage_date,
  backfill_last_date, backfill_cutoff, backfill_next_date, watermark_at, reconciled_at FROM sync_state;"
```

Repeat each source's backfill command while its watermark is null. Expected output per batch includes `status=success`, a run ID and day/row counts. Keep each source's fixed UTC backfill cutoff. Then run normal incremental catch-up with its configured overlap.

```bash
test_collector --source all incremental
test_mysql --execute="SELECT source_kind, run_id, source_window_end, resulting_watermark,
  query_bytes_reserved, finished_at FROM sync_runs
  WHERE mode='incremental' AND status='success' ORDER BY started_at DESC LIMIT 10;"
```

Use the latest successful run for each source and its own `source_window_end` as the reconciliation cutoff. Pause between catch-up and reconciliation. Below, amounts are independently rounded per original export row and credit before aggregation. Use a private scratch directory for these disposable reconciliation reports.

```bash
TEST_RECON="$(mktemp -d "${TMPDIR:-/tmp}/uk-aq-test-billing-reconcile.XXXXXXXX")"
reconcile_billing() {
  local source="$1" raw="$2" table="$3" cutoff="$4" grain="$5" local_grain="$6" sql
  sql="WITH facts AS (
    SELECT $grain AS period, currency,
      CAST(ROUND(CAST(cost AS BIGNUMERIC) * 1000000) AS INT64) AS gross,
      COALESCE((SELECT SUM(CAST(ROUND(CAST(c.amount AS BIGNUMERIC) * 1000000) AS INT64))
                FROM UNNEST(credits) AS c), 0) AS credits
    FROM \`$raw\` WHERE billing_account_id=@account AND export_time<=@cutoff
  )
  SELECT period, currency, SUM(gross) AS gross, SUM(credits) AS credits, SUM(gross)+SUM(credits) AS net
  FROM facts GROUP BY 1, 2 ORDER BY 1, 2"
  local args=(--parameter="account:STRING:$TEST_ACCOUNT" --parameter="cutoff:TIMESTAMP:$cutoff")
  test_bq --dry_run "${args[@]}" "$sql" || return
  test_bq "${args[@]}" --format=csv --max_rows=100000 "$sql" > "$TEST_RECON/$source.bq.csv" || return
  test_mysql --batch --skip-column-names --execute="
    SELECT $local_grain AS period, currency, SUM(gross_cost_micros), SUM(credit_micros), SUM(net_cost_micros)
    FROM $table GROUP BY 1, 2 ORDER BY 1, 2" > "$TEST_RECON/$source.mysql.tsv" || return
  tail -n +2 "$TEST_RECON/$source.bq.csv" | tr -d '\r' | LC_ALL=C sort > "$TEST_RECON/$source.bq.sorted"
  tr '\t' ',' < "$TEST_RECON/$source.mysql.tsv" | LC_ALL=C sort > "$TEST_RECON/$source.mysql.sorted"
  diff -u "$TEST_RECON/$source.bq.sorted" "$TEST_RECON/$source.mysql.sorted"
}
TEST_STANDARD_CUTOFF='PASTE_STANDARD_SOURCE_WINDOW_END_AS_RFC3339_UTC'
TEST_DETAILED_CUTOFF='PASTE_DETAILED_SOURCE_WINDOW_END_AS_RFC3339_UTC'
reconcile_billing standard-day "$TEST_STANDARD" daily_costs "$TEST_STANDARD_CUTOFF" "DATE(usage_start_time, 'America/Los_Angeles')" usage_date
reconcile_billing standard-invoice "$TEST_STANDARD" daily_costs "$TEST_STANDARD_CUTOFF" invoice.month invoice_month
reconcile_billing detailed-day "$TEST_DETAILED" resource_daily_costs "$TEST_DETAILED_CUTOFF" "DATE(usage_start_time, 'America/Los_Angeles')" usage_date
reconcile_billing detailed-invoice "$TEST_DETAILED" resource_daily_costs "$TEST_DETAILED_CUTOFF" invoice.month invoice_month
```

Expect all four diffs empty. Verify the query row bound was sufficient. At the original cutoff `2026-12-13T12:58:03.104562Z`, Standard GBP net for Pacific 1 December 2026 should be 30,309 micros. Explain any differences at later cutoffs using source export evidence. Check representative rows at the full dimension grain, including invoice adjustments and a Detailed short/global resource tuple. Verify compressed archive date membership against published dates and MySQL facts, hashes against each file's latest successful manifest, and matching source generation, identity and account. Cover a DST transition and actual first/last partial dates where present.

For a discrepancy or interruption, keep readers disabled. Retry the failed backfill, or recompute affected Pacific days with `test_collector --source SOURCE refresh --start YYYY-MM-DD --end YYYY-MM-DD` in configured batch sizes. Use incremental again, then reconcile at the new run's cutoff. If the archive was cleared but deletion failed, re-run the same guarded reset before applying the schema change or starting any collection. After deletion, recovery means completing the Pacific rebuild.

After independent reconciliation, provide the exact two reviewed run IDs. The command requires completed backfills, matching successful incremental runs and Pacific publication manifests.

```bash
test_collector mark-reconciled --confirm-account "$TEST_ACCOUNT" \
  --reviewed-run STANDARD_RUN_ID --reviewed-run DETAILED_RUN_ID
test_mysql --execute="SELECT source_kind, usage_date_basis, billing_generation, reconciled_at FROM sync_state;"
```

Expect `status=reconciled` and two ready rows with `America/Los_Angeles` and `pacific-v2-micros-csv-gzip`.
Regenerate the Dropbox Markdown reports via `test_collector --source all incremental` with the normal publication
path. Before reconciliation these reports contain an availability notice. Verify both success manifests before
reopening archive consumption.

## Reopen and accept real TEST reads

Render and install the existing job definition. Verify the MacBook Pro uses Europe/London and the job has hour 13, minute 0 and the intended TEST config and runtime.

```bash
"$OPS/.venv-gcp-billing/bin/python" "$OPS/local/gcp_billing/render_launchd.py" \
  --repo-root "$OPS" --runtime-root "$BILLING_RUNTIME" --environment TEST \
  --python "$OPS/.venv-gcp-billing/bin/python" "${COLLECTOR_CONFIG[@]}" > "$TEST_RECON/collector.plist" || exit 1
plutil -lint "$TEST_RECON/collector.plist" || exit 1
install -m 600 "$TEST_RECON/collector.plist" "$TEST_BILLING_PLIST"
launchctl enable "$TEST_BILLING_JOB"
launchctl bootstrap "gui/$(id -u)" "$TEST_BILLING_PLIST"
launchctl print "$TEST_BILLING_JOB"
```

- Re-enable the established TEST dashboard reader setting and run `launchctl kickstart -k "gui/$(id -u)/uk.co.ukaq.dashboard.test"`. Follow the existing dashboard acceptance checks. Compare local reports and CSV to both reconciled sources, test month presets, custom windows, invoice month, comparison, all-history and resource-to-SKU drill. Verify UK chart labels, partial Pacific dates, London timestamps, both collection statuses, denied Access requests and hosted isolation. [Local dashboard runbook](../dashboard/README.md)
- Stage the reviewed standalone MCP and evidence readers and refresh the existing plugin. Run the five explicit TEST methods through project ChatGPT and Oscar and verify LIVE denial, missing environment denial, continuation and tuple disclosure. Match the returned totals to the same local facts. Verify unsupported quantities and independent controller and proposal readback. [Standalone MCP](../overnight_development/OSCAR_BILLING.md)
- Use the TEST evidence capability with a reconciled window whose UTC endpoints are exact Pacific midnights. Compare it with the same standalone periods. Reject UTC-midnight boundaries and verify receipt generation, exact UTC bounds and legacy evidence readback. Confirm nonbilling evidence windows continue to use UTC. [Evidence runbook](../overnight_development/HOSTED_EVIDENCE.md)
- Observe an actual scheduled 13:00 London incremental run. Confirm both source successes, UTC watermarks, archive manifests and cleared journal. Record reviewed source hashes, bounds, cutoffs, reservations, discrepancies and any acceptance gates still open.
