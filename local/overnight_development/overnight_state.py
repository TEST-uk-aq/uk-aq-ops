"""Durable state and operator evidence. SQLite is the run authority."""
from contextlib import contextmanager
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from uuid import uuid4

from overnight_policy import (PolicyError, bounded_finding, candidate_digest, canonical, clean, deadline, fingerprint,
                              integer, slug, text, utc, validate_task)


SCHEMA = """
CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY, created REAL NOT NULL, config TEXT NOT NULL, manifest TEXT NOT NULL,
    capabilities TEXT NOT NULL, sha256 TEXT NOT NULL, run TEXT
);
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, created REAL NOT NULL, deadline REAL NOT NULL, config TEXT NOT NULL,
    manifest TEXT NOT NULL, scope_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
    stop_reason TEXT, paused INTEGER NOT NULL DEFAULT 0, phase TEXT, invocation TEXT, updated REAL
);
CREATE TABLE IF NOT EXISTS tasks (
    run TEXT NOT NULL, id TEXT NOT NULL, repo TEXT NOT NULL, spec TEXT NOT NULL, priority INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', created REAL NOT NULL, thread TEXT, active_turn TEXT,
    turns INTEGER NOT NULL DEFAULT 0, experiment INTEGER NOT NULL DEFAULT 1, context TEXT, note TEXT,
    last_action TEXT, repetitions INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, pending_action TEXT,
    dispositions TEXT,
    PRIMARY KEY (run, id)
);
CREATE TABLE IF NOT EXISTS experiments (
    run TEXT NOT NULL, task TEXT NOT NULL, number INTEGER NOT NULL, started REAL NOT NULL,
    finished REAL, status TEXT NOT NULL DEFAULT 'in_progress', detail TEXT, structural TEXT,
    baseline TEXT, candidate TEXT, PRIMARY KEY (run, task, number)
);
CREATE TABLE IF NOT EXISTS snapshots (
    run TEXT NOT NULL, task TEXT NOT NULL, experiment INTEGER NOT NULL, path TEXT NOT NULL,
    original BLOB, mode INTEGER, expected TEXT, pending TEXT,
    PRIMARY KEY (run, task, experiment, path)
);
CREATE TABLE IF NOT EXISTS controls (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', created REAL NOT NULL, note TEXT
);
CREATE TABLE IF NOT EXISTS git_state (
    run TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, baseline TEXT NOT NULL,
    head TEXT NOT NULL, pushed TEXT, pr INTEGER, pr_url TEXT, PRIMARY KEY (run, repo)
);
CREATE TABLE IF NOT EXISTS git_journal (
    id TEXT PRIMARY KEY, run TEXT NOT NULL, repo TEXT NOT NULL, task TEXT, action TEXT NOT NULL,
    revision TEXT NOT NULL, state TEXT NOT NULL, started REAL NOT NULL, resolved REAL, evidence TEXT
);
CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, experiment INTEGER NOT NULL,
    name TEXT NOT NULL, class TEXT NOT NULL, target TEXT NOT NULL, resource TEXT NOT NULL,
    candidate TEXT NOT NULL, previous TEXT, started REAL NOT NULL, finished REAL, status TEXT NOT NULL,
    rollback TEXT NOT NULL, evidence TEXT, restores_revision TEXT, incident TEXT
);
CREATE INDEX IF NOT EXISTS operations_resource_validation ON operations (resource, class, candidate, started);
CREATE TABLE IF NOT EXISTS deployed (
    resource TEXT PRIMARY KEY, target TEXT NOT NULL, revision TEXT, recorded REAL NOT NULL,
    operation TEXT NOT NULL, last_known INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, observed REAL NOT NULL, snapshot TEXT
);
CREATE INDEX IF NOT EXISTS usage_run_id ON usage (run, id);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, occurred REAL NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invocations (
    directory TEXT PRIMARY KEY, run TEXT NOT NULL, started REAL NOT NULL,
    finished REAL, duration REAL, exit_code INTEGER
);
CREATE INDEX IF NOT EXISTS invocations_run_started ON invocations (run, started);
CREATE TABLE IF NOT EXISTS broker_diagnostics (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, occurred REAL NOT NULL, detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS broker_diagnostics_run_id ON broker_diagnostics (run, id);
"""


INVOCATION_NAME = re.compile(r"\d{8}T\d{6}Z_(?:local|overnight)_[0-9a-f]{8}")
FINDINGS_REPORT_BYTES = 96_000
DIAGNOSTIC_LIMIT = 50


def legacy_invocation(directory, run_id):
    """Read only the start and normal finalisation lines from a legacy invocation log."""
    record = {"directory": str(directory), "started_at": None, "finished_at": None,
              "duration_seconds": None, "timing": "unknown", "exit_code": None}
    try:
        log_path = directory / "run.log"
        if log_path.is_symlink() or not log_path.is_file():
            return record
        with log_path.open("rb") as handle:
            start = handle.readline(8192).decode()
            offset = max(0, handle.seek(0, os.SEEK_END) - 8192)
            handle.seek(offset)
            tail = handle.read().decode(errors="replace").splitlines()
        prefix = start.split(" ", 1)[0]
        if not start.startswith(f"{prefix} Run {run_id} environment=TEST mode="):
            return record
        started = datetime.fromisoformat(prefix)
        if started.utcoffset() is None:
            return record
        record["started_at"] = utc(started.timestamp())
        for line in reversed(tail):
            end = re.match(r"^(\S+) Run status=\w+ exit=(\d+) report=", line)
            if end and line.endswith(str(directory / "report.json")):
                finished = datetime.fromisoformat(end[1])
                if finished.utcoffset() is None or finished < started:
                    break
                record.update(finished_at=utc(finished.timestamp()), duration_seconds=(finished - started).total_seconds(),
                              timing="estimated_from_legacy_log", exit_code=int(end[2]))
                break
    except (OSError, ValueError, OverflowError):
        pass
    return record


class Store:
    def __init__(self, root):
        self.root = root
        self.db = sqlite3.connect(root / "state.sqlite3", isolation_level=None, timeout=5)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript(SCHEMA)
        with self.tx():
            for table, columns in (("tasks", ("pending_action", "dispositions")),
                                   ("operations", ("restores_revision", "incident"))):
                existing = {row["name"] for row in self.rows(f"PRAGMA table_info({table})")}
                for column in columns:
                    if column not in existing:
                        self.db.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")

    @contextmanager
    def tx(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.db.rollback()
            raise
        else:
            self.db.commit()

    def rows(self, sql, *args):
        return [dict(row) for row in self.db.execute(sql, args)]

    def one(self, sql, *args):
        row = self.db.execute(sql, args).fetchone()
        return dict(row) if row is not None else None

    def update(self, sql, *args):
        return self.db.execute(sql, args).rowcount

    def assert_open(self, run_id):
        """Call inside the transaction that reserves potentially mutating work."""
        run = self.one("SELECT stop_reason,paused,deadline FROM runs WHERE id=?", run_id)
        if not run or run["stop_reason"] or run["paused"] or time.time() >= run["deadline"]:
            raise PolicyError("Run is stopped, paused or past its deadline")

    def run(self, run_id):
        run = self.one("SELECT * FROM runs WHERE id=?", run_id)
        if run is None:
            raise PolicyError("Unknown run")
        run["manifest"] = json.loads(run["manifest"])
        run["config"] = json.loads(run["config"])
        if run["scope_hash"] != fingerprint([run["config"], run["manifest"]]):
            raise PolicyError("Stored operator scope failed integrity validation")
        return run

    def prepare(self, config, manifest, *, proposal=None):
        created = time.time()
        run_id = f'{time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(created))}_overnight_{uuid4().hex[:8]}'
        (self.root / run_id).mkdir(mode=0o700)
        with self.tx():
            self.update("INSERT INTO runs (id,created,deadline,config,manifest,scope_hash) VALUES (?,?,?,?,?,?)",
                        run_id, created, deadline(manifest["deadline"]), canonical(config), canonical(manifest),
                        fingerprint([config, manifest]))
            for task in manifest["tasks"]:
                self.insert_task(run_id, task)
            if proposal is not None and self.update("UPDATE proposals SET run=? WHERE id=? AND run IS NULL",
                                                    run_id, proposal) != 1:
                raise PolicyError("This proposal is no longer awaiting authorisation")
        return run_id

    def insert_task(self, run_id, task):
        self.update("INSERT INTO tasks (run,id,repo,spec,priority,created) VALUES (?,?,?,?,?,?)",
                    run_id, task["id"], task["repo"], canonical(task), task["priority"], time.time())

    def event(self, run_id, kind, message):
        self.update("INSERT INTO events (run,occurred,kind,message) VALUES (?,?,?,?)",
                    run_id, time.time(), kind, clean(message))

    def diagnostic(self, run_id, detail):
        return self.db.execute("INSERT INTO broker_diagnostics (run,occurred,detail) VALUES (?,?,?)",
                               (run_id, time.time(), canonical(detail))).lastrowid

    def diagnostics(self, run_id, before=None):
        self.run(run_id)
        rows = self.rows("SELECT id,occurred,detail FROM broker_diagnostics WHERE run=? AND (? IS NULL OR id<?) "
                         "ORDER BY id DESC LIMIT ?", run_id, before, before, DIAGNOSTIC_LIMIT + 1)
        page = rows[:DIAGNOSTIC_LIMIT]
        return {"entries": [{"id": row["id"], "occurred_at": utc(row["occurred"]), **json.loads(row["detail"])}
                            for row in page],
                "next_before": page[-1]["id"] if len(rows) > DIAGNOSTIC_LIMIT else None}

    def findings(self, run_id, task, experiment):
        self.run(run_id)
        row = self.one("SELECT detail FROM experiments WHERE run=? AND task=? AND number=?", run_id, task, experiment)
        if not row:
            raise PolicyError("Unknown task experiment")
        return {"run": run_id, "task": task, "experiment": experiment,
                "findings": json.loads(row["detail"]) if row["detail"] else None}

    def invocation_timing(self, run):
        records = {row["directory"]: {"directory": row["directory"], "started_at": utc(row["started"]),
                                      "finished_at": utc(row["finished"]) if row["finished"] is not None else None,
                                      "duration_seconds": row["duration"], "exit_code": row["exit_code"],
                                      "timing": "measured" if row["duration"] is not None else "unfinished"}
                   for row in self.rows("SELECT directory,started,finished,duration,exit_code FROM invocations WHERE run=?",
                                        run["id"])}
        directory = self.root / run["id"]
        if directory.is_dir():
            for path in directory.iterdir():
                if (str(path) not in records and INVOCATION_NAME.fullmatch(path.name) and
                        not path.is_symlink() and path.is_dir()):
                    records[str(path)] = legacy_invocation(path, run["id"])
        latest = records.get(run["invocation"], {})
        ordered = sorted(records.values(), key=lambda item: Path(item["directory"]).name)
        known = [item["duration_seconds"] for item in ordered if item["duration_seconds"] is not None]
        if latest.get("timing") == "unfinished":
            latest["timing"] = "finish_unrecorded"
        for item in ordered:
            if item["timing"] == "unfinished":
                item["timing"] = "interrupted_unknown"
        missing = len(ordered) - len(known)
        if run["invocation"] and not latest:
            missing += 1
        first_start = ordered[0]["started_at"] if ordered else None
        wait = max(0, round(datetime.fromisoformat(first_start).timestamp() - run["created"])) if first_start else None
        return {"invocation_started_at": latest.get("started_at"), "invocation_finished_at": latest.get("finished_at"),
                "invocation_duration_seconds": latest.get("duration_seconds"), "elapsed_seconds": latest.get("duration_seconds"),
                "pre_invocation_wait_seconds": wait,
                "invocation_timing": latest.get("timing", "unknown" if run["invocation"] else "not_started"),
                "cumulative_active_seconds": round(sum(known), 3) if known and not missing else None,
                "recorded_active_seconds": round(sum(known), 3),
                "cumulative_timing": ("unknown" if missing or not known else
                                      "estimated" if any(item["timing"] == "estimated_from_legacy_log" for item in ordered)
                                      else "measured"),
                "invocations_with_unknown_duration": missing, "invocations": ordered}

    def latch(self, run_id, reason):
        with self.tx():
            if self.update("UPDATE runs SET stop_reason=COALESCE(stop_reason,?),status='stopped',updated=? "
                           "WHERE id=? AND stop_reason IS NULL", clean(reason, 500), time.time(), run_id):
                self.event(run_id, "stop", reason)

    def exhaust_if_empty(self, run_id):
        # Oscar can submit until the same writer transaction closes the queue.
        with self.tx():
            if self.one("SELECT 1 FROM tasks WHERE run=? AND status IN ('queued','paused','interrupted','running')",
                        run_id):
                return False
            run = self.one("SELECT paused,stop_reason,deadline FROM runs WHERE id=?", run_id)
            if run["paused"] or run["stop_reason"] or time.time() >= run["deadline"]:
                return False
            reason = "Useful authorised work exhausted"
            self.update("UPDATE runs SET stop_reason=?,status='stopped',updated=? WHERE id=?",
                        reason, time.time(), run_id)
            self.event(run_id, "stop", reason)
            return True

    def control(self, run_id, command, data):
        scope = self.run(run_id)
        if command == "stop":
            self.latch(run_id, "Operator or Oscar stop")
            return {"status": "stopped"}
        with self.tx():
            run = self.one("SELECT stop_reason,deadline FROM runs WHERE id=?", run_id)
            if run["stop_reason"] or time.time() >= run["deadline"]:
                raise PolicyError("Run is permanently stopped or past deadline")
            if command == "pause":
                self.update("UPDATE runs SET paused=1,status='paused' WHERE id=?", run_id)
                self.event(run_id, "pause", "Operator or Oscar requested pause")
            elif command == "resume":
                self.update("UPDATE runs SET paused=0,status='ready' WHERE id=? AND paused=1", run_id)
                self.event(run_id, "resume", "Operator requested resume")
            elif command == "submit":
                task = validate_task(data, scope["manifest"], submitted=True)
                if self.one("SELECT count(*) AS total FROM tasks WHERE run=?", run_id)["total"] >= scope["manifest"]["max_tasks"]:
                    raise PolicyError("Run task budget is exhausted")
                if self.one("SELECT 1 FROM tasks WHERE run=? AND lower(id)=lower(?)", run_id, task["id"]):
                    raise PolicyError("Task id already exists")
                self.insert_task(run_id, task)
                self.event(run_id, "submit", f'Queued authorised objective as {task["id"]}')
            elif command in {"reprioritise", "steer"}:
                task_id = slug(data["task"])
                task = self.one("SELECT status FROM tasks WHERE run=? AND id=?", run_id, task_id)
                if not task or task["status"] not in {"queued", "running", "paused", "interrupted"}:
                    raise PolicyError("Task cannot be managed in its current state")
                if command == "reprioritise":
                    priority = integer(data["priority"], -100, 100, "priority")
                    self.update("UPDATE tasks SET priority=? WHERE run=? AND id=?", priority, run_id, task_id)
                    self.event(run_id, "priority", f"{task_id} priority {priority}")
                else:
                    message = clean(text(data["message"], "steering message", 2000))
                    pending = self.one("SELECT count(*) AS total FROM controls WHERE run=? AND task=? AND state='queued'",
                                       run_id, task_id)["total"]
                    if pending >= 10:
                        raise PolicyError("Too many pending steering messages for this task")
                    self.update("INSERT INTO controls (run,task,kind,message,created) VALUES (?,?,?,?,?)",
                                run_id, task_id, "steer", message, time.time())
            else:
                raise PolicyError("Unsupported control")
        return {"status": "accepted"}

    def report(self, run_id):
        run = self.run(run_id)
        proposal = self.one("SELECT id,created FROM proposals WHERE run=?", run_id)
        tasks = self.rows("SELECT id,repo,spec,priority,status,thread,active_turn,turns,experiment,note,dispositions "
                          "FROM tasks WHERE run=? ORDER BY priority DESC,created", run_id)
        for task in tasks:
            task["spec"] = json.loads(task["spec"])
            recorded = json.loads(task.pop("dispositions") or "{}")
            task["completion_dispositions"] = {
                name: recorded.get(name, {"status": "outstanding"})
                for name in task["spec"].get("completion_criteria", {})}
        experiments = self.rows("SELECT task,number,started,finished,status,detail,structural,baseline,candidate "
                                "FROM experiments WHERE run=? ORDER BY started", run_id)
        remaining = FINDINGS_REPORT_BYTES
        for item in reversed(experiments):
            item["detail"] = json.loads(item["detail"]) if item["detail"] else None
            if item["detail"]:
                omitted = []
                for field, value in list(item["detail"].items()):
                    size = len(canonical(value))
                    if size > remaining:
                        item["detail"][field] = "[Omitted from report. See private findings evidence.]"
                        omitted.append(field)
                    else:
                        remaining -= size
                if omitted:
                    item["findings_evidence"] = {"task": item["task"], "experiment": item["number"], "fields": omitted}
            recorded = json.loads(item["structural"]) if item["structural"] else {}
            item["structural"] = {name: {field: check.get(field) for field in ("exit_code", "candidate_digest", "input_digest", "revision")}
                                  for name, check in recorded.items()}
        ops = self.rows("SELECT * FROM operations WHERE run=? ORDER BY started", run_id)
        for op in ops:
            op["evidence"] = json.loads(op["evidence"]) if op["evidence"] else None
            if op["class"] == "evidence":
                op["candidate"] = None
                if op["evidence"]:
                    op["evidence"].pop("continuation", None)
        deployed = self.rows("SELECT resource,target,revision,operation,last_known,recorded FROM deployed "
                             "WHERE resource IN (SELECT resource FROM operations WHERE run=? AND class!='evidence')", run_id)
        deployed_by_resource = {row["resource"]: row for row in deployed}
        task_repos = {task["id"]: task["repo"] for task in tasks}
        validation_cache = {}
        for item in experiments:
            required = run["manifest"]["repos"][task_repos[item["task"]]].get("checks", {})
            actual = [op for op in ops if (op["task"], op["experiment"]) == (item["task"], item["number"])]
            snapshots = self.rows("SELECT path,original,expected,pending FROM snapshots "
                                  "WHERE run=? AND task=? AND experiment=?", run_id, item["task"], item["number"])
            tested = {check["candidate_digest"] for check in item["structural"].values()}
            consistent = ((item["status"] == "reverted" and len(tested) == 1) or
                          (tested == {candidate_digest(snapshots)} and not any(row["pending"] for row in snapshots)))
            candidate = item["candidate"]
            structural = (bool(required) and set(required) <= item["structural"].keys() and consistent
                          and all(item["structural"][name]["exit_code"] == 0 for name in required)
                          and len({item["structural"][name]["input_digest"] for name in required}) == 1
                          and all(item["structural"][name]["input_digest"] for name in required))
            bound = (bool(candidate) and all(check["revision"] == candidate for check in item["structural"].values()))
            history = [op for op in actual if candidate and op["candidate"] == candidate
                       and (op["evidence"] or {}).get("revision") == candidate]
            deployments = [op for op in history if op["class"] == "deploy"
                           and op["status"] in {"confirmed", "rolled_back", "needs_rollback"}]
            acceptances = [op for op in history if op["class"] == "validate" and op["status"] == "confirmed"
                           and op["evidence"].get("accepted") is True]
            resources = sorted({op["resource"] for op in history if op["class"] in {"deploy", "validate"}})
            latest_validations = []
            for resource in resources:
                key = (resource, candidate)
                if key not in validation_cache:
                    last = self.one("SELECT id,run,target,status,candidate,started,evidence FROM operations "
                                    "WHERE resource=? AND candidate=? AND class='validate' ORDER BY started DESC,id DESC LIMIT 1",
                                    *key)
                    if last:
                        evidence = json.loads(last.pop("evidence") or "{}")
                        last["accepted"] = None
                        if last["status"] == "confirmed" and evidence.get("revision") == candidate:
                            last["accepted"] = evidence.get("accepted")
                        elif last["status"] in {"rejected", "needs_rollback"}:
                            last["accepted"] = False
                        last["started_at"] = utc(last.pop("started"))
                        last["resource"] = resource
                    validation_cache[key] = last
                if validation_cache[key]:
                    latest_validations.append(validation_cache[key])
            item["verified_stages"] = {
                "implementation": item["status"],
                "workspace_checks_passed": bool(structural),
                "structural_checks_passed": bool(structural and (run["manifest"]["mode"] == "local" or bound)),
                "deployment_confirmed": bool(deployments),
                "deployed_now": None,
                "last_recorded_deployment_matches_candidate": [
                    resource for resource in resources if (current := deployed_by_resource.get(resource))
                    and current["last_known"] == 1 and current["revision"] == candidate],
                "operational_acceptance_recorded": bool(acceptances),
                "current_deployment_acceptance": None,
                "acceptance_scope": "Historical run evidence; current provider state unknown",
                "latest_recorded_validations": latest_validations,
            }
        usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? ORDER BY id DESC LIMIT 1", run_id)
        last_known_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND snapshot IS NOT NULL ORDER BY id DESC LIMIT 1", run_id)
        first_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND snapshot IS NOT NULL ORDER BY id LIMIT 1", run_id)
        return {"id": run_id, "mode": run["manifest"]["mode"], "status": run["status"], "phase": run["phase"],
                "created_at": utc(run["created"]), "deadline": run["manifest"]["deadline"],
                "authorised_at": utc(run["created"]), "proposal_created_at": utc(proposal["created"]) if proposal else None,
                "proposal": proposal["id"] if proposal else None, **self.invocation_timing(run),
                "stop_reason": run["stop_reason"], "invocation": run["invocation"],
                "tasks": tasks, "experiments": experiments, "operations": ops,
                "git": self.rows("SELECT repo,branch,baseline,head,pushed,pr,pr_url FROM git_state WHERE run=?", run_id),
                "git_journal": self.rows("SELECT id,repo,action,revision,state,started,resolved,evidence FROM git_journal "
                                         "WHERE run=? ORDER BY started", run_id),
                "deployed": deployed,
                "usage_mode": run["manifest"]["usage"]["mode"],
                "usage_policy": run["manifest"]["usage"],
                "starting_usage": json.loads(first_usage["snapshot"]) if first_usage else None,
                "usage_observed_at": utc(usage["observed"]) if usage else None,
                "usage": json.loads(usage["snapshot"]) if usage and usage["snapshot"] else None,
                "last_known_usage": json.loads(last_known_usage["snapshot"]) if last_known_usage else None,
                "broker_diagnostics": self.diagnostics(run_id),
                "evidence": self.rows("SELECT occurred,kind,message FROM events WHERE run=? ORDER BY id DESC LIMIT 100", run_id)}


@contextmanager
def lock(path):
    with path.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise PolicyError(f"Another controller owns {path.name}") from None
        yield


def write_atomic(path, data):
    temp = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    try:
        with temp.open("xb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


class Invocation:
    """One work directory per launch/resume. Phase logging belongs to the controller."""
    def __init__(self, store, run, mode, mirror=True):
        started = time.time()
        self.invoked = time.monotonic()
        self.store = store
        self.run = run
        self.mirror = mirror
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(started))
        self.directory = store.root / run / f"{stamp}_{mode}_{uuid4().hex[:8]}"
        self.directory.mkdir(mode=0o700)
        self.handle = (self.directory / "run.log").open("x", encoding="utf-8", buffering=1)
        self.phase = None
        self.started = time.monotonic()
        self.last = self.started
        with self.store.tx():
            self.store.update("INSERT INTO invocations (directory,run,started) VALUES (?,?,?)",
                              str(self.directory), run, started)
            self.store.update("UPDATE runs SET invocation=? WHERE id=?", str(self.directory), run)
        self.log(f"Run {run} environment=TEST mode={mode} pid={os.getpid()} work={self.directory}")

    def log(self, message):
        line = f"{utc()} {clean(message, 4000)}"
        try:
            self.handle.write(line + "\n")
        except OSError:
            print("Warning: unable to write overnight run log", file=sys.stderr, flush=True)
        if self.mirror:
            print(line, file=sys.stderr, flush=True)

    def begin(self, phase):
        self.phase = phase
        self.started = self.last = time.monotonic()
        self.store.update("UPDATE runs SET phase=? WHERE id=?", phase, self.run)
        self.log(f"Started {phase}")

    def tick(self):
        now = time.monotonic()
        if self.phase and now - self.last >= 15:
            self.last = now
            self.log(f"{self.phase} elapsed={self.elapsed()} ETA=unknown")

    def elapsed(self):
        elapsed = int(time.monotonic() - self.started)
        return f"{elapsed // 3600:02d}:{elapsed // 60 % 60:02d}:{elapsed % 60:02d}"

    def finish(self, success=True):
        if self.phase:
            self.log(f'{"Finished" if success else "Failed"} {self.phase} elapsed={self.elapsed()}')
            self.phase = None
            self.store.update("UPDATE runs SET phase=NULL WHERE id=?", self.run)

    def finalise(self, code):
        try:
            self.store.update("UPDATE invocations SET finished=?,duration=?,exit_code=? "
                              "WHERE directory=? AND finished IS NULL",
                              time.time(), round(time.monotonic() - self.invoked, 3), code, str(self.directory))
            report = self.store.report(self.run)
            report["exit_code"] = code
            write_atomic(self.directory / "report.json", (json.dumps(report, indent=2) + "\n").encode())
            write_atomic(self.directory / "morning.md", render_report(report).encode())
            self.log(f'Run status={report["status"]} exit={code} active_seconds={report["invocation_duration_seconds"]} '
                     f'report={self.directory / "report.json"}')
        except (OSError, sqlite3.Error) as exc:
            self.log(f"Unable to write final diagnostic report ({type(exc).__name__}), exit={code}")
        finally:
            self.handle.close()


def render_report(report):
    reason = report["stop_reason"] or "None recorded"
    lines = [f'# UK AQ overnight run {report["id"]}', "",
             f'**{report["status"]}** · deadline {report["deadline"]}', "", f"Stop reason — {reason}",
             "", "## Execution timing", "",
             f'- Proposal created — {report["proposal_created_at"] or "No proposal recorded"}',
             f'- Run authorised — {report["authorised_at"]}']
    if report["pre_invocation_wait_seconds"] is not None:
        lines.append(f'- Time from authorisation to first invocation — {report["pre_invocation_wait_seconds"]} seconds')
    for item in report["invocations"]:
        duration = item["duration_seconds"]
        lines.append(f'- {Path(item["directory"]).name} · {item["started_at"] or "Unknown start"} to '
                     f'{item["finished_at"] or "Unknown finish"} · '
                     f'{f"{duration:g} seconds" if duration is not None else "Unknown duration"}'
                     f' ({item["timing"].replace("_", " ")})')
    if not report["invocations"]:
        lines.append("- No invocation timing recorded.")
    cumulative = report["cumulative_active_seconds"]
    if cumulative is None:
        lines.append(f'- Cumulative active time unknown · {report["recorded_active_seconds"]:g} seconds recorded')
    else:
        lines.append(f'- Cumulative active time — {cumulative:g} seconds ({report["cumulative_timing"]})')
    lines.extend(["", "## Objectives and tasks", ""])
    for task in report["tasks"]:
        spec = task["spec"]
        lines += [f'- **{task["id"]}** · {task["status"]} · {task["repo"]} · {task["turns"]} turns',
                  f'  - Objective — {clean(spec["objective"])}', f'  - Completion — {clean(spec["completion"])}']
        if task["note"]:
            lines.append(f'  - Outcome — {task["note"]}')
        for name, item in task["completion_dispositions"].items():
            lines.append(f'  - **{name}** · {item["status"].replace("_", " ")} · {clean(spec["completion_criteria"][name])}')
            if item.get("evidence"):
                lines.append(f'    - {item["evidence"]} (experiment {item["experiment"]}, turn {item["turn"]})')
    lines.extend(["", "## Experiments", ""])
    for exp in report["experiments"]:
        stages = exp["verified_stages"]
        lines += [f'- {exp["task"]} #{exp["number"]} · **{exp["status"]}**',
                  f'  - Baseline — {exp["baseline"] or "Unrecorded"}',
                  f'  - Candidate — {exp["candidate"] or "Uncommitted or unrecorded"}',
                  f'  - Structural validation — {exp["structural"] or "Unverified"}',
                  f'  - Historical deployment confirmed — {stages["deployment_confirmed"]}',
                  f'  - Historical operational acceptance in this run — {stages["operational_acceptance_recorded"]}',
                  '  - Current deployment and acceptance — unknown']
        for receipt in stages["latest_recorded_validations"]:
            accepted = receipt["accepted"] if receipt["accepted"] is not None else "unknown"
            lines.append(f'  - Latest local validation for {receipt["target"]} at this revision — {receipt["status"]}, '
                         f'accepted={accepted} · run {receipt["run"]} · operation {receipt["id"]}')
        for field, value in (exp["detail"] or {}).items():
            if value:
                value = str(value).replace("\n", "\n    ")
                lines.append(f'  - {field.replace("_", " ").capitalize()} — {value}')
        if exp.get("findings_evidence"):
            lines.append(f'  - Private findings — `evidence {report["id"]} --findings {exp["task"]} {exp["number"]}`')
    lines.extend(["", "## Git, deployments and operational validation", ""])
    for row in report["git"]:
        lines.append(f'- {row["repo"]} `{row["branch"]}` · baseline `{row["baseline"]}` · head `{row["head"]}`'
                     f' · pushed `{row["pushed"] or "unrecorded"}` · PR {row["pr_url"] or "unrecorded"}')
    for row in report["git_journal"]:
        if row["state"] != "confirmed":
            lines.append(f'- {row["state"]} Git journal `{row["id"]}` · {row["action"]} for {row["repo"]} at `{row["revision"]}`')
    for op in report["operations"]:
        lines.append(f'- {op["class"]} {op["target"]} · {op["status"]} · receipt `{op["id"]}`'
                     if op["class"] == "evidence" else
                     f'- {op["class"]} {op["target"]} · {op["status"]} · candidate `{op["candidate"]}`'
                     f' · previous `{op["previous"] or "unknown"}` · rollback {op["rollback"]}')
        evidence = op["evidence"] or {}
        if evidence:
            lines.append(f'  - Evidence — {json.dumps(evidence, ensure_ascii=False)}')
    for row in report["deployed"]:
        lines.append(f'- {row["target"]} · {"last recorded confirmation" if row["last_known"] else "local record uncertain"}'
                     f' · revision `{row["revision"] or "unknown"}` at {utc(row["recorded"])}')
    if not report["operations"]:
        lines.append("- No deployment or real TEST operation was recorded.")
    diagnostics = report["broker_diagnostics"]
    lines.extend(["", "## Broker diagnostics", ""])
    if not diagnostics["entries"]:
        lines.append("- No structured broker diagnostics recorded.")
    for entry in diagnostics["entries"]:
        step = f' · step {entry["step"]}' if entry["step"] is not None else ""
        identifier = f' ({entry["identifier"]})' if entry["identifier"] else ""
        lines.append(f'- #{entry["id"]} {entry["occurred_at"]} · {entry["task"]} experiment {entry["experiment"]} '
                     f'turn {entry["turn"]}{step} · {entry["kind"]} · {entry["action"]}{identifier} '
                     f'· {entry["reason"]} · unexecuted {entry["unexecuted"]}')
    if diagnostics["next_before"] is not None:
        lines.append(f'- Earlier diagnostics — `evidence {report["id"]} --before {diagnostics["next_before"]}`')
    lines.extend(["", "## Allowance", "", f'- Mode — {report["usage_mode"]}'])
    if report["usage_mode"] == "required":
        for name in ("five_hour", "weekly"):
            policy = report["usage_policy"][name]
            lines.append(f'- {name.replace("_", " ")} stop at {sum(policy.values()):g}% remaining'
                         f' (reserve {policy["reserve"]:g}%, buffer {policy["buffer"]:g}%)')
        for label, snapshot in (("Starting", report["starting_usage"]),
                                ("Final recorded" if report["usage"] else "Last known",
                                 report["usage"] or report["last_known_usage"])):
            if not snapshot:
                lines.append(f"- {label} allowance unavailable")
                continue
            values = [f'{name.replace("_", " ")} {snapshot[name]["remaining"]:.2f}%'
                      f' (resets {snapshot[name]["reset_at"]})'
                      for name in ("five_hour", "weekly") if name in snapshot]
            lines.append(f'- {label} allowance at {snapshot["observed_at"]} — ' + ", ".join(values))
    lines.extend(["", "## Follow-up", ""])
    for task in report["tasks"]:
        if task["status"] not in {"completed"}:
            lines.append(f'- {task["id"]} · {task["note"] or "Review the recorded phase and experiment before continuing."}')
    if any(op["class"] != "evidence" and op["status"] in {"pending", "unknown", "needs_rollback"}
           for op in report["operations"]):
        lines.append("- Establish actual TEST state from domain evidence before any retry or rollback.")
    return "\n".join(lines) + "\n"
