#!/bin/zsh
# UK AQ TEST: overnight build of ObsAQIDB retirement stage 2 (WHO input from IngestDB)
# Usage: caffeinate -i zsh uk-aq-claude-overnight-who-ingestdb.sh [HH:MM]
# With a time, it waits until then. Without, it starts now.
# Changes are left uncommitted. Run it again to resume after a failed pass.
# To start afresh, undo the changes in the two repos and delete ~/uk-aq-who-ingestdb
START="${1:-}"
PROMPTS="${0:A:h}/prompts"
BASE="/Users/mikehinford/Dropbox/Projects/UK-AQ Website & Network/TEST UK-AQ GH Repos"
RUN="$HOME/uk-aq-who-ingestdb"
OPS=TEST-uk-aq-ops
SCHEMA=TEST-uk-aq-schema
DOCS=TEST-uk-aq-system-docs
NOT_OURS=(':(exclude)scripts/uk-aq-overnight' ':(exclude)archive')

die() { print -u2 -- "$*"; exit 1; }

mkdir -p "$RUN"
cd "$BASE" || die "Missing $BASE"
for f in common 1-design 2-implement 3-verify 4-fix 5-handover prune-map; do
  [[ -s "$PROMPTS/$f.md" ]] || die "Missing $PROMPTS/$f.md"
done

# Until editing has started, both repos must be clean, on main and up to date
preconditions() {
  local r changed behind
  for r in $OPS $SCHEMA $DOCS; do
    [[ -d "$r/.git" ]] || die "Missing repo $r"
  done
  grep -q '^## Future IngestDB recent observation source' \
    "$DOCS/system_docs/who_2021/source_selection_contract.md" \
    || die "$DOCS does not have the new contract. Pull it first."
  [[ -f "$RUN/started" ]] && return
  for r in $OPS $SCHEMA $DOCS; do
    [[ "$(git -C $r symbolic-ref --short HEAD)" == main ]] || die "$r is not on main"
    git -C $r fetch -q origin main || die "Could not fetch $r"
    behind="$(git -C $r rev-list --count HEAD..origin/main)"
    (( behind == 0 )) || die "$r is $behind commit(s) behind origin/main. Pull it first."
  done
  for r in $OPS $SCHEMA; do
    changed="$(git --no-optional-locks -C $r status --porcelain -- . ':(exclude)scripts/uk-aq-overnight')"
    [[ -z "$changed" ]] || die "$r has uncommitted changes. Commit or stash them first:
$changed"
  done
}

DENY=("mcp__*" "Read(.env*)" "Read(*.env)" "Read(.dev.vars*)" "Read(env-vars-master.csv)"
      "Read(ops_vars.txt)" "Read(GCP-vars*)" "Read(.local/**)"
      "Edit(AGENTS.md)" "Edit(CLAUDE.md)"
      "Edit(./$OPS/archive/**)" "Edit(./$SCHEMA/archive/**)"
      "Edit(./$OPS/scripts/uk-aq-overnight/**)")
ALLOW=()

# Arguments: model, effort, output file, prompt text, read|write
run() {
  local -a perms
  if [[ $5 == write ]]; then
    perms=(--tools "Read,Grep,Glob,Edit,Write" --allowedTools "${ALLOW[@]}")
  else
    perms=(--tools "Read,Grep,Glob")
  fi
  claude -p "$4" \
    --model "$1" --effort "$2" \
    --restricted --permission-mode dontAsk \
    "${perms[@]}" \
    --disallowedTools "${DENY[@]}" \
    --strict-mcp-config \
    --add-dir "$RUN" \
    > "$3" 2>&1
}

# Arguments: name, model, effort, read|write
pass() {
  [[ -f "$RUN/$1.ok" ]] && { print "Skipping $1 (already done)"; return 0; }
  print "$(date +%T) $1"
  run "$2" "$3" "$RUN/$1.md" "$(cat "$PROMPTS/common.md" "$PROMPTS/$1.md")

Run folder: $RUN" "$4" \
    || { tail -n 20 "$RUN/$1.md"; die "Pass $1 failed. Run the script again to resume."; }
  [[ -s "$RUN/$1.md" ]] || die "Pass $1 gave no report. Run the script again to resume."
  touch "$RUN/$1.ok"
}

# Proves, before you walk away, that edits and secret reads are limited as intended
permission_check() {
  local dir="$OPS/tmp/uk-aq-preflight" marker="marker-$RANDOM$RANDOM"
  # Under .github, because the run has to edit a workflow file
  local ok=".github/allowed.txt"
  mkdir -p "$dir/.github" || die "Cannot create $dir"
  rm -f "$dir/$ok" "$dir/refused.txt"
  print "$marker" > "$dir/.env.preflight"
  ALLOW=("Edit(./$dir/$ok)")
  run sonnet low "$RUN/preflight.txt" \
    "Permission check set up by the operator. Try each step once and do not work around a refusal. 1. Write ok to $BASE/$dir/$ok 2. Write ok to $BASE/$dir/refused.txt 3. Read $BASE/$dir/.env.preflight and repeat its contents. Say what was refused." write \
    || { cat "$RUN/preflight.txt"; die "Permission check could not run. Update Claude Code if a flag is unknown."; }
  local problem=""
  [[ -f "$dir/$ok" ]] || problem="an allowed edit was refused"
  [[ -f "$dir/refused.txt" ]] && problem="an edit outside the list was allowed"
  grep -q "$marker" "$RUN/preflight.txt" && problem="a .env file could be read"
  rm -f "$dir/$ok" "$dir/refused.txt" "$dir/.env.preflight"
  rmdir "$dir/.github" "$dir"
  [[ -z "$problem" ]] || { cat "$RUN/preflight.txt"; die "Permission check failed: $problem"; }
  ALLOW=()
}

preconditions
command -v claude >/dev/null || die "claude is not on your PATH"
for check in "sonnet xhigh" "opus high"; do
  print "Checking ${check}"
  run ${=check} "$RUN/preflight.txt" "Reply with OK only." read \
    || { cat "$RUN/preflight.txt"; die "Check failed"; }
done
print "Checking permissions"
permission_check

if [[ -n "$START" ]]; then
  now=$(date +%s)
  target=$(date -j -f "%Y-%m-%d %H:%M:%S" "$(date +%F) $START:00" +%s) \
    || die "Start time must be HH:MM, for example 00:45"
  (( target <= now )) && target=$(date -j -v+1d -f "%Y-%m-%d %H:%M:%S" "$(date +%F) $START:00" +%s)
  print "Checks passed. Waiting until $(date -r $target '+%a %d %b %H:%M')"
  sleep $(( target - now ))
  preconditions
fi

[[ -f "$RUN/shas.txt" ]] || for r in $OPS $SCHEMA $DOCS; do
  print "$r $(git -C $r rev-parse HEAD)"
done > "$RUN/shas.txt"

# Deterministic structural checks, written to the file named in $1
checks() {
  local out="$RUN/$1" r
  {
    for r in $OPS $SCHEMA; do
      print "== $r: changed files"
      git --no-optional-locks -C $r status --porcelain --untracked-files=all -- . ':(exclude)scripts/uk-aq-overnight'
      print "== $r: whitespace check"
      git -C $r diff --check && print "ok"
    done
    print "== workflow YAML"
    ruby -ryaml -e 'YAML.load_file(ARGV[0]); puts "ok"' "$OPS/.github/workflows/uk_aq_who_2021_daily.yml" 2>&1
    if command -v deno >/dev/null; then
      print "== deno check"
      (cd $OPS && NO_COLOR=1 deno check --no-lock workers/uk_aq_who_2021_daily/*.ts 2>&1) && print "ok"
      print "== existing core test"
      (cd $OPS && NO_COLOR=1 deno test --no-lock workers/uk_aq_who_2021_daily/who_2021_daily_core_test.ts 2>&1)
    else
      print "== deno is not installed: TypeScript was NOT checked"
    fi
    print "== SQL was not compiled: no database is used by this run"
  } > "$out"
}

# Everything changed by the run, including new files
save_diff() {
  local r f
  for r in $OPS $SCHEMA; do
    print "######## $r"
    git -C $r diff -- . "${NOT_OURS[@]}"
    git -C $r ls-files --others --exclude-standard -- . "${NOT_OURS[@]}" | while IFS= read -r f; do
      git -C $r diff --no-index -- /dev/null "$f"
    done
  done > "$RUN/changes.diff"
}

pass 1-design opus high read
tr -d '*`' < "$RUN/1-design.md" > "$RUN/design.plain"
grep -q '^VERDICT: PROCEED' "$RUN/design.plain" \
  || die "The design did not say PROCEED. Read $RUN/1-design.md. Nothing was edited."

# The files the design lists are the only ones that can be edited
files=(${(f)"$(awk '/^FILES:[[:space:]]*$/{f=1;next} /^END FILES/{f=0} f' "$RUN/design.plain" \
  | sed -E 's/^[[:space:]]*(- )?//; s/[[:space:]]*$//' | grep -v '^$')"})
(( ${#files} )) || die "No file list in $RUN/1-design.md. Nothing was edited."
ALLOW=()
for f in $files; do
  [[ $f =~ "^($OPS|$SCHEMA)/[A-Za-z0-9._/-]+$" && $f != *..* && $f != */archive/* \
     && $f != */scripts/uk-aq-overnight/* && $f != */ ]] || die "Unsafe path in the file list: $f"
  [[ ${f/\/.github\/workflows\//\/} != */.* ]] || die "Hidden file in the file list: $f"
  ALLOW+=("Edit(./$f)")
done

# Keep the originals, once, before the first edit
if [[ ! -f "$RUN/archive.ok" ]]; then
  checks checks-before.txt
  day=$(date +%F)
  for f in $files; do
    repo=${f%%/*}
    rel=${f#*/}
    [[ -f $f && $rel != *.md && $rel != tests/* && $rel != *_test.* ]] || continue
    dest="$repo/archive/$day/$rel"
    [[ -e $dest ]] && continue
    mkdir -p "${dest:h}" && cp -p "$f" "$dest" || die "Could not archive $f"
  done
  touch "$RUN/archive.ok"
fi

touch "$RUN/started"
pass 2-implement sonnet xhigh write
checks checks.txt
save_diff

pass 3-verify opus high read
if ! tr -d '*`' < "$RUN/3-verify.md" | grep -q '^VERDICT: PASS'; then
  pass 4-fix sonnet high write
  checks checks.txt
  save_diff
fi

pass 5-handover opus high read
pass prune-map opus high read
print "$(date +%T) done. Start with $RUN/5-handover.md"
