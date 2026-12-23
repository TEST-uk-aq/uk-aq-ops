# UK AQ Luna Development Controller

Repository-wide source mode is installed and operationally accepted for registered TEST repositories. This source revision corrects Air proposal canonicalisation and baseline evidence to use the same local registered TEST identity mechanism as the deterministic toolbox. Only the Pro needs the dedicated pinned executor account. Install the reviewed correction on both Macs before repeating Air delegation. Sol supplies a repository and objective; `files` and `read_files` are optional hints, while the controller discovers eligible source across the repository and selects checks from the actual changes. Eligible daytime jobs use the standing bounded automatic-admission policy when capacity and all current policy, capability, allowance and source checks pass. The initial corrected acceptance period is historical; use the current operator-activated policy. Exceptional jobs use the Pro-local manual launch and confirmation flow. Direct changes remain uncommitted and unstaged.


See [the deterministic toolbox runbook](TOOLBOX.md) for standalone local functions and their catalogue.

Give Sol the ordinary development request. Sol uses the deterministic toolbox first, delegates suitable implementation, investigation, authorised validation and corrective work, independently reviews the result and completes the original task. When direct work is more suitable, Sol records the reason. The controller runs Luna against the approved ordinary TEST checkout and leaves source and archive copies unstaged. Use each previously approved overnight run's pinned installation for that run. Overnight continues to use its isolated candidate workspaces. Keep Oscar's existing service and binding on its reviewed installation.

## Earlier manual installation on the Pro

Use the [versioned two-Mac installer](INSTALLATION.md#upgrade-for-persistent-daytime-approval) for the persistent workflow. These commands describe the earlier manual layout.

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
| Registration | `system_docs` and compatible `local_system_docs` | Canonical ordinary TEST System Docs checkout. New work independently selects committed HEAD on each Mac. |
| Repository entry | `review.revision` and `review.paths` | Local commit with the reviewed root and applicable nested AGENTS files, plus their relative paths. The working-tree instruction bytes must match. |
| Repository entry | `local_checkout` | For example `{"root":"/absolute/path/to/TEST-uk-aq-ops","archive_writes":true,"archive_exempt":[],"archive_required":[]}`. The final two arrays are optional disjoint exact-path overrides reviewed against that repo's rules. |
| Repository policy | `read`, `write`, `checks` | Version 1 uses reviewed source path limits and exact requested files. Version 2 uses `source_mode: repository` with reviewed checks and optional file hints. |
| Catalogue | `usage_profiles` | Optional `daytime` and `overnight` entries. Each may raise a `weekly` or `five_hour` reserve or buffer above the catalogue minimum. |

Register an ordinary checkout with its own `.git` directory and a matching TEST origin. The external System Docs sync process supplies committed updates. Omit `docs_revision` for new preparation or supply the exact current committed revision. A stale explicit context or Air/Pro disagreement requires fresh preparation after sync. Existing catalogue revision fields are compatibility data. Ordinary documentation advancement requires no catalogue update, registration refresh or standing policy reactivation. Initial admission rechecks current authority. Admitted work and handover retain their immutable original revision and contract hashes. The direct profile reads local Git metadata and pinned instructions. The working tree, including explicitly reviewed dirty files, is the source baseline.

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

1. Sol calls `prepare_daytime` with one objective, acceptance criteria and a future London deadline within 24 hours. Repository mode pins pre-existing edits automatically and accepts optional `files` and `read_files` hints. Legacy exact-file mode requires explicit `allow_dirty` for reviewed dirty overlaps. Additional `contracts` must name relevant Markdown paths in the pinned TEST System Docs. The CLI fallback is `luna prepare-run "$luna_settings/request.json"` with the same fields plus `"profile":"daytime"`. Replace the example deadline and paths with the real ones.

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

   Leave `profile` out of the MCP request. For ordinary standing daytime delegation, supply the objective and repository, with acceptance criteria and any task-specific limits. Omit `model`, `reasoning_effort`, `speed`, `turns_per_task`, `reserves` and `buffers` to inherit effective settings from `daytime_policy_status`. The revised standing policy explicitly defaults to High and permits Medium, High and Extra High after operator activation. Choose Medium for suitable bounded tasks and Extra High for genuinely complex tasks when permitted. High is the normal substantive-work default. An objective-level effort can override the proposal when allowed. An omitted deadline inherits the finite standing duration, limited by any policy expiry. Specify a shorter deadline when needed. Manual preparation still requires an explicit deadline.

   The reviewed catalogue turn budget is the default, limited by the standing ceiling. Explicit turn overrides must stay within that ceiling. Reserves and buffers inherit the greater of the standing and reviewed profile minima. The existing model and speed are preferred when permitted. Otherwise the first permitted policy value supplies the default. Included-only monitoring, advertised model capability and all independent admission checks still apply. Preparation rejects incompatible overrides with the field, requested value, applicable constraint and omission guidance. Correct a readily resolvable parameter error with a fresh proposal. Genuine allowance, authority or security blocks require the existing resolution path. Overnight settings are unchanged. An operator-reviewed profile may still declare a legitimately absent allowance window via its existing `window_plan`. Unknown enforced windows block admission.

2. Sol calls `automatic_admit` with the prepared job ID and full fingerprint under active standing authority. The controller checks the bound client, Pro runtime, current committed instructions, exact checkout baseline, archive/check scope and fresh included allowance. On a busy result, report it and leave the job for an explicit later attempt. The exceptional manual source path still uses the matching expiring capability review and exact Pro-local `launch-run` confirmation. Registered standing provider reads and isolated local commands are available within the reviewed capability scope.
3. Immediately after successful launch, Sol calls `job_wait` once for up to 1800 seconds, or less when requested. Sol does no other work for the task while waiting. The controller checks exact job metadata internally every five seconds. If the job is still running on timeout, wait again without intermediate status/report calls or return control to the operator. A timed-out or interrupted wait never authorises resubmission or checkout edits. The API retains the existing 3600-second maximum and 3900-second client/SSH timeouts.
4. After confirmed invocation exit and Dropbox sync, verify `job_handover` once. Use `job_report` and `job_diff` only for missing independent review evidence. Follow `working_tree.next_page` when needed to cover all changed files and archives. Review the actual source and applicable structural and operational evidence, then delegate suitable bounded corrections or finish the original task. Report the delegation choice, elapsed time, available usage evidence and review outcome. Leave the checkout with Luna until verified handover. The operator can pause, stop or locally confirm resume under the original authority.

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

The MCP equivalent is `archive_ensure`, taking `repository` and `files` and returning only `{"status":"done"}` on complete success. Call it before edits; a separate status or verification call is not routine. If today's corresponding safe regular archive exists, routine preparation reuses it by existence without reading its contents or requiring historical receipt provenance. If absent, the existing exclusive creation path copies and verifies exact current pre-edit bytes; dirty source still requires its exact reviewed pre-change digest. `archive_status` and `archive_verify` retain explicit diagnostic semantics. If a previously recorded archive is absent, a new copy and append-only creation record are made without replacing the historical receipt or claiming recovery of earlier bytes.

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

Version 3 combines standing admission and the persistent capability approval for source, selected TEST reads and selected local commands. Follow the [operator setup](INSTALLATION.md#upgrade-for-persistent-daytime-approval) on the Pro. Explicit JSON null retains operator-managed aggregate capacity and no standing expiry. Approved source and runtime versions are pinned independently on every job. Review the boundary again when registered identities, client bindings, permissions or approval format materially change. Revocation stops new automatic admission. Versions 1 and 2 retain their legacy runtime-specific review and finite limits where configured.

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

## Persistent TEST reads

Sol can discover a repository's standing read capabilities with `daytime_policy_status`. A routine proposal binds the approved operations for that repository automatically. Luna chooses validated queries during the task, within their reviewed resource, provider, query-kind, parameter, row, window, call and deadline limits. Individual queries need no Terminal confirmation. The broker retains its own credentials, independently checks the profile and adapter pins, screens data and records receipts. PostgreSQL reads use the existing restricted SELECT dialect, relation allowlist and read-only role checks.

Available operations depend on the Pro's reviewed registrations. Adapters cover Cloud Run service metadata, logs and metrics, Pub/Sub metrics, Cloudflare Worker and R2 evidence, restricted Postgres reads and query plans, and TEST billing. Standing authority requires an operator-reviewed TEST identity and effective read-only grant for each named registration. The earlier exact-query Terminal path remains available for exceptional proposals and historical compatibility. Deployments, ingestion, migration, backfills and data writes are operator operations.

## Isolated local commands and checks

Luna's structured `local_exec` action uses one JSON command interface. Source-only and overnight jobs retain their original action schema. For repositories with a local execution rule, `{"argv":["git","status"]}` gives the verified Git baseline and source journal view. `{"argv":["git","diff","src/example.py"]}` gives the scoped diff against the admitted pre-change bytes, with an optional fourth argument for the page. The controller serves those views without running a command against the checkout or exposing its Git internals.

For a native-enabled repository, an example query is `{"argv":["python3","-m","unittest","tests.test_handler"],"inputs":["src","tests","pyproject.toml"],"seconds":30}`. Select real source and fixture paths for the task. Directory selectors expand from the admitted inventory and write journal. Protected, ignored, binary and credential-bearing inputs remain outside the export. Native execution supports `sh` and `bash` builtins and exec, plus reviewed aliases such as a local Python or Node interpreter. The selected tool profile can supply existing dependencies. Functional checks and builds must fit within one process. Shell pipelines, subprocess-based builds, multiprocessing and background jobs require another explicitly approved path.

The Pro controller starts a credential-free Codex 0.166.0 app-server for each command with a temporary home and private stdio. Its generated named profile grants read-only access to the screened source export, writable disposable scratch, and reviewed tool and dependency paths. It denies command networking, strips proxy variables, and excludes the auth vault, controller files, local service sockets and other repositories. The controller checks the named profile and runs a synthetic filesystem gate before allowing the command to start. Use `TMPDIR` for build and test output. The app-server uses a dedicated session and the launcher lowers the hard process limit to zero before running the command. Time limits, output caps, bounded file size and file descriptors apply. Cancellation asks the helper to terminate the command and kills the watched session if needed. The native path has no Docker-equivalent hard memory or aggregate scratch quotas.

The controller discards scratch and returns the screened output, exit or timeout state, elapsed time, input digest and coverage. Use the existing edit broker for intended working-tree changes. Named structural checks and independent real TEST acceptance continue to apply. An inspection-only rule with `image: null` retains verified Git inspection without scripts. A previously reviewed Linux image is still an explicit legacy option. Native execution has no automatic fallback to Docker.

## Stage 1 daytime queue and exclusive overnight programme

The Pro uses one persistent dispatcher and a durable daytime-only queue. An overnight programme closes daytime execution admission at its authorised start, drains any admitted daytime work, and owns exclusive mode through objective boundaries, manager waits, pauses and allowance waits. Inert daytime submissions remain available subject to repository scope and authority. Daytime execution resumes after verified overnight settlement. Effective configured capacity is one. `coordination-policy.json` in the private state directory may explicitly set `{"version":1,"max_concurrent_executions":1}`; absence has the same effect. Higher capacity is rejected. The existing credential vault remains exclusively leased to one app-server.

Preparation pins the requested/default model without opening an authenticated session. Exact automatic admission now submits an inert durable queue task; model availability, live included allowance, current standing authority, applicable source and documentation pins and local reservations are rechecked by the dispatcher before execution. Independent eligible tasks progress by priority and FIFO. The originating Codex client can disconnect. Its ordinary local deterministic toolbox remains independent.

The dispatcher must be running under the separately authorised Pro-local service described in INSTALLATION.md. `start --background`, `launch-run` and automatic admission return durable submission state without creating a waiting process per run. Overnight starts reserve the existing programme rather than entering the daytime queue. Foreground `start` waits for durable settlement. By default `job_wait` binds to the next claim of a queued or waiting task or to the current/last invocation of other tasks. Supply the returned generation explicitly for exact repeated readback. A settled invocation can have unavailable exit evidence, reported as `invocation_reconciled`. A terminal task disposition, invocation settlement and verified handover are separate evidence. Use `queue-list`, `queue-status TASK`, `queue-cancel TASK`, `queue-reprioritise TASK PRIORITY`. Queued cancellation and the stop latch are recorded together.

On restart the dispatcher only progresses confirmed never-launched queued work. Ambiguous execution reservations remain blocked. `queue-recover` reports interrupted ownership; `queue-recover --settled TASK` requires trusted local confirmation and checks for unresolved child/authentication/source/provider evidence before releasing a reservation. Do not delete locks or private credential markers. Follow the existing trusted credential and operation reconciliation procedure first. A paused or interrupted task requires appropriate explicit local resume. A permanently stopped task is never automatically reopened.

ChatGPT documentation proposals use the separate private tunnel adapter in OSCAR_MCP.md. They have distinct documentation-only authority, pinned committed input and private drafts; ordinary direct application authority does not grant documentation write access.
