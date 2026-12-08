#!/usr/bin/python3
"""Dispatch an operator-pinned TEST workflow and return its domain receipt.

Install this file as a standalone trusted executable. It deliberately uses only
the Python standard library and never imports candidate code.
"""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from urllib import error, parse, request
import zipfile


SHA = re.compile(r"[0-9a-f]{40}\Z")
ID = re.compile(r"[0-9a-f]{32}\Z")
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\Z")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


OPENER = request.build_opener(request.ProxyHandler({}), NoRedirect())


def private_read(path, limit):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Trusted adapter configuration and credentials must be private regular files")
    with path.open("rb") as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Trusted adapter input exceeds its size limit")
    return data


def exchange(url, headers=None, payload=None, limit=262144, *, timeout=12):
    headers = headers or {}
    req = request.Request(url, data=json.dumps(payload).encode() if payload is not None else None,
                          headers=headers)
    with OPENER.open(req, timeout=timeout) as response:
        value = response.read(limit + 1)
    if len(value) > limit:
        raise ValueError("GitHub response limit exceeded")
    return value


def api(path, token, payload=None, *, timeout=12):
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2026-03-10", "Content-Type": "application/json",
               "User-Agent": "uk-aq-overnight-workflow-adapter"}
    return json.loads(exchange("https://api.github.com" + path, headers, payload, timeout=timeout))


def receipt_artifact(endpoint, run_id, operation_id, token, hosts):
    name = f"overnight-receipt-{operation_id}"
    query = parse.urlencode({"name": name, "per_page": "2"})
    listing = api(f"{endpoint}/actions/runs/{run_id}/artifacts?{query}", token)
    artifacts = listing["artifacts"]
    if listing["total_count"] != 1 or len(artifacts) != 1 or artifacts[0]["name"] != name:
        raise ValueError("Workflow did not publish one operation-specific receipt")
    artifact_id = artifacts[0]["id"]
    if type(artifact_id) is not int or artifact_id < 1 or artifacts[0]["expired"]:
        raise ValueError("Workflow receipt is unavailable")
    download = f"https://api.github.com{endpoint}/actions/artifacts/{artifact_id}/zip"
    try:
        archive = exchange(download, {"Authorization": f"Bearer {token}",
                                      "X-GitHub-Api-Version": "2026-03-10"})
    except error.HTTPError as exc:
        if exc.code != 302:
            raise
        url = exc.headers["Location"]
        parsed = parse.urlsplit(url)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                or parsed.port not in {None, 443}
                or not any(parsed.hostname == host or parsed.hostname.endswith("." + host) for host in hosts)):
            raise ValueError("Unexpected GitHub artifact storage host")
        # GitHub credentials never leave api.github.com.
        archive = exchange(url, limit=262144)
    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        entries = zipped.infolist()
        if len(entries) != 1 or entries[0].filename != "overnight-receipt.json" or entries[0].file_size > 24_000:
            raise ValueError("Unexpected workflow receipt archive")
        return json.loads(zipped.read(entries[0]))


def run(payload):
    if not ID.fullmatch(payload["operation_id"]) or not SHA.fullmatch(payload["candidate_revision"]):
        raise ValueError("Missing operation ID or exact candidate revision")
    owner, repo = payload["repository"].split("/")
    if not SLUG.fullmatch(owner) or not owner.lower().startswith("test-") or not SLUG.fullmatch(repo):
        raise ValueError("A separately named TEST repository is required")
    config_file = Path(__file__).resolve().with_suffix(".json")
    raw = private_read(config_file, 16000)
    if hashlib.sha256(raw).hexdigest() != payload["scope"]["adapter_config_sha256"]:
        raise ValueError("Adapter configuration no longer matches the run scope")
    config = json.loads(raw)
    if (payload["class"] != config["class"] or payload["target"] != config["target"]
            or payload["resource"] != config["resource"] or payload["repository"] != config["candidate_repository"]):
        raise ValueError("Adapter target scope mismatch")
    workflow_repo = config["workflow_repository"]
    branch = config["workflow_ref"]
    workflow = config["workflow"]
    if (not SLUG.fullmatch(workflow_repo) or not re.fullmatch(r"refs/tags/[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}", branch)
            or not re.fullmatch(r"[a-zA-Z0-9_-]+\.ya?ml", workflow) or not SHA.fullmatch(config["workflow_commit"])):
        raise ValueError("Configure a protected workflow tag and a pinned workflow commit")
    hosts = config["artifact_hosts"]
    if not isinstance(hosts, list) or not hosts or not all(isinstance(host, str) and "." in host and
                                                          re.fullmatch(r"[a-z0-9.-]+", host) for host in hosts):
        raise ValueError("Pin allowed GitHub artifact storage host names")
    token_bytes = private_read(Path(config["token_file"]), 1024)
    token_pin = config.get("token_sha256")
    if token_pin is not None and hashlib.sha256(token_bytes).hexdigest() != token_pin:
        raise ValueError("The deployment credential differs from the reviewed file")
    token = token_bytes.decode("ascii").strip()
    if not re.fullmatch(r"(github_pat_[A-Za-z0-9_]{25,250}|ghs_[A-Za-z0-9_]{25,250})", token):
        raise ValueError("Use a scoped Actions credential")
    endpoint = f"/repos/{owner}/{workflow_repo}"
    tag_name = branch.removeprefix("refs/tags/")
    tag = api(f"{endpoint}/git/ref/tags/{tag_name}", token)
    if tag["ref"] != branch:
        raise ValueError("GitHub returned an unexpected deployment tag")
    target = tag["object"]
    for _ in range(4):
        if target["type"] != "tag":
            break
        if not SHA.fullmatch(target["sha"]):
            raise ValueError("Invalid annotated tag object")
        target = api(f'{endpoint}/git/tags/{target["sha"]}', token)["object"]
    if target["type"] != "commit" or target["sha"] != config["workflow_commit"]:
        raise ValueError("Deployment tag does not resolve to the reviewed commit")
    # GitHub's dispatch body names a branch or tag. Disallow an ambiguous short name.
    try:
        api(f"{endpoint}/git/ref/heads/{tag_name}", token)
    except error.HTTPError as exc:
        if exc.code != 404:
            raise
    else:
        raise ValueError("A branch shadows the protected deployment tag")
    contents = f"{endpoint}/contents/.github/workflows/{workflow}"
    file = api(contents + "?" + parse.urlencode({"ref": config["workflow_commit"]}), token)
    if hashlib.sha256(base64.b64decode(file["content"])).hexdigest() != config["workflow_sha256"]:
        raise ValueError("Trusted workflow does not match its reviewed source hash")
    seconds = config["max_seconds"]
    if type(seconds) is not int or not 30 <= seconds <= 3500 or time.time() >= payload["run_deadline_epoch"]:
        raise ValueError("Invalid workflow duration or admission deadline passed")
    selected = {key: value for key, value in payload.items() if key != "scope"}
    selected["scope"] = {key: value for key, value in payload["scope"].items() if key != "adapter_config_sha256"}
    response = api(f"{endpoint}/actions/workflows/{workflow}/dispatches", token,
                   {"ref": tag_name,
                    "inputs": {"operation_id": payload["operation_id"], "operation_json": json.dumps(selected),
                               "expected_workflow_revision": config["workflow_commit"]}})
    run_id = response["workflow_run_id"]
    if type(run_id) is not int or run_id < 1:
        raise ValueError("GitHub did not return a unique workflow run")
    started = time.monotonic()
    expires = started + seconds
    discovery_expires = min(expires, started + 60)
    discovered = False
    while (remaining := (expires if discovered else discovery_expires) - time.monotonic()) > 0:
        try:
            state = api(f"{endpoint}/actions/runs/{run_id}", token,
                        timeout=12 if discovered else min(12, remaining))
        except error.HTTPError as exc:
            if discovered or exc.code != 404:
                raise
            # The dispatch returned an ID before GitHub made the run readable.
            time.sleep(max(0, min(5, discovery_expires - time.monotonic())))
            continue
        discovered = True
        if (state["event"] != "workflow_dispatch" or state["head_sha"] != config["workflow_commit"]
                or state["path"].split("@", 1)[0] != f".github/workflows/{workflow}"
                or state["repository"]["full_name"].casefold() != f"{owner}/{workflow_repo}".casefold()
                or state["run_attempt"] != 1):
            raise ValueError("Workflow provenance mismatch; reconcile by operation ID")
        if state["status"] == "completed":
            receipt = receipt_artifact(endpoint, run_id, payload["operation_id"], token, hosts)
            if receipt.get("operation_id") != payload["operation_id"] or receipt.get("target") != payload["target"]:
                raise ValueError("Workflow evidence is for a different operation")
            if state["conclusion"] != "success" and receipt.get("status") == "confirmed":
                raise ValueError("Workflow conclusion contradicts its receipt")
            if receipt.get("status") in {"confirmed", "needs_rollback"} and payload["class"] != "inspect":
                expected = payload["rollback_to"] if payload["class"] == "rollback" else payload["candidate_revision"]
                if not expected or receipt.get("revision") != expected:
                    raise ValueError("Workflow receipt refers to a different candidate or rollback revision")
            receipt["provider_id"] = f"https://github.com/{owner}/{workflow_repo}/actions/runs/{run_id}"
            return receipt
        time.sleep(5)
    raise TimeoutError("Workflow is still unconfirmed; reconcile by operation ID")


def main():
    try:
        value = sys.stdin.buffer.readline(16385)
        if len(value) > 16384 or not value.endswith(b"\n"):
            raise ValueError("Adapter request exceeds its input limit")
        print(json.dumps(run(json.loads(value)), ensure_ascii=True))
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile) as exc:
        print(f"Unconfirmed workflow adapter outcome ({type(exc).__name__})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
