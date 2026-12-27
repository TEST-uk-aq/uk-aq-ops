#!/usr/bin/env bash
# Promote files from TEST UK-AQ repo clones to their LIVE counterparts using rsync.
#
# The website is the deliberate exception to the naming: TEST website promotes
# to the LIVE beta website repo. Use beta_sync_to_live.sh for beta -> public LIVE.
#
# Dry-run is the default. Use --apply to write changes.
#
# Examples:
#   ./sync_to_live.sh
#   ./sync_to_live.sh ops
#   ./sync_to_live.sh ops integrity-factory
#   ./sync_to_live.sh --all
#   ./sync_to_live.sh ops --apply
set -euo pipefail

# ── Website feature promotion switches ───────────────────────────────────────
#
# true  = copy/update the feature directory and its dedicated icon assets.
# false = hold those paths back from promotion. Existing copies already present
#         in the LIVE beta checkout are preserved; exclusions do not delete them.
#
# Related sidebar navigation entries are also removed from the promoted
# sidebar.js while a feature is false.
COPY_SENSORS=false
COPY_WHO_GUIDELINES=false
COPY_WOOD_BURNING=true
COPY_NAEI_DATA=false
COPY_RESEARCH=false
COPY_BLOG=true

WEBSITE_FEATURES=(sensors who_guidelines wood_burning naei_data research blog)

validate_boolean() {
  local name="$1"
  local value="$2"
  case "${value}" in
    true|false) ;;
    *)
      echo "ERROR: ${name} must be true or false; found: ${value}" >&2
      exit 2
      ;;
  esac
}

validate_boolean COPY_SENSORS "${COPY_SENSORS}"
validate_boolean COPY_WHO_GUIDELINES "${COPY_WHO_GUIDELINES}"
validate_boolean COPY_WOOD_BURNING "${COPY_WOOD_BURNING}"
validate_boolean COPY_NAEI_DATA "${COPY_NAEI_DATA}"
validate_boolean COPY_RESEARCH "${COPY_RESEARCH}"
validate_boolean COPY_BLOG "${COPY_BLOG}"

website_feature_enabled() {
  case "$1" in
    sensors)        printf '%s\n' "${COPY_SENSORS}" ;;
    who_guidelines) printf '%s\n' "${COPY_WHO_GUIDELINES}" ;;
    wood_burning)   printf '%s\n' "${COPY_WOOD_BURNING}" ;;
    naei_data)      printf '%s\n' "${COPY_NAEI_DATA}" ;;
    research)       printf '%s\n' "${COPY_RESEARCH}" ;;
    blog)           printf '%s\n' "${COPY_BLOG}" ;;
    *) return 1 ;;
  esac
}

website_feature_name() {
  case "$1" in
    sensors)        printf '%s\n' 'Sensors' ;;
    who_guidelines) printf '%s\n' 'WHO Guidelines' ;;
    wood_burning)   printf '%s\n' 'Wood Burning' ;;
    naei_data)      printf '%s\n' 'NAEI Data' ;;
    research)       printf '%s\n' 'Research' ;;
    blog)           printf '%s\n' 'Blog' ;;
    *) return 1 ;;
  esac
}

website_feature_route() {
  case "$1" in
    sensors)        printf '%s\n' '/sensors/' ;;
    who_guidelines) printf '%s\n' '/who-guidelines/' ;;
    wood_burning)   printf '%s\n' '/wood-burning/' ;;
    naei_data)      printf '%s\n' '/naei-data/' ;;
    research)       printf '%s\n' '/research/' ;;
    blog)           printf '%s\n' '/blog/' ;;
    *) return 1 ;;
  esac
}

website_feature_paths() {
  case "$1" in
    sensors)
      printf '%s\n' \
        '/sensors/' \
        '/images/UK-AQ-sensors.svg' \
        '/sidebar-images/uk-aq-sensors-icon-blue.svg' \
        '/sidebar-images/uk-aq-sensors-icon.svg'
      ;;
    who_guidelines)
      printf '%s\n' \
        '/who-guidelines/' \
        '/images/UK-AQ-WHO-1line.svg' \
        '/sidebar-images/UK-AQ-WHO-button.svg' \
        '/sidebar-images/uk-aq-who-sidebar-button.svg'
      ;;
    wood_burning)
      printf '%s\n' \
        '/wood-burning/' \
        '/images/UK-AQ-wood-burning-1line.svg' \
        '/sidebar-images/uk-aq-wood-burning-stove.png'
      ;;
    naei_data)
      printf '%s\n' \
        '/naei-data/' \
        '/images/UK-AQ-naei-data-1line.svg' \
        '/sidebar-images/uk-aq-naei-data.png'
      ;;
    research)
      printf '%s\n' \
        '/research/' \
        '/images/UK-AQ-research.svg' \
        '/sidebar-images/uk-aq-research-icon.png'
      ;;
    blog)
      printf '%s\n' \
        '/blog/' \
        '/sidebar-images/uk-aq-blog-sidebar-button.svg' \
        '/images/substack-icon.svg'
      ;;
    *) return 1 ;;
  esac
}

# ── Repo paths ───────────────────────────────────────────────────────────────

TEST_BASE="/Users/mikehinford/Dropbox/Projects/UK-AQ Website & Network/TEST UK-AQ GH Repos"
LIVE_BASE="/Users/mikehinford/Dropbox/Projects/UK-AQ Website & Network/LIVE UK-AQ GH Repos"

repo_src() {
  case "$1" in
    ingest)            printf '%s\n' "${TEST_BASE}/TEST-uk-aq-ingest" ;;
    ops)               printf '%s\n' "${TEST_BASE}/TEST-uk-aq-ops" ;;
    media)             printf '%s\n' "${TEST_BASE}/TEST-uk-aq-media" ;;
    schema)            printf '%s\n' "${TEST_BASE}/TEST-uk-aq-schema" ;;
    website)           printf '%s\n' "${TEST_BASE}/TEST-uk-aq.github.io" ;;
    pop-ingest)        printf '%s\n' "${TEST_BASE}/TEST-uk-aq-population-ingest" ;;
    integrity-factory) printf '%s\n' "${TEST_BASE}/TEST-uk-aq-integrity-factory" ;;
    *) return 1 ;;
  esac
}

repo_dst() {
  case "$1" in
    ingest)            printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-ingest" ;;
    ops)               printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-ops" ;;
    media)             printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-media" ;;
    schema)            printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-schema" ;;
    website)           printf '%s\n' "${LIVE_BASE}/LIVE-beta-uk-aq" ;;
    pop-ingest)        printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-population-ingest" ;;
    integrity-factory) printf '%s\n' "${LIVE_BASE}/LIVE-uk-aq-integrity-factory" ;;
    *) return 1 ;;
  esac
}

ALL_REPOS=(ingest ops schema website pop-ingest integrity-factory media)

# ── Flags / selection ────────────────────────────────────────────────────────

APPLY=0
SELECT_ALL=0
SELECTED_REPOS=()

usage() {
  cat <<'USAGE'
Usage: ./sync_to_live.sh [options] [repo ...]

Repos:
  ingest
  ops
  media
  schema
  website             TEST website -> LIVE beta website (not public LIVE)
  pop-ingest
  integrity-factory

Options:
  --apply               Write/delete LIVE files to match TEST.
  --dry-run, -n         Explicit dry-run (the default).
  --all                 Sync all seven repos.
  -h, --help            Show this help.

GitHub workflows are included like normal source files.
If no repo is supplied, all seven repos are selected.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)
      APPLY=1
      ;;
    --dry-run|-n)
      APPLY=0
      ;;
    --all)
      SELECT_ALL=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    ingest|ops|media|schema|website|pop-ingest|integrity-factory)
      SELECTED_REPOS+=("$1")
      ;;
    *)
      echo "Unknown option or repo: $1" >&2
      echo >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [[ "${SELECT_ALL}" -eq 1 || "${#SELECTED_REPOS[@]}" -eq 0 ]]; then
  SELECTED_REPOS=("${ALL_REPOS[@]}")
fi

# De-duplicate repo selection while preserving order.
UNIQUE_REPOS=()
for candidate in "${SELECTED_REPOS[@]}"; do
  seen=0
  for existing in "${UNIQUE_REPOS[@]:-}"; do
    if [[ "${candidate}" == "${existing}" ]]; then
      seen=1
      break
    fi
  done
  if [[ "${seen}" -eq 0 ]]; then
    UNIQUE_REPOS+=("${candidate}")
  fi
done
SELECTED_REPOS=("${UNIQUE_REPOS[@]}")

# ── Exclusions ───────────────────────────────────────────────────────────────

COMMON_EXCLUDES=(
  # Git metadata
  --exclude='.git/'

  # Secrets and environment-owned config
  --exclude='.env'
  --exclude='.env.*'
  --exclude='*.env'
  --exclude='supabase/config.toml'
  --exclude='supabase/.temp/'
  --exclude='workers/GCP-vars/'

  # CI scanning configuration is kept environment-owned.
  --exclude='.github/codeql/'

  # Installed dependencies and generated caches. Any .venv* directory is
  # local-only, including backup virtual environments such as .venv-python39-*.
  --exclude='node_modules/'
  --exclude='.venv*/'
  --exclude='__pycache__/'
  --exclude='*.pyc'
  --exclude='.pytest_cache/'

  # Build output is generated locally and rebuilt by CI (e.g. media dist/).
  --exclude='dist/'

  # TEST suites stay in TEST. This covers root and nested test directories,
  # plus the occasional test module stored beside production source.
  --exclude='tests/'
  --exclude='*_test.*'
  --exclude='*.test.*'
  --exclude='test_*.py'

  # Working/reference artefacts do not need promotion to LIVE.
  --exclude='*.numbers'
  --exclude='*.zip'
  --exclude='*.xlsx'

  # Documentation is TEST-only and is never promoted to LIVE.
  --exclude='/docs/'
  --exclude='/ref_docs/'
  
  # Runtime, investigation and local output
  --exclude='logs/'
  --exclude='logs4GH/'
  --exclude='tmp/'
  --exclude='_codex_context/'
  --exclude='nohup.out'
  --exclude='CLI-output.txt'
  --exclude='purpleair_fetch.log'
  --exclude='workers/worker_error_logs/'
  --exclude='scripts/R2_v2_implementation/tmp_r2_manifest_rebuild_*/'
  --exclude='scripts/aqi_gaps/r2_aqi_gap_check_*/'
  --exclude='scripts/aqe/'
  --exclude='scripts/uk-aq-overnight-bughunt/'

  # Legacy documentation is retained in TEST only.
  --exclude='system_docs_legacy/'

  # Local editor / agent state
  --exclude='.vscode/'
  --exclude='.codeql/'
  --exclude='.codex/'
  --exclude='.githooks/'
  --exclude='.DS_Store'

  # Environment-owned Pages / branding files
  --exclude='CNAME'
  --exclude='favicon.ico'
  --exclude='favicon.png'

  # TEST-side planning / local helper files
  --exclude='archive/'
  --exclude='Archive/'
  --exclude='plans/'
  --exclude='AGENTS.md'
  --exclude='CLAUDE.md'
  --exclude='README_CROSS_REPO.md'
  --exclude='requirements-dev.txt'
  --exclude='uk_aq_copy_core_to_live*'
  
  # Local web serber
  --exclude='/serve.py'
  
  # Exclude Integrity scripts
   --exclude='scripts/uk-aq-history-integrity/'
   
  #Codex - Local AI development artefacts
   --exclude='.superpowers/' 
)

# ── Sync ─────────────────────────────────────────────────────────────────────

ERRORS=0
SUCCESS_REPOS=()
FAILED_REPOS=()

mark_failure() {
  local label="$1"
  ERRORS=$((ERRORS + 1))
  FAILED_REPOS+=("${label}")
}

# With --no-times, rsync may still itemise unchanged files as ".f..T....".
# Those records report only an unpreserved modification time, not a content
# transfer. Keep rsync's checksum comparison and suppress only those lines.
# All content, permission, ownership, deletion and error diagnostics remain.
filter_rsync_timestamp_only_lines() {
  local line item new=0 changed=0 deleted=0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    item="${line%% *}"
    case "${item}" in
      .[fdLDS]..T....|.[fdLDS]..T......) continue ;;
      '>f+'*) new=$((new + 1)) ;;
      '>f'*) changed=$((changed + 1)) ;;
      '*deleting'|deleting) deleted=$((deleted + 1)) ;;
    esac
    printf '%s\n' "${line}"
  done
  printf '\n   FILE COUNT: %d to transfer (%d new, %d changed), %d deletions\n' \
    "$((new + changed))" "${new}" "${changed}" "${deleted}"
}

website_was_selected() {
  local repo
  for repo in "${SELECTED_REPOS[@]}"; do
    if [[ "${repo}" == "website" ]]; then
      return 0
    fi
  done
  return 1
}

print_website_feature_summary() {
  local feature enabled name path
  local excluded_count=0

  if ! website_was_selected; then
    return 0
  fi

  echo " WEBSITE FEATURE PROMOTION:"
  for feature in "${WEBSITE_FEATURES[@]}"; do
    enabled="$(website_feature_enabled "${feature}")"
    name="$(website_feature_name "${feature}")"
    if [[ "${enabled}" == "true" ]]; then
      echo "   INCLUDED: ${name}"
      continue
    fi

    excluded_count=$((excluded_count + 1))
    echo "   EXCLUDED: ${name}"
    while IFS= read -r path; do
      if [[ "${path}" == */ ]]; then
        echo "     dir:  ${path}"
      else
        echo "     icon: ${path}"
      fi
    done < <(website_feature_paths "${feature}")
    echo "     sidebar nav: $(website_feature_route "${feature}")"
  done

  if [[ "${excluded_count}" -eq 0 ]]; then
    echo "   Excluded features: none"
  else
    echo "   NOTE: excluded paths are not copied or deleted by rsync."
    echo "         Existing copies already present in LIVE beta are preserved."
  fi
}

clean_live_docs() {
  local label="$1"
  local dst="$2"
  local path

  for path in "${dst}/docs" "${dst}/ref_docs"; do
    if [[ ! -e "${path}" ]]; then
      continue
    fi

    if [[ "${APPLY}" -eq 0 ]]; then
      echo "   DRY RUN [${label}]: would remove TEST-only documentation from LIVE: ${path}"
    else
      rm -rf "${path}"
      echo "   LIVE cleanup [${label}]: removed TEST-only documentation: ${path}"
    fi
  done
}

apply_live_website_overrides() {
  local src="$1"
  local dst="$2"
  local sidebar
  local feature enabled name route
  local disabled_nav_args=()

  if [[ "${APPLY}" -eq 0 ]]; then
    sidebar="${src}/sidebar.js"
  else
    sidebar="${dst}/sidebar.js"
  fi

  if [[ ! -f "${sidebar}" ]]; then
    echo "   ERROR [website]: sidebar.js not found: ${sidebar}" >&2
    return 1
  fi

  for feature in "${WEBSITE_FEATURES[@]}"; do
    enabled="$(website_feature_enabled "${feature}")"
    if [[ "${enabled}" == "false" ]]; then
      name="$(website_feature_name "${feature}")"
      route="$(website_feature_route "${feature}")"
      disabled_nav_args+=("${name}" "${route}")
    fi
  done

  if [[ "${#disabled_nav_args[@]}" -eq 0 ]]; then
    return 0
  fi

  python3 - "${sidebar}" "${APPLY}" "${disabled_nav_args[@]}" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
apply = sys.argv[2] == "1"
feature_args = sys.argv[3:]

if len(feature_args) % 2:
    raise SystemExit("Invalid website feature navigation arguments")

features = list(zip(feature_args[0::2], feature_args[1::2]))
text = path.read_text(encoding="utf-8")
lines = text.splitlines(keepends=True)
matched_indexes = []

for name, route in features:
    needle = f"href: '{route}'"
    matches = [
        index
        for index, line in enumerate(lines)
        if needle in line
    ]
    if len(matches) != 1:
        raise SystemExit(
            f"Expected exactly one {name} nav line for {route} in {path}; "
            f"found {len(matches)}"
        )
    matched_indexes.append((matches[0], name, route))

if apply:
    for index, name, route in sorted(matched_indexes, reverse=True):
        del lines[index]
        print(f"   LIVE override: removed {name} nav line ({route}) from {path}")
    path.write_text("".join(lines), encoding="utf-8")
else:
    for _, name, route in matched_indexes:
        print(
            f"   DRY RUN [website]: would remove the {name} nav line ({route}) "
            f"from LIVE sidebar.js (validated source: {path})"
        )
PY
}

sync_repo() {
  local label="$1"
  local src dst
  src="$(repo_src "${label}")"
  dst="$(repo_dst "${label}")"

  echo
  echo "── ${label} ──────────────────────────────────────"
  echo "   src: ${src}"
  echo "   dst: ${dst}"
  if [[ "${label}" == "website" ]]; then
    echo "   WEBSITE ROUTE: TEST website -> LIVE BETA website (UK-AQ/beta-uk-aq)"
    echo "   NOTE: this does not update the public LIVE website (ukaq.co.uk)."
  fi
  echo

  if [[ ! -d "${src}" ]]; then
    echo "   ERROR [${label}]: source repo not found: ${src}" >&2
    mark_failure "${label}"
    return
  fi
  if [[ ! -d "${dst}" ]]; then
    echo "   ERROR [${label}]: destination repo not found: ${dst}" >&2
    mark_failure "${label}"
    return
  fi

  # Build the rsync argument list here rather than expanding a separate empty
  # array. macOS ships Bash 3.2, where `set -u` can treat an empty array
  # expansion as an unbound variable.
  local rsync_args=(
    -av
    --checksum
    # Retain byte-based comparison but do not update identical files merely
    # because their filesystem modification times differ between checkouts.
    --no-times
    --delete-delay
    --itemize-changes
    --human-readable
    --omit-dir-times
    --prune-empty-dirs
    "${COMMON_EXCLUDES[@]}"
  )

  case "${label}" in
    ops)
      rsync_args+=(
        # Promotion tools belong in TEST, not LIVE.
        --exclude='sync_to_live.sh'
        --exclude='beta_sync_to_live.sh'
        --exclude='sidebar_sync_to_beta.sh'
        # Environment/local-machine owned files.
        --exclude='env-vars-master.csv'
        --exclude='local/launchd/'
        --exclude='dashboard/assets/config.js'

        # Scheduler configuration contains LIVE/TEST repo identity, enablement
        # choices and a different D1 database ID in each environment.
        --exclude='cloudflare/scheduler/jobs.toml'
        --exclude='cloudflare/scheduler/wrangler.toml'

        # Postcode lookup is intentionally held back until its LIVE Cloudflare
        # resources and variables are configured on the ukaq.co.uk account.
        --exclude='.github/workflows/uk_aq_postcode_lookup_r2_api_worker_deploy.yml'
        --exclude='workers/uk_aq_postcode_lookup_r2_api_worker/'
        --exclude='workers/shared/postcode_lookup.mjs'
        --exclude='scripts/postcodes/'
        --exclude='scripts/geography/*postcode*'
        --exclude='system_docs/geography/postcode_lookup.md'
        --exclude='.local/certs/TEST-ingestdb/'

		# TEST-only workspace and review material
		--exclude='/work/'
		--exclude='/promotion_candidates/'
		--exclude='/reviews/'
		--exclude='/artifacts/'

		# Historical exports and reference data
		--exclude='/ops_vars.txt'
		--exclude='/test-r2-index-v2.json'
		--exclude='/test-r2-v2.json'
		--exclude='/who-old.json'

		# Development and promotion utilities
		--exclude='/archive_retired_index_v3_tooling.sh'
		--exclude='/scripts/strip_public_robots_meta.py'
		--exclude='*.patch'
      )
      ;;
    ingest)
      rsync_args+=(
        # Scheduler configuration contains environment-specific repo identity,
        # enablement choices and a different D1 database ID.
        --exclude='cloudflare/scheduler/jobs.toml'
        --exclude='cloudflare/scheduler/wrangler.toml'

        # TEST-only OpenAQ LIVE -> TEST mirror components.
        --exclude='supabase/functions/uk_aq_sync_openaq_from_live/'
        --exclude='system_docs/table_info/uk_aq_openaq_live_sync_state.md'
        --exclude='system_docs/uk_aq_edge_functions.md'
        --exclude='system_docs/uk_aq_github_actions.md'
        --exclude='schemas/ingest_db/uk_aq_openaq_live_sync_test.sql'
      )
      ;;
    schema)
      rsync_args+=(
        # Supabase CLI state in the schema checkout is local/environment-owned.
        --exclude='supabase/'
      )
      ;;
    website)
      rsync_args+=(
        # This is environment-owned editorial configuration. Leave the beta
        # copy untouched, including when --delete-delay is enabled.
        --exclude='/site-notice.toml'

        # Development-only content must not become publicly accessible on beta.
        --exclude='/compressed-chart-history-test/'
        --exclude='/dark-preview/'
      )
      # Feature directories and their dedicated icon assets are promoted only
      # when the corresponding COPY_* switch at the top of this script is true.
      # Normal rsync exclusions protect any existing beta copies from deletion.
      local feature enabled path
      for feature in "${WEBSITE_FEATURES[@]}"; do
        enabled="$(website_feature_enabled "${feature}")"
        if [[ "${enabled}" == "false" ]]; then
          while IFS= read -r path; do
            rsync_args+=(--exclude="${path}")
          done < <(website_feature_paths "${feature}")
        fi
      done
      ;;
	  media)
	    rsync_args+=(
	      # Wrangler JSONC templates are environment-neutral.
	      # GitHub Actions supplies UK_AQ_MEDIA_CFLARE_D1DB_ID.
	      # Only machine-local and generated settings remain excluded.
	      --exclude='wrangler.toml'
	      --exclude='wrangler.deploy.toml'
	      --exclude='.wrangler/'
	      --exclude='.dev.vars*'
	    )
	    ;;
	    pop-ingest|integrity-factory)
	      # No extra repo-specific exclusions at present.
	      ;;
  esac

  if [[ "${APPLY}" -eq 0 ]]; then
    rsync_args+=(--dry-run)
  fi

  # pipefail keeps rsync failures fatal even though we filter display-only
  # timestamp records from stdout. stderr remains untouched.
  if rsync "${rsync_args[@]}" "${src}/" "${dst}/" | filter_rsync_timestamp_only_lines; then
    # Media LIVE retains its operational docs; excluding docs from rsync
    # must not result in a separate destructive docs cleanup.
    if [[ "${label}" != "media" ]]; then
      if ! clean_live_docs "${label}" "${dst}"; then
        echo "   ERROR [${label}]: LIVE documentation cleanup failed" >&2
        mark_failure "${label}"
        return
      fi
    fi

    if [[ "${label}" == "website" ]]; then
      if ! apply_live_website_overrides "${src}" "${dst}"; then
        echo "   ERROR [website]: LIVE website override failed" >&2
        mark_failure "${label}"
        return
      fi
    fi
    SUCCESS_REPOS+=("${label}")
  else
    echo "   ERROR [${label}]: rsync failed" >&2
    mark_failure "${label}"
  fi
}

# ── Main ─────────────────────────────────────────────────────────────────────

echo
if [[ "${APPLY}" -eq 0 ]]; then
  echo "==================================================================="
  echo " DRY RUN MODE - no files will be written, transferred or deleted"
  echo "==================================================================="
else
  echo "==================================================================="
  echo " APPLY MODE - LIVE repo files may be written, transferred or deleted"
  echo "==================================================================="
fi

echo " GitHub workflows: INCLUDED"
echo " Repos: ${SELECTED_REPOS[*]}"
for selected_repo in "${SELECTED_REPOS[@]}"; do
  if [[ "${selected_repo}" == "website" ]]; then
    echo " Website destination: LIVE BETA website repo (UK-AQ/beta-uk-aq), not public LIVE."
    break
  fi
done

for repo in "${SELECTED_REPOS[@]}"; do
  sync_repo "${repo}"
done

echo
echo "==================================================================="
if [[ "${APPLY}" -eq 0 ]]; then
  echo " MODE: DRY RUN"
  echo " CONFIRMED: nothing was transferred, written or deleted."
else
  echo " MODE: APPLY"
fi

print_website_feature_summary

if [[ "${ERRORS}" -gt 0 ]]; then
  echo " FAILED REPOS (${ERRORS}): ${FAILED_REPOS[*]}"
  if [[ "${APPLY}" -eq 1 ]]; then
    if [[ "${#SUCCESS_REPOS[@]}" -gt 0 ]]; then
      echo " COMPLETED REPOS: ${SUCCESS_REPOS[*]}"
    fi
    echo " WARNING: one or more rsync commands failed after they may already have modified LIVE."
    echo " Failed repos may be partially applied. Review the rsync output and retry after correcting the error."
  else
    echo " DRY RUN COMPLETED WITH ERRORS: no files were transferred despite the errors."
  fi
  echo "==================================================================="
  exit 1
fi

if [[ "${APPLY}" -eq 0 ]]; then
  echo " DRY RUN COMPLETE - add --apply to make these changes"
else
  echo " CONFIRMED: LIVE sync was applied successfully for: ${SUCCESS_REPOS[*]}"
  echo " SYNC COMPLETE - all selected repos were applied successfully"
fi
echo "==================================================================="
