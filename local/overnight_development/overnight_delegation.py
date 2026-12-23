"""Restricted one-request Air to Pro SSH stdio transport.

The Air computes local evidence before sending. A route is chosen before any
request bytes are dispatched; a dropped response is ambiguous and never
causes a replay on the fallback route.
"""
from copy import deepcopy
import json
import os
from pathlib import Path
import re
import select
import subprocess
import time

from overnight_delegation_baseline import compare, observe, verify_recorded_observation
from overnight_installation import local_repository_config
from overnight_policy import PolicyError, fingerprint, registered_repository
from overnight_preparation import read_object


MARKER = "uk-aq-luna-delegation-v1"
MAX_FRAME = 64000
READBACK = {"job_status", "job_wait", "job_report", "job_diff", "job_usage", "job_usage_window",
            "daytime_policy_status", "prepare_receipt", "handover", "queue_list", "queue_status"}
REMOTE = READBACK | {"prepare_daytime", "automatic_admit", "queue_cancel", "queue_reprioritise"}


def merge_performance(target, result):
    if not isinstance(result, dict):
        return
    performance = result.get("performance")
    phases = performance.get("delegation_timings") if isinstance(performance, dict) else None
    if not isinstance(phases, dict):
        return
    for name, value in phases.items():
        if isinstance(name, str) and isinstance(value, (int, float)) and not isinstance(value, bool):
            target[name] = target.get(name, 0) + value


class FrameError(PolicyError):
    """A dispatched request has no trustworthy framed response."""


def _frame(stream, timeout):
    end = time.monotonic() + timeout
    line = bytearray()
    while b"\n" not in line and len(line) <= MAX_FRAME:
        remaining = end - time.monotonic()
        if remaining <= 0 or not select.select([stream], [], [], remaining)[0]:
            raise TimeoutError("Restricted Pro delegation timed out")
        chunk = os.read(stream.fileno(), min(4096, MAX_FRAME + 1 - len(line)))
        if not chunk:
            break
        line.extend(chunk)
    if not line or len(line) > MAX_FRAME or not line.endswith(b"\n"):
        raise FrameError("Restricted Pro delegation frame is incomplete")
    try:
        frame = json.loads(line)
    except ValueError:
        raise FrameError("Restricted Pro delegation frame is invalid") from None
    if not isinstance(frame, dict):
        raise FrameError("Restricted Pro delegation frame is invalid")
    return frame


class DelegationClient:
    def __init__(self, config_path, operator, expected_client):
        config = read_object(config_path, limit=8192)
        required = {"version", "ssh_config", "local_target", "fallback_target", "instance", "client"}
        if set(config) != required or config["version"] != 1:
            raise PolicyError("Use the reviewed restricted delegation client settings")
        ssh_config = Path(config["ssh_config"])
        if not ssh_config.is_absolute() or ssh_config.is_symlink() or not ssh_config.is_file() or ssh_config.stat().st_mode & 0o077:
            raise PolicyError("SSH configuration must be a private ordinary file")
        for key in ("local_target", "fallback_target", "instance", "client"):
            value = config[key]
            if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.@-]{1,128}", value):
                raise PolicyError("Delegation identity or route is invalid")
        if config["local_target"] == config["fallback_target"]:
            raise PolicyError("Delegation fallback must be a distinct reviewed route")
        if config["client"] != expected_client:
            raise PolicyError("Air manager and restricted Pro client bindings differ")
        self.config, self.operator = config, operator

    def _connect(self, target):
        cfg = self.config
        argv = ["/usr/bin/ssh", "-F", cfg["ssh_config"], "-T", "-o", "BatchMode=yes",
                "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
                "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
                "-o", "PermitLocalCommand=no", "-o", "RequestTTY=no",
                "-o", "ControlMaster=no", "-o", "ConnectTimeout=6",
                "-o", "ConnectionAttempts=1", target, MARKER]
        env = {"HOME": str(Path.home()), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
        if os.environ.get("SSH_AUTH_SOCK"):
            env["SSH_AUTH_SOCK"] = os.environ["SSH_AUTH_SOCK"]
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, env=env, start_new_session=True)
        try:
            hello = _frame(process.stdout, 12)
            if hello != {"protocol": MARKER, "instance": cfg["instance"], "client": cfg["client"]}:
                raise PolicyError("SSH route did not reach the reviewed Pro controller binding")
            return process
        except (TimeoutError, PolicyError):
            process.kill()
            try:
                _, stderr = process.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                stderr = b""
            lowered = stderr[:4096].decode("utf-8", "replace").casefold()
            unavailable = any(term in lowered for term in (
                "could not resolve hostname", "connection timed out", "operation timed out",
                "no route to host", "connection refused", "network is unreachable"))
            if unavailable:
                raise ConnectionError("Pro route unavailable before dispatch") from None
            raise PolicyError("SSH authentication, host identity or restricted endpoint failed") from None

    def call(self, method, arguments):
        if method not in REMOTE or not isinstance(arguments, dict):
            raise PolicyError("Only typed delegated daytime functions are available")
        try:
            frame = json.dumps({"method": method, "arguments": arguments}, separators=(",", ":")).encode() + b"\n"
        except (TypeError, ValueError):
            raise PolicyError("Delegation request is not serialisable") from None
        if len(frame) > MAX_FRAME:
            raise PolicyError("Delegation request exceeds its bound")
        process, route = None, None
        for name in ("local_target", "fallback_target"):
            try:
                process = self._connect(self.config[name])
                route = "local" if name == "local_target" else "tailscale"
                break
            except ConnectionError:
                if name == "fallback_target":
                    raise PolicyError("Reviewed Pro routes are unavailable") from None
        assert process is not None
        try:
            process.stdin.write(frame)
            process.stdin.flush()
            process.stdin.close()
            response = _frame(process.stdout, 3900 if method == "job_wait" else 180)
            if response.get("ok") is not True:
                raise PolicyError(response.get("error", "Restricted Pro request was denied"))
            if not isinstance(response.get("result"), dict):
                raise FrameError("Restricted Pro response has no result")
            return {**response["result"], "execution_host": "pro", "route": route}
        except (OSError, TimeoutError, FrameError):
            raise PolicyError("Delegated request outcome is ambiguous; use exact receipt or job readback") from None
        finally:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=2)

    def prepare(self, request, persist=None):
        request = self.canonical_task_request(request)
        task = request["objectives"][0]["free_form"]["task"]
        timings = {}
        baseline = observe(self.operator, task["repo"], request.get("files", []), request.get("read_files", []),
                           timings=timings)
        from overnight_toolbox_source import require_selected_docs_revision
        require_selected_docs_revision(baseline["docs_revision"], request.get("docs_revision"))
        request_id = fingerprint([request, baseline, self.config["client"]])
        if persist is not None:
            persist(request_id, request)
        try:
            result = self.call("prepare_daytime", {"request": request, "baseline": baseline,
                                                    "request_id": request_id})
            prior_performance = result.get("performance")
            if not isinstance(prior_performance, dict):
                prior_performance = {}
            result["performance"] = {**prior_performance, "air_baseline_timings": timings}
            return result
        except PolicyError as error:
            if "ambiguous" in str(error):
                raise PolicyError("Preparation response uncertain; use prepare_receipt for " + request_id) from None
            raise

    def admit(self, job, sha256, request):
        request = self.canonical_task_request(request)
        task = request["objectives"][0]["free_form"]["task"]
        timings = {}
        baseline = observe(self.operator, task["repo"], request.get("files", []), request.get("read_files", []),
                           timings=timings)
        from overnight_toolbox_source import require_selected_docs_revision
        require_selected_docs_revision(baseline["docs_revision"], request.get("docs_revision"))
        result = self.call("automatic_admit", {"job": job, "sha256": sha256, "baseline": baseline})
        prior_performance = result.get("performance")
        if not isinstance(prior_performance, dict):
            prior_performance = {}
        result["performance"] = {**prior_performance, "air_admission_baseline_timings": timings}
        return result

    def handover(self, job, request):
        request = self.canonical_task_request(request)
        remote = self.call("handover", {"job": job})
        pro_page_timings = {}
        merge_performance(pro_page_timings, remote)
        pro_page_count = 1
        if remote["baseline"].get("source_mode") == "repository":
            if remote.get("page") != 1 or type(remote.get("total_files")) is not int:
                raise PolicyError("Repository handover has no bounded first page")
            baseline, recorded = remote["baseline"], remote["recorded_result"]
            baseline_static = {key: value for key, value in baseline.items() if key not in ("files", "archives")}
            recorded_static = {key: value for key, value in recorded.items() if key not in ("files", "archives")}
            all_files, all_archives = dict(baseline["files"]), dict(baseline["archives"])
            result_files, result_archives = dict(recorded["files"]), dict(recorded["archives"])
            next_page = remote.get("next_page")
            page = 1
            while next_page is not None:
                page += 1
                if next_page != page or page > (remote["total_files"] + 9) // 10:
                    raise PolicyError("Repository handover page sequence is invalid")
                part = self.call("handover", {"job": job, "page": page})
                merge_performance(pro_page_timings, part)
                pro_page_count += 1
                if (part.get("page") != page or part.get("total_files") != remote["total_files"] or
                        part.get("repository") != remote.get("repository") or
                        part.get("write_paths") != remote.get("write_paths") or
                        part.get("read_paths") != remote.get("read_paths") or
                        part.get("read_scope") != remote.get("read_scope") or
                        part.get("write_scope") != remote.get("write_scope") or
                        part.get("baseline_digest") != remote.get("baseline_digest") or
                        part.get("recorded_digest") != remote.get("recorded_digest") or
                        {key: value for key, value in part["baseline"].items() if key not in ("files", "archives")} != baseline_static or
                        {key: value for key, value in part["recorded_result"].items() if key not in ("files", "archives")} != recorded_static or
                        set(part["baseline"]["files"]) & set(all_files) or
                        set(part["recorded_result"]["files"]) & set(result_files)):
                    raise PolicyError("Repository handover pages disagree")
                all_files.update(part["baseline"]["files"])
                all_archives.update(part["baseline"]["archives"])
                result_files.update(part["recorded_result"]["files"])
                result_archives.update(part["recorded_result"]["archives"])
                next_page = part.get("next_page")
            baseline = {**baseline_static, "files": all_files, "archives": all_archives}
            recorded = {**recorded_static, "files": result_files, "archives": result_archives}
            if (len(all_files) != remote["total_files"] or set(all_files) != set(result_files) or
                    fingerprint(recorded) != remote.get("recorded_digest") or
                    fingerprint({key: value for key, value in baseline.items()
                                 if key not in ("digest", "docs_current_head")}) != remote.get("baseline_digest")):
                raise PolicyError("Repository handover evidence is incomplete")
            remote = {**remote, "baseline": baseline, "recorded_result": recorded}
        task = request["objectives"][0]["free_form"]["task"]
        repository = remote.get("repository", task["repo"])
        if repository != task["repo"]:
            raise PolicyError("Recorded job repository differs from the saved request")
        recorded = remote["recorded_result"]
        broad = remote["baseline"].get("source_mode") == "repository"
        selected = remote.get("write_paths", list(recorded["files"]) if broad else request["files"])
        reads = remote.get("read_paths", [] if broad else request.get("read_files", []))
        air_timings = {}
        local = observe(self.operator, repository, selected, reads,
                        recorded_archives=recorded["archives"], docs_authority=recorded.get("docs_authority"),
                        source_mode="repository" if broad else "exact_files", result_scope=broad,
                        read_scope=remote.get("read_scope"), write_scope=remote.get("write_scope"),
                        timings=air_timings)
        match = compare(local, remote["baseline"])
        if match["status"] == "matched":
            verify_recorded_observation(recorded, local, cross_host=True)
        return {"job": job, "sync": match, "pro_report": remote["report"],
                "changed_files": len(recorded["files"]) if broad else None,
                "execution_host": "pro", "route": remote["route"],
                "performance": {"pro_handover_page_count": pro_page_count,
                                "pro_handover_page_timings": pro_page_timings,
                                "air_handover_baseline_timings": air_timings}}

    def canonical_task_request(self, request):
        selected = deepcopy(request)
        task = selected["objectives"][0]["free_form"]["task"]
        catalogue = self.operator.catalogue()
        resolved = catalogue.get("toolbox", {}).get("resolved_catalogue", {})
        registry = resolved.get("repositories", {})
        task["repo"] = registered_repository(task["repo"], registry,
                                             local_repository_config(self.operator, __file__)["test_owner"])
        return selected
