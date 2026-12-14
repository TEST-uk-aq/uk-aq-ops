# Independent hosted GCP Billing

This TEST implementation follows the approved System Docs revision `11a0244613003fdff3b09ee51e96d665cdadf3db`. The collector is dispatched on a standard GitHub-hosted Linux runner and writes to two dedicated private R2 buckets. The existing API Worker serves sanitised data to the shared dashboard. The MacBook Pro continues its own collection and reporting.

## Publication and reporting

- Collection reuses the Pacific v2 view DDL, exact token/schema verification, integer canonical daily-fact query, money invariants and BigQuery dry-run budget accounting from the Pro collector. Both sources keep independent state. An incremental run discovers affected dates by observed export time using the configured overlap and settling period. It replaces complete charge-date aggregates through a fixed cutoff. A reviewed date-range refresh leaves the incremental watermark at its previous value.
- The private bucket contains immutable `v1/<source>/commits/<version>.json.gz` canonical commits with full history, per-day cutoffs, counts and SHA-256 digests. Separate immutable attempts/failures record query job IDs, individual reservations, available actual processed/billed bytes and cache state. Staged attempt evidence records prospective results. The current serving pointer is the commit receipt. Private start receipts preserve the run label if a runner is interrupted before terminal job statistics arrive.
- The serving bucket contains `v1/<source>/snapshots/<version>.json.gz` and `v1/current/<source>.json`. The pointer links a version to its canonical and serving objects. The collector creates immutable objects with `If-None-Match: *` and compares the pointer's original ETag with `If-Match`. A retry reconciles an ambiguous write by reading back the intended bytes. Failed collection can update status by CAS while keeping the previous version and watermark. A rejected CAS cannot replace a concurrently committed version. Replay starts from the current pointer. AWS SDK retry count and timeouts are bounded.
- Complete gzip JSON snapshots use positional rows and dimension dictionaries. Reporting dimensions include Pacific charge date, original invoice month, currency, cost type, project, service, SKU and safely classified resource. Money transports gross, signed credits and their per-fact VAT-adjusted equivalents as decimal strings. The browser derives net and uses BigInt throughout aggregation. Standard supplies account summaries independently from Detailed resource reporting. Collection metadata includes per-source observed coverage and 20 recent attempts. The browser loads full snapshots only for Reports and reuses each verified version in panel memory. The Worker serves authenticated status and streams gzip objects from fixed routes.
- The initial size limits are 16 MiB compressed per reporting snapshot, 96 MiB uncompressed per canonical or reporting document, 1 million reporting rows and 64 KiB per manifest. Check representative TEST compression and runtime before operation. Exceeding a limit fails publication. The full report supports date gaps. Collection status provides a count and explicitly defers gap detail to Reports when a source has more than 512 gaps.
- The disclosure policy matches the complete short/global resource identity and project tuple. Account-level distinctions and the four reviewed special service buckets take precedence. Other identities collapse into unassigned or withheld groups. Reviewed resources alone get individual resource selectors. Project IDs and Google service/SKU catalogue IDs are displayed, with optional operator-reviewed names from policy. Free-text provider descriptions, raw resource identities outside the policy, and hashes derived from withheld resources stay out of snapshots. Optional label maps are keyed by the exact project, service or SKU ID. Review the complete policy independently of the local and Oscar permissions.

## TEST provisioning

All provisioning and rollout below require separate operator authorisation. Run commands with TEST credentials and environment-specific shell variables in a dedicated Bash session with shell tracing disabled. Keep JSON, keys and downloaded billing objects in a private directory with mode 0700. Use the existing GitHub repo variable `UK_AQ_ENV_NAME=TEST` and existing dashboard deployment configuration, including `UK_AQ_OPS_ADMIN_HOSTNAME`. Hosted Billing uses repository-level Actions secrets and variables managed by the central UK AQ sync. Repository secrets are available to eligible workflows across the repository.

1. Use dedicated Google Workload Identity Federation and a dedicated service account. Create a fresh pool exclusively for this provider. IAM subjects are scoped to a pool, so keep this provider as the pool's sole provider and restrict who can administer it. If a previous configuration exists, review and remove its superseded impersonation binding before rollout. Keep the dedicated service account if it is already provisioned. Use the commands below with TEST-local inputs and stop if any provisioning command fails.

   ```bash
   repo='TEST-uk-aq/uk-aq-ops'
   repo_id=$(gh api "repos/$repo" --jq '.id | numbers')
   repo_owner_id=$(gh api "repos/$repo" --jq '.owner.id | numbers')
   [[ "$repo_id" =~ ^[0-9]+$ && "$repo_owner_id" =~ ^[0-9]+$ ]] || exit 1
   billing_workflow="uk_aq_hosted_billing_collect.yml"
   billing_subject="repo:$repo:ref:refs/heads/main"
   wif_number=$(gcloud projects describe "$wif_project" --format='value(projectNumber)')
   gcloud iam service-accounts create "$billing_sa_name" --project "$billing_sa_project"
   billing_sa="$billing_sa_name@$billing_sa_project.iam.gserviceaccount.com"
   gcloud iam workload-identity-pools create "$billing_pool" \
     --project "$wif_project" --location global --display-name 'Hosted Billing' || exit 1
   gcloud iam workload-identity-pools providers create-oidc "$billing_provider" \
     --project "$wif_project" --location global --workload-identity-pool "$billing_pool" \
     --issuer-uri https://token.actions.githubusercontent.com \
     --attribute-mapping 'google.subject=assertion.sub' \
     --attribute-condition "assertion.repository_id=='$repo_id' && assertion.repository_owner_id=='$repo_owner_id' && assertion.ref=='refs/heads/main' && assertion.workflow_ref=='$repo/.github/workflows/$billing_workflow@refs/heads/main' && assertion.event_name=='workflow_dispatch' && assertion.sub=='$billing_subject'" || exit 1
   gcloud iam service-accounts add-iam-policy-binding "$billing_sa" --project "$billing_sa_project" \
     --role roles/iam.workloadIdentityUser \
     --member "principal://iam.googleapis.com/projects/$wif_number/locations/global/workloadIdentityPools/$billing_pool/subject/$billing_subject"
   gcloud projects add-iam-policy-binding "$billing_query_project" \
     --role roles/bigquery.jobUser --member "serviceAccount:$billing_sa"
   provider_path="projects/$wif_number/locations/global/workloadIdentityPools/$billing_pool/providers/$billing_provider"
   ```

   Before running the provisioning commands, confirm the TEST repository's OIDC subject format in GitHub settings. For immutable subjects, set `billing_subject` to `repo:TEST-uk-aq@$repo_owner_id/uk-aq-ops@$repo_id:ref:refs/heads/main` in the command block. Use the same exact subject in the provider condition and the service-account binding. [GitHub OIDC subject formats](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims) · [Google workload identity pool guidance](https://docs.cloud.google.com/iam/docs/best-practices-for-using-workload-identity-federation)

   In BigQuery grant `roles/bigquery.dataViewer` on the two exact Pacific v2 views to the dedicated service account. Inspect their existing source-access setup. If the views already authorise underlying reads, prefer that boundary. With ordinary views, grant only the additional exact raw-table reads required for these two views. Use view/table Sharing > Permissions and add the service account with BigQuery Data Viewer at those resources. Confirm the query project, source dataset, BigQuery location, account, exact tables and historical boundaries from approved TEST configuration before dispatch. No schema or view DDL change is required.

2. Create two private buckets in the TEST Cloudflare account used for the dashboard Worker. Use the confirmed Cloudflare account with the repository's Wrangler installation.

   ```bash
   CLOUDFLARE_ACCOUNT_ID="$billing_cf_account" npx --no-install wrangler r2 bucket create "$billing_state_bucket"
   CLOUDFLARE_ACCOUNT_ID="$billing_cf_account" npx --no-install wrangler r2 bucket create "$billing_serving_bucket"
   ```

   Run these commands from `workers/uk_aq_dashboard_online_api_worker`. Leave public development URLs and custom R2 domains disabled. Under R2 API Tokens create two Object Read & Write keys, each scoped to exactly one bucket. The collector receives both scoped keys. The Worker receives only the native serving-bucket binding and has fixed GET routes. The Worker has no collector bucket binding or S3 keys. Keep the dashboard Worker on Free, its workers.dev and preview routes disabled, and the existing hosted Access application covering the complete admin hostname including `/api/billing/*`. Confirm Cache Rules bypass Billing and no other route can expose the serving bucket.

3. Complete `source.example.json` with the reviewed TEST source values, including the BigQuery query project, and the established overlap, settling and byte limits. The known earliest Pacific dates are preconditions for a full historical bootstrap. Complete `r2.example.json` with the private S3 API endpoint and the two TEST bucket names. Set `environment` explicitly in each JSON from the environment that owns its configured resources, using the exact uppercase name (`TEST` for this rollout). The collector requires both declarations to match the independently configured `UK_AQ_ENV_NAME` before creating its provider clients or accessing BigQuery or R2. Resolve any mismatch by reviewing the configured resources and credentials. Use a separate environment-owned credential pair scoped to each bucket. Store each Access Key ID and its corresponding secret access key as individual scalar secrets.

   Complete and review `disclosure.example.json`. Advance the integer policy `revision` for reviewed data or disclosure-code changes. Entries in `resource_identities` contain exactly `project_id`, `resource_name` and `resource_global_name`. The sample empty list withholds all individually named resources. Set `uk_standard_vat` to the reviewed TEST preference. Only add separately reviewed labels under `labels.project`, `labels.service` or `labels.sku`.

   ```bash
   policy=$(jq -ce . "$policy_file")
   policy_sha=$(printf '%s' "$policy" | shasum -a 256 | cut -d' ' -f1)
   ```

   Record the TEST values in the private `env-vars-master.csv` and populate the managed TEST Ops sync input using the mapping below. Store each JSON value as a single compact JSON object on its own assignment line. Use the exact compact policy bytes used to compute `policy_sha`.

   | Repository setting | TEST value source |
   | --- | --- |
   | `HOSTED_BILLING_GCP_WIF_PROVIDER` | `provider_path` from step 1 |
   | `HOSTED_BILLING_GCP_SERVICE_ACCOUNT` | `billing_sa` from step 1 |
   | `HOSTED_BILLING_SOURCE_CONFIG` | Reviewed source JSON |
   | `HOSTED_BILLING_DISCLOSURE_POLICY` | Compact `policy` JSON |
   | `HOSTED_BILLING_R2_CONFIG` | Reviewed R2 configuration JSON |
   | `HOSTED_BILLING_R2_STATE_KEY` | State-bucket R2 Access Key ID |
   | `HOSTED_BILLING_R2_STATE_SECRET_ACCESS_KEY` | State-bucket R2 secret access key |
   | `HOSTED_BILLING_R2_SERVING_KEY` | Serving-bucket R2 Access Key ID |
   | `HOSTED_BILLING_R2_SERVING_SECRET_ACCESS_KEY` | Serving-bucket R2 secret access key |
   | `HOSTED_BILLING_POLICY_SHA256` | `policy_sha` above |
   | `HOSTED_BILLING_SERVING_BUCKET` | Dedicated serving bucket name |
   | `HOSTED_BILLING_ACCESS_AUD` | Existing hosted admin Access application's audience |
   | `HOSTED_BILLING_ACCESS_EMAIL` | Personal administrator's exact email |
   | `HOSTED_BILLING_ENABLED` | `false` for initial rollout |

   From the TEST Ops root, use the existing sync script. For a Billing-only sync, point `billing_env_file` to a private mode-0600 env file containing the assignments above. The target map routes the thirteen secrets and the `HOSTED_BILLING_ENABLED` variable to TEST Ops. Keep Billing entries out of `.env.supabase` and keep hosted Access values separate from local Access and service-token identities. When migrating an existing setup, finish any active collector runs and pause dispatches while updating the repository secrets and workflow together. Replace the former JSON values in the two `_KEY` repository secrets with the Access Key IDs when applying the four-secret configuration.

   ```bash
   scripts/uk_aq_sync_github_secrets.sh --repo "$repo" --env-file "$billing_env_file" \
     --supabase-env-file /dev/null --targets-file config/uk_aq_github_env_targets.csv
   ```

## TEST rollout and acceptance

1. Review and publish the complete TEST changes through the operator's authorised workflow. Leave the job disabled in `cloudflare/scheduler/jobs.toml`. The current Pages deployment and scheduler config sync can run on qualifying pushes, so keep `HOSTED_BILLING_ENABLED=false` before the reviewed change reaches the default branch. The collector workflow accepts dispatches from the default branch only.
2. Dispatch **one batch at a time**, waiting for its GitHub result before dispatching the next. Repeat each source until its private commit state has `backfill_next_date > backfill_last_date` and a non-null observed watermark. Inspect committed pointers and private evidence through R2 operator credentials in the private directory. Review real export history and both immutable backfill cutoffs. A nonzero workflow exit can coexist with a successful commit for the other source. Inspect both current pointers.

   ```bash
   gh workflow run "$billing_workflow" --repo "$repo" --ref main -f mode=backfill -f source=standard
   gh workflow run "$billing_workflow" --repo "$repo" --ref main -f mode=backfill -f source=detailed
   gh workflow run "$billing_workflow" --repo "$repo" --ref main -f mode=incremental -f source=both
   gh run list --repo "$repo" --workflow "$billing_workflow" --limit 5
   gh run watch "$run_id" --repo "$repo" --exit-status
   ```

   Use an operator-only AWS CLI profile with the appropriate bucket-scoped key for each command. The pointer's version tells you which private evidence to review. Keep outputs in private files.

   ```bash
   aws --profile "$serving_profile" --endpoint-url "$billing_r2_endpoint" s3api get-object \
     --bucket "$billing_serving_bucket" --key "v1/current/$source.json" "$private_dir/$source-current.json" >/dev/null
   version=$(jq -er .version "$private_dir/$source-current.json")
   aws --profile "$state_profile" --endpoint-url "$billing_r2_endpoint" s3api get-object \
     --bucket "$billing_state_bucket" --key "v1/$source/commits/$version.json.gz" "$private_dir/$source-commit.json.gz" >/dev/null
   ```

3. Reconcile both sources at matched cutoffs to the authoritative BigQuery views and the existing TEST Pro facts where their cutoffs agree. Compare all available charge dates and invoice months by currency with gross, signed credits and net, then check representative complete dimension tuples and historical corrections. Treat differing cutoffs as provisional. Review per-day cutoffs in the private commits when a refresh has advanced only one interval. Verify reviewed/unassigned/withheld categories and per-fact VAT arithmetic. Use the exact versions reviewed after catch-up.

   ```bash
   gh workflow run "$billing_workflow" --repo "$repo" --ref main \
     -f mode=reconcile -f source=standard -f reviewed_version="$reviewed_standard"
   gh workflow run "$billing_workflow" --repo "$repo" --ref main \
     -f mode=reconcile -f source=detailed -f reviewed_version="$reviewed_detailed"
   ```

   Each successful publication records readiness for that source. Reconciliation is an explicit operator attestation recorded against the previous version by CAS. The command itself does not perform reconciliation queries. If a version changed after review, check the new commit before making the attestation. Wait for each workflow to finish before dispatching the next.

4. After both reconciliations succeed, set `HOSTED_BILLING_ENABLED=true` in the managed TEST configuration and apply it through the same repository sync. Then deploy the existing API Worker and Pages with the same capability.

   ```bash
   gh workflow run uk_aq_ops_dashboard_api_worker_deploy.yml --repo "$repo" --ref main
   gh run watch "$worker_deploy_run_id" --repo "$repo" --exit-status
   gh workflow run uk_aq_ops_dashboard_pages_deploy.yml --repo "$repo" --ref main
   gh run watch "$pages_deploy_run_id" --repo "$repo" --exit-status
   ```

   Open `/billing` on the protected TEST admin hostname. Use browser network inspection and Workers Logs to verify same-origin authenticated reads, explicit denial on direct origins or wrong audiences, wrong user, service tokens and unauthenticated requests, and independent authorisation on the manifest and both data routes. Confirm fixed routes reject supplied keys and old version preconditions, responses use private no-store and no sensitive snapshots persist in browser storage. Exercise config disabled, unpublished and stale/error states using real operations where available. Check Accounts, Media, Ingest and Ops, and the local Billing report and CSV. Verify hosted Billing with the Pro switched off.

5. With full representative history, exercise all report presets, custom Pacific dates, invoice months, month-to-date clipping, Monday week grouping, historical comparisons, currency, VAT, selectors and resource/SKU drill-down, sort, pagination, chart Other, missing dates and full CSV. Check chart/table/CSV against committed versions and exact decimal totals. Measure actual gzip sizes and inputs per source. Verify report filters fetch only lightweight manifests when snapshot versions are unchanged, the Collection panel fetches only metadata, and dashboard traffic produces no BigQuery jobs. In Cloudflare Workers Logs filter invocations by `/api/billing/hosted/*` on the deployed Worker. Capture `$workers.cpuTimeMs`, outcome and wall time for cold and warm manifest and snapshot requests and repeated filtering, and compare CPU with the Free 10 ms/request limit. Count R2 operations and internal/external subrequests using invocation traces or metrics. Expect two R2 gets for a manifest and three for a snapshot plus the platform Access identity lookup. A missing measurement or CPU-limit outcome leaves Free acceptance open. Record actual BigQuery billed/processed bytes, cache hit and missing-stat counts separately from reservations using private evidence. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)

6. After the operator separately approves scheduling, set the TEST job's `enabled` to `true` and apply the existing scheduler config sync. The push-triggered sync is the normal path. To re-run it explicitly after the reviewed config reaches main, use the existing workflow below. The real acceptance event is the 13:00 UTC scheduler dispatch **and** a successful incremental Actions run with both R2 pointers advanced to their resulting committed versions.

   ```bash
   gh workflow run uk_aq_cloudflare_scheduler_ops_config_sync.yml --repo "$repo" --ref main
   ```

## Recovery and policy changes

If R2 credentials need replacement, finish active runs and pause dispatches. Update both members of the affected bucket's pair in the managed environment-specific configuration, then sync that pair to the intended repository before resuming. Confirm the state and serving Access Key IDs are distinct and each pair is scoped to its own bucket. Preserve the bucket names, committed pointers and objects. To roll back to a collector revision that expects JSON credentials, restore its matching workflow and the former JSON secret format together before resuming dispatches.

The BigQuery query project is part of each source's durable identity. Changing it or opening a commit written by a collector that omitted it will fail the state identity check. If any such commits exist, preserve their pointers and objects and obtain a reviewed recovery plan before resuming collection.

Retry the same bounded operation from the last committed pointer. Use `mode=refresh`, one source and inclusive Pacific `start` and `end` for a reviewed charge-date range within the configured batch cap. To recover or reproject a specific committed version without querying BigQuery, use `mode=republish` with one source and its exact current `reviewed_version`. Completed backfill cursors and canonical facts persist separately for Standard and Detailed. If a run was interrupted, inspect private evidence, the serving pointer and GitHub status together before retrying. A workflow interruption may leave unreferenced staged objects or lack terminal job statistics.

For disclosure restrictions, disable Billing in the Worker first and confirm the direct protected API is unavailable. Keep Access enforced throughout. Update the distinct collector policy secret and required Worker digest, dispatch reviewed `republish` for both sources, confirm both new heads carry the reviewed digest, then deploy with Billing enabled. Keep the Worker policy at the new digest throughout reactivation. Already downloaded browser data cannot be revoked. Older snapshot keys are inaccessible through the fixed routes. No automatic deletion is installed. Any separately reviewed cleanup should run with writers stopped and preserve both current commits, every current serving object and retained canonical history/evidence required by the operator. Keep public bucket access disabled.

To roll back hosted delivery, disable the capability, redeploy the existing Worker and Pages, and separately disable the TEST scheduler job if activated. Preserve private objects and pointers for recovery. The Pro collector, MySQL, Dropbox, local API and Oscar can continue independently.

## File and promotion scope

- Hosted implementation and templates under `hosted/gcp_billing/`, plus `.github/workflows/uk_aq_hosted_billing_collect.yml`.
- Existing query helper extension in `local/gcp_billing/collector.py`. Local execution retains its credential file and existing query settings.
- Worker route `src/routes/billing.ts`, entry wiring `src/index.ts`, verified identity helper `src/lib/accounts_auth.ts`, and environment types `src/lib/upstream.ts`, all under `workers/uk_aq_dashboard_online_api_worker/`.
- Shared dashboard files `dashboard/index.html`, `dashboard/assets/billing.js`, `dashboard/assets/billing-hosted.js` and `scripts/dashboard/generate_dashboard_config.mjs`.
- The two existing dashboard deployment workflows, `config/uk_aq_github_env_targets.csv`. The local, git-ignored `env-vars-master.csv` has the matching catalogue entries. Apply those entries with environment-owned values preserved.
- TEST-only job in `cloudflare/scheduler/jobs.toml`. Pre-change TEST snapshots use `archive/2026-12-14/`.

For eventual operator-owned LIVE promotion after TEST acceptance, use the reviewed complete shared code, templates and workflows above. Preserve LIVE-specific catalogue values and independently provision its repository-level Actions configuration, dedicated Google pool, provider and service account, buckets, scoped keys, policy, Access and scheduler entry. Exclude TEST archives and TEST `jobs.toml`. Use LIVE's own history bootstrap and separate approval before deploying or scheduling.


## Local structural validation and archive receipts

- Python source compiled and the hosted CLI imported with the declared BigQuery and boto3 SDKs. Their installed client signatures support the explicit BigQuery job IDs, retries and timeouts and the R2 S3 PutObject ETag preconditions. Linux Python 3.12 binary dependencies resolved. Python 3.14 on the local Mac needed a temporary older cryptography wheel for the import probe. The Python 3.12 workflow requirements are unchanged by that probe.
- Worker TypeScript checked with the repository's compiler. Wrangler-generated deployment types confirmed the R2 binding, Access audience and manual gzip encoding option. JavaScript syntax passed for the shared rendering code, adapter, generator and inline scripts. Generated Pages configuration included the expected capability flag when enabled.
- Actionlint passed for the collector and both dashboard deployment workflows. Their embedded Bash blocks also parsed. The scheduler's own config renderer accepted all 18 jobs and produced the disabled Billing entry at 13:00 UTC with incremental/both dispatch inputs. The environment catalogue and target map contain the same 12 new keys. CodeQL already includes Python. Git diff whitespace checks passed.
- New copies created under `archive/2026-12-14/` cover `dashboard/index.html`, `scripts/dashboard/generate_dashboard_config.mjs`, and the dashboard Worker’s `src/index.ts`, `src/lib/accounts_auth.ts` and `src/lib/upstream.ts`. The repository already had dated copies of `local/gcp_billing/collector.py` and `dashboard/assets/billing.js`. Those copies were reused and precede the clean pre-change Git HEAD. Use TEST Ops `573ff1a0` for the exact baseline of those two files.
- No provider operations were executed. Real TEST data parity, historical backfill, ordinary collection, access denial on the deployed route, scheduled dispatch, compression and Workers Free timings remain acceptance gates.
