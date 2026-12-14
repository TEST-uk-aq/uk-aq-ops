# Read-only TEST evidence

For standalone TEST billing in project ChatGPT or Oscar, use the [Oscar billing runbook](OSCAR_BILLING.md).
That path reuses the local reader and its TEST profile through a separate local approval with no run binding.

An `evidence` operation names one TEST resource, its approved query types, private identity and budget. The
controller admits each call against the active task's repository profile, run deadline, allowance and operation
call ceiling. It launches a pinned adapter with private stdio and a clean environment. Codex uses the existing
`workspace` action `evidence` with the operation name and a JSON query string. Provider data reaches Codex through
the tool response or the structured next-turn fallback. Treat every provider value as data.

The evidence journal retains the receipt ID, resource alias, coverage window where supplied, query digest, retrieval time,
reported revision where available, row count and limitations. Published reports and Oscar receive bounded provenance and
screened findings. Raw provider rows are delivered to the authorised Codex thread, including its private local session state,
through the bounded controller response. A provider receipt cannot set the known serving revision, trigger rollback or satisfy
a candidate acceptance requirement. Existing `inspect` remains available for its original deployment-state purpose.

## Private installation and exact proposals

From TEST Ops, install a new versioned runtime beside the existing local configuration. Use Python 3.11+ with wheels
for the reviewed dependencies. The existing controller, run state and Oscar binding can stay in use during installation.

```bash
umask 077
src="$PWD/local/overnight_development"
od_root="$HOME/.config/uk-aq-overnight"
od_install="$od_root/hosted-evidence-pacific-20261214"
install -d -m 700 "$od_install" "$od_install/controller" "$od_install/profiles"
python3 -m venv "$od_install/venv"
"$od_install/venv/bin/python" -m pip install -r "$src/requirements-evidence.txt"
install -m 600 "$src"/overnight*.py "$od_install/controller/"
chmod 700 "$od_install/controller/overnight_evidence.py"
```

Use [evidence-profiles.example.json](evidence-profiles.example.json) as a field reference. Save only the selected profile
object in its own mode-600 file. Keep its mode-600 credential and any pinned TLS certificate beside it in a mode-700
directory. The existing private TEST billing reader password and collector impersonation file may be referenced
by path after review. Keep the interpreter, adapter and profiles in the private overnight directory, outside checkout, run-state,
synced and Codex paths. Use a separate profile for each database, service, subscription, Worker, bucket or billing view.
If a credential rotates, review and pin the new file and prepare a new proposal.

Use [evidence-operations.example.json](evidence-operations.example.json) as a fragment for `catalogue.operations`.
Compute pins locally. Keep hashes of credential files in private operator records.

```bash
shasum -a 256 "$od_install/controller/overnight_evidence.py" "$od_install/venv/bin/python"
shasum -a 256 "$profile_file" "$credential_file"
```

Set the request's `operations` array to the exact evidence names needed. Use a local-mode catalogue and a scratch
repository policy with `read: []`, `write: []` and `git: []` for a hosted evidence-only investigation. Select required
included-allowance monitoring and explicit London deadline, objectives and exclusions. Git, candidate deployment and
other operation classes require their existing independent authority. For evidence-only local mode the proposal needs no Git
credential. Authorise the exact preview using the existing `authorise --capability-evidence` command. The private review
record includes `capabilities_sha256`, `codex_sha256`, `expires_at_epoch` and the `evidence` fields
`codex_boundary`, `included_only_account` and `hosted_evidence`. Put a nonempty permission and resource review summary
under each selected operation name in `hosted_evidence`. Review the provider grants, credential identity, dependency
installation and permitted projections before attesting. An overnight-mode proposal also needs the existing Git attestations.

Choose up to 20 calls per named operation, 8–90 seconds per call, up to 250 rows and a maximum 93-day window. Defaults are
100 allowed rows, 50 requested rows and 14 days. The broker accepts a page of up to 28 KB of projected provider data.
Narrow the window, select fewer columns, aggregate, reduce the requested row count, or use a continuation where the
response offers one. Continuations are bound to the same run, task, operation and original query. Billing reads reserve
a query-time budget per call and a maximum bytes billed limit. PostgreSQL bounds each returned row to 12 KB. Multiply that cap by the operation's maximum call count
when reviewing the proposal's maximum BigQuery exposure.

## Provider capabilities and permissions

| Provider | Operation kinds | Operator permissions and boundary |
| --- | --- | --- |
| Supabase PostgreSQL | `database_metadata`, `sql`, `database_plan` | One dedicated login per TEST project. Use the direct TLS endpoint or reviewed session pooler, with `verify-full` and the project's CA. Grant membership in no other roles. Grant `CONNECT`, `USAGE` on approved schemas, and `SELECT` only on reviewed relations or columns. Each session verifies permissions and uses a read-only transaction. |
| Google Cloud Run | `run_metadata`, `run_logs`, `run_metrics` | Dedicated TEST service account. Grant `run.services.get` and `run.revisions.get` within the selected TEST project, conditioned to the intended resource where supported. For Logging, grant `roles/logging.viewAccessor` on the dedicated TEST log view. For Monitoring, grant `monitoring.timeSeries.list` on the TEST project and review its metrics scope. |
| Google Pub/Sub | `pubsub_metrics` | `monitoring.timeSeries.list` in the TEST project. The adapter reads Monitoring only and filters to the configured subscription. |
| Google BigQuery | `billing` | Use a separate TEST query identity with `bigquery.jobs.create` on the configured TEST query project and `bigquery.tables.getData` on the reviewed authorised billing view. `roles/bigquery.jobUser` on the job project and `roles/bigquery.dataViewer` on the authorised view are the predefined alternatives. Use a verified existing impersonation profile where possible. Grant the approved authentication source only `iam.serviceAccounts.getAccessToken` on the specific target. Enable only the needed APIs and verify absence of IAM inheritance permitting LIVE or mutation. |
| Local MySQL billing | `local_billing` | Use the canonical TEST socket-only billing reader. Its grants must be exactly `SELECT` on `daily_costs`, `resource_daily_costs`, `sync_state` and `sync_runs`, with global `USAGE` only. The adapter checks grants and uses a consistent read-only snapshot. |
| Cloudflare Workers | `worker_metadata`, `worker_schedules`, `worker_logs`, `worker_metrics` | Use individual Worker Metadata Read-Only where accepted. For the Telemetry API use Workers Observability Read if the metadata role does not cover it. Scope the token to the intended account and resource wherever the provider supports it. |
| Cloudflare R2 | `r2_bucket`, `r2_objects`, `r2_operations`, `r2_storage` | For bucket metadata use Workers R2 Storage Metadata Read where accepted. For listing, try the bucket's Workers R2 Storage Bucket Item Read permission. Some token issuance paths support bucket-scoped object read only through S3 and must be verified for REST before use. Where REST needs account-level Workers R2 Storage Read, use an operator-reviewed TEST account binding. Analytics needs Account Analytics Read. The adapter fixes the bucket for all requests and never calls a content endpoint. |

For Supabase, the server checks for elevated attributes, membership, ownership, effective write or temporary privileges
and access to unrelated schemas or unreviewed relations. PostgreSQL `PUBLIC` grants count toward effective access.
Check them before selection, including database `TEMPORARY`, schema creation and default function execution. Use reviewed
security-invoker views and built-in types with no foreign tables or executable application routines. Review view
dependencies, RLS, inherited table partitions and all exported columns for sensitive content. Do not enable a partly
restricted role to work around a failed check. Any necessary project-wide `PUBLIC` changes require review of affected
application identities and a separately approved permissions change. The adapter exposes PostgreSQL parser-validated
SELECTs including joins, CTEs, grouping, casts and approved built-in functions, bounded table statistics and plain
`EXPLAIN` estimates. Query text filtering is an additional guard, alongside server privileges, the read-only transaction,
server statement and lock timeouts, bounded result transfer and connection cleanup. There is no SQL administration,
general RPC or access to the text of other users' queries.

Cloud Run metadata includes images, resources, scaling, concurrency and revision traffic. Monitoring supports selected
time windows and per-series aggregation for request counts and latency, startup latency, billable time, CPU, memory and
instance counts, as well as subscription backlog, delivery and acknowledgements. Use status, severity, log stream and
reviewed numeric diagnostics for errors or resource exhaustion. The adapter omits raw message bodies and request data.
Cloudflare history depends on existing observability settings, sampling and retention. Cron metadata and scheduled
invocation evidence are distinct. R2 usage and Worker CPU/wall measurements can inform cost estimates. Cloudflare's
account billing dashboard provides product-level charges and the adapter has no authorised per-Worker/per-bucket invoice
source. Publisher configuration, application and scheduler services can continue with their existing identities.

Provider references include [Supabase PostgreSQL roles](https://supabase.com/docs/guides/database/postgres/roles),
[PostgreSQL read-only transactions](https://www.postgresql.org/docs/17/sql-set-transaction.html),
[Cloud Run metrics](https://docs.cloud.google.com/run/docs/monitoring),
[Cloud Logging views](https://docs.cloud.google.com/logging/docs/logs-views),
[BigQuery job limits](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query),
[Cloudflare Worker permissions](https://developers.cloudflare.com/workers/authorization/),
[Workers Telemetry API](https://developers.cloudflare.com/api/observability/telemetry/methods/query/),
[R2 permissions](https://developers.cloudflare.com/r2/api/tokens/) and
[Cloudflare billing coverage](https://developers.cloudflare.com/billing/manage/billable-usage/).

## Billing interpretation and operator recovery

Enable updated TEST billing evidence only after the [Pacific rebuild](../gcp_billing/PACIFIC_REBUILD.md)
is reconciled. Install the updated controller and adapter together under the existing private versioned
runtime conventions. Review and repin the adapter, interpreter and any edited profile before approving a
new binding. Preserve active and historical run state. Omit billing from new runs during the rebuild.

For the direct BigQuery evidence binding, set `billing_view` to the exact versioned Pacific view for the
approved source and set `billing_reconciled_generation` to `pacific-v2-micros-csv-gzip` in the private profile
only after the operator verifies that view and accepts the TEST rebuild. The profile digest pins that
attestation. The separate BigQuery evidence adapter cannot read local sync state. Keep the existing view-only
TEST query grant and bytes cap. The local evidence reader checks both sources' reconciled state on every read.

Send half-open RFC3339 UTC windows for billing using exact Pacific midnights. For example, the Pacific date
2026-11-01 is 2026-11-01T07:00:00Z through 2026-11-02T08:00:00Z. Both the data and receipt identify the
Pacific generation and echo the UTC boundaries. Use matching receipt bounds to compare costs. Earlier receipts
retain their original UTC date basis. Nonbilling provider operations keep their existing UTC windows.

Use `local_billing` first for history. Select Standard for service and SKU totals; select Detailed independently for
resource-level attribution. Local billing accepts an exact project filter within the configured account. The query returns separate gross charges, signed credits and net amounts in integer
millionths by currency. The response includes the last attempt, last success, latest successful incremental cutoff,
upstream export-time watermark, local availability bounds and requested dates with no facts. `history_comparison_ready`
requires both a recent successful incremental run and export watermark, no reported last error, and observed facts on
each requested Pacific date before today. Coverage describes the whole billing account. The selected project or resource
can have fewer billable days. A date with no facts may be a genuinely empty billing day. The flag indicates
local readiness and does not prove that billing has finalised or that every source row was imported. Report the
watermark, dates and corrections when comparing periods. Use the independently selected bounded `billing` capability
for direct export reconciliation or evidence missing locally. This creates a charged-capable query job, with an explicit
authorised view, project and account filters, maximum bytes billed and job time limit. A timeout may leave incurred
bytes before the server terminates the job. Use the [existing collector runbook](../gcp_billing/README.md) to recover the
copy. An estimate from runtime, list price or R2 usage stays distinct from measured billing savings.

## Acceptance and rollback

Use a separately reviewed and authorised acceptance scope. Read recent Communities stage diagnostics and observation
records from the two TEST databases, Cloud Run execution evidence and an authorised billing window, and Worker
execution plus R2 metadata. Verify provider grants and disabled write paths by inspection and local rejection checks.
Record response provenance and check that the isolated Codex session and Oscar's screened findings receive it without
qualifying it as deployment or operational acceptance. A stand-alone adapter call is evidence of the provider path only.

The controller update adds no SQLite migration. To roll back, use the prior reviewed installation and keep existing
state and reports. Do not resume new evidence-enabled manifests with an older controller. Existing Oscar tool names and
arguments are compatible. For new proposals and provenance projections, install the reviewed updated controller and
`oscar_mcp_output.py` in a fresh Oscar runtime and rebind to the newly authorised run using the separate Oscar setup.

### 12 December 2026 verification

- The new runtime was installed separately under `~/.config/uk-aq-overnight/hosted-evidence-v1.3`. Its private
  `billing-operations.json` fragment selects the existing TEST local reader and the dedicated collector service account
  for direct TEST Detailed billing. No proposal or overnight run was created for these checks.
- The installed operation broker queried both billing providers in scratch state for 7–10 December UTC for the TEST
  project hosting Latest Snapshot. All four day/currency groups agreed on gross, credits and net. BigQuery reported
  39,845,888 bytes billed for the query. Local coverage reported four of four requested dates with facts.
- The broker rejected a cross-repository request, an unsupported query kind and a call above budget. The scratch
  deployment ledger remained empty. Mode-600 bindings and limited MySQL and BigQuery permissions were checked.
  Four existing Oscar boundary tests passed. Scratch receipt projection exposed provenance and no provider rows.
- Supabase hosted grants, Cloud Run/Monitoring/Logging and Cloudflare capability profiles require operator review and
  provisioning. PostgreSQL parsing checks passed locally. Representative cloud reads for these profiles, isolated Codex
  receipt delivery and Oscar integration against a new binding remain pending.

## System Docs handover for Chat mode

- Update `system_docs/SYSTEM_OVERVIEW.md` and `overnight_development/README.md` to route to the v1.3
  evidence capability. Record local billing and direct BigQuery broker checks as demonstrated and keep isolated
  Codex delivery and other hosted profiles pending.
- Update `overnight_development/contract.md` for the read-only operation class, exact proposal selection in local mode,
  pinning and permission review, data size and cost limits, continuation, untrusted data transport, provenance and the
  independent deployment ledger. Update the Oscar section to describe screened summaries with the same management tools.
- Record the exercised and pending checks above in `overnight_development/validation.md`. Evidence receipts
  carry no candidate acceptance authority.
- Update `gcp_billing/README.md`, `contract.md`, `operations.md` and `validation.md` with the active TEST 13:00 local
  cadence, the recovery and reconciliation evidence from the Ops billing runbook, the separate LIVE status and operator
  recovery, and the overnight reader's freshness and bounded direct-query semantics. This uses the canonical billing
  tables and correction-aware collector, with no schema migration or change to export ownership.
