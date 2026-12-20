"""Version-checked Codex JSON-RPC, with an inert working directory and private stdio."""
from collections import deque
from copy import deepcopy
from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import select
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
from uuid import uuid4

from overnight_isolation import SANDBOX, capture, egress_proxy, minimal_env, profile, terminate
from overnight_policy import (PolicyError, contains_secret, load_json, overnight_auth_home, rate_observation,
                              private_dir, private_file)
from overnight_state import lock, write_atomic


REQUIRED = {
    "initialize": {"capabilities", "clientInfo"}, "account/read": {"refreshToken"},
    "account/rateLimits/read": set(), "mcpServerStatus/list": set(),
    "thread/start": {"environments", "sandbox", "approvalPolicy", "cwd", "config"},
    "thread/resume": {"threadId", "sandbox", "approvalPolicy", "cwd", "excludeTurns", "config"},
    "turn/start": {"threadId", "environments", "outputSchema", "sandboxPolicy", "input"},
    "turn/interrupt": {"threadId", "turnId"}, "turn/steer": {"threadId", "expectedTurnId", "input"},
}
SPEED_TIERS = {"standard": "default", "fast": "priority"}
DEFAULT_MODEL = "gpt-6-luna"

FLAGS = (
    "--strict-config", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
    "--disable", "multi_agent", "--disable", "goals", "--disable", "shell_tool", "--disable", "shell_snapshot",
    "--disable", "external_agent_memory_import", "--disable", "code_mode_host",
    "--disable", "code_mode", "--disable", "code_mode_only", "--disable", "skill_search",
    "--disable", "skill_mcp_dependency_install",
    "-c", 'web_search="disabled"', "-c", 'cli_auth_credentials_store="file"',
    "-c", "mcp_servers={}", "-c", "analytics.enabled=false",
    "-c", 'shell_environment_policy.inherit="none"',
)
ACTION_FIELDS = ("path", "content", "expected", "name", "summary", "measurements", "uncertainties",
                 "contract_handover", "next_action", "start_line", "end_line", "find", "query")
LOCAL_ACTIONS = {
    "list": (),
    "search": ("query",),
    "read": ("path",),
    "write": ("path", "expected", "content"),
    "edit": ("path", "expected", "find", "content"),
    "delete": ("path", "expected"),
    "check": ("name",),
    "shared_findings": ("query",),
    "archive_status": ("path",),
    "archive_prepare": ("path",),
    "archive_verify": ("path",),
}
BROKER_ACTIONS = {**LOCAL_ACTIONS, "evidence": ("name", "query")}
DISPOSITIONS = ("addressed", "blocked", "not_applicable")
ACTIONS = (*BROKER_ACTIONS, "batch", "operation", "retain", "complete", "revert", "continue", "block")
SINGLE_TOOL_DESCRIPTION = ("Use the controller's scoped workspace broker. Call repeatedly to investigate and change the candidate."
                           " List accepts an optional directory path and decimal query page for bounded discovery."
                           " Search uses a literal query."
                           " Read a file or docs:path, with optional start_line and end_line."
                           " Give both as one-based decimal strings, and keep end_line within the actual file length."
                           " Pass the current SHA-256 (or missing) as expected for write, edit and delete."
                           " Edit replaces one exact occurrence. Check runs the named operator-authorised structural check."
                           " Evidence takes a named, operator-authorised evidence capability and a JSON query string.")
TOOL_SPEC = {
    "type": "function", "name": "workspace",
    "description": SINGLE_TOOL_DESCRIPTION +
                   " Shared_findings takes a JSON query string with task and optional experiment and page integers.",
    "inputSchema": {"type": "object", "additionalProperties": False, "required": ["action"],
                    "properties": {"action": {"type": "string", "enum": list(BROKER_ACTIONS)},
                                   **{key: {"type": "string"} for key in
                                      ("path", "query", "expected", "content", "find", "start_line", "end_line", "name")}}},
}
def action_schema(actions):
    return {"type": "object", "additionalProperties": False, "required": ["action", *ACTION_FIELDS],
            "properties": {"action": {"type": "string", "enum": list(actions)},
                           **{name: {"type": ["string", "null"]} for name in ACTION_FIELDS}}}


OUTPUT_SCHEMA = action_schema(ACTIONS)
OUTPUT_SCHEMA["required"].extend(("batch", "completion_dispositions"))
OUTPUT_SCHEMA["properties"]["batch"] = {"type": ["array", "null"], "items": action_schema(LOCAL_ACTIONS),
                                       "maxItems": 12}
OUTPUT_SCHEMA["properties"]["completion_dispositions"] = {
    "type": ["array", "null"], "maxItems": 12,
    "items": {"type": "object", "additionalProperties": False, "required": ["criterion", "status", "evidence"],
              "properties": {"criterion": {"type": "string"}, "status": {"type": "string", "enum": list(DISPOSITIONS)},
                             "evidence": {"type": "string"}}},
}
AGGREGATE_PROPERTIES = {
    **{name: {"type": "string"} for name in ("resource", "metric", "value", "unit")},
    **{name: {"type": ["string", "null"]} for name in
       ("currency", "window_start", "window_end", "receipt_id", "limitations")},
    "classification": {"type": "string", "enum": ["actual_measurement", "model_observation", "estimate"]},
}
SHARED_OUTPUT_SCHEMA = {
    **OUTPUT_SCHEMA,
    "required": [*OUTPUT_SCHEMA["required"], "aggregate_measurements"],
    "properties": {**OUTPUT_SCHEMA["properties"], "aggregate_measurements": {
        "type": ["array", "null"], "maxItems": 12,
        "items": {"type": "object", "additionalProperties": False, "required": list(AGGREGATE_PROPERTIES),
                  "properties": AGGREGATE_PROPERTIES},
    }},
}
SINGLE_OUTPUT_SCHEMA = deepcopy(OUTPUT_SCHEMA)
SINGLE_OUTPUT_SCHEMA["properties"]["action"]["enum"] = [name for name in ACTIONS if name != "shared_findings"]
SINGLE_OUTPUT_SCHEMA["properties"]["batch"]["items"]["properties"]["action"]["enum"] = [
    name for name in LOCAL_ACTIONS if name != "shared_findings"]


DAYTIME_OUTPUT_SCHEMA = deepcopy(SINGLE_OUTPUT_SCHEMA)
DAYTIME_OUTPUT_SCHEMA["properties"]["action"]["enum"].append("local_exec")
DAYTIME_OUTPUT_SCHEMA["properties"]["batch"]["items"]["properties"]["action"]["enum"].append("local_exec")


def structured_schema_issue(value, schema, path="$", *, depth=0):
    """Return a schema requirement without copying model supplied values or field names."""
    if depth > 5:
        return f"{path}: nesting exceeds the structured action schema"
    kinds = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
    kind = ("null" if value is None else "object" if isinstance(value, dict) else
            "array" if isinstance(value, list) else "string" if isinstance(value, str) else "other")
    if kind not in kinds:
        return f"{path}: expected {' or '.join(kinds)}"
    if "enum" in schema and value not in schema["enum"]:
        return f"{path}: expected an allowed value ({', '.join(schema['enum'])})"
    if kind == "object":
        for name in schema.get("required", []):
            if name not in value:
                return f"{path}.{name}: required field missing"
        properties = schema.get("properties", {})
        if schema.get("additionalProperties") is False and value.keys() - properties.keys():
            return f"{path}: additional fields are prohibited"
        for name, field_schema in properties.items():
            if name in value:
                issue = structured_schema_issue(value[name], field_schema, f"{path}.{name}", depth=depth + 1)
                if issue:
                    return issue
    if kind == "array":
        if len(value) > schema.get("maxItems", len(value)):
            return f"{path}: maximum {schema['maxItems']} items"
        for index, item in enumerate(value):
            issue = structured_schema_issue(item, schema["items"], f"{path}[{index}]", depth=depth + 1)
            if issue:
                return issue
    return None


SINGLE_TOOL_SPEC = deepcopy(TOOL_SPEC)
SINGLE_TOOL_SPEC["description"] = SINGLE_TOOL_DESCRIPTION
SINGLE_TOOL_SPEC["inputSchema"]["properties"]["action"]["enum"] = [
    name for name in BROKER_ACTIONS if name != "shared_findings"]


class ProtocolError(RuntimeError):
    pass


ERROR_CATEGORIES = frozenset((
    "contextWindowExceeded", "sessionBudgetExceeded", "usageLimitExceeded", "rateLimitExceeded",
    "flexUnavailable", "serverOverloaded", "modelNotFound", "policyCapacityUnavailable", "cyberPolicy",
    "misalignmentPolicyViolation", "tooManyDenials", "internalServerError", "unauthorized", "badRequest",
    "threadRollbackFailed", "sandboxError", "other", "httpConnectionFailed", "responseStreamConnectionFailed",
    "responseStreamDisconnected", "responseTooManyFailedAttempts", "activeTurnNotSteerable",
))
HTTP_ERROR_CATEGORIES = frozenset(("httpConnectionFailed", "responseStreamConnectionFailed",
                                   "responseStreamDisconnected", "responseTooManyFailedAttempts"))


def protocol_label(value):
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", value) and not contains_secret(value):
        return value
    return None


def turn_error(value):
    info = value.get("codexErrorInfo") if isinstance(value, dict) else None
    detail = None
    if isinstance(info, dict) and len(info) == 1:
        info, detail = next(iter(info.items()))
    category = info if isinstance(info, str) and info in ERROR_CATEGORIES else None
    status = detail.get("httpStatusCode") if category in HTTP_ERROR_CATEGORIES and isinstance(detail, dict) else None
    return {"category": category, "http_status": status if type(status) is int and 100 <= status <= 599 else None}


def wire_text(content):
    return [{"type": "text", "text": content, "text_elements": []}]


def methods(path):
    document = load_json(path / "ClientRequest.json", 20_000_000)
    variants = {}
    for variant in document["oneOf"]:
        fields = variant["properties"]
        name = fields["method"]["enum"][0]
        params = fields.get("params", {})
        if "$ref" in params:
            params = document["definitions"][params["$ref"].rsplit("/", 1)[-1]]
        variants[name] = set(params.get("properties", {}))
    for method, expected in REQUIRED.items():
        if method not in variants or not expected <= variants[method]:
            raise ProtocolError(f"Installed Codex protocol lacks required fields for {method}")
    return variants


class Codex:
    def __init__(self, config, state_root, tick, *, login_if_missing=False, reauthenticate=False, process_started=None, process_exited=None):
        self.login_if_missing = login_if_missing
        self.reauthenticate = reauthenticate
        self.auth_verified = False
        self.process_started = process_started
        self.process_exited = process_exited
        self.allowance_session = uuid4().hex
        self.config = config
        self.tick = tick
        self.binary = Path(config["codex_binary"])
        self.root = state_root
        self.resources = ExitStack()
        self.process = None
        self.incoming = queue.Queue(maxsize=2048)
        self.responses = {}
        self.events = deque()
        self.sequence = 0
        self._catalogue = None
        self.token_notifications = False
        self.settings = {}

    def __enter__(self):
        try:
            return self.start()
        except BaseException:
            self.close()
            raise

    @contextmanager
    def dedicated_auth(self, home, scratch, *, login_if_missing, reauthenticate):
        # Serialize transfers and never retry from an older refresh token after a crash.
        vault = private_dir(overnight_auth_home())
        saved, leased = vault / "auth.json", home / "auth.json"
        marker = vault / "active"
        with lock(vault / "auth.lock"):
            if marker.exists() or marker.is_symlink():
                raise PolicyError("An interrupted overnight credential transfer needs operator recovery")
            if leased.exists() or leased.is_symlink():
                raise PolicyError("Persistent overnight authentication requires a fresh, credential-free run Codex home")
            if not reauthenticate and (saved.exists() or saved.is_symlink()):
                credential = private_file(saved)
            elif not (login_if_missing or reauthenticate):
                raise PolicyError("Dedicated overnight login is missing; use protocol --login-if-missing")
            else:
                if not sys.stdin.isatty() or not sys.stderr.isatty():
                    raise PolicyError("Run the dedicated ChatGPT login preflight in an interactive terminal")
                login_home = scratch / "login"
                login_home.mkdir(mode=0o700)
                env = {**minimal_env(scratch), "CODEX_HOME": str(login_home)}
                result = subprocess.run([str(self.binary), "-c", 'cli_auth_credentials_store="file"', "login"],
                                        cwd=self.cwd, env=env, stdout=sys.stderr, check=False)
                if result.returncode:
                    raise PolicyError("Dedicated ChatGPT login did not complete")
                credential = private_file(login_home / "auth.json")
            write_atomic(marker, str(home).encode())
            try:
                write_atomic(leased, credential.read_bytes())
                yield
            finally:
                if self.auth_verified:
                    write_atomic(saved, private_file(leased).read_bytes())
                    leased.unlink(missing_ok=True)
                    marker.unlink()
                # An unverified refresh or failed cleanup leaves the lease marker
                # for trusted operator reconciliation. Never restore older credentials.

    def verify_account(self, *, refresh):
        self.auth_verified = False
        account = self.call("account/read", {"refreshToken": refresh}) or {}
        identity = account.get("account") or {}
        if identity.get("type") != "chatgpt" or account.get("requiresOpenaiAuth") is not True:
            raise PolicyError("The dedicated Codex profile must be signed in with ChatGPT")
        if (pin := self.config.get("codex_account_sha256")) is not None:
            email = identity.get("email")
            if not isinstance(email, str) or hashlib.sha256(email.strip().lower().encode()).hexdigest() != pin:
                self.auth_verified = False
                raise PolicyError("ChatGPT sign-in does not match the pinned overnight account")
        self.auth_verified = True

    def start(self):
        home = private_dir(Path(self.config["codex_home"]))
        if (home / "config.toml").exists() or (home / "config.toml").is_symlink():
            raise PolicyError("Use a dedicated Codex home containing no config.toml; controller config is fixed")
        for name in ("plugins", "hooks", "agents", "AGENTS.md", "AGENTS.override.md"):
            if (home / name).exists() or (home / name).is_symlink():
                raise PolicyError(f"Unexpected Codex home configuration: {name}")
        skills = home / "skills"
        if skills.is_symlink() or (skills.exists() and any(p.name != ".system" or p.is_symlink() for p in skills.iterdir())):
            raise PolicyError("Unexpected custom skills in the dedicated Codex profile")
        scratch = Path(self.resources.enter_context(TemporaryDirectory(prefix="codex-", dir=self.root)))
        self.cwd = scratch / "workspace"
        self.cwd.mkdir(mode=0o700)
        if "codex_account_sha256" in self.config:
            self.resources.enter_context(self.dedicated_auth(
                home, scratch, login_if_missing=self.login_if_missing, reauthenticate=self.reauthenticate))
        private_file(home / "auth.json")
        env = minimal_env(scratch)
        env.update({"CODEX_HOME": str(home), "SSL_CERT_FILE": "/private/etc/ssl/cert.pem"})
        # Schema generation does not need account state or network.
        offline = profile(execute=[self.binary], write=[scratch])
        code, version = capture([SANDBOX, "-p", offline, str(self.binary), "--version"],
                                self.cwd, minimal_env(scratch), 15, tick=self.tick)
        if code:
            raise ProtocolError(f"Codex binary failed its offline version check (exit {code})")
        candidates = [line for line in version.decode().splitlines() if line.startswith("codex-cli ")]
        if len(candidates) != 1:
            raise ProtocolError("Codex version output was not recognised")
        self.version = candidates[0]
        code, _ = capture([SANDBOX, "-p", offline, str(self.binary), "app-server",
                           "generate-json-schema", "--experimental", "--out", str(scratch / "schema")],
                          self.cwd, minimal_env(scratch), 30, tick=self.tick)
        if code:
            raise ProtocolError(f"Installed Codex could not generate its protocol schema (exit {code})")
        schema = scratch / "schema"
        self.capabilities = methods(schema)
        token_schema = schema / "v2/ThreadTokenUsageUpdatedNotification.json"
        if token_schema.is_file():
            doc = load_json(token_schema)
            fields = doc.get("definitions", {}).get("TokenUsageBreakdown", {}).get("properties", {})
            self.token_notifications = {"inputTokens", "cachedInputTokens", "outputTokens"} <= fields.keys()
        port = self.resources.enter_context(egress_proxy())
        endpoint = f"http://127.0.0.1:{port}"
        env.update({"HTTPS_PROXY": endpoint, "HTTP_PROXY": endpoint, "ALL_PROXY": endpoint})
        sandbox = profile(execute=[self.binary], read=["/private/etc/codex"], write=[home, scratch], codex_port=port, allow_fork=True)
        self.process = subprocess.Popen([SANDBOX, "-p", sandbox, str(self.binary), "app-server",
                                         *FLAGS, "--listen", "stdio://"],
                                        cwd=self.cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, start_new_session=True)
        if self.process_started:
            self.process_started(self.process.pid)
        os.set_blocking(self.process.stdin.fileno(), False)
        self.reader = threading.Thread(target=self.read_messages, daemon=True)
        self.reader.start()
        self.call("initialize", {"clientInfo": {"name": "uk_aq_overnight", "version": "1.1.0"},
                                 "capabilities": {"experimentalApi": True, "requestAttestation": False,
                                                  "optOutNotificationMethods": ["item/agentMessage/delta",
                                                                                "item/commandExecution/outputDelta",
                                                                                "item/reasoning/textDelta",
                                                                                "item/reasoning/summaryTextDelta"]}})
        self.send({"method": "initialized"})
        self.verify_account(refresh=False)
        if "codex_account_sha256" in self.config:
            self.verify_account(refresh=True)
        tools = self.call("mcpServerStatus/list", {}) or {}
        if tools.get("data") != [] or tools.get("nextCursor"):
            raise PolicyError("A connected MCP server was detectable in the isolated Codex profile")
        return self

    def read_messages(self):
        try:
            while data := self.process.stdout.readline(4_194_305):
                if len(data) > 4_194_304 or not data.endswith(b"\n"):
                    raise ProtocolError("Codex sent an oversized JSON-RPC message")
                self.incoming.put_nowait(json.loads(data))
        except (OSError, ValueError, queue.Full, ProtocolError):
            terminate(self.process, signal.SIGKILL)
        finally:
            try:
                self.incoming.put_nowait(None)
            except queue.Full:
                pass

    def send(self, value):
        data = memoryview((json.dumps(value, ensure_ascii=True) + "\n").encode())
        fd = self.process.stdin.fileno()
        expires = time.monotonic() + 3
        while data:
            remaining = expires - time.monotonic()
            if remaining <= 0 or not select.select([], [fd], [], remaining)[1]:
                raise ProtocolError("Codex stdio was not accepting requests")
            try:
                written = os.write(fd, data[:8192])
                data = data[written:]
            except BlockingIOError:
                continue
            except OSError as exc:
                raise ProtocolError("Codex stdio is closed") from exc

    def call(self, method, args=None, *, timeout=15, tick=None):
        call_id = self.request(method, args)
        expires = time.monotonic() + timeout
        while call_id not in self.responses:
            (self.tick if tick is None else tick)()
            if time.monotonic() >= expires:
                raise ProtocolError(f"Codex request timed out: {method}")
            self.pump()
        return self.reply(call_id, method)

    def request(self, method, args=None):
        self.sequence += 1
        message = {"id": self.sequence, "method": method}
        if args is not None:
            message["params"] = args
        self.send(message)
        return self.sequence

    def reply(self, call_id, method):
        response = self.responses.pop(call_id)
        if "error" in response:
            # Server errors can contain account metadata or filesystem paths.
            raise ProtocolError(f'Codex rejected {method} (RPC {response["error"].get("code", "unknown")})')
        return response.get("result")

    def pump(self, delay=0.2):
        try:
            entry = self.incoming.get(timeout=delay)
        except queue.Empty:
            if self.process.poll() is not None:
                raise ProtocolError(f"Codex app-server exited ({self.process.returncode})")
            return
        if not isinstance(entry, dict):
            raise ProtocolError("Codex app-server closed its message stream")
        if "id" in entry:
            if entry.get("method") == "item/tool/call":
                if len(self.events) >= 2048:
                    raise ProtocolError("Codex tool backlog exceeded its limit")
                self.events.append(entry)
            elif "method" in entry:
                # All other unsolicited calls are rejected, including approvals, auth refresh
                # delegation, generated commands, file writes and input requests.
                self.send({"id": entry["id"], "error": {"code": -32601, "message": "Operator capability unavailable"}})
            else:
                self.responses[entry["id"]] = entry
        elif entry.get("method") == "thread/tokenUsage/updated" and not self.token_notifications:
            return
        elif entry.get("method") in {"thread/tokenUsage/updated", "model/rerouted", "item/started", "item/completed", "turn/completed", "account/rateLimits/updated",
                                    "error", "thread/settings/updated", "thread/goal/updated"}:
            if len(self.events) >= 2048:
                raise ProtocolError("Codex event backlog exceeded its limit")
            self.events.append(entry)

    def thread(self, existing, *, effort=None, shared_findings=True):
        # No candidate paths appear in the app-server configuration or working directory.
        args = {"cwd": str(self.cwd), "approvalPolicy": "never", "sandbox": "read-only",
                "config": {"features": {"apps": False, "plugins": False, "shell_tool": False, "hooks": False,
                                        "multi_agent": False, "code_mode": False, "code_mode_only": False,
                                        "code_mode_host": False}, "web_search": "disabled"}}
        method = "thread/resume" if existing else "thread/start"
        if model := self.config.get("codex_model"):
            if "model" not in self.capabilities.get(method, ()):
                raise PolicyError("Installed Codex cannot select the reviewed model")
            args["model"] = model
        speed = self.config.get("codex_speed")
        if speed:
            self.select_executor(model, {effort}, speed)
            args["serviceTier"] = SPEED_TIERS[speed]
        if effort is not None:
            if "effort" not in self.capabilities.get("turn/start", ()) or "model/list" not in self.capabilities:
                raise PolicyError("Installed Codex cannot validate and set the reviewed reasoning effort")
            args["config"]["model_reasoning_effort"] = effort
        if existing:
            args.update({"threadId": existing, "excludeTurns": True})
        else:
            args.update({"environments": [], "ephemeral": False})
            if (self.config.get("action_delivery") != "structured_only"
                    and "dynamicTools" in self.capabilities.get(method, ())):
                args["dynamicTools"] = [TOOL_SPEC if shared_findings else SINGLE_TOOL_SPEC]
        reply = self.call(method, args)
        if (reply.get("approvalPolicy") != "never" or reply.get("modelProvider") != "openai"
                or reply.get("sandbox") != {"type": "readOnly", "networkAccess": False}
                or reply.get("cwd") != str(self.cwd)):
            raise PolicyError("Codex returned a runtime profile outside controller policy")
        resolved = protocol_label(reply.get("model"))
        if model and model != resolved:
            raise PolicyError("Codex did not resolve the reviewed model")
        effective = protocol_label(reply.get("reasoningEffort"))
        self.settings = {"model": resolved, "effective_effort": effective,
                         "effort_source": "thread_response" if effective is not None else None}
        if speed:
            self.record_selection(reply, effort, effort_field="reasoningEffort")
        return reply["thread"]["id"]

    def model_catalogue(self):
        if self._catalogue is not None:
            return self._catalogue
        if "model/list" not in self.capabilities:
            raise PolicyError("Installed Codex cannot list available models")
        models = []
        cursor = None
        for _ in range(10):
            args = {"limit": 100, "includeHidden": True}
            if cursor is not None:
                args["cursor"] = cursor
            reply = self.call("model/list", args)
            if not isinstance(reply, dict) or not isinstance(reply.get("data"), list):
                break
            models.extend(item for item in reply["data"] if isinstance(item, dict))
            cursor = reply.get("nextCursor")
            if cursor is None:
                self._catalogue = models
                return models
            if not isinstance(cursor, str) or not 0 < len(cursor) <= 4096:
                break
        raise PolicyError("Codex model catalogue is unavailable or incomplete")

    @staticmethod
    def supported_efforts(entry):
        return {item["reasoningEffort"] for item in entry.get("supportedReasoningEfforts", [])
                if isinstance(item, dict) and protocol_label(item.get("reasoningEffort"))
                and item["reasoningEffort"] != "ultra"}

    def select_executor(self, requested, efforts, speed):
        for method in ("thread/start", "thread/resume", "turn/start"):
            if not {"model", "serviceTier"} <= self.capabilities.get(method, set()):
                raise PolicyError(f"Installed Codex cannot pin the executor model and speed for {method}")
        if "effort" not in self.capabilities["turn/start"]:
            raise PolicyError("Installed Codex cannot pin the reasoning effort per turn")
        entries = [item for item in self.model_catalogue() if item.get("hidden") is False and (
            item.get("model") == (requested or DEFAULT_MODEL))]
        if len(entries) != 1:
            raise PolicyError("The requested executor model has no unique available catalogue entry")
        entry = entries[0]
        model = protocol_label(entry.get("model"))
        if not model or "reserve" in (model + str(entry.get("displayName", ""))).casefold():
            raise PolicyError("Luna Reserve and unavailable model aliases cannot be admitted")
        if not efforts <= self.supported_efforts(entry):
            raise PolicyError("The installed model does not support every requested reasoning effort")
        tiers = {item.get("id") for item in entry.get("serviceTiers", []) if isinstance(item, dict)}
        # Explicit 'default' is the protocol's Standard selection, independent of catalogue defaults.
        if speed != "standard" and SPEED_TIERS[speed] not in tiers:
            raise PolicyError("The installed model does not advertise the requested speed")
        return model

    def record_selection(self, reply, effort, *, effort_field="effort"):
        model = protocol_label(reply.get("model"))
        effective = protocol_label(reply.get(effort_field))
        tier = reply.get("serviceTier")
        expected = SPEED_TIERS[self.config["codex_speed"]]
        if (model != self.config["codex_model"] or reply.get("modelProvider") != "openai"
                or (reply.get(effort_field) is not None and effective != effort)
                or (tier is not None and tier != expected)):
            raise PolicyError("Codex reported settings outside the approved executor selection")
        self.settings.update(model=model, effective_effort=effective,
                             effort_source=effort_field if effective is not None else None,
                             reported_speed=self.config["codex_speed"] if tier == expected else None)

    def validate_effort(self, effort):
        if effort is None:
            return
        model = self.settings["model"]
        entry = next((item for item in self.model_catalogue() if model and model in
                      (item.get("model"), item.get("id"))), None)
        if entry is None or effort not in self.supported_efforts(entry):
            raise PolicyError("Codex model catalogue could not confirm the requested reasoning effort")
        if self.settings["effective_effort"] not in (None, effort):
            raise PolicyError("Codex thread reported a different reasoning effort from the reviewed setting")

    def allowance(self, reply, policy, observed):
        if self.config.get("codex_speed"):
            buckets = reply.get("rateLimitsByLimitId") if isinstance(reply, dict) else None
            item = (buckets.get(policy["bucket"]) if buckets and isinstance(buckets, dict) else
                    reply.get("rateLimits") if isinstance(reply, dict) else None)
            if "reserve" in policy["bucket"].casefold() or (isinstance(item, dict) and item.get("normalModelSlug")):
                return None
        verified_pin = self.config.get("codex_account_sha256") if self.auth_verified else None
        return rate_observation(reply, policy["bucket"], observed, account_pin=verified_pin,
                                account_session=self.allowance_session, policy=policy)

    def tool_result(self, request_id, result, *, success=True):
        self.send({"id": request_id, "result": {"success": success,
                   "contentItems": [{"type": "inputText", "text": json.dumps(result, ensure_ascii=True)}]}})

    def turn_args(self, thread, content, *, shared_findings=False, local_execution=False, effort=None, output_schema=None):
        schema = (DAYTIME_OUTPUT_SCHEMA if local_execution else
                  SHARED_OUTPUT_SCHEMA if shared_findings else SINGLE_OUTPUT_SCHEMA)
        args = {"threadId": thread, "cwd": str(self.cwd), "input": wire_text(content),
                "approvalPolicy": "never", "environments": [],
                "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
                "outputSchema": output_schema or schema}
        if effort is not None:
            args["effort"] = effort
        if speed := self.config.get("codex_speed"):
            args.update(model=self.config["codex_model"], serviceTier=SPEED_TIERS[speed])
        return args

    def __exit__(self, *_):
        self.close()

    def close(self):
        if self.process is not None:
            terminate(self.process)
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                terminate(self.process, signal.SIGKILL)
                self.process.wait(timeout=3)
            if self.process_exited:
                self.process_exited(self.process.pid, self.process.returncode)
            if hasattr(self, "reader"):
                self.reader.join(timeout=2)
            self.process.stdin.close()
            self.process.stdout.close()
            self.process = None
        self.resources.close()
