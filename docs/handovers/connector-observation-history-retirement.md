# Connector observation history retirement

The TEST Ops tool implements PLAN, APPLY and independent VERIFY for operator-directed retirement of a connector's processed v3 observations. The [approved 12 December 2026 retirement amendment](https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/e5036ab987f93adb1ef310a53e74c7402b4eacfc/system_docs/r2_history/observation_selected_scope_removal_contract.md#operator-directed-historical-retirement-approved-12-december-2026) governs the operation. Implementation and isolated structural validation are authorised. An operational TEST trial and any subsequent LIVE promotion and execution require separate approval.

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

Use the newly generated schema-2 plan. The earlier read-only plan format lacks admission and schedule evidence required by APPLY. PLAN and VERIFY read the configured origin under the shared lock. APPLY uses the same lock and the shared R2 transport. The command prints the evidence path, result and diagnostics. PLAN reports blockers in the reviewed artifact. APPLY rejects either blockers or a changed plan before it can mutate. VERIFY returns nonzero when logical absence, physical absence, protected copies or publication control cannot be established.

## What the tool verifies and changes

The planner follows authenticated root, year, month, day, connector and pollutant references and reconciles the exact latest registry and paginated physical inventory. An orphan connector manifest is a connector-level cleanup entry. Its authenticated pollutant child references contribute only exact pollutant scopes. The planner records selected canonical/latest membership discrepancies and removes the independently authenticated membership from each view. A disagreement in retained membership or required committed manifest authority blocks execution. Missing selected Parquet and derived index keys are findings. Extant orphaned canonical content still needs preservation evidence.

Point `--archive-root` at a downloaded local tree containing `day_utc=…/connector_id=…/pollutant_code=…` directly or under `observations`, `history/v3/observations` or `history/v2/observations`. The planner requires a single layout, streams archive SHA-256 and corroborates extant origin identity with the manifest, ETag and exact reads as applicable. For selected missing Parquet it checks available canonical hashes and archive manifest corroboration. Derived indexes can be reconstructed and are outside the preservation archive requirement. Missing or contradictory preservation evidence blocks APPLY. Keep the dedicated archive separate from the normal mirror.

The approved plan freezes selected scopes, exact mutations, predecessor pins, expected final identities, affected parents, archive evidence, protected inventory and the writer Git revision plus tracked runtime worktree fingerprint. APPLY independently reconstructs the entire plan under the original PostgreSQL session and compares its SHA-256. The plan stores one global latest change for the complete selection when needed. A fresh already-absent plan is a verified no-op. An old plan becomes stale after its predecessor changes.

The retirement adapter reuses the shared generation and R2 configuration, SigV4 transport, observations global lock, canonical connector/day and aggregate builders and validators, exact-v3 latest update, catalogue/index checks and v3 publication-state protocol. It uses those pieces directly because retirement needs absent-day publication and keeps physical cleanup inside the original operation. It publishes changed retained connector, day, month, year, root and latest manifests in that order. Existing pointers are conditionally overwritten against their strong predecessor ETags, with exact readback. Omit a connector with no remaining pollutant, a day with no remaining connector and newly empty month/year references. Empty observation generations remain unsupported.

APPLY checks the final canonical hierarchy and latest registry in both directions before physical cleanup. It verifies affected parent counts and hashes, absence of selected references, and preservation of unrelated inventory, including scoped indexes, Core, bindings and packs. It checks the exact approved DELETE list against final canonical authority and the shared key classifier. It rechecks each scheduled object's listed identity by HEAD, and rereads canonical ancestors whose contents determine their cleanup. It deletes obsolete year, month, day and connector pointers first, then selected scoped index metadata and children, pollutant manifests and Parquet. Batches are capped at 100 keys, with eight concurrent HEAD probes. Each batch stays within one dependency level. R2 responses must account for every key, and fresh HEAD checks must establish physical absence. A final inventory checks protected and changed object identities before closure. VERIFY independently repeats the final graph, inventory and control checks in a separate read-only operation.

Diagnostics include paginated LIST attempts and validated pages, GET requests and downloaded bytes, HEAD calls, conditional PUTs, DELETE requests and keys, archive files and bytes hashed, planning/publication/cleanup/verification times, total global-lock duration and process peak RSS. Timings and counters sit outside the approved digest. The same diagnostics are returned for APPLY and VERIFY as applicable.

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
| Cleanup complete, final closure uncertain | Original independent VERIFY proves the result with absent control. Continue to the existing strict baseline lifecycle. | Poll `status` after settlement. If the exact expected clean control landed, original independent VERIFY is sufficient. If the original control remains dirty and the verified final graph and inventory match, a recovery PLAN with zero data mutations can finish shared control. |

To review a recovery after the original canonical hierarchy reached its approved final state, use the journal from the interrupted invocation and the digest that invocation used. The recovery PLAN binds the actual journal hash, original digest, settlement reference, freshly observed predecessor and remaining schedule. It reauthenticates the archive and retained inventory. It admits an obsolete year, month or day pointer only when the original approved DELETE schedule contains the very same object, the verified final graph deauthorises it and its origin identity still matches. A normal PLAN continues to block unexplained orphan day manifests. Previously verified deletions that reappear and unexpected objects or drift require separate review. Use the newest failed recovery journal and its own reviewed digest if the recovery itself entered dirty control and then failed.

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

Current retained scopes must use the supported schema-1 exact/aligned format. Revisioned or immutable index keys block mutation in either admission mode. Unknown selected key layouts, uncommitted day manifests within the selected dates, ambiguous orphan connector scope and an entirely empty final generation require review. When a missing derived manifest and physical listing both omit a former child key, the tool cannot enumerate that historical key. Independent VERIFY fingerprints the protected key, ETag, size and modification time rather than reconstructing every retained Parquet closure. Run the shared full strict verifier before release. The reported inventory is scoped to the observation generation, its indexes and related protected namespaces.

## Separately authorised TEST acceptance

Use one AURN pollutant for connector `1` on `2026-11-27` UTC. AURN data for that date was authenticated in the accepted TEST Prune trial. Select the smallest non-empty pollutant by bytes from the materialised TEST mirror and confirm the exact candidate against the fresh origin PLAN. Require at least one retained pollutant for the same connector/day. If the day or scope no longer meets those checks, review another single-day, single-pollutant candidate before proceeding. [TEST trial evidence](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/48805908460)

Run the commands in the TEST Ops checkout with the selected TEST profile loaded. Use a durable work directory, a new independently synchronised preservation directory outside the normal backup mirror, and the normal session-preserving PostgreSQL route. Set `WORK`, `MIRROR_OBSERVATIONS` and `ARCHIVE_ROOT` to those paths. Review archive durability and the intended direct-key reader handling in the operator's maintenance record. PLAN provides the current origin/archived byte comparison, so recheck the candidate if the mirror checkpoint is stale.

**Acceptance gate:** Keep the proposed APPLY pending until the operator has approved a narrow procedure for the normal Dropbox mirror. For a previously backed-up pollutant, the normal changed-day copy updates retained parents but leaves the old destination pollutant manifest. `pruneStaleParquetForUnit` then finds the old manifest referencing the retired Parquet and fails with `MANIFEST_BACKED_DESTINATION_DIVERGENCE`. The changed-day copy cannot verify or advance its processed state. It will fail the same way on repeat while the stale reference remains. A wholly absent source day may fall outside normal changed-day discovery entirely. The current approved retirement and backup contracts do not supply a mirror reconciliation procedure for those keys.

For this retained-day pilot, the missing authority is an independently reviewed, exact-key mirror reconciliation after successful R2 VERIFY and before normal backup. It must pin the normal mirror target and exact obsolete destination manifest, prove the selected Parquet is preserved independently and excluded from the final R2 graph and the resulting mirror graph, and authorise quarantine or removal of that stale manifest under exclusion. Keep mirror readers excluded while its old parent still references the retired object. The normal changed-day backup can then copy the new retained parents, run its existing guarded Parquet prune and complete the checkpoint. Keep backup controls, protected objects and the independent archive intact. Broader absent-day and empty-ancestor mirror convergence needs its own explicit scope. The commands below prepare the pilot and describe the remainder contingent on that authority.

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

Review exact keys, sibling preservation, archive proof and the existing execution prerequisites. Once the mirror reconciliation authority and its rollback evidence are approved, use the reviewed digest and explicit acceptance approval reference for the single supervised APPLY. Keep writer exclusion through independent VERIFY, strict baseline verification and backup convergence. A real failed execution follows the recovery table. Isolated fixtures supply interruption evidence for acceptance.

```sh
node "$tool" apply --plan "$WORK/plan/plan.json" --approved-sha256 "$REVIEWED_SHA256" \
  --execution-approval "$ACCEPTANCE_APPROVAL_REF" --journal-dir "$JOURNAL_DIR"
node "$tool" verify --plan "$WORK/plan/plan.json" --approved-sha256 "$REVIEWED_SHA256" \
  --output-dir "$WORK/verify"

node "$state" plan-baseline --settlement-evidence "$REVIEWED_MAINTENANCE_REF" > "$WORK/baseline.json"
jq -e '.closure_coverage == "generation" and (.verified_affected_closures == .verified_canonical_scopes)' \
  "$WORK/baseline.json"

node "$tool" plan --connector-id "$connector" --start-day "$day" --end-day "$day" \
  --pollutants "$pollutant" --archive-root "$ARCHIVE_ROOT" --output-dir "$WORK/repeat-plan" \
  --reason 'Verify absence after approved TEST retirement'
jq -e '.report | (.blockers | length == 0) and (.intended_puts | length == 0) and (.intended_deletes | length == 0)' \
  "$WORK/repeat-plan/plan.json"
```

On an initially untracked target, separately approve and run `node "$state" accept-baseline --approved-sha256 "$REVIEWED_BASELINE_SHA" --settlement-evidence "$REVIEWED_MAINTENANCE_REF"` and coordinate tracking enablement for participating writers before they resume. A tracked strict trial uses the existing clean control and the read-only full strict proof. Verify the expected clean strict state with `node "$state" status` before proceeding.

After the separately authorised mirror reconciliation, enable the normal backup workflow for the single supervised dispatch if it was fenced and keep scheduler dispatch and competing writers held. Confirm the accepted TEST workflow revision. Correlate the normal run and watch it complete.

```sh
# If the backup workflow was temporarily fenced, enable for this approved run.
# gh workflow enable "$backup" -R "$repo"
test "$(gh api "repos/$repo/commits/main" --jq .sha)" = "$APPROVED_BACKUP_SHA"
backup_ref="retirement-test-$(date -u +%Y%m%dT%H%M%SZ)"
gh workflow run "$backup" -R "$repo" --ref main -f caller_run_id="$backup_ref"
gh run list -R "$repo" --workflow "$backup" --event workflow_dispatch --json databaseId,displayTitle \
  | jq -r --arg ref "$backup_ref" '.[] | select(.displayTitle | contains($ref)) | .databaseId'
# Use the correlated run ID from the preceding output.
gh run watch "$BACKUP_RUN_ID" -R "$repo" --exit-status
gh run view "$BACKUP_RUN_ID" -R "$repo" --json conclusion,headSha,displayTitle

gh run download "$BACKUP_RUN_ID" -R "$repo" -n uk-aq-r2-history-dropbox-backup-report -D "$WORK/backup-report"
expected_root=$(jq -er '.report.expected.root_content_hash' "$WORK/plan/plan.json")
expected_latest=$(jq -er '.report.expected.latest_sha256' "$WORK/plan/plan.json")
jq -e --arg root "$expected_root" --arg latest "$expected_latest" '
  .ok and .complete and (.observations.processed_source_root_hash == $root) and
  (.latest_timeseries.processed_source_identity.sha256 == $latest) and
  .latest_timeseries.processed_source_identity.verified
' "$WORK/backup-report/r2_history_dropbox_backup_report.json"

test ! -e "$source_dir/pollutant_code=$pollutant/manifest.json"
if test -d "$source_dir/pollutant_code=$pollutant"; then
  test -z "$(find "$source_dir/pollutant_code=$pollutant" -name '*.parquet' -print -quit)"
fi
jq -e --arg code "$pollutant" '.pollutant_manifests | length > 0 and all(.[]; .pollutant_code != $code)' \
  "$source_dir/manifest.json"
shasum -a 256 -c "$WORK/preservation.sha256"
```

Wait for the local mirror to materialise the completed backup before checking its files. Confirm the retained sibling identities against the pre-operation evidence. Verify direct reader behaviour. After operator acceptance, release the existing scheduler and local/GCP holds and restore only workflow routes that were active before the window, using `gh workflow enable "$workflow" -R "$repo"` for each temporarily fenced hosted route. Continue in strict mode until any separately authorised incremental reactivation.

## Subsequent LIVE procedure

After TEST acceptance, review a dependency-closed promotion of the CLI, retirement library and shared transport support under a separate LIVE authorisation. Confirm the deployed writer inventory, current shared configuration, readers and exclusion on the future execution host. Reuse the same implementation with the independently selected LIVE profile. During the separately approved LIVE window, keep Sensor.Community connector 7 ingestion suspended and preserve its original Integrity sources, Core identities and timeseries bindings. Run a fresh all-dates, all-pollutants PLAN. The earlier counts of 126,223 archived Parquet files, 2,397 metadata files and 576 days, and 82,084 previously observed missing Parquet paths across 347 days in 2025, are review context. Use current inventory and archive proof for the actual digest. After separately approved APPLY, repeat independent VERIFY, full strict baseline validation and normal backup convergence before lifting exclusion.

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

The recovery fixtures finish partial ancestor cleanup and missing-latest publication in both strict modes, test both outcomes of an uncertain clean transition, and reject unexplained or changed keys. The retirement tests use the production APPLY adapter with an isolated object transport and local archive and journal files. They exercise complete and partial scope selection, absent ancestors, missing selected files and indexes, orphans, membership discrepancies, preserved siblings, blocked formats, stale approval, strict admissions, lock loss, publication failures, partial cleanup and the existing full strict baseline verifier. Real R2 performance, PostgreSQL lock continuity and backup convergence require operational acceptance.
