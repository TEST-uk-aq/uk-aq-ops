#!/usr/bin/env python3
"""Forced-command, one-request Pro daytime delegation endpoint."""
import argparse
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import re
import sys

from overnight import spawn_background
from overnight_checkout import direct_report
from overnight_delegation import MARKER, MAX_FRAME, REMOTE
from overnight_delegation_baseline import observe, recorded_result, verify_recorded_observation
from overnight_manager_mcp import Binding, DaytimeRequest
from overnight_policy import PolicyError, clean, fingerprint, private_dir
from overnight_preparation import Operator, launch_run, prepare_run, read_object
from overnight_proposals import summary
from overnight_state import LockBusy, Store


def emit(value):
    data = (json.dumps(value, separators=(",", ":"), ensure_ascii=True) + "\n").encode()
    if len(data) > MAX_FRAME:
        data = b'{"ok":false,"error":"Use a narrower exact readback scope"}\n'
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def settings(path):
    value = read_object(path, limit=8192)
    if set(value) != {"version", "state", "operator", "client", "instance"} or value["version"] != 1:
        raise PolicyError("Use the exact reviewed Pro delegation binding")
    if not all(isinstance(value[key], str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", value[key])
               for key in ("client", "instance")):
        raise PolicyError("Invalid Pro delegation identity")
    return value


def dispatch(store, binding, method, arguments):
    if method not in REMOTE or not isinstance(arguments, dict):
        raise PolicyError("Only restricted daytime delegation methods are available")
    operator = Operator(binding.operator)
    if method == "prepare_daytime":
        request = DaytimeRequest.model_validate(arguments.get("request", {})).model_dump(exclude_none=True)
        baseline = arguments.get("baseline")
        request_id = arguments.get("request_id")
        if not isinstance(baseline, dict) or not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{64}", request_id):
            raise PolicyError("Bind one exact Air baseline and request identity")
        if request_id != fingerprint([request, baseline, binding.client]):
            raise PolicyError("Air request identity does not bind its exact scope and baseline")
        prior = store.one("""SELECT id FROM proposals WHERE json_extract(manifest,'$.delegation_request_id')=?
                             AND json_extract(manifest,'$.manager_client')=?""", request_id, binding.client)
        if prior:
            return binding.approval(summary(store, prior["id"]))
        draft = prepare_run(store, operator, {**request, "profile": "daytime"},
                            manager_client=binding.client, remote_baseline=baseline,
                            remote_request_id=request_id, manager_transport=binding.transport)
        return binding.approval(draft)
    if method == "prepare_receipt":
        request_id = arguments.get("request_id")
        if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{64}", request_id):
            raise PolicyError("Supply the exact remote preparation identity")
        prior = store.one("""SELECT id FROM proposals WHERE json_extract(manifest,'$.delegation_request_id')=?
                             AND json_extract(manifest,'$.manager_client')=?""", request_id, binding.client)
        return {"status": "prepared" if prior else "absent", "proposal": prior["id"] if prior else None}
    if method == "automatic_admit":
        job, sha256 = arguments.get("job"), arguments.get("sha256")
        if not isinstance(job, str) or not isinstance(sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
            raise PolicyError("Supply the exact proposal and full fingerprint")
        binding.job(store, job)
        result = launch_run(store, operator, job, sha256, spawn_background, caffeinate=False,
                            automatic_client=binding.client, remote_baseline=arguments.get("baseline"), manager_transport=binding.transport)
        from overnight_queue import queue_status
        queue = queue_status(store, result["run"], client=binding.client) if result.get("run") else None
        return {"job": job, "approval_mode": "automatic_bounded", **result, "queue": queue}
    if method == "handover":
        delegation_timings = {}
        job = arguments.get("job")
        row = binding.job(store, job)
        if not row["run"]:
            raise PolicyError("The exact delegated job has not started")
        from overnight_queue import require_settled_handover
        require_settled_handover(store, row["run"])
        last = store.one("SELECT finished FROM invocations WHERE run=? ORDER BY started DESC LIMIT 1", row["run"])
        if not last or last["finished"] is None:
            raise PolicyError("The Pro invocation has not exited")
        run = store.run(row["run"])
        manifest = run["manifest"]
        repo = manifest["tasks"][0]["repo"]
        recorded = recorded_result(store, run, timings=delegation_timings)
        broad = manifest["direct_checkout"].get("source_mode") == "repository"
        writes = list(recorded["files"]) if broad else manifest["repos"][repo]["write"]
        reads = [] if broad else sorted(set(manifest["direct_checkout"]["files"]) - set(writes))
        baseline = observe(operator, repo, writes, reads, recorded_archives=recorded["archives"],
                           docs_authority=recorded.get("docs_authority"),
                           source_mode="repository" if broad else "exact_files", result_scope=broad,
                           read_scope=manifest["repos"][repo]["read"], write_scope=manifest["repos"][repo]["write"],
                           timings=delegation_timings)
        verify_recorded_observation(recorded, baseline)
        if broad:
            page = arguments.get("page", 1)
            if type(page) is not int or page < 1:
                raise PolicyError("Select a positive handover page")
            names = sorted(recorded["files"])
            first = (page - 1) * 10
            if first >= len(names) and (names or page != 1):
                raise PolicyError("Handover page exceeds recorded changes")
            chosen = names[first:first + 10]
            baseline_digest = baseline["digest"]
            result_digest = fingerprint(recorded)
            return {"job": job, "run": row["run"], "repository": repo,
                    "read_scope": manifest["repos"][repo]["read"],
                    "write_scope": manifest["repos"][repo]["write"],
                    "baseline": {**baseline, "files": {name: baseline["files"][name] for name in chosen},
                                 "archives": {name: baseline["archives"][name] for name in chosen
                                              if name in baseline["archives"]}},
                    "recorded_result": {**recorded,
                                        "files": {name: recorded["files"][name] for name in chosen},
                                        "archives": {name: recorded["archives"][name] for name in chosen
                                                     if name in recorded["archives"]}},
                    "baseline_digest": baseline_digest, "recorded_digest": result_digest,
                    "page": page, "next_page": page + 1 if first + 10 < len(names) else None,
                    "total_files": len(names),
                    "report": {"source_mode": "repository", "changed_files": len(names),
                               "archives": len(recorded["archives"])},
                    "performance": {"delegation_timings": delegation_timings}}
        return {"job": job, "run": row["run"], "repository": repo,
                "read_scope": manifest["repos"][repo]["read"],
                "write_scope": manifest["repos"][repo]["write"],
                "write_paths": writes, "read_paths": reads, "baseline": baseline,
                "recorded_result": recorded,
                "report": direct_report(store, row["run"]),
                "performance": {"delegation_timings": delegation_timings}}
    return binding.call(method, arguments)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--settings", type=Path, required=True)
    parser.add_argument("--check-config", action="store_true")
    args = parser.parse_args()
    try:
        value = settings(args.settings)
        binding = Binding(private_dir(Path(value["state"])), Path(value["operator"]), value["client"],
                          instance=value["instance"])
        Operator(binding.operator)
        if binding.toolbox_only:
            raise PolicyError("Only the Pro full-controller profile may serve restricted delegation")
        if args.check_config:
            print("restricted_pro_binding_ready")
            return 0
        if os.environ.get("SSH_ORIGINAL_COMMAND") != MARKER:
            raise PolicyError("Restricted SSH identity requires the exact delegation marker")
        emit({"protocol": MARKER, "instance": value["instance"], "client": value["client"]})
        raw = sys.stdin.buffer.readline(MAX_FRAME + 1)
        if not raw or len(raw) > MAX_FRAME or not raw.endswith(b"\n"):
            raise PolicyError("Restricted delegation request is incomplete")
        frame = json.loads(raw)
        store = Store(binding.state)
        try:
            with open(os.devnull, "w") as sink, redirect_stdout(sink):
                result = dispatch(store, binding, frame.get("method"), frame.get("arguments"))
        finally:
            store.db.close()
        emit({"ok": True, "result": result})
        return 0
    except LockBusy:
        emit({"ok": False, "error": "Luna controller is busy; try again explicitly when it is available"})
        return 2
    except (PolicyError, ValueError, KeyError, TypeError, OSError) as error:
        emit({"ok": False, "error": clean(str(error), 300) if isinstance(error, PolicyError)
              else "Restricted Pro request failed"})
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
