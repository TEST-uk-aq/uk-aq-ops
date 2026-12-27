# Latest Snapshot owner handover

The authoritative contract is `system_docs/latest_snapshot/cloudflare-durable-object-pilot-contract.md` in System Docs. This file is an implementation runbook. The Cloud Run revision and scheduler stay provisioned for rollback. Where the isolated pilot is provisioned, handover pauses its cron and retention and preserves its subscription and bucket.

## Before deployment

Load the approved environment configuration for this Ops checkout. Use the existing `UK_AQ_ENV_NAME`, `UK_AQ_GITHUB_REPO`, `UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID`, `GCP_PROJECT_ID`, `GCP_REGION`, `GCP_LATEST_SNAPSHOT_SERVICE_NAME`, `GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME`, `CFLARE_R2_BUCKET`, `UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX` and `UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION` (full `projects/.../subscriptions/...` path). Set `UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME` to the private owner Worker for that environment. It is a distinct target from the public R2 API and the pilot. The scripts verify the checkout's GitHub origin against `UK_AQ_GITHUB_REPO` and pin Wrangler to the configured R2 account. Handover also compares the environment name, GCP project, R2 account and bucket to the verified repository's variables.

Where the isolated pilot exists, supply its existing subscription, prefix and bucket settings so handover pauses it. Leave all three unset in an environment without a pilot. Verify pilot status during the drain check. Keep credentials in their existing provider mechanisms.

Record the current Cloud Run revision, scheduler status, subscription path and backlog, R2 state and manifest identities, the three physical product identities and the Core metadata cache identity. Confirm that the active subscription is the existing Latest Snapshot subscription, not the pilot or history subscription. Do not seek, purge, recreate, or seed it. Confirm the latest manifest names the same state key and full subscription path, and that the state and cache parse as v1 and v2 respectively. The owner code shares the pilot's Cloud Run state serializer and uses the same physical paths. It reads R2 afresh on first invocation and checks R2 object identity before later memory-cache reuse. Confirm R2 binding bucket equality with the existing Cloud Run and API bucket before enabling the new owner.

Set the selected GitHub repository variables `UK_AQ_LATEST_SNAPSHOT_OWNER=cloud-run` and `GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED=true` for the guarded Cloud Run deployment. The workflow now defaults owner to `off`, so an absent variable does not grant mutation authority. After the reviewed files are available on the selected repository’s `main`, dispatch the Cloud Run deployment manually. A push does not invoke it.

```sh
gh workflow run uk_aq_latest_snapshot_cloud_run_deploy.yml --repo "$UK_AQ_GITHUB_REPO" --ref main
```

Confirm success, `owner_guard=v1` on the deployed service, and normal minute runs before proceeding. The deployment must retain the single-instance resource limits. An old unguarded revision must have no in-flight requests at cutover. The repository variable `UK_AQ_LATEST_SNAPSHOT_OWNER` records the selected owner: `cloud-run`, `cloudflare`, or `off` (no intended active owner during handover or maintenance). A repository value is not proof of actual runtime exclusion. With `cloudflare` or `off`, the Cloud Run deployment workflow injects the runtime owner `off` and requires `GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED=false`. With `cloud-run`, the workflow injects `cloud-run`. The DO retains its separate runtime value `do`. Handover sets the repository owner to `off` during the transition, records `cloudflare` only after the active DO deployment succeeds, and restores `cloud-run` during rollback after verified drain. The previous `off` representation of active DO remains accepted for a verified rollback/recovery. For an already active DO, after the updated workflow and script are on the selected repository's `main`, independently confirm DO owner `do` and its minute cron, Cloud Run runtime `off`, and Cloud Run scheduler paused with repository scheduler variable `false`; only then may the operator change the repository variable alone to `cloudflare`. Do not redeploy solely to change that label.

Grant the existing dedicated DO credential identity `roles/pubsub.subscriber` on the existing Latest Snapshot subscription only. Remove any broader grant if separately approved; the migration does not do that automatically. Stage the approved credential into the new Worker secret `UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON` using Wrangler's interactive secret mechanism. Do not echo or paste its value into a shell command, transcript or log. The new Worker needs the configured authoritative R2 bucket, the same normal Core source, one Cron Trigger, and one private SQLite-backed Durable Object namespace. No route or `workers.dev` hostname is configured.

From `workers/uk_aq_latest_snapshot_do_pilot`, render and deploy the initially paused owner:

```sh
umask 077
owner_config_dir="$(mktemp -d)"
owner_config_file="$owner_config_dir/wrangler.toml"
export CLOUDFLARE_ACCOUNT_ID="$UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID"
node render-owner-config.mjs > "$owner_config_file"
wrangler secret put UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON --config "$owner_config_file"
wrangler deploy --config "$owner_config_file"
rm "$owner_config_file"
rmdir "$owner_config_dir"
```

The temporary config contains nonsecret resource names and stays outside Git. The same credential must have permission for the normal subscription before the first active run. Confirm the paused Worker has no cron and its namespace has only the intended private binding.

## Integrity hold

Before cutover, hold every scheduled or manual Integrity **repair/apply** operation whose PM2.5, PM10 or NO2 scope requires the Cloud Run Latest Snapshot reconciliation endpoint. This includes the SOS direct-replacement repair path and generic history repairs with those pollutants. Stop new dispatches through the existing operator/scheduler controls and let any active operation finish or fail before Cloud Run is fenced. Retain an explicit list of deferred scopes and run IDs. Read-only `--check-only` detection, unrelated ingestion/history publication, and O3-only work do not require this hold. A token preflight alone does not establish reconciliation availability. The Cloud Run endpoint returns `owner_fenced` while DO owns state. On rollback, restore affected operations only after Cloud Run is again the sole writer; follow-up DO reconciliation work is separately scoped.

## Handover commands

The operator invokes one command in each direction, from the same directory. Service name, scheduler job name and subscription resolve from the selected repository configuration and existing workflow defaults; Core metadata prefix derives from its configured observation history generation. Conflicting local target settings are rejected. The explicit private DO Worker name remains required. The script checks the guarded Cloud Run deployment and selected resources. It suppresses provider diagnostics that might include sensitive values. The forward path pauses the pilot and Cloud Scheduler, fences Cloud Run and verifies that the fenced revision receives all service traffic and that no tag routes to an older revision. It then waits for the longest deployed request timeout among the outgoing revisions plus 30 seconds. After the operator confirms the drain, the script verifies Cloud Run traffic again before deploying DO cron with `owner=do`. The reverse path deploys DO with cron and owner off, waits for work and the 75-second alarm lease to settle, then enables Cloud Run and resumes its scheduler. Each direction pauses after the drain wait for an operator to verify no writer remains active and the current R2 identities are recorded; type `DRAINED` only with that evidence. A missing or negative confirmation leaves both owners fenced.

```sh
bash owner-handover.sh to-do
bash owner-handover.sh to-cloud-run
```

### Rollback: redeploy Cloud Run first

Always redeploy the Cloud Run service before running `to-cloud-run`. The standby service loads the R2 credentials from Secret Manager, and they may have been removed while the DO owns state to save cost. The deployment workflow creates any missing R2 secret from the GitHub secrets `CFLARE_R2_ACCESS_KEY_ID` and `CFLARE_R2_SECRET_ACCESS_KEY`, so keep those GitHub secrets.

If the Secret Manager secrets are missing and this step is skipped, the handover pauses the DO and then fails when it updates Cloud Run, leaving both owners off.

1. Leave `UK_AQ_LATEST_SNAPSHOT_OWNER=cloudflare` (or `off` in a recovery state) and `GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED=false`. The workflow then deploys Cloud Run with runtime owner `off`, so it does not become a second writer.
2. Dispatch the deployment, then confirm it succeeds. It deploys the current `main` code.

   ```sh
   gh workflow run uk_aq_latest_snapshot_cloud_run_deploy.yml --repo "$UK_AQ_GITHUB_REPO" --ref main
   ```

3. Run `bash owner-handover.sh to-cloud-run`.

Do not run the commands concurrently from two machines. If a step fails, keep the outgoing owner fenced and both schedulers paused until the exact state is inspected. Re-run the direction only after confirming the recorded current owner and no in-flight operation; the script does not restore pre-cutover R2 state or reset the subscription. If writer exclusion, drain, R2 identity or subscription continuity cannot be proved, stop with both owners off. The script does not revoke IAM or change R2 permissions; the owner gates, paused triggers and drain are the exclusion boundary.

For a bounded manual full rebuild while DO owns state, use the local Wrangler account session. This runs a loopback-only local Worker with a remote Service binding to the deployed private owner Worker; neither Worker has a public route. Wrangler account authentication is required. The DO uses the same overlap guard, state-before-ack path and R2 keys as scheduled work; manual mode forces all three physical builds and follows the configured run-report policy.

```sh
bash owner-manual-rebuild.sh
```

The manual command returns `{"ok":true}` only after the job completes. A 409 means the rebuild was skipped because the owner was busy or the invocation was stale. A 503 requires inspection of the bounded owner summary and authoritative R2 before retrying. A normal rebuild repairs incomplete publication but does not reconstruct omitted raw history.

For a reviewed direct state recovery write, first fence both owners with `bash owner-handover.sh pause` and confirm the drain. The existing `uk_aq_seed_latest_snapshot_state_from_existing_r2.mjs` and `uk_aq_seed_latest_snapshot_state_from_supabase.mjs` write modes now require `UK_AQ_LATEST_SNAPSHOT_OWNER=maintenance` in the local operator process. Preserve current R2 evidence and perform the existing dry report and source review under the authoritative recovery contract before using `--write-r2`. These seed sources are insufficient when the existing state or physical snapshots already omit valid history; use a separately reviewed raw-history repair for that case. After any approved maintenance write, inspect the durable state and run `to-do` or `to-cloud-run` to resume one owner. The dedicated subscription position remains unchanged.

## Real TEST acceptance after authorised deployment

Under normal enabled-source traffic, record UTC cutover windows and deployed revisions. Check minute summaries, actual received/acked counts, state persistence before acknowledgement, Pub/Sub backlog age/catch-up, R2 state/cache/product hashes and manifest source identities, public v2 responses and website freshness. Exercise the private manual full rebuild, a restart and incomplete-publication recovery where practical. Roll back to Cloud Run, verify continuing state and subscription position and restored Integrity availability, then switch back to DO. Check the Integrity hold throughout DO ownership. Compare Cloudflare request, duration, memory, alarm and R2 usage against shared Workers Free headroom, and compare GCP costs over comparable completed billing days. Do not claim savings before observed billing evidence.
