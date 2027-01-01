#!/usr/bin/env python3
"""Operator-only, resumable credential rotation for the reviewed UK AQ targets.

Run the read-only uk_aq_rotate_credentials.py planner first. This tool changes
configuration and deployed secret bindings, not application source or schedules.
Provider credentials remain valid until the operator verifies and revokes them.
Never run this tool in an AI tool session.
"""
import argparse
import configparser
import fcntl
import getpass
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import warnings
from pathlib import Path

import uk_aq_rotate_credentials as inventory

EDGE, R2_ID, R2_SECRET, SUPABASE = inventory.KEYS
PAIR = (R2_ID, R2_SECRET)
TEST_KEYS = (EDGE, R2_ID, R2_SECRET, SUPABASE)
SAFE_VALUE = re.compile(r"^[A-Za-z0-9_.+/=:-]{16,512}$")
SAFE_ID = re.compile(r"^[A-Za-z0-9_.-]+$")
URL_KEYS = ("SUPABASE_URL", "OBS_AQIDB_SUPABASE_URL")
ROLE_KEYS = set(inventory.LOCAL_NAMES) | set(URL_KEYS)


class Stop(Exception):
    """Only raise this with constant text and non-secret destination names."""


def require(ok, label):
    if not ok:
        raise Stop(label)


def run(args, label, data=None, extra_env=None, cwd=None, timeout=180):
    env = dict(os.environ)
    for key in list(env):
        if (key.startswith(("GIT_TRACE", "CLOUDSDK_CORE_LOG_HTTP"))
                or key in ("GH_DEBUG", "DEBUG", "GIT_CURL_VERBOSE",
                           "CLOUDSDK_CORE_VERBOSITY", "PYTHONFAULTHANDLER")):
            env.pop(key, None)
    env.update(GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0",
               CLOUDSDK_CORE_DISABLE_PROMPTS="1")
    env.update(extra_env or {})
    try:
        result = subprocess.run(
            args, input=data if data is not None else b"",
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=cwd, env=env, timeout=timeout, check=False
        )
    except (OSError, subprocess.SubprocessError):
        raise Stop(label + ": command unavailable or timed out") from None
    require(result.returncode == 0, label + ": exit " + str(result.returncode))
    return result.stdout


def jrun(args, label, **kwargs):
    try:
        return json.loads(run(args, label, **kwargs))
    except (ValueError, UnicodeError):
        raise Stop(label + ": invalid metadata") from None


def request(url, token, label, method="GET", payload=None, merge=False):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
    if payload is not None:
        headers["Content-Type"] = ("application/merge-patch+json" if merge
                                   else "application/json")
    req = urllib.request.Request(
        url, headers=headers, method=method,
        data=json.dumps(payload).encode() if payload is not None else None)
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise Stop(label + ": HTTP " + str(error.code)) from None
    except (OSError, ValueError):
        raise Stop(label + ": provider request failed") from None


def read_env(path, keys):
    before = len(inventory.PROBLEMS)
    data = inventory.read_env(path, set(keys))
    require(len(inventory.PROBLEMS) == before, "Invalid local dotenv assignments")
    return data


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def safe_file(path):
    require(path.is_file() and not path.is_symlink() and
            path.stat().st_uid == os.getuid(), "Unsafe local file: " + str(path.name))


def atomic_write(path, data):
    if path.exists():
        safe_file(path)
    fd, tmp = tempfile.mkstemp(prefix=".rotation-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not path.is_symlink() and path.is_dir() and
            path.stat().st_uid == os.getuid() and
            not stat.S_IMODE(path.stat().st_mode) & 0o077,
            "Rotation state directory must be private and owned by the operator")


def save_state(path, state):
    atomic_write(path, (json.dumps(state, indent=2) + "\n").encode())


def slug(repo):
    value = inventory.repo_slug(repo)
    require(bool(value), "Cannot establish repository origin")
    return value


def sibling(ops, repo_name):
    matches = [p for p in ops.parent.iterdir()
               if p.name.endswith(repo_name) and (p / ".git").exists()
               and not p.is_symlink()]
    require(len(matches) == 1, "Cannot identify unique local " + repo_name)
    return matches[0]


def vars_for(repo, environment=None):
    args = ["gh", "variable", "list", "--repo", repo, "--json", "name,value"]
    if environment:
        args += ["--env", environment]
    rows = jrun(args, "GitHub variables " + repo)
    return {row["name"]: row["value"] for row in rows}


def gh_target(repo, keys, environment=None):
    args = ["gh", "secret", "list", "--repo", repo, "--app", "actions",
            "--json", "name"]
    if environment:
        args += ["--env", environment]
    rows = jrun(args, "GitHub secret names " + repo)
    require(set(keys) <= {row["name"] for row in rows},
            "A reviewed GitHub secret is missing: " + repo)


def gh_set(repo, key, value, environment=None):
    args = ["gh", "secret", "set", key, "--repo", repo, "--app", "actions"]
    if environment:
        args += ["--env", environment]
    run(args, "GitHub secret " + repo + " " + key, data=value.encode())


def identifier(value, label):
    require(isinstance(value, str) and SAFE_ID.fullmatch(value), label)
    return value


def worker_target(scope, vars_, local, role):
    if role == "cache":
        account = vars_.get("UK_AQ_DOMAIN_CLOUDFLARE_ACCOUNT_ID") or vars_.get(
            "UK_AQ_CACHE_CLOUDFLARE_ACCOUNT_ID")
        token = local.get("UK_AQ_DOMAIN_CLOUDFLARE_API_TOKEN") or local.get(
            "UK_AQ_CACHE_CLOUDFLARE_API_TOKEN")
        worker = vars_.get("UK_AQ_CACHE_WORKER_NAME")
    else:
        account = vars_.get("UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID")
        token = local.get("CLOUDFLARE_API_TOKEN") or local.get(
            "UK_AQ_R2_CLOUDFLARE_API_TOKEN")
        worker = vars_.get("UK_AQ_DB_R2_METRICS_API_WORKER_NAME")
    require(isinstance(account, str) and re.fullmatch(r"[a-fA-F0-9]{32}", account),
            scope + " " + role + " account not explicitly configured")
    identifier(worker, scope + " " + role + " Worker name not explicitly configured")
    return account.lower(), worker, token


def cf(target, endpoint, label, method="GET", payload=None):
    account, worker, token = target
    require(bool(token), label + ": local Worker-management token missing")
    base = "https://api.cloudflare.com/client/v4/accounts/" + account + \
           "/workers/scripts/" + worker
    answer = request(base + endpoint, token, label, method, payload,
                     merge=method == "PATCH")
    require(answer.get("success") is True, label + ": provider rejected request")
    return answer["result"]


def cf_active(target):
    result = cf(target, "/deployments", "Worker deployment metadata")
    deployments = result["deployments"]
    require(bool(deployments), "Worker has no active deployment")
    versions = deployments[0]["versions"]
    require(len(versions) == 1 and versions[0]["percentage"] == 100,
            "Worker has split traffic; automatic rotation not authorised")
    return identifier(versions[0]["version_id"], "Invalid deployed Worker version")


def cf_preflight(target, keys):
    bindings = cf(target, "/secrets", "Worker secret names")
    require(set(keys) <= {row["name"] for row in bindings},
            "Worker does not have all reviewed secret bindings: " + target[1])
    return cf_active(target)


def cf_rotate(target, changes, expected):
    require(cf_active(target) == expected, "Worker deployment changed during rotation")
    cf(target, "/secrets-bulk", "Worker secret-only deployment " + target[1],
       "PATCH", {"secrets": {key: {"name": key, "type": "secret_text", "text": value}
                             for key, value in changes.items()}})
    current = cf_preflight(target, changes)
    require(current != expected, "Worker active version did not change; inspect deployment")
    return current


def version_number(value):
    tail = value.strip().rsplit("/", 1)[-1]
    require(tail.isdecimal(), "Secret Manager version metadata is invalid")
    return tail


def gcp_flags(project, region):
    return ["--project", project, "--region", region, "--quiet"]


def gcp_secret_version(project, alias, version):
    return version_number(run(
        ["gcloud", "secrets", "versions", "describe", version,
         "--secret", alias, "--project", project, "--quiet", "--format=value(name)"],
        "Secret Manager version metadata " + alias).decode())


def gcp_secret_value(project, alias, version):
    # The payload is captured in process memory only.
    value = run(["gcloud", "secrets", "versions", "access", version,
                 "--secret", alias, "--project", project, "--quiet"],
                "Secret Manager version access " + alias)
    return value.decode().rstrip("\r\n")


def gcp_service_exists(project, region, service):
    rows = jrun(["gcloud", "run", "services", "list", "--project", project,
                 "--region", region, "--format=json(metadata.name)"],
                "Cloud Run service inventory")
    require(isinstance(rows, list), "Invalid Cloud Run service inventory")
    names = set()
    for row in rows:
        metadata = row.get("metadata") if isinstance(row, dict) else None
        name = metadata.get("name") if isinstance(metadata, dict) else None
        require(isinstance(name, str) and SAFE_ID.fullmatch(name),
                "Invalid Cloud Run service inventory name")
        names.add(name)
    return service in names


def gcp_service(project, region, service, aliases):
    obj = jrun(["gcloud", "run", "services", "describe", service] +
               gcp_flags(project, region) + ["--format=json"],
               "Cloud Run service metadata")
    containers = obj["spec"]["template"]["spec"]["containers"]
    require(len(containers) == 1, "Cloud Run service container layout changed")
    status = obj["status"]
    traffic = status.get("traffic", [])
    latest = status.get("latestReadyRevisionName")
    require(latest and latest == status.get("latestCreatedRevisionName") and
            len(traffic) == 1 and traffic[0].get("percent") == 100 and
            traffic[0].get("revisionName") == latest,
            "Cloud Run traffic is not exclusively on the latest ready revision")
    spec_traffic = obj["spec"].get("traffic", [])
    require(not spec_traffic or
            (len(spec_traffic) == 1 and spec_traffic[0].get("latestRevision") is True
             and spec_traffic[0].get("percent") == 100),
            "Cloud Run uses pinned or split traffic; inspect before rotation")
    refs = {}
    for row in containers[0].get("env", []):
        key = row.get("name")
        if key in PAIR:
            ref = row.get("valueFrom", {}).get("secretKeyRef", {})
            require(ref.get("name") == aliases[key] and
                    isinstance(ref.get("key"), str),
                    "Cloud Run R2 secret binding changed")
            refs[key] = ref["key"]
    require(set(refs) == set(PAIR), "Cloud Run is missing the reviewed R2 bindings")
    return refs, latest


def gcp_update(project, region, service, aliases, versions):
    binding = ",".join(key + "=" + aliases[key] + ":" + versions[key] for key in PAIR)
    run(["gcloud", "run", "services", "update", service,
         "--update-secrets", binding] + gcp_flags(project, region),
        "Cloud Run secret-only revision", timeout=600)
    actual, revision = gcp_service(project, region, service, aliases)
    require(actual == versions, "Cloud Run revision did not accept both secret versions")
    return revision


def gcp_rotate(project, region, service, aliases, state, state_path):
    # Pin the previous pair before adding new versions. Otherwise a new
    # instance using latest could obtain a mismatched old/new pair.
    current, _ = gcp_service(project, region, service, aliases)
    gcp = state.setdefault("gcp", {})
    if "old_versions" not in gcp:
        old_versions = {k: gcp_secret_version(project, aliases[k], current[k])
                        for k in PAIR}
        for key in PAIR:
            require(digest(gcp_secret_value(project, aliases[key], old_versions[key]))
                    == state["old"][key], "Cloud Run previous R2 value differs from reviewed Ops")
        gcp["old_versions"] = old_versions
        save_state(state_path, state)
    old_versions = gcp["old_versions"]
    new_versions = gcp.setdefault("new_versions", {})
    if len(new_versions) == len(PAIR) and current == new_versions:
        return
    if current != old_versions:
        require(all(current[k] in ("latest", old_versions[k]) for k in PAIR)
                and not new_versions, "Unexpected Cloud Run bindings on resume")
        for key in PAIR:
            if current[key] == "latest":
                require(gcp_secret_version(project, aliases[key], "latest") == old_versions[key],
                        "Secret Manager latest changed before pinning")
        gcp_update(project, region, service, aliases, old_versions)
        print("OK: pinned current Cloud Run R2 pair", flush=True)
    for key in PAIR:
        alias = aliases[key]
        value = state["new"][key]
        latest = gcp_secret_version(project, alias, "latest")
        actual = gcp_secret_value(project, alias, latest)
        if key in new_versions:
            require(latest == new_versions[key] and actual == value,
                    "Secret Manager latest changed since the previous attempt")
        elif actual == value:
            new_versions[key] = latest
        else:
            require(latest == old_versions[key] and digest(actual) == state["old"][key],
                    "Unrelated Secret Manager version appeared; stopped")
            output = run(["gcloud", "secrets", "versions", "add", alias,
                          "--data-file=-", "--project", project, "--quiet",
                          "--format=value(name)"], "Add Secret Manager version " + key,
                         data=value.encode())
            version = version_number(output.decode())
            require(gcp_secret_value(project, alias, version) == value,
                    "New Secret Manager version readback differs")
            new_versions[key] = version
        save_state(state_path, state)
        print("OK: new Secret Manager version " + key, flush=True)
    gcp_update(project, region, service, aliases, new_versions)


def project_refs(local):
    refs = set()
    for key in URL_KEYS:
        value = local.get(key, "")
        m = re.fullmatch(r"https://([a-z0-9]+)\.supabase\.co/?", value)
        if m:
            refs.add(m[1])
    return refs


def verify_pat(value, test_local, live_local):
    required = project_refs(test_local)
    forbidden = project_refs(live_local)
    require(required and forbidden and not required.intersection(forbidden),
            "Cannot establish independent Supabase project references from Ops .env")
    rows = request("https://api.supabase.com/v1/projects", value,
                   "Replacement Supabase token project listing")
    require(isinstance(rows, list), "Unexpected Supabase project listing")
    available = {row.get("id") or row.get("ref") for row in rows}
    require(required <= available, "Replacement token cannot see every required TEST project")
    require(not available.intersection(forbidden),
            "Replacement token can access a LIVE project; use a restricted token")
    print("OK: replacement Supabase token can see required TEST projects, not known LIVE projects",
          flush=True)


def verify_r2(value_map, rclone, config, endpoint, bucket):
    # Auth only through a child process's private environment; no values
    # appear in argv or captured output. A real small bucket listing.
    require(re.fullmatch(r"https://[a-fA-F0-9]{32}\.r2\.cloudflarestorage\.com/?",
                         endpoint or "") and
            re.fullmatch(r"[a-z0-9][a-z0-9.-]+", bucket or ""),
            "Unrecognised reviewed R2 bucket or endpoint")
    env = {"RCLONE_CONFIG_UK_AQ_R2_ACCESS_KEY_ID": value_map[R2_ID],
           "RCLONE_CONFIG_UK_AQ_R2_SECRET_ACCESS_KEY": value_map[R2_SECRET],
           "RCLONE_CONFIG_UK_AQ_R2_ENDPOINT": endpoint,
           "RCLONE_CONFIG_UK_AQ_R2_ENV_AUTH": "false"}
    run([rclone, "--config", str(config), "lsf", "uk_aq_r2:" + bucket,
         "--max-depth", "1", "--retries", "1", "--low-level-retries", "1"],
        "Replacement R2 authentication", extra_env=env)
    print("OK: replacement R2 pair can list reviewed TEST bucket", flush=True)


def assert_ignored(repo, path):
    safe_file(path)
    run(["git", "check-ignore", "-q", "--", str(path.relative_to(repo))],
        "Local credential file must be Git-ignored: " + repo.name, cwd=repo)


def check_local_value(value, key, state):
    require(value == state["new"][key] or
            digest(value) == state["old"][key],
            "Local " + key + " differs from the reviewed old/new value")


def dotenv_bytes(path, keys, state):
    values = read_env(path, keys)
    require(set(keys) <= set(values), "Required dotenv assignment missing: " + path.name)
    for key in keys:
        check_local_value(values[key], key, state)
    content = path.read_bytes().decode()
    for key in keys:
        value = state["new"][key]
        pattern = re.compile(r"^([ \t]*(?:export[ \t]+)?" + re.escape(key) +
                             r"[ \t]*=[ \t]*)[^\r\n]*", re.M)
        content, count = pattern.subn(lambda m: m[1] + value, content)
        require(count == 1, "Unexpected dotenv assignment count: " + key)
    return content.encode()


def backup_config(state):
    root = (Path.home() / "Library/Application Support/UK AQ/history-dropbox-backup"
            / "TEST" / "config")
    path = root / "backup.json"
    safe_file(path)
    data = json.loads(path.read_bytes())
    require(data.get("environment") == "TEST", "Backup configuration is not TEST")
    config = Path(data["rclone_config"])
    require(config.parent == root and config.name == "rclone.conf",
            "Backup rclone path changed")
    safe_file(config)
    for key in PAIR:
        check_local_value(data["env"][key], key, state)
    parser = configparser.ConfigParser(interpolation=None)
    parser.read(config, encoding="utf-8")
    require(parser.get("uk_aq_r2", "type") == "s3", "Unexpected rclone R2 remote type")
    for field, key in (("access_key_id", R2_ID), ("secret_access_key", R2_SECRET)):
        check_local_value(parser.get("uk_aq_r2", field), key, state)
    return path, data, config


def backup_idle():
    label = "gui/" + str(os.getuid()) + "/uk.co.ukaq.history-dropbox-backup.test"
    out = run(["launchctl", "print", label], "TEST history backup LaunchAgent")
    require(not re.search(rb"(?m)^\s*state\s*=\s*running\s*$", out) and
            not re.search(rb"(?m)^\s*pid\s*=\s*[1-9][0-9]*\s*$", out),
            "TEST history backup is active; allow it to finish before rotation")


def backup_files(state):
    path, data, config = backup_config(state)
    backup_idle()
    for key in PAIR:
        data["env"][key] = state["new"][key]
    content = config.read_bytes().decode()
    lines = content.splitlines(keepends=True)
    section = None
    counts = dict.fromkeys(PAIR, 0)
    for i, line in enumerate(lines):
        header = re.match(r"^\s*\[([^\]]+)\]", line)
        if header:
            section = header[1]
        if section != "uk_aq_r2":
            continue
        for field, key in (("access_key_id", R2_ID), ("secret_access_key", R2_SECRET)):
            match = re.match(r"^([ \t]*" + field + r"[ \t]*=[ \t]*)[^\r\n]*", line)
            if match:
                lines[i] = match[1] + state["new"][key] + line[match.end():]
                counts[key] += 1
    require(all(v == 1 for v in counts.values()), "Unexpected rclone credential assignment count")
    # Both files were validated and no backup is active. A subsequent retry
    # accepts the old or new exact value for either file, including partial writes.
    atomic_write(config, "".join(lines).encode())
    atomic_write(path, (json.dumps(data, indent=2) + "\n").encode())
    backup_config(state)


def step(state, path, label, action):
    if label in state["done"]:
        print("ALREADY DONE:", label, flush=True)
        return
    print("APPLY:", label, flush=True)
    action()
    state["done"].append(label)
    save_state(path, state)
    print("OK:", label, flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--apply", action="store_true", required=True)
    p.add_argument("--environment", choices=("TEST", "LIVE"), required=True)
    p.add_argument("--test-ops", type=Path, required=True)
    p.add_argument("--live-ops", type=Path, required=True)
    p.add_argument("--input-env", type=Path, help="Optional private file with three new TEST provider values")
    args = p.parse_args()
    require(sys.stdin.isatty(), "Run directly in an interactive operator terminal")
    scope = args.environment
    require(scope == "TEST" or args.input_env is None, "LIVE does not accept provider credential replacements")
    ops = {"TEST": args.test_ops.resolve(), "LIVE": args.live_ops.resolve()}
    require(ops["TEST"].parent != ops["LIVE"].parent, "Separate repository roots required")
    local = {s: read_env(ops[s] / ".env", ROLE_KEYS) for s in ops}
    slugs = {s: slug(ops[s]) for s in ops}
    require(slugs["TEST"].split("/")[0] != slugs["LIVE"].split("/")[0],
            "TEST and LIVE GitHub owners overlap")
    variables = {s: vars_for(slugs[s]) for s in ops}
    for s in ops:
        require(variables[s].get("UK_AQ_ENV_NAME") == s and
                local[s].get("UK_AQ_ENV_NAME") in (None, s),
                "Ops environment declaration missing or different")
        require(all(local[s].get(k) for k in TEST_KEYS), "Missing local Ops credential")
    for k in (*PAIR, SUPABASE):
        require(local["TEST"][k] != local["LIVE"][k], "A provider credential is shared across environments")
    cache = {s: worker_target(s, variables[s], local[s], "cache") for s in ops}
    require(cache["TEST"][:2] != cache["LIVE"][:2], "Cache Worker targets overlap")
    metrics = None
    project = region = service = None
    latest_snapshot_service_present = False
    aliases = {}
    ingest = sibling(ops[scope], "uk-aq-ingest")
    ingest_slug = slug(ingest)
    require(ingest_slug.split("/")[0] == slugs[scope].split("/")[0],
            "Ingest origin does not match Ops environment owner")
    files = [(ops[scope], ops[scope] / ".env", (EDGE,)),
             (ingest, ingest / ".env", (EDGE,))]
    gh = [(slugs[scope], None, (EDGE,))]
    if scope == "TEST":
        metrics = worker_target(scope, variables[scope], local[scope], "metrics")
        live_metrics = worker_target("LIVE", variables["LIVE"], local["LIVE"], "metrics")
        require(metrics[:2] not in (live_metrics[:2], cache["LIVE"][:2], cache["TEST"][:2]),
                "TEST Metrics Worker target overlaps another deployment")
        factory = sibling(ops[scope], "uk-aq-integrity-factory")
        factory_slug = slug(factory)
        require(factory_slug.split("/")[0] == slugs[scope].split("/")[0],
                "Integrity Factory origin does not match TEST")
        website = sibling(ops[scope], ".github.io")
        require(slug(website).split("/")[0] == slugs[scope].split("/")[0],
                "Website origin does not match TEST")
        files = [(ops[scope], ops[scope] / ".env", TEST_KEYS),
                 (ingest, ingest / ".env", (EDGE, SUPABASE)),
                 (ops[scope], ops[scope] / ".env.gcp", PAIR),
                 (website, website / ".env", (SUPABASE,))]
        gh = [(slugs[scope], None, (EDGE, *PAIR)),
              (ingest_slug, None, (SUPABASE,)),
              (factory_slug, "TEST", PAIR)]
        v = variables[scope]
        project = identifier(v.get("GCP_PROJECT_ID"), "TEST GCP project missing")
        region = identifier(v.get("GCP_REGION"), "TEST GCP region missing")
        require(variables["LIVE"].get("GCP_PROJECT_ID") and
                project != variables["LIVE"]["GCP_PROJECT_ID"], "GCP environments overlap")
        service = identifier(v.get("GCP_LATEST_SNAPSHOT_SERVICE_NAME") or
                             "uk-aq-latest-snapshot-builder", "Invalid Latest Snapshot service")
        aliases = {k: identifier(v.get(k + "_SECRET_NAME") or k,
                                 "Invalid Secret Manager name") for k in PAIR}
        require(len(set(aliases.values())) == 2, "R2 Secret Manager targets overlap")
        factory_vars = vars_for(factory_slug)
        factory_vars.update(vars_for(factory_slug, "TEST"))
    keys = TEST_KEYS if scope == "TEST" else (EDGE,)
    for repo, path, _ in files:
        assert_ignored(repo, path)
    for repo, env, names in gh:
        gh_target(repo, names, env)
    cache_version = cf_preflight(cache[scope], (EDGE,))
    metric_version = cf_preflight(metrics, PAIR) if metrics else None
    if scope == "TEST":
        latest_snapshot_service_present = gcp_service_exists(project, region, service)
        if latest_snapshot_service_present:
            gcp_service(project, region, service, aliases)
        backup_idle()
    targets = {"repos": [list(x[:2]) for x in gh],
               "files": [str(x[1]) for x in files],
               "cache": list(cache[scope][:2]),
               "metrics": list(metrics[:2]) if metrics else None,
               "gcp": [project, region, service, aliases]}
    directory = Path.home() / ".local/share/uk-aq-credential-rotation" / scope
    private_dir(directory)
    lock_path = directory / "lock"
    require(not lock_path.is_symlink(), "Unsafe rotation lock")
    lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        raise Stop("Another local rotation process is active") from None
    state_path = directory / "state.json"
    if state_path.exists():
        safe_file(state_path)
        require(not stat.S_IMODE(state_path.stat().st_mode) & 0o077, "Rotation state is not private")
        state = json.loads(state_path.read_bytes())
        require(state["environment"] == scope and state["targets"] == targets and
                set(state["new"]) == set(keys), "Rotation state belongs to different targets")
        require(args.input_env is None, "Resume uses the saved replacements; omit --input-env")
        print("Resuming existing private rotation state.", flush=True)
    else:
        new = {EDGE: secrets.token_hex(32)}
        if scope == "TEST":
            if args.input_env:
                path = args.input_env.expanduser().absolute()
                safe_file(path)
                require(not stat.S_IMODE(path.stat().st_mode) & 0o077 and
                        not any(path.resolve().is_relative_to(o.parent) for o in ops.values()),
                        "Replacement file must be private and outside both repository trees")
                new.update(read_env(path, (*PAIR, SUPABASE)))
            else:
                with warnings.catch_warnings():
                    warnings.simplefilter("error", getpass.GetPassWarning)
                    for key in (*PAIR, SUPABASE):
                        new[key] = getpass.getpass("New TEST " + key + ": ")
        require(set(new) == set(keys) and all(SAFE_VALUE.fullmatch(v) for v in new.values()),
                "Missing or unsupported replacement credential format")
        other = "LIVE" if scope == "TEST" else "TEST"
        for key in keys:
            require(new[key] != local[scope][key] and new[key] != local[other][key],
                    "Replacement matches an existing credential")
        state = {"environment": scope, "targets": targets, "new": new,
                 "old": {k: digest(local[scope][k]) for k in keys},
                 "done": []}
    other = "LIVE" if scope == "TEST" else "TEST"
    for key in keys:
        check_local_value(local[scope][key], key, state)
        require(state["new"][key] != local[other][key],
                "Replacement would share a credential across environments")
    for _, path, file_keys in files:
        dotenv_bytes(path, file_keys, state)
    if scope == "TEST":
        _, backup, rclone_cfg = backup_config(state)
        verify_pat(state["new"][SUPABASE], local["TEST"], local["LIVE"])
        rclone = backup["rclone_bin"]
        endpoint = backup["env"]["CFLARE_R2_ENDPOINT"]
        bucket = backup["env"]["CFLARE_R2_BUCKET"]
        require(endpoint.rstrip("/") ==
                ("https://" + metrics[0] + ".r2.cloudflarestorage.com"),
                "Backup R2 endpoint is not the reviewed TEST R2 account")
        verify_r2(state["new"], rclone, rclone_cfg, endpoint, bucket)
        f_endpoint = factory_vars.get("CFLARE_R2_ENDPOINT")
        f_bucket = factory_vars.get("CFLARE_R2_BUCKET")
        require(isinstance(f_endpoint, str) and f_endpoint.rstrip("/") == endpoint.rstrip("/"),
                "Integrity Factory endpoint does not match reviewed TEST R2 account")
        if f_bucket != bucket:
            verify_r2(state["new"], rclone, rclone_cfg, f_endpoint, f_bucket)
    print("\nScope:", scope)
    for repo, env, names in gh:
        print("GitHub:", repo, env or "repository", ", ".join(names))
    print("Cache Worker:", cache[scope][1])
    if metrics:
        print("Metrics Worker:", metrics[1])
        if latest_snapshot_service_present:
            print("Cloud Run:", project, region, service)
        else:
            print("Latest Snapshot Cloud Run skipped: service absent in the regional inventory.")
        print("Local TEST backup JSON and rclone configuration")
    for _, path, file_keys in files:
        print("Local:", path.parent.name, path.name, ", ".join(file_keys))
    print("No source redeployment, scheduler changes or credential revocation.")
    require(input("Type " + scope + " to apply the displayed rotation: ") == scope,
            "Rotation not authorised")
    save_state(state_path, state)
    for repo, env, names in gh:
        for key in names:
            step(state, state_path, "GitHub " + repo + "/" + (env or "repository") + " " + key,
                 lambda r=repo, e=env, k=key: gh_set(r, k, state["new"][k], e))
    step(state, state_path, "Cache Worker " + cache[scope][1],
         lambda: cf_rotate(cache[scope], {EDGE: state["new"][EDGE]}, cache_version))
    if scope == "TEST":
        step(state, state_path, "R2 Metrics Worker " + metrics[1],
             lambda: cf_rotate(metrics, {k: state["new"][k] for k in PAIR}, metric_version))
        if latest_snapshot_service_present:
            step(state, state_path, "Latest Snapshot Cloud Run",
                 lambda: gcp_rotate(project, region, service, aliases, state, state_path))
        step(state, state_path, "Local history backup configuration",
             lambda: backup_files(state))
    for repo, path, file_keys in files:
        step(state, state_path, "Local " + repo.name + "/" + path.name,
             lambda path=path, names=file_keys: atomic_write(path, dotenv_bytes(path, names, state)))
    for _, path, file_keys in files:
        actual = read_env(path, file_keys)
        require(all(actual.get(k) == state["new"][k] for k in file_keys),
                "Local credential readback failed")
    if scope == "TEST":
        _, backup, rclone_cfg = backup_config(state)
        require(all(backup["env"][k] == state["new"][k] for k in PAIR),
                "Local backup credential readback failed")
        rclone_readback = configparser.ConfigParser(interpolation=None)
        rclone_readback.read(rclone_cfg, encoding="utf-8")
        require(rclone_readback.get("uk_aq_r2", "access_key_id") == state["new"][R2_ID]
                and rclone_readback.get("uk_aq_r2", "secret_access_key") == state["new"][R2_SECRET],
                "Local backup rclone credential readback failed")
    print("\nRotation writes completed. Provider authentication and runtime acceptance")
    print("remain separate: exercise website sessions, R2 metrics, snapshot publication,")
    print("scheduled workflows and history backup. Do not revoke old provider credentials")
    print("until all consumers, including the other Mac, are verified.")
    print("Private resume state is retained outside repositories; never display or share it.")
    os.close(lock)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Stop as error:
        sys.exit("STOP: " + str(error) + "\nEarlier successful changes may remain; resume after resolving the issue.")
    except KeyboardInterrupt:
        sys.exit("Interrupted. Earlier successful changes may remain. Resume with the same command.")
    except Exception:
        # Never print raw provider responses, exception reprs or tracebacks.
        sys.exit("Stopped on unexpected metadata or local error. Earlier successful changes may remain.")
