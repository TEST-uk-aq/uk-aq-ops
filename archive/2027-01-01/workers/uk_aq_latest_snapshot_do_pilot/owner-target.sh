#!/usr/bin/env bash
# Shared target checks for operator commands.
verify_owner_target() {
  local origin repo_pattern='[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+'
  if [[ ! "${UK_AQ_ENV_NAME:-}" =~ ^(TEST|LIVE)$ ||
        ! "${UK_AQ_GITHUB_REPO:-}" =~ ^${repo_pattern}$ ]]; then
    echo 'Load the existing UK_AQ_ENV_NAME and UK_AQ_GITHUB_REPO for this checkout.' >&2
    return 2
  fi
  # Keep remote URLs local to this check. Reject credentials, query strings and other hosts.
  origin="$(git -C "$here" remote get-url origin 2>/dev/null)" || {
    echo 'Could not resolve the Ops checkout origin.' >&2; return 2;
  }
  case "$origin" in
    https://github.com/*) owner_repo="${origin#https://github.com/}" ;;
    git@github.com:*) owner_repo="${origin#git@github.com:}" ;;
    ssh://git@github.com/*) owner_repo="${origin#ssh://git@github.com/}" ;;
    *) owner_repo='' ;;
  esac
  owner_repo="${owner_repo%.git}"
  if [[ ! "$owner_repo" =~ ^${repo_pattern}$ || "$owner_repo" != "$UK_AQ_GITHUB_REPO" ]]; then
    echo 'Ops checkout origin does not match UK_AQ_GITHUB_REPO.' >&2
    return 2
  fi
  if [[ ! "${UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[a-f0-9]{32}$ ||
        ( -n "${CLOUDFLARE_ACCOUNT_ID:-}" && "$CLOUDFLARE_ACCOUNT_ID" != "$UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID" ) ]]; then
    echo 'Wrangler account must match UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID.' >&2
    return 2
  fi
  export CLOUDFLARE_ACCOUNT_ID="$UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID"
  if [[ ! "${UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME:-}" =~ ^[a-z][a-z0-9-]{2,62}$ ||
        "$UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME" == uk-aq-latest-snapshot-do-pilot ]]; then
    echo 'Set UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME to the private owner Worker name.' >&2
    return 2
  fi
}
