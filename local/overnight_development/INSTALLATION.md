# Reusable Luna installation and repository registration

This stage supplies a deterministic versioned installer and a machine-local, explicitly reviewed repository catalogue. It does not activate an installation, add executor permissions, enable LIVE evidence, or implement Air-to-Pro delegation. The full-controller profile retains the executor and Oscar interfaces. The toolbox-client profile serves only deterministic toolbox MCP tools and has no run preparation, launch, management, executor vault, or Oscar interface.

## Prepare and activate a version

Run from a local TEST Ops checkout on macOS with reviewed CPython 3.14, Git and the reviewed `uv` executable on PATH. Preparation uses `uv --no-config pip sync` against the two existing hash-pinned requirements files, permits hash-pinned source distributions when necessary, selects the existing PyPI default index and runs `uv --no-config pip check` before marking the version prepared. The packaged controller, local manager and Oscar entry points must each start successfully with `--help` in the new environment, without reading private bindings or executing a job. This verifies local module imports as well as dependency installation. Failure identifies the installation stage without exposing raw package-manager output. The installer reads only its fixed source file set and exact local origin; it does not fetch. `inspect` prints a source digest and changed-file names. Review those changes and the pinned source revision, then repeat `prepare` with that digest. Preparation creates a fresh private version and virtual environment but does not change `current` or the PATH command.

```bash
cd "/path/to/TEST-uk-aq-ops"
python3 local/overnight_development/install_luna.py inspect \
  --source "$PWD" --profile full-controller
# After the operator has reviewed that exact report:
python3 local/overnight_development/install_luna.py prepare \
  --source "$PWD" --profile full-controller --source-sha256 REVIEWED_SHA256
```

Select `toolbox-client` for a non-executor/client installation. Both profiles use the existing hash-checked MCP/YAML requirements. The evidence-only provider adapters retain their existing separate requirements file and local provider setup; they are not installed by the base toolbox installer. A client install does not need the Pro, dedicated Codex sign-in, controller vault, or overnight scheduler.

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
```

The Codex CLI and IDE extension share this MCP configuration. The desktop app uses the same local Codex configuration. Verify with `codex mcp list`, then refresh/restart the client to load the local tools. See the [Codex MCP setup](https://developers.openai.com/learn/docs-mcp) for its current configuration workflow.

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

1. Copy `repository-registration.example.json` into a private installation directory if the operator requires a separately controlled policy copy. Review the fixed TEST identities and source-directory read/write-eligibility ceilings. System Docs is a separate read-only source. NAEI Data and Sensors Ingest are explicitly unavailable pending identity/role/instruction review. LIVE targets are only templates; both website targets remain distinct and map to the TEST Website.
2. Copy `registration-local.example.json` to `~/.config/uk-aq-overnight/registration.json`. Set `policy` to the installed shared policy, `operator_catalogue` to the existing private controller catalogue, and enter canonical local checkout roots for this host. Keep all roots and local observations private. Keep `archive_enabled` false unless the operator separately enables standalone TEST archives for that registration.
3. Review current identities and drift, then prepare an exact proposal:

```bash
luna registration-status --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$HOME/.local/share/uk-aq-overnight/current/repository-registration.example.json"
luna registration-review --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$HOME/.local/share/uk-aq-overnight/current/repository-registration.example.json" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json"
```

The review reports repo identities, HEAD/index pins, dirty-source counts and exact `AGENTS.md`/override hashes without printing local roots or instruction contents. Inspect every applicable instruction file and the proposed policy. Missing or mismatched repositories remain unavailable; a partial review does not widen scope. A changed root, content pin, instruction or policy requires a new proposal.

4. Refresh is proposal-only and needs the same explicit review. Apply the exact reviewed digest from the review output only after checking it locally:

```bash
luna registration-refresh --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$HOME/.local/share/uk-aq-overnight/current/repository-registration.example.json" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json"
luna registration-apply --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --policy "$HOME/.local/share/uk-aq-overnight/current/repository-registration.example.json" \
  --review "$HOME/.local/state/uk-aq-overnight/registration-review.json" --sha256 REVIEWED_SHA256
```

Apply rechecks all inputs and atomically updates only `toolbox.resolved_catalogue`, the authoritative System Docs pin/root, and a private byte-preserving backup of the existing catalogue. Other objectives, reserves, bindings, permissions, and prior runs are retained. The executor strips the toolbox registry before compiling run authority. Roll back a catalogue apply by restoring the corresponding private backup after stopping toolbox calls, then review the result; runtime rollback is `luna rollback`.

For a catalogue rollback, copy the exact backup basename and hashes from the private review/backup record, then confirm the current catalogue digest before replacing it:

```bash
luna registration-rollback --local "$HOME/.config/uk-aq-overnight/registration.json" \
  --backup catalogue-YYYYMMDDTHHMMSSZ-0123456789ab.json \
  --backup-sha256 REVIEWED_BACKUP_SHA256 --catalogue-sha256 REVIEWED_CURRENT_CATALOGUE_SHA256
```

The operation accepts only a generated private backup name and both exact digests. It restores the prior catalogue bytes atomically and requires registration review again.

To add a repo or update instructions, revise the shared policy only after review, set the machine-local root/selection, run `registration-refresh`, inspect the exact proposal, and explicitly apply its digest. Do not use directory names as authority. Enable a LIVE evidence target only after entering its exact operator-reviewed identity, local ordinary checkout, commit, observation timestamp and allowed committed path list in private configuration. Registration review/apply verifies the commit from local Git objects only; no fetch, worktree/index read or write is performed. LIVE access remains limited to the existing read-only comparison and promotion-report functions. This implementation turn did not inspect LIVE sources.

## Scope and acceptance limits

Registration conveys local read scope only. Its distinct `write_eligible` ceiling is used for archive eligibility only when `archive_enabled` is explicitly true; an exact daytime job still requires its existing fingerprint, trusted operator approval and checkout reservation. The toolbox/client profile refuses shared-checkout archive creation because stage 2 Pro coordination is not implemented. Do not let Sol edit a checkout while Luna owns it. Direct daytime edits remain uncommitted and unstaged; overnight remains isolated. The shared manifest is policy, not registration approval. Each machine reviews its own checkout roots and source identities independently.

After separately approved installation and activation, perform real TEST acceptance: inspect all intended TEST origins and instruction scopes; verify partial/missing/mismatch refusal; compare before/after catalogue fields and existing Oscar/overnight bindings; verify `toolbox-client` cannot list or call executor operations; confirm atomic activation/rollback and pinned legacy execution; then exercise one bounded TEST toolbox call per source scope and exact TEST archive preparation only if enabled. Verify VS Code and Codex desktop MCP calls, no model turn from deterministic calls, and ordinary overnight behavior. LIVE committed-source verification requires a separate operator-initiated local registration and read-only acceptance; it was not performed here.
