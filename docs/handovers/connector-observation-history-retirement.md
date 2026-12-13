# Connector observation history retirement

The TEST Ops tool implements PLAN, APPLY and independent VERIFY for operator-directed retirement of a connector's processed v3 observations. The 13 December scoped work boundary governs retirement and recovery. Implementation and isolated structural validation are authorised. An operational TEST trial and any subsequent LIVE promotion and execution require separate approval. [Pinned TEST contract](https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/dedf921475eb559132564c16de88ef82182765c5/system_docs/r2_history/observation_selected_scope_removal_contract.md#scoped-retirement-work-boundary-13-december-2026)

## Commands

Run from the TEST Ops checkout with Node 22 or later and the operator-selected TEST profile. Use the configured v3 R2 history target and existing PostgreSQL session route that can retain the global observations lock. The shared profile resolves R2 configuration and generation. The reviewed plan pins the actual R2 endpoint, bucket, signing region and v3 generation. The optional `--environment` switch supplies a lock diagnostic label. Use fresh PLAN and VERIFY output directories outside the preservation archive, and a pre-existing durable local journal directory outside that archive. Keep that same journal directory for maintenance and recovery.

```sh
tool=scripts/operations/uk_aq_retire_connector_observation_history.mjs

node "$tool" plan --connector-id "$TEST_CONNECTOR_ID" \
  --start-day "$FIRST_UTC_DAY" --end-day "$LAST_UTC_DAY" --pollutants "$POLLUTANT_CODES" \
  --archive-root "$TEST_ARCHIVE" --output-dir "$PLAN_OUTPUT" \
  --reason 'Retire approved processed connector history'

node "$tool" apply --plan "$PLAN_OUTPUT/plan.json" \
  --approved-sha256 "$REVIEWED_SHA256" --execution-approval "$APPROVED_MAINTENANCE_REF" \
  --journal-dir "$JOURNAL_DIR"

node "$tool" verify --plan "$PLAN_OUTPUT/plan.json" \
  --approved-sha256 "$REVIEWED_SHA256" --output-dir "$VERIFY_OUTPUT"
```

Use `--all-dates` in place of both date arguments and `--all-pollutants` in place of `--pollutants` for complete connector retirement. Explicit dates are inclusive UTC days and explicit pollutants are comma-separated canonical codes. `APPROVED_MAINTENANCE_REF` identifies a reviewed execution decision covering the exact digest, target, independently durable and synchronised archive, writer and backup exclusion, direct-key readers, and settlement or effective isolation of any previous unresolved writes. Record the decision and its evidence outside the tool. An approved digest alone is insufficient to run APPLY.

Generate a fresh schema-3 retirement PLAN for review. Preserve any earlier journals and approvals for settlement under their original proof. PLAN and VERIFY read the configured origin under the shared lock. APPLY uses the same lock and the shared R2 transport. The command prints the evidence path, result and diagnostics. PLAN reports blockers in the reviewed artifact. APPLY rejects either blockers or a changed plan before it can mutate. VERIFY returns nonzero when logical absence, physical absence, retained authority or publication control cannot be established.

## What the tool verifies and changes

The planner authenticates the root, applicable year/month and day paths, and the selected connector and pollutant manifests. All-date planning and locked revalidation read each committed year, month and day manifest once to check which days reference the selected connector. Month references carry day keys and hashes, so physical listings, the latest registry and archive evidence alone cannot prove connector absence. A verified final root carries that absence proof forward through unchanged references. Physical discovery uses delimited date and connector listings, and recursive listings start at selected connector or pollutant paths. An orphan connector manifest is a connector-level cleanup entry. Its authenticated pollutant child references contribute only exact pollutant scopes. The planner records selected canonical/latest membership discrepancies and removes the independently authenticated membership from each view. Disagreement in required committed authority blocks execution. Unchanged sibling references carry retained authority, and the complete latest registry is checked with unrelated entries preserved. Missing selected Parquet and derived index keys are findings. Extant orphaned canonical content still needs preservation evidence.

Point `--archive-root` at a downloaded local tree containing `day_utc=…/connector_id=…/pollutant_code=…` directly or under `observations`, `history/v3/observations` or `history/v2/observations`. The planner requires a single layout, streams archive SHA-256 and corroborates extant origin identity with the manifest, ETag and exact reads as applicable. For selected missing Parquet it checks available canonical hashes and archive manifest corroboration. Derived indexes can be reconstructed and are outside the preservation archive requirement. Missing or contradictory preservation evidence blocks APPLY. Keep the dedicated archive separate from the normal mirror.

The approved plan freezes selected scopes, exact mutations, predecessor pins, expected final identities, affected parents, archive evidence, unchanged sibling references and the writer Git revision plus tracked runtime worktree fingerprint. APPLY independently reconstructs the scoped plan under the original PostgreSQL session and compares its SHA-256. The plan stores one global latest change for the complete selection when needed. A fresh already-absent plan is a verified no-op. An old plan becomes stale after its predecessor changes.

The retirement adapter reuses the shared generation and R2 configuration, SigV4 transport, observations global lock, canonical connector/day and aggregate builders and validators, exact-v3 latest update, selected catalogue/index checks and v3 publication-state protocol. It uses those pieces directly because retirement needs absent-day publication and keeps physical cleanup inside the original operation. It publishes changed retained connector, day, month, year, root and latest manifests in that order. Existing pointers are conditionally overwritten against their strong predecessor ETags, with exact readback. Omit a connector with no remaining pollutant, a day with no remaining connector and newly empty month/year references. Empty observation generations remain unsupported.

APPLY verifies the affected canonical parents, selected logical absence, and unchanged unrelated registry entries before physical cleanup. It classifies every PUT and DELETE against the selected scopes and explicitly affected ancestors, and checks each deletion predecessor by exact HEAD. It rereads obsolete canonical parents when their bodies are needed to confirm the cleanup delta. It deletes obsolete year, month, day and connector pointers first, then selected scoped index metadata and children, pollutant manifests and Parquet. Each batch stays within one dependency level and contains up to 100 keys, with up to eight concurrent HEAD probes. R2 responses must account for every key, and fresh HEAD checks establish per-key physical absence. A final scoped listing checks for remaining selection objects before closure. Independent VERIFY checks the approved affected identities, unchanged authenticated references and registry entries, physical absence and applicable publication control.

The tools emit stage progress to stderr at least every 15 seconds during active work. Reports include per-stage transport request counts, bytes, elapsed time, archive hashing totals and global-lock duration. Diagnostics sit outside the approved digest.

## Journal and recovery

The journal is an exclusive, digest-named JSONL file in `JOURNAL_DIR`. Its first record contains the immutable approved plan and original operation and lock-session evidence. The tool fsyncs the journal and its directory before any mutation. It fsyncs attempts before dispatch and outcomes or stage checkpoints after confirmation. An attempt with no durable outcome is uncertain. Retain the journal with the PLAN, approval and verification reports, including on early failure. An existing journal prevents reuse of that digest in the operation directory. Use reviewed settlement evidence and a fresh reviewed plan for any remaining cleanup.

With initial untracked strict admission, tracking must be disabled and the control object absent. The external journal holds the durable operation evidence. With tracked strict admission, the shared control must be clean, strict and pinned to current root/latest. The shared protocol records dirty coverage, prepares the exact resulting root/latest pair and the approved digest, then closes clean only after logical and physical verification. An incremental target requires the separately approved shared transition to strict before a retirement PLAN.

After partial or uncertain execution, keep maintenance exclusion in effect. Read the last journal stage, per-key outcomes and exact origin/control identities. Independently establish that every outstanding request has settled or been effectively isolated, then record the evidence under a reviewed reference. A timeout, terminated client or later lock acquisition cannot prove remote settlement. Preserve the exact journal bytes. A truncated last checkpoint is treated as uncertain.

| Interruption boundary | Initial untracked strict | Tracked strict |
| --- | --- | --- |
| Before the first mutation | With unchanged origin, absent control and settled requests, generate an ordinary PLAN with a reason citing the new review. Approve the new digest. | With unchanged clean control and origin, use the same fresh PLAN procedure. If only dirty admission landed, shared scoped recovery may close it after proving the original closure and absence of unexpected manifests. Use `plan-recovery` followed by separately approved `accept-recovery`. |
| Partial or contradictory canonical hierarchy | Keep exclusion. Use the journal's exact before/after identities to review separately authorised canonical repair from preserved sources. Reconcile a coherent authority before any cleanup. | Keep dirty authority and exclusion. Use the same canonical repair procedure and the applicable shared recovery or baseline review after the graph is coherent. The shared baseline verifier cannot make inconsistent parent references valid. |
| Final canonical hierarchy, latest failed or uncertain | If current latest is exactly the original strong predecessor, a recovery PLAN can regenerate the approved latest bytes and schedule a conditional PUT. If latest already matches the verified final identity, recovery schedules cleanup only. | Same, with fresh scoped recovery under the shared dirty-state protocol. The original dirty control must match the source journal's operation, coverage and approved predecessor. |
| Final hierarchy and latest, cleanup incomplete | A recovery PLAN admits the still-present, unchanged subset of the original DELETE schedule. | Same, with a new original lock session and shared scoped recovery. Leave the control dirty through physical verification. Shared `plan-recovery` alone can reject the still-present retired canonical manifests, so use the retirement recovery PLAN. |
| Cleanup complete, final closure uncertain | Original independent VERIFY proves the result with absent control. Continue to the existing strict baseline lifecycle. | Poll `status` after settlement. If the exact expected clean control landed, original independent VERIFY is sufficient. If the original control remains dirty and the verified final scoped authority and listings match, a recovery PLAN with zero data mutations can finish shared control. |

To review a recovery after the original canonical hierarchy reached its approved final state, use the journal from the interrupted invocation and the digest that invocation used. The recovery PLAN binds the actual journal hash, original digest, settlement reference, freshly observed predecessor and remaining schedule. It reauthenticates the selected archive, affected canonical paths, retained references and scoped listings. It admits an obsolete year, month or day pointer only when the original approved DELETE schedule contains the very same object, the verified final graph deauthorises it and its origin identity still matches. A normal PLAN continues to block unexplained orphan day manifests. Previously verified deletions that reappear and unexpected objects or drift require separate review. Use the newest failed recovery journal and its own reviewed digest if the recovery itself entered dirty control and then failed.

```sh
node "$tool" plan --recovery-journal "$FAILED_JOURNAL" \
  --original-approved-sha256 "$FAILED_PLAN_SHA" --settlement-evidence "$SETTLEMENT_REF" \
  --output-dir "$RECOVERY_OUTPUT"

node "$tool" apply --plan "$RECOVERY_OUTPUT/plan.json" \
  --approved-sha256 "$REVIEWED_RECOVERY_SHA" --execution-approval "$RECOVERY_APPROVAL_REF" \
  --journal-dir "$JOURNAL_DIR"

node "$tool" verify --plan "$RECOVERY_OUTPUT/plan.json" \
  --approved-sha256 "$REVIEWED_RECOVERY_SHA" --output-dir "$VERIFY_OUTPUT"
```

Review `intended_puts` and `intended_deletes` for the remaining mutations and `recovery.already_absent_count` for previously scheduled objects that are now absent. Archive data and the source journal are read-only. For a failed tracked attempt where only dirty admission landed, review the [shared publication-state handover](observation-history-v3-publication.md). The existing commands in that branch are `node "$state" plan-recovery --settlement-evidence "$SETTLEMENT_REF"` and, after review, `node "$state" accept-recovery --settlement-evidence "$SETTLEMENT_REF" --approved-sha256 "$SCOPED_PROOF_SHA"`. If the proof rejects the closure or detects unexplained drift, keep the pending control for review. Restoring old shared parents, latest or control directly from the journal can reintroduce inconsistent authority.

## Limits

Selected revisioned or immutable index keys block mutation. Unknown selected layouts, unexplained orphan day manifests, ambiguous orphan connector scope, and an entirely empty final generation require review. A historical key can only be discovered when a remaining reference, physical path or relevant archive records it. The clean accepted root/latest anchors unaffected history for tracked strict retirement. For initial untracked strict retirement, the shared full-generation baseline remains a separate prerequisite before resuming writers.

## Separately authorised TEST acceptance

Use one AURN pollutant for connector `1` on `2026-11-27` UTC. AURN data for that date was authenticated in the accepted TEST Prune trial. Select the smallest non-empty pollutant by bytes from the materialised TEST mirror and confirm the exact candidate against the fresh origin PLAN. Require at least one retained pollutant for the same connector/day. If the day or scope no longer meets those checks, review another single-day, single-pollutant candidate before proceeding. [TEST trial evidence](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/48805908460)

Run the commands in the TEST Ops checkout with the selected TEST profile loaded. Use a durable work directory, a new independently synchronised preservation directory outside the normal backup mirror, and the normal session-preserving PostgreSQL route. Set `WORK`, `MIRROR_OBSERVATIONS` and `ARCHIVE_ROOT` to those paths. Review archive durability and the intended direct-key reader handling in the operator's maintenance record. PLAN provides the current origin/archived byte comparison, so recheck the candidate if the mirror checkpoint is stale.

The approved mirror-convergence amendment authorises TEST implementation. Before selecting R2 APPLY, confirm the normal populated mirror holds a complete checkpoint for the exact reviewed R2 predecessor. If it is behind, bring it current through an approved ordinary backup before starting the retirement window. Prepare durable independent quarantine and journal directories outside the materialised mirror, its backup ownership and the retirement archive. Account for direct readers of R2 and consumers of the accepted Dropbox baseline throughout the window. [Pinned TEST contract](https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/dedf921475eb559132564c16de88ef82182765c5/system_docs/backup_and_recovery/r2_history_dropbox_sync_contract.md#future-test-operator-directed-retirement-mirror-convergence-12-december-2026)

```sh
repo=TEST-uk-aq/uk-aq-ops
tool=scripts/operations/uk_aq_retire_connector_observation_history.mjs
state=scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs
backup=uk_aq_r2_history_dropbox_backup.yml
day=2026-11-27
connector=1
scope="day_utc=$day/connector_id=$connector"
source_dir="$MIRROR_OBSERVATIONS/$scope"
mkdir -p "$WORK/journal"
JOURNAL_DIR="$WORK/journal"

pollutant=$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const refs = JSON.parse(readFileSync(process.argv[1], "utf8")).pollutant_manifests
    .filter(item => item.row_count > 0 && item.total_bytes > 0)
    .sort((a, b) => a.total_bytes - b.total_bytes || a.pollutant_code.localeCompare(b.pollutant_code));
  if (refs.length < 2 || !/^[a-z0-9_]+$/.test(refs[0].pollutant_code)) process.exit(1);
  console.log(refs[0].pollutant_code);
' "$source_dir/manifest.json")
test -n "$pollutant" && test ! -e "$ARCHIVE_ROOT" &&
  mkdir -p "$ARCHIVE_ROOT/$scope" &&
  cp -p "$source_dir/manifest.json" "$ARCHIVE_ROOT/$scope/manifest.json" &&
  cp -pR "$source_dir/pollutant_code=$pollutant" "$ARCHIVE_ROOT/$scope/" &&
  find "$ARCHIVE_ROOT" -type f -exec shasum -a 256 {} + > "$WORK/preservation.sha256" &&
  shasum -a 256 -c "$WORK/preservation.sha256"
```

Confirm the independent copy is fully materialised and synchronised. Establish the approved maintenance hold across Prune, Black Carbon, normal and forced backup, manual workflows, Integrity, historical backfill, restore and legacy or direct writers. Keep the existing scheduler dispatch holds in effect through backup convergence. For hosted workflows, record the original state, then use the approved temporary workflow fences where needed. Exclude local and GCP jobs using their existing operational controls. Inspect queued and in-progress runs and let them drain under the hold before PLAN. The shared advisory lock provides exclusion within each invocation.

```sh
for workflow in uk_aq_prune_daily.yml uk_aq_ukair_bc_daily.yml \
  uk_aq_ukair_bc_observation_reconciliation.yml uk_aq_r2_history_restore_from_dropbox.yml "$backup"
do
  gh api "repos/$repo/actions/workflows/$workflow" --jq '{name, state}'
  # Run the temporary fence only on routes active before this window.
  # gh workflow disable "$workflow" -R "$repo"
  for run_state in requested queued pending waiting in_progress; do
    gh run list -R "$repo" --all --workflow "$workflow" --status "$run_state"
  done
done
node "$state" status | tee "$WORK/control-before.json"
```

If `status` shows clean incremental control, obtain separate mode-change approval and return to strict using its verified control SHA. An unresolved control record requires prior recovery. For initial untracked strict admission, confirm absent control and the operator's settlement evidence instead.

```sh
# Only after separate approval for a current clean incremental control.
control_sha=$(jq -er '.publication_state.identity.sha256' "$WORK/control-before.json")
node "$state" strict --approved-sha256 "$control_sha"
```

```sh
node "$tool" plan --connector-id "$connector" --start-day "$day" --end-day "$day" \
  --pollutants "$pollutant" --archive-root "$ARCHIVE_ROOT" --output-dir "$WORK/plan" \
  --reason 'Approved TEST one-day AURN pollutant retirement acceptance'

jq -e '.report | (.blockers | length == 0) and (.selected_canonical | length == 1) and
  any(.intended_puts[]; .stage == "connector") and any(.intended_puts[]; .stage == "latest") and
  any(.intended_deletes[]; .kind == "parquet") and any(.intended_deletes[]; .kind == "exact_manifest")' \
  "$WORK/plan/plan.json"
```

Before authorising R2 APPLY, read the configured mirror and compare its checkpoint and actual object identities against the reviewed predecessor. This is a read-only preflight while the maintenance hold is in effect.

```sh
dropbox_remote=$(node --input-type=module -e '
  import { configuredHistoryDropboxRoot } from "./scripts/backup_r2/lib/history_backup_targets.mjs";
  console.log(configuredHistoryDropboxRoot());
')
rclone cat "$dropbox_remote/history/v3/observations/_manifests/manifest.json" > "$WORK/mirror-root-before.json"
rclone cat "$dropbox_remote/history/_index_v3/observations_timeseries_latest.json" > "$WORK/mirror-latest-before.json"
rclone cat "$dropbox_remote/_ops/checkpoints/r2_history_backup_state_v2/observation_generation=v3/root.json" > "$WORK/mirror-checkpoint-before.json"
test "$(shasum -a 256 "$WORK/mirror-root-before.json" | awk '{print $1}')" = \
  "$(jq -er '.report.predecessor.canonical_root.sha256' "$WORK/plan/plan.json")"
test "$(shasum -a 256 "$WORK/mirror-latest-before.json" | awk '{print $1}')" = \
  "$(jq -er '.report.predecessor.latest_global.sha256' "$WORK/plan/plan.json")"
jq -e --arg root "$(jq -er .content_hash "$WORK/mirror-root-before.json")" \
  --arg latest "$(jq -er '.report.predecessor.latest_global.sha256' "$WORK/plan/plan.json")" '
  (.observations.processed_source_root_hash == $root) and
  (.global_units.observations_timeseries_latest.processed_source_sha256 == $latest) and
  .global_units.observations_timeseries_latest.verified
' "$WORK/mirror-checkpoint-before.json"
```

Review exact keys, sibling preservation, archive proof and the existing execution prerequisites. Once the operator has confirmed the predecessor checkpoint and viable mirror cleanup procedure, use the reviewed digest and explicit acceptance approval reference for the single supervised R2 APPLY. Keep writer exclusion through independent VERIFY and backup convergence. Save phase request totals for review and confirm the trial reads only its selected paths and required parent manifests. A real failed execution follows the recovery table. Isolated fixtures supply interruption evidence for acceptance.

```sh
node "$tool" apply --plan "$WORK/plan/plan.json" --approved-sha256 "$REVIEWED_SHA256" \
  --execution-approval "$ACCEPTANCE_APPROVAL_REF" --journal-dir "$JOURNAL_DIR"
node "$tool" verify --plan "$WORK/plan/plan.json" --approved-sha256 "$REVIEWED_SHA256" \
  --output-dir "$WORK/verify"

node "$tool" plan --connector-id "$connector" --start-day "$day" --end-day "$day" \
  --pollutants "$pollutant" --archive-root "$ARCHIVE_ROOT" --output-dir "$WORK/repeat-plan" \
  --reason 'Verify absence after approved TEST retirement'
jq -e '.report | (.blockers | length == 0) and (.intended_puts | length == 0) and (.intended_deletes | length == 0)' \
  "$WORK/repeat-plan/plan.json"
```

### Exact mirror cleanup and backup

Use the completed R2 APPLY journal and the independent successful R2 VERIFY report produced above. Prepare `QUARANTINE_DIR` outside the normal mirror and the separate archive. Confirm that it is independently durable. The mirror PLAN authenticates the completed journal, independent VERIFY, current scoped R2 closure and Dropbox checkpoint. It lists the selected connector or pollutant paths for retained days and enumerates fully retired units. It checks retained affected parents by exact key and records exact DELETE keys. Keep the normal backup disabled during this phase. Review `deletes`, `deferred`, `units` and preservation evidence, then separately approve the mirror digest and execution reference.

```sh
mirror_tool=scripts/operations/uk_aq_converge_retirement_mirror.mjs
node "$mirror_tool" plan --retirement-journal "$R2_JOURNAL" --retirement-sha256 "$REVIEWED_SHA256" \
  --retirement-verify "$R2_VERIFY_REPORT" --quarantine-dir "$QUARANTINE_DIR" --output-dir "$WORK/mirror-plan"
node "$mirror_tool" apply --plan "$WORK/mirror-plan/mirror-plan.json" --approved-sha256 "$APPROVED_MIRROR_SHA" \
  --retirement-verify "$R2_VERIFY_REPORT" --execution-approval "$MIRROR_APPROVAL_REF" --journal-dir "$JOURNAL_DIR"
```

The mirror adapter uses the configured Dropbox rclone target and the original global operation lock. It binds exact Dropbox content hash, size and observed modification identity per key. It corroborates original archive files by SHA-256 and Dropbox content hash, and stores exact missing preservation bytes in separately named quarantine paths before removal. For retained days it removes obsolete connector or pollutant pointers. The existing guarded changed-day prune handles the approved archived stale Parquet after the current retained parent manifests are copied. For absent days and empty ancestors it removes each explicitly preserved key under the approved schedule. Unknown objects and conflicting archive evidence block the plan. A partially completed cleanup keeps its journal. After settling failed or uncertain requests, generate a new PLAN with `--settlement-evidence "$SETTLEMENT_REF"`, review the remaining exact keys with the original journal and approve that new digest. Save the completed journal reported by APPLY as `MIRROR_JOURNAL`.

For a tracked strict trial, verify the clean scoped successor with the independent VERIFY report and `node "$state" status`. On an initially untracked target, keep the control absent through mirror VERIFY so it can authenticate the original retirement result.

Run the existing locked inventory and backup pipeline once from the reviewed TEST checkout, using the completed mirror journal as explicit authority for checkpoint membership changes. Use the normal TEST rclone configuration and pack mode. The backup checks the current R2 root/latest and source inventory, verifies the retired destination keys remain absent and rechecks preservation of deferred Parquet. The checkpoint owner updates retired day membership after normal current-unit verification and removes absent month and year pointers. The canonical root and checkpoint publish last. Changes to fully retired month records leave no day-copy proof behind. Ordinary scheduled backup and forced-prune commands do not receive this retirement authority.

```sh
r2_remote=$(node --input-type=module -e '
  import { HISTORY_R2_REMOTE, resolveHistoryBackupR2 } from "./scripts/backup_r2/lib/history_backup_targets.mjs";
  console.log(`${HISTORY_R2_REMOTE}:${resolveHistoryBackupR2().bucket}`);
')
dropbox_remote=$(node --input-type=module -e '
  import { configuredHistoryDropboxRoot } from "./scripts/backup_r2/lib/history_backup_targets.mjs";
  console.log(configuredHistoryDropboxRoot());
')
node scripts/operations/uk_aq_with_observations_global_operation_lock.mjs \
  --owner r2_history_dropbox_backup --run-id "retirement-mirror-$(date -u +%Y%m%dT%H%M%SZ)" -- \
  node scripts/backup_r2/uk_aq_run_locked_history_backup.mjs \
  --source-root "$r2_remote" --dest-root "$dropbox_remote" \
  --timeseries-binding-backup-mode pack --allow-experimental-pack-only --max-days-per-run 0 \
  --inventory-report-out "$WORK/mirror-inventory.json" --backup-report-out "$WORK/mirror-backup.json" \
  --pack-publisher-report-out "$WORK/mirror-pack.json" \
  --retirement-mirror-journal "$MIRROR_JOURNAL" --retirement-mirror-sha256 "$APPROVED_MIRROR_SHA"

expected_root=$(jq -er '.report.expected.root_content_hash' "$WORK/plan/plan.json")
expected_latest=$(jq -er '.report.expected.latest_sha256' "$WORK/plan/plan.json")
jq -e --arg root "$expected_root" --arg latest "$expected_latest" --arg approval "$APPROVED_MIRROR_SHA" '
  .ok and .complete and (.observations.source_root_hash == $root) and
  (.observations.processed_source_root_hash == $root) and
  (.latest_timeseries.processed_source_identity.sha256 == $latest) and
  .latest_timeseries.processed_source_identity.verified and (.retirement_checkpoint.approved_sha256 == $approval)
' "$WORK/mirror-backup.json"
node "$mirror_tool" verify --plan "$WORK/mirror-plan/mirror-plan.json" --approved-sha256 "$APPROVED_MIRROR_SHA" \
  --output-dir "$WORK/mirror-verify"
shasum -a 256 -c "$WORK/preservation.sha256"
```

For initial untracked strict retirement, obtain a separate reviewed full-generation baseline after convergence and before resuming writers. Keep the maintenance hold while running the existing publication-management commands.

```sh
node "$state" plan-baseline --settlement-evidence "$REVIEWED_MAINTENANCE_REF" > "$WORK/baseline.json"
jq -e '.closure_coverage == "generation" and (.verified_affected_closures == .verified_canonical_scopes)' \
  "$WORK/baseline.json"
node "$state" accept-baseline --approved-sha256 "$REVIEWED_BASELINE_SHA" \
  --settlement-evidence "$REVIEWED_MAINTENANCE_REF"
```

Coordinate tracking enablement for participating writers before resumption. Wait for any local mirror consumer to materialise the verified checkpoint, then confirm direct reader behaviour and evidence of preserved siblings, Core, binding objects and packs, and observation-run metadata. Resume only the routes active before the approved window, using `gh workflow enable "$workflow" -R "$repo"` for any temporarily fenced hosted routes and releasing the existing local, GCP and scheduler holds. Any future incremental-mode transition has separate authority.

If normal backup fails, keep exclusion and compare the original and current checkpoint, mirror journal and backup diagnostics. The same completed mirror receipt can be supplied to a reviewed normal backup retry while the R2 identities still match. Mirror DELETE execution uses a fresh approved PLAN after partial or uncertain cleanup. Unknown source drift, a nonmatching previously accepted Dropbox root, unsupported key formats and a pre-existing malformed checkpoint need separate reconciliation.

## Subsequent LIVE procedure

After TEST acceptance, review a dependency-closed promotion of the R2 and mirror retirement tools and the backup checkpoint integration under a separate LIVE authorisation. Confirm the deployed writer inventory, current shared configuration, readers and exclusion on the future execution host. Reuse the same implementation with the independently selected LIVE profile. During the separately approved LIVE window, keep Sensor.Community connector 7 ingestion suspended and preserve its original Integrity sources, Core identities and timeseries bindings. Run a fresh all-dates, all-pollutants PLAN. The earlier counts of 126,223 archived Parquet files, 2,397 metadata files and 576 days, and 82,084 previously observed missing Parquet paths across 347 days in 2025, are review context. Use current inventory and archive proof for the actual digest. After separately approved APPLY, complete independent scoped VERIFY and normal backup convergence before lifting exclusion. An initially untracked generation also requires separate accepted strict baseline evidence.

## Local structural checks

```sh
node --check scripts/operations/uk_aq_retire_connector_observation_history.mjs
node --check scripts/operations/lib/uk_aq_connector_history_retirement.mjs
node --check workers/shared/r2_sigv4.mjs
node --test tests/uk_aq_connector_history_retirement.test.mjs
node --test --test-name-pattern='selected.scope' \
  tests/uk_aq_observation_history_operational_writer_v3.test.mjs \
  tests/uk_aq_observation_history_steady_state_writer_v3.test.mjs
```

For recovery-only changes, use the focused selection:

```sh
node --test --test-name-pattern='recovery|physical cleanup|strict baseline compatibility' \
  tests/uk_aq_connector_history_retirement.test.mjs
```

For mirror convergence, use the populated mirror fixtures and the existing ordinary backup and forced-prune regression checks:

```sh
node --test --test-name-pattern='mirror convergence' tests/uk_aq_connector_history_retirement.test.mjs
node --test tests/hierarchical_backup_v2.test.mjs
node --test --test-name-pattern='manifest.guided prune|manifest.backed|ordinary destination.only|forced prune' \
  tests/uk_aq_r2_history_backup_inventory.test.mjs
```

The recovery fixtures finish partial ancestor cleanup and missing-latest publication in both strict modes, test both outcomes of an uncertain clean transition, and reject unexplained or changed keys. The retirement tests use the production APPLY adapter with an isolated object transport and local archive and journal files. They exercise complete and partial scope selection, absent ancestors, missing selected files and indexes, orphans, membership discrepancies, preserved siblings, blocked formats, stale approval, strict admissions, lock loss, publication failures, partial cleanup and the existing full strict baseline verifier. Real R2 performance, PostgreSQL lock continuity and backup convergence require operational acceptance.
