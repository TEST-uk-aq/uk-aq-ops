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
for name in GCP_PROJECT_ID GCP_REGION GCP_LATEST_SNAPSHOT_SERVICE_NAME \
  GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION \
  CFLARE_R2_BUCKET UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX; do
  if [[ -z "${!name:-}" ]]; then echo "Missing $name" >&2; exit 2; fi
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
if [[ -z "$cloud_revision" || -z "$scheduler_state" || ! "$workflow_owner" =~ ^(off|cloud-run)$ ]]; then
  echo 'Current owner, Cloud Run revision or scheduler state is unknown; no handover started.' >&2
  exit 1
fi
if [[ "$direction" == to-cloud-run && "$workflow_owner" != off ]]; then
  echo 'Rollback requires the Cloud Run workflow owner already fenced off.' >&2
  exit 1
fi
echo "Preflight: Cloud Run revision=$cloud_revision, scheduler=$scheduler_state, workflow owner=$workflow_owner."
echo 'Verify the recorded R2 baseline, DO deployment revision, subscription and Integrity hold before proceeding.'

pause_cloud_run() {
  gcloud scheduler jobs pause "$GCP_LATEST_SNAPSHOT_SCHEDULER_JOB_NAME" \
    --project "$GCP_PROJECT_ID" --location "$GCP_REGION" > /dev/null 2>&1 || {
      echo 'Scheduler pause failed; both owners must remain off.' >&2; exit 1;
    }
  gcloud run services update "$GCP_LATEST_SNAPSHOT_SERVICE_NAME" \
    --project "$GCP_PROJECT_ID" --region "$GCP_REGION" \
    --update-env-vars=UK_AQ_LATEST_SNAPSHOT_OWNER=off > /dev/null 2>&1 || {
      echo 'Cloud Run fence failed; do not start the DO.' >&2; exit 1;
    }
  # Cloud Run request timeout is 300 seconds. This also covers paused-job propagation.
  sleep 330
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
  echo 'Both owners are fenced. Reviewed maintenance recovery may now proceed.'
elif [[ "$direction" == to-do ]]; then
  gh variable set UK_AQ_LATEST_SNAPSHOT_OWNER --body off --repo "$owner_repo" > /dev/null 2>&1
  gh variable set GCP_LATEST_SNAPSHOT_SCHEDULER_ENABLED --body false --repo "$owner_repo" > /dev/null 2>&1
  pause_pilot
  pause_cloud_run
  confirm_drain
  wrangler deploy --config "$scratch/owner-active.toml" > /dev/null 2>&1 || {
    echo 'DO owner deployment failed; Cloud Run remains fenced and paused.' >&2; exit 1;
  }
  echo 'DO owner enabled. Confirm fresh normal runs and authoritative R2 publication.'
else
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
