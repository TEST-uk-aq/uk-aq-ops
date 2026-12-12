"""Version-checked Codex JSON-RPC, with an inert working directory and private stdio."""
from collections import deque
from contextlib import ExitStack
import json
import os
from pathlib import Path
import queue
import select
import signal
import subprocess
from tempfile import TemporaryDirectory
import threading
import time

from overnight_isolation import SANDBOX, capture, egress_proxy, minimal_env, profile, terminate
from overnight_policy import PolicyError, load_json, private_dir, private_file


REQUIRED = {
    "initialize": {"capabilities", "clientInfo"}, "account/read": {"refreshToken"},
    "account/rateLimits/read": set(), "mcpServerStatus/list": set(),
    "thread/start": {"environments", "sandbox", "approvalPolicy", "cwd", "config"},
    "thread/resume": {"threadId", "sandbox", "approvalPolicy", "cwd", "excludeTurns", "config"},
    "turn/start": {"threadId", "environments", "outputSchema", "sandboxPolicy", "input"},
    "turn/interrupt": {"threadId", "turnId"}, "turn/steer": {"threadId", "expectedTurnId", "input"},
}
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
}
BROKER_ACTIONS = {**LOCAL_ACTIONS, "evidence": ("name", "query")}
DISPOSITIONS = ("addressed", "blocked", "not_applicable")
ACTIONS = (*BROKER_ACTIONS, "batch", "operation", "retain", "complete", "revert", "continue", "block")
TOOL_SPEC = {
    "type": "function", "name": "workspace",
    "description": "Use the controller's scoped workspace broker. Call repeatedly to investigate and change the candidate."
                   " Search uses a literal query. Read a file or docs:path, with optional start_line and end_line."
                   " Give both as one-based decimal strings, and keep end_line within the actual file length."
                   " Pass the current SHA-256 (or missing) as expected for write, edit and delete."
                   " Edit replaces one exact occurrence. Check runs the named operator-authorised structural check."
                   " Evidence takes a named, operator-authorised evidence capability and a JSON query string."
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


class ProtocolError(RuntimeError):
    pass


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
    def __init__(self, config, state_root, tick):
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

    def __enter__(self):
        try:
            return self.start()
        except BaseException:
            self.close()
            raise

    def start(self):
        home = private_dir(Path(self.config["codex_home"]))
        private_file(home / "auth.json")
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
        self.capabilities = methods(scratch / "schema")
        port = self.resources.enter_context(egress_proxy())
        endpoint = f"http://127.0.0.1:{port}"
        env.update({"HTTPS_PROXY": endpoint, "HTTP_PROXY": endpoint, "ALL_PROXY": endpoint})
        sandbox = profile(execute=[self.binary], read=["/private/etc/codex"], write=[home, scratch], codex_port=port, allow_fork=True)
        self.process = subprocess.Popen([SANDBOX, "-p", sandbox, str(self.binary), "app-server",
                                         *FLAGS, "--listen", "stdio://"],
                                        cwd=self.cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, start_new_session=True)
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
        account = self.call("account/read", {"refreshToken": False}) or {}
        if (account.get("account") or {}).get("type") != "chatgpt" or not account.get("requiresOpenaiAuth"):
            raise PolicyError("The dedicated Codex profile must be signed in with ChatGPT")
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
        elif entry.get("method") in {"item/completed", "turn/completed", "account/rateLimits/updated",
                                    "error", "thread/goal/updated"}:
            if len(self.events) >= 2048:
                raise ProtocolError("Codex event backlog exceeded its limit")
            self.events.append(entry)

    def thread(self, existing):
        # No candidate paths appear in the app-server configuration or working directory.
        args = {"cwd": str(self.cwd), "approvalPolicy": "never", "sandbox": "read-only",
                "config": {"features": {"apps": False, "plugins": False, "shell_tool": False, "hooks": False,
                                        "multi_agent": False, "code_mode": False, "code_mode_only": False,
                                        "code_mode_host": False}, "web_search": "disabled"}}
        if existing:
            args.update({"threadId": existing, "excludeTurns": True})
        else:
            args.update({"environments": [], "ephemeral": False})
            if "dynamicTools" in self.capabilities.get("thread/start", ()):
                args["dynamicTools"] = [TOOL_SPEC]
        reply = self.call("thread/resume" if existing else "thread/start", args)
        if (reply.get("approvalPolicy") != "never" or reply.get("modelProvider") != "openai"
                or reply.get("sandbox") != {"type": "readOnly", "networkAccess": False}
                or reply.get("cwd") != str(self.cwd)):
            raise PolicyError("Codex returned a runtime profile outside controller policy")
        return reply["thread"]["id"]

    def tool_result(self, request_id, result, *, success=True):
        self.send({"id": request_id, "result": {"success": success,
                   "contentItems": [{"type": "inputText", "text": json.dumps(result, ensure_ascii=True)}]}})

    def turn_args(self, thread, content, *, shared_findings=False):
        return {"threadId": thread, "cwd": str(self.cwd), "input": wire_text(content),
                "approvalPolicy": "never", "environments": [],
                "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
                "outputSchema": SHARED_OUTPUT_SCHEMA if shared_findings else OUTPUT_SCHEMA}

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
            if hasattr(self, "reader"):
                self.reader.join(timeout=2)
            self.process.stdin.close()
            self.process.stdout.close()
            self.process = None
        self.resources.close()
