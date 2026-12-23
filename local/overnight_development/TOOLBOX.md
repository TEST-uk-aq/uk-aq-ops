# UK AQ Luna deterministic toolbox

Use the local `uk-aq-luna` entry from [the private installation runbook](DAYTIME.md). Each operation is callable independently of delegation. The CLI and MCP use the same request schemas and Python implementation. Call `archive_ensure` before routine eligible TEST source edits on either Mac. Named structural checks execute offline against a disposable export. Git observations and promotion reports use local evidence.

After operator review and activation of repository policy v2, the seven verified TEST application repositories use shared repository-wide ordinary source eligibility. The local toolbox discovers screened tracked and untracked ordinary source throughout each registered checkout; exact path arrays on individual calls remain bounded transfer selectors, not standing permission lists. `archive_ensure` retains its 40-path call bound and local `archive_enabled` requirement. It now recognises active website HTML/CSS, Dockerfiles and workflow YAML as code-like first-copy candidates under the same dated archive convention; documentation, tests, historical archives and generated content remain exempt. System Docs and LIVE evidence keep their separate read-only routes. Existing v1 registrations preserve their original scopes.

For v2 unfiltered `repo_status`, `repo_changes` and `repo_compare`, `page` advances through screened source paths in ten-path batches; each response reports its source offset and next page. Discovery uses Git's tracked and ignore-aware untracked inventories. Exact per-file identities are read only for the selected page, and larger baseline, archive and handover operations retain their complete-evidence requirements. `repo_changes` with a daytime `job` also pages the complete baseline and newly written paths. Explicit `paths` requests retain their existing per-call limits and comparison behaviour. Coverage counts are per observed batch, so a page is not a claim that the whole repository was inspected in that call.

Registered repository aliases accept the canonical ID and reviewed actual repository slug. When registration proves the mapping unique, the `TEST-` prefixed actual repository slug is also accepted. Toolbox and proposal/admission requests are canonicalized before evidence, reservation, proposal or receipt creation. Ambiguous and unregistered aliases fail closed. Add `"diagnostics": true` to a request for compact per-phase timings, Git subprocess counts and failure categories, lock wait and discovered/inspected/hashed/excluded/omitted file counts. Failed requests and timeouts include diagnostics automatically; ordinary success responses stay compact by default. A complete `archive_ensure` response remains `{"status":"done"}`.

Compatible read-only checkout inspections use shared local advisory locks; archive creation/preparation and delegated writes keep exclusive locks. Reads of the same checkout and reads of different checkouts can proceed concurrently. Lock acquisition is nonblocking and reports `busy` on conflict, with a safe operation or job reference only when local evidence supports it. The locks apply only on this Mac: independent editors, Git commands and Dropbox activity remain covered by exact identity and drift checks, not by a distributed reservation. No operation retries automatically.

## Review the private catalogue

Keep the existing `repositories` entries, their `local_checkout` roots, reviewed instruction revisions, `policy.read` and `policy.write` scopes, and named `policy.checks`. The new optional `toolbox` object sits at the top level of that same catalogue. Its registrations are local manager authority. Executor proposals exclude this object.

The following example is an excerpt to merge into the private catalogue. Replace every example repository, path, hash and timestamp with actual reviewed values. Register the ordinary authoritative TEST System Docs checkout. Contract discovery and development context resolve its committed HEAD directly. Legacy `defaults.docs_revision` values are ignored for new context selection. Supply an explicit revision only when it matches the current registered checkout. Promotion acceptance records still pin the exact revision reviewed for that acceptance.

```json
{
  "toolbox": {
    "repositories": {
      "uk-aq-ops": {
        "untracked": ["tools/new_check.py"],
        "commits": ["1111111111111111111111111111111111111111"],
        "templates": [".github/workflows/example.yml"],
        "operational": ["cloudflare/scheduler/jobs.toml"],
        "check_inputs": {"python-syntax": ["tools/check.py"]},
        "promotion_gates": ["test-operational-acceptance", "domain-contract-review"]
      }
    },
    "contract_areas": {
      "controller": [
        "system_docs/overnight_development/README.md",
        "system_docs/overnight_development/deterministic_toolbox_contract.md"
      ]
    },
    "logs": {
      "controller-invocations": {"kind": "controller_invocations"},
      "controller-operations": {"kind": "controller_operations"},
      "test-operation": {
        "kind": "jsonl_operation_v1",
        "path": "/absolute/private/path/test-operation.jsonl",
        "categories": ["parse", "validation"]
      }
    }
  }
}
```

- Repository-wide discovery uses the reviewed source policy and filters generated, ignored, credential-bearing and protected paths before file inspection. Exact scoped requests remain bounded and follow the same path checks.
- The `commits` list permits exact additional locally available TEST revision IDs. Current committed HEAD is also selectable. Git reads use the trusted macOS Command Line Tools or Xcode Git under the existing Seatbelt boundary.
- List environment-independent templates explicitly under `templates`. Use `operational` for environment-owned settings. The scheduler jobs file is always excluded from promotion.
- For named structural checks, `check_inputs` must equal the complete approved file set needed by that check, within the repo read scope. Use the existing pinned tool profiles for other approved executables and assets. Install the hash-pinned YAML parser with the private runtime for YAML template comparisons.
- Each contract area starts with its applicable README, followed by the exact active contract files. The overview is included automatically. The tools verify the reviewed repository instructions alongside the pin.
- A custom log source points to one reviewed private JSONL file. Each record uses `schema: "uk_aq_test_operation_v1"`, `started_at` and `status`. Optional fields include `id`, `finished_at`, `duration_seconds`, `exit_code`, `count`, `category` and numeric `phases` keyed by registered categories. Output contains typed evidence only.

### Optional committed LIVE evidence

Add a `toolbox.live_sources` entry only when separately approved local evidence exists. The source must be an ordinary checkout with its own local Git object directory and the exact approved LIVE origin. The tool uses the registered commit's Git objects only. `observed_at` is when the operator established the source revision from reviewed evidence. `max_age_seconds` is optional and defaults to 86,400.

```json
{
  "live_sources": {
    "ops-committed": {
      "enabled": true,
      "root": "/absolute/path/to/reviewed-LIVE-ops",
      "owner": "UK-AQ",
      "repository": "uk-aq-ops",
      "revision": "2222222222222222222222222222222222222222",
      "observed_at": "2026-12-15T12:00:00+00:00",
      "paths": ["tools", ".github/workflows", "cloudflare/scheduler/jobs.toml"],
      "templates": [".github/workflows/example.yml"]
    }
  }
}
```

For a promotion report, register the reviewed acceptance and prior promotion evidence in `toolbox.promotion_reviews`. The review binds the exact TEST and LIVE commits, active System Docs revision, approved file set, dated review and every applicable registered domain gate. Each gate value is a screened reference to the operator's retained evidence. Use `kind: "controller_receipt"` with the exact controller `run` and `receipt` where available. Use `operator_attestation` only for separately reviewed real TEST evidence. Its provenance stays visible in the report.

```json
{
  "promotion_reviews": {
    "reviewed-ops-change": {
      "repository": "uk-aq-ops",
      "test_revision": "1111111111111111111111111111111111111111",
      "live_source": "ops-committed",
      "live_revision": "2222222222222222222222222222222222222222",
      "docs_revision": "b6f3ec19cc91034b546fd2af268b0b9f4353ae86",
      "files": ["tools/check.py"],
      "kind": "operator_attestation",
      "reviewed_at": "2026-12-15T12:15:00+00:00",
      "test_acceptance": true,
      "domain_gates": {
        "test-operational-acceptance": "observed-test-run",
        "domain-contract-review": "reviewed-domain-gates"
      },
      "prior_live": {
        "tools/check.py": {
        "sha256": "3333333333333333333333333333333333333333333333333333333333333333",
        "mode": "100644",
        "test_revision": "4444444444444444444444444444444444444444"
      }
      }
    }
  }
}
```

The `prior_live` object records the last common TEST commit, bytes and mode for each existing file. The tool verifies those bytes against current LIVE and requires the prior TEST commit to precede the proposed commit in the same TEST repository. A null entry records separately reviewed absence for a proposed addition. Missing prior evidence requires review. A different current LIVE identity is reported as possibly newer or divergent. Files absent from the approved TEST commit are flagged for separate deletion or rename review. An eligible entry is a complete committed file in the proposed manifest. The report grants no operational authority.

## Choose a function

For CLI calls, use the `luna` wrapper from the installation guide. Pass a small reviewed JSON object via `--request /path/to/request.json`. Use the same JSON fields in MCP. Archive CLI commands take positional repository and exact files; the diagnostic commands also accept `--page`. `luna usage-status` needs no request file.

| MCP function | CLI command | Common request |
| --- | --- | --- |
| `archive_ensure` | `archive-ensure` | Exact `repository` and up to 40 `files`; complete success is only `{"status":"done"}`. |
| `archive_status` | `archive-status` | Exact `repository` and `files`. |
| `archive_prepare` | `archive-prepare` | Same scope, optionally `expected` SHA-256 values for known first pre-change bytes of dirty files. |
| `archive_verify` | `archive-verify` | Same scope, with receipt-backed preservation reported independently of current equality. |
| `repo_status` | `repo-status` | `repository`, optional exact `paths`, `inventory: true`, `page` and optional `diagnostics: true`. |
| `repo_changes` | `repo-changes` | `repository` with `left` and `right`, or `stages: true`, or an exact approved `job` baseline. |
| `file_compare` | `file-compare` | `left_repository`, `left`, `right` and explicit `pairs` of `old` and `new`. Use `diff: true` for one pair. |
| `repo_compare` | `repo-compare` | `left_repository`, endpoints and optional `right_repository` or registered `live_source`. |
| `promotion_check` | `promotion-check` | `repository`, `test_revision`, `live_source`, `live_revision`, exact `files` and `acceptance` reference. |
| `structural_check` | `structural-check` | `repository`, exact `paths`, registered `checks`, and a commit or `worktree` endpoint with reviewed `expected_inputs`. |
| `contract_find` | `contract-find` | `repository`, pinned `revision`, `areas`, `terms`, optional exact contract `paths` and a line range. |
| `config_compare` | `config-compare` | Same selectors as repo comparison plus exact template `paths` and optional `detail_path`. |
| `dependency_find` | `dependency-find` | `repository`, exact seed `files`, optional `paths`, `symbols`, `direction` and bounded `depth`. |
| `log_summary` | `log-summary` | Registered `source`, optional dates, `status`, exact producer `record` or approved `job` as applicable. |
| `usage_status` | `usage-status` | Stored account-level allowance and day/week recorded use. An optional `job` selects its own usage evidence. |
| `development_context` | `development-context` | `repository`, exact `paths`, plus optional `docs_revision`, `areas`, `terms`, `symbols`, `baseline` or `job`, and `snippets`. |

Endpoint names are `head`, `index`, `worktree` and exact approved commit IDs. File comparison also accepts `archive:YYYY-MM-DD` for a TEST archive with an existing exact receipt. LIVE comparisons require exact committed IDs on both sides. Diff pages preserve original line endings and whitespace. Unknown or screened bytes have limited metadata. A truncated scope can be narrowed using explicit paths.

Contract search is case-folded literal matching across the selected routes. It reports the source's authority labels and line numbers. Dependency results distinguish Python AST imports, literal module or configuration references, possible call/reference matches and dynamic dependencies. Configuration comparison supports reviewed JSON, TOML, YAML and CSV name inventories. It returns field shapes, required/default presence, recognised target categories and possible hard-coding line numbers without resolving interpolations. Unsupported or ambiguous formats return incomplete. Corpus-wide dependency completeness, deployed parity and absence of hard-coded configuration remain separate questions.

### Routine pre-change inspection

```sh
luna repo-status --request "$luna_settings/status.json"
luna contract-find --request "$luna_settings/contracts.json"
luna development-context --request "$luna_settings/context.json"
luna archive-status uk-aq-ops tools/check.py
luna archive-prepare uk-aq-ops tools/check.py
luna archive-verify uk-aq-ops tools/check.py
```

Example context request:

```json
{
  "repository": "uk-aq-ops",
  "paths": ["tools/check.py"],
  "areas": ["controller"],
  "terms": ["structural check"],
  "snippets": false
}
```

### After editing

A worktree structural-check request without `expected_inputs` returns the observed input digest and runs no check. Verify that digest and scope before supplying it in a second request. For committed checks the exact approved commit is the input pin.

```sh
luna repo-changes --request "$luna_settings/changes.json"
luna file-compare --request "$luna_settings/file-compare.json"
luna structural-check --request "$luna_settings/structural-check.json"
luna log-summary --request "$luna_settings/operation-report.json"
luna usage-status
luna promotion-check --request "$luna_settings/promotion-report.json"
```

For a live, compact allowance observation of the ordinary Codex account locally signed in on either Mac, run:

```sh
luna codex-usage
```

This argument-free command is informational and independent of the Pro: it reads the local account through that Mac's installed Codex app-server account metadata interface, without a model turn, Pro connection, SSH, controller binding, repository registration or dedicated Luna executor vault. The account may differ between Macs. It reports the five-hour and weekly remaining percentages, exact provider reset date and 24-hour time including seconds and GMT/BST in Europe/London, and the exact London live observation time. Missing windows or failed observations are explicit and exit non-zero. It does not update or replace the Pro executor's allowance, admission, stop or accounting evidence.

Stored `luna usage-status` and `usage_status` reports controller observations and recorded use. The Pro remains the sole Luna executor and the authoritative source for its dedicated executor allowance and exact-job usage. Keep this stored executor evidence separate from the informational local-account result; do not use `luna codex-usage` for Luna admission, reserves, stopping or job accounting.

Usage status uses stored observations and the existing accounting ledger. It can report stale or unavailable observations without opening the authentication vault. Executor token snapshots remain partial without final usage receipts. An account-level percentage can include other activity.

## Acceptance and rollback

Perform acceptance only after separately authorised installation. Exercise both clients with real TEST changes and check the exact scopes, busy and drift responses, archive creation and reuse, a named isolated check, configuration and dependency discovery, real structured report processing and stored allowance. Confirm the index, refs and working tree remain intact across read-only requests. Verify the existing overnight and Oscar behaviour on their reviewed installations. Assess LIVE comparison and report-only promotion with a separately registered, recently observed committed LIVE source and real TEST acceptance evidence, including a divergent-file denial and scheduler settings exclusion. Record actual output size, elapsed time and available usage before making savings claims.

Disable the local MCP entry or return to the prior installed runtime to withdraw the toolbox. Retain private state, receipts and dated archives.

## Stage 2 persistent TEST registration

The reviewed registration is a durable checkout identity and permission ceiling. `registration_status` is targeted by repository (or System Docs by default); `inventory: true` explicitly requests the full registered inventory. `registration_review` and `registration_refresh` return no proposal for ordinary committed HEAD, source, index, instruction or System Docs movement. A changed root, Git origin, reviewed policy, new repository or write/archive eligibility requires an inert exact operator review and the existing private CLI apply. These three MCP functions run locally on both Macs; no registration apply, approval minting or LIVE registration is exposed over MCP or Air delegation.

New local toolbox contract searches and context packs select the current committed TEST System Docs HEAD, with an optional caller revision accepted only when it matches that current selection. Applicable committed AGENTS files are selected for the exact source paths and verified against working-tree bytes. Existing job reports keep their pinned authority. Ordinary local reads do not fetch/pull, inspect uncommitted documentation, auto-register a repository or widen source scope. Both Macs can call local `archive_ensure` under separately enabled reviewed TEST archive eligibility, without Pro connectivity. The Air retains no local Luna executor. Delegated jobs still have their required first copies made by the Pro under local locks.

## Routine one-call TEST archiving

Call `archive_ensure` once with the full bounded list before editing eligible existing source. For example, `luna archive-ensure uk-aq-ops local/overnight_development/overnight.py local/overnight_development/overnight_policy.py`, or call the MCP function with the same repository and files. On complete success the only payload is `{"status":"done"}`. Do not routinely call `archive_status` first or `archive_verify` afterward. The operation checks every file, reuses valid same-day copies without overwriting, creates and verifies missing copies only from established pre-change local bytes, and treats genuine new files and rule-based exemptions as successful no-copy outcomes. An existing manually created or Dropbox-synchronised archive without a controller receipt retains unknown provenance. A dirty source without a valid archive and established pre-change bytes returns an affected-path failure. The detailed `archive_prepare`, `archive_status` and `archive_verify` functions are also available through the local CLI and MCP on both installation profiles for explicit diagnosis or reviewed pre-change evidence. `archive_prepare` accepts reviewed expected hashes when required. The same registration, enablement, conflict, provenance and first-copy checks apply on each Mac.
