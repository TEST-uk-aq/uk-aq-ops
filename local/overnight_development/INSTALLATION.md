# Reusable Luna installation and repository registration

The versioned installer supplies a machine-local, explicitly reviewed repository catalogue. Stage 2 adds restricted daytime delegation and optional standing admission to the full-controller Pro and the toolbox/client Air. Installation, standing policy activation and real acceptance are separate operator actions. The Air has no executor vault, overnight scheduler or Oscar service.

## Preferred single-command installation and upgrade

Use the same committed, clean TEST Ops revision on both Macs. The repository-root script resolves its checkout from its own location, checks the exact TEST origin and committed runtime inputs, and never fetches or pulls Git changes. It requires reviewed CPython 3.14, Git, uv, and the existing private local manager binding. If first-install private settings are not ready, complete the existing setup below and rerun; the installer does not invent or rewrite authority.

On the MacBook Pro, from the TEST Ops checkout:

    ./install_luna.sh --check --controller
    ./install_luna.sh --controller

On the MacBook Air, from the same committed TEST Ops revision:

    ./install_luna.sh --check --toolbox-client
    ./install_luna.sh --toolbox-client

The --check option is read-only. It reports the source and configuration readiness; active work and local-operation reservations are checked again under the trusted locks immediately before activation. A profile mismatch, dirty or untracked installer/runtime input, unsafe private path, active or resumable work, or incomplete local manager binding stops the operation. Ordinary unrelated working-tree changes do not block installation.

The profile command automatically prepares or reuses the exact valid version, verifies dependencies and the local MCP configuration, then verifies the prepared runtime directly before activation. After activation it runs `luna version` and `luna status` through the managed launcher and makes a fresh bounded MCP connection through `luna mcp` to initialise the server and discover its tools. It does not call a tool, model or provider. A healthy same-version install is a no-op. A toolbox-client remains usable without the Pro; unavailable remote delegation is reported separately from local Toolbox readiness. On the Pro, a version-pinned restricted SSH command is inspected but never rewritten; any required version-pin change is a separate reviewed operator action.

The installer preserves private settings, registrations, permissions, policy, allowance accounting, controller history, receipts, retained runtimes and historical job pins. It does not terminate processes or restart Codex or VS Code. Existing MCP sessions can keep using their old runtime after activation; keep them idle and restart Codex desktop and VS Code manually before using the updated runtime. An older session or version-pinned Pro SSH command can continue running its retained code until its separate manual refresh.

Do not invoke the legacy direct `luna prepare` command from another Terminal while the single-command installer is running. A previously installed runtime may use a `Store.prepare` path that does not take the new controller lock; the installer cannot fence that one direct run-creation path. Existing MCP admission and launch paths use the activation reservations, and the installer rechecks active or resumable runs before switching.

Read the installed state or explicitly roll back to the retained previous version with:

    ./install_luna.sh --status
    ./install_luna.sh --rollback

Rollback validates the target, checks quiescence under the same activation locks, verifies the restored runtime and restores the exact pre-rollback activation and managed launcher if verification fails. Prepared and previous versions are retained; do not delete a version needed by a historical run or recovery.

## Prepare and activate a version

The lower-level commands below remain available for explicit diagnosis and recovery. They do not perform the single-command workflow's complete readiness and fresh MCP verification.

Run from a local TEST Ops checkout on macOS with reviewed CPython 3.14, Git and the reviewed `uv` executable on PATH. Preparation uses `uv --no-config pip sync` against the two existing hash-pinned requirements files, permits hash-pinned source distributions when necessary, selects the existing PyPI default index and runs `uv --no-config pip check` before marking the version prepared. The packaged controller, local manager and Oscar entry points must each start successfully with `--help` in the new environment, without reading private bindings or executing a job. This verifies local module imports as well as dependency installation. Failure identifies the installation stage without exposing raw package-manager output. The installer reads only its fixed source file set and exact local origin; it does not fetch. `inspect` prints a source digest and changed-file names. Review those changes and the pinned source revision, then repeat `prepare` with that digest. Preparation creates a fresh private version and virtual environment but does not change `current` or the PATH command.

```bash
cd "/path/to/TEST-uk-aq-ops"
python3 local/overnight_development/install_luna.py inspect \
  --source "$PWD" --profile full-controller
# After the operator has reviewed that exact report:
python3 local/overnight_development/install_luna.py prepare \
  --source "$PWD" --profile full-controller --source-sha256 REVIEWED_SHA256
```

Select `toolbox-client` for a non-executor/client installation. Both profiles use the existing hash-checked MCP/YAML requirements and expose the same local deterministic toolbox, including `archive_ensure`, `archive_prepare`, `archive_status` and `archive_verify` through CLI and MCP. The evidence-only provider adapters retain their existing separate requirements file and local provider setup; they are not installed by the base toolbox installer. A client install does not need the Pro, dedicated Codex sign-in, controller vault, or overnight scheduler. `luna codex-usage` reads the ordinary locally signed-in Codex account independently on either Mac; it requires no controller binding or registration and never supplies executor allowance evidence.

Review the `prepared` report. On first activation, invoke the prepared installer's script by its exact version directory. Later, use the permanent launcher:

```bash
"$HOME/.local/share/uk-aq-overnight/versions/EXACT_VERSION/venv/bin/python" \
  "$HOME/.local/share/uk-aq-overnight/versions/EXACT_VERSION/install_luna.py" activate EXACT_VERSION
luna version
luna status
```

The active runtime is selected by an atomic `current` symlink. Version 1.0.1 validates the target's own clean-source manifest, exact version identity, required baseline modules and safe flat additional module names. It accepts additive compatible inventories without requiring the inventory to equal the currently running installer's file list. Missing required modules or unsupported schema changes require an explicitly reviewed compatible installer. Do not roll back to the incomplete 29-file initial managed build. Previous versions are retained and the prior target is recorded at `previous`. `luna rollback` atomically switches back to that target. To run a legacy/pinned run under its prior runtime, invoke that retained version's Python and `overnight.py` explicitly. Never delete versions while a run or its recovery depends on them. Put `~/.local/bin` on `PATH` in the user's shell startup file without replacing other entries. The installer refuses an unrelated existing `~/.local/bin/luna`.

The permanent MCP launcher is `luna mcp`. Create `~/.config/uk-aq-overnight/manager.json` from [local-manager.example.json](local-manager.example.json), set the exact local `state`, private `operator` configuration, and unique `client` binding, then set mode `0600` and the parent to `0700`. Do not copy Pro state, authentication, or Oscar binding to a client profile. The operator binding continues to point to the existing controller config and catalogue; install does not rewrite those settings.

Codex CLI, Codex in VS Code, and the Codex desktop app use the local stdio server. Add this table to the existing `~/.codex/config.toml` without replacing other settings:

```toml
[mcp_servers.uk-aq-luna]
command = "REPLACE_WITH_ABSOLUTE_PATH_TO_LUNA"
args = ["mcp"]
enabled = true
startup_timeout_sec = 15
tool_timeout_sec = 3900
```

The 3900-second (65-minute) MCP tool timeout allows `job_wait` to wait up to one hour (default 30 minutes). This is a server-wide Codex client timeout, not a change to other controller operations' internal limits. Non-wait restricted SSH responses remain bounded to 180 seconds. On existing installations update only the timeout in the Luna server table on both Macs, preserving other settings. The Codex CLI and IDE extension share this MCP configuration. The desktop app uses the same local Codex configuration. Verify with `codex mcp list`, then refresh/restart the client to load the local tools. See the [Codex MCP setup](https://developers.openai.com/learn/docs-mcp) for its current configuration workflow.

For VS Code's GitHub Copilot harness, use its user-level `~/.copilot/mcp-config.json` (or `COPILOT_HOME/mcp-config.json`) rather than the deprecated editor-managed `servers` format:

```json
{
  "mcpServers": {
    "uk-aq-luna": {
      "type": "stdio",
      "command": "REPLACE_WITH_ABSOLUTE_PATH_TO_LUNA",
      "args": ["mcp"]
    }
  }
}
```

Alternatively add it through VS Code's Agent Customizations → MCP Servers → Copilot Global. No workspace-wide filesystem grant, tunnel, authentication token, or environment variable is required. The editor may show a different configuration flow if using another harness; use that harness's native per-user stdio configuration. See the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

## Register and refresh repositories

1. Copy `repository-registration.example.json` into a private installation directory if the operator requires a separately controlled policy copy. Review the fixed TEST identities and the policy version's source eligibility. Version 1 uses directory/file ceilings; version 2 uses repository eligibility for the seven reviewed applications. System Docs is a separate read-only source. NAEI Data and Sensors Ingest are explicitly unavailable pending identity/role/instruction review. LIVE targets are only templates; both website targets remain distinct and map to the TEST Website.
2. For a new machine registration, set `POLICY` and `CATALOGUE` in your local shell to the absolute paths of the reviewed shared policy and the existing private controller catalogue. Create the settings in the existing mode-`0700` operator configuration directory:

```bash
luna registration-init --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$POLICY" --operator-catalogue "$CATALOGUE"
```

   The command stores the resolved paths and refuses to replace an existing file. An installed policy selected through `current` is pinned to that version's actual policy file. Use the same resolved policy path in the commands below. Enter canonical local checkout roots for this host in the new private settings. Keep `archive_enabled` false until you separately enable standalone TEST archives for that registration.
3. Review current identities and drift, then prepare an exact proposal:

```bash
luna registration-status --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$POLICY"
luna registration-review --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$POLICY" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json"
```

The review reports repo identities, HEAD/index pins, dirty-source counts and exact `AGENTS.md`/override hashes without printing local roots or instruction contents. Inspect every applicable instruction file and the proposed policy. Missing or mismatched repositories remain unavailable; a partial review does not widen scope. A changed root, content pin, instruction or policy requires a new proposal.

4. Refresh is proposal-only and needs the same explicit review. Apply the exact reviewed digest from the review output only after checking it locally:

```bash
luna registration-refresh --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$POLICY" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json"
luna registration-apply --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$POLICY" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json" --sha256 REVIEWED_SHA256
```

Apply rechecks all inputs and atomically updates the reviewed registration and a private byte-preserving backup of the existing catalogue. Version 1 leaves executor scopes unchanged; version 2 updates repository source eligibility as described below while retaining Git, operation and other ceilings. Prior runs keep their exact pins. The executor strips the toolbox registry before compiling run authority. Roll back a catalogue apply by restoring the corresponding private backup after stopping toolbox calls, then review the result; runtime rollback is `luna rollback`.

For a catalogue rollback, copy the exact backup basename and hashes from the private review/backup record, then confirm the current catalogue digest before replacing it:

```bash
luna registration-rollback --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --backup catalogue-YYYYMMDDTHHMMSSZ-0123456789ab.json \
  --backup-sha256 REVIEWED_BACKUP_SHA256 --catalogue-sha256 REVIEWED_CURRENT_CATALOGUE_SHA256
```

The operation accepts only a generated private backup name and both exact digests. It restores the prior catalogue bytes atomically and requires registration review again.

To add a repo or update instructions, revise the shared policy only after review, set the machine-local root/selection, run `registration-refresh`, inspect the exact proposal, and explicitly apply its digest. Do not use directory names as authority. Enable a LIVE evidence target only after entering its exact operator-reviewed identity, local ordinary checkout, commit, observation timestamp and allowed committed path list in private configuration. Registration review/apply verifies the commit from local Git objects only; no fetch, worktree/index read or write is performed. LIVE access remains limited to the existing read-only comparison and promotion-report functions. This implementation turn did not inspect LIVE sources.

## Scope and acceptance limits

Registration conveys persistent source identity and reviewed ordinary source eligibility. Version 1 uses its explicit `write_eligible` ceiling; version 2 uses the repository source mode. TEST archive writes still require `archive_enabled` on that Mac. A daytime job requires its fingerprint and local checkout lock; launch uses either a current operator activated bounded policy or the existing manual approval. Both profiles can call all four local archive functions under the same reviewed authority, while the toolbox/client profile cannot run the Luna executor. Direct daytime edits remain uncommitted and unstaged; overnight remains isolated. The shared manifest is policy, not registration approval. Each machine independently observes its own checkout roots and source identities.

After separately approved installation and activation, perform real TEST acceptance: inspect all intended TEST origins and instruction scopes; verify partial/missing/mismatch refusal; compare before/after catalogue fields and existing Oscar/overnight bindings; verify `toolbox-client` cannot list or call executor operations; confirm atomic activation/rollback and pinned legacy execution; then exercise one bounded TEST toolbox call per source scope and exact TEST archive preparation only if enabled. Verify VS Code and Codex desktop MCP calls, no model turn from deterministic calls, and ordinary overnight behavior. LIVE committed-source verification requires a separate operator-initiated local registration and read-only acceptance; it was not performed here.

## Stage 2 two-Mac upgrade, migration and rollback

First review and commit the complete TEST Ops source set through the ordinary operator workflow. Keep the current installation and all approved runs. On the Pro, from the clean reviewed TEST Ops checkout, run `python3.14 local/overnight_development/install_luna.py inspect --source "$PWD" --profile full-controller`. Review its exact source digest, then run the same script's `prepare --source "$PWD" --profile full-controller --source-sha256 FULL_DIGEST`. It installs a new private version without activation. Use `luna activate PREPARED_VERSION` only after separate operator approval and when the installer reports the controller is quiescent. `luna version` reports the active and previous versions. Existing run pins and the earlier Oscar installation stay in place.

On the Air, use the identical reviewed TEST Ops commit, with `--profile toolbox-client` for `inspect` and `prepare`, then separately activate its prepared version. Keep the Air's existing local registration, no executor repositories and no LIVE evidence registrations. On each Mac, separately enable local TEST archive eligibility for the reviewed registered repositories under the existing operator registration policy; this one-time registration change does not expand executor write permissions. `luna mcp` serves all four local archive functions even when Pro is unavailable. Add `"registration"` to each private manager binding only if its registration file is not at the standard private location. The `registration_status`, `registration_review` and `registration_refresh` MCP calls remain local on both machines; registration apply and rollback remain operator CLI operations. Ordinary committed TEST source, System Docs and AGENTS changes now select current authority for new work without a registration refresh. Existing approved jobs retain their original pins.

For the Pro standing admission setup, use [persistent daytime approval](#upgrade-for-persistent-daytime-approval). Existing version-1 and version-2 policy files and recorded runs retain their earlier semantics.

For Air delegation, copy `delegation-server.example.json` to the Pro's private configuration and `delegation-client.example.json` to the Air's private configuration. Use the same unique Pro instance and Air client identity in both files. The Air's `manager.json` adds only `"delegation": "/absolute/private/path/to/delegation-client.json"`; its local `operator.json` and repository roots remain Air-local. Configure a **separate restricted SSH identity** using the operator's existing local and Tailscale routes. Its Pro `authorized_keys` entry must force the exact installed `overnight_delegation_server.py --settings ABSOLUTE_PRIVATE_SERVER_SETTINGS` command with `restrict`, no pty, no forwarding and no general shell. Keep ordinary operator SSH separate. Both route aliases use the same restricted identity, pinned known host keys and Pro instance. The client sends only the fixed `uk-aq-luna-delegation-v1` marker; the server refuses other original commands. Validate the Pro server with its `--check-config` option and the Air manager with `luna mcp` before accepting a real job. Do not weaken strict host-key checks or make the Pro endpoint public.

The Air prepares a local exact scope baseline, sends it to the Pro for independent comparison and later repeats it at admission. During a delegated job, the Pro executes Luna and makes its required first-copy archives under local locks; Sol leaves that repository alone until execution exits and Dropbox synchronises. Outside a delegated job, either Mac can independently call local `archive_ensure` for an eligible repository. After invocation exit, `job_handover` compares Air and Pro file bytes/modes, staged object IDs, instructions, System Docs and archive identities. A mismatch is reported; it never copies a patch or picks a Dropbox winner. There is no cross-host reservation or release step. The operator coordinates single-writer use of each repository, while different repositories can be developed independently.

Rollback: disable the standing policy on the Pro, remove the Air's optional `delegation` manager binding, then use `luna rollback` separately on each Mac to reactivate its prior private version. Retain previous versions, ordinary TEST working trees, archives, catalogue backups, private state, approved run pins and the Oscar installation. Resolve any active/resumable job and confirm Dropbox handover before switching versions. Older installed releases keep their own reservation state and must be recovered under those pinned versions. A separate registration rollback still requires its exact private backup and digests; no source edit performs that rollback automatically.

## Repository-wide TEST source eligibility (future installation)

This source revision adds repository mode. The v1 policy and already prepared exact-file jobs retain their pinned semantics. Do not activate this mode merely by copying its example files. Use the existing versioned `install_luna.py inspect`, `prepare` and operator-controlled `activate` process above on the Pro and Air only after separate authorisation; keep each previous version for historical jobs. The directory naming migration remains separate.

For both Macs, review `repository-registration.example.json` version 2 and make a private policy copy. Its seven verified TEST application identities have `source_mode: repository` with no directory or filename lists. The two unverified repositories remain unavailable, and System Docs stays committed read-only. In the existing private machine registration, select the seven local TEST checkout roots actually present on that Mac. Set `archive_enabled` individually only after reviewing first-copy authority. Run `registration-review`, inspect the exact identities, instructions, source status and policy digest, then use `registration-apply --sha256 REVIEWED_SHA256`. This preserves a private byte-exact catalogue backup. On the Pro, apply creates any missing daytime executor profiles with no Git or provider permissions; existing profiles retain their branch, Git, operation and check ceilings. On the Air it creates no executor profiles. The review includes the exact catalogue change and requires a fresh digest before apply.

In the Pro's private catalogue, retain each repository's reviewed `daytime_checks` and overnight named checks. The new mode selects daytime checks from actual changed source classes. Python and Markdown need their approved parse/structure checks; a scoped whitespace check is mandatory. Register an approved syntax or structure check for another language where available. An unsupported class is reported in the handover and needs independent structural review before integration. The empty standing `checks` list binds the exact reviewed `daytime_checks` definitions, not the overnight `policy.checks` set. Existing exact-file proposals stay on their original policy and installation pins.

For isolated overnight development, the operator can review the private executor policy of each of the seven registered TEST applications separately. Set `policy.git` to `["branch", "commit"]` and populate `policy.checks` with the repository's existing approved syntax or structural rules and their pinned tool profiles where needed. Keep `policy.read` and `policy.write` as `["."]`; do not add ordinary directory lists. Leave push, PR, deployment and provider operations absent unless separately reviewed. Registration apply preserves existing Git and check ceilings and creates new executor profiles without those permissions, so this private catalogue review is required before a new repository's overnight run. Refresh the existing capability review after the exact policy change. Approved checks receive unchanged ordinary source dependencies and scripts in their isolated check export; the controller still invokes only the pinned check commands inside the existing sandbox. The actual operator `local/overnight_development/overnight-allowance.toml` is excluded from delegated source and Git-ignored; this source correction does not implement its future schedule.

For automatic daytime admission, copy `daytime-policy.example.json` version 2 into the Pro's private `daytime_policy` path. Review the seven repository names, client bindings, model/speed/effort, required archive authority, capability digest, five-hour and weekly reserves/buffers, turn/time/job/aggregate ceilings and expiry. The empty `checks` list means the exact currently reviewed per-repository check set; it is not a check bypass. Leave `mode` as `manual` until a separate operator decision. To enable, set `automatic_bounded`, review the full private file digest and use `daytime-policy-activate --sha256 FULL_POLICY_FILE_SHA256` in the Pro Terminal. This does not reset or extend an existing period. `daytime-policy-disable` withdraws new automatic admissions. Sol can then submit a repository and objective; `files` and `read_files` are optional hints in repository mode. No Git, push, PR, deployment or provider operation follows from this policy.

For a real acceptance run after installation, independently observe the same repository baseline on Air and Pro, make a representative daytime edit discovered after admission, inspect first-copy receipts, applicable structural evidence, exact uncommitted/unstaged handover and paginated `job_report` and diff. Delegated handover pages are assembled and checked against full Pro digests before Air compares its own checkout. Separately exercise an isolated overnight candidate with a newly discovered ordinary source path, its archive and retained-candidate review under explicit Git permissions. Functional TEST validation requires its own operational authorisation. To roll back, first disable standing admission, resolve active work and verify Dropbox handover; then reactivate the previous installed version on each Mac. Use the exact registration backup and `registration-rollback` digest procedure above to restore private catalogue source permissions. Leave working trees, first copies, historical jobs and reports intact.

## Upgrade for persistent daytime approval

After source review and an operator commit, use the same clean TEST Ops revision on both Macs. Preserve the existing runtime versions, state, bindings and restricted SSH settings. Wait for outstanding jobs and Dropbox handover before switching.

On the Pro, run from the TEST Ops checkout:

```sh
python3.14 local/overnight_development/install_luna.py inspect --source "$PWD" --profile full-controller
python3.14 local/overnight_development/install_luna.py prepare --source "$PWD" --profile full-controller --source-sha256 PRO_REVIEWED_SHA256
luna activate PRO_PREPARED_VERSION
luna version
```

On the Air, run from the same committed TEST Ops revision:

```sh
python3.14 local/overnight_development/install_luna.py inspect --source "$PWD" --profile toolbox-client
python3.14 local/overnight_development/install_luna.py prepare --source "$PWD" --profile toolbox-client --source-sha256 AIR_REVIEWED_SHA256
luna activate AIR_PREPARED_VERSION
luna version
```

Use the exact digest from each inspection report and version from each preparation report. If the current Pro SSH forced command references a specific prior version directory, repoint its existing restricted entry to the reviewed new version's interpreter and `overnight_delegation_server.py`. Keep the same settings path, instance, key restrictions and host-key pins. Verify the command using the new Pro version and the existing settings file:

```sh
"$HOME/.local/share/uk-aq-overnight/versions/PRO_PREPARED_VERSION/venv/bin/python" -E -s -B \
  "$HOME/.local/share/uk-aq-overnight/versions/PRO_PREPARED_VERSION/overnight_delegation_server.py" \
  --settings "$luna_delegation_server_settings" --check-config
```

Set `luna_delegation_server_settings` to the exact existing private Pro server settings path. Expect `restricted_pro_binding_ready`. Verify both applications use the existing `luna mcp` entry with `tool_timeout_sec = 3900` on each Mac. Restart Codex desktop and the VS Code Codex extension to reload the server. The ordinary blocking wait requests 1800 seconds. The controller still accepts up to 3600 seconds and leaves 300 seconds of headroom at the maximum on the restricted SSH route and Codex client.

For an already activated version-3 policy, use the [in-place reasoning update](#update-an-existing-standing-daytime-reasoning-policy) below. Preserve the existing file and every unrelated field. For a new persistent policy, use [the version-3 template](daytime-policy.example.json) at the existing operator setting's absolute `daytime_policy` path, with mode `0600` in its private `0700` directory. Copy only the intended existing repositories, effective reserve/buffer settings, finite per-job limits and client IDs. A local client uses `{"transport":"local"}`. For Air use `{"transport":"ssh","instance":"REVIEWED_PRO_INSTANCE"}` with the instance from the existing Pro restricted delegation binding. Set `mode` to `automatic_bounded` for review. Configure any intended standing TEST reads and local execution using the next section. Leave the three aggregate and expiry fields at JSON null for the approved unlimited standing capacity. Policy creation alone leaves automatic admission inactive.

In the Pro's interactive Terminal, using the exact state and operator paths from the existing manager binding:

```sh
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-review
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-activate --sha256 REVIEW_SHA256
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-status
```

Use the combined `review_sha256` returned by the review command and accept the macOS dialog when the displayed TEST boundary is correct. When script execution is selected, activation first checks containment on the Pro for the selected backend. The persistent status should report `automatic_bounded` and `capability_approval: persistent`. There is no proposal or executor invocation during setup. Use `daytime-policy-disable` with the same parameters and local confirmation to revoke new automatic admission. Existing jobs keep their exact scope; use the existing pause/stop controls when needed. After a reviewed runtime upgrade or ordinary committed source/contract advance, verify status and prepare new jobs against the current pins. A changed boundary or incompatible format requires a fresh review. Changes to code-level isolation, path or broker semantics require incrementing the daytime security boundary version when the canonical inputs do not already reflect them.

### Update an existing standing daytime reasoning policy

After reviewing and installing the same new source revision on both Macs as above, update the existing Pro-local version-3 policy in place through the operator review and activation procedure. Existing policies without `default_reasoning_effort` remain readable with their existing permitted efforts. The legacy High preference is used when permitted. Installing the runtime alone does not grant Medium. Preserve the existing policy ID, bindings, repositories, limits, reserves, buffers, allowance settings and other capabilities.

In the Pro Terminal, set `luna_policy` to the existing absolute private `daytime_policy` file identified by the operator binding. The following command is intended for the current automatic version-3 policy with High and Extra High authorised. It refuses a different starting policy and preserves the exact prior bytes in a new private sibling backup.

```sh
python3.14 - "$luna_policy" <<'PY'
import json
import os
from pathlib import Path
import sys
import tempfile

path = Path(sys.argv[1])
if not path.is_absolute() or path.is_symlink() or not path.is_file():
    raise SystemExit("Select the existing private policy file")
if (path.stat().st_mode & 0o077 or path.parent.stat().st_mode & 0o077
        or path.stat().st_uid != os.getuid() or path.parent.stat().st_uid != os.getuid()):
    raise SystemExit("Policy and directory must be private")
original = path.read_bytes()
policy = json.loads(original)
if (policy.get("version") != 3 or policy.get("mode") != "automatic_bounded"
        or set(policy.get("efforts", [])) != {"high", "xhigh"}
        or "default_reasoning_effort" in policy):
    raise SystemExit("Review the existing policy explicitly before updating")
backup = path.with_name(path.name + ".before-daytime-reasoning")
with open(backup, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as handle:
    handle.write(original)
policy["efforts"] = ["medium", "high", "xhigh"]
policy["default_reasoning_effort"] = "high"
with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
    json.dump(policy, handle, indent=2)
    handle.write("\n")
    temporary = handle.name
os.replace(temporary, path)
PY
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-review
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-activate --sha256 REVIEW_SHA256
luna --root "$luna_state" --operator "$luna_operator" daytime-policy-status
codex mcp list
```

Review the combined digest and confirm the exact change locally. A modified policy remains inactive until its new digest is activated. Use the returned `review_sha256` as `REVIEW_SHA256`. Verify the effective status reports High as the default and Medium, High and Extra High as permitted, alongside the previously reviewed limits and capability scope. On both Macs refresh Codex desktop and VS Code to reload `luna mcp`. Call `daytime_policy_status` in the refreshed MCP interface. If the Pro forced SSH command pins a version, update that command as described above before refreshing the Air client. The supported rollback restores the byte-exact prior private policy and reviews and activates it using the appropriate installed version. No overnight policy migration is required.

#### Real acceptance of Air delegation and revised policy

The Air correction removes the accidental executor-configuration requirement from proposal canonicalisation and baseline evidence, using the same installed-profile TEST identity selection as the local toolbox. Keep the Air's existing client-only configuration. The Pro retains its dedicated account pin, authenticated executor, registered checkout, independent admission and allowance checks.

Once both runtimes and the reviewed policy are active, start a bounded representative TEST daytime task from the Air. Confirm `daytime_policy_status` reports the revised default, permitted reasoning levels and the unchanged limits. Prepare with the routine execution settings omitted and observe High in the exact proposal; prepare a separate compatible Medium objective and confirm its exact settings. An explicit Low or an out-of-policy budget must be rejected during preparation with its field-specific diagnostic. Use exact inert proposals and admit only the representative task that should actually run. Demonstrate actual Air-to-Pro admission, `job_wait` invocation exit, the actual requested and reported effort, successful criterion dispositions and verified `job_handover` after Dropbox sync. Independently review changed source, first-copy evidence, named structural checks and the unstaged working-tree state. Prepare an Extra High override on a representative need only when permitted; preparation acceptance alone does not establish execution acceptance. Record any real allowance or authority block separately. No Air executor credentials or installation profile change is required.

For rollback, disable new standing admission, resolve and hand over active work, then run `luna rollback` on each Mac. Restore the previous SSH command if it was version-pinned. If restoring a legacy private policy, use its retained explicit activation process. Keep archived source, job evidence and prior runtime directories.

### Standing TEST reads and local execution

The version-3 template adds `read_only_evidence` and `local_execution`. The previous source-only version-3 file and activation retain their authority. To add either capability, preserve the earlier private policy, set both new fields explicitly, and use the combined Pro review and activation commands above. Keep both maps empty if neither capability is wanted.

- Under `read_only_evidence`, select names from the Pro's reviewed catalogue. For each, use an object with `verified_test_identity: true`, `verified_read_only_grants: true` and a non-secret `reference` to the actual operator check of that target and credential's effective grants. Verify the fixed TEST account, project or database and exact resource against the private profile. Use the existing evidence provider provisioning and exact adapter, profile, credential and interpreter pins. Review output identifies capabilities without dumping private profiles or credential fingerprints. Rerun the combined review when those security-relevant identities, limits or grants change.
- Under `local_execution`, use the native template rule per approved repository. Set `backend` to `native`, choose finite per-job `max_calls` and per-command `timeout` in seconds, and set `tool_profile` to an existing reviewed profile name or null for `sh` and `bash` only. Add `python3`, `node` or other deliberate aliases to the existing controller `tool_profiles` facility, along with the specific installed libraries or assets they require. Use `read_roots` for the minimum additional canonical read-only package directories where necessary, such as an installed Python standard-library directory. Native bindings pin the exact helper executable, capability semantics, tool files and dependency directory identities. No dependency install is triggered. The activation check uses the reviewed Codex 0.166.0 binary and a synthetic command with no model turn.
- Previous version-3 policy records retain their existing scope. Use the combined review and activation above when adding native rules. An explicit legacy `image: null` rule enables Git inspection. A legacy rule with a reviewed image ID uses its separately approved Docker route, which is never selected automatically for a native job.

After installation and separate activation, delegate a meaningful change from the Pro and an independent Air job. Verify blocking wait behaviour and Dropbox handover, unstaged source, archive and named structural evidence. With the native profile, exercise a repository's shell builtin, Python transform or Node handler check against representative local fixtures, including one expected failure and a deliberate timeout. Check the input receipt and that build output stays in scratch. For standing reads, inspect a known TEST Cloud Run revision and corroborate the outcome with a scoped TEST database read. Check refusal outside the reviewed resource or query boundary. Use a separate operator deployment or write only when independently authorised, then use its exact revision or operation ID for real TEST acceptance and diagnosis.

## Stage 1 one-slot queue and documentation proposal pilot

This source introduces a single durable Pro dispatcher, one authenticated slot, additive SQLite queue and draft evidence tables, and separate documentation proposal authority through the existing secure ChatGPT adapter. No runtime activation is implied. The effective coordination policy accepts only one slot. Source installation requires a clean reviewed committed revision and separate operator approval.

Before changing an installed runtime, stop the dispatcher service if present, ensure all queue and execution reservations are safely settled, and use the existing versioned installation procedure. Never discard retained or interrupted work just to pass quiescence. On the Pro run `./install_luna.sh --check --controller` then `./install_luna.sh --controller` after approval. On the Air run `./install_luna.sh --check --toolbox-client` then `./install_luna.sh --toolbox-client` for the same reviewed revision. Update the Pro's exact reviewed forced-SSH runtime pin as needed and restart Codex MCP clients. Prior versions remain available. A rollback requires the dispatcher stopped and queue/ownership quiescent before `luna rollback`; restore the previous tunnel adapter command and private binding if it was changed for this pilot. No credentials or task state are copied between Macs.

### Pro dispatcher activation (separate operator step)

Use the existing private versioned `luna` launcher under a single per-user LaunchAgent. Confirm the state path used by the Pro manager, restricted SSH server and ChatGPT adapter is the launcher's existing private state root. Keep the ordinary separately approved overnight schedule. Its launch reserves the existing sequential programme and closes daytime execution admission at the approved opening time. The daytime queue remains available for inert submissions and resumes automatically after verified overnight settlement.

Create a local operator-owned mode-0600 `~/Library/LaunchAgents/uk.aq.luna-queue.plist` with Label `uk.aq.luna-queue`, `RunAtLoad` true, `KeepAlive` true, and ProgramArguments containing the resolved absolute paths and arguments:

```text
/usr/bin/caffeinate
-i
/absolute/operator/home/.local/bin/luna
queue-dispatch
```

Use operator-resolved home path, no credential or model-supplied values. Load using `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/uk.aq.luna-queue.plist`. Inspect the service with `launchctl print gui/$(id -u)/uk.aq.luna-queue`. Before a future update or rollback, quiesce work then `launchctl bootout gui/$(id -u)/uk.aq.luna-queue`. The installer refuses activation while the dispatcher or unresolved queue reservations are present. Do not run a second dispatcher or create per-task LaunchAgents. A foreground `luna queue-dispatch` is an alternative only when the LaunchAgent is unloaded.

### Acceptance after separate installation and policy activation

1. Confirm capacity one and the local Air `queue_*` tools. Submit an independent authorised task while the Pro is executing; obtain its durable queued receipt without another authenticated session. Disconnect the submitting conversation and verify subsequent automatic progression. Confirm identical submission returns the same task.
2. Queue independent eligible tasks with equal and unequal priorities. Confirm FIFO, reprioritisation, and that an ineligible task records its blocker while another eligible task proceeds. Check same-repository conflicts and safe release.
3. Observe fresh account-wide allowance at actual admission and during work. Confirm stale/unavailable observations wait without an active slot, that a real reset requires new evidence, and that paid-capacity or identity failures block execution. Exercise a scheduled overnight programme with at least two sequential objectives, daytime submission during its active execution, a manager wait and automatic daytime progression after verified overnight settlement. Verify a paused programme retains exclusive mode and a settled manager completion is reported as completed.
4. Exercise queued and active cancellation, pause/resume, and separately approved restart/recovery. Confirm never-launched tasks progress, ambiguous child/lease/operation ownership remains blocked pending reviewed settlement, and no interrupted invocation replays automatically.
5. Configure and activate the documentation-only policy and verified private tunnel audience using OSCAR_MCP.md. From ChatGPT on the Air verify actual submission, status, list, result, exact diff and replacement pagination, cancellation and reprioritisation separately with GPT-6.2 Sol Instant and Medium. Record client and platform confirmation constraints. Review exact changed paths and original/proposed hashes; ChatGPT owns independent publication.
6. Run representative archive ensure and delegated handover on both Macs, then `luna codex-usage` on both Macs to verify the actual London timestamp and elapsed reset countdown.

Future two-slot operation and the separately approved future overnight reset-relative policy are outside this stage.
