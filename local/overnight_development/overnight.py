#!/usr/bin/env python3
"""UK AQ Overnight Development System operator and Oscar command interface."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
from uuid import uuid4

from overnight_codex import Codex, ProtocolError
from overnight_isolation import verify_isolation
from overnight_policy import (PolicyError, clean, keys, load_json, private_dir, rate_observation,
                              slug, text, validate_config, validate_manifest)
from overnight_runner import Runner
from overnight_state import Store, lock, render_report
from overnight_remote import Operations


def json_output(value):
    print(json.dumps(value, indent=2, ensure_ascii=True), flush=True)


def launcher(store, run_id, *, background, caffeinate):
    run = store.run(run_id)
    if run["stop_reason"]:
        raise PolicyError(f'Run is permanently stopped: {run["stop_reason"]}')
    if not background and not caffeinate:
        return Runner(store, run_id).execute()
    command = [sys.executable, str(Path(__file__).resolve()), "--root", str(store.root), "start", run_id]
    if caffeinate:
        command = ["/usr/bin/caffeinate", "-i", *command]
    if not background:
        return subprocess.call(command)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    output = store.root / run_id / f"{stamp}_launch_{uuid4().hex[:8]}.log"
    with output.open("xb") as log:
        proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                start_new_session=True)
    json_output({"run": run_id, "launcher_pid": proc.pid, "launch_log": str(output)})
    return 0


def oscar(store, run_id):
    """Attach a trusted bridge to this process's stdio. The bridge gets no operator verbs."""
    store.run(run_id)
    views = {"status", "tasks", "experiments", "evidence", "report"}
    controls = {"submit": {"task"}, "reprioritise": {"task", "priority"}, "steer": {"task", "message"},
                "pause": set(), "stop": set()}
    while line := sys.stdin.buffer.readline(32769):
        if len(line) > 32768 or not line.endswith(b"\n"):
            print('{"ok":false,"error":"Request exceeds the protocol limit"}', flush=True)
            return 1
        request_id = None
        try:
            payload = json.loads(line)
            keys(payload, ("method",), ("id", "params"))
            request_id = payload.get("id")
            if request_id is not None and type(request_id) not in {int, str}:
                request_id = None
                raise PolicyError("Invalid request ID")
            method = payload["method"]
            if not isinstance(method, str):
                raise PolicyError("Invalid request method")
            params = payload.get("params", {})
            if method in views:
                keys(params, ())
                result = view(store, run_id, method)
            elif method in controls:
                keys(params, controls[method])
                result = store.control(run_id, method, params["task"] if method == "submit" else params)
            else:
                raise PolicyError("Unsupported Oscar action")
            response = {"id": request_id, "ok": True, "result": result}
        except (PolicyError, ValueError, KeyError, TypeError, sqlite3.Error) as exc:
            response = {"id": request_id, "ok": False, "error": clean(str(exc), 250)}
        print(json.dumps(response, ensure_ascii=True), flush=True)
    return 0


def view(store, run_id, method):
    result = store.report(run_id)
    if method == "status":
        return {key: result[key] for key in ("id", "mode", "status", "phase", "deadline", "stop_reason",
                                             "invocation", "usage_mode", "usage_observed_at", "usage")}
    if method == "evidence":
        return {key: result[key] for key in ("evidence", "operations", "deployed", "git", "git_journal")}
    return result if method == "report" else result[method]


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", type=Path, default=Path.home() / ".local/state/uk-aq-overnight")
    commands = cli.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("prepare", help="authorise and persist a new run as the operator")
    prepare.add_argument("--config", required=True, type=Path)
    prepare.add_argument("--manifest", required=True, type=Path)
    for name in ("start", "resume"):
        sub = commands.add_parser(name, help=f"{name} a prepared run using its original scope")
        sub.add_argument("run")
        sub.add_argument("--background", action="store_true")
        sub.add_argument("--caffeinate", action="store_true")
    for name in ("status", "tasks", "experiments", "evidence", "report", "submit", "reprioritise", "steer",
                 "pause", "stop", "oscar", "reconcile", "reconcile-git"):
        sub = commands.add_parser(name)
        sub.add_argument("run")
        if name == "report":
            sub.add_argument("--json", action="store_true")
        elif name == "submit":
            sub.add_argument("task", type=Path)
        elif name == "reprioritise":
            sub.add_argument("task")
            sub.add_argument("priority", type=int)
        elif name == "steer":
            sub.add_argument("task")
            sub.add_argument("message")
        elif name == "reconcile-git":
            sub.add_argument("journal")
            sub.add_argument("--verified-no-effect", action="store_true", required=True)
            sub.add_argument("--evidence", required=True)
        elif name == "reconcile":
            sub.add_argument("operation")
            sub.add_argument("--evidence", required=True)
            sub.add_argument("--observed-revision")
            sub.add_argument("--result", choices=["confirmed", "rejected", "needs_rollback"], required=True)
    commands.add_parser("runs")
    commands.add_parser("boundary", help="run the offline macOS isolation probe")
    protocol = commands.add_parser("protocol", help="check private app-server and read account metadata without a model turn")
    protocol.add_argument("--config", required=True, type=Path)
    protocol.add_argument("--bucket")
    return cli


def reconcile(store, arguments):
    from overnight_policy import REVISION
    run = store.run(arguments.run)
    with lock(store.root / "controller.lock"), store.tx():
        op = store.one("SELECT * FROM operations WHERE run=? AND id=? AND status IN ('pending','unknown','needs_rollback')",
                       arguments.run, arguments.operation)
        if op is None:
            raise PolicyError("No unresolved operation matches this run")
        latest = store.one("SELECT id,class,candidate FROM operations WHERE resource=? ORDER BY started DESC LIMIT 1",
                           op["resource"])
        if latest["id"] != op["id"] and latest["class"] != "inspect":
            raise PolicyError("A newer operation controls this shared resource; reconcile it first")
        evidence = clean(text(arguments.evidence, "operator evidence", 3000), 3000)
        revision = arguments.observed_revision
        if op["class"] in {"deploy", "rollback", "inspect"}:
            if not revision or not REVISION.fullmatch(revision):
                raise PolicyError("Report the exact revision independently observed in TEST")
            if arguments.result == "needs_rollback" and (op["class"] != "deploy" or revision != op["candidate"] or not op["previous"]):
                raise PolicyError("Rollback needs the exact deployed candidate and a recorded previous revision")
            if arguments.result == "confirmed" and op["class"] == "deploy" and revision != op["candidate"]:
                raise PolicyError("The reported revision does not confirm this deployment candidate")
            if arguments.result == "confirmed" and op["class"] == "rollback":
                if not op["incident"] or revision != op["restores_revision"]:
                    raise PolicyError("The reported revision does not confirm the journalled rollback")
                if store.update("UPDATE operations SET status='rolled_back' WHERE id=? AND status='needs_rollback'",
                                op["incident"]) != 1:
                    raise PolicyError("The rollback incident no longer matches its journal")
            Operations(store, run, lambda: None).set_deployed(op, revision, op["id"], 1)
        elif arguments.result == "needs_rollback" or revision:
            raise PolicyError("Supply operation evidence. Only deployment state uses a revision or a rollback incident.")
        store.update("UPDATE operations SET status=?,finished=?,evidence=? WHERE id=?",
                     arguments.result, time.time(), json.dumps({"operator_evidence": evidence,
                     "revision": revision, "accepted": False}), op["id"])
        store.event(arguments.run, "reconciled", f'{arguments.operation} {arguments.result} from operator evidence')
    return {"operation": arguments.operation, "status": arguments.result, "revision": revision}


def reconcile_git(store, args):
    with lock(store.root / "controller.lock"), store.tx():
        row = store.one("SELECT id FROM git_journal WHERE run=? AND id=? AND state='pending' "
                        "AND action IN ('push','pr')", args.run, args.journal)
        if row is None:
            raise PolicyError("No pending push or pull request matches this run")
        evidence = clean(text(args.evidence, "provider evidence", 3000), 3000)
        store.update("UPDATE git_journal SET state='rejected',resolved=?,evidence=? WHERE id=?",
                     time.time(), evidence, args.journal)
        store.event(args.run, "git_reconciled", f"{args.journal} independently verified as having no effect")
    return {"journal": args.journal, "state": "rejected"}


def main():
    os.umask(0o077)
    args = parser().parse_args()
    try:
        root = private_dir(args.root)
        if sys.platform != "darwin":
            raise PolicyError("This controller requires macOS")
        if args.command == "boundary":
            json_output(verify_isolation(root))
            return 0
        if args.command == "protocol":
            config = validate_config(load_json(args.config), root)
            with lock(private_dir(Path(config["codex_home"])) / "overnight.lock"):
                with Codex(config, root, lambda: None) as codex:
                    result = {"codex": codex.version, "transport": "private stdio", "account": "chatgpt",
                              "connected_mcp": 0, "goals": "thread/goal/set" in codex.capabilities}
                    if args.bucket:
                        result["usage"] = rate_observation(codex.call("account/rateLimits/read", timeout=12),
                                                           slug(args.bucket), time.time())
                    json_output(result)
            return 0
        store = Store(root)
        if args.command == "prepare":
            config = validate_config(load_json(args.config), root)
            manifest = validate_manifest(load_json(args.manifest), config, root)
            run_id = store.prepare(config, manifest)
            json_output({"run": run_id, "scope_sha256": store.run(run_id)["scope_hash"],
                         "directory": str(root / run_id)})
        elif args.command == "runs":
            json_output(store.rows("SELECT id,status,deadline,stop_reason FROM runs ORDER BY created DESC LIMIT 100"))
        elif args.command in {"start", "resume"}:
            if args.command == "resume":
                store.control(args.run, "resume", {})
            return launcher(store, args.run, background=args.background, caffeinate=args.caffeinate)
        elif args.command == "oscar":
            return oscar(store, args.run)
        elif args.command == "reconcile":
            json_output(reconcile(store, args))
        elif args.command == "reconcile-git":
            json_output(reconcile_git(store, args))
        elif args.command in {"status", "tasks", "experiments", "evidence", "report"}:
            result = view(store, args.run, args.command)
            if args.command == "report" and not args.json:
                print(render_report(result), end="")
            else:
                json_output(result)
        else:
            data = load_json(args.task, 32768) if args.command == "submit" else vars(args)
            json_output(store.control(args.run, args.command, data))
    except (PolicyError, ProtocolError, TypeError, KeyError, OSError, ValueError, sqlite3.Error) as exc:
        print(f"Overnight controller error: {clean(exc, 500)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
