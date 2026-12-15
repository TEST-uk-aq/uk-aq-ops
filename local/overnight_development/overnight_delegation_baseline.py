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
from overnight_policy import PolicyError, content_digest, fingerprint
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
