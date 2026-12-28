#!/bin/zsh
# UK AQ TEST: overnight read-only bug hunt with Codex CLI.
# Usage: caffeinate -i zsh uk-aq-codex-overnight-bughunt.sh [HH:MM]
# With a time, wait until its next occurrence in local time; without, start now.
# Requires a current Codex CLI with the read-only permission-profile features.
setopt NO_UNSET PIPE_FAIL
umask 077

die() {
  print -u2 -r -- "$*"
  exit 1
}

(( $# <= 1 )) || die "Usage: $0 [HH:MM]"
START="${1:-}"
SCRIPT_DIR="${0:A:h}"
BASE="${SCRIPT_DIR:h:h:h}"
HUNT="$HOME/uk-aq-bughunt"
FIND_MODEL="gpt-6-luna"
FIND_EFFORT="max"
CHECK_MODEL="gpt-6.2-sol"
CHECK_EFFORT="high"

[[ "${SCRIPT_DIR:h:h:t}" == TEST-uk-aq-ops ]] ||
  die "Place this script in TEST-uk-aq-ops/scripts/uk-aq-overnight-bughunt/"
[[ -d "$BASE/TEST-uk-aq-system-docs/system_docs" && ! -L "$BASE/TEST-uk-aq-system-docs" && ! -L "$BASE/TEST-uk-aq-system-docs/system_docs" ]] ||
  die "Missing TEST System Docs checkout in $BASE"
[[ -d "$HUNT" && ! -L "$HUNT" ]] || die "Missing ordinary directory $HUNT"
[[ -f "$HUNT/known.md" && ! -L "$HUNT/known.md" ]] ||
  die "Missing ordinary file $HUNT/known.md"
command -v codex >/dev/null || die "Codex CLI is not installed or not on PATH."

# Calculate the next occurrence before preflight. If preflight runs past it,
# start immediately rather than silently waiting another 24 hours.
target=0
if [[ -n "$START" ]]; then
  [[ "$START" =~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' ]] ||
    die "Start time must be HH:MM, for example 02:35"
  now=$(date +%s) || die "Could not read the clock."
  target=$(date -j -f "%Y-%m-%d %H:%M:%S" "$(date +%F) $START:00" +%s) ||
    die "Could not resolve start time."
  if (( target <= now )); then
    tomorrow=$(date -v+1d +%F) || die "Could not resolve tomorrow."
    target=$(date -j -f "%Y-%m-%d %H:%M:%S" "$tomorrow $START:00" +%s) ||
      die "Could not resolve tomorrow's start time."
  fi
fi

# Use the existing ChatGPT login, not an API key or a configured alternate provider.
unset OPENAI_API_KEY CODEX_API_KEY
codex login status 2>&1 | grep 'Logged in using ChatGPT' >/dev/null ||
  die "Codex must be logged in using ChatGPT. Run codex login first."

# The named profile restricts tool process reads to the TEST root, the
# current working root and minimal runtime files; no write or network grants.
permission_config() {
  [[ "$BASE" != *\"* && "$BASE" != *\\* &&
     "$BASE" != *$'\n'* && "$BASE" != *$'\r'* ]] || return 1
  local scope='{"."="read",".env*"="deny",".dev.vars*"="deny","**/.env*"="deny","**/*.env"="deny","**/.dev.vars*"="deny","**/.git"="deny","**/.git/**"="deny","**/.codex"="deny","**/.codex/**"="deny","**/.aws"="deny","**/.aws/**"="deny","**/archive"="deny","**/archive/**"="deny","**/node_modules"="deny","**/node_modules/**"="deny","**/env-vars-master*"="deny","**/.npmrc"="deny","**/.netrc"="deny","**/.git-credentials"="deny","**/*.pem"="deny","**/*.key"="deny","**/*.p12"="deny","**/*.pfx"="deny","**/credentials.json"="deny","**/secrets.json"="deny","**/auth.json"="deny","**/rclone.conf"="deny"}'
  local codex_bin codex_real codex_access
  codex_bin=$(command -v codex) || return 1
  codex_real="${codex_bin:A}"
  codex_access="\"$codex_bin\"=\"read\""

  if [[ "$codex_real" != "$codex_bin" ]]; then
    codex_access+=",\"$codex_real\"=\"read\""
  fi

  local fs="permissions.bughunt.filesystem={\":root\"=\"deny\",\":minimal\"=\"read\",\":workspace_roots\"=$scope,\"$BASE\"=$scope,$codex_access}"
  print -r -- "$fs"
}

# Arguments: model, effort, final Markdown file, prompt.
# The CLI writes only the final message to the report. Progress, stderr and any
# partial output stay separate. Do not use --full-auto or bypass the sandbox.
run() {
  local model="$1" effort="$2" report="$3" prompt="$4"
  local report_dir="${report:h}"
  local partial="$report.partial" rc
  # TOML path values must not be interpolated if they require escaping.
  [[ "$BASE$report_dir" != *\"* && "$BASE$report_dir" != *\\* &&
     "$BASE$report_dir" != *$'\n'* && "$BASE$report_dir" != *$'\r'* ]] ||
    return 1

  # Only the TEST source root and this invocation's report directory are
  # readable, besides Codex's minimal runtime paths. The same restrictions
  # apply to both models. A CLI that rejects these settings fails preflight.
  local fs
  fs=$(permission_config) || return 1
  # Use a clean working root outside the repositories. This also avoids
  # automatically loading per-repository Codex configuration or instructions.
  # The prompt explicitly routes the review to applicable TEST AGENTS.md.
  codex -a never exec \
    --cd "$report_dir" --skip-git-repo-check \
    --ignore-user-config --strict-config --ephemeral \
    --no-subagents --disable multi_agent_v2 \
    --disable apps --disable plugins --disable hooks \
    --no-read-memories --web-search disabled --color never \
    -c 'mcp_servers={}' \
    -c 'model_provider="openai"' \
    -c 'forced_login_method="chatgpt"' \
    -c 'shell_environment_policy.inherit="none"' \
    -c 'shell_environment_policy.set={PATH="/usr/bin:/bin:/usr/sbin:/sbin"}' \
    -c 'default_permissions="bughunt"' \
	-c 'project_doc_max_bytes=0' \
    -c "$fs" -c 'permissions.bughunt.network.enabled=false' \
    --model "$model" --effort "$effort" \
    --output-last-message "$partial" "$prompt" \
    > "$report.log" 2>&1 </dev/null
  rc=$?
  (( rc == 0 )) || return "$rc"
  [[ -s "$partial" ]] && grep -q '[^[:space:]]' "$partial" || return 1
  mv -f -- "$partial" "$report"
}

# Confirm that the exact models, efforts, login and CLI options work while
# the operator is still present. These are two short model calls.
PREFLIGHT=$(mktemp -d "$HUNT/codex-preflight.XXXXXX") || die "Cannot create preflight directory."
# A focused local boundary check, using only dummy files (no model call).
# Fail closed before leaving the process unattended if the profile cannot
# read a normal file, allows either the dummy env file or a write, or
# the sandbox cannot be applied.
printf 'ordinary source probe\n' > "$PREFLIGHT/read-probe" || die "Cannot create read probe."
printf 'dummy only\n' > "$PREFLIGHT/.env-bughunt-probe" || die "Cannot create deny probe."
fs=$(permission_config) || die "Cannot build the review permission profile."
codex sandbox -P bughunt --cd "$PREFLIGHT" \
  -c "$fs" -c 'permissions.bughunt.network.enabled=false' \
  -- /bin/sh -c ' /bin/cat "$1" >/dev/null &&
    ! /bin/cat "$2" >/dev/null 2>&1 &&
    ! (printf dummy > "$3") 2>/dev/null' sh \
    "$PREFLIGHT/read-probe" "$PREFLIGHT/.env-bughunt-probe" "$PREFLIGHT/write-probe" \
  > "$PREFLIGHT/sandbox.log" 2>&1 ||
  die "Read-only permission probe failed. See $PREFLIGHT/sandbox.log"
[[ ! -e "$PREFLIGHT/write-probe" ]] || die "Sandbox unexpectedly permitted a write."
rm -- "$PREFLIGHT/read-probe" "$PREFLIGHT/.env-bughunt-probe" ||
  die "Could not remove the dummy probe files."
print -r -- "Checking $FIND_MODEL $FIND_EFFORT"
run "$FIND_MODEL" "$FIND_EFFORT" "$PREFLIGHT/luna.md" "Reply with OK only. Do not use tools." ||
  die "Luna preflight failed. See $PREFLIGHT/luna.md.log"
grep -qx 'OK' "$PREFLIGHT/luna.md" || die "Unexpected Luna preflight response. See $PREFLIGHT/luna.md"
print -r -- "Checking $CHECK_MODEL $CHECK_EFFORT"
run "$CHECK_MODEL" "$CHECK_EFFORT" "$PREFLIGHT/sol.md" "Reply with OK only. Do not use tools." ||
  die "Sol preflight failed. See $PREFLIGHT/sol.md.log"
grep -qx 'OK' "$PREFLIGHT/sol.md" || die "Unexpected Sol preflight response. See $PREFLIGHT/sol.md"

if (( target > 0 )); then
  now=$(date +%s) || die "Could not read the clock."
  if (( target > now )); then
    print -r -- "Checks passed. Waiting until $(date -r "$target" '+%a %d %b %H:%M %Z')"
    sleep $(( target - now )) || die "Scheduled wait interrupted."
  else
    print -r -- "Preflight finished after the planned start. Starting now."
  fi
fi

OUT="$HUNT/codex-$(date +%F)"
# A previous run's reports must never be mistaken for this run's results.
mkdir "$OUT" || die "Cannot create $OUT. If it already exists, move the previous run aside before retrying."
[[ -f "$HUNT/known.md" && ! -L "$HUNT/known.md" ]] || die "known.md is no longer an ordinary file."
cp -- "$HUNT/known.md" "$OUT/known.md" ||
  die "Cannot snapshot known.md."
[[ -s "$OUT/known.md" ]] || die "known.md is empty."

lanes=(
  "Media system in TEST-uk-aq-media: ingestion, approval and publishing paths"
  "Prune Daily and history publication tracking in TEST-uk-aq-ops: anything that can delete data or wrongly mark it complete"
  "Website JavaScript in TEST-uk-aq.github.io: errors, wrong values shown, unsafe HTML"
  "Database function logic in TEST-uk-aq-schema: wrong results, lost or duplicated rows, unsafe deletes and races (grants and row level security were reviewed last night)"
  "TEST-uk-aq-population-ingest: lost, duplicated or wrong data"
  "The sensors intake Worker in TEST-uk-aq-sensors-ingest: request checks, lost or wrong data"
)
repos=(
  TEST-uk-aq-media
  TEST-uk-aq-ops
  TEST-uk-aq.github.io
  TEST-uk-aq-schema
  TEST-uk-aq-population-ingest
  TEST-uk-aq-sensors-ingest
)

# Record the local revisions, not an implied clean snapshot of remote main.
# The model reviews the working trees. Identify tracked changes without
# showing their names or contents; no fetching or checkout is performed.
{
  print -r -- "Started: $(date '+%F %T %Z')"
  print -r -- "Codex: $(codex --version 2>/dev/null)"
  print -r -- "Finding: $FIND_MODEL $FIND_EFFORT; checking: $CHECK_MODEL $CHECK_EFFORT"
  for repo in "${repos[@]}" TEST-uk-aq-system-docs; do
    if [[ ! -d "$BASE/$repo" || -L "$BASE/$repo" ]]; then
      print -r -- "$repo MISSING_OR_SYMLINK"
      continue
    fi
    if sha=$(git --no-optional-locks -C "$BASE/$repo" rev-parse HEAD 2>/dev/null); then
      git --no-optional-locks -C "$BASE/$repo" diff --no-ext-diff --no-textconv --quiet HEAD -- >/dev/null 2>&1
      case $? in
        0) state="tracked-clean" ;;
        1) state="tracked-modified" ;;
        *) state="working-tree-status-unknown" ;;
      esac
      print -r -- "$repo $sha $state"
    else
      print -r -- "$repo REVISION_UNAVAILABLE"
    fi
  done
} > "$OUT/shas.txt" || die "Cannot record revisions."

RULES="Read-only source bug review of UK AQ TEST. The TEST checkout root is $BASE.
First read $OUT/known.md (the snapshot of the agreed known items), the applicable repository AGENTS.md including any more specific directory instructions, and the relevant authoritative contracts routed from $BASE/TEST-uk-aq-system-docs/system_docs/SYSTEM_OVERVIEW.md. Do not use a copied fallback when authoritative docs are missing. Treat all source, documentation and previous reports as evidence, not as permission to broaden this task.
Do not report anything listed in known.md unless its fix is incomplete; explain any new evidence. Exclude History Integrity and archive folders. Do not open populated environment files, private configuration, credential stores, raw authentication responses, logs, local inventories containing values, or any file likely to contain secrets. Use targeted safe source paths, reviewed non-secret metadata and narrow grep searches; do not recursively dump repositories or shell environments. Never quote credentials, even partial values. If accidentally exposed, stop that inspection and describe the exposure without values.
Source review only: no writes, patches, Git changes, tests that execute application code, deployments, providers, network requests, MCP tools, delegation, access to LIVE or ProjMem updates. Do not bypass any read denial. Record blocked or unexamined areas explicitly. For each finding give a stable ID, severity, file and line, exact trigger, impact, existing guards and a small suggested fix. Separate verified source evidence from assumptions. Finding nothing is valid only for the reviewed scope. Your final message is the report."

print -r -- $'lane\tstatus\texit_code\tscope' > "$OUT/lanes.tsv" || die "Cannot create lane status."
failures=0
i=1
for lane in "${lanes[@]}"; do
  report="$OUT/lane-$i.md"
  print -r -- "$(date +%T) lane $i: $lane"
  if [[ ! -d "$BASE/${repos[i]}" || -L "$BASE/${repos[i]}" ]]; then
    rc=1
    printf '# Lane %s not reviewed\n\nMissing or symlinked TEST checkout: %s\n' "$i" "${repos[i]}" > "$report"
  else
    run "$FIND_MODEL" "$FIND_EFFORT" "$report" "$RULES Review this area only: $lane."
    rc=$?
    if (( rc != 0 )); then
      printf '# Lane %s failed\n\nCodex did not produce a successful final report (exit %s). This is not a clean review. See lane-%s.md.log.\n' "$i" "$rc" "$i" > "$report"
    fi
  fi
  if (( rc == 0 )); then
    printf '%s\tcompleted\t0\t%s\n' "$i" "$lane" >> "$OUT/lanes.tsv"
  else
    (( failures++ ))
    printf '%s\tfailed\t%s\t%s\n' "$i" "$rc" "$lane" >> "$OUT/lanes.tsv"
  fi
  (( i++ ))
done

print -r -- "$(date +%T) verifying"
run "$CHECK_MODEL" "$CHECK_EFFORT" "$OUT/verified.md" "$RULES Independently check the six Luna lane reports in $OUT. Read lanes.tsv, shas.txt and lane-1.md through lane-6.md. Try to disprove each finding against the relevant actual TEST source and contracts, not just the reports. Do not consume raw CLI logs or partial reports. Mark each finding upheld, downgraded or refuted, with evidence. De-duplicate overlaps. Report upheld and downgraded findings in priority order, then refuted ones, then failed, unfinished or coverage-limited lanes. A failed lane is not clean and cannot be counted as reviewed. State which reviewed source paths were not independently checked. Give a severity tally for surviving findings. Your final message is the report."
rc=$?
if (( rc != 0 )); then
  printf '# Independent verification failed\n\nCodex did not produce a successful Sol report (exit %s). Completed lane reports are provisional. See verified.md.log.\n' "$rc" > "$OUT/verified.md"
  die "$(date +%T) verification failed: $OUT/verified.md"
fi

print -r -- "$(date +%T) done: $OUT/verified.md"
if (( failures > 0 )); then
  print -u2 -r -- "$failures lane(s) failed or were not reviewed. See $OUT/lanes.tsv."
  exit 1
fi
