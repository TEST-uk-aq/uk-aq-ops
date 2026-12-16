# UK AQ Luna Development Controller

Repository-wide source mode is installed and operationally accepted for registered TEST repositories. Sol supplies a repository and objective; `files` and `read_files` are optional hints, while the controller discovers eligible source across the repository and selects checks from the actual changes. Eligible daytime jobs use the standing bounded automatic-admission policy when capacity and all current policy, capability, allowance and source checks pass. The initial corrected acceptance period is historical; use the current operator-activated policy. Exceptional jobs use the Pro-local manual launch and confirmation flow. Direct changes remain uncommitted and unstaged.


See [the deterministic toolbox runbook](TOOLBOX.md) for standalone local functions and their catalogue.

Sol designs and reviews the change. The controller runs Luna against the approved ordinary TEST checkout and leaves source and archive copies unstaged. Use each previously approved overnight run's pinned installation for that run. Overnight continues to use its isolated candidate workspaces. Keep Oscar's existing service and binding on its reviewed installation.

## Private installation on the Pro

After separate operator approval, run from the root of the reviewed TEST Ops checkout using the installed CPython 3.14 and `uv`. Use a fresh install directory and retain the earlier runtime.

```sh
umask 077
luna_src="$(pwd -P)/local/overnight_development"
luna_dir="$HOME/.local/share/uk-aq-overnight/daytime-toolbox-2026-12-15"
luna_state="$HOME/.local/state/uk-aq-overnight"
luna_settings="$HOME/.config/uk-aq-overnight/daytime"
luna_operator="$luna_settings/operator.json"

test ! -e "$luna_dir" || { printf '%s\n' "Choose a fresh luna_dir"; return 1 2>/dev/null || exit 1; }
install -d -m 700 "$luna_dir" "$luna_dir/controller" "$luna_settings"
install -m 600 "$luna_src"/overnight*.py "$luna_src"/oscar_mcp*.py \
    "$luna_src/oscar_billing.py" "$luna_src/requirements-oscar-mcp.txt" \
    "$luna_src/requirements-toolbox.txt" "$luna_dir/controller/"
python3.14 -m venv "$luna_dir/venv"
uv --no-config pip sync --python "$luna_dir/venv/bin/python" --require-hashes \
    --default-index https://pypi.org/simple "$luna_dir/controller/requirements-oscar-mcp.txt" \
    "$luna_dir/controller/requirements-toolbox.txt"
uv --no-config pip check --python "$luna_dir/venv/bin/python"

luna() {
  "$luna_dir/venv/bin/python" -E -s -B "$luna_dir/controller/overnight.py" \
      --root "$luna_state" --operator "$luna_operator" "$@"
}
```

Make a mode-`0600` operator file and catalogue under `$luna_settings`. Use the existing `version`, `controller_config`, `catalogue` and `capability_review` fields. Point `controller_config` to the existing dedicated ChatGPT controller configuration and `capability_review` to a new private review file. The optional `manager_account` is `same`, `separate` or `unknown`, without account identifiers. Reuse the existing dedicated sign-in and controller state. Ensure paid capacity is disabled for the dedicated account. If sign-in is needed, use the [existing private procedure](README.md#persistent-overnight-sign-in).

In the private catalogue, make these additions while retaining the existing defaults and named structural checks.

| Where | Field | Reviewed value |
| --- | --- | --- |
| Catalogue | `local_system_docs` | Absolute local TEST System Docs checkout. |
| Catalogue defaults | `docs_revision` | `e208caa2c2962732243199aeca86730c055ffcfd` for this amendment, or the exact later authority you review. The commit must already be available locally. |
| Repository entry | `review.revision` and `review.paths` | Local commit with the reviewed root and applicable nested AGENTS files, plus their relative paths. The working-tree instruction bytes must match. |
| Repository entry | `local_checkout` | For example `{"root":"/absolute/path/to/TEST-uk-aq-ops","archive_writes":true,"archive_exempt":[],"archive_required":[]}`. The final two arrays are optional disjoint exact-path overrides reviewed against that repo's rules. |
| Repository policy | `read`, `write`, `checks` | Version 1 uses reviewed source path limits and exact requested files. Version 2 uses `source_mode: repository` with reviewed checks and optional file hints. |
| Catalogue | `usage_profiles` | Optional `daytime` and `overnight` entries. Each may raise a `weekly` or `five_hour` reserve or buffer above the catalogue minimum. |

Register an ordinary checkout with its own `.git` directory and a matching TEST origin. The direct profile reads local Git metadata and pinned instructions. The working tree, including explicitly reviewed dirty files, is the source baseline.

```sh
luna boundary
luna protocol --config '/absolute/private/path/to/controller-config.json' --models --bucket codex
```

These preflights inspect the boundary and supported metadata without an executor turn.

## VS Code and Codex desktop

Create `$luna_settings/manager.json` mode `0600`, substituting the absolute paths.

```json
{
  "version": 1,
  "state": "/Users/OPERATOR/.local/state/uk-aq-overnight",
  "operator": "/Users/OPERATOR/.config/uk-aq-overnight/daytime/operator.json",
  "client": "pro-interactive"
}
```

```sh
/usr/bin/env -i "$luna_dir/venv/bin/python" -E -s -B \
    "$luna_dir/controller/overnight_manager_mcp.py" \
    --settings "$luna_settings/manager.json" --check-config
```

Add this block to the interactive Codex `config.toml`, normally `~/.codex/config.toml`. Substitute the real paths because literal argv entries do not expand shell variables.

```toml
[mcp_servers.uk-aq-luna]
command = "/usr/bin/env"
args = ["-i", "/Users/OPERATOR/.local/share/uk-aq-overnight/daytime-toolbox-2026-12-15/venv/bin/python", "-E", "-s", "-B", "/Users/OPERATOR/.local/share/uk-aq-overnight/daytime-toolbox-2026-12-15/controller/overnight_manager_mcp.py", "--settings", "/Users/OPERATOR/.config/uk-aq-overnight/daytime/manager.json"]
startup_timeout_sec = 15
tool_timeout_sec = 3900
default_tools_approval_mode = "writes"
```

In the **VS Code Codex extension**, open its gear menu, select MCP servers and restart the extension after the change. In the **Codex desktop app**, open Settings → MCP servers and restart. An Add server form can use the same command and arguments with STDIO transport. Configure the entry once if the clients share the interactive config file. A shared entry represents one trusted local binding and still needs the exact per-job ID. Use distinct settings and client names for separate local client configurations. The adapter runs via local stdio on the Pro. Codex tool prompts do not confer launch authority. [OpenAI MCP configuration](https://learn.chatgpt.com/docs/extend/mcp)

## Prepare, approve and review a task

1. Sol calls `prepare_daytime` with one objective, the exact writable `files`, extra `read_files`, acceptance criteria and a future London deadline within 24 hours. Explicitly review and list any pre-existing scoped edits in `allow_dirty`. Additional `contracts` must name relevant Markdown paths in the pinned TEST System Docs. The CLI fallback is `luna prepare-run "$luna_settings/request.json"` with the same fields plus `"profile":"daytime"`. Replace the example deadline and paths with the real ones.

   ```json
   {
     "profile": "daytime",
     "deadline": "2026-12-15T16:00:00+00:00",
     "files": ["src/example.py"],
     "allow_dirty": [],
     "objectives": [{"free_form": {"task": {
       "id": "bounded-fix",
       "repo": "uk-aq-ops",
       "objective": "Describe the bounded implementation.",
       "completion": "Run the named structural check and record the result.",
       "completion_criteria": {"syntax": "The named syntax check passes."}
     }}}]
   }
   ```

   Leave `profile` out of the MCP request. New prepared daytime and overnight runs select `gpt-6-luna`, `high` and `standard` by default. Model, effort and speed alternatives are exact proposal inputs and require installed capability support. Fast requires the advertised Fast tier and the same included-only allowance gates. Omitting `reserves` inherits the reviewed profile minima, as in the example. Explicit overrides can only raise the minima. An operator-reviewed plan with a legitimately absent window may set `window_plan` with `plan_type`, `absent_window` and `operator_evidence` in that profile. Unknown enforced windows block admission.

2. Review the returned proposal and full fingerprint locally. Confirm the exact checkout, scope, dirty baseline, instructions, checks, model and deadline. If capability evidence is missing or stale, save the template and enter the reviewed evidence and `expires_at_epoch` in the configured private capability review file. Its expiry must cover the deadline. For an eligible job with current standing-policy capacity, call `automatic_admit` with the exact job ID and full fingerprint; admission rechecks policy, capability, source and allowance conditions. If capacity is exhausted or the job is exceptional, use the manual Pro-local `launch-run` command and macOS dialog only when that manual path is authorised.

   ```sh
   luna proposal "$proposal"
   luna preflight "$proposal"
   luna capability-review "$proposal" > "$luna_settings/capabilities.template.json"
   # Complete the reviewed evidence in the configured private capability_review file.
   luna launch-run "$proposal" --sha256 "$sha256" --caffeinate
   ```

   The command block is the exceptional manual path; it does not replace automatic admission for eligible jobs. Leave the checkout to Luna until invocation exit and Dropbox synchronisation. The local checkout lock coordinates controller operations on the Pro. An arbitrary editor can still write, so the broker checks the approved content, HEAD and relevant staged entries before edits and blocks drift. The controller preserves partial work for independent review.


3. Prefer `job_wait` for the exact job (default 1800 seconds, maximum 3600); use `job_status` for immediate readback. The deterministic wait polls every five seconds and returns when invocation exit is recorded, or on timeout. Timeout is not completion or permission to resubmit. After exit, verify `job_handover`, then use `job_report` and `job_diff` only for evidence still needed. The MCP client timeout is server-wide; non-wait restricted SSH calls retain their 180-second response bound. In repository mode, follow `working_tree.next_page` using `job_report.page` to review all changed files and archives. Review the working tree and named structural results independently. The task diff starts at the approved working-tree bytes, including pre-existing work. A later file change makes the previous exact diff unavailable for that file and the inventory reports the mismatch. The operator can `pause`, `stop` or locally confirm `resume` while the original authority allows it. For rollback, review the evidence and undo only the delegated changes in the ordinary checkout. Keep the first-copy archives.

   Historical `job_status`, `job_report`, `prepare_receipt` and other exact receipt readback remain available after a job finishes or when live verification or fresh admission is blocked. Readback reports recorded evidence; it does not turn a blocked verification into acceptance. The permanent launcher intercepts bare `luna status` for installation status. Invoke the controller explicitly for run-specific status:

   ```sh
   luna --root "$HOME/.local/state/uk-aq-overnight" status "$run"
   luna daytime-report "$run"
   luna daytime-diff "$run" src/example.py --page 1
   ```

## Standalone archives

Supply up to 40 exact source paths per archive call from the reviewed TEST repository. In version 2 this is a transfer batch, not a cumulative source permission limit. These calls run independently of jobs. Routine `archive_ensure` requires locally enabled archive authority on the registered checkout.

```sh
luna archive-ensure uk-aq-ops src/example.py src/another.py
```

The MCP equivalent is `archive_ensure`, taking `repository` and `files` and returning only `{"status":"done"}` on complete success. Call it before edits; a separate status or verification call is not routine. If dirty source has no archive, it reports the affected path as uncertain rather than substituting HEAD bytes. Existing manually created or Dropbox-synchronised archives are reusable with unknown receipt provenance. `archive_status`, `archive_prepare` and `archive_verify` retain their detailed diagnostic semantics; `archive_prepare` can accept reviewed pre-change digests for exceptional dirty source. A changed or missing receipt-backed archive blocks an affected write.

## Usage reports

```sh
luna usage "$run"
luna usage-window day 2026-12-15
luna usage-window week 2026-12-15
luna usage-window week 2026-12-15 --run "$run"
luna usage-record "$run" "$luna_settings/review-usage.json"
```

Use `job_usage` and `job_usage_window` in MCP for the exact job. Windows use Europe/London calendar days and Monday-start weeks. Executor token notifications provide observed subtotals for admitted turns. Codex 0.166.0 normally sends these snapshots before turn completion, but the completion event carries no final usage receipt and some responses omit counters. Reports mark available executor token subtotals as partial and leave their phase-equivalent credits unknown. Notifications arriving after turn completion are outside that turn's measurement. Included allowance observations are account-wide and can include concurrent or unrelated activity, lag and reset effects. If the backend omits account identity, a verified dedicated connection can support comparison within that connection only. Included-usage permission is checked independently. The controller reports Standard-speed rate-card equivalents using the approved 14 December 2026 reference. [OpenAI pricing](https://developers.openai.com/codex/pricing)

Illustrative usage excerpt with synthetic figures:

```json
{
  "manager_executor_account_relationship": "separate",
  "allowance": {
    "windows": {
      "weekly": {"remaining_percent": 77, "segment_consumption_percentage_points": 2, "fresh": true},
      "five_hour": {"remaining_percent": 88, "segment_consumption_percentage_points": null, "fresh": true}
    }
  },
  "phases": {
    "design": {"coverage": "unknown", "equivalent_credits": null},
    "implementation": {"coverage": "partial", "admitted_turns": 3, "equivalent_credits": null},
    "review": {"coverage": "unknown", "equivalent_credits": null},
    "rework": {"coverage": "unknown", "equivalent_credits": null}
  },
  "comparison": {"status": "insufficient_data"}
}
```

For supported scoped Sol evidence enter a whole-phase record through `usage-record` with `phase`, numeric `started_epoch` and `finished_epoch`, `turns`, `outcome` and a safe `provenance` label. Actual work also takes `model`, `reasoning_effort` and `speed`, plus optional `tokens` fields `input`, `cached_input`, `output`, `reasoning` and `cache_write`. Include unsuccessful work in phase totals. For unused rework record `outcome: "not_applicable"`, zero turns and identical start and end. A prior completed Sol-only job can use `phase: "sol_baseline"` with a `comparability` object listing screened labels for `scope`, `complexity`, `quality` and `review_and_rework_included: true`. A savings comparison needs complete delegated and baseline totals plus comparable outcomes. Partial executor snapshots alone leave the comparison unavailable. A separate Luna rework job can select `usage_phase: "rework"` and appears under rework in calendar aggregates. Review its cost with the original job.

## Acceptance and runtime rollback

After separately authorised installation, demonstrate a meaningful TEST task from each interactive client, independently review the actual edits and verify the existing index, scoped archives, model settings, usage and stop results. Demonstrate repeat `archive_ensure` calls on both Macs, including Air local use without Pro connectivity, without a delegated model turn. Verify ordinary overnight retention, and confirm the prior Oscar connection still resolves its own binding. Record missing telemetry, incomplete comparisons and any client or stop condition that remains unexercised. Real TEST functional validation remains a separate operator action.

To withdraw the new interface, disable the interactive `uk-aq-luna` entry. Use the prior private runtime for proposals pinned to it. Preserve the shared state, authentication vault, archives and ordinary working trees.

## Stage 2 bounded admission and two-Mac handover

The reviewed TEST runtime has installed and accepted standing `automatic_bounded` admission for named clients and registered TEST repositories, subject to the private policy's source, check, archive, capability, allowance, per-job, aggregate and expiry limits. The initial two-job acceptance period is historical. Version-2 policies may explicitly set `max_jobs`, `max_reserved_turns` and `expires_at_epoch` to JSON `null` for operator-managed standing capacity without aggregate quotas or standing expiry. Finite values retain their existing limits. Review and activate the exact private policy digest on the Pro using `daytime-policy-activate --sha256`; the installed policy never changes automatically. The manual template remains inactive by default. Capability review expiry and the provider's included-only allowance gates remain independent. Exceptional jobs still use the Pro-local `launch-run` command and macOS dialog. `daytime_policy_status` reads the active mode. `automatic_admit` accepts only an exact prepared daytime job ID and full fingerprint and rechecks the policy, capability evidence, current committed docs/instructions, selected files and staged entries, local checkout lock and fresh allowance. If policy or capacity is absent, revoked, stale or exceeded, the job remains inert; it never switches to manual approval automatically. Automatic resume is not exposed; a Pro-local resume retains its manual confirmation.


For legacy v1 exact-file daytime proposals, register a separate `daytime_checks` object in the private repository catalogue entry. Give every check an exact `applies_to` list: `python`, `markdown` or `all`. The controller selects checks applicable to the approved writable files, pins them in the proposal and requires every selected check to pass on the final candidate. It requires the built-in scoped whitespace check and a relevant Python or Markdown check for those file classes. No extra source file is added to the approved scope just to satisfy a check. A Markdown-only v1 job can use `markdown-structure` plus `scoped-diff-check`; a Python v1 job can use `python-parse` plus `scoped-diff-check`. These are built-in deterministic checks over the isolated scoped export. The scoped whitespace check inspects lines in inserted or replaced spans for trailing spaces or tabs and detects an added blank line at end of file, comparing edited files with their approved pre-edit bytes. Unedited writable files are verified against their approved baseline and skipped. It is a bounded whitespace check, not an exact implementation of `git diff --check`.

In repository mode v2, `files` and `read_files` are optional hints; they do not define the source eligibility boundary. The controller selects daytime checks from the actual changed source classes and the repository's approved check rules. The scoped whitespace check remains mandatory. Python and Markdown changes require their approved parse or structure checks; another supported language requires its approved syntax or structure check. An unsupported class is reported in the handover for independent structural review before integration. No source file is added just to satisfy a check. The v2 standing checks ceiling does not need to enumerate the old exact daytime check names: its empty `checks` list binds the exact reviewed per-repository daytime check definitions. Overnight proposals still require the unchanged `policy.checks` set. Already prepared v1 jobs keep their pinned checks and installation semantics.

For a private v1 catalogue migration, leave `policy.checks` and its existing `ops-stage2-python-parse` command unchanged for overnight jobs. Add the following sibling object to the `uk-aq-ops` repository entry, then review the exact catalogue and refresh its operator authority through the normal registration and capability review path:

```json
"daytime_checks": {
  "ops-daytime-python-parse": {"builtin":"python-parse","applies_to":["python"],"timeout":30},
  "ops-daytime-markdown-structure": {"builtin":"markdown-structure","applies_to":["markdown"],"timeout":30},
  "ops-daytime-scoped-diff-check": {"builtin":"scoped-diff-check","applies_to":["all"],"timeout":30}
}
```

For legacy v1, update the separately private standing policy `checks` ceiling to include these three exact daytime names and complete its ordinary activation and capability review. Repository mode v2 instead binds the reviewed `daytime_checks` definitions through an empty standing `checks` list; it does not require adding those three names to that list. Do not use the old Python command that names `install_luna.py` for a Markdown-only v1 source scope. Existing prepared jobs retain their pinned checks; prepare a fresh proposal for new rules.

On the Air, local toolbox calls stay local. A separate restricted SSH binding exposes inert `prepare_daytime`, `prepare_receipt`, `automatic_admit`, exact bound job status/report/diff/usage and `job_handover`. The route is chosen before dispatch: local SSH first, Tailscale fallback only for connection unavailability. An interrupted dispatched request is not replayed. Use `prepare_receipt` with the returned stable request identity after an uncertain preparation response, or exact job readback after uncertain admission. The Pro remains the only executor and allowance source.

Before delegated preparation and initial admission, the Air and Pro independently select and verify the current committed TEST System Docs authority. New preparation records that revision and the applicable contract paths and hashes; if authority advances before admission, prepare a fresh proposal rather than silently repinning it. Retain the existing cross-host comparison of exact selected source bytes and modes, logical staged Git entries, application HEAD, applicable committed instructions and required first-copy archives. A mismatch blocks the job pending actual Dropbox synchronisation or operator reconciliation.

After successful admission, the job, bounded recovery and handover use its immutable original System Docs revision and recorded contract paths and hashes. On each relevant host, independently verify the registered authoritative repository identity and that the original revision is available and is either that host's current HEAD or an ancestor of it. Verify each recorded contract hash against the pinned commit. The hosts may have different descendant System Docs HEADs; that difference alone does not block handover. Continue to verify the original source inventory and result, applicable instructions, staged entries and archive identities under the existing checks. During the Pro invocation, Sol leaves that repository to Luna. After invocation exit and Dropbox synchronisation, `job_handover` reads bounded Pro result pages, checks their full digests, and compares the Air's independent observation with the Pro's exact result and original pins. It does not release a cross-host reservation, import a patch, copy source or treat a Dropbox status icon as proof. Local locks and scoped drift checks remain; the operator coordinates single-writer use across machines.

Before integration, Sol reviews the actual uncommitted result against the latest applicable committed requirements. A valid historical result does not by itself establish compliance with later contract changes; report any difference and prepare bounded rework under current authority when needed.

The installed operator can disable automatic admission immediately; running approved work retains its exact original pins and recovery rules. Stage 2 source changes alone do not install, activate or accept this runtime. Follow [the two-Mac installation and rollback procedure](INSTALLATION.md#stage-2-two-mac-upgrade-migration-and-rollback) before real TEST acceptance.
