# Observation history v3 publication handover

This handover accompanies the two implementation stages for TEST. The system-docs contract remains the authority for rollout and promotion. [Approved contract at caa7996](https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/caa7996eb9d2342df5984bc101e4a979973788b8/system_docs/r2_history/observation_history_v3_incremental_finalisation_contract.md)

## Publication-state authority

One version-1 record lives at `history/v3/_ops/observations/publication_state.json` in the selected history bucket. It stores the selected generation, epoch, monotonically increasing revision within the epoch, verification mode, state, accepted canonical-root and latest identities (key, byte size, SHA-256 and strong ETag), and accepted baseline proof SHA-256. Incremental mode also stores the activation-evidence digest. Pending work records the owning run, batch, original lock nonce digest and writer revision, declared day/connector/pollutant scopes (from which canonical ancestors are derived) or generation-wide coverage, and prepared root/latest identities and schedule digest when available. Invalidation records its reason. Missing, unreadable, unsupported, and contradictory records have no accepted authority.

Under the original observations operation lock, the writer pins both predecessors and verifies a conditional dirty transition before mutation. Coverage extensions are separately conditional and read back before use. Prune stages the canonical day, month, year and root, records the prepared target and admits the complete remaining work before writing parents bottom-up. The coordinated Integrity/SOS, backfill and selected-scope writers retain their existing canonical publication stages and record the prepared pair before advancing latest; their dirty record already covers the parents throughout those stages. Changed latest uses the predecessor's strong ETag with `If-Match`. Exact origin verification precedes conditional clean closure. Prune then proceeds through its original connector and aggregate gates, JsonGen handover and independent source-identity deletion transactions. Baseline and recovery never confer Prune gate authority.

Prune tracks ancestor attempts independently of scoped-root invalidation. The finalisation proof can retain peers on the same UTC day whose connector references survived the verified parent delta. Writes to scoped objects and changed pollutant references in a connector invalidate the affected scope. Prune reserves the connector predecessor GET, post-write evidence, control transitions and lock assertions against the existing effective deadline.

The control key lies outside ordinary observation history and backup inventory prefixes. Proposal and generation publication adapters cannot write it. Keep it out of copy, cleanup and bootstrap sets. Preserve transition evidence in the original run logs and Integrity journals. A restored copy of the control record provides no current authority.

## Writer inventory

| Entry point | Tracking boundary |
| --- | --- |
| Prune Daily schema-1 Phase B | Frozen connector writes, canonical and exact metadata, UTC-day parent batch and latest, before original gate creation |
| Supported ObsAQIDB historical backfill | Shared operational writer and retained PostgreSQL lock session |
| Generic fixed-v3 History Integrity APPLY | Frozen proposal operation and mutation adapters, including actual DELETE keys and final canonical hierarchy |
| Fixed-v3 SOS-light APPLY | Dedicated frozen proposal persistence path and original operation assertion, including replacements, deletes and final tail |
| Selected-scope replacement/removal and Black Carbon | Shared operational adapter and protected BC coordinator re-entry |
| Latest-only repair | Existing strict add-only plan and verified predecessor backup, with tracked conditional latest and scoped recovery where the old operation prepared the root |
| Migration and rebuild | Selected v3 migration including side-by-side/GCP entrypoint invalidates the generation before admitted writes. The standalone legacy day-manifest rebuild is fenced for tracked v3 |
| Dropbox restoration and backup | Normal generic restore is fenced for tracked active v3 observations. Use isolated restoration and a new strict baseline after approved cutover. A standard tracked v3 backup first checks accepted live authority |
| External and legacy operations | Old deployments, reruns, inherited GCP images/environments, generic `rclone`, Cloudflare administration, and bucket-wide CLI/API credentials require operational containment |

## TEST bootstrap and activation

1. Roll out Stage A with `UK_AQ_R2_HISTORY_V3_PUBLICATION_TRACKING_ENABLED` unset or `false`. The flag must be deliberately set for every authorised mutation launcher. The Ops GitHub variable matrix and Prune, BC, backup and restore workflows carry the flag. Set the equivalent profile variable for local and GCP launchers. Keep system-owned environment catalogues in sync through their existing owner.
2. Before acceptance, pause and drain scheduled and manual writers and prevent stale GitHub Actions reruns and old local/GCP images from using current write permissions. Inventory the selected history bucket write principals, access tokens, approved versions and original global-lock entry points. Restrict unattended or broad credentials to current participating writers. Block generic restore and direct administration during steady state. Restrict or isolate any exception, invalidate before it writes and require a new strict baseline. Capture evidence of revoked, restricted or demonstrably excluded routes before enabling incremental mode.
3. Use the configured TEST profile, selected v3 R2 credentials and the existing dedicated-session PostgreSQL lock connection. Run the following under separately approved operations. Review each emitted proof and retain it with the acceptance record.
   ```sh
   state=scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs
   node "$state" status
   node "$state" plan-baseline
   node "$state" accept-baseline --approved-sha256 "$APPROVED_PLAN_SHA"
   ```
4. Resolve any pre-existing divergence found in the canonical walk, bidirectional registry reconciliation and exact-root → aligned-manifest → canonical-pollutant proof. Before strict cutover, use established Integrity or approved strict add-only remediation during the maintenance exclusion. Repeat the full plan on the resulting authority. A baseline with unresolved or unexplained prior state requires the same reviewed `--settlement-evidence` on plan and acceptance. A missing record triggers generation-wide independent closure verification. When a missing record may conceal an interrupted writer, also establish positive settlement or effective isolation and attach the reviewed reference.
5. With the full baseline accepted in strict mode and the fleet still excluded, enable the external tracking flag on the inventory and resume current writers. Observe one strict day transition before widening availability. Complete the TEST sequence below. Stage B can be deployed in strict mode. The History Integrity operator must agree how the verification command below will be invoked and how confirmed findings are held under exclusion. Keep strict verification until that handover and TEST validation are accepted. Use `status` to obtain the current control SHA, review a successful historical verification for that revision, and, after explicit approval, run the following with the tracking flag enabled. Record and inspect the resulting revision.
   ```sh
   node "$state" incremental --approved-sha256 "$CONTROL_SHA" \
     --activation-evidence "$REVIEWED_TEST_AND_APPROVAL_REFERENCE" \
     --history-verification-sha256 "$REVIEWED_HISTORY_VERIFICATION_SHA"
   ```

## Representative real TEST validation

- Capture a baseline plan and acceptance under exclusion. Verify the catalogue and registry membership totals, both exact predecessor pins and strict mode. For a normal tracked backup, verify the control key is absent from checkpoint and restore inventory.
- Run a normal strict Prune day and then a run with multiple eligible UTC days. Verify one dirty → prepared → clean lifecycle per day, canonical publication order, unchanged strict dependency verification, exact latest readback and conditional writes. Reconcile connector and aggregate gates, independent JsonGen authentication, first-deletion READY then CONSUMED, and committed source-identity deletion transactions.
- Run an approved historical replacement and explicit removal in disposable TEST scopes through the appropriate current writers. Include a selected-scope/BC path and examples of both frozen Integrity paths. Verify lasting scope/ancestor coverage, retained sibling membership, clean closure and absence of Prune gate creation. Confirm generic restore fails before active v3 writes.
- Interrupt a reviewed operation using an isolated TEST scope or destination after dirty admission. Demonstrate failure, budget stop and original-lock loss with durable dirt, withheld gates and no affected source deletion. Exercise positive write settlement or effective isolation, scoped recovery and strict rollback. Include an injected latest CAS conflict and show that the newer lock holder cannot close unresolved work merely because it reads the predecessor.
- After separately approved incremental activation, use a recent TEST batch of comparable size. Compare the old and new registry by scope and verify exact equality for every retained descriptor, fresh GETs for changed or removed roots, zero GETs of unrelated roots, unchanged parent/sibling and gate proofs, and recorded source deletion dispositions. Capture dependency counts, changed and dirty coverage, logical R2 GETs, historical evidence, same-run reuse, recoveries, invalidations and elapsed time from the actual run.

The 30 November 2026 strict rerun issued 6,952 scoped-root GETs, with 63 changed and 6,889 unchanged references, zero accepted same-run reuses, up to eight active requests, and 359.858 seconds of global finalisation. Six atomic deletion transactions removed 53,328 rows. For an equivalent accepted clean batch the design target is 63 scoped-root verification GETs, approximately four control GETs and three control PUTs, plus affected verification for any removals or recovery. The observed sweep implies about 19.3 logical GETs per second across global finalisation. A simple proportional illustration gives about 3.3 seconds for 63 dependency GETs at that effective rate. The actual end-to-end result includes unchanged canonical discovery and parent work, control transitions, and latest publication. Re-measure elapsed time and the individual request counts in TEST. [Successful rerun](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/46413226304) · [Earlier HTTP 500](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/46341309007)

## Recovery and rollback

- Take the existing global lock through the operator command. Inspect the control record and journal, identify every attempted mutation and establish positive settlement or effective isolation of outstanding requests. A new lock, client timeout or predecessor read is insufficient. Preserve dirty state when settlement cannot be demonstrated.
- For complete known dirty coverage and a recognised predecessor or prepared pair, run `plan-recovery --settlement-evidence REF`, review its output, then `accept-recovery --settlement-evidence REF --approved-sha256 SHA`. Scoped recovery independently reconstructs applicable scopes from existing canonical verification. It may correct latest for a verified same-key replacement. A verified scope absent from latest goes through the existing strict add-only repair with a separately approved plan, durable predecessor backup and, for tracked dirty authority, scoped settlement and the exact prepared canonical root.
- Full rebaseline still verifies closure for recognised declared dirty scopes, including absence of a canonical manifest where the declaration has no selected scope. Unknown coverage, a lost control record, generation rebuild or restore, and unexplained drift require independent reconstruction and verification of every committed scope against live Parquet and index dependencies. Use `invalidate --approved-sha256 SHA --reason TEXT` when a known contradiction has been confirmed, with optional repeatable `--scope YYYY-MM-DD[/CONNECTOR[/POLLUTANT]]`, or use `absent` for a missing control record. If historical objects cannot be verified with the accepted reconstruction contract, retain unresolved state for approved Integrity reconciliation. These are operator recovery checks outside routine Prune.
- Alternatively, after satisfying all the same operational prerequisites, explicitly approve one full locked historical verification followed by activation in the same lock session: `node "$state" incremental --approved-sha256 "$CONTROL_SHA" --activation-evidence "$REVIEWED_TEST_AND_APPROVAL_REFERENCE" --verify-and-activate`. Do not supply a previous history digest with this flag. Successful output includes `status: "activated"`, the historical verification proof/digest and the verified publication-state readback. Confirmed historical findings invalidate rather than activate; inconclusive verification or lock loss blocks activation. The original digest-based command remains available. No separate preliminary audit is required for this option; post-trial verification and strict rollback remain mandatory.
- To return to strict verification, use `strict --approved-sha256 "$CONTROL_SHA"`. Retain the external tracking flag, pending record, current registry and operation evidence. Do not restore an older latest or an older control record. Gate-only recovery, where separately permitted, still requires the original Prune evidence and existing independent source checks.

### TEST dirty revision 2 after the first strict Prune run

[Run 46631263890](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/46631263890)
opened dirty strict revision 2 for 16 November 2026 and connectors
`1, 2, 3, 9, 10, 11`. It verified connector-level writes and issued 7,015 strict
dependency GETs before rejecting a weak canonical-root ETag. Parent PUTs and
latest-global advancement did not begin, and there is no prepared target.
The accepted root and latest remain exact. The committed day still selects
connector 8 alone, and the failed attempt's six connector manifests and
pollutant closure are outside the committed catalogue. All 53,701 source rows
were still present at review. The deletion gates stayed blocked and no original
JsonGen outbox event committed.

After the correction is approved and available on current TEST main, keep
writers excluded and tracking on. Confirm the control identity, then review
the original run report, mutation/readback logs and current exact origin
identities under the observations lock. Use the existing TEST profile and the
same reviewed settlement reference in both recovery commands.

```bash
state=scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs
node --env-file=.env "$state" status
node --env-file=.env "$state" plan-recovery --settlement-evidence "$REVIEWED_SETTLEMENT_REF"
```

For this recorded state, expect the plan to stop with
`Declared scope has a canonical manifest outside the committed catalogue`.
The scoped verifier requires absence at the deterministic connector keys for
these declared but uncommitted connector-days. The latest-only repair requires
an already committed canonical scope and, in this dirty case, a single
connector and exact prepared root. The stranded-source reconciler is for a
different accepted historical case, and the ordinary Integrity writer cannot
start on this dirty authority or take ownership of these retained source rows.
The failed attempt cannot be resumed across invocations with its original
Prune entitlement.

Keep the record dirty until a separately approved exact-key reconciliation
has been reviewed and performed under writer exclusion and the original
operation-lock boundary for that maintenance action. Review an exact inventory
of the six connector keys, their pollutant manifests, referenced Parquet and
aligned/exact index objects, and any other keys recorded in the failed run.
Authenticate the current committed references, preserve the affected original
bytes with key, size, SHA-256 and origin ETag in a verified isolated backup,
and review which unreferenced objects must leave active paths before fresh
publication. Preserve connector 8, the day and higher parents, latest, the
control key, source rows and the failed attempt journal. Establish settlement
or effective isolation of all old requests before any disposition. No existing
one-shot operator command was identified for quarantining these six
uncommitted closures. Keep the stop in place until that maintenance procedure
has separate authority and exact-key evidence. R2 does not document an atomic
`If-Match` DELETE, so exact identity rechecks alone cannot fence an excluded
writer that still has access. See [R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).

After the approved absence reconciliation, repeat the same scoped plan.
Require the same accepted pair, all six declared scopes confirmed absent
(`verified_absent_declared_scopes: 6`), zero committed closures in these six
scopes and `proposed_latest_sha256: null`. Review the returned digest and run:

```bash
node --env-file=.env "$state" accept-recovery \
  --settlement-evidence "$REVIEWED_SETTLEMENT_REF" \
  --approved-sha256 "$REVIEWED_RECOVERY_PLAN_SHA"
node --env-file=.env "$state" status
```

Expect the same epoch, clean strict authority and no pending publication.
If recovery starts at revision 2 and no other transition intervenes, the
recovery admission, preparation and close advance it to revision 5. Verify
that recovery creates no Prune or JsonGen gate and deletes no source rows.

Only then verify the deployed workflow revision is the approved TEST main and
the TEST publication tracking variable is `true`. With other writers and the
Prune schedule still paused, freshly dispatch normal Prune:

```bash
repo=TEST-uk-aq/uk-aq-ops
test "$(gh api "repos/$repo/commits/main" --jq .sha)" = "$APPROVED_TEST_SHA"
test "$(gh variable get UK_AQ_R2_HISTORY_V3_PUBLICATION_TRACKING_ENABLED -R "$repo")" = true
test "$(gh variable get INGESTDB_PRUNE_DRY_RUN -R "$repo")" = false
gh workflow enable uk_aq_prune_daily.yml -R "$repo"
gh workflow run uk_aq_prune_daily.yml -R "$repo" --ref main -f dry_run=false
```

Verify the new run ID, first attempt, exact main SHA, canonical and index
publication, full strict dependency evidence, dirty → prepared → clean
transition, original connector and aggregate gates, independent read-only
JsonGen authentication when original evidence commits, and source-identity
deletion transactions. Verify final strict state and accepted identities
against R2. A failed run stays excluded with its actual state and no blind
retry. An empty run does not establish operational acceptance. Widen
availability only after the strict trial succeeds.

## Historical Integrity operation

House the live scoped-root availability, exact identity and bidirectional membership check in the existing History Integrity operator workflow. The operator obtains the current clean control SHA using `status` and uses the publication authority command under the observations global lock:

```sh
state=scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs
node "$state" verify-history-and-invalidate --approved-sha256 "$CONTROL_SHA"
```

This operation uses the fixed-v3 SOS-light catalogue verifier, reads committed authority at origin, and calls the conditional invalidation protocol before releasing the lock if it confirms missing or contradictory authority. A successful report exposes the current revision's `history_verification_sha256`. A confirmed finding is written as invalidated authority and exits nonzero. If origin availability or lock ownership prevents classification or invalidation, keep operational writer exclusion in force through a successful check or separately approved explicit invalidation. Apply the same exclusion when review of offline DETECT/PROPOSE evidence establishes a finding before this live check can run. Continue to run the SOS-light DETECT and PROPOSE phases offline and keep their existing execution boundary. The current History Integrity owner must accept this manual operating procedure and cadence before incremental cutover.

## System-docs handover

Record the exact control key, lifecycle, approved writer inventory, configuration and permission exclusions, rollout evidence, measured GET counts, and full-reconciliation operator procedure in the authoritative documentation when accepted. Continue using current History Integrity and the checkpoint-backed SOS-light offline DETECT/PROPOSE and approved locked APPLY for historical availability, identity, membership and reconciliation. A backup checkpoint authenticates the evidence it covers. Current scope completeness still requires a bidirectional comparison at the selected authority boundary.

Track the Integrity Factory adapter mismatch separately. Its current authority adapter combines v3 compact latest and a v2 canonical root. Repair the generation pairing and verify bidirectional canonical/registry coverage when implementing the Factory. This PR does not include that repository or change its schedule. Future work also owns continuing historical availability checks and detection of writes bypassing the protocol. No new integrity schedule or service accompanies these stages.
