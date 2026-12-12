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

After partial or uncertain execution, keep maintenance exclusion in effect. The last journal stage identifies the operation boundary. Per-key outcomes record verified completion, explicit failures and uncertainty. Inspect origin under the supported maintenance and settlement procedure before taking another mutation decision. Tracked failures prior to verified finish leave dirty authority, or a control transition whose outcome must be established from origin. A timeout or terminated process cannot establish remote settlement. For tracked recovery, use the [shared publication-state handover](observation-history-v3-publication.md) and its reviewed `plan-recovery`/`accept-recovery` or baseline pathway as applicable. For untracked recovery, retain the external journal and resolve any outstanding writes or incomplete authority before a new approval. Any restoration requires separately approved recovery from preserved canonical sources and rebuilt derived indexes. Restoring old shared parents, latest or control from the journal can reintroduce inconsistent authority.

## Limits

Current retained scopes must use the supported schema-1 exact/aligned format. Revisioned or immutable index keys block mutation in either admission mode. Unknown selected key layouts, uncommitted day manifests within the selected dates, ambiguous orphan connector scope and an entirely empty final generation require review. When a missing derived manifest and physical listing both omit a former child key, the tool cannot enumerate that historical key. Independent VERIFY fingerprints the protected key, ETag, size and modification time rather than reconstructing every retained Parquet closure. Run the shared full strict verifier before release. The reported inventory is scoped to the observation generation, its indexes and related protected namespaces.

## Separately authorised TEST acceptance

1. Select a representative authorised TEST retirement or isolated restored target. Confirm the profile, archive durability and operator maintenance window. Pause and drain competing writers and normal Dropbox backup using existing controls. Cover legacy and direct mutation paths and coordinate direct-key readers. Keep manufactured corruption out of actual TEST history.
2. Inspect control with `node scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs status`. If tracked incremental, use the separately approved `strict --approved-sha256 "$CONTROL_SHA"` command through that tool before PLAN. Leave the tracking setting as required by the selected admission path.
3. Run PLAN. Review exact keys, siblings, missing objects, archive evidence, request/byte counts and the digest. Obtain separate execution approval, then run APPLY once and independent VERIFY while exclusion holds. Confirm successful lock acquisition/release, exact latest, no outstanding keys, unchanged siblings and expected strict control. Generate a fresh read-only repeat PLAN and confirm its empty schedule. Review isolated failure and recovery evidence before operational release.
4. Run the existing full strict baseline proof using `node scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs plan-baseline --settlement-evidence "$REVIEWED_SETTLEMENT_REF"` under exclusion. For initial untracked operation, separately approve `accept-baseline --approved-sha256 "$REVIEWED_BASELINE_SHA" --settlement-evidence "$REVIEWED_SETTLEMENT_REF"` and coordinate tracking enablement on participating writers before they resume. For already tracked strict operation, review the clean control and strict proof.
5. Authorise one normal TEST backup run while other writers remain excluded. On the accepted TEST revision the workflow is `gh workflow run uk_aq_r2_history_dropbox_backup.yml --repo TEST-uk-aq/uk-aq-ops --ref main`. Verify the resulting checkpoint and mirror converge to the retired generation, the separate archive stays intact and direct readers see the agreed result. Release exclusion after acceptance. Treat later incremental reactivation as a separate decision.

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

The retirement tests use the production APPLY adapter with an isolated object transport and local archive and journal files. They exercise complete and partial scope selection, absent ancestors, missing selected files and indexes, orphans, membership discrepancies, preserved siblings, blocked formats, stale approval, strict admissions, lock loss, publication failures, partial cleanup and the existing full strict baseline verifier. Real R2 performance, PostgreSQL lock continuity and backup convergence require operational acceptance.
