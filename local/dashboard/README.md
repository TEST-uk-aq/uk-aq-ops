# Local Dashboard Backend

This directory holds the migrated Python backend API used by the dashboard.

Primary file:

- `server/uk_aq_dashboard_api.py`
- `server/Dockerfile` (optional container build)

Run locally from repo root:

```bash
local/scripts/run_dashboard.sh
```

The frontend served by this backend is `dashboard/index.html`.

R2 Billable Usage v1 starts, verified account monthly ends, start-only reporting,
existing subscription/Billing Read configuration, refresh,
TEST acceptance and the separate system-doc handover are described in
[`docs/R2_BILLING_PERIOD_REPORTING.md`](../../docs/R2_BILLING_PERIOD_REPORTING.md).
The existing Standard storage display remains unchanged.

Legacy note:

- dashboard Cloud Run deploy workflow is retired and archived at:
  - `archive/2026-04-21_dashboard-backend-cloud-run-retired/uk_aq_dashboard_backend_cloud_run_deploy.yml`

## Local Accounts Access configuration

The local `/api/accounts/*` backend verifies the `Cf-Access-Jwt-Assertion` JWT
against Cloudflare Access signing keys. It requires these two TEST-only,
backend environment settings in this checkout's `.env`, which is loaded by
`local/scripts/run_dashboard.sh`:

- `UK_AQ_LOCAL_ACCOUNTS_ACCESS_ISSUER`: in Cloudflare Zero Trust, copy the
  team's Access issuer origin, for example the origin formed from the displayed
  team name and `cloudflareaccess.com`. Use the exact HTTPS origin with no path.
- `UK_AQ_LOCAL_ACCOUNTS_ACCESS_AUD`: in Zero Trust, open the existing **local
  dashboard** Access application, choose **Configure**, then under **Additional
  settings** copy its **Application Audience (AUD) Tag**. Do not use the hosted
  dashboard application's tag.

Cloudflare's [JWT validation guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
documents the team issuer origin and the Application Audience tag location.

Set both values only in this checkout's `.env`; do not put them in browser
configuration, shared code, committed templates, or `UK_AQ_OPS_ADMIN_HOSTNAME`.
That existing hostname remains the hosted dashboard setting. Until both values
are valid, private Accounts requests fail closed with
`ACCOUNTS_AUTH_NOT_CONFIGURED`. The Billing API also uses these settings. The local listener, remotely
managed Tunnel and hosted dashboard have their own configuration.

## Install Billing on the local TEST dashboard

Run these steps from the local checkout of `TEST-uk-aq/uk-aq-ops` on the Pro
as the user who runs the installed TEST dashboard. Billing uses the existing
dashboard venv, local listener and personal-admin Access application.

1. Install the existing dashboard requirements and create an owner-only
   configuration file outside this checkout and synced storage.

   ```bash
   .venv/bin/python3 -m pip install -r local/dashboard/server/requirements.txt
   billing_config_dir="$HOME/.config/uk-aq/dashboard-test"
   install -d -m 700 "$billing_config_dir"
   billing_config="$billing_config_dir/billing-reader.json"
   if [ ! -e "$billing_config" ]; then
     install -m 600 local/dashboard/billing-reader.example.json "$billing_config"
   fi
   chmod 600 "$billing_config"
   ```

2. Use the existing admin account through the Pro's actual MySQL Unix socket.
   Substitute that socket path and the existing administrator name. Create the
   reader once and copy its generated password directly into the private JSON.
   If the dedicated account exists, use its existing credential after verifying
   its grants.

   ```bash
   billing_socket='/absolute/path/to/the/installed/mysql.sock'
   billing_admin='existing_mysql_administrator'
   mysql --protocol=SOCKET --socket="$billing_socket" --user="$billing_admin" --password
   ```

   ```sql
   CREATE USER 'uk_aq_gcp_billing_test_dash_ro'@'localhost' IDENTIFIED BY RANDOM PASSWORD;
   ```

   Exit that session and apply the dedicated grants.

   ```bash
   mysql --protocol=SOCKET --socket="$billing_socket" --user="$billing_admin" --password \
     < ../TEST-uk-aq-schema/schemas/local_mysql/gcp_billing_dashboard_reader_grants_test.sql
   mysql --protocol=SOCKET --socket="$billing_socket" \
     --user=uk_aq_gcp_billing_test_dash_ro --password \
     --database=uk_aq_gcp_billing_test \
     --execute='SELECT DATABASE(), CURRENT_USER(), CURRENT_ROLE(); SHOW GRANTS;'
   ```

   Expect the TEST database, the dedicated `@localhost` reader, `NONE` for
   current roles, global `USAGE` and exactly four table-level `SELECT` grants.
   The API checks the same grant set, including mandatory role assignments.

3. Put the actual socket, TEST billing account ID and reader password in the
   private JSON. Keep its database and user as shown in the example. Review
   complete resource tuples in the local TEST copy before allowing them to
   appear in Billing. To find initial Cloud Run candidates, connect as the
   dedicated reader to `uk_aq_gcp_billing_test` and run the following query
   with the configured TEST billing account ID.

   ```sql
   SELECT DISTINCT project_id, resource_name, resource_global_name
   FROM resource_daily_costs
   WHERE billing_account_id = 'REPLACE_WITH_TEST_BILLING_ACCOUNT_ID'
     AND service_description = 'Cloud Run'
     AND project_id IS NOT NULL AND resource_name IS NOT NULL
     AND resource_global_name LIKE '//run.googleapis.com/%'
   ORDER BY project_id, resource_global_name, resource_name
   LIMIT 128;
   ```

   Include the reviewed ordinary Cloud Run tuples required for the release,
   including Snapshot and Communities for acceptance. Copy exact project,
   short-name and global-name values into objects with keys `project_id`,
   `resource_name` and `resource_global_name` in the JSON's
   `resource_identities` list. An empty list keeps resource identities
   withheld and retains all amounts. This is the dashboard's own review file.
   Save updated allowlists atomically with owner-only permissions.

4. Set `UK_AQ_DASHBOARD_BILLING_READER_CONFIG` in this TEST checkout's
   `.env` to the literal absolute path to `billing-reader.json`. The dotenv
   loader takes paths literally. Confirm `UK_AQ_ENV_NAME=test` and the
   existing `UK_AQ_LOCAL_ACCOUNTS_ACCESS_ISSUER` and
   `UK_AQ_LOCAL_ACCOUNTS_ACCESS_AUD` point to the local TEST Access
   application. Restart the installed TEST LaunchAgent.

   ```bash
   launchctl kickstart -k "gui/$(id -u)/uk.co.ukaq.dashboard.test"
   launchctl print "gui/$(id -u)/uk.co.ukaq.dashboard.test"
   ```

   Expect the installed TEST dashboard service to be running. Open
   `/billing` on the existing Access-protected local TEST hostname. The
   report and Collection reload controls read the local billing copy.

### Calculated VAT for operational reports

The Billing VAT selector defaults to Including VAT. The dashboard can calculate
standard-rate VAT for regular GBP charges and signed credits once the operator
has confirmed the billing account’s UK standard treatment. The local billing
copy does not identify tax jurisdiction or per-charge VAT treatment. In the
existing private Billing reader JSON, set `"uk_standard_vat": true` only for an
account whose regular GBP charges are eligible for this estimate. The default
is false. Keep the file private. Reload the Billing report after editing it.

Operational totals exclude exported tax and invoice rounding records. Eligible
gross and credit components round to integer micros per stored fact, and net is
their sum. Other adjustments keep their exported values. Invoice month retains
all exported cost types in totals, tables and CSV for reconciliation. Its chart
shows operational amounts before calculated VAT and excludes tax and rounding.

### Real TEST acceptance

Check direct navigation, reload and browser Back/Forward. Exercise current and
previous months, rolling and custom dates, all history and both date bases.
Reconcile the chart, all table pages and CSV to the same local MySQL facts and
representative existing read-only MCP totals. The CSV separates summary,
breakdown and cost-type records, with exact integer micros. Compare reviewed
Snapshot and Communities resources at SKU level for 1–3 and 4–10 December
2026 using the custom baseline. Check account coverage, observed zero rows,
missing facts and corrections where present. Verify both Collection sources,
watermarks, run history and next expected schedule. Exercise direct unsigned,
forged, expired, service-token and wrong-audience denial, hosted Billing
unavailability and the four existing dashboard pages. Confirm the dashboard
reads cause no BigQuery query or collector activity.

For rollback, restore the original tracked dashboard files from the pre-change
snapshot into the active paths, remove the Billing setting from the TEST
`.env`, and restart the same TEST LaunchAgent. If the reader was created for
this rollout, the administrator can retire it with
`DROP USER 'uk_aq_gcp_billing_test_dash_ro'@'localhost';`.
