"""Exact logical Dropbox checkout evidence shared by Air and Pro.

No raw Git index file or machine path is transferred. Only selected files and
their staged object IDs, modes, instruction authority and first-copy archives
are compared. The observation is repeated before automatic admission.
"""
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from overnight_checkout import (baseline_files, blob_index, checkout_header, checkout_identity,
                                git, instructions, read_at, source_paths)
import json
import time

from overnight_policy import PolicyError, canonical, content_digest, fingerprint, private_dir, slug
from overnight_state import lock, write_atomic
from overnight_workspace import archive_eligible
from overnight_workspace import permitted


def _roots(operator, repo):
    catalogue = operator.catalogue()
    resolved = catalogue.get("toolbox", {}).get("resolved_catalogue", {})
    entry = resolved.get("repositories", {}).get(repo)
    docs = resolved.get("system_docs")
    if not entry or not docs or entry.get("registration", {}).get("environment") != "TEST":
        raise PolicyError("Both logical TEST checkout and System Docs must be registered")
    return entry, docs["root"]


def observe(operator, repo, writes, read_files):
    writes = source_paths(writes, write=True, empty=True)
    selected = sorted(set(writes) | set(source_paths(read_files, empty=True)))
    if len(selected) > 40 or not selected:
        raise PolicyError("Select up to 40 exact shared source paths")
    entry, docs_text = _roots(operator, repo)
    if (any(not permitted(Path(name), entry["policy"]["read"]) for name in selected)
            or any(not permitted(Path(name), entry["registration"]["write_eligible"]) for name in writes)):
        raise PolicyError("Shared baseline exceeds the reviewed TEST registration ceiling")
    root_text = entry["local_checkout"]["root"]
    root, identity = checkout_identity(root_text, "TEST-uk-aq", repo)
    docs, _ = checkout_identity(docs_text, "TEST-uk-aq", "uk-aq-system-docs")
    before = checkout_header(root, identity)
    _, staged = blob_index(root, selected)
    files = baseline_files(root, identity, selected)
    authority = instructions(root, identity, {"revision": before["head"], "paths": []}, selected, current=True)
    docs_head = git(docs, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    day = datetime.now(ZoneInfo("Europe/London")).date().isoformat()
    archives = {}
    for name in writes:
        if archive_eligible(Path(name)):
            body, mode = read_at(root, Path(f"archive/{day}/{name}"), identity=identity)
            archives[name] = {"sha256": content_digest(body), "mode": mode}
    if checkout_header(root, identity) != before:
        raise PolicyError("Shared checkout changed during logical baseline observation")
    result = {"repository": repo, "head": before["head"], "head_ref": before["head_ref"],
              "files": files, "staged": {name: [mode.decode(), oid.decode()]
                                            for name, (mode, oid) in staged.items()},
              "instructions": authority, "docs_revision": docs_head, "archives": archives}
    result["digest"] = fingerprint(result)
    return result


def compare(left, right):
    if not isinstance(left, dict) or not isinstance(right, dict):
        raise PolicyError("Both Macs must independently observe the exact shared scope")
    fields = ("repository", "head", "head_ref", "files", "staged", "instructions",
              "docs_revision", "archives")
    mismatches = [name for name in fields if left.get(name) != right.get(name)]
    return {"status": "matched" if not mismatches else "mismatch", "mismatched_fields": mismatches,
            "left_digest": left.get("digest"), "right_digest": right.get("digest")}


def _reservation(store, repo):
    return private_dir(store.root / "daytime-reservations") / (slug(repo) + ".json")


def reservation_status(store, repo):
    path = _reservation(store, repo)
    if not path.exists():
        return {"status": "free"}
    return json.loads(path.read_text(encoding="utf-8"))


def reserve(store, repo, proposal, sha256):
    with lock(store.root / "daytime-reservation.lock"):
        path = _reservation(store, repo)
        if path.exists():
            raise PolicyError("The Pro shared TEST checkout remains reserved")
        write_atomic(path, canonical({"status": "admitted", "repo": repo, "proposal": proposal,
                                      "sha256": sha256, "run": None, "since": time.time()}).encode())


def reservation_run(store, repo, proposal, run):
    with lock(store.root / "daytime-reservation.lock"):
        path = _reservation(store, repo)
        value = reservation_status(store, repo)
        if value.get("proposal") != proposal or value.get("status") != "admitted":
            raise PolicyError("The Pro checkout reservation changed before execution")
        value.update(run=run, status="running")
        write_atomic(path, canonical(value).encode())


def reservation_finish(store, repo, run):
    with lock(store.root / "daytime-reservation.lock"):
        path = _reservation(store, repo)
        value = reservation_status(store, repo)
        if value.get("run") == run and value.get("status") == "running":
            value["status"] = "handover_pending"
            write_atomic(path, canonical(value).encode())


def reservation_resume(store, repo, run):
    with lock(store.root / "daytime-reservation.lock"):
        path = _reservation(store, repo)
        value = reservation_status(store, repo)
        if value["status"] == "free":
            return  # A run pinned to an earlier controller has no Stage 2 marker.
        if value.get("run") != run or value["status"] not in ("running", "handover_pending"):
            raise PolicyError("A different job owns the Pro shared checkout")
        value["status"] = "running"
        write_atomic(path, canonical(value).encode())


def reservation_release(store, repo, proposal, *, failed=False):
    with lock(store.root / "daytime-reservation.lock"):
        path = _reservation(store, repo)
        value = reservation_status(store, repo)
        if value.get("proposal") != proposal:
            raise PolicyError("The Pro checkout reservation belongs to another proposal")
        if not failed and value.get("status") != "handover_pending":
            raise PolicyError("The Pro invocation has not completed handover")
        path.unlink()
