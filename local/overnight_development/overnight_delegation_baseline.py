"""Exact logical Dropbox checkout evidence shared by Air and Pro.

No raw Git index file or machine path is transferred. Only selected files and
their staged object IDs, modes, instruction authority and first-copy archives
are compared. The observation is repeated before automatic admission.
"""
from datetime import date, datetime
from contextlib import contextmanager
import json
from pathlib import Path
import time
from zoneinfo import ZoneInfo

from overnight_checkout import (archive_relative, baseline_files, checkout_header, checkout_lock,
                                checkout_identity, git, git_directory_identity, instructions, read_at,
                                repository_baseline, source_paths, validate_checkout, verify_docs_pin,
                                validate_checkout_directories, website_archive_workflow)
from overnight_installation import local_repository_config
from overnight_policy import PolicyError, content_digest, fingerprint, registered_repository
from overnight_workspace import archive_eligible
from overnight_workspace import permitted


MODE_COMPARISON = "git-executable-v1"


@contextmanager
def _timed(timings, name):
    if timings is None:
        yield
        return
    started = time.monotonic()
    try:
        yield
    finally:
        timings[name] = round(timings.get(name, 0.0) + time.monotonic() - started, 6)


def logical_mode(mode):
    """Compare ordinary cross-host modes by Git's owner-executable bit.

    Special permission bits are not a benign synchronisation difference.
    None still denotes absence. Never use this for local drift checks.
    """
    if mode is None:
        return None
    if type(mode) is not int or not 0 <= mode <= 0o7777:
        raise PolicyError("Invalid observed source permission mode")
    return mode & 0o7100


def logical_modes(files):
    if not isinstance(files, dict) or any(
            not isinstance(entry, dict) or "mode" not in entry for entry in files.values()):
        raise PolicyError("Incomplete cross-host source mode evidence")
    return {name: {**entry, "mode": logical_mode(entry["mode"])}
            for name, entry in files.items()}


def valid_digest(value):
    return (isinstance(value, str) and len(value) == 64
            and all(char in "0123456789abcdef" for char in value))


def _roots(operator, repo):
    catalogue = operator.catalogue()
    resolved = catalogue.get("toolbox", {}).get("resolved_catalogue", {})
    registry = resolved.get("repositories", {})
    test_owner = local_repository_config(operator, __file__)["test_owner"]
    repo = registered_repository(repo, registry, test_owner)
    entry = registry.get(repo)
    docs = resolved.get("system_docs")
    registration = entry.get("registration", {}) if isinstance(entry, dict) else {}
    owner = registration.get("owner")
    if (not entry or not docs or registration.get("environment") != "TEST" or
            not isinstance(owner, str) or owner.casefold() != test_owner.casefold()):
        raise PolicyError("Both logical TEST checkout and System Docs must be registered")
    return entry, docs, repo


def observe(operator, repo, writes, read_files, *, recorded_archives=None, docs_authority=None,
            source_mode=None, result_scope=False, read_scope=None, write_scope=None, timings=None):
    entry, _, canonical_repo = _roots(operator, repo)
    registration = entry["registration"]
    root, _ = checkout_identity(entry["local_checkout"]["root"], registration["owner"], registration["repository"])
    with checkout_lock(root, shared=True):
        return _observe_locked(operator, canonical_repo, writes, read_files, recorded_archives=recorded_archives,
                               docs_authority=docs_authority, source_mode=source_mode, result_scope=result_scope,
                               read_scope=read_scope, write_scope=write_scope, timings=timings)


def _observe_locked(operator, repo, writes, read_files, *, recorded_archives=None, docs_authority=None,
                    source_mode=None, result_scope=False, read_scope=None, write_scope=None, timings=None):
    entry, docs_entry, repo = _roots(operator, repo)
    broad = (entry["policy"].get("source_mode") if source_mode is None else source_mode) == "repository"
    if source_mode not in (None, "repository", "exact_files"):
        raise PolicyError("Unknown recorded source authority")
    writes = source_paths(writes, write=True, empty=True, maximum=None if broad else 40)
    hints = source_paths(read_files, empty=True, maximum=None if broad else 40)
    if broad and not result_scope:
        writes, selected = [], []
    else:
        selected = sorted(set(writes) | set(hints))
    if not broad and (len(selected) > 40 or not selected):
        raise PolicyError("Select up to 40 exact shared source paths")
    if (any(not permitted(Path(name), entry["policy"]["read"] if read_scope is None else read_scope)
            for name in selected) or
            any(not permitted(Path(name), entry["registration"]["write_eligible"] if write_scope is None else write_scope)
                for name in writes)):
        raise PolicyError("Shared baseline exceeds the reviewed TEST registration ceiling")
    root_text = entry["local_checkout"]["root"]
    registration = entry["registration"]
    root, identity = checkout_identity(root_text, registration["owner"], registration["repository"])
    operation_git_identity = git_directory_identity(root)
    validate_checkout_directories(root, identity, operation_git_identity)
    with _timed(timings, "checkout_header_capture_seconds"):
        before = checkout_header(root, identity)
    if broad:
        inventory, staged = repository_baseline(root, identity, include_staged=True, timings=timings)
    else:
        inventory = None
        files, staged = baseline_files(root, identity, selected, include_staged=True, timings=timings)
    relevant = inventory if broad else selected
    if broad:
        files = {name: inventory.get(name, {"sha256": "missing", "mode": None, "dirty": False})
                 for name in selected}
    authority = instructions(root, identity, {"revision": before["head"], "paths": []}, relevant,
                             current=True, timings=timings)
    if docs_authority is None:
        with _timed(timings, "docs_revision_verification_seconds"):
            from overnight_toolbox_source import current_docs_revision, registered_docs_git
            reader = registered_docs_git(operator.catalogue(), local_repository_config(operator, __file__),
                                         operator.path.parent)
            docs_head = current_docs_revision(reader)
            authority_revision = docs_head
    else:
        with _timed(timings, "docs_revision_verification_seconds"):
            authority_revision = docs_authority["revision"]
            docs_head = verify_docs_pin(docs_entry["root"], docs_entry["owner"], docs_entry["repository"],
                                        authority_revision, docs_authority["files"])
    day = datetime.now(ZoneInfo("Europe/London")).date().isoformat()
    recorded_archives = recorded_archives or {}
    if set(recorded_archives) - set(writes):
        raise PolicyError("Recorded archive scope differs from the selected TEST files")
    archives = {}
    with _timed(timings, "archive_evidence_reads_seconds"):
        for name in writes:
            if archive_eligible(Path(name), repo) or website_archive_workflow(name, repo) or name in recorded_archives:
                selected_day = recorded_archives.get(name, {}).get("date_london", day)
                try:
                    if date.fromisoformat(selected_day).isoformat() != selected_day:
                        raise ValueError()
                except (TypeError, ValueError):
                    raise PolicyError("Recorded archive date is invalid") from None
                body, mode = read_at(root, archive_relative(name, repo, selected_day), identity=identity)
                archives[name] = {"sha256": content_digest(body), "mode": mode}
    with _timed(timings, "checkout_header_recheck_seconds"):
        after = checkout_header(root, identity)
    if after != before:
        raise PolicyError("Shared checkout changed during logical baseline observation")
    validate_checkout_directories(root, identity, operation_git_identity)
    result = {"repository": repo, "head": before["head"], "head_ref": before["head_ref"],
              "files": files, "staged": {name: [mode.decode(), oid.decode()]
                                            for name, (mode, oid) in staged.items()},
              "instructions": authority, "docs_revision": authority_revision, "archives": archives,
              "mode_comparison": MODE_COMPARISON}
    if broad:
        result["source_mode"] = "repository"
        result["inventory_sha256"] = fingerprint(inventory)
        result["logical_inventory_sha256"] = fingerprint(logical_modes(inventory))
        result["staged"] = fingerprint(result["staged"])
    result["digest"] = fingerprint(result)
    result["docs_current_head"] = docs_head
    return result


def compare(left, right):
    if not isinstance(left, dict) or not isinstance(right, dict):
        raise PolicyError("Both Macs must independently observe the exact shared scope")
    fields = ("repository", "head", "head_ref", "staged", "instructions",
              "docs_revision", "source_mode", "mode_comparison")
    mismatches = [name for name in fields if left.get(name) != right.get(name)]
    versions = (left.get("mode_comparison"), right.get("mode_comparison"))
    if versions == (MODE_COMPARISON, MODE_COMPARISON):
        for name in ("files", "archives"):
            if logical_modes(left.get(name)) != logical_modes(right.get(name)):
                mismatches.append(name)
        if "repository" in (left.get("source_mode"), right.get("source_mode")):
            if not all(valid_digest(item.get(key)) for item in (left, right)
                       for key in ("inventory_sha256", "logical_inventory_sha256")):
                raise PolicyError("Incomplete repository inventory comparison evidence")
            if left["logical_inventory_sha256"] != right["logical_inventory_sha256"]:
                mismatches.append("logical_inventory_sha256")
    elif versions == (None, None):
        # Historical comparisons retain their original exact-mode meaning.
        mismatches.extend(name for name in ("files", "archives", "inventory_sha256")
                          if left.get(name) != right.get(name))
    elif "mode_comparison" not in mismatches:
        mismatches.append("mode_comparison")
    return {"status": "matched" if not mismatches else "mismatch", "mismatched_fields": mismatches,
            "left_digest": left.get("digest"), "right_digest": right.get("digest")}


def recorded_result(store, run, *, timings=None):
    """Bind handover to the Pro's durable broker result, not two later observations."""
    direct = run["manifest"]["direct_checkout"]
    with checkout_lock(Path(direct["root"]), shared=True):
        return _recorded_result_locked(store, run, timings=timings)


def _recorded_result_locked(store, run, *, timings=None):
    """Build handover identities while the registered checkout has a shared reservation."""
    direct = run["manifest"]["direct_checkout"]
    with _timed(timings, "recorded_snapshot_query_seconds"):
        rows = store.rows("SELECT path,expected,pending,mode FROM snapshots WHERE run=?", run["id"])
    broad = direct.get("source_mode") == "repository"
    if any(row["pending"] is not None or not broad and row["path"] not in direct["files"] for row in rows):
        raise PolicyError("Delegated source write remains unresolved")
    if len({row["path"] for row in rows}) != len(rows):
        raise PolicyError("Delegated result has multiple source snapshots for one path")
    validate_checkout(run, snapshots=rows, timings=timings)
    with _timed(timings, "recorded_source_identity_assembly_seconds"):
        snapshots = {row["path"]: row for row in rows}
        files = {}
        for name in (snapshots if broad else direct["files"]):
            pin = direct["files"].get(name, {"sha256": "missing", "mode": None, "dirty": False})
            row = snapshots.get(name)
            digest = row["expected"] if row else pin["sha256"]
            files[name] = {"sha256": digest,
                           "mode": None if digest == "missing" else (row["mode"] or 0o600) if row else pin["mode"]}
    archives = {}
    with _timed(timings, "recorded_archive_receipt_recovery_seconds"):
        for item in store.rows("SELECT message FROM events WHERE run=? AND kind='direct_archive' ORDER BY id", run["id"]):
            receipt = json.loads(item["message"])
            name = receipt.get("path")
            if (name not in direct["files"] and not broad or
                    receipt.get("status") not in ("created", "reused", "exempt")):
                raise PolicyError("Recorded delegated archive outcome is incomplete")
            if receipt["status"] == "exempt":
                continue
            day = receipt.get("date_london")
            if (not isinstance(day, str) or date.fromisoformat(day).isoformat() != day or
                    receipt.get("archive") != str(archive_relative(name, run["manifest"]["tasks"][0]["repo"], day))):
                raise PolicyError("Recorded delegated archive path is invalid")
            digest = receipt.get("archive_sha256")
            if not isinstance(digest, str) or len(digest) != 64:
                raise PolicyError("Recorded delegated archive identity is incomplete")
            prior = archives.get(name)
            if prior and prior["sha256"] != digest:
                raise PolicyError("Recorded delegated first-copy archive identities conflict")
            archives[name] = {"date_london": day, "sha256": digest,
                              "first_copy_evidence": receipt.get("first_copy_evidence", "unknown")}
    repo = run["manifest"]["tasks"][0]["repo"]
    for name in (snapshots if broad else direct["files"]):
        pin = direct["files"].get(name, {"sha256": "missing"})
        if (name in snapshots and pin["sha256"] != "missing"
                and name not in direct["archive_exempt"]
                and (archive_eligible(Path(name), repo) or name in direct["archive_required"])
                and name not in archives):
            raise PolicyError("Recorded delegated source change has no required first-copy archive")
    authority = ({"revision": direct["docs_revision"], "files": direct["docs_files"]}
                 if "docs_revision" in direct else None)
    return {"files": files, "archives": archives, "docs_authority": authority}


def verify_recorded_observation(result, baseline, *, cross_host=False):
    if cross_host and baseline.get("mode_comparison") != MODE_COMPARISON:
        raise PolicyError("Incompatible cross-host mode comparison evidence")
    if set(result["files"]) != set(baseline["files"]):
        raise PolicyError("Handover scope differs from the recorded job")
    for name, expected in result["files"].items():
        actual = baseline["files"][name]
        actual_mode, expected_mode = actual["mode"], expected["mode"]
        if cross_host:
            actual_mode, expected_mode = logical_mode(actual_mode), logical_mode(expected_mode)
        if (actual["sha256"], actual_mode) != (expected["sha256"], expected_mode):
            raise PolicyError("Handover source differs from the recorded job result")
    for name, expected in result["archives"].items():
        if baseline["archives"].get(name, {}).get("sha256") != expected["sha256"]:
            raise PolicyError("Handover archive differs from the recorded job receipt")
