# Latest Snapshot owner deployment and recovery

The private Cloudflare Durable Object (DO) is the normal Latest Snapshot writer.
In TEST, the Cloud Run service and Cloud Scheduler job can be removed after the
DO deployment is accepted. The Cloud Run implementation and manual deploy
workflow provide on-demand rollback. The same handover commands support an
environment that still has both resources deployed.

## Deploy and retire the TEST standby

1. Verify the existing TEST DO Worker name, account, private namespace and cron.
   Verify Cloud Run is fenced (`UK_AQ_LATEST_SNAPSHOT_OWNER=off` at runtime),
   its scheduler is paused if present, and the repository scheduler variable is
   `false`. Confirm the old isolated Worker is no longer processing. Hold the
   affected Integrity operations described below.
2. Set the repository variable `UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME` to the
   existing private Worker name before publishing the code to `main`. Verify
   `UK_AQ_LATEST_SNAPSHOT_OWNER=cloudflare` in GitHub and the remaining
   [workflow configuration](README.md). Keep the existing Worker runtime
   secret. The push triggers the DO deployment. To dispatch the same workflow
   manually, run this after the reviewed code is on `main`:

   ```sh
   gh workflow run uk_aq_latest_snapshot_do_deploy.yml --repo "$UK_AQ_GITHUB_REPO" --ref main
   ```

3. Confirm the workflow deployed to the existing Worker and attached the
   one-minute cron. Compare fresh `latest_snapshot_job_summary` events and the
   authoritative R2 manifest. Verify normal Pub/Sub receipt and acknowledgement,
   R2 state and three successful products, and representative public API and
   website freshness. Verify the active subscription and R2 keys stayed the same.
4. Using the approved TEST profile, confirm the exact names against the regional
   GCP lists and the selected repository's service and scheduler variables.
   The workflow defaults are `uk-aq-latest-snapshot-every-minute` for the job
   and `uk-aq-latest-snapshot-builder` for the service. Export the verified
   names in `GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME` and
   `GCP_LATEST_SNAPSHOT_SERVICE_NAME`. Delete in this order, skipping an
   individual resource only if the corresponding GCP list succeeded and
   established its absence:

   ```sh
   gcloud scheduler jobs delete "${GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME:?}" \
     --project "${GCP_PROJECT_ID:?}" --location "${GCP_REGION:?}"
   gcloud run services delete "${GCP_LATEST_SNAPSHOT_SERVICE_NAME:?}" \
     --project "${GCP_PROJECT_ID:?}" --region "${GCP_REGION:?}"
   CLOUDFLARE_ACCOUNT_ID="${UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID:?}" \
     wrangler delete uk-aq-latest-snapshot-do-pilot
   ```

5. Verify the job, service and old Worker are gone and the DO still publishes.
   Preserve the dedicated subscription, R2 objects and credentials needed by
   the on-demand Cloud Run deploy.

## Handover and rollback

Use the selected Ops checkout and its existing environment configuration.
Handover verifies the GitHub origin and the repository's environment, GCP
project, Cloudflare account, bucket and Worker name. The service and scheduler
names follow the deploy workflow settings. The subscription is qualified with
the selected project when supplied as a short name. The Core prefix comes from
the configured observation history generation.

Use one operator and finish or cancel any active or queued Latest Snapshot
deployments before handover. Keep pushes that trigger deployment and manual
dispatches on hold until the handover is complete. The two GitHub deploy
workflows share a concurrency group.

- `bash owner-handover.sh pause` disables DO cron and mutation entrypoints,
  pauses the GCP job when present, and fences the Cloud Run service when
  present. Wait for the outgoing work and confirm the drain before maintenance.
- `bash owner-handover.sh to-do` pauses the GCP job when present, fences the
  Cloud Run service when present, and drains and verifies its routed revisions.
  It enables DO cron after the operator confirms exclusive ownership, then
  records `cloudflare` in GitHub.
- `bash owner-handover.sh to-cloud-run` pauses the DO and waits 180 seconds for
  execution and the alarm lease to drain. Confirm the DO is fenced, its work
  has settled, current R2 identities are recorded, and deployments are idle
  before typing `DRAINED`. The script then records `cloud-run` and sets
  `GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED=true`. With both GCP resources
  present, it enables the service and resumes the job directly. If either
  resource is absent, dispatch the following command only after the script
  confirms the DO drain:

  ```sh
  gh workflow run uk_aq_latest_snapshot_cloud_run_deploy.yml --repo "$UK_AQ_GITHUB_REPO" --ref main
  ```

  The workflow deploys the guarded service as owner and creates or enables its
  job. Confirm the service has `owner_guard=v1`, its scheduler is enabled,
  the DO stays paused, and Cloud Run publishes from the existing state and
  subscription. For an environment with both GCP resources still present,
  verify the standby's Secret Manager R2 credentials before the direct rollback.
  If they need refreshing, the deploy workflow can sync them while repository
  owner is `cloudflare` or `off` and the scheduler variable is `false`.

The commands require permission to list the regional Cloud Run services and
Cloud Scheduler jobs even when they have been retired. Inventory, guard, drain
or configuration errors stop the transition. On interruption, inspect the
actual runtime and repository ownership, deployed revisions, cron and scheduler
status and current R2 identities before continuing with one writer. Preserve the
subscription position and authoritative R2 state during every transition.

## Integrity hold

Hold scheduled and manual Integrity repair/apply work that requires Latest
Snapshot reconciliation for PM2.5, PM10 or NO2, including SOS direct replacement
and generic history repair. Keep the hold before canonical mutation. The fenced
Cloud Run endpoint currently returns `owner_fenced`. After deletion the
configured URL has no reconciliation service, and authentication-only preflight
can still succeed while the real POST fails. Retain deferred scopes and run IDs.
Read-only detection, unrelated history work and O3-only work can continue under
their existing contracts. Following a rollback, verify the restored Cloud Run
URL and authenticated reconciliation availability before lifting the hold.

## Manual rebuild and recovery

Run `bash owner-manual-rebuild.sh` from this directory using the approved local
Wrangler account session. Its loopback proxy uses a remote Service binding to
the deployed private Worker. A successful response means the build completed.
A 409 means busy or stale. For a 503, inspect the owner summary and R2 before
retrying. A normal rebuild repairs publication from current durable state.

For reviewed direct state recovery, first use `bash owner-handover.sh pause`
and confirm the drain. The existing seed tools require a local
`UK_AQ_LATEST_SNAPSHOT_OWNER=maintenance` gate for R2 writes. Follow the
authoritative recovery contract and preserve the pre-recovery R2 evidence.
Resume one owner after verifying the repaired state.
