"""Metadata-only allowance read from this Mac's ordinary signed-in Codex CLI."""
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import threading
import time

from overnight_codex import Codex, ProtocolError
from overnight_policy import PolicyError, contains_secret, rate_observation


class LocalAccountUnavailable(PolicyError):
    """A screened local account or protocol failure."""


# Keep the user's normal Codex home and credential handling. These switches prevent
# project services, hooks and execution tools from being loaded for a metadata read.
LOCAL_FLAGS = (
    "--strict-config", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
    "--disable", "multi_agent", "--disable", "goals", "--disable", "shell_tool",
    "--disable", "shell_snapshot", "--disable", "code_mode_host", "--disable", "code_mode",
    "--disable", "code_mode_only", "--disable", "external_agent_memory_import",
    "--disable", "skill_search", "--disable", "skill_mcp_dependency_install",
    "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
    "-c", "analytics.enabled=false",
    "-c", 'shell_environment_policy.inherit="none"',
)

# These installed-protocol notifications report passive account or local status.
# In particular, remoteControl/status/changed does not request or enable control.
PASSIVE_NOTIFICATIONS = frozenset((
    "account/updated", "account/rateLimits/updated", "remoteControl/status/changed",
))


def screened_method(value):
    if (isinstance(value, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9._/-]{0,99}", value)
            and not contains_secret(value)):
        return value
    return "unrecognised"


def metadata_protocol(schema):
    try:
        path = schema / "ClientRequest.json"
        if path.stat().st_size > 20_000_000:
            raise LocalAccountUnavailable("Installed Codex account protocol schema exceeds its size limit")
        document = json.loads(path.read_text(encoding="utf-8"))
        variants = {}
        for variant in document["oneOf"]:
            fields = variant["properties"]
            params = fields.get("params", {})
            if "$ref" in params:
                params = document["definitions"][params["$ref"].rsplit("/", 1)[-1]]
            variants[fields["method"]["enum"][0]] = set(params.get("properties", {}))
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        raise LocalAccountUnavailable("Installed Codex account protocol schema is unavailable") from None
    required = {"initialize": {"clientInfo", "capabilities"}, "account/read": {"refreshToken"},
                "account/rateLimits/read": set()}
    if any(method not in variants or not fields <= variants[method] for method, fields in required.items()):
        raise LocalAccountUnavailable("Installed Codex lacks the supported account metadata protocol")


class LocalAccountMetadata(Codex):
    """Reuse the bounded stdio transport without executor state, vault or threads."""

    def __init__(self):
        binary = shutil.which("codex")
        if not binary:
            raise LocalAccountUnavailable("Ordinary local Codex CLI is unavailable")
        super().__init__({"codex_binary": binary}, None, lambda: None)

    def start(self):
        scratch = Path(self.resources.enter_context(TemporaryDirectory(prefix="uk-aq-codex-usage-")))
        self.cwd = scratch / "workspace"
        self.cwd.mkdir(mode=0o700)
        env = os.environ.copy()  # Preserve the ordinary local profile and client authentication.
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        try:
            schema = scratch / "schema"
            generated = subprocess.run(
                [str(self.binary), "app-server", "generate-json-schema", "--experimental", "--out", str(schema)],
                cwd=self.cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=20, check=False,
            )
            if generated.returncode:
                raise LocalAccountUnavailable("Installed Codex cannot provide its account protocol schema")
            metadata_protocol(schema)
            self.process = subprocess.Popen(
                [str(self.binary), "app-server", *LOCAL_FLAGS, "--listen", "stdio://"],
                cwd=self.cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, start_new_session=True,
            )
        except subprocess.TimeoutExpired:
            raise LocalAccountUnavailable("Local Codex account protocol timed out") from None
        except OSError:
            raise LocalAccountUnavailable("Ordinary local Codex CLI could not start safely") from None
        os.set_blocking(self.process.stdin.fileno(), False)
        self.reader = threading.Thread(target=self.read_messages, daemon=True)
        self.reader.start()
        self.call("initialize", {"clientInfo": {"name": "uk_aq_local_account_usage", "version": "1.0.0"},
                                 "capabilities": {"experimentalApi": True, "requestAttestation": False}}, timeout=10)
        self.send({"method": "initialized"})
        account = self.call("account/read", {"refreshToken": False}, timeout=10) or {}
        if not isinstance(account, dict) or not isinstance(account.get("account"), dict) or \
                account["account"].get("type") != "chatgpt" or account.get("requiresOpenaiAuth") is not True:
            raise LocalAccountUnavailable("Ordinary local Codex profile is not signed in with ChatGPT")
        return self

    def pump(self, delay=0.2):
        try:
            entry = self.incoming.get(timeout=delay)
        except queue.Empty:
            if self.process.poll() is not None:
                raise LocalAccountUnavailable("Local Codex account process exited before metadata completed")
            return
        if entry is None and self.process.poll() is not None:
            raise LocalAccountUnavailable("Local Codex account process exited before metadata completed")
        if not isinstance(entry, dict):
            raise LocalAccountUnavailable("Local Codex account protocol closed unexpectedly")
        if "id" in entry and "method" in entry:
            # This client never grants tools, approval, shell or authentication callbacks.
            self.send({"id": entry["id"], "error": {"code": -32601, "message": "Metadata-only client"}})
            raise LocalAccountUnavailable("Local Codex requested an unsupported callback")
        if "id" in entry:
            self.responses[entry["id"]] = entry
        elif entry.get("method") not in PASSIVE_NOTIFICATIONS:
            raise LocalAccountUnavailable(
                f"Unexpected Codex notification: {screened_method(entry.get('method'))}")


def local_codex_usage():
    try:
        with LocalAccountMetadata() as client:
            payload = client.call("account/rateLimits/read", {}, timeout=12)
            observed = time.time()
            return rate_observation(payload, "codex", observed)
    except ProtocolError:
        raise LocalAccountUnavailable("Local Codex account metadata request failed or timed out") from None
    except (OSError, TimeoutError):
        raise LocalAccountUnavailable("Local Codex account metadata is unavailable") from None
