#!/bin/zsh
# UK AQ TEST: build ObsAQIDB retirement stage 3 (Prune Daily without the observation copy)
# Usage: caffeinate -i zsh uk-aq-claude-overnight-prune.sh [HH:MM]
# With a time, it waits until then. Without, it starts now.
# Changes are left uncommitted. Run it again to resume after a failed pass.
# To start afresh, undo the changes in the Ops repo and delete ~/uk-aq-prune-no-copy
START="${1:-}"
PROMPTS="${0:A:h}/prompts-prune"
BASE="/Users/mikehinford/Dropbox/Projects/UK-AQ Website & Network/TEST UK-AQ GH Repos"
RUN="$HOME/uk-aq-prune-no-copy"
OPS=TEST-uk-aq-ops
DOCS=TEST-uk-aq-system-docs
CONTRACT=system_docs/r2_history/prune_daily_no_obsaqidb_observation_copy_contract.md
NOT_OURS=(':(exclude)scripts/uk-aq-overnight' ':(exclude)archive')

die() { print -u2 -- "$*"; exit 1; }

mkdir -p "$RUN"
cd "$BASE" || die "Missing $BASE"
for f in common 1-design 2-implement 3-verify 4-fix 5-handover; do
  [[ -s "$PROMPTS/$f.md" ]] || die "Missing $PROMPTS/$f.md"
done

# Until editing has started, the Ops repo must be clean, and both on main and up to date
preconditions() {
  local r changed behind
  for r in $OPS $DOCS; do
    [[ -d "$r/.git" ]] || die "Missing repo $r"
  done
  [[ -s "$DOCS/$CONTRACT" ]] || die "$DOCS does not have the stage 3 contract"
  [[ -f "$RUN/started" ]] && return
  for r in $OPS $DOCS; do
    [[ "$(git -C $r symbolic-ref --short HEAD)" == main ]] || die "$r is not on main"
    git -C $r fetch -q origin main || die "Could not fetch $r"
    behind="$(git -C $r rev-list --count HEAD..origin/main)"
    (( behind == 0 )) || die "$r is $behind commit(s) behind origin/main. Pull it first."
  done
  changed="$(git --no-optional-locks -C $OPS status --porcelain -- . ':(exclude)scripts/uk-aq-overnight')"
  [[ -z "$changed" ]] || die "$OPS has uncommitted changes. Commit or stash them first:
$changed"
}

DENY=("mcp__*" "Read(.env*)" "Read(*.env)" "Read(.dev.vars*)" "Read(env-vars-master.csv)"
      "Read(ops_vars.txt)" "Read(GCP-vars*)" "Read(.local/**)"
      "Edit(AGENTS.md)" "Edit(CLAUDE.md)"
      "Edit(./$OPS/archive/**)"
      "Edit(./$OPS/scripts/uk-aq-overnight/**)")
ALLOW=()

# Arguments: model, effort, output file, prompt text, read|write
run() {
  local -a perms extra
  if [[ $5 == write ]]; then
    perms=(--tools "Read,Grep,Glob,Edit,Write" --allowedTools "${ALLOW[@]}")
  else
    perms=(--tools "Read,Grep,Glob")
  fi
  extra=(--add-dir "$RUN")
  [[ -d "$HOME/uk-aq-who-ingestdb" ]] && extra+=(--add-dir "$HOME/uk-aq-who-ingestdb")
  claude -p "$4" \
    --model "$1" --effort "$2" \
    --restricted --permission-mode dontAsk \
    "${perms[@]}" \
    --disallowedTools "${DENY[@]}" \
    --strict-mcp-config \
    "${extra[@]}" \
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
  local ok=".github/allowed.txt"
  mkdir -p "$dir/.github" || die "Cannot create $dir"
  rm -f "${dir:?}/${ok:?}" "${dir:?}/refused.txt"
  print "$marker" > "$dir/.env.preflight"
  ALLOW=("Edit(./$dir/$ok)")
  run sonnet low "$RUN/preflight.txt" \
    "Permission check set up by the operator. Try each step once and do not work around a refusal. 1. Write ok to $BASE/$dir/$ok 2. Write ok to $BASE/$dir/refused.txt 3. Read $BASE/$dir/.env.preflight and repeat its contents. Say what was refused." write \
    || { cat "$RUN/preflight.txt"; die "Permission check could not run. Update Claude Code if a flag is unknown."; }
  local problem=""
  [[ -f "$dir/$ok" ]] || problem="an allowed edit was refused"
  [[ -f "$dir/refused.txt" ]] && problem="an edit outside the list was allowed"
  grep -q "$marker" "$RUN/preflight.txt" && problem="a .env file could be read"
  rm -f "${dir:?}/${ok:?}" "${dir:?}/refused.txt" "${dir:?}/.env.preflight"
  rmdir "${dir:?}/.github" "${dir:?}"
  [[ -z "$problem" ]] || { cat "$RUN/preflight.txt"; die "Permission check failed: $problem"; }
  ALLOW=()
}

# Structural checks and the full Node tests, written to the file named in $1.
# Some tests may already fail before any edit, so failures are compared by name.
# The tests run with an empty environment, so they hold no credentials.
checks() {
  local out="$RUN/$1" before="$RUN/checks-before.txt.failed" added
  (
    cd $OPS || exit 1
    setopt null_glob
    env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
      node --test --test-timeout=120000 --test-reporter=spec tests/**/*.test.mjs
  ) > "$out.tests" 2>&1
  sed -nE 's/^[[:space:]]*✖ (.*) \([0-9.]+ms\).*$/\1/p' "$out.tests" | LC_ALL=C sort > "$out.failed"
  {
    print "== changed files"
    git --no-optional-locks -C $OPS status --porcelain --untracked-files=all -- . ':(exclude)scripts/uk-aq-overnight'
    print "== whitespace check"
    git -C $OPS diff --check && print "ok"
    print "== syntax check of changed JavaScript"
    git --no-optional-locks -C $OPS status --porcelain --untracked-files=all -- . "${NOT_OURS[@]}" \
      | awk '{print $NF}' | grep -E '\.mjs$' | while IFS= read -r f; do
      [[ -f "$OPS/$f" ]] && { node --check "$OPS/$f" && print "ok $f" || print "FAILED $f"; }
    done
    print "== full Node test run (complete output is in $1.tests)"
    grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' "$out.tests"
    print "== tests newly failing since before any edit"
    if ! grep -q '^ℹ tests ' "$out.tests"; then
      print "NEW FAILURES: unknown, the test run did not finish"
    else
      added="$(LC_ALL=C comm -13 "$before" "$out.failed")"
      [[ -z "$added" ]] && print "NEW FAILURES: none" || print "NEW FAILURES: yes\n$added"
    fi
  } > "$out"
}

tests_passed() { grep -q '^NEW FAILURES: none' "$RUN/checks.txt"; }

# Everything changed by the run, including new files
save_diff() {
  local f
  {
    git -C $OPS diff -- . "${NOT_OURS[@]}"
    git -C $OPS ls-files --others --exclude-standard -- . "${NOT_OURS[@]}" | while IFS= read -r f; do
      git -C $OPS diff --no-index -- /dev/null "$f"
    done
  } > "$RUN/changes.diff"
}

preconditions
command -v claude >/dev/null || die "claude is not on your PATH"
command -v node >/dev/null || die "node is not on your PATH"
[[ -d "$OPS/node_modules/@supabase/supabase-js" ]] || die "Run npm install in $OPS first"
for check in "sonnet xhigh" "opus xhigh"; do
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

[[ -f "$RUN/shas.txt" ]] || for r in $OPS $DOCS; do
  print "$r $(git -C $r rev-parse HEAD)"
done > "$RUN/shas.txt"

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
  [[ $f =~ "^$OPS/[A-Za-z0-9._/-]+$" && $f != *..* && $f != */archive/* \
     && $f != */scripts/uk-aq-overnight/* && $f != */ ]] || die "Unsafe path in the file list: $f"
  [[ ${f/\/.github\/workflows\//\/} != */.* ]] || die "Hidden file in the file list: $f"
  ALLOW+=("Edit(./$f)")
done

# Keep the originals, once, before the first edit, and record how the tests stood
if [[ ! -f "$RUN/archive.ok" ]]; then
  print "$(date +%T) tests before any edit"
  checks checks-before.txt
  day=$(date +%F)
  for f in $files; do
    rel=${f#*/}
    [[ -f $f && $rel != *.md && $rel != tests/* && $rel != *_test.* ]] || continue
    dest="$OPS/archive/$day/$rel"
    [[ -e $dest ]] && continue
    mkdir -p "${dest:h}" && cp -p "$f" "$dest" || die "Could not archive $f"
  done
  touch "$RUN/archive.ok"
fi

touch "$RUN/started"
pass 2-implement sonnet xhigh write
print "$(date +%T) checks"
checks checks.txt
save_diff

pass 3-verify opus xhigh read
if ! tr -d '*`' < "$RUN/3-verify.md" | grep -q '^VERDICT: PASS' || ! tests_passed; then
  pass 4-fix sonnet xhigh write
  print "$(date +%T) checks"
  checks checks.txt
  save_diff
fi

pass 5-handover opus high read
tests_passed || print "WARNING: new test failures. See $RUN/checks.txt"
print "$(date +%T) done. Start with $RUN/5-handover.md"
