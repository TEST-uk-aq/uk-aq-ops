#!/usr/bin/env bash
# Authenticated local Wrangler account session reaches the deployed private Worker
# through a remote Service binding. No route is deployed for either Worker.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/owner-target.sh"
verify_owner_target
worker="$UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME"
scratch="$(mktemp -d)"
proxy_pid=''
cleanup() {
  if [[ -n "$proxy_pid" ]]; then kill "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
cat > "$scratch/operator.toml" <<EOF
name = "uk-aq-latest-snapshot-operator-local"
main = "$here/operator_proxy.mjs"
compatibility_date = "2026-12-13"
workers_dev = false

[[services]]
binding = "OWNER"
service = "$worker"
remote = true
EOF
wrangler dev --config "$scratch/operator.toml" --ip 127.0.0.1 --port 8789 > "$scratch/wrangler.log" 2>&1 &
proxy_pid=$!
ready=0
for _ in {1..30}; do
  if curl --silent --fail --max-time 1 http://127.0.0.1:8789/health > /dev/null 2>&1; then ready=1; break; fi
  if ! kill -0 "$proxy_pid" 2>/dev/null; then break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then echo 'Private operator proxy did not start.' >&2; exit 1; fi
curl --silent --show-error --fail --max-time 120 -X POST \
  http://127.0.0.1:8789/rebuild
