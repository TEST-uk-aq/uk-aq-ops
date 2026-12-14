# Standalone billing through Oscar MCP

Project ChatGPT and Oscar read the selected environment's reconciled Pacific billing copy over the existing Secure MCP Tunnel.
Each method requires top-level `environment: "TEST"` or `environment: "LIVE"`. Install with only the independently reviewed TEST approval.
Keep LIVE disabled by omitting `--billing-live` until the operator separately authorises that environment after both phased rebuilds and reviews the LIVE reader and resource tuples.
Billing has its own local approval and does not require a controller run, Codex session or overnight allowance.
Standard is the source for service and SKU totals. Detailed supplies resource attribution and overlaps Standard.
The local collector stores integer cost micros, signed credits, net cost, currency and billing dimensions.
The canonical tables and collector projection have no billed CPU, memory or network-transfer quantities or units.
`billing_usage` returns `status: unsupported` with that reason.

## Tool arguments

All arguments are named JSON fields. Dates are `YYYY-MM-DD` in Pacific Time. A window includes `start` and excludes
`end`. It spans 1–31 days, subject to a smaller approved profile cap. All filters are optional and exact.
`project`, `service` and `sku` match billing IDs. They accept up to 255 ASCII letters, digits, dots, underscores
or hyphens, starting with a letter or digit. Detailed reports can filter by `resource_name`,
`resource_global_name`, or both. These accept a simple identifier or a structured GCP resource name of up to
512 characters. Supply an approved short name or global name. Each selector combination must resolve to
one reviewed project, short name and global name. Use `project` or the exact global name to disambiguate
approved short names. The selected identity is applied to both comparison periods.

| Tool | Required | Optional |
| --- | --- | --- |
| `billing_status` | `environment` | None |
| `billing_daily` | `environment`, `start`, `end` | `project`, `service`, `sku`, `limit`, `cursor` |
| `billing_resources` | `environment`, `start`, `end` | `project`, `service`, `sku`, `resource_name`, `resource_global_name`, `limit`, `cursor` |
| `billing_usage` | `environment`, `source`, `start`, `end` | `project`, `service`, `sku` and the Detailed resource selectors |
| `billing_compare` | `environment`, `source`, `baseline`, `comparison`, `group_by`, `currency` | `project`, `service`, `sku`, the Detailed resource selectors, `limit`, `cursor` |

`source` is `standard` or `detailed`. `baseline` and `comparison` each contain `start` and `end` and
must end no later than the current Pacific charge date. `group_by` is `total`, `project`, `service`, `sku` or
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

Run these commands from the reviewed TEST Ops checkout after the operator authorises installation. Use the
currently installed private tunnel profile to identify the active runtime, controller settings, retained
candidate review and TEST billing approval. Keep these files and scopes in place. Review the tunnel
audience and sensitivity with the operator. The stdio hop conveys no independent per-user identity.

~~~bash
umask 077
src="$(pwd -P)/local/overnight_development"
private_root="$HOME/.local/share/uk-aq-overnight-runtimes"
old_runtime='/private/path/to/current/oscar/runtime'
old_approval='/private/path/to/current/billing-mcp.json'
binding_runtime='/private/path/to/current/controller-binding'
runtime="$private_root/oscar-billing-20261214-pacific"
settings="$binding_runtime/oscar-mcp.json"
candidate_review='/private/path/to/current/candidate-review.json'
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

Migrate the previously reviewed TEST approval and paired resource identities into the new private runtime.
Supply the separately verified TEST account in `TEST_ACCOUNT`. This preserves the current profile and credential pins, the approved
report list, and existing limits up to the report maximum. The new approval starts disabled.

~~~bash
"$runtime/venv/bin/python" -B - "$old_approval" "$approval" "$TEST_ACCOUNT" <<'PY'
import json
from pathlib import Path
import sys

previous, target = map(Path, sys.argv[1:3])
old = json.loads(previous.read_bytes())
scope = old["scope"]
if scope.get("provider") != "local_mysql" or scope.get("environment") != "test":
    raise SystemExit("Review the existing TEST standalone approval before migration.")
new = {
    "environment": "TEST",
    "enabled": False,
    "reports": old["reports"],
    "resource_identities": old.get("resource_identities", []),
    "scope": {
        **{key: scope[key] for key in ("profile", "profile_sha256", "credential_sha256")},
        "account": sys.argv[3],
        "max_rows": min(scope.get("max_rows", 100), 25),
        "max_window_days": min(scope.get("max_window_days", 14), 31),
    },
}
with target.open("x", encoding="utf-8") as output:
    json.dump(new, output, indent=2)
    output.write("\n")
PY

/usr/bin/env -i "$runtime/venv/bin/python" -E -s -B "$runtime/controller/oscar_mcp.py" \
  --settings "$settings" --candidate-review "$candidate_review" --billing "$approval" --check-config
~~~

After completing TEST reconciliation and reviewing the audience and preserved resource scope, edit the
new approval to set `"enabled": true` and rerun `--check-config`. Expect `Oscar MCP configuration is valid.`
With the approval enabled this checks the pinned private files, canonical TEST database, account, reader,
socket and driver without opening a MySQL session. An empty resource list withholds all Detailed aliases
and retains the original amounts. Review any additions as complete project/short/global identity tuples.

### Prepare the profile and activate after separate authorisation

The following only stages a copy beside the new runtime. It changes the interpreter and script in the single
existing `main` command and replaces its TEST billing approval path. Tunnel ID, authentication/key reference, listener,
other profile options and the LaunchAgent plist stay in place.

~~~bash
install -m 600 "$profile" "$runtime/tunnel.before.yaml"
"$runtime/venv/bin/python" -B - "$runtime" "$old_runtime" "$candidate_review" "$old_approval" "$approval" <<'PY'
from pathlib import Path
import sys

runtime, old, review, old_approval, approval = map(Path, sys.argv[1:])
text = (runtime / "tunnel.before.yaml").read_text()
for path in ("venv/bin/python", "controller/oscar_mcp.py"):
    before = f'"{old / path}"'
    if text.count(before) != 1:
        raise SystemExit("Existing tunnel command differs. Inspect the private profile before switching.")
    text = text.replace(before, f'"{runtime / path}"')
before = f'--candidate-review "{review}"'
old_billing = f'--billing "{old_approval}"'
if text.count(before) != 1 or text.count(old_billing) != 1 or "--billing-live" in text:
    raise SystemExit("Existing tool approvals differ. Inspect the private profile before switching.")
text = text.replace(old_billing, f'--billing "{approval}"')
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
2. From each intended client call `billing_status {"environment":"TEST"}`. Review Standard and Detailed separately. Compare
   each source's last attempt, success, watermark and observed date bounds against the local reader.
   Verify a missing environment, an unknown environment and an explicit LIVE request are denied.
   The allowed response identifies TEST and the Pacific generation.
3. Call `billing_daily {"environment":"TEST","start":"2026-12-04","end":"2026-12-11","limit":2}`. Follow the cursor with the
   same arguments. Check gross, signed credits and net, invoice months, grouping and currency.
4. Call `billing_resources` for the same dates. Confirm that the approved Latest Snapshot and Breathe London
   Communities identities show both names. Repeat separately using each approved name and project, and
   verify that an unapproved resource selector is rejected without echoing the value. Check withheld and
   unassigned rows separately. Verify that neither the short nor global alias of the withheld Secret Manager
   resource appears anywhere in the response. [Google Detailed billing attribution](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage)
5. In `billing_compare`, use top-level `environment: TEST`, `source: detailed`, the same exact resource selector, `group_by: sku`, the
   observed currency and the completed windows `{"start":"2026-12-01","end":"2026-12-04"}` and
   `{"start":"2026-12-04","end":"2026-12-11"}` in `baseline` and `comparison`. Check each resource
   separately. Compare matching native cost micros, missing-side behaviour, signed credits and daily rates.
   Use Standard with `group_by: service` for broader TEST comparisons. Keep sources separate.
6. Call `billing_usage {"environment":"TEST","source":"detailed","start":"2026-12-04","end":"2026-12-11"}`. Expect explicit
   `unsupported`. Check a historical window with a known coverage gap. Confirm that the tool distinguishes
   stale collection, a date without local facts, unassigned attribution and an empty selector result.
7. Record the reviewed source hashes, plugin audience and redacted results from both clients. Confirm existing
   run, proposal and candidate bindings agree with the pre-switch readback and no billing call starts Codex,
   consumes task allowance or writes controller state. Record any unexercised cases separately.

Use the rebuilt TEST evidence reader for local comparison with the same filters and aligned date bounds. The
example below reads the existing profile in a clean environment and sends a single read-only request to
the installed evidence adapter, without the controller or a Codex session. Leave the output on the Pro.
Use `source: detailed`, `group_by: resource` and the exact `resource_name` to reconcile a Detailed
resource across each comparison window. The earlier reader filters by the short resource name only.
Where that name is ambiguous, compare the matching project totals and verify the global attribution against
the committed collector facts with the same exact identity.

~~~bash
evidence_dir="$HOME/.config/uk-aq-overnight/hosted-evidence-pacific-20261214"
query='{"kind":"local_billing","source":"standard","start":"2026-12-04T08:00:00Z","end":"2026-12-11T08:00:00Z","group_by":"day","limit":50}'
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
