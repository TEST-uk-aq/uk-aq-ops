# UK AQ Oscar MCP on the Pro

This TEST adapter runs over stdio and calls the installed controller's restricted JSON-lines interfaces. The controller continues to own task admission, authorisation, the run deadline, budgets, the isolation boundary, evidence and stopping. Oscar can be disconnected while the controller runs. The controller's operator CLI remains available throughout.

The separately approved [standalone TEST billing reports](OSCAR_BILLING.md) use the same tunnel and their own local read-only billing binding. That runbook covers staging, activation, acceptance and rollback for the current MacBook Pro configuration.

## Operator binding and tools

Use a private local directory outside Git, Dropbox and iCloud. Keep the install, virtual environment and settings under the operator's account. Configuration files must be operator-owned regular files with mode `0600` and private parent directories with mode `0700`. Use absolute canonical paths. Keep the existing controller state and Codex profile in their existing separate directories. Keep the tunnel runtime key in its own private file and reference that file from the tunnel profile. Never place it in the adapter settings, tool arguments, shell command text or LaunchAgent.

The settings file requires `state` (an existing controller state directory), `run` (one exact persisted TEST run ID), `controller_config` and `catalogue`. There is no run selector or fallback. The adapter captures the local settings when it starts. The controller configuration and catalogue must stay unchanged for proposal calls until the adapter restarts. The existing run uses its persisted authorised scope.

| Tool | Arguments | Result or effect |
| --- | --- | --- |
| `status` | None | Run ID, status, phase, deadline, invocation timing and safe allowance readings |
| `management` | Optional `page` | Wait ID, reason, entry time, accumulated wait and authorised submission capacity |
| `steering` | Integer `receipt` | Queue and delivery status in the bound run |
| `tasks` | None | Task identities, priorities, progress, authorised objectives and completion dispositions |
| `experiments` | None | Recent experiments, timestamps, revisions, checks, screened findings and recorded acceptance |
| `evidence` | None | Event kinds, broker diagnostic metadata, operation outcomes and Git identities |
| `report` | None | Run, task, experiment and evidence summary |
| `proposal` | `id`, a 32-character lowercase hex ID returned by this binding | Bounded draft summary and authorisation status |
| `propose` | `request` containing named `repositories` and `tasks`, with optional named `operations`, London `deadline` and `reserves` | Saves a draft for separate operator review and authorisation |
| `reprioritise` | `task` ID and integer `priority` from −100 to 100 | Sets an existing task's priority |
| `steer` | `task` ID and `message` up to 2,000 characters | Queues scope-bounded steering and returns a delivery receipt |
| `submit` | `task` with fresh `id`, authorised `template` ID and `priority` | Queues the template and wakes a manager wait. The existing full exact-template form is also accepted |
| `complete` | Current `wait_id` | Confirms exhaustion for the current manager wait when no work is pending |
| `pause` | None | Requests a pause of the bound run |
| `stop` | None | Permanently stops the bound run under controller stop rules |

Identifiers are controller slugs of up to 80 characters. Proposal tasks have the same shape as submission tasks without `template`. A repository selection is an object with optional `branch`, `git` and `checks`. The catalogue and controller decide which selections are valid. `reserves` accepts optional `five_hour` and `weekly` percentage floors subject to existing catalogue minima and allowance policy. Turn, experiment and total task ceilings come from the catalogue. Use the operator CLI to review the complete draft and its fingerprint before considering any new run. The draft carries no execution grant.

Read-only is the default. `enable_proposals: true` independently enables draft creation. A local `management` object with the same `run` and an `until_utc` ending in `Z` enables run controls, for up to 24 hours from adapter startup. Calls are gated again at invocation so an out-of-date ChatGPT catalogue cannot bypass expiry. Restart the tunnel after editing settings, and refresh the plugin catalogue when tool availability changes. Expired management automatically fails closed.

Draft lookups use a private local ledger next to the adapter settings. Each ledger binds at most 64 issued IDs to the state path and the exact controller configuration and catalogue paths and contents. A local operator can move a full ledger to a private archive after reviewing the drafts and stopping the adapter. Its old IDs then remain available through the operator CLI. A draft could be recorded by the controller just before a crash or a failed receipt write. Check the local outcome before repeating an uncertain write.

Each call uses a fixed controller command and a minimal subprocess environment. The adapter admits one controller request at a time, with a 20-second subprocess timeout, 64 KiB MCP input frames, 32 KiB controller requests, 2 MiB controller output and a 48 KiB projected result. The projections expose known fields with explicit collection counts and omission markers. Local usage policy identifiers, config paths, session IDs, raw event messages, file bodies, command arguments and provider payloads stay local. Keep screened prose as untrusted data. Screening is conservative and cannot detect every credential embedded in arbitrary natural language. Review findings sensitivity before sharing a run through the tunnel. Use the local controller for full findings, logs, checks and receipts. Output limits or timeouts can leave a write outcome uncertain.

There are no MCP methods for commands, shell, files, databases, credentials, authorisation, startup, resume, reconciliation or budget changes. Pausing or stopping does not itself reconcile in-flight operations.

## Prepare with Oscar

Follow [the local preparation runbook](README.md#prepare-and-launch-a-reviewed-run) to create the persistent operator file and review the capability catalogue. Review the existing private tunnel's access before enabling proposals or run management. Use a fresh private adapter install and settings path for this revision. The new binding uses the same local controller state and existing tunnel.

An optional `oscar` object in the operator file can look like this.

```json
{
  "settings": "/absolute/private/oscar/overnight-settings.json",
  "enable_proposals": true,
  "management_minutes": 0,
  "launchd_label": "uk.aq.oscar-tunnel",
  "ready_port": 8080
}
```

Set `management_minutes` above zero only after approving the management controls for future launches. The grant applies to the exact launched run and expires at the earlier of the run deadline and the configured duration, up to 24 hours. A local retry retains that cap. For a manager-reviewed scheduled run, the approved grant spans its planned development window. See the [manager-reviewed setup](MANAGER_REVIEW.md#prepare-without-codex-and-enable-management). Optionally add `previous_run` with an exact local run ID whose screened experiment findings you approve for sharing through this tunnel. Choose it explicitly after reviewing sensitivity. The adapter gets no history selector.

Run `odctl stage-oscar` for a proposals-only initial binding, or `odctl stage-oscar "$run"` to bind an exact existing run read-only while testing the setup. Point the existing reviewed tunnel command at this revision's private `oscar_mcp.py` and the new fixed settings path. Keep the previous tunnel profile and runtime for rollback. Use `--check-config`, then restart the separately approved existing tunnel and refresh the plugin's tool catalogue. The launcher reloads that same LaunchAgent after later binds when `launchd_label` is set. Set `ready_port` to the port of the existing loopback readiness listener to verify the reload. For a foreground tunnel, reconnect it to load the staged settings. A process with stale settings stops serving its old binding.

| Tool | Arguments | Result |
| --- | --- | --- |
| `objectives` | Optional `page` | Reviewed objective names, bounded descriptions, permitted profile names and allowance minima |
| `prepare_run` | `request` using the same JSON shape as the local CLI | Exact inert proposal ID and fingerprint |
| `preflight` | Adapter-issued proposal `id` | Recorded preparation checks, baseline revisions and capability review status |
| `previous_findings` | Optional `page` | Screened newest-first experiment findings from the exact locally selected previous run |

With this binding, use `prepare_run` for new proposals and `proposal` for readback. The optional `start_at` is included in the exact proposal. After local approval and queueing, `status` reports the planned time and waiting reason. The existing `stop` tool cancels a scheduled run while its management grant is active. The controller synchronises its private TEST Git caches within the bounded preparation call. If a cold cache exceeds the MCP timeout, inspect the preparation log and use the same local `prepare-run` command to continue with the objects already cached. Use the local full proposal view and `launch-run` for operator approval and startup. The MCP interface carries no operator approval or launch command. The existing tunnel's stdio path provides no independently authenticated operator action for granting either. Oscar can continue to use its enabled management tools after verifying that `status` shows the intended run.

## Review access before activating

In the Platform tunnel settings and ChatGPT plugin settings, verify the exact existing tunnel ID, its association with the intended personal workspace, the principals who can use it, the plugin's private visibility and the clients allowed to invoke it. Include Oscar and the project ChatGPT only where both are intended. Review any other app, workspace share or product route attached to the tunnel. Verify the key's restrictions from its existing metadata without opening the key file. Keep tool confirmation enabled for writes. Use only read-only mode while any of these checks are unresolved.

The tunnel authenticates the local runtime to the OpenAI control plane and uses Platform organisation and ChatGPT workspace access. The `No authentication` plugin setting supplies no additional MCP caller identity. Stdio in tunnel-client 0.0.22 cannot receive a forwarded OAuth bearer token or authenticate a ChatGPT caller independently. Assess the sensitivity of even read-only results under OpenAI's app authentication guidance. For any write mode, explicitly record the operator's decision about whether the verified, single-operator workspace and restricted tool confirmations are sufficient for the authorised TEST exercise. If per-user authentication is required, keep writes disabled until an operator-approved, OAuth-validating HTTP MCP ingress that forwards only authorised calls to this stdio adapter is available and verified. Changing the plugin auth radio button alone cannot provide that check over this stdio hop.

[Secure MCP Tunnel access controls](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Tunnel-client 0.0.22 authentication boundaries](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/architecture.md#authentication-artifact-flow-and-egress) · [OpenAI plugin authentication guidance](https://developers.openai.com/plugins/build/auth)

## Manual foreground activation

Run the following from the reviewed TEST Ops checkout. Start with the default read-only binding. Use a fresh install directory for a different source revision. The example assumes the installed `python3` is CPython 3.14 and `uv` is available.

```bash
umask 077
oscar_src="$(pwd -P)/local/overnight_development"
oscar_dir="$HOME/.config/uk-aq-oscar"
install -d -m 700 "$oscar_dir" "$oscar_dir/controller"
install -m 600 "$oscar_src"/overnight*.py "$oscar_dir/controller/"
install -m 600 "$oscar_src"/oscar_mcp*.py "$oscar_src/oscar_billing.py" "$oscar_dir/controller/"
install -m 600 "$oscar_src/requirements-oscar-mcp.txt" "$oscar_dir/controller/"
python3 -m venv "$oscar_dir/venv"
uv --no-config pip sync --python "$oscar_dir/venv/bin/python" --require-hashes \
  --default-index https://pypi.org/simple "$oscar_dir/controller/requirements-oscar-mcp.txt"
uv --no-config pip check --python "$oscar_dir/venv/bin/python"

# First install only. Keep any existing operator settings.
test -e "$oscar_dir/oscar-mcp.json" || install -m 600 \
  "$oscar_src/oscar-mcp.example.json" "$oscar_dir/oscar-mcp.json"
test -e "$oscar_dir/tunnel.yaml" || install -m 600 \
  "$oscar_src/tunnel-client.oscar.example.yaml" "$oscar_dir/tunnel.yaml"
"${EDITOR:-/usr/bin/vi}" "$oscar_dir/oscar-mcp.json" "$oscar_dir/tunnel.yaml"
```

Set the state and exact completed run `20261211T195900Z_overnight_c247419c`, and the chosen private controller config and catalogue. In `tunnel.yaml`, substitute the existing tunnel ID, the existing runtime key **file path**, the private venv Python, the installed `oscar_mcp.py` and the settings path. Keep the quoted absolute paths, the clean `/usr/bin/env -i` launch and loopback-only health listener. Confirm the runtime key and its containing directory are private. The lock pins the SDK to 2.3.0 and includes hashes for its dependencies. On Intel the transitive `cryptography` package may build from source and require Command Line Tools, Rust and OpenSSL. [Cryptography installation prerequisites](https://cryptography.io/en/stable/installation/#building-cryptography-on-macos)

```bash
/usr/bin/env -i "$oscar_dir/venv/bin/python" -E -s -B "$oscar_dir/controller/oscar_mcp.py" \
  --settings "$oscar_dir/oscar-mcp.json" --check-config
tunnel-client --version
```

Save the existing demo invocation or its private profile reference for rollback. In its foreground terminal, press **Ctrl-C**. In the operator terminal, start the new profile with the same existing tunnel ID.

```bash
oscar_tunnel="$(command -v tunnel-client)"
/usr/bin/env -i "$oscar_tunnel" doctor --profile-file "$oscar_dir/tunnel.yaml" --explain
/usr/bin/env -i "$oscar_tunnel" run --profile-file "$oscar_dir/tunnel.yaml"
```

From a second terminal, check readiness.

```bash
curl --fail --silent --show-error http://127.0.0.1:8080/readyz
```

In [ChatGPT Plugins](https://chatgpt.com/#settings/Connectors), open **UK AQ Overnight Controller**, then its details or **Manage → Tools** and select **Refresh** or **Scan Tools** where offered. Check the discovered names before using the plugin. If this personal workspace lacks a refresh action, use **Add custom MCP server** with **Connection → Tunnel**, select the same existing tunnel, use the reviewed auth setting, scan and install a replacement private plugin. Disable or disconnect the stale demo plugin once the replacement is verified. Re-select the updated plugin in the project and Oscar, and use a fresh conversation for discovery. The exact personal-workspace control labels may vary. [Custom MCP plugin setup and tool controls](https://developers.openai.com/api/docs/guides/custom-mcp-server)

### Foreground rollback

Press **Ctrl-C** in the permanent adapter tunnel terminal. To disable Oscar access, disconnect or disable the plugin. To restore the established demo instead, restart the saved demo invocation with its original private profile. If it used the embedded legacy stub, the equivalent command is the following. Use `--embedded-stateless-mcp-stub` instead if that was the original flag. Refresh tools again only if restoring demo use.

```bash
tunnel-client run --profile-file "$oscar_demo_profile" --embedded-mcp-stub
```

Set `oscar_demo_profile` to the pre-switch private demo profile containing the original tunnel settings. If the demo was started without a profile, use the original invocation and its existing key reference. Rolling back the tunnel leaves the controller and its state in place. Use the operator CLI for any needed run control.

## Persistent macOS service after acceptance

Use a per-user LaunchAgent with the tested read-only profile explicitly set. Keep one tunnel runtime active. Stop the foreground tunnel with **Ctrl-C** before loading the agent. Verify the private settings omit `management` and have `enable_proposals` false before service installation.

```bash
umask 077
oscar_dir="$HOME/.config/uk-aq-oscar"
oscar_label=uk.aq.oscar-tunnel
oscar_service="gui/$(id -u)"
oscar_plist="$HOME/Library/LaunchAgents/$oscar_label.plist"
mkdir -p "$HOME/Library/LaunchAgents"
python3 - "$oscar_plist" "$oscar_label" "$(command -v tunnel-client)" "$oscar_dir" <<'PY'
from pathlib import Path
import plistlib
import sys

plist, label, binary, directory = sys.argv[1:]
profile = Path(directory) / "tunnel.yaml"
log = Path(directory) / "launchd.log"
with open(plist, "xb") as handle:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": ["/usr/bin/env", "-i", binary, "run", "--profile-file", str(profile)],
        "RunAtLoad": True,
        "KeepAlive": True,
        "Umask": 0o077,
        "StandardOutPath": str(log),
        "StandardErrorPath": str(log),
    }, handle)
PY
plutil -lint "$oscar_plist"
launchctl bootstrap "$oscar_service" "$oscar_plist"
launchctl print "$oscar_service/$oscar_label"
curl --fail --silent --show-error http://127.0.0.1:8080/readyz
```

The per-user service starts at login. It owns only the tunnel and its adapter child. To restart the profile after a reviewed read-only update, use `launchctl kickstart -k "$oscar_service/$oscar_label"`. To unload and prevent later login startup, move the definition outside the LaunchAgents directory after unloading. Then use the foreground rollback above if needed. [Apple launchd management](https://support.apple.com/guide/terminal/script-management-with-launchd-apdc6c1077b-5d5d-4d35-9c19-60f2397b2369/mac)

```bash
launchctl bootout "$oscar_service/$oscar_label"
oscar_disabled="$(mktemp -d "$oscar_dir/disabled-launchagent.XXXXXXXX")"
mv "$oscar_plist" "$oscar_disabled/"
```

## Operational acceptance

1. **Completed run.** Bind the read-only adapter to `20261211T195900Z_overnight_c247419c`. From Oscar and the project ChatGPT call `status`, `tasks`, `experiments`, `evidence` and `report`. Compare the ID, disposition, elapsed time, completion evidence and available revisions against the local CLI. Check that no local paths, raw file excerpts, authentication data or provider payloads appear. Ensure no management controls are listed, including after reconnecting. Use the existing run only for reads.

   ```bash
   oscar_state='/absolute/path/to/the/existing/private/controller-state'
   oscar_run=20261211T195900Z_overnight_c247419c
   "$oscar_dir/venv/bin/python" "$oscar_dir/controller/overnight.py" \
     --root "$oscar_state" report "$oscar_run"
   ```

2. **Scratch draft.** After the write access review, bind an operator-approved catalogue with a `scratch` profile, enable `enable_proposals`, restart and refresh. Call `propose` with the payload below, or substitute the real approved profile name and choose its supported checks. Let the catalogue supply deadline and budgets. Call `proposal` using the returned ID. Verify the fingerprints and that `authorised_run` is null, including after a restart. Check that an unknown profile is rejected and the completed run is unchanged. Review the draft locally without authorising it.

   ```json
   {
     "request": {
       "repositories": {"scratch": {}},
       "tasks": [{
         "id": "oscar-scratch-review",
         "repo": "scratch",
         "objective": "Review a small run-owned scratch example.",
         "completion": "Record the review outcome and any limitations.",
         "priority": 5
       }]
     }
   }
   ```

   ```bash
   "$oscar_dir/venv/bin/python" "$oscar_dir/controller/overnight.py" \
     --root "$oscar_state" proposal "$oscar_proposal_id"
   ```

3. **Management exercise.** Use a separately reviewed and locally authorised TEST exercise with an admissible task, an approved unqueued template and a small existing task budget. Bind both `run` fields to that exercise only and set a short UTC expiry using `date -u -v+30M '+%Y-%m-%dT%H:%M:%SZ'`. Add the two values under `"management": {"run": "<exercise run ID>", "until_utc": "<UTC timestamp from date>"}`, restart and refresh. Confirm an authenticated intended operator can use the controls under the reviewed access decision, and that callers outside the approved audience cannot reach them. Reprioritise the existing task, queue one bounded steer and submit a fresh ID with the operator-provided exact template fields. Verify the values and acceptance locally. Ask for a changed template or an over-budget task and verify refusal. Exercise pause and then stop, with stop last because it is permanent. Verify the effects and write refusal after expiry, including from a stale plugin catalogue. If the exercise runs Codex, start it separately through the existing operator process under its exact authorised scope.

4. **Denials and independence.** Verify discovery and direct negative MCP calls for `start`, `resume`, `authorise`, `reconcile`, file/SQL/shell operations, budget edits and a different run ID. In a separately authorised active TEST exercise, close the tunnel or disable the plugin, then observe continued authorised controller work or normal completion through the local CLI and logs. Reconnect, check the same run and elapsed-time evidence, and return the profile to read-only. Record access review, run and proposal IDs, redacted receipts, base Git revision and installed file hashes, controller status and the exercised results. Mark any step you could not demonstrate as pending.

## Local validation

```bash
cd "$oscar_src"
"$oscar_dir/venv/bin/python" -E -s -B -m unittest -v test_oscar_mcp
```

The targeted checks use temporary scratch controller state. They cover fixed routing, tool availability and expiry, malformed or over-scope inputs, template matching and task budget, proposal isolation and durability, credentials absent from the child environment, timeout and output bounds, and output projection. They prepare scratch records and exercise scoped state changes without launching Codex.

## Review retained TEST candidates

Candidate review has a separate local approval. Enable it after reviewing the existing tunnel audience and
the original source scopes and their sensitivity. Both tools are hidden by default. Review can serve approved
candidates from stopped runs. Run binding, proposal settings and management grants use their existing paths.

### Install a version-specific runtime

After separately approving the installation, run from the reviewed TEST Ops checkout. The source manifest pins
the installed implementation, including a reviewed working-tree version. Retain the existing runtime, state,
Git objects, venv, settings, tunnel key and authentication vault.

~~~bash
umask 077
src="$(pwd -P)/local/overnight_development"
runtime="$HOME/.config/uk-aq-oscar/retained-review-20261213"
mkdir -m 700 "$runtime" || exit 1
install -d -m 700 "$runtime/controller"
install -m 600 "$src"/overnight*.py "$src"/oscar_mcp*.py "$src/oscar_billing.py" "$runtime/controller/"
install -m 600 "$src/requirements-oscar-mcp.txt" "$runtime/controller/"
(cd "$runtime/controller" && shasum -a 256 *.py requirements-oscar-mcp.txt) > "$runtime/source-sha256.txt"
python3 -m venv "$runtime/venv"
uv --no-config pip sync --python "$runtime/venv/bin/python" --require-hashes \
  --default-index https://pypi.org/simple "$runtime/controller/requirements-oscar-mcp.txt"
uv --no-config pip check --python "$runtime/venv/bin/python"
approval="$runtime/candidate-review.json"
install -m 600 "$src/candidate-review.example.json" "$approval"
~~~

Set each source's private state directory and the exact private repository root recorded for that source. For each
candidate enter a local ID, source, exact run, task, experiment number, full TEST repository identity and commit.
The approval supports up to 24 candidates across four sources. An earlier installation with its own durable state
can be a separate source. For the same recorded state, the optional <code>earlier_repositories_roots</code> array
can bind up to two exact private earlier Git roots. Review uses only their expected TEST cache or dedicated
branch for the recorded candidate. Leave this array empty until the earlier root is verified and approved.

The following read-only lookup yields the run, task and experiment for the known revisions. Repeat it only for an
explicitly selected earlier state directory. Keep this output local. A source with an uncheckpointed WAL or
rollback journal is temporarily unavailable. Retry after the ordinary controller connection checkpoints and
closes. An absent egress revision in one cache is inconclusive.

~~~bash
state="/absolute/private/controller-state"
python3 -B - "$state" <<'PY'
import json
from pathlib import Path
import sqlite3
import sys

p = Path(sys.argv[1]).resolve(strict=True) / "state.sqlite3"
for suffix in ("-wal", "-journal"):
    sidecar = p.with_name(p.name + suffix)
    if sidecar.exists() and sidecar.stat().st_size:
        raise SystemExit("Wait for the source state to be checkpointed.")
revisions = ("e402eaf7f94adb197bd735569cb197adac068368",
             "db49884e1fcfbb6ff976a78b3d6c33a067d7ea27",
             "0c36f0eaf10b9a064c3c4949f0697d42966f3be5")
with sqlite3.connect(p.as_uri() + "?mode=ro&immutable=1", uri=True) as db:
    db.row_factory = sqlite3.Row
    rows = db.execute("""
        SELECT e.run,e.task,e.number AS experiment,e.candidate,e.baseline,e.status,
               json_extract(r.config,'$.test_owner') || '/' || t.repo AS repository,
               json_extract(r.config,'$.repositories_root') AS repositories_root
        FROM experiments e JOIN runs r ON r.id=e.run
        JOIN tasks t ON t.run=e.run AND t.id=e.task
        WHERE e.candidate IN (?,?,?) ORDER BY e.run,e.task,e.number
    """, revisions)
    for row in rows:
        print(json.dumps(dict(row)))
PY
vi "$approval"
~~~

Set <code>enabled</code> to <code>true</code> after reviewing all entries. An approval file change invalidates
the old adapter's approval hash until reconnect. The separate startup argument survives ordinary run rebinding.

~~~bash
settings="/absolute/private/current/oscar-mcp.json"
reviewctl() {
  "$runtime/venv/bin/python" -E -s -B "$runtime/controller/overnight.py" "$@"
}
reviewctl retained-candidates --approval "$approval" --page 1
reviewctl candidate-diff --approval "$approval" communities-timer --file-page 1 --hunk-page 1
/usr/bin/env -i "$runtime/venv/bin/python" -E -s -B "$runtime/controller/oscar_mcp.py" \
  --settings "$settings" --candidate-review "$approval" --check-config
~~~

Expect JSON on stdout and a bounded local receipt on stderr from each review command. Receipt logs contain
identities and outcomes. Keep them private.

### Reload and verify the existing tunnel

Use the service's actual label, profile path and readiness port. Copy the existing profile and edit only its
controller MCP command. Keep the existing tunnel ID, key file reference, trust settings and loopback listener.
Use the absolute runtime, settings and approval paths from above in the command.

~~~text
/usr/bin/env -i "<runtime>/venv/bin/python" -E -s -B
"<runtime>/controller/oscar_mcp.py" --settings "<settings>" --candidate-review "<approval>"
~~~

~~~bash
label=uk.aq.oscar-tunnel
service="gui/$(id -u)/$label"
launchctl print "$service"
profile="/absolute/private/current/tunnel.yaml"
ready_url="http://127.0.0.1:8080/readyz"
tunnel_client="$(command -v tunnel-client)"
install -m 600 "$profile" "$runtime/tunnel.before.yaml"
install -m 600 "$profile" "$runtime/tunnel.next.yaml"
vi "$runtime/tunnel.next.yaml"
/usr/bin/env -i "$tunnel_client" doctor --profile-file "$runtime/tunnel.next.yaml" --explain
staged="$(mktemp "$profile.review.XXXXXX")"
install -m 600 "$runtime/tunnel.next.yaml" "$staged" && mv -f "$staged" "$profile"
launchctl kickstart -k "$service"
curl --noproxy '*' --fail --silent --show-error --retry 5 --retry-connrefused "$ready_url"
~~~

For a foreground tunnel, stop its original process and start the copied profile with
<code>/usr/bin/env -i "$tunnel_client" run --profile-file "$runtime/tunnel.next.yaml"</code>. Keep one connection
with the existing tunnel ID. Refresh the private MCP catalogue and open fresh project ChatGPT and Oscar conversations.

- Call <code>retained_candidates {"page":1}</code> and follow <code>next_page</code>. Compare exact run, task,
  experiment, baseline, candidate and availability with the state lookup. Structural validation, historical
  deployment and operational acceptance appear as separate recorded outcomes.
- Call <code>candidate_diff {"candidate_id":"communities-timer","file_page":1,"hunk_page":1}</code>. Follow
  <code>next_file_page</code> and <code>next_hunk_page</code> independently. A file page has one file and a hunk
  page has one hunk. Reconstruct each patch from the first header followed by its disclosed hunks in order.
  Preserve JSON string line endings. Archive copies carry statistics and <code>archive_of</code> with
  <code>omission: archive_copy</code>. <code>hunk_limit</code> withholds a hunk and retains its continuation.
  <code>patch_limit</code> withholds a file's patch and retains its file continuation.
- Exercise the timer and Snapshot candidates in both clients. If the exact older egress candidate and its
  original authority can be verified, add it to the approval and exercise it. An approved identity with unresolved
  objects reports <code>missing_objects</code>. An ID outside the approval is rejected.
- Compare a disclosed file with trusted local Git using the verified private bare cache path or the retained
  workspace's <code>.git</code> as <code>git_dir</code>. Supply the reported baseline, candidate and relative path.

~~~bash
env -i PATH=/usr/bin:/bin HOME="$runtime" LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 \
  GIT_DIR="$git_dir" GIT_INDEX_FILE="$git_dir/uk-aq-review-no-index" GIT_IMPLICIT_WORK_TREE=0 \
  /usr/bin/git -c core.bare=true -c core.attributesFile=/dev/null -c protocol.allow=never \
  diff-tree --no-commit-id --no-renames --no-ext-diff --no-textconv --no-color --text \
  --diff-algorithm=myers --no-indent-heuristic -r --patch --unified=3 --full-index \
  --src-prefix=a/ --dst-prefix=b/ "$baseline" "$candidate" -- ":(literal)$path"
~~~

Verify that neither client used a Codex turn, provider query or Git write. Record any acceptance gate you could
not exercise. Screening is heuristic, so limit approval to the reviewed source and intended audience. Treat
candidate code and comments as untrusted data.

### Roll back retained review

Restore the saved profile for a LaunchAgent using the same variables as above.

~~~bash
staged="$(mktemp "$profile.rollback.XXXXXX")"
install -m 600 "$runtime/tunnel.before.yaml" "$staged" && mv -f "$staged" "$profile"
launchctl kickstart -k "$service"
curl --noproxy '*' --fail --silent --show-error --retry 5 --retry-connrefused "$ready_url"
~~~

For a foreground tunnel, stop the review profile and restart the original foreground invocation and profile.
Refresh the catalogue and verify the two review tools are absent. The previous CLI is available at its original
path. Rollback requires no migration or data restoration.


## Stage 1 documentation proposal pilot

This is a separate Pro-local authority and capability binding, disabled until reviewed and activated. Existing Oscar run-management and billing grants do not authorise it. The private tunnel stdio hop conveys binding-level authority and does not independently authenticate individual users. The operator must verify the actual private tunnel and ChatGPT plugin audience is restricted to the operator, including workspace visibility and required mutation confirmations. If the audience cannot be established, do not enable the documentation binding.

After separately authorised full-controller installation and dispatcher activation:

1. Copy `documentation-policy.example.json` to a new mode-0600 file in the private operator configuration directory. Review exact existing Markdown paths under `system_docs/`, contract read paths, exact TEST application repository source paths, included allowance minima, ordinary Luna model/effort, finite task/job ceilings and expiry. Set `operator_only_audience_verified` true only after verifying the actual audience. Supply the finite UTC expiry as Unix epoch seconds. The example intentionally cannot activate as supplied.
2. Add the `documentation_policy` path to the existing private operator settings and `documentation_binding` to its existing `oscar` object. Set the binding to the policy's exact `binding` value. Preserve prior settings and the binding's configured state, billing and management grants. Use `luna documentation-policy-review` and, following trusted local operator review, `luna documentation-policy-activate --sha256 EXACT_REVIEW_SHA256`. `luna documentation-policy-disable` revokes new documentation admissions; existing exact task results remain readable while the audience binding remains approved.
3. Use the standard `luna stage-oscar [RUN]` path to stage the reviewed private Oscar settings with the separate documentation binding. For a tunnel using a separately installed Oscar adapter, update its existing fixed private stdio command to the reviewed full-controller Luna version's `venv/bin/python -E -s -B oscar_mcp.py --settings <existing private Oscar settings>`, using absolute installed paths and preserving any separately approved existing billing/review arguments. Run that adapter's `--check-config` before restarting the existing tunnel service. Preserve the previous command for rollback. Use the existing private tunnel and LaunchAgent; no new listener, tunnel key or credential is required.
4. Refresh the existing private UK AQ Overnight Controller plugin tools in ChatGPT. The documentation-specific tools are `documentation_submit`, `documentation_list`, `documentation_status`, `documentation_result`, `documentation_diff`, `documentation_cancel`, and `documentation_reprioritise`. Verify Instant and Medium separately; accept any platform confirmation requirement.

`documentation_submit` requires an exact client request ID, objective, explicit committed `docs_revision`, and selected permitted `documents` (optional priority). The Pro independently resolves its registered System Docs checkout and accepts the baseline only if it matches committed HEAD. A stale request reports the observed revision and requires fresh preparation. Ordinary committed advancement requires no change to the documentation capability policy. The same ID and request return its existing task; divergent content under that ID is rejected. Submission is inert, and remains available during another independent execution. The dispatcher performs fresh policy, source, account and allowance admission.

`documentation_result` provides findings, source/contract references, baseline revision and exact original/proposed SHA-256 identities. Retrieve subsequent `page` values shown by `next_page` when needed and check the same `result_sha256` across pages. Findings and references may be distributed across pages. `findings_state` identifies recorded, absent or historically unavailable findings. `documentation_diff` returns paginated exact text for `view=diff` or `view=replacement`; use every page with the same content digest and verify original/result identities. ChatGPT independently reviews against current GitHub System Docs and applies the reviewed exact content where its authorised GitHub interface supports it. Reject stale baselines and intervening conflicts. No model-generated publication or Luna GitHub credentials are required. If the available ChatGPT tool cannot apply exact content deterministically, retain the reviewed proposal and report the publication interface limitation.

All draft source is untrusted data. The authoritative System Docs checkout remains read-only; application source is read from explicitly reviewed committed TEST paths. The broker writes only authorised private draft files, with exact compare-and-swap evidence and structural checks. No arbitrary shell, provider operations, application changes or publication are exposed.
