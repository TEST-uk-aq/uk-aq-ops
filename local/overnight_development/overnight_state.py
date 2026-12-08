"""Durable state and operator evidence. SQLite is the run authority."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
from uuid import uuid4

from overnight_policy import PolicyError, candidate_digest, canonical, clean, deadline, fingerprint, integer, slug, text, utc, validate_task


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
"""


class Store:
    def __init__(self, root):
        self.root = root
        self.db = sqlite3.connect(root / "state.sqlite3", isolation_level=None, timeout=5)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript(SCHEMA)
        with self.tx():
            for table, columns in (("tasks", ("pending_action",)), ("operations", ("restores_revision", "incident"))):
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
        tasks = self.rows("SELECT id,repo,spec,priority,status,thread,active_turn,turns,experiment,note "
                          "FROM tasks WHERE run=? ORDER BY priority DESC,created", run_id)
        for task in tasks:
            task["spec"] = json.loads(task["spec"])
        experiments = self.rows("SELECT task,number,started,finished,status,detail,structural,baseline,candidate "
                                "FROM experiments WHERE run=? ORDER BY started", run_id)
        for item in experiments:
            item["detail"] = json.loads(item["detail"]) if item["detail"] else None
            recorded = json.loads(item["structural"]) if item["structural"] else {}
            item["structural"] = {name: {field: check.get(field) for field in ("exit_code", "candidate_digest", "input_digest", "revision")}
                                  for name, check in recorded.items()}
        ops = self.rows("SELECT * FROM operations WHERE run=? ORDER BY started", run_id)
        latest = {}
        for op in ops:
            latest[op["task"], op["experiment"], op["name"], op["candidate"]] = op["id"]
            op["evidence"] = json.loads(op["evidence"]) if op["evidence"] else None
        deployed = self.rows("SELECT resource,target,revision,operation,last_known,recorded FROM deployed "
                             "WHERE resource IN (SELECT resource FROM operations WHERE run=?)", run_id)
        deployed_by_resource = {row["resource"]: row for row in deployed}
        task_repos = {task["id"]: task["repo"] for task in tasks}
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
            def currently_deployed(op):
                current = deployed_by_resource.get(op["resource"], {})
                return current.get("last_known") == 1 and current.get("revision") == candidate
            item["verified_stages"] = {
                "implementation": item["status"],
                "workspace_checks_passed": bool(structural),
                "structural_checks_passed": bool(structural and (run["manifest"]["mode"] == "local" or bound)),
                "deployment_confirmed": bool(deployments),
                "deployed_now": any(currently_deployed(op) for op in deployments),
                "operational_acceptance_recorded": bool(acceptances),
                "current_deployment_acceptance": any(currently_deployed(op) and
                    latest[op["task"], op["experiment"], op["name"], op["candidate"]] == op["id"] for op in acceptances),
            }
        usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? ORDER BY id DESC LIMIT 1", run_id)
        last_known_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND snapshot IS NOT NULL ORDER BY id DESC LIMIT 1", run_id)
        first_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND snapshot IS NOT NULL ORDER BY id LIMIT 1", run_id)
        return {"id": run_id, "mode": run["manifest"]["mode"], "status": run["status"], "phase": run["phase"],
                "created_at": utc(run["created"]), "deadline": run["manifest"]["deadline"],
                "elapsed_seconds": max(0, round((run["updated"] if run["status"] in {"stopped", "failed", "finished"} and run["updated"]
                                                   else time.time()) - run["created"])),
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
        self.store = store
        self.run = run
        self.mirror = mirror
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        self.directory = store.root / run / f"{stamp}_{mode}_{uuid4().hex[:8]}"
        self.directory.mkdir(mode=0o700)
        self.handle = (self.directory / "run.log").open("x", encoding="utf-8", buffering=1)
        self.phase = None
        self.started = time.monotonic()
        self.last = self.started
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
            report = self.store.report(self.run)
            report["exit_code"] = code
            report["invocation_finished_at"] = utc()
            write_atomic(self.directory / "report.json", (json.dumps(report, indent=2) + "\n").encode())
            write_atomic(self.directory / "morning.md", render_report(report).encode())
            self.log(f'Run status={report["status"]} exit={code} report={self.directory / "report.json"}')
        except (OSError, sqlite3.Error) as exc:
            self.log(f"Unable to write final diagnostic report ({type(exc).__name__}), exit={code}")
        finally:
            self.handle.close()


def render_report(report):
    reason = report["stop_reason"] or "None recorded"
    lines = [f'# UK AQ overnight run {report["id"]}', "",
             f'**{report["status"]}** · {report["elapsed_seconds"]} seconds elapsed · deadline {report["deadline"]}',
             "", f"Stop reason — {reason}", "", "## Objectives and tasks", ""]
    for task in report["tasks"]:
        spec = task["spec"]
        lines += [f'- **{task["id"]}** · {task["status"]} · {task["repo"]} · {task["turns"]} turns',
                  f'  - Objective — {clean(spec["objective"])}', f'  - Completion — {clean(spec["completion"])}']
        if task["note"]:
            lines.append(f'  - Outcome — {task["note"]}')
    lines.extend(["", "## Experiments", ""])
    for exp in report["experiments"]:
        lines += [f'- {exp["task"]} #{exp["number"]} · **{exp["status"]}**',
                  f'  - Baseline — {exp["baseline"] or "Unrecorded"}',
                  f'  - Candidate — {exp["candidate"] or "Uncommitted or unrecorded"}',
                  f'  - Structural validation — {exp["structural"] or "Unverified"}',
                  f'  - Historical deployment confirmed — {exp["verified_stages"]["deployment_confirmed"]}',
                  f'  - Current deployed revision — {exp["verified_stages"]["deployed_now"]}',
                  f'  - Historical operational acceptance — {exp["verified_stages"]["operational_acceptance_recorded"]}',
                  f'  - Current deployment acceptance — {exp["verified_stages"]["current_deployment_acceptance"]}']
        for field, value in (exp["detail"] or {}).items():
            if value:
                lines.append(f'  - {field.replace("_", " ").capitalize()} — {value}')
    lines.extend(["", "## Git, deployments and operational validation", ""])
    for row in report["git"]:
        lines.append(f'- {row["repo"]} `{row["branch"]}` · baseline `{row["baseline"]}` · head `{row["head"]}`'
                     f' · pushed `{row["pushed"] or "unrecorded"}` · PR {row["pr_url"] or "unrecorded"}')
    for row in report["git_journal"]:
        if row["state"] != "confirmed":
            lines.append(f'- {row["state"]} Git journal `{row["id"]}` · {row["action"]} for {row["repo"]} at `{row["revision"]}`')
    for op in report["operations"]:
        lines.append(f'- {op["class"]} {op["target"]} · {op["status"]} · candidate `{op["candidate"]}`'
                     f' · previous `{op["previous"] or "unknown"}` · rollback {op["rollback"]}')
        evidence = op["evidence"] or {}
        if evidence:
            lines.append(f'  - Evidence — {json.dumps(evidence, ensure_ascii=False)}')
    for row in report["deployed"]:
        lines.append(f'- {row["target"]} · {"last confirmed" if row["last_known"] else "current state uncertain"}'
                     f' · revision `{row["revision"] or "unknown"}` at {utc(row["recorded"])}')
    if not report["operations"]:
        lines.append("- No deployment or real TEST operation was recorded.")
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
    if any(op["status"] in {"pending", "unknown", "needs_rollback"} for op in report["operations"]):
        lines.append("- Establish actual TEST state from domain evidence before any retry or rollback.")
    return "\n".join(lines) + "\n"
