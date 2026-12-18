"""Deterministic local manager operations. No executor or remote operations."""
import ast
from collections import Counter
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
import csv
from datetime import datetime
import io
import json
from pathlib import Path
import re
import sqlite3
from threading import Lock as ThreadLock
import time

from overnight_checkout import checkout_lock, read_at
from overnight_installation import local_repository_config
from overnight_policy import (CREDENTIAL_SCREENING_DIAGNOSTIC, LONDON, WINDOWS, CredentialScreeningError,
                              PolicyError, canonical, clean, contains_secret, fingerprint, keys, relative,
                              registered_repository, slug, utc, validate_check_rules, validate_tool_profiles)
from oscar_mcp_output import RUN
from overnight_preparation import archive_operation, private_file, private_path, private_parent, unique_fields
from overnight_state import SHARED_OMISSION, LockBusy, shared_prose
from overnight_toolbox_source import (
    MAX_SCOPE, Drift, LocalGit, RepoSource, Unavailable, approved_revision, change_kind,
    diff_lines, exact_paths, is_safe, line_stats, permitted_source, safe_text,
    scope_label, utc_epoch,
)
from overnight_usage import aggregate_usage, allowance_report
from overnight_workspace import Workspace

OPERATIONS = {
    "archive_ensure": "Ensure required same-day TEST first copies locally; routine complete success returns only done.",
    "archive_status": "Inspect exact TEST first-copy archives.",
    "archive_prepare": "Prepare missing first-copy TEST archives in reviewed scope.",
    "archive_verify": "Verify receipt-backed TEST archives and current equality.",
    "repo_status": "Summarise the staged, unstaged, untracked and conflicted TEST paths.",
    "repo_changes": "Compare pinned local TEST endpoints or an approved job baseline.",
    "file_compare": "Compare exact local file pairs and optionally request screened text differences.",
    "repo_compare": "Compare TEST sources or an explicitly registered committed LIVE source.",
    "promotion_check": "Report complete-file promotion evidence against a registered LIVE revision.",
    "structural_check": "Run named isolated structural checks on reviewed exact TEST inputs.",
    "contract_find": "Locate literal evidence in selected routes of pinned TEST System Docs.",
    "config_compare": "Compare reviewed configuration templates and inventories by names and shape.",
    "dependency_find": "Find bounded static and literal source references.",
    "log_summary": "Summarise an operator-registered structured TEST report source.",
    "usage_status": "Report stored allowance and recorded day/week usage without starting Codex.",
    "development_context": "Collect compact scoped evidence for a proposed TEST change.",
}

_ACTIVE_READER_GUARD = ThreadLock()
_ACTIVE_READERS = Counter()


def page_rows(rows, page, size=10):
    start = (page - 1) * size
    return rows[start:start + size], {"page": page, "page_size": size, "total": len(rows),
                                      "next_page": page + 1 if start + size < len(rows) else None}


def summary_state(coverage):
    return "truncated" if coverage.get("omitted") else "incomplete" if coverage.get("unknown") else "observed"


def evidence_rows(rows, page, *, coverage=None, size=10):
    output, paging = page_rows(rows, page, size)
    return {"items": output, "pagination": paging, "coverage": coverage or {"inspected": len(rows), "omitted": 0}}


def identity_digest(source):
    if any(file.state == "withheld" for file in source.working.values()):
        return None
    return fingerprint({"head": source.header["head"], "index": source.header["index"],
                        "files": {name: file.public() for name, file in sorted(source.working.items())}})


class RequestMetrics:
    def __init__(self, timeout=120):
        self.started = time.monotonic()
        self.deadline = self.started + timeout
        self.phase_name = "operation"
        self.failed_phase = None
        self.phase_seconds = Counter()
        self.phase_cpu_seconds = Counter()
        self.counts = Counter()
        self.git_seconds = Counter()
        self.git_cpu_seconds = Counter()
        self.git_calls = Counter()
        self.git_failures = Counter()
        self.file_read_seconds = 0.0
        self.file_read_bytes = 0
        self.lock_wait_seconds = 0.0
        self.reservation = None
        self.repository = None
        self.checkout_root = None
        self.operation = None

    @contextmanager
    def phase(self, name):
        previous = self.phase_name
        started = time.monotonic()
        cpu_started = time.thread_time()
        self.phase_name = name
        try:
            yield
        except BaseException:
            if self.failed_phase is None:
                self.failed_phase = name
            raise
        finally:
            self.phase_seconds[name] += time.monotonic() - started
            self.phase_cpu_seconds[name] += time.thread_time() - cpu_started
            self.phase_name = previous

    def tick(self):
        if time.monotonic() >= self.deadline:
            if self.failed_phase is None:
                self.failed_phase = self.phase_name
            raise TimeoutError("Local toolbox operation exceeded its time budget")

    def add(self, name, amount=1):
        self.counts[name] += amount

    def git_call(self, command, args, elapsed, controller_cpu):
        category = ("git_status_inspection" if command == "ls-files" and args[:1] == ("--others",) else
                    "source_inventory" if command == "ls-files" else
                    "ignore_verification" if command == "check-ignore" else
                    "git_object_io" if command == "cat-file" else "git_metadata")
        self.git_calls[category] += 1
        self.git_seconds[category] += elapsed
        self.git_cpu_seconds[category] += controller_cpu

    def git_failure(self, category):
        self.git_failures[category] += 1

    def file_read(self, elapsed, byte_count):
        self.file_read_seconds += elapsed
        self.file_read_bytes += byte_count

    def lock_observed(self, elapsed, acquired, mode):
        self.lock_wait_seconds += elapsed
        self.reservation = {"state": "acquired" if acquired else "held_lock_conflict", "requested_mode": mode}

    def public(self):
        return {
            "phase": self.failed_phase or self.phase_name,
            "elapsed_seconds": round(time.monotonic() - self.started, 3),
            "phase_seconds": {name: round(value, 3) for name, value in sorted(self.phase_seconds.items())},
            "phase_controller_cpu_seconds": {name: round(value, 3)
                                              for name, value in sorted(self.phase_cpu_seconds.items())},
            "files_discovered": self.counts["files_discovered"],
            "files_inspected": self.counts["files_inspected"],
            "files_hashed": self.counts["files_hashed"],
            "files_excluded": self.counts["files_excluded"],
            "files_omitted": self.counts["files_omitted"],
            "git": {name: {"calls": self.git_calls[name], "elapsed_seconds": round(self.git_seconds[name], 3),
                           "controller_cpu_seconds": round(self.git_cpu_seconds[name], 3)}
                    for name in sorted(self.git_calls)},
            "git_failures": dict(sorted(self.git_failures.items())),
            "working_tree_reads": {"elapsed_seconds": round(self.file_read_seconds, 3),
                                   "bytes": self.file_read_bytes},
            "lock_wait_seconds": round(self.lock_wait_seconds, 3),
            "reservation": self.reservation,
        }


def archive_failure_reason(exc):
    """Classify archive failures without returning private paths or raw diagnostics."""
    if isinstance(exc, CredentialScreeningError):
        return CREDENTIAL_SCREENING_DIAGNOSTIC
    if isinstance(exc, LockBusy):
        return "local_checkout_busy"
    if isinstance(exc, Drift):
        return "registered_checkout_or_source_drift"
    if isinstance(exc, Unavailable):
        return "registered_test_source_unavailable"
    if isinstance(exc, PolicyError):
        detail = str(exc).casefold()
        if "not enabled standalone archive" in detail:
            return "local_archive_authority_disabled"
        if "conflict" in detail:
            return "unresolved_git_index_conflict"
        if "scope" in detail or "outside" in detail:
            return "outside_reviewed_archive_scope"
        if "digest" in detail or "hash" in detail:
            return "reviewed_pre_change_digest_invalid"
        if "instruction" in detail:
            return "applicable_instructions_unavailable_or_changed"
        if "identity" in detail or "origin" in detail:
            return "registered_test_identity_mismatch"
        return "archive_policy_validation_failed"
    if isinstance(exc, (TimeoutError, sqlite3.Error)):
        return "local_archive_evidence_unavailable"
    return "unsafe_or_unreadable_file"


class Toolbox:
    def __init__(self, store, operator, *, job_resolver=None):
        self.store, self.operator, self.job_resolver = store, operator, job_resolver
        self.catalogue = operator.catalogue()
        self.config = local_repository_config(operator, __file__)
        self.settings = self.catalogue.get("toolbox", {})
        keys(self.settings, (), ("repositories", "live_sources", "contract_areas", "logs", "promotion_reviews",
                                 "resolved_catalogue", "live_source_map"))
        self.resolved_catalogue = self.settings.get("resolved_catalogue")
        if self.resolved_catalogue is not None and (
                not isinstance(self.resolved_catalogue, dict) or
                self.resolved_catalogue.get("schema") != "uk-aq-luna-resolved-catalogue.v1" or
                self.resolved_catalogue.get("version") != 1):
            raise PolicyError("The reviewed local repository catalogue is unavailable")
        self._request_metrics = ContextVar(f"luna_toolbox_metrics_{id(self)}", default=None)
        # MCP bindings construct a Toolbox per request; share reader tracking across instances.
        self._active_reader_guard = _ACTIVE_READER_GUARD
        self._active_readers = _ACTIVE_READERS

    def tick(self):
        metrics = self._request_metrics.get()
        if metrics:
            metrics.tick()

    def phase(self, name):
        metrics = self._request_metrics.get()
        return metrics.phase(name) if metrics else nullcontext()

    def request_metrics(self):
        return self._request_metrics.get()

    def call(self, name, request):
        metrics = RequestMetrics()
        metrics.operation = name
        token = self._request_metrics.set(metrics)
        try:
            return self._call(name, request, metrics)
        finally:
            self._request_metrics.reset(token)

    def _call(self, name, request, metrics):
        if name not in OPERATIONS:
            raise PolicyError("Unsupported local toolbox operation")
        try:
            with self.phase("repository_resolution"):
                request = self.canonical_request(name, request)
        except PolicyError:
            return {"operation": name, "environment": "TEST", "observed_at": utc(), "status": "blocked",
                    "reason": "The repository identifier is ambiguous or outside reviewed registration",
                    "coverage": {"inspected": 0, "omitted": None},
                    "diagnostics": metrics.public()}
        if name == "archive_ensure":
            try:
                with self.phase("archive_integrity_and_verification"):
                    payload = self.archive_ensure(request)
                if payload.get("status") == "done":
                    return {"status": "done"}
                if payload.get("status") == "incomplete" and metrics.failed_phase is None:
                    metrics.failed_phase = "archive_integrity_and_verification"
                if (metrics.failed_phase or
                        payload.get("status") in {"blocked", "busy", "incomplete", "stale", "unavailable"}):
                    payload["diagnostics"] = metrics.public()
                return payload
            except (LockBusy, Drift, Unavailable, PolicyError, OSError, ValueError, TypeError,
                    KeyError, TimeoutError, UnicodeError, sqlite3.Error) as exc:
                if isinstance(exc, LockBusy):
                    metrics.lock_observed(exc.wait_seconds, False, exc.requested_mode)
                reason = archive_failure_reason(exc)
                paths = request.get("files", [])
                if isinstance(exc, LockBusy):
                    payload = self.busy_payload(exc, metrics)
                    payload["operation"] = name
                    payload["files"] = [{"path": item if isinstance(item, str) and is_safe(item)
                                         else "<invalid-path>", "reason": reason} for item in paths[:40]]
                else:
                    payload = {"status": "blocked", "files": [{"path": item if isinstance(item, str) and is_safe(item)
                                                                 else "<invalid-path>", "reason": reason}
                                                                for item in paths[:40]]}
                if request.get("diagnostics") or metrics.failed_phase:
                    payload["diagnostics"] = metrics.public()
                return payload
        started = metrics.started
        result = {"operation": name, "environment": "TEST", "observed_at": utc(),
                  "scope": {key: request[key] for key in ("repository", "left_repository", "right_repository",
                                                        "live_source", "live_revision", "revision", "paths", "files",
                                                        "source", "job") if key in request}}
        # Explicit names are already screened by the typed API and exact source checks.
        # Withhold unchecked path values from a failure envelope as well.
        for field,value in list(result["scope"].items()):
            if field in ("paths", "files"):
                result["scope"][field] = [item for item in value if isinstance(item, str) and is_safe(item)]
            elif not isinstance(value,str) or safe_text(value.encode()) is None:
                del result["scope"][field]
        try:
            if name.startswith("archive_"):
                with self.phase("archive_integrity_and_verification"):
                    payload = self.archive(request, name.removeprefix("archive_"))
            else:
                payload = getattr(self, name)(request)
            self.tick()
        except LockBusy as exc:
            payload = self.busy_payload(exc, metrics)
        except Drift as exc:
            payload = {"status": "stale", "reason": archive_failure_reason(exc) if name.startswith("archive_") else str(exc)}
        except (Unavailable, FileNotFoundError, TimeoutError) as exc:
            payload = ({"status": "unavailable", "reason": archive_failure_reason(exc)} if name.startswith("archive_")
                       else {"status": "unavailable", "reason": str(exc) if isinstance(exc, Unavailable)
                             else "Required local evidence is missing or timed out"})
        except (UnicodeError, OSError):
            payload = {"status": "blocked", "reason": "The registered local source could not be read safely"}
        except (PolicyError, KeyError, ValueError, TypeError) as exc:
            payload = ({"status": "blocked", "reason": archive_failure_reason(exc)} if name.startswith("archive_")
                       else {"status": "blocked", "reason": "The requested evidence or registered scope failed validation"})
        with self.phase("response_generation"):
            result.update(status="observed", coverage={"inspected": 0, "omitted": None})
            result.update(payload)
        metrics.phase_name = "complete"
        result["elapsed_seconds"] = round(time.monotonic() - started, 3)
        diagnostics_required = (bool(metrics.failed_phase) or result.get("status") in
                                {"blocked", "busy", "incomplete", "stale", "unavailable"})
        if request.get("diagnostics") or diagnostics_required:
            result["diagnostics"] = metrics.public()
        if len(canonical(result).encode()) > 38_000:
            compact = {k: result[k] for k in ("operation", "observed_at", "elapsed_seconds")}
            if request.get("diagnostics") or diagnostics_required:
                compact["diagnostics"] = metrics.public()
            return {**compact, "status": "truncated", "coverage": {"omitted": None},
                    "reason": "Use a narrower scope or detail selector"}
        return result

    def canonical_request(self, name, request):
        repositories = {"archive_ensure", "archive_status", "archive_prepare", "archive_verify", "repo_status",
                        "repo_changes", "file_compare", "repo_compare", "promotion_check", "structural_check",
                        "config_compare", "dependency_find", "development_context"}
        if name not in repositories:
            return request
        selected = dict(request)
        for field in ("repository", "left_repository", "right_repository"):
            value = selected.get(field)
            if isinstance(value, str):
                selected[field] = self.repository_alias(value)
        return selected

    def repository_alias(self, value):
        registry = (self.resolved_catalogue.get("repositories", {}) if self.resolved_catalogue is not None
                    else self.catalogue["repositories"])
        return registered_repository(value, registry, self.config["test_owner"])

    def busy_payload(self, exc, metrics):
        if metrics.reservation is None or metrics.reservation.get("state") != "held_lock_conflict":
            metrics.lock_observed(exc.wait_seconds, False, exc.requested_mode)
        reservation = {"state": "held_os_lock_conflict", "requested_mode": exc.requested_mode,
                       "wait_seconds": round(exc.wait_seconds, 3), "owner": "unknown_local_operation"}
        if exc.reservation_kind == "checkout":
            root = metrics.checkout_root
            active = []
            inconsistent = False
            state_unknown = False
            if root:
                try:
                    rows = self.store.rows("SELECT run FROM invocations WHERE finished IS NULL")
                except (sqlite3.Error, OSError, ValueError, TypeError):
                    rows = []
                    state_unknown = True
                for row in rows:
                    try:
                        if not isinstance(row["run"], str) or not re.fullmatch(RUN, row["run"]):
                            inconsistent = True
                            continue
                        run = self.store.run(row["run"])
                        direct = run["manifest"].get("direct_checkout")
                        if direct and direct.get("root") == root:
                            active.append(row["run"])
                    except (KeyError, TypeError, ValueError, PolicyError, sqlite3.Error):
                        inconsistent = True
                        continue
            if state_unknown:
                reservation.update(state="unknown_reservation_state", owner="unknown_local_operation")
            elif inconsistent or len(active) > 1:
                reservation.update(state="inconsistent_reservation_state", owner="unknown_local_operation")
            elif len(active) == 1:
                reservation.update(state="correlated_active_job_for_checkout", job=active[0],
                                   owner="correlated_controller_invocation", lock_owner_verified=False)
            else:
                readers = []
                if root:
                    with self._active_reader_guard:
                        readers = sorted({operation for (path, operation), count in self._active_readers.items()
                                          if path == root and count})
                if exc.requested_mode == "exclusive" and readers:
                    reservation.update(state="conflicting_local_deterministic_operation",
                                       owner="local_toolbox_readers", operations=readers[:8])
                elif exc.requested_mode == "shared":
                    reservation.update(state="exclusive_checkout_reservation")
                else:
                    reservation.update(state="checkout_lock_conflict", owner="unknown_local_operation")
        metrics.reservation = reservation
        return {"status": "busy", "reason": "A local OS checkout reservation is actively held",
                "reservation": reservation}

    def registered(self, repo):
        registry = (self.resolved_catalogue.get("repositories", {}) if self.resolved_catalogue is not None
                    else self.catalogue["repositories"])
        ident = slug(repo)
        entry = registry.get(ident)
        if not entry or "local_checkout" not in entry or "review" not in entry or ident == self.config["docs_repo"]:
            raise Unavailable("No registered TEST source")
        if self.resolved_catalogue is not None and entry.get("registration", {}).get("environment") != "TEST":
            raise PolicyError("Only reviewed TEST repositories are available to ordinary toolbox operations")
        settings = self.settings.get("repositories", {}).get(ident, {})
        keys(settings, (), ("commits", "untracked", "templates", "operational", "check_inputs", "promotion_gates"))
        for field in ("untracked", "templates", "operational"):
            if settings.get(field):
                exact_paths(settings[field])
        commits = settings.get("commits", [])
        if not isinstance(commits,list) or len(commits)>20:
            raise PolicyError("Register bounded exact local comparison revisions")
        for revision in commits:
            approved_revision(revision)
        return entry, settings

    def test_source(self, repo, stack, acquired):
        with self.phase("repository_resolution"):
            entry, settings = self.registered(repo)
        root = entry["local_checkout"]["root"]
        registration = entry.get("registration", {})
        metrics = self.request_metrics()
        if metrics:
            metrics.repository = repo
            metrics.checkout_root = root
        if root not in acquired:
            with self.phase("lock_acquisition"):
                stack.enter_context(self.read_checkout_lock(Path(root), metrics))
            acquired.add(root)
        with self.phase("git_metadata_inspection"):
            git = LocalGit(root, self.store.root, registration.get("owner", self.config["test_owner"]),
                           registration.get("repository", repo), self.tick, metrics=metrics)
            if self.resolved_catalogue is not None:
                root_stat, git_stat = git.root.stat(), git.git_dir.stat()
                if ([root_stat.st_dev, root_stat.st_ino] != registration.get("root_identity") or
                        [git_stat.st_dev, git_stat.st_ino] != registration.get("git_identity")):
                    raise Drift("The registered checkout identity changed; review and refresh registration")
            return RepoSource(git, repo, entry, entry["policy"]["read"], settings, metrics=metrics)

    @contextmanager
    def read_checkout_lock(self, root, metrics):
        root_key = str(root)
        operation = metrics.operation if metrics else "local_toolbox_read"
        with checkout_lock(root, shared=True, observer=metrics.lock_observed if metrics else None):
            key = (root_key, operation)
            with self._active_reader_guard:
                self._active_readers[key] += 1
            try:
                yield
            finally:
                with self._active_reader_guard:
                    self._active_readers[key] -= 1
                    if not self._active_readers[key]:
                        del self._active_readers[key]

    def live_source(self, source, revision):
        rule = self.settings.get("live_sources", {}).get(slug(source))
        if not rule or rule.get("enabled") is not True:
            raise Unavailable("No enabled local LIVE committed evidence")
        keys(rule, ("enabled", "root", "owner", "repository", "revision", "observed_at", "paths"),
             ("max_age_seconds","templates","operational","root_identity","git_identity"))
        if (approved_revision(revision) != rule["revision"] or
                slug(rule["owner"]).casefold().startswith("test-") or
                rule["owner"].casefold() == self.config["test_owner"].casefold()):
            raise PolicyError("Compare only the exact registered LIVE repository and revision")
        slug(rule["repository"])
        age_limit = rule.get("max_age_seconds",86400)
        if type(age_limit) is not int or not 1 <= age_limit <= 604800:
            raise PolicyError("Register a bounded LIVE freshness limit")
        exact_paths(rule["paths"])
        for field in ("templates","operational"):
            if rule.get(field):
                exact_paths(rule[field])
        if utc_epoch(rule["observed_at"]) > time.time():
            raise PolicyError("LIVE observation timestamp is in the future")
        with self.phase("git_metadata_inspection"):
            git = LocalGit(rule["root"], self.store.root, rule["owner"], rule["repository"], self.tick,
                           committed_only=True, metrics=self.request_metrics())
        if (("root_identity" in rule and list(git.identity) != rule["root_identity"]) or
                ("git_identity" in rule and list(git.git_identity) != rule["git_identity"])):
            raise Drift("The registered committed-source checkout identity changed")
        if git.run("cat-file", "-t", revision, limit=16) != b"commit\n":
            raise Unavailable("Registered local LIVE commit is absent")
        return RepoSource(git, rule["repository"], {}, rule["paths"], rule, environment="LIVE", revision=revision)

    @contextmanager
    def single(self, repo):
        with ExitStack() as stack:
            src = self.test_source(repo, stack, set())
            yield src
            with self.phase("baseline_and_drift_verification"):
                src.validate()

    @contextmanager
    def pair(self, request):
        with ExitStack() as stack:
            locked = set()
            left = self.test_source(request["left_repository"], stack, locked)
            if "live_source" in request:
                if "right_repository" in request:
                    raise PolicyError("Select one comparison target")
                expected_test = self.settings.get("live_source_map", {}).get(slug(request["live_source"]))
                if expected_test and slug(request["left_repository"]) != expected_test:
                    raise PolicyError("The registered LIVE target maps to a different TEST repository")
                right = self.live_source(request["live_source"], request["right"])
            else:
                repository = request.get("right_repository", request["left_repository"])
                right = left if repository == left.repo else self.test_source(repository, stack, locked)
            yield left, right
            with self.phase("baseline_and_drift_verification"):
                left.validate()
                if right is not left:
                    right.validate()

    def archive_report(self, request, action):
        repo, files = request["repository"], request["files"]
        with self.phase("repository_resolution"):
            entry, settings = self.registered(repo)
        registration = entry.get("registration", {})
        metrics = self.request_metrics()
        if metrics:
            metrics.repository = repo
            metrics.checkout_root = entry["local_checkout"]["root"]
        if registration.get("environment") != "TEST" or not registration.get("owner") or not registration.get("repository"):
            raise Unavailable("Archive source lacks reviewed TEST repository identity")
        with self.phase("git_metadata_inspection"):
            git = LocalGit(entry["local_checkout"]["root"], self.store.root,
                           registration["owner"], registration["repository"], self.tick, metrics=metrics)
        if (registration.get("root_identity") != list(git.identity) or
                registration.get("git_identity") != list(git.git_identity)):
            raise Drift("Registered archive checkout identity changed")
        source = RepoSource(git, repo, entry, entry["policy"]["write"], settings, metrics=metrics)
        return archive_operation(self.store, self.operator, repo, files, action, request.get("expected"),
                                 source=source, tick=self.tick, mirror=self.job_resolver is None)

    def archive_ensure(self, request):
        report = self.archive_report(request, "ensure")
        failures = [{"path": item["path"], "reason": clean(item.get("reason", item["status"]), 160)}
                    for item in report["files"] if item["status"] not in ("created", "reused", "exempt")]
        if failures:
            completed = [item["path"] for item in report["files"] if item["status"] in ("created", "reused", "exempt")]
            return {"status": "incomplete", "files": failures, "completed_paths": completed}
        return {"status": "done"}

    def archive(self, request, action):
        report = self.archive_report(request, action)
        items = report["files"]
        counts = Counter(item["status"] for item in items)
        blocked = sum(counts[key] for key in ("uncertain", "blocked"))
        selected,pagination=page_rows(items,request.get("page",1),size=10)
        return {**report, "files":selected,"pagination":pagination, "status": "incomplete" if blocked else "observed",
                "coverage": {"inspected": len(items), "omitted": 0, "unknown": blocked}, "counts": dict(counts)}

    def status_data(self, src, paths, page, inventory):
        broad_page = paths is None and src.entry.get("policy", {}).get("source_mode") == "repository"
        chosen, coverage = src.select(paths, ("head", "index", "worktree"),
                                      offset=(page - 1) * 10 if broad_page else 0,
                                      maximum=10 if broad_page else MAX_SCOPE)
        with self.phase("instruction_verification"):
            rules = src.instructions(chosen)
        with self.phase("file_identity_and_hashing"):
            src.prepare([(endpoint, name) for name in chosen for endpoint in ("head", "index", "worktree")])
            counts, rows = Counter(), []
            for name in chosen:
                head, index, work = (src.file(endpoint, name) for endpoint in ("head", "index", "worktree"))
                staged, unstaged = change_kind(head, index), change_kind(index, work)
                known = {"added", "deleted", "modified", "mode_changed", "type_changed"}
                if staged in known:
                    counts["staged"] += 1
                if unstaged in known and name in src.index:
                    counts["unstaged"] += 1
                if index.state == "missing" and head.state == "missing" and work.state == "present":
                    counts["untracked"] += 1
                if index.state == "conflicted":
                    counts["conflicted"] += 1
                if staged in ("unknown", "unsupported") or unstaged in ("unknown", "unsupported"):
                    counts["unknown"] += 1
                if (staged, unstaged) != ("identical", "identical"):
                    rows.append({"path": name, "staged": staged, "unstaged": unstaged,
                                 "working_tree": work.public(), "index": index.public()})
        coverage["unknown"] = counts["unknown"]
        result = {"identity": src.header, "scope_digest": identity_digest(src), "reservation": "stable_read",
                  "counts": {key: counts[key] for key in ("staged","unstaged","untracked","conflicted","unknown")},
                  "changed_paths": len(rows), "instructions": rules, "coverage": coverage,
                  "status": summary_state(coverage)}
        if inventory:
            if broad_page:
                result.update(items=rows, pagination={"page": page, "page_size": 10,
                                                     "total_source_paths": coverage["selected"],
                                                     "next_page": page + 1 if coverage["remaining_after_page"] else None})
            else:
                result.update(evidence_rows(rows, page, coverage=coverage))
        else:
            result["sample_changed_paths"] = [item["path"] for item in rows[:8]]
        return result

    def repo_status(self, request):
        with self.single(request["repository"]) as src:
            return self.status_data(src, request.get("paths"), request["page"], request["inventory"])

    def bound_job(self, ident):
        if self.job_resolver is None:
            row = self.store.one("SELECT id,run FROM proposals WHERE id=?", ident)
        else:
            row = self.job_resolver(self.store, ident)
        if not row or not row["run"]:
            raise Unavailable("No approved job baseline")
        claim = self.store.one("SELECT message FROM events WHERE run=? AND kind='proposal_initial_launch'", row["run"])
        proposal = self.store.one("SELECT sha256 FROM proposals WHERE id=? AND run=?", ident, row["run"])
        if not claim or not proposal or json.loads(claim["message"]).get("proposal") != ident:
            raise Unavailable("No approved job baseline")
        run = self.store.run(row["run"])
        if (run["manifest"].get("development_profile") == "daytime" and
                json.loads(claim["message"]).get("sha256") != proposal["sha256"]):
            raise Unavailable("Approved job fingerprint is unavailable")
        return run

    def compare_data(self, left, right, request, *, statistics=False):
        a, b = request["left"], request["right"]
        if a.startswith("archive:") or b.startswith("archive:"):
            raise PolicyError("Use exact file comparison for a receipt-backed archive")
        paths = request.get("paths")
        if paths is not None:
            chosen = exact_paths(paths)
            if any(not left.allow(name) or not right.allow(name) for name in chosen):
                raise PolicyError("Some requested paths fall outside reviewed comparison scope")
            excluded = 0
        else:
            with self.phase("source_discovery"):
                candidates = set(left.entries(a)) | set(right.entries(b))
                if a == "worktree":
                    candidates.update(left.untracked())
                if b == "worktree":
                    candidates.update(right.untracked())
            with self.phase("eligibility_filtering"):
                chosen = sorted(name for name in candidates if is_safe(name) and left.allow(name) and right.allow(name))
                excluded = len(candidates) - len(chosen)
            metrics = self.request_metrics()
            if metrics:
                metrics.add("files_discovered", len(candidates))
                metrics.add("files_excluded", excluded)
        broad_page = paths is None and left.entry.get("policy", {}).get("source_mode") == "repository"
        total = len(chosen)
        offset = (request["page"] - 1) * 10 if broad_page else 0
        limit = 10 if broad_page else MAX_SCOPE
        with self.phase("pagination"):
            chosen = chosen[offset:offset + limit]
        coverage = {"selected": total, "inspected": len(chosen),
                    "omitted": total - len(chosen), "excluded": excluded, "unknown": 0,
                    "source_offset": offset, "remaining_after_page": max(0, total - offset - len(chosen))}
        with self.phase("instruction_verification"):
            left.instructions(chosen)
            if left is not right:
                right.instructions(chosen)
        with self.phase("file_identity_and_hashing"):
            eligible = [name for name in chosen if not (
                right.environment == "LIVE" and
                self.category(name, left, right) == "operational_configuration")]
            left.prepare([(a, name) for name in eligible])
            if right is not left:
                right.prepare([(b, name) for name in eligible])
            rows, counts, lines = [], Counter(), Counter()
            for name in chosen:
                category = self.category(name,left,right)
                if right.environment == "LIVE" and category == "operational_configuration":
                    counts["excluded_operational_configuration"] += 1
                    rows.append({"path":name,"class":category,"change":"excluded_operational_configuration"})
                    continue
                old, new = left.file(a,name), right.file(b,name)
                change = change_kind(old,new)
                counts[change] += 1
                if "binary" in (old.state,new.state):
                    counts["binary"] += 1
                if change in ("unknown","conflicted","unsupported"):
                    coverage["unknown"] += 1
                row = {"path": name, "change": change, "left": old.public(), "right": new.public(),
                       "class": category}
                if statistics and change in ("added","deleted","modified"):
                    row["lines"] = line_stats(old,new)
                    if row["lines"] is not None:
                        lines.update(row["lines"])
                        lines["files_with_line_counts"] += 1
                    else:
                        lines["files_without_line_counts"] += 1
                if change != "identical" or request.get("include_unchanged"):
                    rows.append(row)
        result={"left":left.identity(a),"right":right.identity(b),"counts":dict(counts),
                "status":summary_state(coverage),"coverage":coverage}
        if statistics:
            result["observed_line_totals"] = {key:lines[key] for key in ("added","deleted","files_with_line_counts",
                                                                         "files_without_line_counts")}
        if request.get("inventory",True) or request["page"]>1:
            if broad_page:
                result.update(items=rows, pagination={"page": request["page"], "page_size": 10,
                                                      "total_source_paths": total,
                                                      "next_page": request["page"] + 1 if coverage["remaining_after_page"] else None})
            else:
                result.update(evidence_rows(rows,request["page"],coverage=coverage))
        else:
            result["sample_changed_paths"]=[item["path"] for item in rows[:8]]
            result["inventory_rows"]=len(rows)
        return result

    def category(self, name, *sources):
        for source in sources:
            if scope_label(name, [], source.settings.get("operational", [])) == "operational_configuration":
                return "operational_configuration"
        return scope_label(name, [item for source in sources for item in source.settings.get("templates", [])], [])

    def repo_changes(self, request):
        repo = request["repository"]
        with self.single(repo) as src:
            if "job" in request:
                run = self.bound_job(request["job"])
                direct = run["manifest"].get("direct_checkout")
                if not direct or repo not in run["manifest"]["repos"] or direct["root"] != str(src.git.root):
                    raise PolicyError("Job does not own a baseline for this repository")
                broad = direct.get("source_mode") == "repository"
                all_names = sorted(set(direct["files"]) | {
                    row["path"] for row in self.store.rows("SELECT path FROM snapshots WHERE run=?", run["id"])})
                source_page = broad and request.get("paths") is None
                names = (all_names[(request["page"] - 1) * 10:request["page"] * 10]
                         if source_page else request.get("paths") or all_names)
                names = exact_paths(names) if names else []
                if any((name not in direct["files"] and not broad) or not src.allow(name) for name in names):
                    raise PolicyError("File is outside the approved job baseline")
                with self.phase("instruction_verification"):
                    src.instructions(names)
                with self.phase("file_identity_and_hashing"):
                    src.prepare([("worktree", name) for name in names])
                    rows = []
                    for name in names:
                        pin = direct["files"].get(name, {"sha256": "missing", "dirty": False})
                        current = src.file("worktree",name)
                        receipt = self.store.one("SELECT expected,pending FROM snapshots WHERE run=? AND path=?",
                                                 run["id"],name)
                        rows.append({"path":name,"baseline_sha256":pin["sha256"],"pre_existing_change":pin["dirty"],
                                     "current":current.public(),"delegated_sha256":receipt["expected"] if receipt else None,
                                     "controller_write_confirmed":bool(receipt and not receipt["pending"] and
                                                                       (current.digest or ("missing" if current.state=="missing" else None)) == receipt["expected"])})
                if source_page:
                    return {"job": request["job"], "baseline_head": direct["head"],
                            "right": src.identity("worktree"), "items": rows,
                            "pagination": {"page": request["page"], "page_size": 10,
                                           "total_source_paths": len(all_names),
                                           "next_page": request["page"] + 1 if request["page"] * 10 < len(all_names) else None}}
                return {"job":request["job"],"baseline_head":direct["head"],"right":src.identity("worktree"),
                        **evidence_rows(rows,request["page"])}
            if request.get("stages"):
                a = self.compare_data(src,src,{**request,"left":"head","right":"index"},statistics=True)
                b = self.compare_data(src,src,{**request,"left":"index","right":"worktree"},statistics=True)
                return {"staged":a,"unstaged":b,"coverage":{"inspected":max(a["coverage"]["inspected"],b["coverage"]["inspected"]),
                        "omitted":max(a["coverage"]["omitted"],b["coverage"]["omitted"])}}
            return self.compare_data(src,src,request,statistics=True)

    def repo_compare(self, request):
        with self.pair(request) as (left,right):
            report = self.compare_data(left,right,request)
            report["basis"] = "local repository evidence"
            return report

    def file_pair(self, request, left, right, a, b):
        name_a, name_b = a, b
        old = left.archive(self.store,request["left"],name_a) if request["left"].startswith("archive:") else left.file(request["left"],name_a)
        new = right.archive(self.store,request["right"],name_b) if request["right"].startswith("archive:") else right.file(request["right"],name_b)
        change = change_kind(old,new)
        return old,new,{"old_path":name_a,"new_path":name_b,"left":old.public(),"right":new.public(),
                        "change":change,"byte_equal":old.digest == new.digest if old.digest and new.digest else None,
                        "class": self.category(name_a,left,right) if name_a == name_b else "explicit_path_pair"}

    def file_compare(self, request):
        pairs = request["pairs"]
        with self.pair(request) as (left,right):
            old_paths, new_paths = ([pair[key] for pair in pairs] for key in ("old","new"))
            exact_paths(old_paths)
            exact_paths(new_paths)
            with self.phase("instruction_verification"):
                left.instructions(old_paths)
                right.instructions(new_paths)
            with self.phase("file_identity_and_hashing"):
                eligible = [(old_name, new_name) for old_name, new_name in zip(old_paths, new_paths)
                            if not (right.environment == "LIVE" and any(
                                self.category(path, left, right) == "operational_configuration"
                                for path in (old_name, new_name)))]
                if not request["left"].startswith("archive:"):
                    left.prepare([(request["left"], name) for name in sorted({old for old, _ in eligible})])
                if not request["right"].startswith("archive:"):
                    right.prepare([(request["right"], name) for name in sorted({new for _, new in eligible})])
                rows, diff = [], None
                for old_name,new_name in zip(old_paths,new_paths):
                    if right.environment == "LIVE" and any(self.category(path,left,right) == "operational_configuration"
                                                             for path in (old_name,new_name)):
                        rows.append({"old_path":old_name,"new_path":new_name,"change":"excluded_operational_configuration"})
                        continue
                    old,new,row = self.file_pair(request,left,right,old_name,new_name)
                    rows.append(row)
                    if request["diff"] and len(pairs)==1:
                        diff = diff_lines(old_name,new_name,old,new)
            unknown = sum(item["change"] in ("unknown","unsupported","conflicted") for item in rows)
            result = {"left":left.identity(request["left"]),"right":right.identity(request["right"]),
                      "status":"incomplete" if unknown else "observed",
                      **evidence_rows(rows,request["page"],coverage={"inspected":len(rows),"omitted":0,"unknown":unknown})}
            if request["diff"]:
                result["diff"] = "withheld_or_oversize"
                if len(pairs) != 1:
                    raise PolicyError("Request a diff for one explicit file pair")
                if diff is not None:
                    lines,paging = page_rows(diff,request["page"],12)
                    result.update(diff="".join(lines),diff_pagination=paging)
            return result

    def promotion_check(self, request):
        name = request["acceptance"]
        review = self.settings.get("promotion_reviews",{}).get(slug(name))
        files = exact_paths(request["files"], maximum=40)
        approved_revision(request["test_revision"])
        if "live_source" not in request or "live_revision" not in request:
            raise Unavailable("Supply the existing approved local LIVE source and its exact reviewed revision")
        approved_revision(request["live_revision"])
        ref = {"left_repository":request["repository"],"left":request["test_revision"],
               "right":request["live_revision"],"live_source":request["live_source"]}
        with self.pair(ref) as (test,live):
            if any(not test.allow(path) or not live.allow(path) for path in files):
                raise PolicyError("Promotion scope differs from the reviewed source capability")
            eligible = []
            for path in files:
                category = self.category(path, test, live)
                if category in ("operational_configuration", "unclassified_configuration"):
                    continue
                if category == "shared_template" and any(
                        path not in source.settings.get("templates", []) for source in (test, live)):
                    continue
                eligible.append(path)
            with self.phase("instruction_verification"):
                test.instructions(files)
            with self.phase("file_identity_and_hashing"):
                test.prepare([(request["test_revision"], path) for path in eligible])
                live.prepare([(request["live_revision"], path) for path in eligible])
            acceptance = self.acceptance(review,request,files,test.settings.get("promotion_gates",[]))
            live_identity = live.identity(request["live_revision"])
            max_age = live.settings.get("max_age_seconds",86400)
            if type(max_age) is not int or not 1 <= max_age <= 604800:
                raise PolicyError("Invalid reviewed LIVE comparison freshness limit")
            fresh = 0 <= live_identity["source_age_seconds"] <= max_age
            rows, manifest = [], []
            for path in files:
                category = self.category(path,test,live)
                baseline = review.get("prior_live",{}) if acceptance["matches"] else {}
                if category in ("operational_configuration","unclassified_configuration") or (
                        category=="shared_template" and any(path not in src.settings.get("templates",[])
                                                          for src in (test,live))):
                    status = "excluded" if category == "operational_configuration" else "configuration_review_required"
                    rows.append({"path":path,"status":status,"class":category})
                    continue
                old = live.file(request["live_revision"],path)
                new = test.file(request["test_revision"],path)
                if new.state == "missing":
                    status = "deletion_or_rename_review"
                elif (new.state != "present" or old.state not in ("present","missing") or
                      path in test.index and test.index[path] is None):
                    status = "blocked"
                elif new.digest == old.digest and new.mode == old.mode:
                    status = "identical"
                elif not acceptance["satisfied"]:
                    status = "missing_authority"
                elif not fresh:
                    status = "stale_live_evidence"
                elif path not in baseline:
                    status = "prior_provenance_required"
                else:
                    status = self.promotion_file(test,path,old,baseline[path],request["test_revision"])
                if status in ("eligible_addition","eligible_complete_file_replacement"):
                    manifest.append({"path":path,"sha256":new.digest,"mode":new.mode,
                                     "test_revision":request["test_revision"]})
                rows.append({"path":path,"status":status,"class":category,"test":new.public(),"live":old.public()})
            return {"status":"report_only","test":test.identity(request["test_revision"]),"live":live_identity,
                    "live_freshness_reviewed":fresh and acceptance["matches"],"acceptance":acceptance,
                    "counts":dict(Counter(item["status"] for item in rows)),
                    "proposal_manifest":manifest, **evidence_rows(rows,request["page"])}

    @staticmethod
    def promotion_file(test, path, current_live, previous, proposed_revision):
        if previous is None:
            return "eligible_addition" if current_live.state == "missing" else "possible_newer_or_divergent_live"
        if not isinstance(previous,dict) or set(previous)!={"sha256","mode","test_revision"}:
            return "prior_provenance_required"
        if (current_live.state!="present" or previous["sha256"]!=current_live.digest or
                previous["mode"]!=current_live.mode):
            return "possible_newer_or_divergent_live"
        try:
            prior_revision=approved_revision(previous["test_revision"])
            if not test.git.is_commit_ancestor(prior_revision,proposed_revision):
                return "test_order_unproven"
            origin=test.git.exact_committed(prior_revision,path)
        except Unavailable:
            return "prior_provenance_required"
        if origin.state!="present" or (origin.digest,origin.mode)!=(current_live.digest,current_live.mode):
            return "prior_provenance_required"
        return "eligible_complete_file_replacement"

    def acceptance(self, review, request, files, required_gates):
        result = {"reference":request["acceptance"],"matches":False,"satisfied":False,"kind":"unverified"}
        if not review:
            return result
        keys(review,("repository","test_revision","live_source","live_revision","files","kind",
                     "reviewed_at","test_acceptance","docs_revision","domain_gates","prior_live"),("receipt","run"))
        if (any(review[key] != request[key] for key in ("repository","test_revision","live_source","live_revision")) or
                review["docs_revision"] != self.catalogue["defaults"]["docs_revision"] or
                set(files) != set(exact_paths(review["files"], maximum=40)) or
                not 0 <= time.time() - utc_epoch(review["reviewed_at"]) <= 604800):
            return result
        result["matches"] = True
        gates = review["domain_gates"]
        if (not isinstance(required_gates,list) or not 1 <= len(required_gates) <= 20 or not isinstance(gates,dict)
                or set(gates) != set(required_gates) or not all(
                    isinstance(ref,str) and safe_text(ref.encode()) and re.fullmatch(r"[A-Za-z0-9._-]{1,80}",ref)
                    and slug(gate) == gate and not contains_secret(gate) for gate,ref in gates.items())):
            return result
        keys(review["prior_live"],(),files)
        result["domain_gates"] = gates
        result["authority_revision"] = review["docs_revision"]
        result["kind"] = "operator_attestation" if review["kind"] == "operator_attestation" else "unverified"
        if review["test_acceptance"] is not True:
            return result
        if review["kind"] == "operator_attestation":
            result["satisfied"] = True
        elif review["kind"] == "controller_receipt" and review.get("receipt") and review.get("run"):
            row = self.store.one("SELECT run,task,class,status,candidate,evidence FROM operations WHERE id=? AND run=?",
                                 review["receipt"],review["run"])
            if row and row["class"] == "validate" and row["status"] == "confirmed" and row["candidate"] == request["test_revision"]:
                run = self.store.run(row["run"])
                task = self.store.one("SELECT repo FROM tasks WHERE run=? AND id=?",row["run"],row["task"])
                evidence = json.loads(row["evidence"] or "{}")
                if (task and task["repo"] == request["repository"] and run["manifest"]["mode"] == "overnight"
                        and evidence.get("accepted") is True and evidence.get("revision") == row["candidate"]):
                    result.update(kind="verified_controller_receipt",satisfied=True)
        return result

    def structural_check(self, request):
        with self.single(request["repository"]) as src:
            names = exact_paths(request["paths"], maximum=40)
            with self.phase("instruction_verification"):
                src.instructions(names)
            checks = src.entry["policy"].get("checks", {})
            approved = src.settings.get("check_inputs", {})
            selected = request["checks"]
            if len(set(selected)) != len(selected) or any(
                    name not in checks or set(exact_paths(approved.get(name,[]),maximum=40)) != set(names) for name in selected):
                raise PolicyError("Each named check requires the exact registered input scope")
            if request["endpoint"] == "index" or request["endpoint"].startswith("archive:"):
                raise PolicyError("Checks require a pinned commit or working tree")
            inputs = {}
            with self.phase("file_identity_and_hashing"):
                src.prepare([(request["endpoint"], path) for path in names])
                for path in names:
                    blob = src.file(request["endpoint"],path)
                    if blob.state != "present":
                        return {"status":"incomplete","reason":"A required source input is missing or unsupported",
                                "coverage":{"inspected":len(inputs),"omitted":len(names)-len(inputs)}}
                    inputs[path] = (blob.data,0o700 if blob.mode=="100755" else 0o600)
            pin = Workspace.input_digest((path,*item) for path,item in inputs.items())
            if request["endpoint"] == "worktree" and request.get("expected_inputs") != pin:
                return {"status":"unverified","input_digest":pin,"source":src.identity("worktree"),
                        "reason":"Review the exact observed input digest and resubmit to run checks",
                        "coverage":{"inspected":len(inputs),"omitted":0}}
            if request.get("expected_inputs") and request["expected_inputs"] != pin:
                raise Drift("Requested structural input digest differs")
            selected_rules = {name:checks[name] for name in selected}
            profiles = {rule["profile"] for rule in selected_rules.values() if "profile" in rule}
            config = {**self.config, "tool_profiles": {name:self.config.get("tool_profiles",{})[name] for name in profiles}}
            validate_check_rules(selected_rules,config)
            if contains_secret(canonical(selected_rules)):
                raise PolicyError("A registered check contains credential-like configuration")
            try:
                validate_tool_profiles(config,self.store.root,fill=False)
            except FileNotFoundError:
                return {"status":"incomplete","checks":[{"check":name,"status":"missing_dependency"} for name in selected]}
            adapter = CheckInputs(src, inputs, selected_rules, config, self.tick)
            results = []
            for name, rule in selected_rules.items():
                started = time.monotonic()
                if not 1 <= rule["timeout"] <= 90:
                    results.append({"check":name,"status":"unsupported","reason":"Registered runtime exceeds toolbox bounds"})
                    continue
                try:
                    detail = adapter.check(name,self.store.root)
                except TimeoutError:
                    results.append({"check":name,"status":"timeout","elapsed_seconds":round(time.monotonic()-started,3)})
                    continue
                except FileNotFoundError:
                    results.append({"check":name,"status":"missing_dependency"})
                    continue
                code = detail["exit_code"]
                results.append({"check":name,"status":"passed" if code == 0 else "failed",
                                "exit_code":code,"input_digest":pin,"check_sha256":fingerprint(rule),
                                "elapsed_seconds":round(time.monotonic()-started,3),
                                "diagnostics":diagnostic_categories(detail["output"], code)})
            return {"source":src.identity(request["endpoint"]),"input_digest":pin,
                    "inputs":{path:src.file(request["endpoint"],path).public() for path in names},
                    "status":"passed" if all(item["status"]=="passed" for item in results) else "incomplete",
                    "checks":results,"coverage":{"inspected":len(inputs),"omitted":0},
                    "evidence_kind":"isolated_structural_only"}

    def docs_data(self, request):
        docs_repo = self.config["docs_repo"]
        git = LocalGit(self.catalogue["local_system_docs"],self.store.root,
                       self.config["test_owner"],docs_repo,self.tick,committed_only=True,
                       metrics=self.request_metrics())
        revision = approved_revision(git.run("rev-parse", "--verify", "HEAD^{commit}", limit=64).decode().strip())
        if request.get("revision") is not None and approved_revision(request["revision"]) != revision:
            raise Drift("Requested System Docs authority is stale")
        router = ["system_docs/SYSTEM_OVERVIEW.md"]
        areas = self.settings.get("contract_areas",{})
        for area in request.get("areas",[]):
            if area not in areas:
                raise PolicyError("Select a registered authoritative contract route")
            paths = areas[area]
            if not isinstance(paths,list) or not 1 <= len(paths) <= 12 or not paths[0].endswith("/README.md"):
                raise PolicyError("A registered contract route starts with its area README")
            router.extend(paths)
        chosen = list(dict.fromkeys(router if not request.get("paths") else request["paths"]))
        if len(chosen)>16 or not set(chosen)<=set(router):
            raise PolicyError("Select exact files from the routed contract scope")
        selected_paths = {}
        for name in chosen:
            path = relative(name)
            if (path.parts[0]!="system_docs" or path.suffix!=".md" or
                    any(re.search(r"(?i)(?:^|[-_])(drafts?|archives?|legacy|investigations?)(?:$|[-_.])",part)
                        for part in path.parts[1:])):
                raise PolicyError("Selected contract is outside authoritative documentation")
            selected_paths[name] = path
        committed = git.exact_committed_many(revision, chosen)
        rows, unavailable, omitted = [], 0, 0
        terms = [term.casefold() for term in request.get("terms",[])]
        for name in chosen:
            path = selected_paths[name]
            blob = committed[name]
            if blob.state != "present":
                unavailable += 1
                continue
            heading, authority = None,"unclassified"
            lines=blob.data.decode().splitlines()
            first,last=request.get("line_start",1),request.get("line_end",len(lines))
            if request.get("line_start") and last-first>99:
                raise PolicyError("Use a bounded contract line range")
            for number,line in enumerate(lines,1):
                if line.startswith("#"):
                    heading = line.lstrip("# ").strip()
                    lowered = heading.casefold()
                    if "future" in lowered or "not installed" in lowered:
                        authority = "future_label"
                    elif "current" in lowered or "active runtime" in lowered:
                        authority = "current_label"
                    elif line.startswith("## "):
                        authority = "unclassified"
                if re.search(r"\bapproved future TEST\b",line,re.I):
                    line_authority = "future_label"
                else:
                    line_authority = authority
                if first <= number <= last and (not terms or any(term in line.casefold() for term in terms)):
                    if not terms and not request.get("line_start") and not line.startswith("#"):
                        continue
                    if len(rows)>=800:
                        omitted+=1
                        continue
                    excerpt = screened_excerpt(line,220)
                    rows.append({"path":name,"heading":screened_excerpt(heading,120) if heading else None,
                                 "start_line":number,"end_line":number,"revision":revision,
                                 "authority_label":line_authority,"excerpt":excerpt})
        if git.run("rev-parse", "--verify", "HEAD^{commit}", limit=64).decode().strip() != revision:
            raise Drift("Authoritative System Docs advanced during this observation")
        return {"revision":revision,"routes":router,"selected_paths":chosen,"match":"case-folded literal substring",
                "status":"truncated" if omitted else "incomplete" if unavailable else "observed",
                **evidence_rows(rows,request["page"],coverage={"inspected":len(chosen)-unavailable,
                                                               "omitted_files":unavailable,"omitted_matches":omitted,
                                                               "matches":len(rows)+omitted,"omitted":unavailable+omitted})}

    def contract_find(self, request):
        with self.single(request["repository"]) as src:
            return {**self.docs_data(request),"instructions":src.instructions([])}

    def config_compare(self, request):
        with self.pair(request) as (left,right):
            files = exact_paths(request["paths"],maximum=16)
            left.instructions(files)
            right.instructions(files)
            eligible = [name for name in files if self.category(name, left, right) != "operational_configuration"
                        and name in left.settings.get("templates", [])
                        and name in right.settings.get("templates", [])]
            left.prepare([(request["left"], name) for name in eligible])
            right.prepare([(request["right"], name) for name in eligible])
            rows = []
            for path in files:
                if self.category(path,left,right) == "operational_configuration":
                    rows.append({"path":path,"status":"excluded_operational_configuration"})
                    continue
                if path not in left.settings.get("templates",[]) or path not in right.settings.get("templates",[]):
                    rows.append({"path":path,"status":"outside_reviewed_template_scope"})
                    continue
                old,new = left.file(request["left"],path),right.file(request["right"],path)
                parsed = [config_shape(path,blob) for blob in (old,new)]
                if any(item is None for item in parsed):
                    rows.append({"path":path,"status":"unsupported_or_incomplete","left":old.state,"right":new.state})
                    continue
                (a,flags_a),(b,flags_b)=parsed
                changes=[{"name":name,"left":a.get(name),"right":b.get(name)} for name in sorted(a.keys()|b.keys())
                         if a.get(name)!=b.get(name)]
                rows.append({"path":path,"status":"compared","left_names":len(a),"right_names":len(b),
                             "changes":len(changes),"shape_changes":changes[:8],"omitted_names":max(0,len(changes)-8),
                             "probable_hardcoding":{"left":flags_a[:8],"right":flags_b[:8]}})
            if request.get("detail_path"):
                path = request["detail_path"]
                if path not in files or self.category(path,left,right) == "operational_configuration" or (
                        path not in left.settings.get("templates",[]) or path not in right.settings.get("templates",[])):
                    raise PolicyError("Select a reviewed configuration comparison detail")
                shapes = [config_shape(path,src.file(request[key],path)) for src,key in ((left,"left"),(right,"right"))]
                if any(item is None for item in shapes):
                    raise Unavailable("Configuration structure could not be parsed")
                a,b=(item[0] for item in shapes)
                rows=[{"name":name,"left":a.get(name),"right":b.get(name)} for name in sorted(a.keys()|b.keys())
                      if a.get(name)!=b.get(name)]
            known = sum(row.get("status") == "compared" for row in rows)
            return {"left":left.identity(request["left"]),"right":right.identity(request["right"]),
                    "detail_path":request.get("detail_path"),"values_included":False,
                    **evidence_rows(rows,request["page"],coverage={"inspected":len(files),"omitted":0,
                                                                   "parsed":known if not request.get("detail_path") else 1})}

    def dependency_data(self, src, request):
        endpoint=request["endpoint"]
        seeds=exact_paths(request["files"],maximum=20)
        chosen,coverage=src.select(request.get("paths"),(endpoint,))
        for name in seeds:
            if not src.allow(name):
                raise PolicyError("Dependency seed is outside the reviewed source scope")
        candidates = set(seeds) | set(chosen)
        neighbours = [name for name in chosen if name not in seeds][:MAX_SCOPE-len(seeds)]
        chosen = sorted(set(seeds) | set(neighbours))
        coverage["omitted"] += len(candidates)-len(chosen)
        with self.phase("instruction_verification"):
            src.instructions(chosen)
        with self.phase("file_identity_and_hashing"):
            src.prepare([(endpoint, path) for path in chosen])
        names=set(chosen)
        edges=[]
        unknown=0
        for path in chosen:
            blob=src.file(endpoint,path)
            if blob.state!="present":
                unknown+=1
                continue
            parsed=source_references(path,blob.data.decode(),request.get("symbols",[]))
            if parsed is None:
                unknown+=1
                continue
            for number,kind,reference in parsed:
                target=resolve_reference(path,kind,reference,names)
                edges.append({"path":path,"line":number,"kind":kind,"reference":reference,
                              "target":target,"resolution":"resolved_in_scope" if target else
                              "runtime_unknown" if kind=="dynamic" else "literal_or_outside_scope"})
        direction=request["direction"]
        ordered=[]
        front=set(seeds)
        seen=set()
        for depth in range(1,request["depth"]+1):
            following=set()
            for index,edge in enumerate(edges):
                origin,target=edge["path"],edge["target"]
                hits_symbol=edge["reference"] in request.get("symbols",[])
                match=origin in front if direction=="dependencies" else target in front
                if index not in seen and (match or depth==1 and hits_symbol):
                    seen.add(index)
                    ordered.append({**edge,"depth":depth,"direction":direction})
                    following.add(target if direction=="dependencies" else origin)
            front=following-{None}
        coverage.update(inspected=len(chosen),unknown=unknown)
        return {"source":src.identity(endpoint),"static_only":True,"status":summary_state(coverage),
                **evidence_rows(ordered,request["page"],coverage=coverage)}

    def dependency_find(self, request):
        with self.single(request["repository"]) as src:
            return self.dependency_data(src,request)

    def log_summary(self, request):
        settings=self.settings.get("logs",{}).get(slug(request["source"]))
        if settings is None:
            raise Unavailable("No registered TEST report source")
        kind=settings.get("kind")
        rows=[]
        invalid=0
        omitted=0
        if kind in ("controller_invocations","controller_operations"):
            keys(settings,("kind",))
            run=self.bound_job(request["job"])["id"] if "job" in request else None
            if kind=="controller_invocations" and request.get("record"):
                raise PolicyError("Invocation profiles use job and date filters")
            where,params=log_filter(request,run,by_record=kind=="controller_operations")
            if kind=="controller_operations":
                entries=self.store.rows(f"""SELECT id,class,status,started,finished FROM operations
                    {where} ORDER BY started DESC LIMIT 301""",*params)
                omitted=max(0,len(entries)-300)
                for row in entries[:300]:
                    status={"confirmed":"success","rejected":"failed","needs_rollback":"partial",
                            "rolled_back":"partial","pending":"running_or_unfinished"}.get(row["status"],"unknown")
                    fields={"status":status,"started_at":utc(row["started"]),
                            "finished_at":utc(row["finished"]) if row["finished"] is not None else None,
                            "duration_seconds":round(row["finished"]-row["started"],3) if row["finished"] is not None else None,
                            "evidence_kind":"controller_recorded_operation","operation_class":screened_excerpt(row["class"],40)}
                    if run and re.fullmatch(r"[0-9a-f]{32}",row["id"]):
                        fields["receipt"]=row["id"]
                    rows.append(fields)
                return self.log_result(request,rows,0,omitted)

            entries=self.store.rows(f"""SELECT started,finished,duration,exit_code FROM invocations
                {where} ORDER BY started DESC LIMIT 301""",*params)
            omitted=max(0,len(entries)-300)
            for row in entries[:300]:
                status="running_or_unfinished" if row["finished"] is None else "success" if row["exit_code"]==0 else "failed"
                rows.append({"status":status,"started_at":utc(row["started"]),
                             "finished_at":utc(row["finished"]) if row["finished"] is not None else None,
                             "duration_seconds":row["duration"],"exit_code":row["exit_code"],
                             "evidence_kind":"controller_recorded_invocation"})
        elif kind=="jsonl_operation_v1":
            if "job" in request:
                raise PolicyError("Use the producer's record identifier for this report profile")
            keys(settings,("kind","path"),("categories",))
            path=private_path(settings["path"])
            if path.suffix!=".jsonl" or any(part.casefold() in {"transcripts","auth","credentials","secrets"}
                                           for part in path.parts):
                raise PolicyError("Register only a private structured operation report")
            private_parent(path)
            private_file(path)
            data,_=read_at(path.parent,relative(path.name),limit=1_000_000)
            if data is None:
                raise Unavailable("Reviewed structured report is unavailable")
            records=data.splitlines()
            omitted=max(0,len(records)-1000)
            for line in records[-1000:]:
                try:
                    row=operation_record(line,settings,request)
                except (ValueError,TypeError,KeyError):
                    invalid+=1
                    continue
                if row:
                    rows.append(row)
        else:
            raise PolicyError("Unsupported structured TEST log profile")
        return self.log_result(request,rows,invalid,omitted)

    def log_result(self, request, rows, invalid, omitted):
        if request.get("status"):
            rows=[row for row in rows if row["status"]==request["status"]]
        counts=Counter(row["status"] for row in rows)
        return {"source":request["source"],"status":"incomplete" if invalid or omitted else "observed",
                "counts":dict(counts),"invalid_records":invalid,
                **evidence_rows(rows,request["page"],coverage={"inspected":len(rows),"omitted":omitted,
                                                               "invalid":invalid})}

    def usage_status(self, request):
        now=time.time()
        selected=self.bound_job(request["job"]) if "job" in request else None
        recent=self.store.one("""SELECT usage.run FROM usage JOIN runs ON runs.id=usage.run
                               WHERE json_extract(runs.config,'$.codex_account_sha256')=?
                               ORDER BY usage.id DESC LIMIT 1""",
                              self.config["codex_account_sha256"]) if selected is None else None
        run=selected or (self.store.run(recent["run"]) if recent else None)
        allowance=None
        limits={}
        if run:
            policy=run["manifest"]["usage"]
            from overnight_usage import public_sample
            latest=self.store.one("SELECT observed,snapshot FROM usage WHERE run=? ORDER BY id DESC LIMIT 1",run["id"])
            if latest:
                sample=json.loads(latest["snapshot"] or "null")
                reports=[{"observed":latest["observed"],"sample":sample if public_sample(sample) else None}]
                if not public_sample(sample):
                    prior=self.store.one("""SELECT observed,snapshot FROM usage WHERE run=?
                        AND json_extract(snapshot,'$.observed_epoch') IS NOT NULL ORDER BY id DESC LIMIT 1""",run["id"])
                    if prior:
                        reports.insert(0,{"observed":prior["observed"],"sample":json.loads(prior["snapshot"])})
                allowance=allowance_report(reports,policy,now=now)
                if len(reports)>1:
                    allowance["last_known_windows"]=allowance_report(reports[:1],policy,now=now)["windows"]
            limits={key:policy[key] for key in WINDOWS if key in policy}
        active=self.store.one("""SELECT invocations.run FROM invocations
                              WHERE finished IS NULL ORDER BY started DESC LIMIT 1""")
        today=datetime.now(LONDON).date().isoformat()
        return {"status":"stored_observation" if allowance else "unknown","allowance":allowance,"reserve_policy":limits,
                "account_relationship":run["manifest"].get("manager_account","unknown") if run else "unknown",
                "active_invocation_recorded":bool(active),
                "selected_job_active":bool(active and active["run"]==selected["id"]) if selected else None,
                "stop_reason":screened_excerpt(run["stop_reason"],160) if run and run["stop_reason"] else None,
                "job":request.get("job"),"metadata_refreshed":False,
                "coverage":{"inspected":int(bool(allowance)),"omitted":0},
                "recorded_usage":{period:aggregate_usage(self.store,period,today,run_id=selected["id"] if selected else None,
                                                          by_model=True,tick=self.tick) for period in ("day","week")}}

    def development_context(self, request):
        paths=exact_paths(request["paths"],maximum=30)
        repo=request["repository"]
        with self.single(repo) as src:
            status=self.status_data(src,paths,1,True)
            changes=self.compare_data(src,src,{"paths":paths,"left":request["baseline"],"right":"worktree","page":1,"inventory":True},statistics=True)
            with self.phase("instruction_verification"):
                contracts=self.docs_data({"repository":repo,"revision":request.get("docs_revision"),"areas":request.get("areas",[]),
                                          "terms":request.get("terms",[]),"page":1})
            deps=self.dependency_data(src,{"files":paths[:20],"paths":paths,"endpoint":"worktree","page":1,
                                           "symbols":request.get("symbols",[]),"direction":"dependencies","depth":1})
            files={name:src.file("worktree",name).public() for name in paths}
            content=[]
            if request.get("snippets"):
                for name in paths[:8]:
                    data=src.file("worktree",name).data
                    if data:
                        excerpt=screened_excerpt(data.decode()[:240],240)
                        if excerpt:
                            content.append({"path":name,"excerpt":excerpt})
            anchor=identity_digest(src)
            instruction_lines=[]
            revision=src.header["head"]
            for path in status["instructions"]:
                evidence=src.committed_instruction(path)
                for number,line in enumerate(evidence.data.decode().splitlines(),1):
                    terms=[term.casefold() for term in request.get("terms",[])]
                    if line.startswith("## ") or any(term in line.casefold() for term in terms):
                        excerpt=screened_excerpt(line,180)
                        if excerpt:
                            instruction_lines.append({"path":path,"revision":revision,"line":number,"excerpt":excerpt})
                        if len(instruction_lines)==12:
                            break
                if len(instruction_lines)==12:
                    break
            job=None
            if "job" in request:
                run=self.bound_job(request["job"])
                direct=run["manifest"].get("direct_checkout")
                if not direct or repo not in run["manifest"]["repos"] or direct["root"]!=str(src.git.root):
                    raise PolicyError("Selected job lacks a baseline for this checkout")
                job={"job":request["job"],"head":direct["head"],"pre_existing_paths":[name for name in paths
                         if direct["files"].get(name,{}).get("dirty")],"out_of_baseline_paths":sum(name not in direct["files"] for name in paths)}
        archive_paths=[name for name in paths if permitted_source(name,self.registered(repo)[0]["policy"]["write"])]
        archive={}
        if archive_paths:
            archive=self.archive({"repository":repo,"files":archive_paths},"status")
            with self.single(repo) as src:
                for name in paths:
                    src.file("worktree",name)
                if identity_digest(src)!=anchor:
                    raise Drift("Checkout changed while context components were collected")
        rows=[]
        for section,items in (
                ("source",[{"path":name,**identity} for name,identity in files.items()]),
                ("instructions",instruction_lines),("changes",changes["items"]),("contracts",contracts["items"]),
                ("dependencies",deps["items"]),
                ("archive",archive.get("files",[])),("snippets",content)):
            rows.extend({"section":section,**item} for item in items)
        return {"identity":status["identity"],"scope_digest":status["scope_digest"],"instructions":status["instructions"],
                "dirty_paths":[item["path"] for item in status["items"]],
                "comparison_baseline":changes["left"],"contract_revision":contracts["revision"],"job_baseline":job,
                "component_coverage":{key:data.get("coverage") for key,data in (
                    ("changes",changes),("contracts",contracts),("dependencies",deps),("archive",archive))},
                "component_pages_omitted":[key for key,data in (("changes",changes),("contracts",contracts),("dependencies",deps),("archive",archive))
                                           if data.get("pagination",{}).get("next_page")],
                "omissions":{"archive_outside_write_scope":len(paths)-len(archive_paths),
                             "dependency_seeds_beyond_limit":max(0,len(paths)-20)},
                **evidence_rows(rows,request["page"])}


class CheckInputs(Workspace):
    """Feed exact pre-screened source blobs into the existing isolated check runner."""

    def __init__(self, source, inputs, checks, config, tick):
        self.source,self.files,self.tick=source,inputs,tick
        self.spec={"read":list(inputs),"write":[],"checks":checks}
        self.run={"config":config}

    def reconcile(self):
        self.source.validate()

    def inputs(self, paths):
        for name in sorted(set(paths)):
            yield (name,*self.files[name])

    def candidate_hash(self):
        return self.validation_digest()


def diagnostic_categories(output, code):
    # Use only stable classes. Structural stdout/stderr can contain source or credentials.
    categories=[]
    for label,pattern in (("syntax_error",r"SyntaxError|parse error"),
                          ("missing_dependency",r"ModuleNotFoundError|Cannot find module|No such file"),
                          ("configuration_error",r"ValidationError|schema validation"),
                          ("permission_denied",r"Operation not permitted|Permission denied")):
        if re.search(pattern,output,re.I):
            categories.append(label)
    return categories or (["check_failed"] if code else [])


def screened_excerpt(value, maximum):
    if not value or safe_text(value.encode()) is None:
        return None
    screened=shared_prose(value,maximum)
    return None if screened == SHARED_OMISSION else screened


FIELD_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_. -]{0,80}$")
HARD_CODED = re.compile(r"(?i)(?:https?://|\b(?:TEST|LIVE)-uk-aq\b|(?:secret|token|password|credential)\s*=)")


def config_shape(path,blob):
    if blob.data is None or len(blob.data)>256_000:
        return None
    text=blob.data.decode()
    suffix=Path(path).suffix.lower()
    target_classes={}
    try:
        if suffix==".json":
            def invalid_constant(_):
                raise ValueError("Use standard JSON values")
            value=json.loads(text,object_pairs_hook=unique_fields,parse_constant=invalid_constant)
        elif suffix==".toml":
            import tomllib
            value=tomllib.loads(text)
        elif suffix in (".yml",".yaml"):
            import yaml
            from yaml.tokens import AliasToken, AnchorToken, TagToken
            for number,token in enumerate(yaml.scan(text),1):
                if number>6000 or isinstance(token,(AliasToken,AnchorToken,TagToken)):
                    return None
            class TemplateLoader(yaml.SafeLoader):
                yaml_implicit_resolvers = {
                    letter: [rule for rule in rules if rule[0] != "tag:yaml.org,2002:bool"]
                    for letter, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
                }

                def construct_mapping(self, node, deep=False):
                    self.flatten_mapping(node)
                    return unique_fields(self.construct_pairs(node, deep=deep))

            TemplateLoader.add_implicit_resolver("tag:yaml.org,2002:bool",re.compile(r"^(?:true|false)$",re.I),"tTfF")
            value=yaml.load(text,Loader=TemplateLoader)
        elif suffix==".csv":
            inventory=csv.DictReader(io.StringIO(text))
            name=next((field for field in inventory.fieldnames or [] if field.casefold() in
                       ("variable","variable_name","env_var","binding","name","key")),None)
            if not name:
                return None
            value={}
            recognised_targets={"variable","secret","skip","ignore","disabled","none"}
            for row in inventory:
                key=row.get(name)
                if not key or not FIELD_NAME.fullmatch(key) or safe_text(key.encode()) is None:
                    continue
                value[key]={"required":str(row.get("required","")).lower() in ("true","yes","1"),
                            **({"default":True} if row.get("default") else {})}
                if row.get("target"):
                    target=row["target"].strip().lower()
                    target_classes.setdefault(key,set()).add(target if target in recognised_targets else "other")
        else:
            return None
    except (ValueError, TypeError, RecursionError, ImportError, csv.Error):
        return None
    except Exception as exc:
        if suffix in (".yml",".yaml") and exc.__class__.__module__.startswith("yaml"):
            return None
        raise
    found={}
    stack=[("",value,0)]
    count=0
    while stack:
        current,item,depth=stack.pop()
        count+=1
        if depth>12 or count>2000:
            return None
        if current:
            kind="object" if isinstance(item,dict) else "array" if isinstance(item,list) else type(item).__name__
            shape=found.setdefault(current,{"types":[],"required":None,"default_present":False})
            if kind not in shape["types"]:
                shape["types"].append(kind)
                shape["types"].sort()
            if isinstance(item,dict):
                if type(item.get("required")) is bool:
                    shape["required"]=item["required"] if shape["required"] in (None,item["required"]) else "mixed"
                shape["default_present"] |= "default" in item
        if isinstance(item,dict):
            for key,child in item.items():
                if isinstance(key,str) and FIELD_NAME.fullmatch(key) and safe_text(key.encode()):
                    stack.append(((current+"." if current else "")+key,child,depth+1))
        elif isinstance(item,list):
            stack.extend((current+"[]",child,depth+1) for child in item[:50])
            if len(item)>50:
                return None
    for name, targets in target_classes.items():
        if name in found:
            found[name]["target_classes"]=sorted(targets)
    return found,[number for number,line in enumerate(text.splitlines(),1) if HARD_CODED.search(line)]


JS_REFERENCE=re.compile(r"""(?:\bfrom\s*|\bimport\s*|\b(?:require|import)\(\s*)['"]([A-Za-z0-9_./@-]+)['"]""")
CONFIG_REFERENCE=re.compile(r"""^\s*(?:include|extends|main|path|uses|config)\s*[:=]\s*['"]?([A-Za-z0-9_./@-]+)""",re.M)


def source_references(path,text,symbols):
    suffix=Path(path).suffix.lower()
    rows=[]
    if len(text)>256_000:
        return None
    if suffix==".py":
        try:
            tree=ast.parse(text)
        except (SyntaxError,ValueError,RecursionError):
            return None
        for node in ast.walk(tree):
            if isinstance(node,ast.Import):
                rows.extend((node.lineno,"python_import",item.name) for item in node.names)
            elif isinstance(node,ast.ImportFrom):
                prefix="."*node.level
                rows.extend((node.lineno,"python_import",prefix+name) for name in
                            ([node.module] if node.module else [item.name for item in node.names]))
            elif isinstance(node,ast.Call):
                name=node.func.id if isinstance(node.func,ast.Name) else node.func.attr if isinstance(node.func,ast.Attribute) else None
                if name in symbols:
                    rows.append((node.lineno,"literal_call",name))
                if name in ("__import__","import_module"):
                    rows.append((node.lineno,"dynamic",name))
    elif suffix in (".js",".jsx",".ts",".tsx",".mjs",".cjs"):
        rows.extend((text.count("\n",0,m.start())+1,"module_literal",m[1]) for m in JS_REFERENCE.finditer(text))
        rows.extend((text.count("\n",0,m.start())+1,"dynamic",m[1]) for m in
                    re.finditer(r"""\b(require|import)\(\s*[^\s'"]""",text))
    elif suffix in (".yaml",".yml",".toml",".json",".ini"):
        rows.extend((text.count("\n",0,m.start())+1,"config_literal",m[1]) for m in CONFIG_REFERENCE.finditer(text))
    elif not symbols:
        return None
    for number,line in enumerate(text.splitlines(),1):
        for symbol in symbols:
            if re.search(r"(?<!\w)"+re.escape(symbol)+r"(?!\w)",line):
                rows.append((number,"literal_reference",symbol))
        if len(rows)>500:
            return None
    return sorted(set(row for row in rows if FIELD_NAME.fullmatch(row[2]) or
                      re.fullmatch(r"[A-Za-z0-9_./@-]{1,150}",row[2])))


def resolve_reference(path,kind,reference,names):
    import posixpath
    if kind=="python_import":
        leading=len(reference)-len(reference.lstrip("."))
        parent=Path(path).parent
        for _ in range(max(0,leading-1)):
            parent=parent.parent
        stem=str(parent / reference[leading:].replace(".","/")) if leading else reference.replace(".","/")
        stems={stem} if leading else {stem,str(Path(path).parent/stem)}
        candidates=tuple(candidate for value in stems for candidate in (value+".py",value+"/__init__.py"))
    elif kind in ("module_literal","config_literal"):
        stem=posixpath.normpath(posixpath.join(posixpath.dirname(path),reference))
        candidates=(stem,*(stem+suffix for suffix in (".js",".ts",".tsx",".mjs",".json")))
        if kind=="module_literal" and not reference.startswith("."):
            return None
    else:
        return None
    known=[name for name in candidates if name in names]
    return known[0] if len(known)==1 else None


def log_filter(request,run,*,by_record=False):
    where,params=[],[]
    if run is not None:
        where.append("run=?")
        params.append(run)
    if by_record and request.get("record"):
        if run is None:
            raise PolicyError("Exact controller receipt lookup requires its approved job")
        where.append("id=?")
        params.append(request["record"])
    if request.get("since"):
        where.append("started>=?")
        params.append(utc_epoch(request["since"]))
    if request.get("until"):
        where.append("started<?")
        params.append(utc_epoch(request["until"]))
    return ("WHERE "+" AND ".join(where) if where else ""),params


def operation_record(line,settings,request):
    if len(line)>16_000:
        raise ValueError()
    data=json.loads(line,object_pairs_hook=unique_fields)
    if not isinstance(data,dict) or data.get("schema")!="uk_aq_test_operation_v1":
        raise ValueError()
    started=utc_epoch(data["started_at"])
    if request.get("since") and started<utc_epoch(request["since"]):
        return None
    if request.get("until") and started>=utc_epoch(request["until"]):
        return None
    if request.get("record") and request["record"]!=data.get("id"):
        return None
    status=data["status"]
    if status not in ("success","failed","partial","unknown","skipped"):
        raise ValueError()
    optional={}
    allowed_categories=settings.get("categories",[])
    if isinstance(data.get("category"),str) and data["category"] in allowed_categories and safe_text(data["category"].encode()):
        optional["category"]=slug(data["category"])
    for key in ("duration_seconds","exit_code","count"):
        value=data.get(key)
        if type(value) in (int,float) and -32768<=value<=1_000_000_000:
            optional[key]=value
    record=data.get("id")
    if isinstance(record,str) and re.fullmatch(r"[A-Za-z0-9._-]{1,80}",record) and safe_text(record.encode()):
        optional["record_id"]=record
    if data.get("finished_at"):
        optional["finished_at"]=utc(utc_epoch(data["finished_at"]))
    phases=data.get("phases",{})
    if isinstance(phases,dict):
        optional["phase_seconds"]={key:value for key,value in list(phases.items())[:12]
                                   if key in allowed_categories and FIELD_NAME.fullmatch(key)
                                   and type(value) in (int,float) and 0<=value<=86400}
    return {"started_at":utc(started),"status":status,"evidence_kind":"producer_reported",**optional}
