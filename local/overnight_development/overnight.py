#!/usr/bin/env python3
"""UK AQ Overnight Development System operator and Oscar command interface."""
import argparse
from datetime import datetime
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from uuid import uuid4

from overnight_codex import Codex, ProtocolError, protocol_label
from overnight_checkout import direct_diff, direct_report
from overnight_isolation import verify_isolation
from overnight_policy import (LONDON, PolicyError, clean, integer, keys, load_json, private_dir, rate_observation,
                              slug, start_epoch, text, validate_config, validate_manifest)
from overnight_runner import Runner
from overnight_proposals import propose, summary as proposal_summary
from overnight_preparation import (
    Operator, approve_proposal, bind_launched, bind_oscar, capability_review, confirm_local_operation, launch_run, objective_page, preflight,
    prepare_run, read_object, require_daytime_launch,
    reviewed_objectives,
)
from overnight_state import Store, lock, render_report, unique_fields
from overnight_remote import Operations
from overnight_usage import aggregate_usage, record_operator_usage, usage_report
from overnight_toolbox import OPERATIONS as TOOLBOX_OPERATIONS, Toolbox
from overnight_review import Approval, METHODS as REVIEW_METHODS, receipt as review_receipt, request_review
from overnight_installation import profile_for
from overnight_registration import (apply as apply_registration, init as init_registration, refresh as refresh_registration,
                                    review as review_registration, rollback as rollback_registration,
                                    status as registration_status)


def json_output(value):
    print(json.dumps(value, indent=2, ensure_ascii=True), flush=True)


def reset_countdown(observed_epoch, reset_epoch, *, include_days=False):
    if (isinstance(observed_epoch, bool) or not isinstance(observed_epoch, (int, float)) or
            not math.isfinite(observed_epoch) or isinstance(reset_epoch, bool) or
            not isinstance(reset_epoch, (int, float)) or not math.isfinite(reset_epoch)):
        return None
    seconds = reset_epoch - observed_epoch
    if seconds <= 0:
        return "reset due"
    if seconds < 60:
        return "<1m"
    minutes = int(seconds // 60)
    if include_days:
        days, hours = divmod(minutes // 60, 24)
        return f"{days}d {hours}h {minutes % 60:02d}m"
    return f"{minutes // 60}h {minutes % 60:02d}m"


def print_codex_usage(observation):
    print("Source: ordinary local signed-in Codex account")
    if observation is None:
        print("Live observation: unavailable (Codex allowance metadata is incomplete)")
        print("5-hour: unavailable (reset unknown)")
        print("Weekly: unavailable (reset unknown)")
        return 1
    observed = datetime.fromtimestamp(observation["observed_epoch"], LONDON)
    print(f"Live observation: {observed:%a %d %b %Y, %H:%M:%S %Z}")
    complete = True
    for name, label in (("five_hour", "5-hour"), ("weekly", "Weekly")):
        window = (observation or {}).get(name)
        if window is None:
            print(f"{label}: unavailable (reset unknown)")
            complete = False
            continue
        remaining = f'{window["remaining"]:.2f}'.rstrip("0").rstrip(".")
        countdown = reset_countdown(observation.get("observed_epoch"), window.get("reset_epoch"),
                                    include_days=(name == "weekly"))
        if countdown is None:
            print(f"{label}: unavailable (reset unknown)")
            complete = False
            continue
        reset = datetime.fromtimestamp(window["reset_epoch"], LONDON)
        suffix = "reset due" if countdown == "reset due" else f"resets in {countdown}"
        print(f"{label}: {remaining}% remaining | resets {reset:%a %d %b %Y, %H:%M:%S %Z} | {suffix}")
    return 0 if complete else 1


def launcher(store, run_id, *, background, caffeinate, resume=False):
    run = store.run(run_id)
    require_daytime_launch(store, run)
    if run["stop_reason"]:
        raise PolicyError(f'Run is permanently stopped: {run["stop_reason"]}')
    if run["manifest"].get("exhaustion_policy") and not store.one(
            "SELECT 1 FROM events WHERE run=? AND kind='proposal_initial_launch'", run_id):
        raise PolicyError("Use exact launch-run to start a manager-reviewed proposal")
    from overnight_queue import enqueue_run, execution_capacity, request_overnight, TERMINAL, queue_status
    execution_capacity(store)
    if run["manifest"]["mode"] == "overnight":
        result = request_overnight(store, run_id)
        if background:
            json_output(result)
            return 0
        while True:
            current = store.run(run_id)
            mode = store.one("SELECT mode,run FROM controller_mode WHERE singleton=1")
            settled = store.one("SELECT message FROM events WHERE run=? AND kind='overnight_program_settled' "
                                "ORDER BY id DESC LIMIT 1", run_id)
            if ((settled and mode and mode["run"] != run_id) or current["status"] == "interrupted"):
                json_output({"run": run_id, "status": current["status"], "mode": mode["mode"] if mode else None,
                             "settlement": json.loads(settled["message"]) if settled else None})
                return 0 if current["status"] == "completed" else 75
            if current["paused"]:
                return 75
            time.sleep(2)
    result = enqueue_run(store, run_id, resume=resume)
    if background:
        json_output(result)
        return 0
    # The installed Pro dispatcher is the sole executor. Foreground CLI waits
    # on durable state; its termination does not cancel the queued work.
    while result["status"] not in TERMINAL:
        if result["waiting_reason"] == "run_paused":
            return 75
        time.sleep(2)
        result = queue_status(store, run_id)
    json_output(result)
    return 0 if result["status"] == "completed" else 75


def spawn_background(store, run_id, *, caffeinate):
    """Compatibility entry point: submission is durable and the dispatcher launches work."""
    from overnight_queue import enqueue_run, request_overnight
    return (request_overnight(store, run_id) if store.run(run_id)["manifest"]["mode"] == "overnight"
            else enqueue_run(store, run_id))


def oscar(store, run_id=None, *, config=None, catalogue=None, operator=None, remote=False,
          management_until=None, management_from=None):
    """Attach a trusted bridge to this process's stdio. The bridge gets no operator verbs."""
    if run_id and store.run(run_id)["manifest"].get("development_profile") == "daytime":
        raise PolicyError("Direct daytime jobs use the independent local manager interface")
    views = {"status", "tasks", "experiments", "evidence", "report"}
    controls = {"submit": {"task"}, "reprioritise": {"task", "priority"}, "steer": {"task", "message"},
                "pause": set(), "stop": set(), "complete": {"wait_id"}}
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
            if not run_id:
                if operator is not None and (not operator.oscar or not operator.oscar["enable_proposals"]):
                    raise PolicyError("Oscar proposal preparation is disabled")
                if operator is not None and method == "objectives":
                    keys(params, (), ("page",))
                    page = integer(params.get("page", 1), 1, 9, "objective page")
                    result = objective_page(operator.catalogue(), page)
                    result["historical_findings"] = {name: entry["repositories"]
                                                     for name, entry in operator.history.items()}
                elif operator is not None and method == "prepare_run":
                    keys(params, ("request",))
                    if params["request"].get("profile") == "daytime":
                        raise PolicyError("Daytime proposals use the local manager interface")
                    result = prepare_run(store, operator, params["request"])
                elif operator is not None and method == "preflight":
                    keys(params, ("id",))
                    ident = slug(params["id"])
                    if proposal_summary(store, ident).get("development_profile") == "daytime":
                        raise PolicyError("Daytime proposals use the local manager interface")
                    result = preflight(store, ident)
                elif operator is None and method == "propose":
                    keys(params, ("request",))
                    result = propose(store, config, catalogue, params["request"])
                elif method == "proposal":
                    keys(params, ("id",))
                    result = proposal_summary(store, slug(params["id"]))
                    if result.get("development_profile") == "daytime":
                        raise PolicyError("Daytime proposals use the local manager interface")
                else:
                    raise PolicyError("Unsupported Oscar proposal action")
            elif method == "previous_findings":
                keys(params, (), ("page",))
                page = integer(params.get("page", 1), 1, 1000, "findings page")
                experiments = view(store, run_id, "experiments")
                offset = (page - 1) * 12
                end = max(0, len(experiments) - offset)
                result = {"run": run_id, "experiments": list(reversed(experiments[max(0, end - 12):end])),
                          "next_page": page + 1 if end > 12 else None, "total": len(experiments)}
            elif method == "management":
                keys(params, (), ("page",))
                result = store.management(store.run(run_id), integer(params.get("page", 1), 1, 12, "template page"))
            elif method == "steering":
                keys(params, ("receipt",))
                receipt = integer(params["receipt"], 1, 2**53 - 1, "steering receipt")
                result = store.steering_receipts(run_id, receipt)
            elif method in views:
                keys(params, ())
                result = view(store, run_id, method)
            elif method in controls:
                keys(params, controls[method])
                result = store.control(run_id, method, params["task"] if method == "submit" else params,
                                       source="oscar" if remote else "operator", grant=management_until,
                                       active_from=management_from)
            else:
                raise PolicyError("Unsupported Oscar action")
            response = {"id": request_id, "ok": True, "result": result}
        except (PolicyError, ValueError, KeyError, TypeError, OSError, RecursionError, sqlite3.Error) as exc:
            response = {"id": request_id, "ok": False, "error": clean(str(exc), 250)}
        print(json.dumps(response, ensure_ascii=True), flush=True)
    return 0


def oscar_review(args):
    """One bounded request against the same local approval pinned by the MCP adapter."""
    request_id = None
    method = None
    result = None
    try:
        line = sys.stdin.buffer.readline(32769)
        if len(line) > 32768 or not line.endswith(b"\n"):
            raise PolicyError("Invalid candidate review request")
        payload = json.loads(line, object_pairs_hook=unique_fields)
        keys(payload, ("id", "method", "params"))
        if type(payload["id"]) is not int or payload["id"] != 1 or payload["method"] not in REVIEW_METHODS:
            raise PolicyError("Invalid candidate review request")
        request_id, method = payload["id"], payload["method"]
        approval = Approval.load(args.approval)
        if approval.digest != args.approval_sha256:
            raise PolicyError("The local candidate review approval changed. Reconnect after operator review.")
        result = request_review(approval, method, payload["params"])
        response = {"id": request_id, "ok": True, "result": result}
    except PolicyError as exc:
        response = {"id": request_id, "ok": False, "error": str(exc)}
    except (ValueError, OSError, TypeError, KeyError, RecursionError):
        response = {"id": request_id, "ok": False, "error": "Candidate review approval or request is unavailable"}
    if method is not None:
        review_receipt(method, result)
    print(json.dumps(response, ensure_ascii=True), flush=True)
    return 0


def view(store, run_id, method):
    result = store.report(run_id)
    if method == "status":
        return {key: result[key] for key in ("id", "mode", "status", "phase", "deadline", "stop_reason",
                                             "invocation", "invocation_started_at", "invocation_finished_at",
                                             "invocation_duration_seconds", "invocation_timing", "start_at", "waiting_reason",
                                             "usage_mode", "usage_observed_at", "usage", "management")}
    if method == "evidence":
        return {key: result[key] for key in ("evidence", "broker_diagnostics", "operations", "deployed", "git", "git_journal")}
    return result if method == "report" else result[method]


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", type=Path, default=Path.home() / ".local/state/uk-aq-overnight")
    cli.add_argument("--operator", type=Path, default=Path.home() / ".config/uk-aq-overnight/operator.json",
                     help="private persistent configuration for the preparation workflow")
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("objectives", help="list reusable reviewed objective templates")
    commands.add_parser("oscar-prepare", help="restricted Oscar preparation JSON-lines interface")
    inventory = commands.add_parser("retained-candidates", help="list locally approved retained TEST candidates")
    inventory.add_argument("--approval", required=True, type=Path)
    inventory.add_argument("--page", type=int, default=1)
    diff = commands.add_parser("candidate-diff", help="read the exact diff of a locally approved TEST candidate")
    diff.add_argument("--approval", required=True, type=Path)
    diff.add_argument("candidate_id")
    diff.add_argument("--file-page", type=int, default=1)
    diff.add_argument("--hunk-page", type=int, default=1)
    review = commands.add_parser("oscar-review", help="restricted Oscar candidate review JSON-lines interface")
    review.add_argument("--approval", required=True, type=Path)
    review.add_argument("--approval-sha256", required=True)
    prep = commands.add_parser("prepare-run", help="preflight and save an inert run request")
    prep.add_argument("request", type=Path)
    for name in ("preflight", "capability-review", "launch-run", "bind-oscar"):
        sub = commands.add_parser(name)
        sub.add_argument("id")
        if name in {"launch-run", "bind-oscar"}:
            sub.add_argument("--sha256", required=True)
        if name == "launch-run":
            sub.add_argument("--caffeinate", action="store_true")
    bootstrap = commands.add_parser("stage-oscar", help="write the initial read-only Oscar settings")
    bootstrap.add_argument("run", nargs="?")
    prepare = commands.add_parser("prepare", help="authorise and persist a new run as the operator")
    prepare.add_argument("--config", required=True, type=Path)
    prepare.add_argument("--manifest", required=True, type=Path)
    for command in ("propose", "oscar-propose"):
        draft = commands.add_parser(command)
        draft.add_argument("--config", required=True, type=Path)
        draft.add_argument("--catalogue", required=True, type=Path)
        if command == "propose":
            draft.add_argument("--request", required=True, type=Path)
    proposal = commands.add_parser("proposal")
    proposal.add_argument("id")
    approval = commands.add_parser("authorise")
    approval.add_argument("id")
    approval.add_argument("--sha256", required=True)
    approval.add_argument("--capability-evidence", type=Path)
    for name in ("start", "resume"):
        sub = commands.add_parser(name, help=f"{name} a prepared run using its original scope")
        sub.add_argument("run")
        sub.add_argument("--background", action="store_true")
        sub.add_argument("--caffeinate", action="store_true")
    for name in ("status", "tasks", "experiments", "evidence", "report", "submit", "reprioritise", "steer",
                 "pause", "stop", "complete", "management", "steering", "oscar", "reconcile", "reconcile-git"):
        sub = commands.add_parser(name)
        sub.add_argument("run")
        if name == "report":
            sub.add_argument("--json", action="store_true")
        elif name == "evidence":
            detail = sub.add_mutually_exclusive_group()
            detail.add_argument("--before", type=int, help="show broker diagnostics before this evidence ID")
            detail.add_argument("--findings", nargs=2, metavar=("TASK", "EXPERIMENT"),
                                help="show full stored redacted findings for one experiment")
        elif name == "oscar":
            sub.add_argument("--remote", action="store_true", help=argparse.SUPPRESS)
            sub.add_argument("--management-until", type=start_epoch, help=argparse.SUPPRESS)
            sub.add_argument("--management-from", type=start_epoch, help=argparse.SUPPRESS)
        elif name == "management":
            sub.add_argument("--page", type=int, default=1)
        elif name == "steering":
            sub.add_argument("receipt", type=int)
        elif name == "complete":
            sub.add_argument("wait_id", type=int)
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
            result = sub.add_mutually_exclusive_group(required=True)
            result.add_argument("--verified-no-effect", action="store_true")
            result.add_argument("--confirmed-revision")
            sub.add_argument("--evidence", required=True)
        elif name == "reconcile":
            sub.add_argument("operation")
            sub.add_argument("--evidence", required=True)
            sub.add_argument("--observed-revision")
            sub.add_argument("--result", choices=["confirmed", "rejected", "needs_rollback"], required=True)
    for action in ("ensure", "status", "prepare", "verify"):
        archive = commands.add_parser(f"archive-{action}", aliases=[f"archive_{action}"])
        archive.set_defaults(command=f"archive-{action}")
        archive.add_argument("repository")
        archive.add_argument("files", nargs="+")
        if action != "ensure":
            archive.add_argument("--page", type=int, choices=range(1,5), default=1)
        if action == "prepare":
            archive.add_argument("--expected", type=Path, help="JSON object of operator-reviewed pre-change digests")

    for name, description in TOOLBOX_OPERATIONS.items():
        if name.startswith("archive_"):
            continue
        command = commands.add_parser(name.replace("_", "-"), help=description)
        command.add_argument("--request", type=Path, help="JSON request with the local MCP tool fields")
    for name in ("daytime-report", "daytime-diff", "usage", "usage-record"):
        command = commands.add_parser(name)
        command.add_argument("run")
        if name == "daytime-diff":
            command.add_argument("path")
            command.add_argument("--page", type=int, default=1)
        elif name == "usage-record":
            command.add_argument("record", type=Path)
    window = commands.add_parser("usage-window")
    window.add_argument("period", choices=("day", "week"))
    window.add_argument("date")
    window.add_argument("--run")
    commands.add_parser("runs")
    queue_list = commands.add_parser("queue-list", help="inspect the persistent daytime task queue")
    queue_list.add_argument("--page", type=int, default=1)
    queue_status = commands.add_parser("queue-status", help="inspect one persistent queue task")
    queue_status.add_argument("task")
    queue_cancel = commands.add_parser("queue-cancel", help="safely stop or cancel one queued task")
    queue_cancel.add_argument("task")
    queue_priority = commands.add_parser("queue-reprioritise", help="change priority of one queued task")
    queue_priority.add_argument("task")
    queue_priority.add_argument("priority", type=int)
    recovery = commands.add_parser("queue-recover", help="preserve uncertain invocations for operator reconciliation")
    recovery.add_argument("--settled", help="exact interrupted task whose child/operations have been independently settled")
    commands.add_parser("queue-dispatch", help="run the sole Pro-local persistent queue dispatcher")
    commands.add_parser("documentation-policy-review", help="review exact documentation standing authority")
    docs_activate = commands.add_parser("documentation-policy-activate", help="locally confirm exact documentation authority")
    docs_activate.add_argument("--sha256", required=True)
    commands.add_parser("documentation-policy-disable", help="revoke new documentation admissions")
    docs_remote = commands.add_parser("oscar-documentation", help="restricted documentation-only JSON-lines interface")
    docs_remote.add_argument("--binding", required=True)

    commands.add_parser("daytime-policy-review", help="review persistent daytime capability and standing policy")
    commands.add_parser("daytime-policy-status", help="inspect private standing daytime admission mode")
    policy_activate = commands.add_parser("daytime-policy-activate", help="operator-confirm exact bounded policy")
    policy_activate.add_argument("--sha256", required=True)
    commands.add_parser("daytime-policy-disable", help="operator-disable automatic daytime admission")
    init_reg = commands.add_parser("registration-init", help="create new private machine registration settings")
    init_reg.add_argument("--local", required=True, type=Path)
    init_reg.add_argument("--policy", required=True, type=Path)
    init_reg.add_argument("--operator-catalogue", required=True, type=Path)
    for action in ("status", "review", "refresh", "apply"):
        registration = commands.add_parser(f"registration-{action}", help=f"{action} the local reviewed repository catalogue")
        registration.add_argument("--local", required=True, type=Path)
        registration.add_argument("--policy", required=True, type=Path)
        if action != "apply":
            registration.add_argument("--repository")
            registration.add_argument("--inventory", action="store_true")
        if action in {"review", "refresh", "apply"}:
            registration.add_argument("--review", required=True, type=Path)
        if action == "apply":
            registration.add_argument("--sha256", required=True)
    rollback_reg = commands.add_parser("registration-rollback", help="restore an exact private catalogue backup")
    rollback_reg.add_argument("--local", required=True, type=Path)
    rollback_reg.add_argument("--backup", required=True)
    rollback_reg.add_argument("--backup-sha256", required=True)
    rollback_reg.add_argument("--catalogue-sha256", required=True)
    commands.add_parser("boundary", help="run the offline macOS isolation probe")
    commands.add_parser("codex-usage", help="read this Mac's ordinary signed-in Codex allowance")
    protocol = commands.add_parser("protocol", help="check private app-server and read account metadata without a model turn")
    protocol.add_argument("--config", required=True, type=Path)
    protocol.add_argument("--bucket")
    protocol.add_argument("--models", action="store_true", help="Show screened installed model capabilities")
    login = protocol.add_mutually_exclusive_group()
    login.add_argument("--login-if-missing", action="store_true")
    login.add_argument("--reauthenticate", action="store_true")
    return cli


def reconcile(store, arguments):
    from overnight_policy import REVISION
    run = store.run(arguments.run)
    with lock(store.root / "controller.lock"), store.tx():
        op = store.one("SELECT * FROM operations WHERE run=? AND id=? AND class!='evidence' AND status IN ('pending','unknown','needs_rollback')",
                       arguments.run, arguments.operation)
        if op is None:
            raise PolicyError("No unresolved operation matches this run")
        latest = store.one("SELECT id FROM operations WHERE resource=? AND started>? AND "
                           "(class IN ('deploy','rollback') OR status IN ('pending','unknown','needs_rollback')) "
                           "ORDER BY started DESC LIMIT 1", op["resource"], op["started"])
        if latest:
            raise PolicyError("A newer deployment or unresolved operation controls this resource; reconcile it first")
        evidence = clean(text(arguments.evidence, "operator evidence", 3000), 3000)
        revision = arguments.observed_revision
        if op["class"] in {"deploy", "rollback", "inspect"}:
            if not revision or not REVISION.fullmatch(revision):
                raise PolicyError("Report the exact revision independently observed in TEST")
            if arguments.result == "needs_rollback" and (op["class"] != "deploy" or revision != op["candidate"] or not op["previous"]
                                                         or op["previous"] == op["candidate"]):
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
        elif arguments.result == "needs_rollback":
            raise PolicyError("Record the incident against the deployment that would be restored")
        elif arguments.result == "confirmed" and revision != op["candidate"]:
            raise PolicyError("Candidate-specific reconciliation requires the exact observed candidate revision")
        elif revision is not None and revision != op["candidate"]:
            raise PolicyError("Reconciliation evidence refers to a different candidate")
        store.update("UPDATE operations SET status=?,finished=?,evidence=? WHERE id=?",
                     arguments.result, time.time(), json.dumps({"operator_evidence": evidence,
                     "revision": revision, "accepted": False}), op["id"])
        store.event(arguments.run, "reconciled", f'{arguments.operation} {arguments.result} from operator evidence')
    return {"operation": arguments.operation, "status": arguments.result, "revision": revision}


def reconcile_git(store, args):
    with lock(store.root / "controller.lock"), store.tx():
        row = store.one("SELECT id,repo,action,revision FROM git_journal WHERE run=? AND id=? AND state='pending'",
                        args.run, args.journal)
        if not row:
            raise PolicyError("No pending Git operation matches this run")
        if args.verified_no_effect and row["action"] in {"push", "pr"}:
            status = "rejected"
        elif args.confirmed_revision and row["action"] == "revert_publish" and row["revision"] == args.confirmed_revision:
            status = "confirmed"
            store.update("UPDATE git_state SET pushed=? WHERE run=? AND repo=?", row["revision"], args.run, row["repo"])
        else:
            raise PolicyError("Evidence does not resolve this journal type or exact revision")
        evidence = clean(text(args.evidence, "provider evidence", 3000), 3000)
        store.update("UPDATE git_journal SET state=?,resolved=?,evidence=? WHERE id=?",
                     status, time.time(), evidence, args.journal)
        store.event(args.run, "git_reconciled", f"{args.journal} reconciled from operator evidence as {status}")
    return {"journal": args.journal, "state": status}


def main():
    os.umask(0o077)
    args = parser().parse_args()
    try:
        if sys.platform != "darwin":
            raise PolicyError("This controller requires macOS")
        installed_profile = profile_for(__file__)
        if installed_profile == "toolbox-client" and args.command != "codex-usage" and args.command.replace("-", "_") not in TOOLBOX_OPERATIONS and not args.command.startswith("registration-"):
            raise PolicyError("This toolbox/client installation has no executor or run-management authority")
        if args.command == "registration-init":
            json_output(init_registration(args.local, args.policy, args.operator_catalogue))
            return 0
        if args.command.startswith("registration-"):
            action = args.command.removeprefix("registration-")
            registration_state = private_dir(args.root)
            if action == "status":
                result = registration_status(args.local, args.policy, registration_state,
                                             args.repository, inventory=args.inventory)
            elif action == "review":
                observed = registration_status(args.local, args.policy, registration_state,
                                               args.repository, inventory=args.inventory or not args.repository)
                result = (review_registration(args.local, args.policy, registration_state, args.review)
                          if any(row.get("review_required") for row in observed["repositories"]) else
                          {**observed, "proposal": "not_required"})
            elif action == "refresh":
                observed = registration_status(args.local, args.policy, registration_state,
                                               args.repository, inventory=args.inventory or not args.repository)
                result = (refresh_registration(args.local, args.policy, registration_state, args.review)
                          if any(row.get("review_required") for row in observed["repositories"]) else
                          {**observed, "proposal": "not_required"})
            elif action == "apply":
                result = apply_registration(args.local, args.policy, registration_state, args.review, args.sha256)
            else:
                result = rollback_registration(args.local, registration_state, args.backup,
                                               args.backup_sha256, args.catalogue_sha256)
            json_output(result)
            return 0
        if args.command == "oscar-review":
            return oscar_review(args)
        if args.command in {"retained-candidates", "candidate-diff"}:
            method = args.command.replace("-", "_")
            params = ({"page": args.page} if method == "retained_candidates" else
                      {"candidate_id": args.candidate_id, "file_page": args.file_page, "hunk_page": args.hunk_page})
            result = None
            try:
                result = request_review(Approval.load(args.approval), method, params)
            finally:
                review_receipt(method, result)
            json_output(result)
            return 0
        if args.command == "codex-usage":
            from overnight_local_account import local_codex_usage, LocalAccountUnavailable
            try:
                return print_codex_usage(local_codex_usage())
            except LocalAccountUnavailable as exc:
                print("Source: ordinary local signed-in Codex account")
                print(f"Live observation: unavailable ({exc})")
                print("5-hour: unavailable (reset unknown)")
                print("Weekly: unavailable (reset unknown)")
                return 1
        root = private_dir(args.root)
        if args.command == "boundary":
            json_output(verify_isolation(root))
            return 0
        if args.command == "protocol":
            config = validate_config(load_json(args.config), root)
            if (args.login_if_missing or args.reauthenticate) and "codex_account_sha256" not in config:
                raise PolicyError("Configure the dedicated ChatGPT account pin before interactive login")
            from overnight_queue import _slot_path
            if "codex_account_sha256" not in config:
                raise PolicyError("Use the dedicated pinned account for controller protocol checks")
            protocol_store = Store(root)
            with lock(_slot_path(protocol_store)), lock(private_dir(Path(config["codex_home"])) / "overnight.lock"):
                if protocol_store.one("SELECT 1 FROM execution_reservations LIMIT 1"):
                    raise PolicyError("Reconcile outstanding execution ownership before account preflight")
                with Codex(config, root, lambda: None, login_if_missing=args.login_if_missing,
                           reauthenticate=args.reauthenticate) as codex:
                    result = {"codex": codex.version, "transport": "private stdio", "account": "chatgpt",
                              "connected_mcp": 0, "goals": "thread/goal/set" in codex.capabilities}
                    if args.models:
                        result["models"] = [
                            {"model": protocol_label(item.get("model")), "efforts": sorted(codex.supported_efforts(item)),
                             "advertised_tiers": [protocol_label(tier.get("id")) for tier in item.get("serviceTiers", [])
                                                  if isinstance(tier, dict) and protocol_label(tier.get("id"))]}
                            for item in codex.model_catalogue() if item.get("hidden") is False
                            and protocol_label(item.get("model"))][:100]
                    if args.bucket:
                        result["usage"] = rate_observation(codex.call("account/rateLimits/read", timeout=12),
                                                           slug(args.bucket), time.time())
                    json_output(result)
            return 0
        store = Store(root)
        if args.command.startswith("queue-"):
            from overnight_queue import cancel, queue_list, queue_status, recover, reprioritize
            if args.command == "queue-list":
                result = queue_list(store, page=args.page)
            elif args.command == "queue-status":
                result = queue_status(store, args.task)
            elif args.command == "queue-cancel":
                result = cancel(store, args.task)
            elif args.command == "queue-reprioritise":
                result = reprioritize(store, args.task, args.priority)
            elif args.command == "queue-dispatch":
                from overnight_queue import dispatch
                if profile_for(__file__) == "toolbox-client":
                    raise PolicyError("Only the Pro controller can dispatch tasks")
                def execute(run_id):
                    run = store.run(run_id)
                    if "documentation" in run["manifest"]:
                        from overnight_documentation import DocumentationRunner
                        runner = DocumentationRunner(store, run_id)
                    else:
                        runner = Runner(store, run_id)
                    runner.execute()
                    return ("dispatcher_shutdown" if runner.shutdown else
                            "retry" if runner.queue_wait else None)
                dispatch(store, execute)
                return 0
            else:
                if args.settled:
                    confirm_local_operation("Confirm child app-server exit and pending operation settlement", args.settled,
                                            store.run(args.settled)["scope_hash"])
                result = recover(store, settled=args.settled)
            json_output(result)
        elif args.command.startswith("documentation-policy-"):
            from overnight_documentation import activate, disable, review
            operator = Operator(args.operator)
            if args.command == "documentation-policy-review":
                json_output(review(store, operator))
            elif args.command == "documentation-policy-activate":
                json_output(activate(store, operator, args.sha256))
            else:
                json_output(disable(store))
        elif args.command == "oscar-documentation":
            from overnight_documentation import METHODS, request as documentation_request
            operator = Operator(args.operator)
            if not operator.oscar or operator.oscar.get("documentation_binding") != args.binding:
                raise PolicyError("Documentation adapter binding unavailable")
            # The private configuration is a binding-level audience assertion, not individual caller identity.
            settings = read_object(Path(operator.oscar["settings"]), limit=8192)
            if settings.get("documentation_binding") != args.binding or settings.get("state") != str(store.root):
                raise PolicyError("Documentation adapter binding changed")
            while line := sys.stdin.buffer.readline(32769):
                if len(line) > 32768 or not line.endswith(b"\n"):
                    return 1
                ident = None
                try:
                    payload = json.loads(line, object_pairs_hook=unique_fields)
                    keys(payload, ("id", "method", "params"))
                    ident = payload["id"]
                    if type(ident) is not int or payload["method"] not in METHODS:
                        raise PolicyError("Unsupported documentation-only method")
                    answer = documentation_request(store, operator, args.binding, payload["method"], payload["params"])
                    print(json.dumps({"id": ident, "ok": True, "result": answer}, ensure_ascii=True), flush=True)
                except (PolicyError, ValueError, KeyError, TypeError, OSError, sqlite3.Error) as error:
                    from overnight_toolbox_source import Drift
                    message = str(error) if isinstance(error, Drift) and re.fullmatch(
                        r"Requested System Docs revision [0-9a-f]{40} is stale; current committed HEAD is [0-9a-f]{40}\. Prepare again\.",
                        str(error)) else "Documentation request unavailable or outside reviewed authority"
                    print(json.dumps({"id": ident, "ok": False, "error": message}), flush=True)
            return 0
        elif args.command.startswith("daytime-policy-"):
            from overnight_daytime_policy import activate, disable, policy_review, status
            operator = Operator(args.operator)
            if args.command == "daytime-policy-status":
                json_output(status(store, operator))
            elif args.command == "daytime-policy-review":
                json_output(policy_review(store, operator))
            elif args.command == "daytime-policy-activate":
                json_output(activate(store, operator, args.sha256))
            else:
                json_output(disable(store))
        elif args.command == "objectives":
            json_output(reviewed_objectives(Operator(args.operator).catalogue()))
        elif args.command == "oscar-prepare":
            return oscar(store, operator=Operator(args.operator))
        elif args.command == "prepare-run":
            json_output(prepare_run(store, Operator(args.operator), read_object(args.request, private=False, limit=32768)))
        elif args.command.startswith("archive-"):
            expected_file = getattr(args, "expected", None)
            expected = read_object(expected_file, private=False, limit=16_384) if expected_file else None
            result = Toolbox(store, Operator(args.operator)).call(args.command.replace("-", "_"), {
                "repository": args.repository, "files": args.files, "expected": expected,
                "page": getattr(args, "page", 1)})
            json_output(result)
            if args.command == "archive-ensure":
                return int(result["status"] != "done")
            failed = {"blocked", "uncertain"}
            if args.command == "archive-verify":
                failed.add("missing")
            return int(result["status"] in {"blocked", "busy", "stale", "unavailable", "truncated"} or
                       any(result.get("counts", {}).get(state, 0) for state in failed))
        elif args.command.replace("-", "_") in TOOLBOX_OPERATIONS:
            from overnight_toolbox_args import validate_request
            name = args.command.replace("-", "_")
            params = read_object(args.request, private=False, limit=32768) if args.request else {}
            result = Toolbox(store, Operator(args.operator)).call(name, validate_request(name, params))
            json_output(result)
            return int(result["status"] in {"blocked", "busy", "stale", "unavailable"})
        elif args.command == "daytime-report":
            json_output({"implementation": view(store, args.run, "report"), "working_tree": direct_report(store, args.run)})
        elif args.command == "daytime-diff":
            json_output(direct_diff(store, args.run, args.path, args.page))
        elif args.command == "usage":
            json_output(usage_report(store, args.run))
        elif args.command == "usage-record":
            json_output(record_operator_usage(store, args.run, read_object(args.record, private=False, limit=8192)))
        elif args.command == "usage-window":
            json_output(aggregate_usage(store, args.period, args.date, run_id=args.run))
        elif args.command == "preflight":
            json_output(preflight(store, args.id))
        elif args.command == "capability-review":
            json_output(capability_review(store, args.id))
        elif args.command == "launch-run":
            json_output(launch_run(store, Operator(args.operator), args.id, args.sha256, spawn_background,
                                   caffeinate=args.caffeinate))
        elif args.command == "bind-oscar":
            json_output(bind_launched(store, Operator(args.operator), args.id, args.sha256))
        elif args.command == "stage-oscar":
            json_output({"oscar_binding": bind_oscar(store, Operator(args.operator), args.run, activate=False)})
        elif args.command == "prepare":
            config = validate_config(load_json(args.config), root)
            manifest = validate_manifest(load_json(args.manifest), config, root)
            if any(op["class"] == "evidence" for op in manifest["operations"].values()):
                raise PolicyError("Evidence capabilities require exact proposal authorisation")
            if manifest["mode"] == "overnight":
                from overnight_toolbox_source import capture_docs_authority, registered_docs_git
                catalogue = Operator(args.operator).catalogue() if args.operator.is_file() else {}
                reader = registered_docs_git(catalogue, config, store.root)
                authority = capture_docs_authority(reader, manifest["docs_revision"])
                if manifest.get("docs_authority", authority) != authority:
                    raise PolicyError("Raw overnight manifest authority differs from the registered committed checkout")
                if config["docs_checkout"] != authority["root"]:
                    raise PolicyError("Raw overnight preparation requires the registered System Docs checkout path")
                manifest["docs_authority"] = authority
            run_id = store.prepare(config, manifest)
            json_output({"run": run_id, "scope_sha256": store.run(run_id)["scope_hash"],
                         "directory": str(root / run_id)})
        elif args.command in {"propose", "oscar-propose"}:
            config = load_json(args.config)
            catalogue = load_json(args.catalogue)
            if args.command == "oscar-propose":
                return oscar(store, config=config, catalogue=catalogue)
            json_output(propose(store, config, catalogue, load_json(args.request)))
        elif args.command == "proposal":
            json_output(proposal_summary(store, args.id))
        elif args.command == "authorise":
            json_output(approve_proposal(store, args.id, args.sha256, args.capability_evidence))
        elif args.command == "runs":
            json_output(store.rows("SELECT id,status,deadline,stop_reason,json_extract(manifest,'$.start_at') AS start_at,"
                                   "CASE WHEN status='scheduled' THEN phase END AS waiting_reason "
                                   "FROM runs ORDER BY created DESC LIMIT 100"))
        elif args.command in {"start", "resume"}:
            if args.command == "resume":
                run = store.run(args.run)
                if run["manifest"].get("development_profile") == "daytime":
                    require_daytime_launch(store, run)
                    confirm_local_operation("Resume approved daytime TEST run", args.run, run["scope_hash"])
                store.control(args.run, "resume", {})
            return launcher(store, args.run, background=args.background, caffeinate=args.caffeinate,
                            resume=False)
        elif args.command == "oscar":
            return oscar(store, args.run, remote=args.remote, management_until=args.management_until,
                         management_from=args.management_from)
        elif args.command == "management":
            json_output(store.management(store.run(args.run), integer(args.page, 1, 12, "template page")))
        elif args.command == "steering":
            json_output(store.steering_receipts(args.run, integer(args.receipt, 1, 2**53 - 1, "steering receipt")))
        elif args.command == "reconcile":
            json_output(reconcile(store, args))
        elif args.command == "reconcile-git":
            json_output(reconcile_git(store, args))
        elif args.command == "evidence" and args.before is not None:
            json_output({"broker_diagnostics": store.diagnostics(args.run, args.before)})
        elif args.command == "evidence" and args.findings:
            task, experiment = args.findings
            json_output(store.findings(args.run, slug(task), int(experiment)))
        elif args.command in {"status", "tasks", "experiments", "evidence", "report"}:
            result = view(store, args.run, args.command)
            if args.command == "report" and not args.json:
                print(render_report(result), end="")
            else:
                json_output(result)
        else:
            data = load_json(args.task, 32768) if args.command == "submit" else vars(args)
            json_output(store.control(args.run, args.command, data))
    except (PolicyError, ProtocolError, TypeError, KeyError, OSError, ValueError, RecursionError, sqlite3.Error, subprocess.SubprocessError) as exc:
        print(f"Overnight controller error: {clean(exc, 500)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
