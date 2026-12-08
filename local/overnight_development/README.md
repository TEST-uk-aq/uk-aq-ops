# UK AQ Overnight Development System v1.1

The controller runs on macOS with Python 3.11+ and a compatible Codex CLI. It stores immutable run authority and work state in SQLite, drives Codex over private stdio, and brokers file changes, checks, GitHub operations and TEST operations. The isolated Codex working directory has no project checkout. The controller offers Codex one structured action per turn so it can investigate, edit, validate, retain, revert and continue across experiments. A run continues independently of Oscar.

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

Set the manifest's **deadline** to a future Europe/London instant. Use the correct offset when specifying one, including either `+01:00` or `+00:00` during the autumn overlap. A nonexistent spring-transition time is rejected. Review the paths, tasks, structural check commands and per-run budgets. To explicitly opt out of controller usage monitoring for a local exercise, set `usage` to `{"mode":"disabled","operator_reason":"reason here"}`. Normal ChatGPT limits still apply.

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

The runner generates the installed app-server schema and checks required methods and fields at launch. It requires the responses to confirm the expected sandbox and OpenAI model provider. Code and authentication start in different directories. The Codex process reads its dedicated auth file and has no general network access. Its private loopback CONNECT proxy only accepts the ChatGPT inference and authentication hostnames on port 443. Candidate checks run under a separate deny-by-default Seatbelt profile against a disposable export of the allowed files. They can write to scratch. The file broker rejects credential-like content, protected paths, file links and special files. It supports ranged reads and exact replacements against a recorded digest.

The controller asks for the named allowance bucket and identifies windows by their 300- and 10,080-minute durations. The stop trigger is reserve plus buffer in **percentage remaining**. A missing, expired, unknown or incomplete allowance observation pauses new work in required mode. An observed threshold or denied included usage latches a stop. Reporting can lag and in-flight work may overshoot. The controller keeps objectives and completion conditions in SQLite. On Codex 0.166.0, setting a native goal can start an automatic turn, so the controller disables that behaviour and admits every turn itself.

## Authorise future TEST application work

1. Create a dedicated credential for the **TEST** organisation. Use a fine-grained token restricted to the exact target repositories or a narrowly scoped GitHub App installation token. Allow Contents write and Pull requests write only where the manifest requires them. Grant Actions separately to the deployment client for the specifically required workflow repository. Store credentials in private files with mode `0600`. Do not use the current personal GitHub credential, a general SSH identity, or the `chatgpt-ukaq` connector identity as evidence of local CLI permissions. Exclude System Docs from Git write grants.
2. Verify effective repository rules for that identity. It must be unable to push or merge into TEST `main`, change the reviewed deployment tags, or access LIVE or write System Docs. Verify the installation or fine-grained token resource owner and repositories and review bypass actors, including the app itself. Confirm all branch-triggered workflows and draft PR workflows are compatible with candidate changes and cannot expose private credentials to branch code. Confirm push, PR and workflow permissions independently. A repository returning `main.protected=true` is required by the broker and is only one part of this verification. GitHub [fine-grained credentials](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) and [ruleset controls](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) document those settings.
3. Add `docs_checkout` to the config with the authoritative TEST System Docs checkout path. Add `git_credentials` and `authority` with the absolute paths to the private scoped GitHub token file and the private authority record. Set `git_author` to `{"name":"Overnight identity","email":"verified Git author address"}`. Give the manifest `mode: "overnight"` and `docs_revision` set to the full reviewed System Docs commit. Operator options are persisted at `prepare` and are never writable by Oscar. Inspect applicable AGENTS.md before authorising a repository. The controller checks that the fetched main and the selected branch carry exactly the reviewed AGENTS.md bytes. Pin any applicable directory instructions or root override in the repository's optional `agents_files` map of relative path to SHA-256.
4. Set each named project’s `branch` to an exclusive `overnight/<name>`, its `agents_sha256` to the reviewed file digest and its `git` to the allowed subset of `branch`, `commit`, `push`, `pr` and `revert`. Local branch and commit permissions are required for overnight mode. Include exact files or narrow relative prefixes in `read` and `write`. Include `AGENTS.md` in `read`. Declare structural checks as pinned `argv` and `timeout` pairs. Shell and Command Line Tools Python checks run offline with a minimal environment and disposable files. The controller creates dedicated clones outside Dropbox. It fetches protected test main, then starts or resumes the named branch. Failed unpublished edits are restored from recorded snapshots. Published candidate reversal records a Git revert with separate permission. The controller can push the authorised branch and open or reuse a draft PR. Successive pushes update its branch. The broker has no direct-main, force-push or merge verb.
5. Use the required authority record below. Its evidence fields refer to completed inspections and boundary demonstrations for this specific scope. Store it privately after verification. Nothing in the examples activates overnight mode. Perform the local protocol/boundary exercises and a separately authorised, bounded TEST trial before unattended operation.

Use the operation directory printed by `prepare` and copy its `scope_sha256`. Measure the exact values used by the controller with these commands.

```bash
git -C "$test_repo" show origin/main:AGENTS.md | shasum -a 256
git -C "$test_docs" rev-parse HEAD
shasum -a 256 "$(command -v codex)" "$scoped_git_token"
chmod 600 "$scoped_git_token" "$authority_record"
```

The controller reads `$authority_record` as JSON with this shape. Enter a UNIX epoch no earlier than the manifest deadline and within seven days. A new run, rotated credential, or changed Codex binary requires new evidence.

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
    "adapter_credentials": "<verified adapter-only TEST permissions, if needed>",
    "shared_test_coordination": "<record of domain locking and rollback plan, if needed>",
    "candidate_execution_boundary": "<evidence that candidate code cannot read operational credentials, if needed>"
  }
}
```

The code checks the scope, fingerprints, asserted evidence and reported main protection. Operator review is required for effective permissions, protected deployment tags, managed macOS preferences, credential scope and hosted enforcement. A local synthetic probe cannot demonstrate all macOS or provider boundaries. This bootstrap verified only the available local boundary and ChatGPT-backed turn path.

## Candidate deployment and real TEST operations

Every operation is named in the manifest and is scoped to one `class`, repository, target, shared resource, executable SHA-256, fixed JSON `scope`, `timeout` and `max_calls`. Required `rollback` text is reported and never executed as a command. Supported classes are `deploy`, `validate`, `write`, `migration`, `reconcile`, `backfill`, `inspect` and `rollback`. Set `operations` to an empty object until there is an approved adapter. Candidate deployment requires explicit branch push authority and a structural check at the exact candidate. If task completion requires provider proof, declare `required_operations` on that task as a map from an operation name to `confirmed` or, for validation, `accepted`. The controller checks those receipts for the exact candidate before marking the task complete. Configure operation-specific workload limits, exclusions and acceptance criteria in the fixed `scope`. The adapter must enforce them. Code cannot infer permission to run a migration from deploy authority.

The trusted executable receives one JSON line on stdin with operation ID, run and task, class, repo, exact candidate, target, resource, previous observation, operation scope, deadline, and the rollback revision when applicable. It never receives a candidate checkout on the Mac. Return one JSON receipt on stdout with:

- `operation_id`, `target`, `status` (`confirmed`, `rejected` or `needs_rollback`) and bounded `evidence` describing provider or domain verification.
- `revision` and `previous_revision` as full commit SHAs, or null where inapplicable. An affirmative deploy or rollback needs both observed revisions and must agree with the requested target.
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

The interface supports `status`, `tasks`, `experiments`, `evidence`, `report`, `submit`, `reprioritise`, `steer`, `pause` and `stop`. A submission takes `params.task` with a new ID, priority and `template` ID, copying that template's repository, objective, completion, baseline and required receipts exactly. The operator can put unqueued objectives into the manifest's optional `templates` list. This prevents expanding the authored objective or any per-run budgets. Actual access from Oscar's Dot requires a local bridge that can launch the fixed command and pipe requests. No remote listener is installed.

## Rollback and evidence

Use `stop` for a running controller. Preserve the private state directory until reconciling any pending Git or domain operations. A verified push or draft PR is reconciled against its exact remote identity. If independent GitHub evidence proves a pending push or PR had no effect, record that evidence before retrying:

```bash
python3 "$od/overnight.py" --root "$state" reconcile-git "$run" "$git_journal_id" \
  --verified-no-effect --evidence "$provider_evidence_reference"
```

Check the journal ID in the run report. If a local commit was interrupted while staged, inspect `git status`, the index and the expected candidate files in the dedicated checkout before continuing. Preserve any unrelated change. Use the draft PR and recorded branch, commit and provider identifiers to investigate or revert an accepted candidate. Avoid resetting a shared branch or deployment from the report alone. Source rollback for this bootstrap is removal of the new directory after reviewing the uncommitted files. The controller made no schema or repository environment-variable changes.
