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
from overnight_delegation_baseline import compare, observe, reservation_release, reservation_status
from overnight_manager_mcp import Binding, DaytimeRequest
from overnight_policy import PolicyError, clean, fingerprint, private_dir
from overnight_preparation import Operator, launch_run, prepare_run, read_object
from overnight_proposals import summary
from overnight_state import Store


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
                            remote_request_id=request_id)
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
                            automatic_client=binding.client, remote_baseline=arguments.get("baseline"))
        return {"job": job, "approval_mode": "automatic_bounded", **result}
    if method == "handover":
        job = arguments.get("job")
        row = binding.job(store, job)
        if not row["run"]:
            raise PolicyError("The exact delegated job has not started")
        last = store.one("SELECT finished FROM invocations WHERE run=? ORDER BY started DESC LIMIT 1", row["run"])
        if not last or last["finished"] is None:
            raise PolicyError("The Pro invocation has not exited")
        run = store.run(row["run"])
        manifest = run["manifest"]
        repo = manifest["tasks"][0]["repo"]
        writes = manifest["repos"][repo]["write"]
        reads = sorted(set(manifest["direct_checkout"]["files"]) - set(writes))
        baseline = observe(operator, repo, writes, reads)
        return {"job": job, "run": row["run"], "baseline": baseline,
                "report": direct_report(store, row["run"]),
                "reservation": reservation_status(store, repo)["status"]}
    if method == "handover_ack":
        job, expected = arguments.get("job"), arguments.get("baseline_digest")
        row = binding.job(store, job)
        if not row["run"] or not isinstance(expected, str):
            raise PolicyError("Bind the exact completed job and Pro baseline")
        run = store.run(row["run"])
        manifest = run["manifest"]
        repo = manifest["tasks"][0]["repo"]
        writes = manifest["repos"][repo]["write"]
        reads = sorted(set(manifest["direct_checkout"]["files"]) - set(writes))
        if observe(operator, repo, writes, reads)["digest"] != expected:
            raise PolicyError("Pro working tree changed before handover")
        if store.one("SELECT 1 FROM events WHERE run=? AND kind='daytime_handover_released'", row["run"]):
            return {"job": job, "status": "handover_released"}
        reservation_release(store, repo, job)
        store.event(row["run"], "daytime_handover_released", "Exact Air and Pro baseline matched")
        return {"job": job, "status": "handover_released"}
    return binding.call(method, arguments)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--settings", type=Path, required=True)
    parser.add_argument("--check-config", action="store_true")
    args = parser.parse_args()
    try:
        value = settings(args.settings)
        binding = Binding(private_dir(Path(value["state"])), Path(value["operator"]), value["client"])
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
    except (PolicyError, ValueError, KeyError, TypeError, OSError) as error:
        emit({"ok": False, "error": clean(str(error), 300) if isinstance(error, PolicyError)
              else "Restricted Pro request failed"})
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
