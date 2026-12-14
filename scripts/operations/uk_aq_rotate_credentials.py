#!/usr/bin/env python3
"""UK AQ credential rotation: read-only destination planning.

Run locally as the operator. This revision deliberately has no apply mode.
No credential values, command output, provider response bodies or raw errors
are emitted. Neither files nor remote resources are changed.
"""

import argparse
import configparser
import csv
import json
import os
import plistlib
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

EDGE = "UK_AQ_EDGE_ACCESS_TOKEN_SECRET"
R2_ID = "CFLARE_R2_ACCESS_KEY_ID"
R2_SECRET = "CFLARE_R2_SECRET_ACCESS_KEY"
SUPABASE = "SUPABASE_ACCESS_TOKEN"
KEYS = (EDGE, R2_ID, R2_SECRET, SUPABASE)
SCOPES = ("TEST", "LIVE")
LOCAL_FILES = (".env", ".env.gcp", ".env.supabase")
CF_CONFIG = (
    "UK_AQ_DOMAIN_CLOUDFLARE_ACCOUNT_ID",
    "UK_AQ_CACHE_CLOUDFLARE_ACCOUNT_ID",
    "UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID",
    "UK_AQ_DOMAIN_CLOUDFLARE_API_TOKEN",
    "UK_AQ_CACHE_CLOUDFLARE_API_TOKEN",
    "UK_AQ_R2_CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_API_TOKEN",
)
LOCAL_NAMES = set(KEYS + CF_CONFIG + ("UK_AQ_ENV_NAME",))
SAFE_NAME = re.compile(r"^[A-Za-z0-9_.:/@ -]{1,300}$")
ENV_LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
PROBLEMS = []


def name(value):
    if isinstance(value, str) and SAFE_NAME.fullmatch(value):
        return value
    return "[unrecognised metadata]"


def problem(label):
    PROBLEMS.append(label)
    print("CHECK REQUIRED:", label)


def command(args, label, cwd=None):
    """Capture all output; callers extract only whitelisted metadata."""
    env = dict(os.environ)
    for key in ("GH_DEBUG", "DEBUG", "CLOUDSDK_CORE_LOG_HTTP",
                "GIT_TRACE", "GIT_TRACE_CURL", "GIT_CURL_VERBOSE"):
        env.pop(key, None)
    env.update(GH_PROMPT_DISABLED="1", CLOUDSDK_CORE_DISABLE_PROMPTS="1",
               GIT_TERMINAL_PROMPT="0")
    try:
        result = subprocess.run(args, cwd=cwd, env=env,
                                stdin=subprocess.DEVNULL, capture_output=True,
                                text=True, timeout=120, check=False)
        if result.returncode != 0:
            problem(label + " (exit " + str(result.returncode) + ")")
            return None
        return result.stdout
    except (OSError, subprocess.SubprocessError, UnicodeError):
        problem(label + " (command unavailable or timed out)")
        return None


def json_command(args, label):
    out = command(args, label)
    if out is None:
        return None
    try:
        return json.loads(out)
    except ValueError:
        problem(label + " (unexpected JSON)")
        return None


def read_env(path, wanted):
    """Simple literal dotenv assignments only, never source shell code."""
    if not path.exists():
        return {}
    if not path.is_file() or path.is_symlink():
        problem("Non-regular configuration file: " + name(str(path)))
        return {}
    found = {}
    try:
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                match = ENV_LINE.match(line.rstrip("\r\n"))
                if not match or match[1] not in wanted:
                    continue
                key, value = match.groups()
                if value.startswith(("'", '"')):
                    quote = value[0]
                    end = value.find(quote, 1)
                    if end < 0 or value[end + 1:].strip().lstrip("#").strip() and not value[end + 1:].strip().startswith("#"):
                        problem("Unsupported quoted assignment: " + name(str(path)) + " " + key)
                        continue
                    value = value[1:end]
                else:
                    value = re.split(r"\s+#", value, maxsplit=1)[0].strip()
                if key in found:
                    problem("Duplicate assignment: " + name(str(path)) + " " + key)
                    continue
                if not value or "$" in value or any(c in value for c in "\r\n\0"):
                    problem("Empty or non-literal assignment: " + name(str(path)) + " " + key)
                    continue
                found[key] = value
    except (OSError, UnicodeError):
        problem("Could not read configuration: " + name(str(path)))
    return found


def repo_slug(repo):
    out = command(["git", "remote", "get-url", "origin"],
                  "Git remote metadata: " + name(repo.name), cwd=repo)
    if not out:
        return None
    m = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                     r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?",
                     out.strip())
    if not m:
        problem("Unrecognised GitHub origin: " + name(repo.name))
        return None
    return m[1]


def repo_map(repo):
    path = repo / "config/uk_aq_github_env_targets.csv"
    if not path.is_file() or path.is_symlink():
        return set()
    try:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            return {r["key"] for r in csv.DictReader(handle)
                    if r.get("target") == "secret" and r.get("key") in KEYS}
    except (OSError, UnicodeError, csv.Error, KeyError):
        problem("Unreadable environment mapping: " + name(repo.name))
        return set()


def compare(key, value, scope, baseline):
    same = value == baseline[scope].get(key)
    other = SCOPES[1] if scope == SCOPES[0] else SCOPES[0]
    cross = value == baseline[other].get(key)
    return ("matches own Ops" if same else "DIFFERS from own Ops") + (
        "; matches other environment Ops" if cross else "")


def gh_secrets(slug, scope, mapped):
    label = "GitHub " + slug
    entries = json_command(["gh", "secret", "list", "--repo", slug, "--app",
                            "actions", "--json", "name"], label + " repository secrets")
    if not isinstance(entries, list):
        return
    present = {r.get("name") for r in entries if isinstance(r, dict)}
    for key in KEYS:
        if key in mapped or key in present:
            print("GITHUB REPO SECRET:", slug, key,
                  "existing" if key in present else "MAPPED BUT NOT LISTED",
                  "mapped" if key in mapped else "not in current map")
    env_pages = json_command(["gh", "api", "--paginate", "--slurp",
                              "repos/" + slug + "/environments?per_page=100"],
                             label + " environment scopes")
    if isinstance(env_pages, list):
        for page in env_pages:
            for item in page.get("environments", []):
                env_name = item.get("name")
                if not isinstance(env_name, str) or not SAFE_NAME.fullmatch(env_name):
                    problem(label + " unrecognised environment name")
                    continue
                scoped = json_command(["gh", "secret", "list", "--repo", slug,
                                       "--app", "actions", "--env", env_name,
                                       "--json", "name"], label + " scoped secrets " + env_name)
                if isinstance(scoped, list):
                    for key in KEYS:
                        if any(r.get("name") == key for r in scoped):
                            print("GITHUB ENV SECRET:", slug, env_name, key)
    org = json_command(["gh", "api", "--paginate", "--slurp",
                        "repos/" + slug + "/actions/organization-secrets?per_page=100"],
                       label + " inherited organisation secrets")
    if isinstance(org, list):
        for page in org:
            for item in page.get("secrets", []):
                if item.get("name") in KEYS:
                    print("GITHUB INHERITED SECRET:", slug, item["name"])


def cf_get(account, token, suffix, label):
    if not re.fullmatch(r"[a-fA-F0-9]{32}", account or "") or not token:
        problem(label + " (missing valid account or local API token)")
        return None
    request = urllib.request.Request(
        "https://api.cloudflare.com/client/v4/accounts/" + account + suffix,
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"})
    # Never forward the bearer token to a redirect destination.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    try:
        opener = urllib.request.build_opener(NoRedirect)
        with opener.open(request, timeout=45) as response:
            data = json.load(response)
        if not data.get("success"):
            problem(label + " (provider rejected read)")
            return None
        return data
    except urllib.error.HTTPError as error:
        problem(label + " (HTTP " + str(error.code) + ")")
    except (OSError, ValueError, urllib.error.URLError):
        problem(label + " (metadata read failed)")
    return None


def cf_inventory(scope, vars_, local):
    groups = [
        ("domain/cache", vars_.get("UK_AQ_DOMAIN_CLOUDFLARE_ACCOUNT_ID")
         or vars_.get("UK_AQ_CACHE_CLOUDFLARE_ACCOUNT_ID"),
         local.get("UK_AQ_DOMAIN_CLOUDFLARE_API_TOKEN")
         or local.get("UK_AQ_CACHE_CLOUDFLARE_API_TOKEN"),
         {vars_.get("UK_AQ_CACHE_WORKER_NAME") or "uk-aq-cache-proxy": {EDGE}}),
    ]
    if scope == "TEST":
        metric_name = vars_.get("UK_AQ_DB_R2_METRICS_API_WORKER_NAME")
        groups.append(("R2", vars_.get("UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID"),
                       local.get("CLOUDFLARE_API_TOKEN") or
                       local.get("UK_AQ_R2_CLOUDFLARE_API_TOKEN"),
                       {metric_name: {R2_ID, R2_SECRET}} if metric_name else {}))
        if not metric_name:
            problem(scope + " DB/R2 Metrics Worker name not configured")
    for role, account, token, expected in groups:
        label = scope + " Cloudflare " + role
        if not account or not token:
            problem(label + " missing repository account variable or local API token")
            continue
        # The known Worker names come from deployed repository settings.
        # Also inspect the account's script list for other consumers.
        page = cf_get(account, token, "/workers/scripts", label + " script list")
        workers = set(expected)
        if page is not None:
            if not isinstance(page.get("result"), list):
                problem(label + " unexpected script list format")
            else:
                workers.update(x.get("id") for x in page["result"] if isinstance(x, dict))
            info = page.get("result_info") or {}
            if info.get("total_pages", 1) > 1 or info.get("cursor"):
                problem(label + " script list may be paginated; completeness unverified")
        for worker in sorted(w for w in workers if isinstance(w, str)):
            if not re.fullmatch(r"[A-Za-z0-9_.-]+", worker):
                problem(label + " invalid Worker name")
                continue
            data = cf_get(account, token, "/workers/scripts/" +
                          urllib.parse.quote(worker, safe="") + "/secrets",
                          label + " " + worker + " secret names")
            if data is None:
                continue
            result = data.get("result")
            if not isinstance(result, list):
                problem(label + " " + worker + " unexpected secret list")
                continue
            names = {x.get("name") for x in result if isinstance(x, dict)}
            matches = names.intersection(KEYS if scope == "TEST" else (EDGE,))
            for key in sorted(matches):
                print("WORKER SECRET:", label, worker, key)
            missing = expected.get(worker, set()) - names
            if missing:
                problem(label + " " + worker + " expected bindings not listed: " +
                        ", ".join(sorted(missing)))


def walk_objects(value):
    if isinstance(value, dict):
        yield value
        for item in value.values():
            yield from walk_objects(item)
    elif isinstance(value, list):
        for item in value:
            yield from walk_objects(item)


def gcp_inventory(project, region, vars_, baseline):
    if not project or not region:
        problem("TEST GCP project or region missing")
        return
    label = "TEST GCP " + name(project) + "/" + name(region)
    flags = ["--project", project, "--region", region, "--quiet", "--format=json"]
    aliases = {key: vars_.get(key + "_SECRET_NAME") or key for key in (R2_ID, R2_SECRET)}
    metadata = json_command(["gcloud", "secrets", "list", "--project", project,
                             "--quiet", "--format=json"], label + " Secret Manager names")
    if isinstance(metadata, list):
        secret_names = {str(row.get("name", "")).rsplit("/", 1)[-1] for row in metadata}
        for key, alias in aliases.items():
            if alias in secret_names:
                print("GCP SECRET MANAGER:", label, key, name(alias))
            else:
                problem(label + " configured secret not listed: " + name(alias))
    for kind in ("services", "jobs"):
        items = json_command(["gcloud", "run", kind, "list"] + flags,
                             label + " Cloud Run " + kind)
        if not isinstance(items, list):
            continue
        for item in items:
            resource = item.get("metadata", {}).get("name") or str(item.get("name", "")).rsplit("/", 1)[-1]
            if not isinstance(resource, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", resource):
                problem(label + " unrecognised Cloud Run resource")
                continue
            desc = json_command(["gcloud", "run", kind, "describe", resource] + flags,
                                label + " " + resource)
            if not isinstance(desc, dict):
                continue
            # Do not print container specs or plaintext environment entries.
            found = set()
            for node in walk_objects(desc.get("spec", desc.get("template", {}))):
                key = node.get("name")
                ref = node.get("valueFrom", {}).get("secretKeyRef", {}) or \
                    node.get("valueSource", {}).get("secretKeyRef", {})
                secret = ref.get("name") or ref.get("secret")
                if isinstance(secret, str):
                    last = secret.rsplit("/", 1)[-1]
                    for target, alias in aliases.items():
                        if key == target or last == alias:
                            found.add((target, name(key), name(secret),
                                       name(str(ref.get("key") or ref.get("version") or "?"))))
                elif isinstance(node.get("value"), str):
                    for target in (R2_ID, R2_SECRET, SUPABASE):
                        if key == target or node["value"] == baseline.get(target):
                            found.add((target, name(key), "PLAINTEXT ENV - manual review", "-"))
            for target, binding, secret, version in sorted(found):
                print("CLOUD RUN BINDING:", label, kind, resource,
                      target, binding, secret, version)
            if found and kind == "services":
                traffic = desc.get("status", {}).get("traffic", [])
                if traffic:
                    print("CLOUD RUN TRAFFIC:", resource,
                          ", ".join(name(str(x.get("revisionName", "?"))) + ":" +
                                    str(x.get("percent", 0)) + "%" for x in traffic))


def backup_inventory(baseline):
    home = Path.home()
    for scope in SCOPES:
        root = home / "Library/Application Support/UK AQ/history-dropbox-backup" / scope / "config"
        path = root / "backup.json"
        if not path.exists():
            print("LOCAL BACKUP CONFIG:", scope, "not found at standard installation")
            continue
        if path.is_symlink() or not path.is_file():
            problem(scope + " backup config is not a regular file")
            continue
        try:
            config = json.loads(path.read_text(encoding="utf-8"))
            if config.get("environment") != scope:
                problem(scope + " backup config environment differs")
                continue
            for key in KEYS:
                value = config.get("env", {}).get(key)
                if isinstance(value, str) and value:
                    print("LOCAL BACKUP JSON:", scope, key, compare(key, value, scope, baseline))
            rclone_path = Path(config.get("rclone_config", ""))
            if rclone_path.parent != root or not rclone_path.is_file() or rclone_path.is_symlink():
                problem(scope + " backup rclone configuration path needs review")
                continue
            parser = configparser.ConfigParser(interpolation=None)
            parser.read(rclone_path, encoding="utf-8")
            for section in parser.sections():
                for field, key in (("access_key_id", R2_ID), ("secret_access_key", R2_SECRET)):
                    value = parser.get(section, field, fallback="")
                    if value:
                        print("LOCAL BACKUP RCLONE:", scope, name(section), field,
                              compare(key, value, scope, baseline))
        except (OSError, ValueError, UnicodeError, configparser.Error, TypeError):
            problem(scope + " backup configuration metadata could not be inspected")
    agents = home / "Library/LaunchAgents"
    for path in sorted(agents.glob("*.plist")):
        if not re.search(r"uk[._-]?aq|ukaq", path.name, re.I):
            continue
        try:
            if path.is_symlink():
                continue
            data = plistlib.loads(path.read_bytes())
            env = data.get("EnvironmentVariables", {})
            relevant = sorted(set(env).intersection(KEYS))
            print("LOCAL LAUNCHAGENT:", name(path.name),
                  "embedded affected variables: " + ", ".join(relevant) if relevant
                  else "check runtime configuration reference")
        except (OSError, ValueError, plistlib.InvalidFileException):
            problem("Could not inspect LaunchAgent metadata: " + name(path.name))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true", required=True)
    parser.add_argument("--test-ops", required=True, type=Path)
    parser.add_argument("--live-ops", required=True, type=Path)
    args = parser.parse_args()
    ops = {"TEST": args.test_ops.resolve(), "LIVE": args.live_ops.resolve()}
    if ops["TEST"] == ops["LIVE"] or ops["TEST"].parent == ops["LIVE"].parent:
        raise SystemExit("TEST and LIVE must be separate repository roots.")
    baseline = {}
    for scope in SCOPES:
        if not (ops[scope] / ".git").exists() or not (ops[scope] / ".env").is_file():
            raise SystemExit("Missing " + scope + " Ops checkout or root .env.")
        baseline[scope] = read_env(ops[scope] / ".env", LOCAL_NAMES)
        if baseline[scope].get("UK_AQ_ENV_NAME") not in (None, scope):
            raise SystemExit("Local Ops environment declaration disagrees with " + scope)
    print("=== UK AQ CREDENTIAL ROTATION PLAN (READ ONLY) ===")
    for key in KEYS:
        left, right = baseline["TEST"].get(key), baseline["LIVE"].get(key)
        print("OPS COMPARISON:", key, "TEST/LIVE identical" if left and right and left == right
              else "TEST/LIVE different" if left and right else "missing on one or both sides")
        if not left or not right:
            problem("Ops comparison incomplete: " + key)
    if any(baseline["TEST"].get(k) and baseline["TEST"].get(k) == baseline["LIVE"].get(k)
           for k in (R2_ID, R2_SECRET, SUPABASE)):
        problem("A TEST R2 or Supabase credential is also in LIVE Ops; widen rotation scope")
    remote_vars = {}
    gcp_targets = {}
    for scope in SCOPES:
        print("\n=== " + scope + " ===")
        root = ops[scope].parent
        owner_slug = repo_slug(ops[scope])
        if not owner_slug:
            continue
        owner = owner_slug.split("/", 1)[0]
        for repo in sorted(root.iterdir()):
            if repo.is_symlink() or not (repo / ".git").exists():
                continue
            slug = repo_slug(repo)
            if not slug:
                continue
            if slug.split("/", 1)[0] != owner:
                problem(scope + " unrelated GitHub owner; skipped " + name(repo.name))
                continue
            for filename in LOCAL_FILES:
                for key, value in read_env(repo / filename, set(KEYS)).items():
                    print("LOCAL ENV:", scope, name(repo.name), filename, key,
                          compare(key, value, scope, baseline))
            gh_secrets(slug, scope, repo_map(repo))
            if repo == ops[scope] or scope == "TEST":
                values = json_command(["gh", "variable", "list", "--repo", slug,
                                        "--json", "name,value"], "GitHub variables " + slug)
                if isinstance(values, list):
                    vars_ = {r["name"]: r["value"] for r in values if "name" in r and "value" in r}
                    if repo == ops[scope]:
                        if vars_.get("UK_AQ_ENV_NAME") != scope:
                            problem(scope + " Ops GitHub environment declaration missing or different")
                        else:
                            remote_vars[scope] = vars_
                    if scope == "TEST" and vars_.get("GCP_PROJECT_ID") and vars_.get("GCP_REGION"):
                        gcp_targets[(vars_["GCP_PROJECT_ID"], vars_["GCP_REGION"])] = vars_
    if all(s in remote_vars for s in SCOPES):
        test_accounts = {remote_vars["TEST"].get(k) for k in CF_CONFIG if k.endswith("ACCOUNT_ID")} - {None, ""}
        live_accounts = {remote_vars["LIVE"].get(k) for k in CF_CONFIG if k.endswith("ACCOUNT_ID")} - {None, ""}
        if test_accounts & live_accounts:
            problem("Configured Cloudflare accounts overlap; verify distinct Worker targets")
        if remote_vars["TEST"].get("GCP_PROJECT_ID") == remote_vars["LIVE"].get("GCP_PROJECT_ID"):
            problem("Configured GCP project is shared or unspecified")
    print("\n=== CURRENT WORKER BINDINGS ===")
    for scope, vars_ in remote_vars.items():
        cf_inventory(scope, vars_, baseline[scope])
    print("\n=== TEST GCP CONFIGURED PROJECTS / REGIONS ===")
    if not gcp_targets:
        problem("No configured TEST GCP project/region pairs found")
    for (project, region), vars_ in sorted(gcp_targets.items()):
        if project == remote_vars.get("LIVE", {}).get("GCP_PROJECT_ID"):
            problem("TEST Cloud Run target matches LIVE; skipped")
            continue
        if project == remote_vars.get("TEST", {}).get("GCP_PROJECT_ID"):
            vars_ = remote_vars["TEST"]
        gcp_inventory(project, region, vars_, baseline["TEST"])
    print("\n=== LOCAL RUNTIME CONFIGURATION ===")
    backup_inventory(baseline)
    print("\n=== SUMMARY ===")
    print("Checks requiring review:", len(PROBLEMS))
    print("Scope: cloned repositories, configured GCP regions, designated Worker accounts,")
    print("standard local history-backup configuration and UK AQ LaunchAgents.")
    print("Other private configurations, unconfigured regions and the other Mac are not covered.")
    print("No credentials printed. No files, secrets, deployments or schedules changed.")
    return 1 if PROBLEMS else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit("Interrupted; no changes made.")
    except Exception:
        # Never print an exception representation or traceback containing data.
        sys.exit("Plan stopped on an unexpected error; no changes made.")
