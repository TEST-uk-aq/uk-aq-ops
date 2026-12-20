"""Persistent daytime task queue and exclusive overnight mode coordination."""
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
# The dedicated Codex app-server authentication lease is exclusive. Stage 2 may
# raise this only after a supported multi-thread/session design is demonstrated.
MAX_CAPACITY = 1
TERMINAL = {"completed", "failed", "stopped", "cancelled", "expired", "interrupted", "rejected", "allowance_exhausted"}


class QueueWait(LockBusy):
    def __init__(self, reason):
        super().__init__("Waiting for shared Luna execution capacity", requested_mode="exclusive",
                         reservation_kind="execution_slot")
        self.reason = reason


def execution_capacity(store):
    """Read a machine-local cap no greater than currently supported authentication."""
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


def _record_settlement(store, task, generation, status, reason, stop_reason, *, reconciled=False):
    detail = {"generation": generation, "status": status,
              "waiting_reason": clean(reason, 500) if reason is not None else None,
              "stop_reason": clean(stop_reason, 500) if stop_reason is not None else None,
              "reconciled": reconciled}
    store.update("INSERT INTO controller_queue_events (task,occurred,kind,detail) VALUES (?,?,?,?)",
                 task, time.time(), "task_finished", canonical(detail))


def _mode(store):
    return store.one("SELECT * FROM controller_mode WHERE singleton=1")


def _is_overnight(run):
    return run["manifest"].get("mode") == "overnight"


def _due_overnight(store, now):
    rows = store.rows("""SELECT r.id,r.deadline,r.manifest,r.status,r.paused
                         FROM runs r WHERE json_extract(r.manifest,'$.mode')='overnight'
                         AND r.stop_reason IS NULL AND r.deadline>?
                         AND r.status IN ('ready','scheduled','usage_unavailable')
                         AND (EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='overnight_start_requested')
                              OR EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='proposal_initial_launch')
                              OR EXISTS (SELECT 1 FROM controller_queue q WHERE q.run=r.id AND q.task_type='overnight'
                                         AND q.status IN ('queued','waiting')))
                         ORDER BY COALESCE(json_extract(r.manifest,'$.start_at'),''),r.created,r.id""", now)
    for row in rows:
        if row["paused"]:
            continue
        start = json.loads(row["manifest"]).get("start_at")
        if start:
            from overnight_policy import start_epoch
            if start_epoch(start) > now:
                continue
        return row["id"]
    return None


def _close_daytime_admission(store, run_id, now):
    """Caller holds the writer transaction across the mode transition."""
    if store.update("UPDATE controller_mode SET mode='overnight_pending',run=?,retry_at=0,updated=? "
                    "WHERE singleton=1 AND mode='daytime'", run_id, now):
        store.event(run_id, "overnight_admission_pending", "new daytime admissions withheld")
        run = store.run(run_id)
        if run["manifest"].get("start_at") and not run["invocation"]:
            store.set_scheduled_wait(run_id, "waiting_for_controller")


def close_due_overnight(store):
    """Close admission at a scheduled start even while daytime work is draining."""
    now = time.time()
    mode = _mode(store)
    if not mode or mode["mode"] != "daytime" or not _due_overnight(store, now):
        return
    with store.tx():
        if due := _due_overnight(store, time.time()):
            _close_daytime_admission(store, due, time.time())


def request_overnight(store, run_id, *, locked=False):
    """Record one existing overnight programme request; never put it in the day queue."""
    run = store.run(run_id)
    if not _is_overnight(run):
        raise PolicyError("Only an existing sequential overnight run can request overnight mode")
    now = time.time()
    with nullcontext() if locked else store.tx():
        run = store.run(run_id)
        if run["stop_reason"] or run["status"] in ("completed", "failed", "stopped", "expired", "interrupted"):
            raise PolicyError("A settled or interrupted overnight programme requires its existing recovery path")
        mode = _mode(store)
        if mode is None:
            raise PolicyError("Persistent controller mode state is unavailable")
        if mode["run"] not in (None, run_id):
            raise PolicyError("Another overnight programme already owns exclusive execution mode")
        other = store.one("""SELECT r.id FROM runs r WHERE r.id!=?
                            AND json_extract(r.manifest,'$.mode')='overnight'
                            AND r.stop_reason IS NULL AND r.deadline>?
                            AND r.status NOT IN ('completed','failed','stopped')
                            AND (EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='overnight_start_requested')
                                 OR EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='proposal_initial_launch'))
                            LIMIT 1""", run_id, now)
        if other:
            raise PolicyError("Another overnight programme is already reserved; overnight programmes are not queued")
        if not store.one("SELECT 1 FROM events WHERE run=? AND kind='overnight_start_requested' LIMIT 1", run_id):
            store.event(run_id, "overnight_start_requested", canonical({"deadline": run["deadline"],
                                                                          "start_at": run["manifest"].get("start_at")}))
        start = run["manifest"].get("start_at")
        due = not start
        if start:
            from overnight_policy import start_epoch
            due = start_epoch(start) <= now
        if due and run["deadline"] > now and mode["mode"] == "daytime":
            _close_daytime_admission(store, run_id, now)
    return {"run": run_id, "status": run["status"], "start_at": run["manifest"].get("start_at"),
            "deadline": run["deadline"], "admission": "existing_overnight_program"}


def begin_overnight(store, run_id, *, terminal=False):
    """Close daytime admission durably before waiting for its admitted work to settle."""
    run = store.run(run_id)
    now = time.time()
    if not terminal and run["manifest"].get("start_at"):
        from overnight_policy import start_epoch
        if start_epoch(run["manifest"]["start_at"]) > now and now < run["deadline"]:
            raise QueueWait("waiting_for_start_window")
    with store.tx():
        mode = _mode(store)
        if mode is None:
            raise PolicyError("Persistent controller mode state is unavailable")
        if mode["mode"] == "daytime":
            _close_daytime_admission(store, run_id, now)
        elif mode["run"] != run_id:
            raise QueueWait("waiting_for_exclusive_overnight_programme")
    return True


def claim_overnight(store, run_id):
    """Establish the one overnight execution reservation after the exclusive mode lock."""
    run = store.run(run_id)
    now = time.time()
    if run["manifest"].get("start_at"):
        from overnight_policy import start_epoch
        if run["deadline"] > now and start_epoch(run["manifest"]["start_at"]) > now:
            raise QueueWait("waiting_for_start_window")
    with store.tx():
        mode = _mode(store)
        if not mode or mode["run"] != run_id or mode["mode"] not in ("overnight_pending", "overnight_active"):
            raise PolicyError("Exclusive overnight mode claim changed")
        if store.one("SELECT 1 FROM execution_reservations WHERE run!=?", run_id):
            raise QueueWait("waiting_for_daytime_settlement")
        if store.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
            raise QueueWait("overnight_invocation_requires_reconciliation")
        if not _resources_available(store, run):
            raise QueueWait("waiting_for_repository_reservation")
        generation = mode["generation"] + 1
        store.update("INSERT INTO execution_reservations "
                     "(slot,task,run,account_pin,usage,started,generation,admitted) VALUES (1,?,?,?,?,?,?,0)",
                     run_id, run_id, _account_pin(run), canonical(run["manifest"]["usage"]), now, generation)
        for resource, reservation_mode in _repository_claims(run).items():
            store.update("INSERT OR IGNORE INTO repository_reservations (resource,task,mode) VALUES (?,?,?)",
                         resource, run_id, reservation_mode)
        store.update("UPDATE controller_mode SET mode='overnight_active',generation=?,retry_at=0,updated=? "
                     "WHERE singleton=1 AND run=?", generation, now, run_id)
        store.event(run_id, "overnight_execution_claimed", canonical({"generation": generation}))
    return generation


def overnight_candidate(store):
    """Return the existing due overnight run, if any; the run table remains authoritative."""
    mode = _mode(store)
    now = time.time()
    if mode and mode["mode"] in ("overnight_pending", "overnight_active") and mode["run"]:
        run_id = mode["run"]
        run = store.run(run_id)
        if store.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
            # A surviving reservation requires explicit reconciliation after interruption.
            return None
        if run["stop_reason"] or run["deadline"] <= now or run["status"] in ("completed", "failed", "stopped", "expired"):
            _finish_overnight(store, run_id)
            return None
        if mode["retry_at"] > now and run["deadline"] > now and not run["stop_reason"]:
            return None
        ready = (run["deadline"] <= now or run["stop_reason"] is not None or
                 run["status"] in ("ready", "scheduled", "usage_unavailable") or
                 run["status"] == "awaiting_manager" and store.has_pending_work(run_id))
        if run["paused"] and run["deadline"] > now and not run["stop_reason"]:
            ready = False
        if run["status"] in ("interrupted", "completed", "failed", "stopped") and not run["stop_reason"]:
            ready = False
        return run_id if ready else None
    if due := _due_overnight(store, now):
        return due
    # Expired, already-requested programmes are settled through their existing run lifecycle.
    expired = store.one("""SELECT r.id FROM runs r WHERE json_extract(r.manifest,'$.mode')='overnight'
                          AND (r.deadline<=? OR r.stop_reason IS NOT NULL)
                          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='overnight_program_settled')
                          AND r.status IN ('ready','scheduled','usage_unavailable','paused','stopped','interrupted')
                          AND (EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='overnight_start_requested')
                               OR (r.status IN ('ready','scheduled','usage_unavailable','paused')
                                   AND NOT EXISTS (SELECT 1 FROM invocations i WHERE i.run=r.id)
                                   AND EXISTS (SELECT 1 FROM events e WHERE e.run=r.id AND e.kind='proposal_initial_launch'))
                               OR EXISTS (SELECT 1 FROM controller_queue q WHERE q.run=r.id AND q.task_type='overnight'
                                          AND q.status IN ('queued','waiting')))
                          ORDER BY r.created,r.id LIMIT 1""", now)
    if expired:
        begin_overnight(store, expired["id"], terminal=True)
        _finish_overnight(store, expired["id"])
    return None


def enqueue_run(store, run_id, *, status="queued", resume=False, locked=False):
    """Persist one ordinary daytime run without launching a process."""
    run = store.run(run_id)
    request = fingerprint([run["scope_hash"], run["manifest"]])
    manifest = run["manifest"]
    task_type = ("documentation" if "documentation" in manifest else
                 "daytime" if manifest.get("development_profile") == "daytime" else None)
    if task_type is None:
        raise PolicyError("Overnight programmes run through the exclusive mode gate, never the daytime queue")
    now = time.time()
    with nullcontext() if locked else store.tx():
        existing = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        if existing:
            if existing["request_sha256"] != request or existing["run"] != run_id:
                raise PolicyError("Queue task identity was reused for different scope")
            if resume:
                if run["stop_reason"] or existing["status"] not in ("interrupted", "waiting", "queued"):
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
    queue_changed = store.update("UPDATE controller_queue SET status='interrupted',waiting_reason=?,updated=? "
                                 "WHERE id=? AND status NOT IN "
                                 "('completed','failed','stopped','cancelled','expired','rejected','allowance_exhausted')",
                                 reason, now, task)
    run_changed = store.update("UPDATE runs SET status='interrupted',phase=NULL,updated=? WHERE id=? "
                               "AND status NOT IN ('completed','failed','stopped','expired')", now, task)
    task_changed = store.update("UPDATE tasks SET status='interrupted' WHERE run=? AND status='running'", task)
    _event(store, task, "interrupted" if queue_changed or run_changed or task_changed else
           "reservation_reconciliation_required", reason)


def _slot_path(store, slot=1):
    return private_dir(store.root / "execution-slots") / f"slot-{slot}.lock"


def _account_pin(run):
    value = run["config"].get("codex_account_sha256")
    return value if isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) else None


def _repository_claims(run):
    manifest = run["manifest"]
    claims = {}
    for repository, scope in manifest.get("repos", {}).items():
        git_writes = set(scope.get("git") or ()) & {"commit", "push", "pr", "revert"}
        claims["repo:" + repository] = "exclusive" if scope.get("write") or git_writes else "shared"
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
        if reason == "Europe/London deadline reached" or (not reason and row["deadline"] <= now):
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
        if status in ("completed", "failed"):
            store.update("UPDATE runs SET status=?,phase=NULL,updated=? WHERE id=?", status, now, run["id"])
        _release_inactive_repositories(store, row["id"])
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
        _release_inactive_repositories(store, row["id"])
        return True
    if not _resources_available(store, run):
        _set_waiting(store, row["id"], "waiting_for_repository_reservation", delay=5)
        return True
    return False


def settle_unlaunched(store):
    """Settle expired/stopped queued tasks independently of execution eligibility."""
    now = time.time()
    scope = (" FROM controller_queue q JOIN runs r ON r.id=q.run "
             "WHERE q.task_type IN ('daytime','documentation') AND q.status IN ('queued','waiting') "
             "AND (q.deadline<=? OR r.stop_reason IS NOT NULL)")
    if not store.one("SELECT 1" + scope + " LIMIT 1", now):
        return
    with store.tx():
        for row in store.rows("SELECT q.*" + scope, now):
            _expire_or_wait(store, row, store.run(row["run"]), now)


def candidates(store):
    """Return all independently eligible daytime tasks in priority/FIFO order."""
    now = time.time()
    with store.tx():
        mode = _mode(store)
        if not mode or mode["mode"] != "daytime":
            return []
        capacity = execution_capacity(store)
        occupied = store.one("SELECT count(*) AS n FROM execution_reservations")["n"]
        if occupied >= capacity:
            return []
        result = []
        for row in store.rows("SELECT * FROM controller_queue WHERE task_type IN ('daytime','documentation') "
                              "AND status IN ('queued','waiting') "
                              "ORDER BY priority DESC,sequence"):
            run = store.run(row["run"])
            if (not _expire_or_wait(store, row, run, now) and row["retry_at"] <= now
                    and _resources_available(store, run)):
                result.append(row["id"])
        return result


def claim(store, run_id):
    """Reserve startup conservatively before any authentication/child process starts."""
    capacity = execution_capacity(store)
    # The mode lock makes the queue-claim vs overnight-close transition atomic:
    # the DB transaction below either precedes the close and is drained, or sees it.
    with lock(store.root / "controller.lock", shared=True), store.tx():
        mode = _mode(store)
        if not mode or mode["mode"] != "daytime":
            return False
        due_overnight = _due_overnight(store, time.time())
        if due_overnight:
            _close_daytime_admission(store, due_overnight, time.time())
            return False
        if store.one("SELECT count(*) AS n FROM execution_reservations")["n"] >= capacity:
            return False
        eligible = []
        now = time.time()
        rows = store.rows("SELECT * FROM controller_queue WHERE task_type IN ('daytime','documentation') "
                          "AND status IN ('queued','waiting') ORDER BY priority DESC,sequence")
        for candidate in rows:
            current = store.run(candidate["run"])
            if (candidate["retry_at"] <= now and not _expire_or_wait(store, candidate, current, now)
                    and _resources_available(store, current)):
                eligible.append(candidate["id"])
        if not eligible or eligible[0] != run_id:
            return False
        row = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        run = store.run(run_id)
        if (not row or row["status"] not in ("queued", "waiting") or row["retry_at"] > time.time()
                or _expire_or_wait(store, row, run, time.time()) or not _resources_available(store, run)):
            return False
        slots = store.rows("SELECT slot FROM execution_reservations ORDER BY slot")
        available = next((slot for slot in range(1, capacity+1) if slot not in {r["slot"] for r in slots}), None)
        if available is None:
            return False
        if any(r["account_pin"] != _account_pin(run) for r in store.rows(
                "SELECT account_pin FROM execution_reservations")):
            raise PolicyError("Concurrent executions must use the same verified dedicated account")
        store.update("INSERT INTO execution_reservations "
                     "(slot,task,run,account_pin,usage,started,generation,admitted) VALUES (?,?,?,?,?,?,?,0)",
                     available, run_id, run_id, _account_pin(run), canonical(run["manifest"]["usage"]),
                     time.time(), row["generation"]+1)
        for resource, mode in _repository_claims(run).items():
            store.update("INSERT OR IGNORE INTO repository_reservations (resource,task,mode) VALUES (?,?,?)", resource, run_id, mode)
        changed = store.update("UPDATE controller_queue SET status='starting',waiting_reason=NULL,generation=generation+1,"
                               "invocation=NULL,launcher_pid=?,updated=? WHERE id=? AND status IN ('queued','waiting') "
                               "AND generation=?", os.getpid(), time.time(), run_id, row["generation"])
        if changed != 1:
            raise PolicyError("Daytime task changed during its atomic launch claim")
        _event(store, run_id, "startup_claimed", f"slot {available}")
        return True


def previously_admitted(store, run_id):
    """Durable run-level history, independent of the current execution reservation."""
    return store.one("SELECT 1 FROM controller_queue WHERE id=? AND admitted=1 UNION ALL "
                     "SELECT 1 FROM controller_queue_events WHERE task=? AND kind='execution_admitted' UNION ALL "
                     "SELECT 1 FROM invocations i JOIN events e ON e.run=i.run AND e.kind='protocol' "
                     "AND e.occurred>=i.started AND (i.finished IS NULL OR e.occurred<=i.finished) "
                     "WHERE i.run=? AND i.generation IS NULL LIMIT 1", run_id, run_id, run_id) is not None


def admit(store, run_id, observation, policy):
    """Commit actual admission against fresh authenticated evidence and the exact claim."""
    with store.tx():
        now = time.time()
        run = store.run(run_id)
        reservation = store.one("SELECT * FROM execution_reservations WHERE run=?", run_id)
        row = store.one("SELECT status,generation FROM controller_queue WHERE id=?", run_id)
        mode = _mode(store)
        if _is_overnight(run):
            if (not mode or mode["mode"] != "overnight_active" or mode["run"] != run_id or not reservation
                    or mode["generation"] != reservation["generation"]):
                raise PolicyError("Exclusive overnight admission claim is no longer current")
        else:
            if (not row or row["status"] != "starting" or not reservation or
                    row["generation"] != reservation["generation"] or not mode):
                raise PolicyError("Daytime queue admission claim is no longer current")
            # A startup claim is not yet admitted. A due overnight programme
            # withholds new actual admissions even if authentication began earlier.
            if mode["mode"] != "daytime" or _due_overnight(store, now):
                raise QueueWait("waiting_for_overnight_settlement")
        store.assert_open(run_id)
        if (reservation["account_pin"] != _account_pin(run) or not observation
                or not observation.get("_account_key") or observation.get("bucket") != policy["bucket"]
                or not usage_available(observation, policy, now) or usage_stop(observation, policy, now)):
            raise QueueWait("waiting_for_included_allowance")
        store.update("INSERT INTO usage (run,observed,snapshot) VALUES (?,?,?)", run_id, now, canonical(observation))
        store.update("UPDATE execution_reservations SET admitted=1 WHERE run=? AND generation=?",
                     run_id, reservation["generation"])
        if row and not _is_overnight(run):
            changed = store.update("UPDATE controller_queue SET status='running',admitted=1,updated=? "
                                   "WHERE id=? AND status='starting' AND generation=?",
                                   now, run_id, reservation["generation"])
            if changed != 1:
                raise PolicyError("Daytime task changed during fresh allowance admission")
        _event(store, run_id, "execution_admitted", canonical({"generation": reservation["generation"],
                                                                 "observed_at": observation.get("observed_epoch")}))


def shared_usage_policy(store, run_id, policy):
    reservation = store.one("SELECT account_pin FROM execution_reservations WHERE run=?", run_id)
    if not reservation or reservation["account_pin"] != _account_pin(store.run(run_id)):
        raise PolicyError("Shared included-allowance reservation is unavailable")
    if any(row["account_pin"] != reservation["account_pin"] for row in store.rows(
            "SELECT account_pin FROM execution_reservations")):
        raise PolicyError("Account-wide allowance observations cannot be mixed across accounts")
    return policy


def _settlement_blocker(store, run_id, *, check_authentication=True):
    if check_authentication:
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
    if store.one("SELECT 1 FROM invocations WHERE run=? AND (finished IS NULL OR exit_code IS NULL) "
                 "AND reconciled_at IS NULL", run_id):
        return "invocation_exit_unresolved"
    return None


def _release(store, run_id, *, repositories=True):
    if repositories:
        store.update("DELETE FROM repository_reservations WHERE task=?", run_id)
    store.update("DELETE FROM execution_reservations WHERE run=?", run_id)
    _event(store, run_id, "slot_released", "slot 1")


def _release_inactive_repositories(store, run_id):
    """Release a stopped waiting task's retained resources only after verified settlement."""
    if store.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
        return
    if not store.one("SELECT 1 FROM repository_reservations WHERE task=?", run_id):
        return
    # A previously admitted task must have a recorded settlement for its last
    # claim. A surviving reservation without that evidence needs local review.
    row = store.one("SELECT generation FROM controller_queue WHERE id=?", run_id)
    if previously_admitted(store, run_id) and (not row or not store.one(
            "SELECT 1 FROM controller_queue_events WHERE task=? AND kind='task_finished' "
            "AND json_valid(detail) AND json_extract(detail,'$.generation')=?",
            run_id, row["generation"])):
        _event(store, run_id, "settlement_required", "invocation_settlement_unrecorded")
        return
    # Another task may currently own the authentication lease. Check only this
    # inactive task's recorded evidence after verifying its settlement.
    if blocker := _settlement_blocker(store, run_id, check_authentication=False):
        _event(store, run_id, "settlement_required", blocker)
        return
    store.update("DELETE FROM repository_reservations WHERE task=?", run_id)
    _event(store, run_id, "repositories_released", "inactive task settled")


def _stop_disposition(store, run, now):
    """Classify the durable stop latch before considering later wall-clock expiry."""
    reason = run["stop_reason"]
    if reason in ("Useful authorised work exhausted", MANAGER_COMPLETED):
        incomplete = store.one("SELECT 1 FROM tasks WHERE run=? AND status!='completed'", run["id"])
        return "failed" if incomplete else "completed"
    if reason == "Europe/London deadline reached" or (not reason and now >= run["deadline"]):
        return "expired"
    if reason and any(word in reason.lower() for word in ("allowance", "paid usage", "spend", "included-only")):
        return "allowance_exhausted"
    if reason:
        return "stopped"
    return None


def _finish_overnight(store, run_id, *, waiting=None, rejected=None, generation=None):
    with store.tx():
        run = store.run(run_id)
        mode = _mode(store)
        reservation = store.one("SELECT * FROM execution_reservations WHERE run=?", run_id)
        if not mode or mode["run"] != run_id or mode["mode"] not in ("overnight_pending", "overnight_active"):
            return
        if reservation:
            if generation is None or reservation["generation"] != generation:
                # Only the owning invocation may settle its reservation. Recovery is separate.
                return
            if mode["mode"] != "overnight_active" or mode["generation"] != generation:
                _mark_interrupted(store, run_id, "overnight_mode_ownership_changed")
                return
        else:
            if store.one("SELECT 1 FROM execution_reservations") or store.one(
                    "SELECT 1 FROM repository_reservations WHERE task=?", run_id):
                return
        if blocker := _settlement_blocker(store, run_id):
            _mark_interrupted(store, run_id, blocker)
            return
        outcome = _stop_disposition(store, run, time.time())
        if not outcome and rejected and not run["paused"]:
            outcome = "rejected"
        if not outcome and run["status"] in ("completed", "failed", "stopped", "expired"):
            outcome = run["status"]
        if not outcome:
            if waiting or run["paused"] or run["status"] in ("ready", "scheduled", "awaiting_manager", "usage_unavailable"):
                if waiting and run["status"] == "scheduled" and not run["invocation"]:
                    reason = waiting if waiting in ("allowance_unavailable", "waiting_for_included_allowance") else "waiting_for_controller"
                    store.set_scheduled_wait(run_id, reason)
                if reservation:
                    _release(store, run_id)
                # An invocation may yield between objectives or for allowance while the
                # run is still marked running. Its next objective must be eligible.
                if waiting and run["status"] == "running" and not run["paused"]:
                    store.update("UPDATE runs SET status='ready',phase=NULL,updated=? WHERE id=?", time.time(), run_id)
                delay = (max(15, run["manifest"]["usage"]["poll_seconds"])
                         if waiting and "allowance" in waiting else 0 if waiting == "next_overnight_objective" else 5)
                store.update("UPDATE controller_mode SET retry_at=?,updated=? WHERE singleton=1 AND run=?",
                             time.time()+delay, time.time(), run_id)
                if reservation:
                    store.event(run_id, "overnight_invocation_settled", canonical({"generation": generation,
                                                                                    "waiting": waiting or run["status"]}))
                return
            if reservation:
                _mark_interrupted(store, run_id, "overnight_invocation_interrupted")
            return
        if outcome == "expired" and not run["stop_reason"]:
            store.latch_locked(run_id, run, "Europe/London deadline reached")
        # Keep legacy stopped semantics for permanent stop/allowance/expiry, but report
        # successful or failed objective exhaustion as its actual programme outcome.
        run_status = outcome if outcome in ("completed", "failed") else "stopped"
        if outcome == "rejected":
            run_status = "failed"
        store.update("UPDATE runs SET status=?,phase=NULL,updated=? WHERE id=?", run_status, time.time(), run_id)
        if reservation:
            _release(store, run_id)
        store.update("UPDATE controller_mode SET mode='daytime',run=NULL,retry_at=0,updated=? "
                     "WHERE singleton=1 AND run=?", time.time(), run_id)
        legacy = store.one("SELECT generation,status FROM controller_queue WHERE run=? AND task_type='overnight'", run_id)
        if legacy and legacy["status"] not in TERMINAL:
            store.update("UPDATE controller_queue SET status=?,waiting_reason=?,updated=? "
                         "WHERE run=? AND task_type='overnight' AND generation=?",
                         outcome, run["stop_reason"], time.time(), run_id, legacy["generation"])
        claim = store.one("SELECT message FROM events WHERE run=? AND kind='overnight_execution_claimed' "
                          "ORDER BY id DESC LIMIT 1", run_id)
        last_generation = json.loads(claim["message"])["generation"] if claim else None
        invocation = store.one("SELECT generation,finished,exit_code,reconciled_at FROM invocations "
                               "WHERE run=? AND (? IS NULL OR generation=?) ORDER BY started DESC LIMIT 1",
                               run_id, last_generation, last_generation)
        if claim is None and invocation:
            last_generation = invocation["generation"]
        store.event(run_id, "overnight_program_settled", canonical({"outcome": outcome,
                                                                     "generation": last_generation,
                                                                     "invocation_finished": bool(invocation and invocation["finished"] is not None),
                                                                     "exit_code": invocation["exit_code"] if invocation else None,
                                                                     "reconciled_at": invocation["reconciled_at"] if invocation else None,
                                                                     "rejection": rejected if outcome == "rejected" else None}))


def finish_run(store, run_id, *, waiting=None, rejected=None, generation=None):
    """Called only after owned child and authentication contexts have exited."""
    run = store.run(run_id)
    if _is_overnight(run):
        _finish_overnight(store, run_id, waiting=waiting, rejected=rejected, generation=generation)
        return
    with store.tx():
        run = store.run(run_id)
        row = store.one("SELECT * FROM controller_queue WHERE id=?", run_id)
        if not row or not store.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
            return
        reservation = store.one("SELECT generation FROM execution_reservations WHERE run=?", run_id)
        if generation is None:
            _mark_interrupted(store, run_id, "invocation_ownership_unconfirmed")
            return
        exact_generation = generation
        if row["generation"] != reservation["generation"]:
            _mark_interrupted(store, run_id, "invocation_generation_changed_before_settlement")
            return
        if row["generation"] != exact_generation:
            _event(store, run_id, "stale_settlement_ignored", canonical({"requested_generation": exact_generation,
                                                                          "active_generation": row["generation"]}))
            return
        if blocker := _settlement_blocker(store, run_id):
            _mark_interrupted(store, run_id, blocker)
            return
        reason = run["stop_reason"]
        invocation = store.one("SELECT finished,exit_code FROM invocations WHERE run=? AND generation=? "
                               "ORDER BY started DESC LIMIT 1", run_id, exact_generation)
        if reason == "Europe/London deadline reached" or (not reason and time.time() >= row["deadline"]):
            status, reason = "expired", "deadline_elapsed"
            if not run["stop_reason"]:
                store.latch_locked(run_id, run, "Europe/London deadline reached")
                run = store.run(run_id)
        elif row["status"] == "cancelling" or reason == "Operator or Oscar stop":
            status = "cancelled"
        elif reason in ("Useful authorised work exhausted", MANAGER_COMPLETED):
            status = _stop_disposition(store, run, time.time())
        elif reason and any(word in reason.lower() for word in ("allowance", "paid usage", "spend", "included-only")):
            status = "allowance_exhausted"
        elif reason:
            status = "stopped"
        elif run["paused"]:
            status, reason = "waiting", "run_paused"
        elif rejected:
            status, reason = "rejected", rejected
        elif waiting:
            status, reason = "waiting", waiting
        elif run["status"] in ("completed", "failed"):
            status = run["status"]
        else:
            status, reason = "interrupted", "invocation_interrupted"
        if status in ("completed", "failed", "interrupted"):
            store.update("UPDATE runs SET status=?,phase=NULL,updated=? WHERE id=?", status, time.time(), run_id)
            run["status"] = status
        if status == "interrupted":
            store.update("UPDATE tasks SET status='interrupted' WHERE run=? AND status='running'", run_id)
        if status == "rejected" and not run["stop_reason"]:
            store.update("UPDATE runs SET status='failed',phase=NULL WHERE id=?", run_id)
            store.update("UPDATE tasks SET status='blocked',note=? WHERE run=? AND status='queued'", reason, run_id)
            run["status"] = "failed"
        result = canonical({"run_status": run["status"], "generation": exact_generation,
                            "invocation_finished": bool(invocation and invocation["finished"] is not None),
                            "exit_code": invocation["exit_code"] if invocation else None})
        delay = 5 if waiting == "awaiting_manager" else max(15, run["manifest"]["usage"]["poll_seconds"]) if waiting else 0
        retry = time.time() + delay
        changed = store.update("UPDATE controller_queue SET status=?,waiting_reason=?,result=?,retry_at=?,updated=? "
                               "WHERE id=? AND generation=? AND status IN ('starting','running','cancelling')",
                               status, reason, result, retry, time.time(), run_id, exact_generation)
        if changed != 1:
            _mark_interrupted(store, run_id, "queue_generation_transition_raced")
            return
        # Unresolved/paused partial direct work remains protected until explicit resume/reconciliation.
        partial_objective = store.one("SELECT 1 FROM tasks WHERE run=? AND status IN ('interrupted','paused','running')", run_id)
        keep = row["admitted"] and (status == "interrupted" or status == "waiting" and bool(partial_objective))
        _release(store, run_id, repositories=not keep)
        _record_settlement(store, run_id, exact_generation, status, reason, run["stop_reason"])


def _public(row):
    if not row:
        return None
    return {key: row.get(key) for key in ("id", "task_type", "client", "priority", "created", "deadline",
                                          "status", "waiting_reason", "run", "generation", "result", "updated")}


def queue_status(store, task_id, *, client=None):
    row = store.one("SELECT * FROM controller_queue WHERE id=? AND task_type IN ('daytime','documentation')", task_id)
    if row is None:
        raise PolicyError("Unknown queue task")
    if client is not None and client != row["client"]:
        raise PolicyError("Queue task is bound to another client")
    result = _public(row)
    if row["status"] in ("queued", "waiting"):
        result["position"] = store.one("SELECT count(*)+1 AS position FROM controller_queue WHERE task_type IN ('daytime','documentation') AND status IN ('queued','waiting') "
                                      "AND (priority>? OR (priority=? AND sequence<?))", row["priority"], row["priority"], row["sequence"])["position"]
    else:
        result["position"] = None
    return result


def queue_list(store, *, client=None, page=1, page_size=20):
    page = integer(page, 1, 10000, "queue page")
    page_size = integer(page_size, 1, 100, "queue page size")
    rows = store.rows("SELECT * FROM controller_queue WHERE task_type IN ('daytime','documentation') "
                      "AND (? IS NULL OR client=?) "
                      "ORDER BY CASE WHEN status IN ('queued','waiting','starting','running','cancelling') THEN 0 ELSE 1 END,"
                      "priority DESC,sequence LIMIT ? OFFSET ?", client, client, page_size + 1,
                      (page - 1) * page_size)
    selected = rows[:page_size]
    return {"tasks": [queue_status(store, row["id"], client=client) for row in selected], "page": page,
            "next_page": page + 1 if len(rows) > page_size else None}


def require_settled_handover(store, run_id):
    row = store.one("SELECT status FROM controller_queue WHERE id=?", run_id)
    if row and (row["status"] not in TERMINAL or
                store.one("SELECT 1 FROM execution_reservations WHERE task=? UNION SELECT 1 "
                          "FROM repository_reservations WHERE task=?", run_id, run_id)):
        raise PolicyError("Exact delegated invocation has not settled")


def reprioritize(store, task_id, priority, *, client=None):
    priority = integer(priority, -1000, 1000, "queue priority")
    with store.tx():
        row = store.one("SELECT * FROM controller_queue WHERE id=? AND task_type IN ('daytime','documentation')", task_id)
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
        row = store.one("SELECT * FROM controller_queue WHERE id=? AND task_type IN ('daytime','documentation')", task_id)
        if row is None:
            raise PolicyError("Unknown queue task")
        if client is not None and client != row["client"]:
            raise PolicyError("Queue task is bound to another client")
        if row["status"] in TERMINAL:
            return _public(row)
        if row["status"] in ("queued", "waiting"):
            reason = "cancelled_between_invocations" if row["admitted"] else "cancelled_before_launch"
            store.update("UPDATE controller_queue SET status='cancelled',waiting_reason=?,updated=? WHERE id=?",
                         reason, time.time(), task_id)
            _event(store, task_id, "cancelled", reason)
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
                _release_inactive_repositories(store, task_id)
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
            interrupted = set()
            for reservation in reservations:
                task = reservation["task"]
                run = store.run(task)
                if _is_overnight(run):
                    mode = _mode(store)
                    if mode and mode["run"] not in (None, task):
                        raise PolicyError("Another overnight programme owns the exclusive mode during recovery")
                    store.update("UPDATE controller_mode SET mode='overnight_pending',run=?,retry_at=0,updated=? "
                                 "WHERE singleton=1", task, time.time())
                _mark_interrupted(store, task, "uncertain_invocation_requires_review")
                interrupted.add(task)
            if restart:
                for row in store.rows("SELECT id FROM controller_queue WHERE status IN ('starting','running','cancelling') OR "
                                      "(admitted=1 AND status IN ('queued','waiting'))"):
                    if row["id"] not in interrupted:
                        run = store.run(row["id"])
                        if _is_overnight(run):
                            mode = _mode(store)
                            if mode and mode["run"] not in (None, row["id"]):
                                raise PolicyError("Another overnight programme owns the exclusive mode during recovery")
                            store.update("UPDATE controller_mode SET mode='overnight_pending',run=?,retry_at=0,updated=? "
                                         "WHERE singleton=1", row["id"], time.time())
                        _mark_interrupted(store, row["id"], "dispatcher_restarted_after_admission")
                        interrupted.add(row["id"])
        if settled:
            # Called only after explicit trusted local operator confirmation. Keep the
            # slot locked throughout physical identity checks and atomic release.
            if not store.one("SELECT 1 FROM execution_reservations WHERE task=? UNION SELECT 1 FROM repository_reservations WHERE task=?", settled, settled):
                raise PolicyError("No unresolved execution reservation matches this task")
            run = store.run(settled)
            with lock(overnight_auth_home() / "auth.lock"):
                if os.path.lexists(overnight_auth_home() / "active") or os.path.lexists(Path(run["config"]["codex_home"]) / "auth.json"):
                    raise PolicyError("authentication_lease_unresolved")
                child = store.one("SELECT child_pid,child_exit,child_reconciled_at,generation "
                                  "FROM execution_reservations WHERE task=?", settled)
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
                    store.update("UPDATE invocations SET reconciled_at=? WHERE run=? AND (finished IS NULL OR exit_code IS NULL) AND reconciled_at IS NULL", time.time(), settled)
                    _event(store, settled, "operator_reconciled_exit", "actual exit status unavailable")
                    if blocker := _settlement_blocker(store, settled):
                        raise PolicyError(blocker)
                    queue = store.one("SELECT * FROM controller_queue WHERE id=?", settled)
                    generation = child["generation"] if child else queue["generation"] if queue else None
                    if queue and queue["status"] not in (TERMINAL - {"interrupted"}):
                        reason = run["stop_reason"]
                        invocation = store.one("SELECT exit_code FROM invocations WHERE run=? AND generation=? "
                                               "ORDER BY started DESC LIMIT 1", settled, generation) if generation is not None else None
                        if reason == "Europe/London deadline reached" or (not reason and time.time() >= run["deadline"]):
                            outcome, reason = "expired", "deadline_elapsed"
                            if not run["stop_reason"]:
                                store.latch_locked(settled, run, "Europe/London deadline reached")
                                run = store.run(settled)
                        elif queue["status"] == "cancelling" or reason == "Operator or Oscar stop":
                            outcome = "cancelled"
                        elif reason in ("Useful authorised work exhausted", MANAGER_COMPLETED):
                            outcome = _stop_disposition(store, run, time.time())
                        elif reason and any(word in reason.lower() for word in
                                            ("allowance", "paid usage", "spend", "included-only")):
                            outcome = "allowance_exhausted"
                        elif reason:
                            outcome = "stopped"
                        else:
                            outcome, reason = "interrupted", "operator_reconciled_exit_status_unknown"
                        if outcome != "interrupted":
                            if outcome in ("completed", "failed"):
                                store.update("UPDATE runs SET status=?,phase=NULL,updated=? WHERE id=?",
                                             outcome, time.time(), settled)
                            store.update("UPDATE controller_queue SET status=?,waiting_reason=?,result=?,updated=? "
                                         "WHERE id=? AND generation=? AND status NOT IN "
                                         "('completed','failed','stopped','cancelled','expired','rejected','allowance_exhausted')",
                                         outcome, reason, canonical({"generation": generation,
                                                                    "exit_code": invocation["exit_code"] if invocation else None,
                                                                    "exit_status_reconciled": True}),
                                         time.time(), settled, queue["generation"])
                        else:
                            store.update("UPDATE controller_queue SET waiting_reason=?,updated=? WHERE id=? "
                                         "AND generation=? AND status='interrupted'",
                                         reason, time.time(), settled, queue["generation"])
                        # Repository-only recovery may follow a previously verified
                        # invocation settlement. Preserve its original disposition.
                        if child or not store.one(
                                "SELECT 1 FROM controller_queue_events WHERE task=? AND kind='task_finished' "
                                "AND json_valid(detail) AND json_extract(detail,'$.generation')=?",
                                settled, generation):
                            _record_settlement(store, settled, generation, outcome, reason, run["stop_reason"], reconciled=True)
                    _release(store, settled)
        return {"status": "observed", "interrupted": sorted(interrupted), "relaunched": []}


def dispatch(store, execute, *, once=False):
    """One durable dispatcher for daytime tasks and the existing single overnight run."""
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
                settle_unlaunched(store)
                close_due_overnight(store)
                overnight = overnight_candidate(store)
                if overnight:
                    try:
                        begin_overnight(store, overnight)
                    except QueueWait:
                        if once:
                            return
                        time.sleep(2)
                        continue
                    try:
                        with lock(_slot_path(store), reservation_kind="execution_slot"):
                            outcome = execute(overnight)
                    except LockBusy:
                        if once:
                            return
                        time.sleep(2)
                        continue
                    if outcome == "dispatcher_shutdown":
                        return
                    if outcome == "retry":
                        if once:
                            return
                        time.sleep(2)
                    if once:
                        return
                    continue
                mode = _mode(store)
                if not mode or mode["mode"] != "daytime":
                    if once:
                        return
                    time.sleep(2)
                    continue
                pending = candidates(store)
                if pending:
                    try:
                        with lock(_slot_path(store), reservation_kind="execution_slot"):
                            if claim(store, pending[0]):
                                outcome = execute(pending[0])
                                if outcome == "dispatcher_shutdown":
                                    return
                                if outcome == "retry":
                                    if once:
                                        return
                                    time.sleep(2)
                    except LockBusy:
                        if once:
                            return
                        time.sleep(2)
                    if once:
                        return
                    continue
                if once:
                    return
                time.sleep(2)
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)
