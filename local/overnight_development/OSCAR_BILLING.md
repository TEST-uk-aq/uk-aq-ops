# Standalone TEST billing through Oscar MCP

Project ChatGPT and Oscar can read the MacBook Pro's committed billing copy over the existing Secure MCP Tunnel.
Billing has its own local approval and does not require a controller run, Codex session or overnight allowance.
Standard is the source for service and SKU totals. Detailed supplies resource attribution and overlaps Standard.
The local collector stores integer cost micros, signed credits, net cost, currency and billing dimensions.
The canonical tables and collector projection have no billed CPU, memory or network-transfer quantities or units.
`billing_usage` returns `status: unsupported` with that reason.

## Tool arguments

All arguments are named JSON fields. Dates are `YYYY-MM-DD` in UTC. A window includes `start` and excludes
`end`. It spans 1–31 days, subject to a smaller approved profile cap. All filters are optional and exact.
`project`, `service` and `sku` match billing IDs. They accept up to 255 ASCII letters, digits, dots, underscores
or hyphens, starting with a letter or digit. Detailed reports can filter by `resource_name`,
`resource_global_name`, or both. These accept a simple identifier or a structured GCP resource name of up to
512 characters. Supply an approved short name or global name. Each selector combination must resolve to
one reviewed project, short name and global name. Use `project` or the exact global name to disambiguate
approved short names. The selected identity is applied to both comparison periods.

| Tool | Required | Optional |
| --- | --- | --- |
| `billing_status` | None. Send `{}`. | None |
| `billing_daily` | `start`, `end` | `project`, `service`, `sku`, `limit`, `cursor` |
| `billing_resources` | `start`, `end` | `project`, `service`, `sku`, `resource_name`, `resource_global_name`, `limit`, `cursor` |
| `billing_usage` | `source`, `start`, `end` | `project`, `service`, `sku` and the Detailed resource selectors |
| `billing_compare` | `source`, `baseline`, `comparison`, `group_by`, `currency` | `project`, `service`, `sku`, the Detailed resource selectors, `limit`, `cursor` |

`source` is `standard` or `detailed`. `baseline` and `comparison` each contain `start` and `end` and
must end no later than the current UTC date. `group_by` is `total`, `project`, `service`, `sku` or
`resource` (Detailed only). `currency` is one three-letter uppercase currency code. Changes are comparison
minus baseline in micros. Percentages divide that difference by the absolute baseline and are null for
zero baselines. A missing side stays null. When durations differ, per-day values divide observed costs by
requested calendar days, with a null rate for missing totals or gaps in account-level date coverage.
The comparison is descriptive. Execution-normalised rates require billed execution quantities.

Paged tools default to 15 rows and accept 1–25, subject to the reviewed profile's cap. Pass `next_cursor` as
`cursor` with the same arguments to continue. Start again if the approval or collection metadata has changed.
`more` and `page_limited_by` explain incomplete pages, including the 18,000-byte page limit or 25,000-row
continuation cap. A separate read-only database snapshot is used for each page. Detailed resource rows show
both names only for an approved complete identity. A withheld row keeps its amounts and carries
`resource_attribution: withheld` and `dimensions_withheld: true` with its identifying fields set to null.
Both resource columns must be null in the source for `resource_attribution: unassigned`. Identical withheld
markers can represent distinct underlying groups. Unscoped Detailed comparisons at project, service or SKU
grain withhold group identifiers because the groups can contain unapproved resources. Use Standard for
labeled service and SKU comparisons across the account. Detailed omits provider descriptions.
Coverage describes observed usage dates for the whole account.
It cannot establish finality or that a selected project or resource had costs on every date.

## Stage a version-specific private runtime

Run these commands from the reviewed TEST Ops checkout after operator approval to install. The Pro currently
runs `uk.aq.oscar-tunnel` with `~/.config/uk-aq-oscar/tunnel.yaml` and the `main` stdio command from
runtime `287e9b90b576`. The command uses the separately managed `5771d50b4af3/oscar-mcp.json` binding and
`287e9b90b576/candidate-review.json`. Keep those paths and the previous runtime. Review the actual existing
audience, private plugin visibility and sensitivity of the five report types. The installed stdio hop does
not convey independent per-user identity. Leave the approval disabled if the intended audience cannot be established.

~~~bash
umask 077
src="$(pwd -P)/local/overnight_development"
private_root="$HOME/.local/share/uk-aq-overnight-runtimes"
old_runtime="$private_root/287e9b90b576"
binding_runtime="$private_root/5771d50b4af3"
runtime="$private_root/oscar-billing-20261213-resource-disclosure"
settings="$binding_runtime/oscar-mcp.json"
candidate_review="$old_runtime/candidate-review.json"
catalogue="$binding_runtime/catalogue.json"
approval="$runtime/billing-mcp.json"
profile="$HOME/.config/uk-aq-oscar/tunnel.yaml"
tunnel_client=/usr/local/bin/tunnel-client
service="gui/$(id -u)/uk.aq.oscar-tunnel"
ready_url=http://127.0.0.1:8080/readyz

mkdir -m 700 "$runtime" || exit 1
install -d -m 700 "$runtime/controller"
install -m 600 "$src"/overnight*.py "$src"/oscar_mcp*.py "$src"/oscar_billing.py "$runtime/controller/" || exit 1
install -m 600 "$src/requirements-oscar-mcp.txt" "$runtime/controller/"
git rev-parse HEAD > "$runtime/base-revision.txt"
(cd "$runtime/controller" && shasum -a 256 *.py requirements-oscar-mcp.txt) > "$runtime/source-sha256.txt"
"$old_runtime/venv/bin/python" -B -m venv "$runtime/venv"
~~~

The Pro's reviewed dependency environment already contains the Intel build of `cryptography` pinned by the
Oscar lock. Seed the new, separate venv with the reviewed package files using the same Python interpreter,
then sync against the lock. This permits the new PyMySQL wheel to be installed with its recorded hash and
avoids rebuilding the reviewed Intel dependency. Keep both environments private.

~~~bash
old_packages=$("$old_runtime/venv/bin/python" -B -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
new_packages=$("$runtime/venv/bin/python" -B -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
test -d "$old_packages/mcp" && test -d "$new_packages" &&
  cp -pR "$old_packages/." "$new_packages/" &&
  uv --no-config pip sync --python "$runtime/venv/bin/python" --require-hashes \
    --default-index https://pypi.org/simple "$runtime/controller/requirements-oscar-mcp.txt" &&
  uv --no-config pip check --python "$runtime/venv/bin/python"
~~~

If the sync or package check fails, stop staging and keep the current service. A clean lock install is also
supported with the Pro's Python and the package build prerequisites in the [Oscar MCP runbook](OSCAR_MCP.md).

Copy the reviewed `local-billing` scope from the current private capability catalogue to the new approval.
The scope pins the existing TEST socket reader profile and password file. This copies references and existing
pins without printing credentials. The approval starts disabled. The reports list is the approved report
scope. Remove any reports the intended audience should not receive.

~~~bash
"$runtime/venv/bin/python" -B - "$src/billing-mcp.example.json" "$catalogue" "$approval" <<'PY'
import json
from pathlib import Path
import sys

template, catalogue, target = map(Path, sys.argv[1:])
approval = json.loads(template.read_bytes())
approval["scope"] = json.loads(catalogue.read_bytes())["operations"]["local-billing"]["scope"]
with target.open("x", encoding="utf-8") as output:
    json.dump(approval, output, indent=2)
    output.write("\n")
PY

/usr/bin/env -i "$runtime/venv/bin/python" -E -s -B "$runtime/controller/oscar_mcp.py" \
  --settings "$settings" --candidate-review "$candidate_review" --billing "$approval" --check-config
~~~

Expect `Oscar MCP configuration is valid.` After the audience and scope review, run
`"${EDITOR:-/usr/bin/vi}" "$approval"`. Keep `resource_identities` empty for default withholding.
To approve Latest Snapshot or Breathe London Communities, verify each exact tuple against the established
private local reader and committed TEST collector facts. Add one complete entry per reviewed service.
Replace all example values before approval.

~~~json
{
  "project_id": "example-project",
  "resource_name": "example-service",
  "resource_global_name": "//run.googleapis.com/projects/example-project/locations/example-region/services/example-service"
}
~~~

Only add tuples approved for the intended private audience. The companion names in an unapproved,
incomplete or ambiguous tuple stay withheld. Set `"enabled": true` after review and run the same
`--check-config` command again. This checks private files, profile pins,
the local socket path and dependency availability without connecting to MySQL or starting MCP. Use a local
editor that preserves the file's private permissions. The original controller settings, proposal history and
candidate-review approval remain in use. Passing only `--billing "$approval"` is also supported for local
billing-only acceptance without a controller binding.
An invalid or missing billing approval causes the combined adapter to omit billing tools and log a local
diagnostic. `--check-config` rejects the invalid approval.

### Prepare the profile and activate after separate authorisation

The following only stages a copy beside the new runtime. It changes the interpreter and script in the single
existing `main` command and appends the billing flag. Tunnel ID, authentication/key reference, listener,
other profile options and the LaunchAgent plist stay in place.

~~~bash
install -m 600 "$profile" "$runtime/tunnel.before.yaml"
"$runtime/venv/bin/python" -B - "$runtime" "$old_runtime" "$candidate_review" "$approval" <<'PY'
from pathlib import Path
import sys

runtime, old, review, approval = map(Path, sys.argv[1:])
text = (runtime / "tunnel.before.yaml").read_text()
for path in ("venv/bin/python", "controller/oscar_mcp.py"):
    before = f'"{old / path}"'
    if text.count(before) != 1:
        raise SystemExit("Existing tunnel command differs. Inspect the private profile before switching.")
    text = text.replace(before, f'"{runtime / path}"')
before = f'--candidate-review "{review}"'
if text.count(before) != 1 or "--billing " in text:
    raise SystemExit("Existing tool approvals differ. Inspect the private profile before switching.")
text = text.replace(before, f'{before} --billing "{approval}"')
with (runtime / "tunnel.next.yaml").open("x", encoding="utf-8") as output:
    output.write(text)
PY

plutil -lint "$HOME/Library/LaunchAgents/uk.aq.oscar-tunnel.plist"
/usr/bin/env -i "$tunnel_client" doctor --profile-file "$runtime/tunnel.next.yaml" --explain
~~~

Keep doctor output private. Proceed with the profile switch only after the operator separately authorises
activation. The comparison aborts if the installed profile changed during staging.

~~~bash
cmp -s "$profile" "$runtime/tunnel.before.yaml" || exit 1
staged=$(mktemp "$profile.billing.XXXXXX") || exit 1
install -m 600 "$runtime/tunnel.next.yaml" "$staged" && mv -f "$staged" "$profile" || exit 1
launchctl kickstart -k "$service" || exit 1
launchctl print "$service" | awk '/state =|pid =/{print}'
curl --noproxy '*' --fail --silent --show-error --retry 5 --retry-connrefused "$ready_url"
~~~

Expect a running LaunchAgent and HTTP 200 from `/readyz`. In ChatGPT open **Plugins → UK AQ Overnight
Controller → Manage tools** and refresh or scan the tools. Review the five approved billing names, the
expected existing controller and candidate tools, and any management expiry. For a workspace-managed
catalogue use its admin tool discovery settings. Open fresh conversations in project ChatGPT and Oscar
and select the existing private plugin. [OpenAI custom MCP tool discovery and refresh](https://developers.openai.com/api/docs/guides/custom-mcp-server)

### Real TEST acceptance

1. With the approval disabled in a private scratch copy, check that a direct call to a billing tool is rejected
   and the tool is absent from discovery. Use the enabled approval with only `--billing` to confirm the
   same `billing_status` tool can read the data without any controller settings. Send `{"sql":"SELECT 1"}`
   to `billing_status` and use a 32-day window for `billing_daily`. Both must be invalid without a database query.
2. From each intended client call `billing_status {}`. Review Standard and Detailed separately. Compare
   each source's last attempt, success, watermark and observed date bounds against the local reader.
3. Call `billing_daily {"start":"2026-12-04","end":"2026-12-11","limit":2}`. Follow the cursor with the
   same arguments. Check gross, signed credits and net, invoice months, grouping and currency.
4. Call `billing_resources` for the same dates. Confirm that the approved Latest Snapshot and Breathe London
   Communities identities show both names. Repeat separately using each approved name and project, and
   verify that an unapproved resource selector is rejected without echoing the value. Check withheld and
   unassigned rows separately. Verify that neither the short nor global alias of the withheld Secret Manager
   resource appears anywhere in the response. [Google Detailed billing attribution](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage)
5. In `billing_compare`, use `source: detailed`, the same exact resource selector, `group_by: sku`, the
   observed currency and the completed windows `{"start":"2026-12-01","end":"2026-12-04"}` and
   `{"start":"2026-12-04","end":"2026-12-11"}` in `baseline` and `comparison`. Check each resource
   separately. Compare matching native cost micros, missing-side behaviour, signed credits and daily rates.
   Use Standard with `group_by: service` for broader TEST comparisons. Keep sources separate.
6. Call `billing_usage {"source":"detailed","start":"2026-12-04","end":"2026-12-11"}`. Expect explicit
   `unsupported`. Check a historical window with a known coverage gap. Confirm that the tool distinguishes
   stale collection, a date without local facts, unassigned attribution and an empty selector result.
7. Record the reviewed source hashes, plugin audience and redacted results from both clients. Confirm existing
   run, proposal and candidate bindings agree with the pre-switch readback and no billing call starts Codex,
   consumes task allowance or writes controller state. Record any unexercised cases separately.

Use the established v1.3 reader for local comparison with the same filters and aligned date bounds. The
example below reads the existing profile in a clean environment and sends a single read-only request to
the installed evidence adapter, without the controller or a Codex session. Leave the output on the Pro.
Use `source: detailed`, `group_by: resource` and the exact `resource_name` to reconcile a Detailed
resource across each comparison window. The earlier reader filters by the short resource name only.
Where that name is ambiguous, compare the matching project totals and verify the global attribution against
the committed collector facts with the same exact identity.

~~~bash
evidence_dir="$HOME/.config/uk-aq-overnight/hosted-evidence-v1.3"
query='{"kind":"local_billing","source":"standard","start":"2026-12-04T00:00:00Z","end":"2026-12-11T00:00:00Z","group_by":"day","limit":50}'
/usr/bin/env -i "$runtime/venv/bin/python" -E -s -B - "$catalogue" "$evidence_dir" "$query" <<'PY'
import json
from pathlib import Path
import subprocess
import sys

catalogue, runtime = map(Path, sys.argv[1:3])
scope = json.loads(catalogue.read_bytes())["operations"]["local-billing"]["scope"]
request = {"operation_id": "local-billing", "target": "local-billing", "scope": scope,
           "query": json.loads(sys.argv[3]), "budget_seconds": 10}
response = subprocess.run(
    [str(runtime / "venv/bin/python"), "-E", "-s", "-B", str(runtime / "controller/overnight_evidence.py")],
    input=json.dumps(request).encode(), capture_output=True, timeout=14, check=True, env={},
)
receipt = json.loads(response.stdout)
if receipt["status"] != "confirmed":
    raise SystemExit("Local billing reader could not confirm the query.")
print(json.dumps(receipt["data"], indent=2))
PY
~~~

## Disable billing or roll back the runtime

For a billing-only shutdown set `"enabled": false` in the approval, reload the existing LaunchAgent, check
readiness, refresh the tool catalogue and verify the five tools are absent. Calls through the old adapter
instance also reject an edited approval hash.

If readiness or tool behaviour fails after the switch, restore the retained tunnel profile. Confirm the
current profile is the staged billing version before restoring so later operator changes are preserved.

~~~bash
cmp -s "$profile" "$runtime/tunnel.next.yaml" || exit 1
staged=$(mktemp "$profile.rollback.XXXXXX") || exit 1
install -m 600 "$runtime/tunnel.before.yaml" "$staged" && mv -f "$staged" "$profile" || exit 1
launchctl kickstart -k "$service" || exit 1
curl --noproxy '*' --fail --silent --show-error --retry 5 --retry-connrefused "$ready_url"
~~~

Refresh the plugin catalogue and confirm the prior tool set and bindings in both clients. Keep the prior
and staged runtime directories available for inspection. Rollback uses the original private settings and
requires no database migration or data restoration.
