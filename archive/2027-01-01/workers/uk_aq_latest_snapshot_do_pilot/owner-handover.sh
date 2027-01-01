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
subscription="$(repo_setting UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION uk-aq-latest-snapshot-sub)"
if [[ "$subscription" != projects/* ]]; then
  subscription="projects/$GCP_PROJECT_ID/subscriptions/$subscription"
fi
generation="$(repo_setting UK_AQ_R2_HISTORY_VERSION '')"
if ! core_prefix="$(UK_AQ_R2_HISTORY_VERSION="$generation" node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const { resolveObservationHistoryGeneration } = await import(pathToFileURL(process.argv[1]).href);
  process.stdout.write(resolveObservationHistoryGeneration(process.env).core_prefix);
' "$here/../shared/uk_aq_observation_history_generation.mjs" 2>/dev/null)"; then
  echo 'Missing or invalid repository observation history generation; no handover started.' >&2
  exit 2
fi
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
if [[ "$UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION" != "projects/$GCP_PROJECT_ID/subscriptions/"* ]]; then
  echo 'Active subscription must be a full path in the selected GCP project.' >&2
  exit 2
fi
pilot_subscription="${UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION:-}"
if [[ -n "$pilot_subscription${UK_AQ_LATEST_SNAPSHOT_PILOT_R2_BUCKET:-}${UK_AQ_LATEST_SNAPSHOT_PILOT_R2_PREFIX:-}" &&
      ( "$pilot_subscription" != "projects/$GCP_PROJECT_ID/subscriptions/"* ||
        "$pilot_subscription" == "$UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION" ) ]]; then
  echo 'Pilot configuration must identify a distinct subscription in the selected GCP project.' >&2
  exit 2
fi
for name in UK_AQ_ENV_NAME GCP_PROJECT_ID UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID CFLARE_R2_BUCKET; do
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
if [[ -n "$pilot_subscription" && "$direction" != to-cloud-run ]]; then
  node "$here/render-config.mjs" > "$scratch/pilot-paused.toml"
fi

gcloud pubsub subscriptions describe "$UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION" \
  --project "$GCP_PROJECT_ID" --format='value(name)' > /dev/null 2>&1 || {
    echo 'Active subscription preflight failed.' >&2; exit 1;
  }
gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
  --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
  --format='value(metadata.name)' > /dev/null 2>&1 || {
    echo 'Cloud Run service preflight failed.' >&2; exit 1;
  }
guard_label="$(gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
  --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
  --format='value(metadata.labels.owner_guard)' 2>/dev/null)"
if [[ "$guard_label" != v1 ]]; then
  echo 'The deployed Cloud Run service lacks the owner guard; deploy the guarded revision first.' >&2
  exit 1
fi
gcloud scheduler jobs describe "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
  --project "$GCP_PROJECT_ID" --location "$GCP_REGION" \
  --format='value(name)' > /dev/null 2>&1 || {
    echo 'Cloud Scheduler job preflight failed.' >&2; exit 1;
  }
cloud_revision="$(gcloud run services describe "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
  --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
  --format='value(status.latestReadyRevisionName)' 2>/dev/null)"
scheduler_state="$(gcloud scheduler jobs describe "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
  --project "$GCP_PROJECT_ID" --location "$GCP_REGION" \
  --format='value(state)' 2>/dev/null)"
workflow_owner="$(gh variable get UK_AQ_LATEST_SNAPSHOT_OWNER --repo "$owner_repo" --json value --jq .value 2>/dev/null)"
if [[ -z "$cloud_revision" || -z "$scheduler_state" || ! "$workflow_owner" =~ ^(off|cloud-run|cloudflare)$ ]]; then
  echo 'Current owner, Cloud Run revision or scheduler state is unknown; no handover started.' >&2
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

pause_cloud_run() {
  local outgoing_revisions revision timeout_seconds max_timeout=0 drain_seconds
  gcloud scheduler jobs pause "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
    --project "$GCP_PROJECT_ID" --location "$GCP_REGION" > /dev/null 2>&1 || {
      echo 'Scheduler pause failed; both owners must remain off.' >&2; exit 1;
    }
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
  if ! read -r -p 'Confirm outgoing writer drained, authoritative R2 identities recorded, and no other writer active. Type DRAINED: ' reply < /dev/tty; then
    echo 'Drain confirmation unavailable; both owners remain fenced.' >&2
    exit 1
  fi
  if [[ "$reply" != DRAINED ]]; then
    echo 'Drain not confirmed; both owners remain fenced.' >&2
    exit 1
  fi
}

pause_pilot() {
  if [[ -f "$scratch/pilot-paused.toml" ]]; then
    wrangler deploy --config "$scratch/pilot-paused.toml" > /dev/null 2>&1 || {
      echo 'Pilot pause deployment failed; do not start the DO owner.' >&2; exit 1;
    }
    sleep 90
  fi
}

if [[ "$direction" == pause ]]; then
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  pause_pilot
  wrangler deploy --config "$scratch/owner-paused.toml" > /dev/null 2>&1
  pause_cloud_run
  confirm_drain
  verify_cloud_run_fence "$fenced_revision"
  echo 'Both owners are fenced. Reviewed maintenance recovery may now proceed.'
elif [[ "$direction" == to-do ]]; then
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  pause_pilot
  pause_cloud_run
  confirm_drain
  verify_cloud_run_fence "$fenced_revision"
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
  # Allow the old invocation and 75-second alarm lease to expire.
  sleep 180
  confirm_drain
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body cloud-run --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body true --repo "$owner_repo" > /dev/null 2>&1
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
