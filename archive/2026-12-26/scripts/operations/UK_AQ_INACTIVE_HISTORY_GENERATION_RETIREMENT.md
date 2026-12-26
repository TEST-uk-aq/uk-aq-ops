# Retire the inactive v2 history generation

Run from TEST Ops with Node.js 22.13 or newer and the repository dependencies installed. Use the established TEST operator environment with its normal v3 selector, R2 history bucket settings, session-preserving PostgreSQL URL, normal Dropbox backup roots and existing Dropbox app credentials. Review those resolved targets in the plan. Keep the work directory on durable private local storage outside every target and preservation archive. Keep the original plan directory, schedules, journals and all invocation directories together. An invocation creates a fresh directory under `runs/`.

## Evidence for PLAN

Use a JSON file with version `1`, the reviewing `operator`, an `artifacts` array, an `admission` object and a `rules` array. Each artifact has an `id`, a human `reference`, an absolute canonical local `file` and its lowercase `sha256`. Use the actual authenticated migration, deployment, normal backup, archive verification, and operator decision records where they establish coverage. For a remote independent archive, supply its verified archive receipt or manifest with its durable location, scope, verification result and identity. Reconfirm the archive remains durable at execution. The tool hashes the supplied artifacts in each invocation and checks current retained v3 authority under the writer lock. The operator reviews what those artifacts prove.

Admission findings each contain a `reference` and a nonempty array of supporting `artifacts` by ID.

| Admission finding | Required evidence |
| --- | --- |
| `v3_runtime_and_v2_routes_excluded` | Review of actual v3 reader, writer, backup and restore routes and effective exclusion of v2 schedules, migration, restore, rollback, maintenance and direct storage mutations. |
| `v3_cutover_accepted` | Accepted cut-over record with the v3 identity and authenticated migration coverage. |
| `complete_v3_dropbox_backup_verified` | Normal verified complete v3 backup evidence including Core, binding transport, run manifests and observations. A normal v3 writer can advance R2 after the verified backup. |
| `v2_rollback_closed_and_loss_accepted` | Separate operator decision to close the old complete rollback guarantee and accept loss of the remaining v2 copies. Also provide `closed: true`, `closed_at_utc`, `accepted_v3_identity` and `first_v3_backup_identity`. |
| `in_flight_v2_settled_or_isolated` | Evidence that old requests have settled or are effectively isolated. |
| `other_maintenance_resolved` | Existing connector retirement and unresolved active-generation maintenance are complete. |
| `legacy_packs_unreferenced_by_retained_authority` | Required for the optional pack stage. Review retained pack roots and other retained authorities for references to legacy objects. |

Each selected object needs a preservation rule. Choose `store` as `r2`, `dropbox` or `both`. Choose `namespace` as `history`, `index`, `backup_state` or `binding_packs`. Specify an exact `key` or slash-terminated `prefix`. Keys in the Dropbox schedule use the provider's case-insensitive `path_lower`. The rule also requires a unique `id`, `class`, `reference` and `artifacts` list. Exact rules take precedence over prefix rules, and narrower matching prefixes take precedence over broader ones.

The classes are `observations`, `core`, `operation_evidence`, `binding_metadata`, `backup_inventory`, `derived_index`, `backup_state`, `legacy_pack`, `marker` and `unknown`. For example, a verified migration and normal v3 backup could support an `observations` rule under `history/v2/observations/`. Its scope must cover the actual scheduled keys, including objects found on only one target. For intentionally retired observations or other unique data, provide exact independent archive evidence or a separate disposal approval.

A preservation rule can take this form. Substitute actual reviewed scope and evidence.

```json
{
  "id": "covered-canonical-observations",
  "store": "both",
  "namespace": "history",
  "class": "observations",
  "prefix": "history/v2/observations/",
  "disposition": "preserved",
  "retained_in": "accepted_v3",
  "reference": "Review record matching the covered v2 observations to retained v3 and its verified backup",
  "artifacts": ["migration-coverage", "verified-v3-backup"]
}
```

Use `retained_in: "independent_archive"` for verified independent preservation. Use `disposition: "disposal_authorised"` with a distinct `disposal_approval` reference for irreversible disposal of unique data. Use `reconstructable` for established derived objects or markers, and `obsolete` for established obsolete derived material, checkpoint state or backup inventory. Assign exact keys and an `ownership_reference` to unexpected objects and R2 prefix markers. A legacy pack or marker under the shared pack parent that lacks a matching authenticated pack-root reference needs exact per-target ownership evidence with `identity_sha256` (SHA-256 of the row's compact JSON `identity`) and an `ownership_reference`. For example, extract the digest from a blocked plan's schedule with:

```bash
jq -c --arg key "$legacy_key" 'select(.key == $key) | .identity' "$schedule" \
  | node --input-type=module -e 'import { readFileSync } from "node:fs"; import { createHash } from "node:crypto"; console.log(createHash("sha256").update(readFileSync(0, "utf8").trimEnd()).digest("hex"));'
```

Use `--backup-state` to select the generation-qualified v2 checkpoint tree, including any v2-only prune-audit objects inside it. The shared unqualified prune-audit path is used by normal backup and stays outside the schedule. Unqualified historical state and other ambiguous or shared paths stay outside this operation. Use `--legacy-binding-packs` to include legacy pack objects; generation-qualified pack subtrees, including the complete active v3 subtree, are excluded. Keep all archives outside the selected deletion targets. Dropbox's deleted-file recovery period carries no preservation authority.

Review each R2 marker by its exact key. For example, `history/v2` and `history/v2/` are different keys and require separate marker rules when both exist. A marker at the optional shared binding pack boundary still requires exact per-target ownership evidence.

## Review, apply and verify

The command prints a compact JSON result on stdout and reports progress and the run directory on stderr. Use the paths emitted by the command. An inventory with unresolved ownership or preservation returns exit status 2 and retains its candidate schedules. Resolve the findings and issue a fresh PLAN.

```bash
retire='scripts/operations/uk_aq_retire_inactive_history_generation.mjs'
work='/absolute/private/local/retirement-work'
evidence='/absolute/private/local/reviewed-admission.json'

node "$retire" plan --work-dir "$work" --evidence "$evidence" \
  --reason 'Retire the complete inactive v2 TEST generation'
# Add --backup-state and/or --legacy-binding-packs only for reviewed optional cleanup.
jq '{approval, approved_sha256, summaries, active_authority}' "$plan"

# Set plan and plan_sha from the reviewed PLAN, then obtain a separate execution approval.
node "$retire" apply --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" \
  --stage r2 --execution-approval "$r2_execution_reference"
node "$retire" verify --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" --stage r2

# Set r2_verify and r2_verify_sha from that independent VERIFY.
node "$retire" apply --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" \
  --stage dropbox --r2-verify "$r2_verify" --r2-verify-sha256 "$r2_verify_sha" \
  --execution-approval "$dropbox_execution_reference"
node "$retire" verify --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" \
  --stage dropbox --r2-verify "$r2_verify" --r2-verify-sha256 "$r2_verify_sha"
```

Each execution reference confirms the reviewed digest and target, current admission, durable preservation and exclusion of legacy operations. Review counts and bytes by namespace and object class in the plan, and retain both exact JSONL schedules and `dropbox-retained-directories.jsonl` locally. With an empty file/object schedule, proceed directly to independent VERIFY. A completely absent selection produces `verified_no_op` and needs no APPLY in either target.

R2 uses strictly validated LIST pages of up to 1,000 objects and one multi-object delete per batch of up to 1,000 exact keys. Each batch requires full per-key acknowledgement. Each inventory combines the slash-delimited LIST with one exact HEAD for the bare key of each selected namespace. The same inventory runs before mutation, during recovery, after deletion and during independent VERIFY.

Dropbox uses the existing backup OAuth configuration with paginated inventory and exact revision-guarded file batches of up to 1,000 paths. The plan digest binds the separate directory inventory and records `directory_cleanup.mutation_authorised: false`. Dropbox folder deletion is recursive and rclone's Dropbox backend checks emptiness in a separate request before calling it. The tool leaves directories intact. The manifest lists observed paths and IDs, including dedicated v2 namespace roots, and excludes the shared pack parent and protected generation-qualified subtrees. APPLY and independent VERIFY write fresh directory manifests. When directories remain, the Dropbox statuses are `applied_with_retained_directories` and `verified_with_retained_directories`.

SQLite spools inventories to disk and streams schedules and journal replay. Reserve space for the original and recovery schedules, directory inventories, journal and scratch inventories. Retain failure scratch data for diagnosis.

## Recover an interrupted stage

Keep legacy v2 routes excluded and retain the approval, journal and attempt evidence. Use the same code revision and configured targets. Normal v3 operations can run between invocations.

```bash
# Use stage_args=(--stage r2) for R2.
stage_args=(--stage dropbox --r2-verify "$r2_verify" --r2-verify-sha256 "$r2_verify_sha")
node "$retire" recover-plan --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" "${stage_args[@]}"
# After reviewing the new exact remaining schedule, set recovery_plan and recovery_sha.
node "$retire" recover-apply --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" \
  "${stage_args[@]}" --recovery-plan "$recovery_plan" --recovery-approved-sha256 "$recovery_sha" \
  --execution-approval "$recovery_execution_reference"
node "$retire" verify --work-dir "$work" --plan "$plan" --approved-sha256 "$plan_sha" "${stage_args[@]}"
```

Recovery checks a recorded Dropbox job with the provider before deciding what remains. If there is an unacknowledged request without a usable provider result, obtain evidence that it has settled or is effectively isolated. Pass `--settlement-evidence FILE` to `recover-plan`. Use JSON with `version: 1`, `original_approved_sha256`, `stage`, `journal_sha256`, `settled: true`, `reference` and `finding`. Include `dropbox_job_id` if the journal recorded one and the provider now reports terminal failure or no longer recognises it. A still-running job must settle. The recovery plan binds the exact settlement record and remaining inventory. Changed or new objects, a reappearing confirmed deletion, incomplete listings, and unresolved requests stop the stage. Review those findings and retain the original operation evidence before any revised approval. Recovering never recreates v2; if recovery of production history is required, use the v3 recovery procedure and the verified independent archives.

## Real TEST acceptance

Separately authorise each execution stage after reviewing actual TEST evidence and full schedules. Verify complete R2 absence before Dropbox APPLY, then independently verify both targets. Check the retained active root/latest/control and checkpoint/pack receipts, actual access to the independent archives, and the expected optional exclusions. Exercise normal TEST historical reads, Prune and a complete normal v3 Dropbox backup after retirement under their usual operating instructions. Record scope counts, request counts, timings, the final receipts and any unexercised recovery paths. Retain the accepted artifacts for system-docs handover.
