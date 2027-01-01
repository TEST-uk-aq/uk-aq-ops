#!/usr/bin/env bash
# Resolve repository settings for the DO workflow and operator handover.
resolve_owner_settings() {
  local configured_subscription="$1" generation="$2" settings_dir
  settings_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || return 2
  subscription="$configured_subscription"
  if [[ "$subscription" != projects/* ]]; then
    subscription="projects/$GCP_PROJECT_ID/subscriptions/$subscription"
  fi
  if [[ "$subscription" != "projects/$GCP_PROJECT_ID/subscriptions/"* ]]; then
    echo 'Active subscription must be in the selected GCP project.' >&2
    return 2
  fi
  if ! core_prefix="$(UK_AQ_R2_HISTORY_VERSION="$generation" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { resolveObservationHistoryGeneration } = await import(pathToFileURL(process.argv[1]).href);
    process.stdout.write(resolveObservationHistoryGeneration(process.env).core_prefix);
  ' "$settings_dir/../shared/uk_aq_observation_history_generation.mjs" 2>/dev/null)"; then
    echo 'Missing or invalid repository observation history generation.' >&2
    return 2
  fi
}
