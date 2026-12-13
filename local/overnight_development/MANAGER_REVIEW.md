# TEST manager-reviewed development

Use this procedure after the operator approves a separate private installation and decides to run the daytime exercise. The preparation and readback steps use deterministic controller commands. They do not create Codex threads or turns.

## Install a version-specific runtime

From the reviewed TEST Ops working tree on the MacBook Pro, select the existing private controller state path and use a Python 3.14 interpreter and the existing approved `uv` installation.

```bash
umask 077
overnight_source="$(pwd -P)/local/overnight_development"
overnight_versions="$HOME/.local/share/uk-aq-overnight-runtimes"
install -d -m 700 "$overnight_versions"
overnight_release="$overnight_versions/2026-12-13-manager-review"
mkdir -m 700 "$overnight_release" || exit 1  # Run the installation block in a dedicated shell.
install -d -m 700 "$overnight_release/controller"
install -m 600 "$overnight_source"/overnight*.py "$overnight_release/controller/"
install -m 600 "$overnight_source"/oscar_mcp.py "$overnight_source"/oscar_mcp_output.py \
  "$overnight_source"/requirements-oscar-mcp.txt "$overnight_release/controller/"
(
  cd "$overnight_source" &&
  shasum -a 256 overnight*.py oscar_mcp.py oscar_mcp_output.py requirements-oscar-mcp.txt
) > "$overnight_release/source.sha256"
(cd "$overnight_release/controller" && shasum -a 256 -c "$overnight_release/source.sha256")
python3.14 -m venv "$overnight_release/venv"
uv --no-config pip sync --python "$overnight_release/venv/bin/python" --require-hashes \
  --default-index https://pypi.org/simple "$overnight_release/controller/requirements-oscar-mcp.txt"
uv --no-config pip check --python "$overnight_release/venv/bin/python"
```

Expect each source hash to report `OK`. Run from the new release using the existing private state, dedicated repository root, pinned TEST credential and dedicated included-only ChatGPT sign-in. Keep previous release binaries, databases, candidate clones, Git refs and reports. Create private version-specific copies of the operator JSON and capability catalogue for this review. Point the operator copy at the reviewed controller configuration, the new catalogue, a new capability review file and a new Oscar settings file. The files should be owner-only and their immediate parents mode `0700`. Use canonical absolute paths.

```bash
# Substitute the state directory used by the selected controller.
overnight_state="$HOME/.local/state/uk-aq-overnight"
overnight_operator="$overnight_release/operator.json"
odctl() {
  "$overnight_release/venv/bin/python" -E -s -S -B "$overnight_release/controller/overnight.py" \
    --root "$overnight_state" --operator "$overnight_operator" "$@"
}
odctl boundary
odctl objectives
```

## Prepare without Codex and enable management

1. Start with `oscar.enable_proposals` false and `management_minutes` zero in the new operator configuration. Use `odctl stage-oscar "$reviewed_readonly_run"` with an exact completed TEST run in this state, then validate the private settings with the command below. Follow the existing tunnel access review before enabling any draft or management tools. Keep a copy of its previous private profile. When separately approved to switch over, point its fixed stdio command at the new venv Python, new `controller/oscar_mcp.py` and new `oscar-mcp.json`. Keep the existing authentication and loopback readiness settings. Reuse the single approved tunnel entry, reload it according to [the Oscar runbook](OSCAR_MCP.md) and refresh tools for both project ChatGPT and Oscar.
2. After the proposal access review, set `oscar.enable_proposals` true and use `odctl stage-oscar` for draft-only access. Revalidate, reload the private adapter and refresh tools. Call `objectives`, `prepare_run`, `preflight` and `proposal` from project ChatGPT or Oscar. The ledger limits readback to proposals issued by that binding. Use `odctl prepare-run request.json` for local preparation. Check the draft is inert and review the full proposal locally. Protected TEST Git facts and capability checks may require the existing authorised read access during preparation. The preparation, local approval and proposal readback use zero model turns.
3. For management, set `management_minutes` in the private operator configuration **before** drafting. Choose enough time to cover the planned development window through the exact London deadline. The maximum is 1,440 minutes. Manager-reviewed scheduled runs bind a grant from the planned start or the local launch claim if later, through the original deadline. The adapter checks the grant again inside each management write transaction. A future grant can be listed before it opens. A call before its start or at or after expiry fails. For an immediate run, the preparation-time check budgets the interval from preparation to deadline.
4. The operator reviews the complete local proposal, including capability records and any historical material, and approves its exact fingerprint. Use the existing launch path when real operation is separately authorised. `launch-run` records and stages the exact run grant. If it reports a reload failure, inspect the run locally before retrying anything. Repair the reviewed settings and use `bind-oscar` with the same proposal and SHA-256 to restage the original grant. The controller retains its deadline while the adapter is disconnected.

```bash
"$overnight_release/venv/bin/python" -E -s -B "$overnight_release/controller/oscar_mcp.py" \
  --settings "$overnight_release/oscar-mcp.json" --check-config
odctl preflight "$proposal"
odctl proposal "$proposal"
odctl capability-review "$proposal"
# Review and complete the private capability-review record for this install and proposal.
odctl authorise "$proposal" --sha256 "$proposal_sha" --capability-evidence "$capability_review_file"
# Only in the separately approved daytime exercise.
odctl launch-run "$proposal" --sha256 "$proposal_sha" --caffeinate
```

The management page returns the current wait ID, reason, entry time, accumulated waiting and remaining task capacity. `submit` accepts an exact reviewed template ID, a fresh task ID and a priority. `complete` requires the current wait ID and an empty queue. The local equivalents are `odctl management RUN`, `odctl submit RUN task.json` and `odctl complete RUN WAIT_ID`. A new wait after follow-up gets a fresh ID. `steer` returns a queue receipt. Use `steering` with that receipt or `odctl steering RUN RECEIPT` to read delivery acknowledged by Codex, an uncertain outcome, or a message still queued or undelivered. A confirmed delivery establishes protocol acknowledgement. The recipient's response is separate evidence.

## Register historical findings and the 13 December billing handoff

The private operator file can declare up to 12 named handoffs under `historical_findings`. Each entry contains a canonical absolute `path`, exact file `sha256` and a list of permitted `repositories` using the reviewed catalogue names. Each initial objective or selected follow-up can include up to two handoff names in its `historical_findings` list. The proposal carries the screened contents, file hash and selected repository scope. Local proposal review shows the complete selected contents. Oscar sees names, permitted repositories and the pinned digests. Execution receives the approved copy from the immutable run manifest. The controller gives the executor no access to the source files or other run IDs.

For an older run, use the existing local reports and `odctl evidence RUN --findings TASK EXPERIMENT` to select material. Write a compact `uk-aq-overnight-handoff.v1` JSON object with `environment` set to `TEST`, a `source`, `observed_at`, `findings` and `limitations` arrays, and an `evidence` object mapping safe labels to SHA-256 digests. Include the applicable `source_run`, `source_repo`, `source_task`, `experiment`, `baseline`, `candidate` and `outcome`. Optional `measurements` use the same bounded fields as existing structured aggregates, with `receipt_id` null. Describe data coverage and whether measurements came from a broker, a standalone read, or model observations. Keep nonpublic evidence and raw data separate. A later task needing its own receipt must select the reviewed operation through its objective's `operations` profile. Use the existing [repository-bound TEST local MySQL billing capability](HOSTED_EVIDENCE.md#provider-capabilities-and-permissions) where available. Selecting a historical handoff grants no provider access.

For the 13 December investigation, preserve the compact source and its screened controller input in a durable private directory outside Git, Dropbox, Codex and controller workspaces. The screened input supplied with this handover was prepared from the existing local results. Match its checksum before use.

```bash
billing_source=/private/tmp/uk-aq-test-billing-20261213
billing_reviewed=/private/tmp/uk-aq-manager-review-handover-20261213-owabvnoe/billing-20261213-reviewed.json
billing_private="$HOME/.local/share/uk-aq-overnight-handoffs/2026-12-13"
mkdir -p -m 700 "$billing_private"
install -m 600 "$billing_source/controller-handoff.json" "$billing_private/controller-handoff.json"
install -m 600 "$billing_reviewed" "$billing_private/billing-20261213-reviewed.json"
(
  cd "$billing_private" &&
  shasum -a 256 -c <<'SUMS'
683c283bd373e11b6276205a3506314d658bba7df93a7a398c3e1e7a29f8b190  controller-handoff.json
f328b690c334f3346f3e31971439edbad7b48dd62b91235482f26fca256f1f81  billing-20261213-reviewed.json
SUMS
)
```

Register `billing-20261213` using the absolute path to the installed `billing-20261213-reviewed.json`, its digest above, and the appropriate Ingest and Ops catalogue aliases. Keep the original compact source for provenance. If the temporary screened copy has gone, assemble an equivalent reviewed record from the verified compact source and register its newly computed digest. Keep Standard and Detailed expenditure scopes separate, retain the provisional end date of 11 December and the partial 12 December limitation, and treat the standalone confirmations as external evidence. Avoid repeating the December investigation during acceptance.

## Real TEST daytime acceptance

1. Approve a window of at least two hours with both first and second manager reviews possible. Use a small fixed task ceiling and included-allowance reserves. Use separate reviewed templates for initial and follow-up work. Pin both repositories to the reviewed TEST baselines and the authoritative System Docs revision. Prefer local branch and commit only, with no hosted mutations. Set `"exhaustion_policy": "manager_reviewed"` and include the follow-up selections under `follow_up_templates`. For example, use `{"template":"communities-compute-review","historical_findings":["billing-20261213"]}` for the Ingest follow-up once those exact names are in the private catalogue.
2. Give the first Ops objective a specific engineering outcome. Use the historical Snapshot transfer finding to identify the most plausible duplicate Latest Snapshot transfer path from the producer and consumer code and existing TEST evidence. Record the exact call path, a viable narrow candidate with its structural check if justified, and a matched comparison of output bytes, call count and successful publication for subsequent real validation. Leave any provider, scheduler and deployment actions to their separately approved procedures.
3. Give the Ingest follow-up a different outcome. Use the retained Communities timing candidate and ordinary TEST checkpoint timing to design or implement a bounded instrumentation or transport change if justified. Preserve existing checkpoint durability, quota, success and partial-failure semantics, and downstream delivery. Compare billed compute, invocation time and processed volume only where the evidence supports matching workloads. For fresh receipt acceptance, explicitly select a repository-bound local TEST billing operation and a completed post-investigation usage date. Record classification, UTC window, quantity-field limitations and actual receipt ID. Keep Standard and Detailed separate. Do not query BigQuery.
4. Before launch, verify that project ChatGPT and Oscar can prepare and read the inert draft through the enabled tools, and that local exact approval performs no Codex turn. Confirm the source pins, planned deadline, wait policy, authorised template IDs, history digests, evidence capabilities and ceilings in the local review. Confirm the bridge rejects startup, resume, authorisation, arbitrary run IDs, unavailable history and unreviewed capabilities. A small scheduled initial start is optional. If exercised, record separate scheduled waiting and management access at the planned start.
5. After the first objective finishes, capture `odctl status RUN` and `odctl report RUN --json`. At Oscar's next ordinary poll, have Oscar independently read the same wait. Leave it in `awaiting_manager` across a full approximately 30-minute polling interval before the next poll. Confirm the same wait ID, increasing manager-wait duration, no extra task turns or provider operations and unchanged candidate revisions during the interval. Allowance metadata can update during the wait.
6. From Oscar's next poll, submit the approved follow-up with a fresh ID. Capture acceptance, the wait ending, fresh allowance and subsequent task activity. If exercising steering, queue a bounded relevant message while the new task is runnable. Capture the receipt, then look it up after the controller acknowledges delivery. Record uncertainty or undelivered status if the timing did not exercise actual delivery. Verify the task's selected historical handoff hash in its report. Measure Git fetch, cache hit or reuse times from observed events only.
7. Once useful follow-up work is exhausted, have Oscar read the fresh wait ID and call `complete`. Confirm terminal completion, preserved candidates and reports, and denial of further submission and resume. If the original deadline ends the exercise first, capture the deadline latch and mark explicit completion operational acceptance pending. Report actual outcomes, productive task time, manager and scheduled waiting, allowance observations and any unexercised paths. No additional model calls are needed for this readback.

## Roll back

Return the bridge to the prior private tunnel profile and runtime, restart the already-approved service via the established [Oscar procedure](OSCAR_MCP.md), and refresh the tool list. Preserve the previous and new runtime directories and all private state. If a new-version run is in progress, use that version's `odctl stop RUN` only if the operator decides to stop it. Stop is permanent. Continue with the earlier runtime only for compatible previously authorised runs or fresh proposals approved for that version. Retain the new run's state, reports and candidate refs for review. No schema migration or historical cleanup command is required.

## System Docs handover

After review, record the exact TEST Ops revision and source checksum alongside the 13 December amendment. Update the overnight area entry points to link to this procedure. Document the planned-start grant boundary, wait ID, acknowledged steering receipt and task-scoped handoff. In the validation record, distinguish the local structural and authority checks from the later installed adapter, real manager interval, follow-up delivery and completion evidence. No schema migration, provider deployment or change to ingest, billing or scheduling contracts accompanies this implementation.
