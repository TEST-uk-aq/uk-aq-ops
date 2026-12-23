# UK AQ Development Controller

Repository-wide ordinary TEST source eligibility is implemented for future operator-reviewed policy version 2. It retains isolated overnight candidates and separate Git/provider ceilings; existing exact-path manifests and historical jobs keep their pinned behaviour. See [installation and migration](INSTALLATION.md#repository-wide-test-source-eligibility-future-installation). No source change here activates a runtime, policy or job.

Use [the direct daytime and local MCP runbook](DAYTIME.md) for the UK AQ Luna Development Controller. The [deterministic toolbox runbook](TOOLBOX.md) covers standalone inspection, validation, usage and promotion reports.

Use the [reusable installer and reviewed repository registration runbook](INSTALLATION.md) to prepare versioned full-controller or toolbox/client profiles and review the machine-local TEST repository catalogue. Installation, activation, registration apply and LIVE evidence registration remain separate operator actions.

The controller runs on macOS with Python 3.11+ and a compatible Codex CLI. It stores immutable run authority and work state in SQLite, drives Codex over private stdio, and brokers file changes, checks, GitHub operations and TEST operations. The isolated Codex working directory has no project checkout. Codex uses a scoped workspace broker for source discovery, literal search, ranged reads, compare-and-swap edits and named checks. Where direct app-server tool calls are available, it can make multiple calls per admitted turn. The fallback groups up to 12 local actions into one structured batch. The controller reviews admission before each action and returns actual results before any separate retain, revert or remote-operation decision. A run continues independently of Oscar.

## Run locally

From the root of TEST uk-aq-ops, set up an isolated ChatGPT-backed Codex profile and copy the examples into a private directory.

```bash
umask 077
od=local/overnight_development
state="$HOME/.local/state/uk-aq-overnight"
settings="$HOME/.config/uk-aq-overnight"
auth="$HOME/.local/state/uk-aq-overnight-codex"
mkdir -p "$settings" "$auth" "$state"
chmod 700 "$settings" "$auth" "$state"
cp -n "$od/config.example.json" "$settings/config.json"
cp -n "$od/local-manifest.example.json" "$settings/local.json"

CODEX_HOME="$auth" codex -c 'cli_auth_credentials_store="file"' login
python3 "$od/overnight.py" --root "$state" boundary
python3 "$od/overnight.py" --root "$state" protocol --config "$settings/config.json" --bucket codex
```

Use **Sign in with ChatGPT**. The config must point to the installed binary and dedicated Codex home. Keep the Codex home free of a custom `config.toml`, plugins, hooks and custom skills. The controller rejects API-key auth and detectable MCP servers. Close any temporary listener used by interactive login before launching the controller. A later local run uses the file-backed ChatGPT session and private stdio.

Set the manifest's **deadline** to a future Europe/London instant. Use the correct offset when specifying one, including either `+01:00` or `+00:00` during the autumn overlap. A nonexistent spring-transition time is rejected. Review the paths, tasks, structural check commands and per-run budgets. To explicitly opt out of controller usage monitoring for a local exercise, set `usage` to `{"mode":"disabled","operator_reason":"reason here"}`. The disabled mode still checks included-use eligibility at startup. Opt out of any paid credit or overage mechanisms for the dedicated ChatGPT profile.

```bash
run=$(python3 "$od/overnight.py" --root "$state" prepare \
  --config "$settings/config.json" --manifest "$settings/local.json" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["run"])')

python3 "$od/overnight.py" --root "$state" start "$run"
python3 "$od/overnight.py" --root "$state" status "$run"
python3 "$od/overnight.py" --root "$state" tasks "$run"
python3 "$od/overnight.py" --root "$state" experiments "$run"
python3 "$od/overnight.py" --root "$state" evidence "$run"
python3 "$od/overnight.py" --root "$state" report "$run"
```

Use `start "$run" --background --caffeinate` for a detached invocation with optional idle-sleep prevention, or omit `--caffeinate` to use the Mac's current settings. No system power setting or recurring job is installed. The launcher log contains the child startup result. Each execution or resume has its own UTC-stamped directory and records `run.log`, `report.json` and `morning.md`. The SQLite database is the source for live status and the current report. Run-created scratch workspaces live under the logical run directory. Exit 0 means the invocation completed successfully, 2 means tasks remained blocked or failed at exhaustion, 3 means a stop was reached, 75 means a recoverable pause or startup interruption, and 1 means a command or controller error.

```bash
python3 "$od/overnight.py" --root "$state" reprioritise "$run" scratch-check 20
python3 "$od/overnight.py" --root "$state" steer "$run" scratch-check 'Preserve the original behaviour and record the check result.'
python3 "$od/overnight.py" --root "$state" pause "$run"
python3 "$od/overnight.py" --root "$state" resume "$run"
python3 "$od/overnight.py" --root "$state" stop "$run"
```

Pause requests interruption of a model turn and preserves its workspace and budget. Wait for the paused invocation to finish writing its report before resuming. An in-flight external action may need to finish or return unknown. Resume uses the same Codex thread, scope, tasks, deadline and counts. A latched stop is permanent for that run. A later run requires a freshly authorised manifest. Operational outcome is kept in its journal even if the process stops during an action. The report distinguishes controller-recorded structural, deployment and acceptance evidence from the model's narrative and performance estimates.

## Allowance and Codex compatibility

The runner generates the installed app-server schema and checks required methods and fields at launch. It requires the responses to confirm the expected sandbox and OpenAI model provider. Code and authentication start in different directories. The Codex process reads its dedicated auth file and has no general network access. Its private loopback CONNECT proxy only accepts the ChatGPT inference and authentication hostnames on port 443. Candidate checks run under a separate deny-by-default Seatbelt profile against a disposable export of the allowed files. They can write to scratch. The file broker recognises likely literal credentials, alongside protected paths, file links and special files. Ordinary environment lookups, configuration keys and placeholders remain readable. A likely secret in an in-scope export fails the whole check with the affected filename. Path, process and network restrictions provide the credential boundary.

The controller asks for the named allowance bucket and identifies windows by their 300- and 10,080-minute durations. The stop trigger is reserve plus buffer in **percentage remaining**. A missing, expired, unknown or incomplete allowance observation pauses new work in required mode. An observed threshold or denied included usage latches a stop. Reporting can lag and in-flight work may overshoot. The controller keeps objectives and completion conditions in SQLite. On Codex 0.166.0, setting a native goal can start an automatic turn, so the controller disables that behaviour and admits every turn itself. The tested model routed registered dynamic tools through a separate code-mode host. The local process policy blocks that host. The fallback was demonstrated with two writes, a read, a search and a check in a single turn, followed by retention in the next. Both allowance windows have a starting and most recent observation in the report. A limit or explicit paid-credit signal closes the run. An allowance reset does not reopen it. An unavailable or ambiguous included allowance pauses new admission.

## Persistent overnight sign-in

Use a fresh private `codex_home` for each new run and keep that home for resumes of that run.
Set `codex_account_sha256` in the private controller configuration to the SHA-256 of the dedicated
ChatGPT login email after trimming whitespace and converting to lowercase. Obtain the pin without
putting the email on the command line.

```bash
python3 -c 'import getpass, hashlib; print(hashlib.sha256(getpass.getpass("Dedicated ChatGPT email: ").strip().lower().encode()).hexdigest())'
python3 "$od/overnight.py" --root "$state" protocol --config "$settings/config.json" \
  --bucket codex --login-if-missing
```

Use the protocol command as the launcher's authentication and allowance preflight. It checks the
dedicated account and requests a managed Codex token refresh without a model turn. The first sign-in
uses Codex's interactive ChatGPT login and file credential storage. Later preflights reuse the
credential stored in `~/.local/state/uk-aq-overnight-auth` across reviewed controller installations.
A missing credential can prompt for login. A network, profile or account-pin error stops the preflight.
Use `--reauthenticate` in place of `--login-if-missing` after confirming the account needs sign-in again.
The controller still requires fresh positive included allowance at launch and enforces the authorised
thresholds during the run.

The private authentication store holds the current Codex-managed credential independently of the
run's configuration, session history, SQLite state, logs and workspace. The controller takes an
exclusive lock, makes the credential available to the sandboxed app-server in the run's own home,
then saves any rotation and removes the run's credential copy when that app-server shuts down.
Keep both directories outside source and synced storage. Do not initialise a persistent profile by
copying a credential from a personal Codex home or a previous run.

An interrupted transfer leaves an `active` marker and blocks automatic reuse of the potentially
outdated vault copy. Before recovery, confirm the prior app-server and controller have exited.
The marker identifies the private home holding the latest run credential. A trusted operator can
recover that private file into the dedicated store, remove the run copy and marker, then rerun
the preflight. If the credential is missing or its provenance is uncertain, discard the stale
credential while offline and sign in to the dedicated account again. Keep this recovery local
and out of logs, Oscar and repository operations.

## Prepare and launch a reviewed run

For manager-reviewed exhaustion, historical handoff and the 13 December daytime exercise, use the
[version-specific installation and acceptance procedure](MANAGER_REVIEW.md).

Run the controller directly from a reviewed private installation outside Dropbox and Git. Use a new install directory for this revision, copying the active `overnight*.py` files, `oscar_mcp.py` and `oscar_mcp_output.py` together. Keep the existing private controller state, dedicated repository root and overnight authentication vault. Use the existing scoped TEST Git credential path in the controller configuration.

Create a private operator file from [operator.example.json](operator.example.json). Give it absolute paths to the existing controller configuration and reviewed capability catalogue, plus a path for the operator's capability review. The files should have mode `0600` and their immediate directories should have mode `0700`. Use `codex_account_sha256` in the controller configuration to bind the existing dedicated ChatGPT sign-in. If this is the first use of persistent sign-in, follow [persistent overnight sign-in](#persistent-overnight-sign-in) once. Reuse that account and the current scoped TEST Git credential for subsequent runs.

Add reusable objectives under `objectives` in the existing catalogue. Each entry has a `task` with the existing task fields, optional named `operations` for that repository and an optional `git` permission list from the existing repository profile. Reuse suitable tasks from reviewed requests and manifests. Use the same ID as the catalogue key. For overnight repositories, retain the exact reviewed instruction revision and any nested instruction paths in the catalogue. Retain the pinned authoritative System Docs revision in catalogue defaults. The automatic workflow obtains those commits itself. Older `review.checkout` and `docs_checkout` paths are used only by the legacy workflow. See [the example catalogue](catalogue.example.json).

For a night, copy [run-request.example.json](run-request.example.json), set an explicit future London deadline, and select objectives and reserves. Set per-objective priorities or instructions on each selection. Optional top-level `instructions` apply to all selected objectives. `reasoning_effort` is optional at both levels. A task-level value takes precedence. New prepared overnight runs default to GPT-6 Luna High at Standard speed. Existing authorised runs retain their original settings. Structured-only delivery is the controller default for this preparation workflow. Reserves are remaining percentages before the existing buffers are added. Each must meet the catalogue minimum.

When the catalogue has no suitable template, supply a `free_form` selection with a `task` containing `id`, `repo`, `objective` and `completion`. Optional task fields are `baseline`, `completion_criteria` and `required_operations`. Optional `free_form.git` and `free_form.operations` select existing reviewed capabilities for that repository. The same exact proposal review covers free-form tasks and any additional instructions. Overnight selections include the catalogue's required local branch and commit permissions. Any push, PR or named operation is selected explicitly in the template profile or free-form request and appears in the proposal. The controller combines the selected permissions for objectives that share a repository.

Use the same operator and state paths with the local CLI and Oscar. For example, define a shell function for the reviewed install.

```bash
odctl() {
  python3 -E -s -B "$overnight_install/overnight.py" --root "$overnight_state" \
    --operator "$overnight_operator" "$@"
}

odctl objectives
odctl prepare-run request.json
odctl preflight "$proposal"
odctl proposal "$proposal"
```

Set `proposal` and `sha256` from the returned proposal ID and full fingerprint. Preparation records its checks in the existing state store, with an invocation log and report under the state root. After validating the request and checking local isolation, the controller synchronises only the selected TEST repositories and the authoritative TEST System Docs repository. It creates and maintains private bare caches under `repositories_root/cache/<TEST owner>/` and uses the existing scoped TEST Git credential. No operator clone or fetch is needed. A warm cache reuses the exact commit objects already present, including previously retained history where the authorised revision uses it.

The controller checks TEST identity, protection, current main, branch availability and the reviewed instructions before it saves a proposal. Approval rechecks the essential remote facts and exact local objects. Runs with remote write or deployment authority require exact current TEST main. Local-only TEST Git proposals can keep their reviewed pin if protected TEST main advances from it. An occupied branch or a main history that no longer contains the pin requires a fresh proposal. For execution the controller copies the authorised revisions from the cache into independent workspaces without shared Git alternates. It contacts TEST Git for missing objects only for repositories and revisions in the approved run. Existing per-task scope, pause, allowance and deadline checks govern reads during execution.

Retained commits get private cache refs after durable retention. If an already authorised revision matches an older recorded retained commit, the controller can reuse that exact commit from its dedicated checkout. A fresh workspace starts from the reviewed TEST baseline or its already authorised branch and inherits only the history reachable from that head. Local-only retention checks the current TEST main against the original pin and records both revisions. A change within the reviewed source paths, changed repository instructions or divergent main history holds the exact candidate for operator review. The controller leaves previously retained candidates intact and blocks further work in that repository for the run. Other authorised repositories can continue. Historical workspaces and their reports remain available on their original runtimes. The cache does not prune history automatically.

When `preflight` reports `operator_review_required`, use the template in the preparation invocation directory or print it with `odctl capability-review "$proposal"`. Fill its evidence and UTC epoch expiry in the configured private capability review file. Review the exact installed sources, credential scope, protection and merge rules, workflow permissions, included-only account settings, and provider or operational capabilities where listed. The review must expire after the requested deadline and within seven days of use. A matching, current review can cover later proposals with the same configuration, permission catalogue, installed controller and credentials. Ordinary committed System Docs advancement requires fresh proposal authority selection and leaves the capability catalogue valid. Recheck the selected revision at initial approval and admission. Admitted overnight programmes retain their isolated pinned cache across waits and objectives. It carries capability evidence and no run approval.

Review the complete `proposal` output, including the selected objectives, deadlines, reserves, Git permissions, paths and operations. Running the following command with its full fingerprint records the operator's exact approval and starts that proposal in the background.

```bash
odctl launch-run "$proposal" --sha256 "$sha256" --caffeinate
```

For an immediate launch, the command checks the included allowance through private Codex account metadata before starting the runner. The result includes a launcher PID and log path. Use `odctl status "$run"` to verify the run entered execution. The ordinary controller still controls admission, usage, deadlines, execution, retention and reports. A failed or uncertain handoff after an initial launch claim requires checking the run's status and launch log before using the existing recovery commands.

If Oscar is configured, the launcher binds the authorised run automatically. See [Oscar MCP setup](OSCAR_MCP.md#prepare-with-oscar). If the binding fails, inspect `oscar_binding` and `oscar_error` in the launch result. After resolving it, `odctl bind-oscar "$proposal" --sha256 "$sha256"` retries the binding without starting development again.

### Schedule the initial start

Include `start_at` in the JSON request or Oscar preparation request. Use an ISO 8601 timestamp before the run deadline. A timestamp without an offset is interpreted in Europe/London and must be unambiguous. The exact proposal displays the planned instant in UTC. Omit `start_at` for immediate startup.

Review the proposal and use the same `launch-run` command to approve it and start the background launcher. A scheduled approval can be recorded while included allowance is exhausted. The launcher waits without starting Codex before the planned instant. Once due, it rechecks the private execution boundary and capabilities and reads included allowance metadata. When both windows clear their configured reserves and buffers, it rechecks the authorised Git baseline and samples allowance again before development admission. If allowance is still insufficient or unavailable, the launcher waits between metadata samples until admission or the existing deadline. Paid capacity or explicit spend control stops the run.

`status`, `runs` and Oscar show the planned start and scheduled waiting reason. Use `odctl stop "$run"` to cancel permanently before admission. Oscar's existing `stop` control can cancel while its operator-approved management grant remains active. The background process and optional `--caffeinate` cover this single initial startup. If that process is interrupted, use the existing local start or resume procedure for the same authorised run. A permanent stop is terminal. The scheduled wait is recorded separately from active invocation time.

### Operational acceptance and rollback

Use the next meaningful, separately approved TEST run to confirm proposal readback, cache population and baseline readback from controller Git evidence, a warm launch without further remote object transfer, one exact operator approval, admission with the selected allowance reserves, requested reasoning and action delivery in the report, and Oscar status for the exact launched run. If previous findings or management are enabled, check their exact bindings, expiry and permitted scope. For a scheduled run, check the planned timestamp, waiting reason, fresh admission sample and actual invocation start. If TEST main advances on a local-only run, verify the original pin, newly observed main and retention decision. Observe the outcome and save the existing run and invocation reports.

Keep the older private runtime and tunnel profile for rollback. Restore their prior fixed settings and restart the existing tunnel if needed. Existing runs, state rows, workspaces and reports stay available. Use the original reviewed runtime for any run pinned to it.

## Propose and authorise a nightly run

New overnight proposals default to Medium reasoning. Choose Low explicitly for routine inspection,
documentation and straightforward reporting. Use Medium for general development and optimisation,
and High for complex objectives. Set `reasoning_effort` in the reviewed run request, catalogue or
objective. The objective value overrides the run setting. Authorised values apply to every turn
and continuation for that objective. Existing authorised runs retain their stored settings.

Local JSON and Oscar turn diagnostics pair requested and reported effort with the latest available
fresh allowance readings at the start and end of each turn. A missing reading remains unknown.
These are shared account balances and may include concurrent usage or delayed reporting.

Copy `catalogue.example.json` and `request.example.json` into the private settings directory. Set repository checkout reviews, tool profiles and named operations in the operator-owned catalogue once. Add an optional default London wall deadline as `defaults.deadline_local`; a request can specify an explicit `deadline`. The request selects repository, Git and operation subsets, sets reserve percentages within the catalogue bounds and supplies the night's task text. The retained checks remain mandatory.

```bash
python3 "$od/overnight.py" --root "$state" propose \
  --config "$settings/config.json" --catalogue "$settings/catalogue.json" \
  --request "$settings/request.json"
python3 "$od/overnight.py" --root "$state" proposal "$proposal"
python3 "$od/overnight.py" --root "$state" authorise "$proposal" --sha256 "$proposal_sha256"
python3 "$od/overnight.py" --root "$state" start "$run" --background --caffeinate
```

Use the proposal and digest from the preview, then the run ID printed by `authorise`. For an overnight proposal, include `--capability-evidence "$settings/capabilities.json"` on `authorise`. It uses the same evidence fields as the record below with `capabilities_sha256` from the preview in place of `scope_sha256`. The controller writes a fresh scope-bound record after operator authorisation. Review or reverify capability evidence when approved bytes, repo review commits, tool installations, credentials or provider controls change. A prepared proposal cannot start a run. The operator approves each exact digest, even when every capability is already verified.

A repository catalogue entry has a `policy` with the same repository fields as the run manifest. An overnight entry can add `review` with `checkout`, a full reviewed `revision`, and optional `paths` for nested AGENTS files and overrides. Proposal preparation reads those exact blobs offline and calculates their fingerprints. Give operation entries their existing manifest fields, with an optional pre-pinned `sha256`. The preview calculates adapter and tool fingerprints; reuse the capability record only when the resulting capabilities fingerprint matches. Keep capability evidence and credentials outside synced and candidate paths.

### Objective completion and evidence

Add optional `completion_criteria` to any task as a map of up to 12 criterion IDs to descriptions. The proposal preview and authorised scope include the map. Codex supplies `completion_dispositions` on a `retain`, `complete` or `block` decision. Each entry gives a criterion ID and one of `addressed`, `blocked` or `not_applicable`, with evidence, a concrete blocker or justification respectively. Reports show outstanding criteria and the experiment and turn supporting recorded dispositions. Submissions from objective templates must copy the exact criteria.

`retain` seals a structurally validated candidate. If criteria remain outstanding and both budgets permit it, the task can continue from the retained result in its next experiment. At a budget limit it records the candidate and outstanding work as blocked. A blocked disposition produces a blocked task at conclusion. `complete` records a justified investigation without a code change in a clean experiment. It requires all named dispositions and any mandatory operational receipts. Existing tasks without named criteria can still finish on retention. Independent queued work can continue within the original allowance and deadline. A repository with unresolved workspace changes remains fenced.

For eligible authorised source edits, the controller creates a dated archive from exact original bytes or reuses the same-day original. Successful edit results include `automatic_archive.path` and `automatic_archive.status` (`created` or `reused`). The log and evidence also record the archive. Direct archive writes are protected. An archive failure prevents the affected source edit.

The report includes broker rejections, failed checks, interrupted actions and the unexecuted part of a batch. Check output and replacement bodies are excluded from these diagnostics. Use `evidence "$run" --before "$evidence_id"` to page through older records. Experiment findings preserve up to 12,000 redacted characters per field with an explicit truncation marker. If the report excerpt omits a field, use `evidence "$run" --findings "$task" "$experiment"` to read the full stored field from private state.

Fresh proposals bind the `same_run_v1` findings policy into the exact operator review. For a new manually prepared manifest, include `"shared_findings": "same_run_v1"`. Proposals and manifests without the policy keep their original scope. Codex receives a compact index and up to two screened handovers at objective entry, resumption and when that projection changes. The controller records the delivered projection digest and successful detail reads in run evidence. Each objective keeps its own thread and permissions.

Codex can use the `shared_findings` workspace action or the structured fallback, including a batch step. Put the JSON query in the `query` string. For example, `{"task":"billing-summary","experiment":1,"page":1}` reads an exact experiment. A task-only query lists its experiments. The index includes references to earlier evidence-bearing and retained experiments. Inline handovers prioritise actual measurements with compatible receipt provenance, confirmed evidence, retained or historically accepted work, and other recorded measurements before recency.

Follow `next_page` for additional experiment records. Detailed responses include up to four items per section, plus narrative excerpts. `narrative_continuations` identifies the next page for each field. The controller screens the complete stored field before paging it, preserves ordinary inline Markdown references, and distinguishes screened omissions from compact excerpts or storage truncation. The prompt projection and each broker reply have a 20,000-byte JSON ceiling. Narrative screening is heuristic.

Use the top-level `aggregate_measurements` action field for up to 12 aggregates. Include a short resource alias, metric identifier, decimal string, unit, optional currency, UTC window, receipt reference, classification and limitations. Use `actual_measurement` for billing amounts or measured performance, `model_observation` for other observations and `estimate` for projections or planner results. Cite the exact same-experiment receipt and matching metric and window where available. The shared projection labels each safe aggregate `compatible`, `unconfirmed`, `conflicting` or `model_only`. Only compatible items carry a receipt reference and evidence category. A time series or event receipt can cover a narrower comparable window. An account-wide billing receipt can support model-reported billing figures for named aliases within its query window. The model remains responsible for the currency, resource attribution, numeric extraction and calculations. The projection excludes raw provider rows, cursors, command output and thread transcripts.

For an explicitly reviewed prior-run handover, place a concise, screened extract with its source run, task, experiment, receipt and exact revisions in the proposed objective's `baseline`. Review that text as part of the proposal fingerprint. The controller reads shared findings only from the current run.

Reports distinguish proposal creation and run authorisation from each invocation’s start, finish and monotonic execution duration. The cumulative total sums invocation durations across resumes. Scheduled waiting and time between invocations are excluded. A run with an unknown invocation duration shows a recorded subtotal and an unknown cumulative duration. Legacy logs with identifiable start and finish lines supply labelled estimates. Previously written reports remain in their original directories.

The [TEST Communities trial profile](communities/README.md) supplies a protected workflow, private catalogue examples and the required provider setup and recovery procedure.

### Daytime local-only TEST acceptance

Use a fresh request and capability record from the reviewed TEST Ingest local-only profile. Set catalogue mode to `overnight` for the dedicated Git checkout. Use 18 turns and three experiments per task as ceilings, a two-task queue, required allowance monitoring and the reviewed v1.2 System Docs revision `a1f0818429b2073feaf18a3212d4ab52f2370d12`. Copy the prior verified Deno profile and keep its pinned structural checks. Set catalogue `operations` to `{}` and request `operations` to `[]`. Select only Git `branch` and `commit` on a fresh exclusive branch such as `overnight/daytime-communities-v12`. Set a future London deadline for this session and reserve plus buffer for each allowance window after reviewing current availability.

Use two independent Communities tasks in the request. Give the first higher priority. If a bounded candidate is in scope, limit the repository's write scope to `supabase/functions/ingest_breathelondon/breathelondon_database.ts`. Include the reviewed source, diagnostics, check inputs and applicable instructions in the read scope.

| Task | Suggested named criteria |
| --- | --- |
| `checkpoint-exchanges` | `call-sequence` — trace station and species transactions and count the separate client exchanges visible in source. `safe-candidate` — retain a structurally checked improvement only if it preserves independent commits, timeout bounds, error semantics and existing parameterised RPCs. Otherwise record the specific constraint and any handover. |
| `connection-churn` | `lifecycle` — trace client creation, pool idle timeout and closure on errors without changing source. `measurement` — identify what available diagnostics can establish and the comparable real TEST measurements needed to distinguish connection churn from queue or transaction time. |

```bash
od=local/overnight_development
state="$HOME/.local/state/uk-aq-overnight"
settings="$HOME/.config/uk-aq-overnight"
odctl() { python3 "$od/overnight.py" --root "$state" "$@"; }

odctl propose --config "$settings/config.json" \
  --catalogue "$settings/daytime-catalogue.json" --request "$settings/daytime-request.json"
odctl proposal "$proposal"
odctl authorise "$proposal" --sha256 "$proposal_sha256" \
  --capability-evidence "$settings/daytime-capabilities.json"
odctl start "$run"
odctl tasks "$run"
odctl experiments "$run"
odctl evidence "$run"
odctl report "$run"
odctl report "$run" --json
```

Set `proposal`, `proposal_sha256` and `run` from the corresponding command outputs. Review each criterion, the scope, both allowance limits and the capability fingerprint before authorising. Follow the foreground phase output. To verify pause and resume, use `odctl pause "$run"` from a second terminal, wait for the invocation to exit, then run `odctl resume "$run"` within its original deadline.

- Check that dispositions cite source or validation evidence. A partial retained candidate must stay visible with its outstanding criteria. Check that the second objective runs after the first completes or is safely blocked. The read-only objective can succeed with a `no_change` experiment.
- Use the report's branch, baseline and candidate revisions to inspect any retained commit in its dedicated checkout. For a newly created archive, compare `git -C "$clone" show "$baseline:$source" | shasum -a 256` with `git -C "$clone" show "$candidate:$archive" | shasum -a 256`. For reuse, compare against the existing dated original. An investigation that finds no justified edit need not generate an archive or candidate.
- If a broker rejection or failed check occurs naturally, compare its task, experiment, turn, step and unexecuted count across the log and evidence. Use the report's findings reference for any omitted detail.
- Compare persisted invocation timestamps with `run.log`, and check that a later report query gives the same duration. After resume, compare cumulative active time with the sum of invocation durations. Compare starting and final recorded five-hour and weekly allowance and record the useful outcomes alongside turns and experiments used.

## Offline tooling profiles

Legacy pinned `argv`/timeout checks still work. Reuse `tool_profiles` from the operator config for Node.js, packaged TypeScript or npm tools, SQL parsers and other installed validation tools. Each profile lists executable aliases and individual approved dependency files. The controller launches a pipeline of fixed steps using the same disposable candidate export and scratch directory. A check or candidate cannot create its own child process or replace the steps. The profile probes found macOS permits a forked child to detach from its process group, so tools needing uncontrolled subprocesses need separate isolation or must be decomposed into brokered steps.

```json
{
  "tool_profiles": {
    "node-structural": {
      "executables": {"node": {"path": "/opt/local/bin/node"}},
      "assets": [
        {"path": "/opt/local/lib/libz.1.dylib"},
        {"path": "/opt/local/lib/libicui18n.78.dylib"},
        {"path": "/opt/local/lib/libicuuc.78.dylib"},
        {"path": "/opt/local/lib/libicudata.78.dylib"}
      ]
    }
  }
}
```

This example uses the demonstrated MacPorts layout. Use the executable and library files actually installed on the host. Proposal preparation computes hashes, including for the resolved targets of library symlinks. Supply SHA-256 pins directly if using `prepare` with a raw manifest and config. An optional private `tools_root` can hold operator-installed scripts, parser assets and dependency files. Use repository `checks` entries such as `{"profile":"node-structural","steps":[["node","--check","src/worker.js"]],"timeout":30}`. Use preinstalled TypeScript or npm package entry points under a reviewed profile. npm install, arbitrary package scripts, and Wrangler build commands that launch subprocesses are outside this process model. For SQL, pin a local parser compatible with the relevant dialect. Use scratch/in-memory validation and avoid loading cloud CLIs or service credentials into the candidate environment.

## Authorise future TEST application work

1. Create a dedicated credential for the **TEST** organisation. Use a fine-grained token restricted to the exact target repositories or a narrowly scoped GitHub App installation token. Allow Contents write and Pull requests write only where the manifest requires them. Grant Actions separately to the deployment client for the specifically required workflow repository. Store credentials in private files with mode `0600`. Do not use the current personal GitHub credential, a general SSH identity, or the `chatgpt-ukaq` connector identity as evidence of local CLI permissions. Exclude System Docs from Git write grants.
2. Verify effective repository rules for that identity. It must be unable to push or merge into TEST `main`, change the reviewed deployment tags, or access LIVE or write System Docs. Verify the installation or fine-grained token resource owner and repositories and review bypass actors, including the app itself. Confirm all branch-triggered workflows and draft PR workflows are compatible with candidate changes and cannot expose private credentials to branch code. Confirm push, PR and workflow permissions independently. A repository returning `main.protected=true` is required by the broker and is only one part of this verification. GitHub [fine-grained credentials](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) and [ruleset controls](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) document those settings.
3. Register the ordinary authoritative TEST System Docs checkout using the existing local registration. New programme preparation selects committed HEAD, pins the exact revision and contract hashes and verifies the existing isolated cache. A matching explicit revision is optional for `prepare-run`. The legacy raw `prepare` interface requires the registered checkout path in `docs_checkout` and the exact currently committed `docs_revision` in its overnight manifest. Add `git_credentials` and `authority` with the absolute paths to the private scoped GitHub token file and the private authority record. Set `git_author` to `{"name":"Overnight identity","email":"verified Git author address"}`. Give the raw manifest `mode: "overnight"`. Operator options are persisted at `prepare` and are never writable by Oscar. Inspect applicable AGENTS.md before authorising a repository. The controller checks that the fetched main and the selected branch carry exactly the reviewed AGENTS.md bytes. The portable opt-in is the exact `<!-- uk-aq-overnight-authority: system_docs/overnight_development/contract.md -->` line under a scoped authorisation section. The reviewed v1.1 Ops instructions remain recognised by their exact digest. Pin any applicable directory instructions or root override in the repository's optional `agents_files` map of relative path to SHA-256.
4. Set each named project’s `branch` to an exclusive `overnight/<name>`, its `agents_sha256` to the reviewed file digest and its `git` to the allowed subset of `branch`, `commit`, `push`, `pr` and `revert`. Local branch and commit permissions are required for overnight mode. Include exact files or narrow relative prefixes in `read` and `write`. Include `AGENTS.md` in `read`. Declare structural checks as pinned `argv` and `timeout` pairs. Shell and Command Line Tools Python checks run offline with a minimal environment and disposable files. The controller creates dedicated clones outside Dropbox. It fetches protected test main, then starts or resumes the named branch. Failed unpublished edits are restored from recorded snapshots. Published candidate reversal records a Git revert with separate permission. The controller can push the authorised branch and open or reuse a draft PR. Successive pushes update its branch. The broker has no direct-main, force-push or merge verb.
5. Use the required authority record below. Its evidence fields refer to completed inspections and boundary demonstrations for this specific scope. Store it privately after verification. Nothing in the examples activates overnight mode. Perform the local protocol/boundary exercises and a separately authorised, bounded TEST trial before unattended operation.

Use the operation directory printed by `prepare` and copy its `scope_sha256`. Measure the exact values used by the controller with these commands.

```bash
git -C "$test_repo" show origin/main:AGENTS.md | shasum -a 256
git -C "$test_docs" rev-parse HEAD
shasum -a 256 "$(command -v codex)" "$scoped_git_token"
chmod 600 "$scoped_git_token" "$authority_record"
```

The controller reads `$authority_record` as JSON with this shape. Enter a UNIX epoch no earlier than the manifest deadline and within seven days. Manual prepare binds the record to one run. For the proposal path the operator reviews the same capability record and authorises each exact proposal. Rotated credentials and changed Codex binaries require renewed capability evidence.

```json
{
  "scope_sha256": "<value from prepare>",
  "codex_sha256": "<actual binary digest>",
  "credential_sha256": "<private Git token file digest>",
  "expires_at_epoch": 0,
  "evidence": {
    "codex_boundary": "<local evidence path or reference>",
    "test_repository_access": "<verified effective token owner and repository grants>",
    "main_and_merge_protection": "<verified branch rules and bypass review>",
    "system_docs_read_only": "<verified exclusion from write grants>",
    "branch_workflow_permissions": "<verified trigger, credential and environment boundary>",
    "included_only_account": "<verified ChatGPT profile has no paid credit or overage path>",
    "adapter_credentials": "<verified adapter-only TEST permissions, if needed>",
    "shared_test_coordination": "<record of domain locking and rollback plan, if needed>",
    "candidate_execution_boundary": "<evidence that candidate code cannot read operational credentials, if needed>"
  }
}
```

The code checks the scope, fingerprints, asserted evidence and reported main protection. Operator review is required for effective permissions, protected deployment tags, managed macOS preferences, credential scope and hosted enforcement. A local synthetic probe cannot demonstrate all macOS or provider boundaries. This bootstrap verified only the available local boundary and ChatGPT-backed turn path.

## Read-only TEST evidence

Use [Hosted Evidence](HOSTED_EVIDENCE.md) to install reviewed provider profiles, select capabilities in an exact
proposal and check the evidence boundary. Evidence is available to a local-mode investigation with empty write and
Git permissions. It can also accompany a separately authorised overnight candidate workflow. The operation journal
records provider evidence independently of the serving-revision ledger and candidate acceptance.

## Candidate deployment and real TEST operations

Every operation is named in the manifest and is scoped to one `class`, repository, target, shared resource, executable SHA-256, fixed JSON `scope`, `timeout` and `max_calls`. Required `rollback` text is reported and never executed as a command. Supported classes are `deploy`, `validate`, `write`, `migration`, `reconcile`, `backfill`, `inspect` and `rollback`. Set `operations` to an empty object until there is an approved adapter. Candidate deployment requires explicit branch push authority and a structural check at the exact candidate. If task completion requires provider proof, declare `required_operations` on that task as a map from an operation name to `confirmed` or, for validation, `accepted`. The controller checks those receipts for the exact candidate before marking the task complete. Configure operation-specific workload limits, exclusions and acceptance criteria in the fixed `scope`. The adapter must enforce them. Code cannot infer permission to run a migration from deploy authority.

The trusted executable receives one JSON line on stdin with operation ID, run and task, class, repo, exact candidate, target, resource, previous observation, operation scope, deadline, and the rollback revision when applicable. It never receives a candidate checkout on the Mac. Return one JSON receipt on stdout with:

- `operation_id`, `target`, `status` (`confirmed`, `rejected` or `needs_rollback`) and bounded `evidence` describing provider or domain verification.
- `revision` and `previous_revision` as full commit SHAs, or null where inapplicable. Deploy, validate, write, migration, reconcile and backfill evidence must name the exact requested candidate. An inspection can be independent of any candidate. A rollback names the journalled restoration revision and the exact formerly deployed revision. An affirmative deploy or rollback needs both observed revisions. After an exact restoration, the failed deployment remains in history as rolled back and code reversal may proceed if no uncertain mutation remains.
- Optional `provider_id`, `metrics` and `accepted`. Only a real validation adapter can affirm `accepted`, and only for the exact candidate. Use comparable baseline and candidate workloads and identify whether metrics represent billed or estimated costs.

An approved adapter must use the existing domain lock and compare-and-swap semantics for the actual service, verify its own credential target and enforce workload scope. It owns the confirmation that work is safe and authorised to finish after a stop. An unconfirmed operation blocks another mutation of that shared resource. Use a read-only `inspect` capability or validate independently using the domain's recovery procedure. An operator can record the observed outcome:

```bash
python3 "$od/overnight.py" --root "$state" reconcile "$run" "$operation_id" \
  --result needs_rollback --observed-revision "$observed_sha" \
  --evidence "$provider_evidence_reference"
```

That command records evidence. A permitted rollback capability checks the exact previously recorded revision and current verified candidate, then runs the domain rollback. A stopped run will not start a new rollback. Use the domain's operator-managed rollback procedure or explicitly authorise a new recovery run. Preserve the prior run's journal for shared-resource conflict detection.

### GitHub Actions adapter

`github_workflow_adapter.py` is ready for operator installation beside a private `github_workflow_adapter.json`. Pin the executable hash in the manifest and the external JSON SHA-256 in the operation's `scope.adapter_config_sha256`. The private JSON must supply `class`, `target`, `resource`, `candidate_repository` (owner/name), `workflow_repository` (name in the same TEST owner), `workflow` (basename), `workflow_ref` (protected tag), `workflow_commit`, `workflow_sha256`, `token_file`, `artifact_hosts` (approved GitHub artifact storage DNS suffixes) and `max_seconds`. Use a separately scoped Actions token. Authentication headers go only to the GitHub API. The adapter checks that the protected tag resolves to the reviewed workflow commit, rejects a same-named branch, verifies the workflow hash, dispatches the tag, uses GitHub's returned run identity, verifies workflow provenance and reads an operation-specific receipt directly from the run. [GitHub workflow dispatch](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10)

Existing Ops workflows such as Latest Snapshot Cloud Run and Cache Proxy can accept a manual dispatch ref. They check out the dispatched revision and can use deployment credentials when running its scripts. Do not dispatch an arbitrary candidate ref through either workflow. The safe extension is a separately reviewed workflow registered on TEST main and tagged at a protected reviewed commit. Protect the tag from update/deletion and prevent creation of same-named branches. It must accept inputs `operation_id`, `operation_json` and `expected_workflow_revision`, use the operation ID in its run name, and check `github.sha` against that expected revision before any mutation. Trusted orchestration must verify the candidate SHA/ref and use existing deploy steps with TEST-scoped credentials. Separate untrusted build/code execution from credentialed steps and honour the target's environment protections, concurrency, scheduler ownership, and prior revision checks. The trusted workflow must publish the domain receipt as one `overnight-receipt-OPERATION_ID` artifact containing only `overnight-receipt.json`. A failed or abandoned workflow requires domain reconciliation before retry. Existing workflows were inspected and this adapter was implemented. No protected candidate workflow or hosted trial is part of the bootstrap changes.

## Local Oscar bridge

A trusted local launcher may expose only the JSON-lines stdio interface below, bound to one run. Oscar should receive this capability through that launcher, without an arbitrary local shell, operator-file access, a method to launch another program, or direct access to the database or authentication directory. The same macOS login can operate the CLI directly. The bridge itself grants no operator privileges.

```bash
printf '%s\n' '{"id":1,"method":"status"}' '{"id":2,"method":"experiments"}' \
  | python3 "$od/overnight.py" --root "$state" oscar "$run"
```

The run interface supports `status`, `tasks`, `experiments`, `evidence`, `report`, `submit`, `reprioritise`, `steer`, `pause` and `stop`. A submission takes `params.task` with a fresh ID, priority and `template` ID, plus the exact repository, objective, completion, baseline and required receipts or criteria from the approved template. The operator can put unqueued objectives into the manifest's optional `templates` list. The controller checks both template equality and the original task budget. The separate `oscar-propose` interface creates and retrieves drafts for operator review.

Use the [Oscar MCP runbook](OSCAR_MCP.md) to install the optional restricted stdio adapter, review tunnel access, activate it in the existing private ChatGPT plugin and perform TEST acceptance. The controller is usable independently through the operator CLI.

Use the [standalone Oscar billing runbook](OSCAR_BILLING.md) for independent local TEST billing reads through the existing tunnel.

## Rollback and evidence

Use `stop` for a running controller. Preserve the private state directory until reconciling any pending Git or domain operations. A verified push or draft PR is reconciled against its exact remote identity. If independent GitHub evidence proves a pending push or PR had no effect, record that evidence before retrying:

```bash
python3 "$od/overnight.py" --root "$state" reconcile-git "$run" "$git_journal_id" \
  --verified-no-effect --evidence "$provider_evidence_reference"
```

Check the journal ID in the run report. A failed reversal push stays pending and the affected repository waits on resume while independent repositories may continue. When an operator independently verifies the exact reversed branch head, use the same command with `--confirmed-revision "$reversal_sha"` in place of `--verified-no-effect`. If a local commit was interrupted while staged, inspect `git status`, the index and the expected candidate files in the dedicated checkout before continuing. Preserve unrelated changes. A run report records historical deployment and acceptance, plus the latest locally recorded validation for the same resource and revision across runs. Establish current serving state and acceptance through the applicable domain evidence. Avoid resetting a shared branch or deployment from the report alone.

To roll back the controller, stop active work, preserve the private SQLite database and reports, and restore the previous reviewed code or dated source archives. The v1.2 state changes add a nullable task field and separate invocation and diagnostic tables. An older controller can use the existing state for legacy task specifications. Review and authorise fresh legacy-compatible tasks for an older controller because it does not enforce named criteria.
