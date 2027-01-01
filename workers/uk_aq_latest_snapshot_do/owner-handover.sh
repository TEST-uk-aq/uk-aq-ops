#!/usr/bin/env bash
# Operator-run handover using the selected environment configuration.
set -euo pipefail

direction="${1:-}"
if [[ "$direction" != to-do && "$direction" != to-cloud-run && "$direction" != pause ]]; then
  echo 'Usage: owner-handover.sh to-do|to-cloud-run|pause' >&2
  exit 2
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/owner-target.sh"
source "$here/owner-settings.sh"
verify_owner_target
# Resolve the same environment-local settings and defaults as the Cloud Run workflow.
# A failed repository lookup is not evidence that an override is absent.
for name in GCP_PROJECT_ID GCP_REGION CFLARE_R2_BUCKET; do
  if [[ -z "${!name:-}" ]]; then echo "Missing $name" >&2; exit 2; fi
done
if ! repo_variable_names="$(gh variable list --repo "$owner_repo" --json name --jq '.[].name' 2>/dev/null)"; then
  echo 'Could not discover repository configuration; no handover started.' >&2
  exit 2
fi
repo_setting() {
  local name="$1" fallback="$2" configured=''
  if grep -Fxq "$name" <<< "$repo_variable_names"; then
    if ! configured="$(gh variable get "$name" --repo "$owner_repo" --json value --jq .value 2>/dev/null)"; then
      echo "Could not read repository variable $name." >&2
      return 2
    fi
  fi
  printf '%s' "${configured:-$fallback}"
}
service="$(repo_setting GCP_LATEST_SNAPSHOT_SERVICE_NAME uk-aq-latest-snapshot-builder)"
scheduler="$(repo_setting GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME uk-aq-latest-snapshot-every-minute)"
configured_subscription="$(repo_setting UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION uk-aq-latest-snapshot-sub)"
generation="$(repo_setting UK_AQ_R2_HISTORY_VERSION '')"
resolve_owner_settings "$configured_subscription" "$generation"
# Do not silently replace a local target that disagrees with the deployment configuration.
for pair in GCP_LATEST_SNAPSHOT_SERVICE_NAME:service \
  GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME:scheduler \
  UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION:subscription \
  UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX:core_prefix; do
  name="${pair%%:*}"
  resolved="${pair#*:}"
  if [[ -n "${!name:-}" && "${!name}" != "${!resolved}" ]]; then
    echo "Local $name disagrees with the repository deployment configuration." >&2
    exit 2
  fi
  export "$name=${!resolved}"
done
for name in UK_AQ_ENV_NAME GCP_PROJECT_ID UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID CFLARE_R2_BUCKET \
  UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME; do
  if ! configured="$(gh variable get "$name" --repo "$owner_repo" --json value --jq .value 2>/dev/null)" ||
     [[ "$configured" != "${!name}" ]]; then
    echo "Repository variable $name does not match the selected environment." >&2
    exit 2
  fi
done
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
node "$here/render-owner-config.mjs" > "$scratch/owner-paused.toml"
node "$here/render-owner-config.mjs" --enable-cron > "$scratch/owner-active.toml"
gcloud pubsub subscriptions describe "$UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION" \
  --project "$GCP_PROJECT_ID" --format='value(name)' > /dev/null 2>&1 || {
    echo 'Active subscription preflight failed.' >&2; exit 1;
  }
if ! service_names="$(gcloud run services list --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
  --format='value(metadata.name)' 2>/dev/null)"; then
  echo 'Cloud Run service inventory failed; no handover started.' >&2
  exit 1
fi
if ! job_names="$(gcloud scheduler jobs list --project "$GCP_PROJECT_ID" --location "$GCP_REGION" \
  --format='value(name)' 2>/dev/null)"; then
  echo 'Cloud Scheduler job inventory failed; no handover started.' >&2
  exit 1
fi
cloud_service_present=false
cloud_revision=absent
if grep -Fxq "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" <<< "$service_names"; then
  cloud_service_present=true
  if ! guard_label="$(gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --format='value(metadata.labels.owner_guard)' 2>/dev/null)" || [[ "$guard_label" != v1 ]]; then
    echo 'Cannot verify the deployed Cloud Run owner guard; no handover started.' >&2
    exit 1
  fi
  if ! cloud_revision="$(gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --format='value(status.latestReadyRevisionName)' 2>/dev/null)" || [[ -z "$cloud_revision" ]]; then
    echo 'Cloud Run revision preflight failed; no handover started.' >&2
    exit 1
  fi
fi
scheduler_present=false
scheduler_state=absent
if grep -Fxq -e "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
    -e "projects/$GCP_PROJECT_ID/locations/$GCP_REGION/jobs/$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" <<< "$job_names"; then
  scheduler_present=true
  if ! scheduler_state="$(gcloud scheduler jobs describe "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
    --project "$GCP_PROJECT_ID" --location "$GCP_REGION" \
    --format='value(state)' 2>/dev/null)" || [[ -z "$scheduler_state" ]]; then
    echo 'Cloud Scheduler state preflight failed; no handover started.' >&2
    exit 1
  fi
fi
if ! workflow_owner="$(gh variable get UK_AQ_LATEST_SNAPSHOT_OWNER --repo "$owner_repo" \
    --json value --jq .value 2>/dev/null)" || [[ ! "$workflow_owner" =~ ^(off|cloud-run|cloudflare)$ ]]; then
  echo 'Current repository owner is unknown; no handover started.' >&2
  exit 1
fi
if [[ "$direction" == to-cloud-run && "$workflow_owner" != off && "$workflow_owner" != cloudflare ]]; then
  echo 'Rollback requires cloudflare ownership or off recovery state.' >&2
  exit 1
fi
if [[ "$direction" == to-do && "$workflow_owner" == cloudflare ]]; then
  echo 'Cloudflare is already the selected owner. Verify its deployed status; no handover started.' >&2
  exit 1
fi
echo "Preflight: Cloud Run revision=$cloud_revision, scheduler=$scheduler_state, workflow owner=$workflow_owner."
echo 'Verify the recorded R2 baseline, DO deployment revision, subscription and Integrity hold before proceeding.'
echo 'Finish or cancel queued and running Latest Snapshot deployments, and hold new deployments during handover.'

cloud_run_traffic() {
  gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --format='json(metadata.generation,status.observedGeneration,status.latestReadyRevisionName,status.traffic)' 2>/dev/null |
    python3 -c '
import json, re, sys

expected = sys.argv[1]
try:
    service = json.load(sys.stdin)
    status = service["status"]
    if int(service["metadata"]["generation"]) != int(status["observedGeneration"]):
        raise ValueError
    traffic = status["traffic"]
    targets = set()
    total = 0
    for target in traffic:
        percent = target.get("percent", 0)
        if type(percent) is not int or not 0 <= percent <= 100:
            raise ValueError
        total += percent
        if percent or target.get("tag") or target.get("url"):
            revision = target["revisionName"]
            if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", revision):
                raise ValueError
            targets.add(revision)
    if total != 100 or (expected and
        (targets != {expected} or status["latestReadyRevisionName"] != expected)):
        raise ValueError
except (KeyError, TypeError, ValueError):
    sys.exit(1)
if not expected:
    print("\n".join(sorted(targets)))
' "${1:-}"
}

verify_cloud_run_fence() {
  if ! cloud_run_traffic "$1"; then
    echo 'Cloud Run traffic is not fully fenced. Verify the revision allocation and any tagged routes before retrying.' >&2
    exit 1
  fi
}

pause_scheduler() {
  if [[ "$scheduler_present" == true ]]; then
    gcloud scheduler jobs pause "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
      --project "$GCP_PROJECT_ID" --location "$GCP_REGION" > /dev/null 2>&1 || {
        echo 'Scheduler pause failed; do not enable an incoming writer.' >&2; exit 1;
      }
  fi
}

pause_cloud_run() {
  local outgoing_revisions revision timeout_seconds max_timeout=0 drain_seconds
  pause_scheduler
  if [[ "$cloud_service_present" == false ]]; then return; fi
  if ! outgoing_revisions="$(cloud_run_traffic)" || [[ -z "$outgoing_revisions" ]]; then
    echo 'Cannot determine outgoing Cloud Run traffic targets. Do not start the DO.' >&2; exit 1
  fi
  while IFS= read -r revision; do
    if ! timeout_seconds="$(gcloud run revisions describe "$revision" \
        --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
        --format='value(spec.timeoutSeconds)' 2>/dev/null)" ||
      [[ ! "$timeout_seconds" =~ ^[1-9][0-9]{0,3}$ ]] || (( timeout_seconds > 3600 )); then
      echo 'Cannot determine the deployed Cloud Run request timeout. Do not start the DO.' >&2; exit 1
    fi
    if (( timeout_seconds > max_timeout )); then max_timeout="$timeout_seconds"; fi
  done <<< "$outgoing_revisions"

  if ! fenced_revision="$(gcloud run services update "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --update-env-vars=UK_AQ_LATEST_SNAPSHOT_OWNER=off \
    --format='value(status.latestCreatedRevisionName)' 2>/dev/null)" ||
    [[ ! "$fenced_revision" =~ ^[a-z][a-z0-9-]{0,62}$ ]]; then
    echo 'Cloud Run fence failed; do not start the DO.' >&2; exit 1
  fi
  verify_cloud_run_fence "$fenced_revision"
  # Start the wait after traffic has moved. Keep the existing 30-second buffer.
  drain_seconds=$((max_timeout + 30))
  echo "Cloud Run traffic fenced. Waiting ${drain_seconds}s for outgoing requests to drain."
  sleep "$drain_seconds"
}

confirm_drain() {
  local reply=''
  if ! read -r -p 'Confirm outgoing writer drained, authoritative R2 identities recorded, and no other writer or deployment active. Type DRAINED: ' reply < /dev/tty; then
    echo 'Drain confirmation unavailable; both owners remain fenced.' >&2
    exit 1
  fi
  if [[ "$reply" != DRAINED ]]; then
    echo 'Drain not confirmed; both owners remain fenced.' >&2
    exit 1
  fi
}

if [[ "$direction" == pause ]]; then
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  wrangler deploy --config "$scratch/owner-paused.toml" > /dev/null 2>&1
  pause_cloud_run
  if [[ "$cloud_service_present" == false ]]; then
    # There was no Cloud Run drain wait after deploying the paused DO.
    sleep 180
  fi
  confirm_drain
  if [[ "$cloud_service_present" == true ]]; then verify_cloud_run_fence "$fenced_revision"; fi
  echo 'Both owners are fenced. Reviewed maintenance recovery may now proceed.'
elif [[ "$direction" == to-do ]]; then
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  pause_cloud_run
  confirm_drain
  if [[ "$cloud_service_present" == true ]]; then verify_cloud_run_fence "$fenced_revision"; fi
  wrangler deploy --config "$scratch/owner-active.toml" > /dev/null 2>&1 || {
    echo 'DO owner deployment failed; Cloud Run remains fenced and paused.' >&2; exit 1;
  }
  # Record the selected owner only after the DO deployment succeeds.
  if ! gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body cloudflare --repo "$owner_repo" > /dev/null 2>&1; then
    echo 'DO enabled, but recording cloudflare ownership failed. Cloud Run remains fenced and paused; verify DO settings before correcting the repository variable.' >&2
    exit 1
  fi
  echo 'DO owner enabled. Confirm fresh normal runs and authoritative R2 publication.'
else
  # No intended active owner during the drain. Cloud Run remains fenced.
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  wrangler deploy --config "$scratch/owner-paused.toml" > /dev/null 2>&1 || {
    echo 'DO pause failed; do not enable Cloud Run.' >&2; exit 1;
  }
  if [[ "$cloud_service_present" == false || "$scheduler_present" == false ]]; then
    pause_scheduler
  fi
  # Allow the old invocation and 75-second alarm lease to expire.
  sleep 180
  confirm_drain
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body cloud-run --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body true --repo "$owner_repo" > /dev/null 2>&1
  if [[ "$cloud_service_present" == false || "$scheduler_present" == false ]]; then
    echo 'DO fenced and drained. Dispatch the Cloud Run deployment workflow to restore the service and scheduler:'
    printf 'gh workflow run uk_aq_latest_snapshot_cloud_run_deploy.yml --repo %s --ref main\n' "$owner_repo"
    exit 0
  fi
  gcloud run services update "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --update-env-vars=UK_AQ_LATEST_SNAPSHOT_OWNER=cloud-run > /dev/null 2>&1 || {
      echo 'Cloud Run owner enable failed; leave scheduler paused.' >&2; exit 1;
    }
  gcloud scheduler jobs resume "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
    --project "$GCP_PROJECT_ID" --location "$GCP_REGION" > /dev/null 2>&1 || {
      echo 'Cloud Run fence lifted, but scheduler resume failed.' >&2; exit 1;
    }
  echo 'Cloud Run owner restored. Confirm fresh normal runs and Integrity availability.'
fi
