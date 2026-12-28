#!/bin/zsh
# UK AQ TEST: overnight read-only bug hunt with Claude Code
# Usage: caffeinate -i zsh uk-aq-claude-overnight-bughunt.sh [HH:MM]
# With a time, it waits until then (the next time the clock reads it). Without, it starts now.
START="${1:-}"
BASE="/Users/mikehinford/Dropbox/Projects/UK-AQ Website & Network/TEST UK-AQ GH Repos"
HUNT="$HOME/uk-aq-bughunt"
mkdir -p "$HUNT"
cd "$BASE" || exit 1
[[ -f "$HUNT/known.md" ]] || { print "Missing $HUNT/known.md"; exit 1; }

# Arguments: model, effort, output file, prompt
run() {
  claude -p "$4" \
    --model "$1" --effort "$2" \
    --permission-mode dontAsk \
    --tools "Read,Grep,Glob" \
    --disallowedTools "mcp__*" "Read(.env*)" "Read(.dev.vars*)" \
    --strict-mcp-config \
    --add-dir "$HUNT" \
    > "$3" 2>&1
}

# Check both models and the flags now, while you are still there
for check in "sonnet xhigh" "opus high"; do
  print "Checking ${check}"
  run ${=check} "$HUNT/preflight.txt" "Reply with OK only." \
    || { print "Check failed:"; cat "$HUNT/preflight.txt"; exit 1; }
done

# Wait for the start time
if [[ -n "$START" ]]; then
  now=$(date +%s)
  target=$(date -j -f "%Y-%m-%d %H:%M:%S" "$(date +%F) $START:00" +%s) \
    || { print "Start time must be HH:MM, for example 00:45"; exit 1; }
  (( target <= now )) && target=$(date -j -v+1d -f "%Y-%m-%d %H:%M:%S" "$(date +%F) $START:00" +%s)
  print "Checks passed. Waiting until $(date -r $target '+%a %d %b %H:%M')"
  sleep $(( target - now ))
fi

OUT="$HUNT/claude-$(date +%F)"
mkdir -p "$OUT"

# Record which commits were reviewed
for r in TEST-uk-aq*; do
  print "$r $(git --no-optional-locks -C "$r" rev-parse --short HEAD 2>/dev/null)"
done > "$OUT/shas.txt"

lanes=(
  "Media system in TEST-uk-aq-media: ingestion, approval and publishing paths"
  "Prune Daily and history publication tracking in TEST-uk-aq-ops: anything that can delete data or wrongly mark it complete"
  "Website JavaScript in TEST-uk-aq.github.io: errors, wrong values shown, unsafe HTML"
  "Database function logic in TEST-uk-aq-schema: wrong results, lost or duplicated rows, unsafe deletes and races (grants and row level security were reviewed last night)"
  "TEST-uk-aq-population-ingest: lost, duplicated or wrong data"
  "The sensors intake Worker in TEST-uk-aq-sensors-ingest: request checks, lost or wrong data"
)

RULES="Read-only bug review of UK AQ TEST. First read $HUNT/known.md, the repo's AGENTS.md and the relevant contracts in TEST-uk-aq-system-docs. Do not report anything listed in known.md unless a fix is incomplete. Leave out History Integrity and archive folders. Do not open credential files or quote secret values. For each finding give an ID, severity, file and line, the exact trigger, what would go wrong, existing guards and a small suggested fix. Separate what is verified in source from what is assumed. Finding nothing is a valid result. Your final message is the report."

i=1
for lane in "${lanes[@]}"; do
  print "$(date +%T) lane $i: $lane"
  run sonnet xhigh "$OUT/lane-$i.md" "$RULES Review this area only: $lane."
  (( i++ ))
done

print "$(date +%T) verifying"
run opus high "$OUT/verified.md" "Read every lane-*.md file in $OUT. Try to disprove each finding against the source. Mark each one upheld, downgraded or refuted, with evidence. Report upheld and downgraded findings in priority order, then refuted ones, then any lane that failed or did not finish. Do not treat a failed lane as clean. Your final message is the report."
print "$(date +%T) done: $OUT/verified.md"
