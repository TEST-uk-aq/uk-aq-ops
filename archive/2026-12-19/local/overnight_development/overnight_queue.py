"""Persistent shared daytime/overnight queue and account execution reservations."""
from contextlib import contextmanager, nullcontext
import json
import os
from pathlib import Path
import re
import stat
import signal
import time

from overnight_policy import (MANAGER_COMPLETED, PolicyError, canonical, clean, fingerprint, integer,
                              overnight_auth_home, private_dir, usage_available, usage_stop)
from overnight_state import LockBusy, lock


DEFAULT_CAPACITY = 1
MAX_CAPACITY = 1
TERMINAL = {"completed", "failed", "stopped", "cancelled", "expired", "interrupted", "rejected", "allowance_exhausted"}


class QueueWait(LockBusy):
    def __init__(self, reason):
        super().__init__("Waiting for shared Luna execution capacity", requested_mode="exclusive",
                         reservation_kind="execution_slot")
        self.reason = reason


def execution_capacity(store):
    """Read the optional machine-local capacity cap; absence keeps the approved default."""
    path = store.root / "coordination-policy.json"
    try:
        info = path.lstat()
    except FileNotFoundError:
        return DEFAULT_CAPACITY
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
            or info.st_nlink != 1 or info.st_size > 4096):
        raise PolicyError("Private controller coordination policy is unsafe")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            before = os.fstat(handle.fileno())
            raw = handle.read(4097)
            after = os.fstat(handle.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or before.st_mode & 0o077
                or before.st_nlink != 1 or before.st_size > 4096 or len(raw) > 4096
                or (info.st_dev, info.st_ino) != (before.st_dev, before.st_ino)
                or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) !=
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)):
            raise PolicyError("Private controller coordination policy changed during read")
        value = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, ValueError):
        raise PolicyError("Private controller coordination policy is invalid") from None
    if (not isinstance(value, dict) or set(value) != {"version", "max_concurrent_executions"}
            or type(value["version"]) is not int or value["version"] != 1):
        raise PolicyError("Use the exact controller coordination policy schema")
    return integer(value["max_concurrent_executions"], 1, MAX_CAPACITY,
                   "maximum concurrent Luna executions")


def _priority(manifest):
    return max((task.get("priority", 0) for task in manifest.get("tasks", [])
                if isinstance(task, dict) and type(task.get("priority", 0)) is int), default=0)


def _event(store, task, kind, detail):
    store.update("INSERT INTO controller_queue_events (task,occurred,kind,detail) VALUES (?,?,?,?)",
                 task, time.time(), kind, clean(detail, 500))


def enqueue_run(store, run_id, *, status="queued", resume=False, locked=False):
    """Persist a run without launching a process; caller may include its launch receipt."""
    run = store.run(run_id)
    request = fingerprint([run["scope_hash"], run["manifest"]])
    manifest = run["manifest"]
    task_type = ("documentation" if "documentation" in manifest else
                 "daytime" if manifest.get("development_profile") == "daytime" else "overnight")
    now = time.time()
    with nullcontext() if locked else store.tx():
        existing = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        if existing:
            if existing["request_sha256"] != request or existing["run"] != run_id:
                raise PolicyError("Queue task identity was reused for different scope")
            if resume:
                if run["stop_reason"] or existing["status"] not in ("interrupted", "waiting"):
                    raise PolicyError("This task is not eligible for explicit resume")
                if store.one("SELECT 1 FROM execution_reservations WHERE task=?", run_id):
                    raise PolicyError("Reconcile uncertain execution ownership before resume")
                store.update("UPDATE controller_queue SET status='queued',waiting_reason=NULL,retry_at=0,updated=? WHERE id=?",
                             now, run_id)
                _event(store, run_id, "requeued", "explicit_operator_resume")
        else:
            sequence = store.one("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM controller_queue")["next"]
            store.update("INSERT INTO controller_queue "
                         "(id,request_sha256,task_type,client,sequence,priority,created,deadline,status,run,updated) "
                         "VALUES (?,?,?,?,?,?,?,?,?,?,?)", run_id, request, task_type, manifest.get("manager_client"),
                         sequence, _priority(manifest), now, run["deadline"], status, run_id, now)
            _event(store, run_id, "enqueued", task_type)
    return queue_status(store, run_id)


def _set_waiting(store, task_id, reason, *, delay=0):
    if store.update("UPDATE controller_queue SET status='waiting',waiting_reason=?,retry_at=?,updated=? "
                    "WHERE id=? AND status IN ('queued','waiting') AND "
                    "(waiting_reason IS NOT ? OR retry_at<=?)", reason, time.time()+delay, time.time(),
                    task_id, reason, time.time()):
        _event(store, task_id, "waiting", reason)


def _mark_interrupted(store, task, reason):
    now = time.time()
    store.update("UPDATE controller_queue SET status='interrupted',waiting_reason=?,updated=? WHERE id=?",
                 reason, now, task)
    store.update("UPDATE runs SET status='interrupted',phase=NULL,updated=? WHERE id=? "
                 "AND status NOT IN ('completed','failed','stopped')", now, task)
    store.update("UPDATE tasks SET status='interrupted' WHERE run=? AND status='running'", task)
    _event(store, task, "interrupted", reason)


def _slot_path(store, slot=1):
    return private_dir(store.root / "execution-slots") / f"slot-{slot}.lock"


def _account_pin(run):
    value = run["config"].get("codex_account_sha256")
    return value if isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) else None


def _repository_claims(run):
    manifest = run["manifest"]
    claims = {}
    for repository, scope in manifest.get("repos", {}).items():
        claims["repo:" + repository] = "exclusive" if scope.get("write") or manifest["mode"] == "overnight" else "shared"
    if direct := manifest.get("direct_checkout"):
        repo = manifest["tasks"][0]["repo"]
        claims["checkout:" + fingerprint(direct["root"])] = claims.get("repo:" + repo, "shared")
    return claims


def _resources_available(store, run):
    claims = _repository_claims(run)
    return all(row["resource"] not in claims or (claims[row["resource"]] == row["mode"] == "shared")
               for row in store.rows("SELECT resource,mode FROM repository_reservations WHERE task!=?", run["id"]))


def _expire_or_wait(store, row, run, now):
    reason = run["stop_reason"]
    if row["deadline"] <= now or reason:
        if row["deadline"] <= now or reason == "Europe/London deadline reached":
            status = "expired"
        elif reason in ("Useful authorised work exhausted", MANAGER_COMPLETED):
            status = "failed" if store.one("SELECT 1 FROM tasks WHERE run=? AND status!='completed'", run["id"]) else "completed"
        elif reason == "Operator or Oscar stop":
            status = "cancelled"
        elif any(word in reason.lower() for word in ("allowance", "paid usage", "spend", "included-only")):
            status = "allowance_exhausted"
        else:
            status = "stopped"
        store.update("UPDATE controller_queue SET status=?,waiting_reason=?,updated=? WHERE id=? AND status IN ('queued','waiting')",
                     status, "deadline_elapsed" if status == "expired" else "run_stopped", now, row["id"])
        if not reason:
            store.latch_locked(run["id"], run, "Europe/London deadline reached")
        _event(store, row["id"], status, "deadline_or_stop")
        if not store.one("SELECT 1 FROM execution_reservations WHERE task=?", row["id"]):
            store.update("DELETE FROM repository_reservations WHERE task=?", row["id"])
        return True
    if run["paused"]:
        _set_waiting(store, row["id"], "run_paused", delay=5)
        return True
    if run["status"] == "awaiting_manager" and not store.has_pending_work(run["id"]):
        _set_waiting(store, row["id"], "awaiting_manager", delay=5)
        return True
    if run["manifest"].get("start_at"):
        from overnight_policy import start_epoch
        if start_epoch(run["manifest"]["start_at"]) > now:
            _set_waiting(store, row["id"], "waiting_for_start_window", delay=5)
            return True
    if not _account_pin(run) or run["manifest"].get("usage", {}).get("mode") != "required":
        store.update("UPDATE controller_queue SET status='rejected',waiting_reason='included_executor_required',updated=? WHERE id=?",
                     now, row["id"])
        store.update("UPDATE runs SET status='failed' WHERE id=? AND stop_reason IS NULL", run["id"])
        _event(store, row["id"], "rejected", "included_executor_required")
        return True
    if not _resources_available(store, run):
        _set_waiting(store, row["id"], "waiting_for_repository_reservation", delay=5)
        return True
    return False


def candidates(store):
    """Order currently possible work. Admission probes occur individually outside SQL."""
    now = time.time()
    with store.tx():
        if store.one("SELECT 1 FROM execution_reservations LIMIT 1"):
            return []
        result = []
        for row in store.rows("SELECT * FROM controller_queue WHERE status IN ('queued','waiting') "
                              "ORDER BY priority DESC,sequence"):
            run = store.run(row["run"])
            if not _expire_or_wait(store, row, run, now) and row["retry_at"] <= now:
                result.append(row["id"])
        return result


def claim(store, run_id):
    """Reserve startup conservatively before any authentication/child process starts."""
    execution_capacity(store)
    with store.tx():
        eligible = []
        now = time.time()
        for candidate in store.rows("SELECT * FROM controller_queue WHERE status IN ('queued','waiting') ORDER BY priority DESC,sequence"):
            if candidate["retry_at"] <= now and not _expire_or_wait(store, candidate, store.run(candidate["run"]), now):
                eligible.append(candidate["id"])
        if not eligible or eligible[0] != run_id:
            return False
        row = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        run = store.run(run_id)
        if (not row or row["status"] not in ("queued", "waiting") or row["retry_at"] > time.time()
                or store.one("SELECT 1 FROM execution_reservations LIMIT 1")
                or _expire_or_wait(store, row, run, time.time())):
            return False
        store.update("INSERT INTO execution_reservations (slot,task,run,account_pin,usage,started) VALUES (1,?,?,?,?,?)",
                     run_id, run_id, _account_pin(run), canonical(run["manifest"]["usage"]), time.time())
        for resource, mode in _repository_claims(run).items():
            store.update("INSERT OR IGNORE INTO repository_reservations (resource,task,mode) VALUES (?,?,?)", resource, run_id, mode)
        store.update("UPDATE controller_queue SET status='starting',waiting_reason=NULL,generation=generation+1,"
                     "invocation=NULL,launcher_pid=?,updated=? WHERE id=?", os.getpid(), time.time(), run_id)
        _event(store, run_id, "startup_claimed", "slot 1")
        return True


def admit(store, run_id, observation, policy):
    """Commit actual admission against fresh authenticated evidence and the exact claim."""
    now = time.time()
    with store.tx():
        row = store.one("SELECT status FROM controller_queue WHERE id=?", run_id)
        reservation = store.one("SELECT account_pin FROM execution_reservations WHERE slot=1 AND run=?", run_id)
        if not row or row["status"] != "starting" or not reservation:
            raise PolicyError("Queue admission claim is no longer current")
        store.assert_open(run_id)
        if (reservation["account_pin"] != _account_pin(store.run(run_id)) or not observation
                or not observation.get("_account_key") or observation.get("bucket") != policy["bucket"]
                or not usage_available(observation, policy, now) or usage_stop(observation, policy, now)):
            raise QueueWait("waiting_for_included_allowance")
        store.update("INSERT INTO usage (run,observed,snapshot) VALUES (?,?,?)", run_id, now, canonical(observation))
        store.update("UPDATE controller_queue SET status='running',admitted=1,updated=? WHERE id=?", now, run_id)
        _event(store, run_id, "execution_admitted", "fresh included allowance verified")


def shared_usage_policy(store, run_id, policy):
    reservation = store.one("SELECT account_pin FROM execution_reservations WHERE run=?", run_id)
    if not reservation or reservation["account_pin"] != _account_pin(store.run(run_id)):
        raise PolicyError("Shared included-allowance reservation is unavailable")
    # One slot is mandatory; unresolved exposure prevents all subsequent claims.
    return policy


def _settlement_blocker(store, run_id):
    run = store.run(run_id)
    marker = overnight_auth_home() / "active"
    lease = Path(run["config"]["codex_home"]) / "auth.json"
    if os.path.lexists(marker) or os.path.lexists(lease):
        return "authentication_lease_unresolved"
    child = store.one("SELECT child_pid,child_exit,child_reconciled_at FROM execution_reservations WHERE run=?", run_id)
    if child and child["child_pid"] is not None and child["child_exit"] is None and child["child_reconciled_at"] is None:
        return "child_app_server_exit_unresolved"
    if store.one("SELECT 1 FROM operations WHERE run=? AND status IN ('pending','unknown','needs_rollback')", run_id):
        return "pending_operation_unresolved"
    if store.one("SELECT 1 FROM git_journal WHERE run=? AND state='pending'", run_id):
        return "pending_git_operation_unresolved"
    if store.one("SELECT 1 FROM snapshots WHERE run=? AND pending IS NOT NULL", run_id) or store.one(
            "SELECT 1 FROM documentation_drafts WHERE run=? AND pending IS NOT NULL", run_id):
        return "pending_source_edit_unresolved"
    if store.one("SELECT 1 FROM invocations WHERE run=? AND finished IS NULL AND reconciled_at IS NULL", run_id):
        return "invocation_exit_unresolved"
    return None


def _release(store, run_id, *, repositories=True):
    if repositories:
        store.update("DELETE FROM repository_reservations WHERE task=?", run_id)
    store.update("DELETE FROM execution_reservations WHERE run=?", run_id)
    _event(store, run_id, "slot_released", "slot 1")


def finish_run(store, run_id, *, waiting=None, rejected=None):
    """Called only after owned child and authentication contexts have exited."""
    with store.tx():
        run = store.run(run_id)
        row = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        if not row or not store.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
            return
        if blocker := _settlement_blocker(store, run_id):
            _mark_interrupted(store, run_id, blocker)
            return
        reason = run["stop_reason"]
        invocation = store.one("SELECT finished,exit_code FROM invocations WHERE directory=?", row["invocation"]) if row["invocation"] else None
        if reason == "Europe/London deadline reached" or time.time() >= row["deadline"]:
            status, reason = "expired", "deadline_elapsed"
        elif row["status"] == "cancelling" or reason == "Operator or Oscar stop":
            status = "cancelled"
        elif reason in ("Useful authorised work exhausted", MANAGER_COMPLETED):
            status = "completed" if invocation and invocation["exit_code"] == 0 else "failed"
        elif reason and any(word in reason.lower() for word in ("allowance", "paid usage", "spend", "included-only")):
            status = "allowance_exhausted"
        elif reason:
            status = "stopped"
        elif rejected:
            status, reason = "rejected", rejected
        elif waiting or run["paused"]:
            status, reason = "waiting", waiting or "run_paused"
        elif run["status"] in ("completed", "failed"):
            status = run["status"]
        else:
            status, reason = "interrupted", "invocation_interrupted"
        if status == "rejected" and not run["stop_reason"]:
            store.update("UPDATE runs SET status='failed',phase=NULL WHERE id=?", run_id)
            store.update("UPDATE tasks SET status='blocked',note=? WHERE run=? AND status='queued'", reason, run_id)
            run["status"] = "failed"
        result = canonical({"run_status": run["status"], "generation": row["generation"],
                            "invocation_finished": bool(invocation and invocation["finished"] is not None),
                            "exit_code": invocation["exit_code"] if invocation else None})
        delay = (0 if waiting == "next_overnight_objective" else 5 if waiting == "awaiting_manager" else
                 max(15, run["manifest"]["usage"]["poll_seconds"]) if waiting else 0)
        retry = time.time() + delay
        if status == "waiting" and reason == "next_overnight_objective":
            store.update("UPDATE runs SET status='ready' WHERE id=? AND status='running'", run_id)
        store.update("UPDATE controller_queue SET status=?,waiting_reason=?,result=?,retry_at=?,updated=? WHERE id=?",
                     status, reason, result, retry, time.time(), run_id)
        # Unresolved/paused partial direct work remains protected until explicit resume/reconciliation.
        partial_objective = store.one("SELECT 1 FROM tasks WHERE run=? AND status IN ('interrupted','paused','running')", run_id)
        keep = row["admitted"] and (status == "interrupted" or status == "waiting" and bool(partial_objective))
        _release(store, run_id, repositories=not keep)
        _event(store, run_id, "task_finished", status)


def _public(row):
    if not row:
        return None
    return {key: row.get(key) for key in ("id", "task_type", "client", "priority", "created", "deadline",
                                          "status", "waiting_reason", "run", "generation", "result", "updated")}


def queue_status(store, task_id, *, client=None):
    row = store.one("SELECT * FROM controller_queue WHERE id=?", task_id)
    if row is None:
        raise PolicyError("Unknown queue task")
    if client is not None and client != row["client"]:
        raise PolicyError("Queue task is bound to another client")
    result = _public(row)
    if row["status"] in ("queued", "waiting"):
        result["position"] = store.one("SELECT count(*)+1 AS position FROM controller_queue WHERE status IN ('queued','waiting') "
                                      "AND (priority>? OR (priority=? AND sequence<?))", row["priority"], row["priority"], row["sequence"])["position"]
    else:
        result["position"] = None
    return result


def queue_list(store, *, client=None, page=1, page_size=20):
    page = integer(page, 1, 10000, "queue page")
    page_size = integer(page_size, 1, 100, "queue page size")
    rows = store.rows("SELECT * FROM controller_queue WHERE (? IS NULL OR client=?) "
                      "ORDER BY CASE WHEN status IN ('queued','waiting','starting','running','cancelling') THEN 0 ELSE 1 END,"
                      "priority DESC,sequence LIMIT ? OFFSET ?", client, client, page_size + 1,
                      (page - 1) * page_size)
    selected = rows[:page_size]
    return {"tasks": [queue_status(store, row["id"], client=client) for row in selected], "page": page,
            "next_page": page + 1 if len(rows) > page_size else None}


def require_settled_handover(store, run_id):
    row = store.one("SELECT status FROM controller_queue WHERE id=?", run_id)
    if row and (row["status"] not in TERMINAL or store.one("SELECT 1 FROM execution_reservations WHERE task=?", run_id)):
        raise PolicyError("Exact delegated invocation has not settled")


def reprioritize(store, task_id, priority, *, client=None):
    priority = integer(priority, -1000, 1000, "queue priority")
    with store.tx():
        row = store.one("SELECT * FROM controller_queue WHERE id=?", task_id)
        if row is None:
            raise PolicyError("Unknown queue task")
        if client is not None and client != row["client"]:
            raise PolicyError("Queue task is bound to another client")
        if row["status"] not in ("queued", "waiting"):
            raise PolicyError("Only a queued task can be reprioritised")
        store.update("UPDATE controller_queue SET priority=?,updated=? WHERE id=?", priority, time.time(), task_id)
        _event(store, task_id, "reprioritised", str(priority))
    return queue_status(store, task_id, client=client)


def cancel(store, task_id, *, client=None):
    run_id = None
    with store.tx():
        row = store.one("SELECT * FROM controller_queue WHERE id=?", task_id)
        if row is None:
            raise PolicyError("Unknown queue task")
        if client is not None and client != row["client"]:
            raise PolicyError("Queue task is bound to another client")
        if row["status"] in TERMINAL:
            return _public(row)
        if row["status"] in ("queued", "waiting"):
            store.update("UPDATE controller_queue SET status='cancelled',waiting_reason='cancelled_before_launch',updated=? WHERE id=?",
                         time.time(), task_id)
            _event(store, task_id, "cancelled", "cancelled_before_launch")
            run_id = row["run"]
        elif row["run"]:
            store.update("UPDATE controller_queue SET status='cancelling',waiting_reason='cancellation_requested',updated=? WHERE id=?",
                         time.time(), task_id)
            _event(store, task_id, "cancellation_requested", "safe_stop_pending")
            run_id = row["run"]
        if run_id:
            run = store.run(run_id)
            store.latch_locked(run_id, run, "Operator or Oscar stop")
            if row["status"] in ("queued", "waiting"):
                store.update("DELETE FROM repository_reservations WHERE task=?", task_id)
    return queue_status(store, task_id, client=client)


def reconcile_files(store, run):
    """Reconcile only recorded pending local edits from actual bytes, never replay writes."""
    from overnight_checkout import DirectWorkspace, checkout_lock
    from overnight_workspace import Workspace
    pending = store.rows("SELECT DISTINCT task,experiment FROM snapshots WHERE run=? AND pending IS NOT NULL", run["id"])
    for item in pending:
        task = store.one("SELECT * FROM tasks WHERE run=? AND id=?", run["id"], item["task"])
        task["experiment"] = item["experiment"]
        if direct := run["manifest"].get("direct_checkout"):
            with checkout_lock(Path(direct["root"])):
                DirectWorkspace(store, run, task, lambda: None).reconcile()
        else:
            root = store.root / run["id"]
            if run["manifest"]["mode"] == "overnight":
                branch = run["manifest"]["repos"][task["repo"]]["branch"]
                directory = root / "clones" / task["repo"] / branch.split("/")[1]
            else:
                directory = root / "workspaces" / task["id"]
            if directory.resolve(strict=True) != directory or not directory.is_dir() or directory.stat().st_mode & 0o077:
                raise PolicyError("Private recorded workspace is unavailable for reconciliation")
            Workspace(store, run, task, directory, lambda: None).reconcile()
    if store.one("SELECT 1 FROM documentation_drafts WHERE run=? AND pending IS NOT NULL", run["id"]):
        from overnight_documentation import Drafts
        Drafts(store, run["id"]).reconcile()


def recover(store, *, settled=None, restart=False):
    """Never infer safe child exit from a missing PID or released parent lock."""
    with lock(_slot_path(store), reservation_kind="execution_slot"):
        with store.tx():
            reservations = store.rows("SELECT task FROM execution_reservations UNION SELECT DISTINCT task FROM repository_reservations "
                                      "WHERE task NOT IN (SELECT id FROM controller_queue WHERE status IN ('queued','waiting'))")
            for reservation in reservations:
                _mark_interrupted(store, reservation["task"], "uncertain_invocation_requires_review")
            if restart:
                for row in store.rows("SELECT id FROM controller_queue WHERE status IN ('starting','running','cancelling') OR "
                                      "(admitted=1 AND status IN ('queued','waiting'))"):
                    _mark_interrupted(store, row["id"], "dispatcher_restarted_after_admission")
        if settled:
            # Called only after explicit trusted local operator confirmation. Keep the
            # slot locked throughout physical identity checks and atomic release.
            if not store.one("SELECT 1 FROM execution_reservations WHERE task=? UNION SELECT 1 FROM repository_reservations WHERE task=?", settled, settled):
                raise PolicyError("No unresolved execution reservation matches this task")
            run = store.run(settled)
            with lock(overnight_auth_home() / "auth.lock"):
                if os.path.lexists(overnight_auth_home() / "active") or os.path.lexists(Path(run["config"]["codex_home"]) / "auth.json"):
                    raise PolicyError("authentication_lease_unresolved")
                child = store.one("SELECT child_pid,child_exit,child_reconciled_at FROM execution_reservations WHERE task=?", settled)
                if child and child["child_pid"] is not None and child["child_exit"] is None and child["child_reconciled_at"] is None:
                    try:
                        os.kill(child["child_pid"], 0)
                    except ProcessLookupError:
                        store.update("UPDATE execution_reservations SET child_reconciled_at=? WHERE task=?", time.time(), settled)
                    else:
                        raise PolicyError("Recorded child PID still exists; reconcile its identity locally")
                reconcile_files(store, run)
                with store.tx():
                    # Exact process exit status was unavailable; record reconciliation separately, preserving historical evidence.
                    store.update("UPDATE invocations SET reconciled_at=? WHERE run=? AND finished IS NULL AND reconciled_at IS NULL", time.time(), settled)
                    _event(store, settled, "operator_reconciled_exit", "actual exit status unavailable")
                    if blocker := _settlement_blocker(store, settled):
                        raise PolicyError(blocker)
                    _release(store, settled)
        return {"status": "observed", "interrupted": [r["task"] for r in reservations], "relaunched": []}


def dispatch(store, execute, *, once=False):
    """One durable dispatcher (run under the existing private runtime supervisor)."""
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    old = {sig: signal.signal(sig, stop) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        with lock(store.root / "queue-dispatch.lock"):
            execution_capacity(store)
            recover(store, restart=True)
            while not stopped:
                pending = candidates(store)
                if pending:
                    with lock(_slot_path(store), reservation_kind="execution_slot"):
                        if claim(store, pending[0]):
                            if execute(pending[0]) == "dispatcher_shutdown":
                                return
                    if once:
                        return
                    continue
                if once:
                    return
                time.sleep(2)
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)
