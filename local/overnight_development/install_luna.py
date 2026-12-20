#!/usr/bin/env python3
"""Prepare, activate, inspect or roll back a versioned private Luna installation."""
import argparse
from contextlib import ExitStack, contextmanager, nullcontext
from datetime import datetime, timezone
import hashlib
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from uuid import uuid4

VERSION = "1.4.0"
ROOT = Path.home() / ".local/share/uk-aq-overnight"
BIN = Path.home() / ".local/bin/luna"
ENTRYPOINT = "install_luna.sh"
MANAGER_SETTINGS = Path.home() / ".config/uk-aq-overnight/manager.json"
DELEGATION_SERVER = "overnight_delegation_server.py"
HOMEBREW_CELLARS = (Path("/opt/homebrew/Cellar"), Path("/usr/local/Cellar"))
LOCAL_CAPABILITIES = {
    "archive_ensure", "archive_prepare", "archive_status", "archive_verify",
    "repo_status", "repo_changes", "file_compare", "repo_compare", "promotion_check",
    "structural_check", "contract_find", "config_compare", "dependency_find",
    "log_summary", "usage_status", "development_context",
    "registration_status", "registration_review", "registration_refresh",
}
DELEGATION_CAPABILITIES = {
    "prepare_daytime", "automatic_admit", "daytime_policy_status", "prepare_receipt", "job_status",
    "job_wait", "job_report", "job_diff", "job_usage", "job_usage_window", "job_handover",
    "queue_list", "queue_status", "queue_cancel", "queue_reprioritise",
}
FILES = (
    "overnight.py", "overnight_checkout.py", "overnight_codex.py", "overnight_daytime_policy.py",
    "overnight_delegation.py", "overnight_delegation_baseline.py", "overnight_delegation_server.py",
    "overnight_evidence.py",
    "overnight_installation.py", "overnight_isolation.py", "overnight_local_account.py", "overnight_policy.py", "overnight_preparation.py",
    "overnight_proposals.py", "overnight_registration.py", "overnight_remote.py", "overnight_review.py", "overnight_runner.py",
    "overnight_state.py", "overnight_queue.py", "overnight_documentation.py", "overnight_toolbox.py", "overnight_toolbox_args.py", "overnight_toolbox_source.py",
    "overnight_usage.py", "overnight_workspace.py", "overnight_manager_mcp.py", "oscar_mcp.py",
    "oscar_mcp_output.py", "oscar_billing.py", "install_luna.py", "requirements-oscar-mcp.txt",
    "requirements-toolbox.txt", "requirements-evidence.txt", "repository-registration.example.json",
    "registration-local.example.json", "local-manager.example.json", "daytime-policy.example.json",
    "delegation-client.example.json", "delegation-server.example.json", "coordination-policy.example.json", "documentation-policy.example.json",
)
STAGE1_FILES = {"overnight_queue.py", "overnight_documentation.py", "documentation-policy.example.json", "coordination-policy.example.json"}
PROFILES = {"toolbox-client": ("requirements-oscar-mcp.txt", "requirements-toolbox.txt"),
            "full-controller": ("requirements-oscar-mcp.txt", "requirements-toolbox.txt")}


class InstallError(Exception):
    pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


def emit(value):
    print(json.dumps(value, indent=2, sort_keys=True))


def git(source, *args):
    env = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(Path.home()), "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1"}
    return subprocess.run(["git", "-C", str(source), "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                           "-c", "core.attributesFile=/dev/null", "-c", "diff.external=", *args],
                          capture_output=True, timeout=8, env=env)


def git_entry(source, revision, rel, *, index=False):
    args = (("ls-files", "--stage", "-z", "--", rel) if index else
            ("ls-tree", "-z", revision, "--", rel))
    result = git(source, *args)
    if result.returncode:
        return None
    rows = [row for row in result.stdout.split(b"\0") if row]
    if len(rows) != 1 or b"\t" not in rows[0]:
        return None
    fields, _ = rows[0].split(b"\t", 1)
    fields = fields.split()
    if index:
        if len(fields) != 3 or fields[2] != b"0":
            return None
        mode, oid = fields[0], fields[1]
    else:
        if len(fields) != 3 or fields[1] != b"blob":
            return None
        mode, oid = fields[0], fields[2]
    try:
        return mode.decode("ascii"), oid.decode("ascii")
    except UnicodeError:
        return None


def source_info(source, *, include_entrypoint=None):
    source = Path(source).expanduser().resolve(strict=True)
    if not source.is_dir() or not (source / ".git").is_dir():
        raise InstallError("Select the local ordinary TEST uk-aq-ops checkout")
    top = git(source, "rev-parse", "--show-toplevel")
    if top.returncode or Path(top.stdout.decode("utf-8", "replace").strip()).resolve() != source:
        raise InstallError("The installer source is not the TEST Ops repository root")
    origin = git(source, "config", "--local", "--no-includes", "--get-all", "remote.origin.url")
    expected = {"https://github.com/TEST-uk-aq/uk-aq-ops", "https://github.com/TEST-uk-aq/uk-aq-ops.git",
                "git@github.com:TEST-uk-aq/uk-aq-ops", "git@github.com:TEST-uk-aq/uk-aq-ops.git",
                "ssh://git@github.com/TEST-uk-aq/uk-aq-ops", "ssh://git@github.com/TEST-uk-aq/uk-aq-ops.git"}
    if origin.returncode or origin.stdout.decode("utf-8", "replace").strip() not in expected:
        raise InstallError("TEST Ops local origin does not match its registered source identity")
    head = git(source, "rev-parse", "--verify", "HEAD^{commit}")
    if head.returncode:
        raise InstallError("TEST Ops source has no resolvable commit")
    revision = head.stdout.decode().strip()
    if include_entrypoint is None:
        include_entrypoint = (source / ENTRYPOINT).exists()
    hashes = {}
    dirty = set()
    for name in FILES:
        path = source / "local/overnight_development" / name
        if not path.is_file() or path.is_symlink() or path.stat().st_size > 5_000_000:
            raise InstallError("Reviewed runtime source set is incomplete or unsafe")
        body = path.read_bytes()
        rel = "local/overnight_development/" + name
        committed_entry = git_entry(source, revision, rel)
        indexed_entry = git_entry(source, revision, rel, index=True)
        committed = git(source, "show", f"{revision}:{rel}") if committed_entry else None
        if committed_entry is None or committed is None or committed.returncode:
            raise InstallError("A selected runtime input is absent from the pinned committed revision")
        if (indexed_entry != committed_entry or body != committed.stdout or
                bool(path.stat().st_mode & 0o111) != (committed_entry[0] == "100755")):
            dirty.add(rel)
        try:
            if name.endswith(".py"):
                compile(body.decode("utf-8"), name, "exec")
            elif name.endswith(".json"):
                json.loads(body)
        except (UnicodeError, SyntaxError, ValueError):
            raise InstallError("A selected runtime source file failed structural validation") from None
        hashes[name] = sha(body)
    entrypoint_hash = None
    if include_entrypoint:
        path = source / ENTRYPOINT
        if (not path.is_file() or path.is_symlink() or path.stat().st_size > 100_000 or
                not os.access(path, os.X_OK)):
            raise InstallError("The repository-root installer source is missing or unsafe")
        committed_entry = git_entry(source, revision, ENTRYPOINT)
        indexed_entry = git_entry(source, revision, ENTRYPOINT, index=True)
        committed = git(source, "show", f"{revision}:{ENTRYPOINT}") if committed_entry else None
        if committed_entry is None or committed is None or committed.returncode:
            raise InstallError("The repository-root installer is absent from the pinned committed revision")
        body = path.read_bytes()
        if (indexed_entry != committed_entry or body != committed.stdout or
                bool(path.stat().st_mode & 0o111) != (committed_entry[0] == "100755")):
            dirty.add(ENTRYPOINT)
        syntax = subprocess.run(["/bin/sh", "-n", str(path)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
        if syntax.returncode:
            raise InstallError("The repository-root installer failed shell syntax validation")
        entrypoint_hash = sha(body)
    dirty = sorted(dirty)
    identity_fields = {"revision": revision, "files": hashes, "dirty": dirty}
    if entrypoint_hash is not None:
        identity_fields["installer_entrypoint_sha256"] = entrypoint_hash
    identity = sha(json.dumps(identity_fields, sort_keys=True).encode())
    return source / "local/overnight_development", revision, hashes, dirty, identity, entrypoint_hash


def private_root():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = ROOT.lstat()
    if ROOT.resolve() != ROOT or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InstallError("Private Luna installation root is not safe")
    return ROOT


def version_root():
    root = private_root()
    versions = root / "versions"
    versions.mkdir(mode=0o700, exist_ok=True)
    info = versions.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InstallError("Version storage is not private")
    return versions


def atomic_link(link, target):
    temp = link.parent / f".{link.name}.{uuid4().hex}.new"
    try:
        os.symlink(os.path.relpath(target, link.parent), temp)
        os.replace(temp, link)
        directory = os.open(link.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)


def inspect(args):
    _, revision, hashes, dirty, identity, entrypoint_hash = source_info(args.source)
    emit({"status": "review_required", "installer_version": VERSION, "profile": args.profile,
          "revision": revision, "source_sha256": identity, "changed_runtime_files": dirty,
          "installer_entrypoint_sha256": entrypoint_hash,
          "runtime_files": len(hashes), "structural_validation": "passed",
          "hash_pinned_dependencies": [{"file": name, "sha256": hashes[name]} for name in PROFILES[args.profile]],
          "intended_mcp": {"identifier": "uk-aq-luna", "name": "UK AQ Luna Development Controller",
                           "command": "~/.local/bin/luna", "args": ["mcp"]},
          "activation": "not performed"})


def validate_version(target):
    target_info = target.lstat()
    if not stat.S_ISDIR(target_info.st_mode) or target_info.st_uid != os.getuid() or target_info.st_mode & 0o077:
        raise InstallError("Prepared version directory is not private")
    marker_path = target / "luna-installation.json"
    info = marker_path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InstallError("Prepared version marker is not private")
    marker = json.loads(marker_path.read_text(encoding="utf-8"))
    if not isinstance(marker, dict):
        raise InstallError("Prepared version marker is invalid")
    files = marker.get("files")
    revision = marker.get("revision")
    profile = marker.get("profile")
    identity = marker.get("source_sha256")
    entrypoint_hash = marker.get("installer_entrypoint_sha256")
    required_files = set(FILES) if marker.get("installer_version") == VERSION else set(FILES) - STAGE1_FILES
    if (marker.get("schema") != "uk-aq-luna-installation.v1" or profile not in PROFILES or
            not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision) or
            not isinstance(identity, str) or not re.fullmatch(r"[0-9a-f]{64}", identity) or
            (entrypoint_hash is not None and
             (not isinstance(entrypoint_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", entrypoint_hash))) or
            not isinstance(files, dict) or not required_files <= set(files) or len(files) > 128):
        raise InstallError("Prepared version marker is invalid or lacks required runtime modules")
    if any(not isinstance(name, str) or not re.fullmatch(
            r"(?:overnight(?:_[a-z0-9_]+)?\.py|oscar_[a-z0-9_]+\.py|install_luna\.py|requirements-[a-z0-9-]+\.txt|[a-z0-9-]+\.example\.json)", name)
           for name in files):
        raise InstallError("Prepared version includes an unsupported runtime path")
    identity_fields = {"revision": revision, "files": files, "dirty": []}
    if entrypoint_hash is not None:
        identity_fields["installer_entrypoint_sha256"] = entrypoint_hash
    computed = sha(json.dumps(identity_fields, sort_keys=True).encode())
    if computed != identity or target.name != f"{revision[:12]}-{profile}-{identity[:12]}":
        raise InstallError("Prepared version identity does not match its reviewed clean-source manifest")
    for name, expected in files.items():
        path = target / name
        if (not isinstance(expected, str) or len(expected) != 64 or
                any(char not in "0123456789abcdef" for char in expected) or
                not path.is_file() or path.is_symlink() or sha(path.read_bytes()) != expected):
            raise InstallError("Prepared runtime source integrity check failed")
    return marker


def installation_step(stage, argv, timeout):
    # Do not expose package-manager output or credential-bearing configuration.
    print(f"Luna installer: {stage}", file=sys.stderr, flush=True)
    try:
        env = _safe_environment()
        command_path = Path(argv[0])
        if command_path.is_absolute():
            env["PATH"] = str(command_path.parent) + ":" + env["PATH"]
        subprocess.run(argv, check=True, timeout=timeout, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    except subprocess.CalledProcessError as exc:
        raise InstallError(f"{stage} failed (exit {exc.returncode})") from None
    except subprocess.TimeoutExpired:
        raise InstallError(f"{stage} timed out") from None
    except OSError:
        raise InstallError(f"{stage} could not start") from None


def prepare(args, *, include_entrypoint=None, emit_result=True):
    if sys.version_info[:2] != (3, 14):
        raise InstallError("Use reviewed CPython 3.14 for the platform hash-pinned runtime")
    source, revision, hashes, dirty, identity, entrypoint_hash = source_info(
        args.source, include_entrypoint=include_entrypoint)
    if args.source_sha256 != identity:
        inspect(args)
        raise InstallError("Review the exact source digest, then repeat with --source-sha256")
    if dirty:
        raise InstallError("Prepare only a committed clean runtime source set")
    uv = shutil.which("uv")
    if uv is None:
        raise InstallError("Install the reviewed uv executable and make it available on PATH")
    uv = str(Path(uv).resolve(strict=True))
    root = private_root()
    versions = version_root()
    version = f"{revision[:12]}-{args.profile}-{identity[:12]}"
    final = versions / version
    if os.path.lexists(final):
        marker = validate_version(final)
        if (marker["revision"] != revision or marker["profile"] != args.profile or
                marker["source_sha256"] != identity):
            raise InstallError("An existing prepared version does not match this exact source")
        result = {"status": "prepared_reused", "version": version, "profile": args.profile,
                  "source_sha256": identity, "dependencies": [{"file": name, "sha256": hashes[name]}
                                                               for name in PROFILES[args.profile]],
                  "structural_validation": "passed", "activation": "not performed"}
        if emit_result:
            emit(result)
        return version
    temp = Path(tempfile.mkdtemp(prefix=".luna-prepare-", dir=versions))
    try:
        os.chmod(temp, 0o700)
        for rel, expected in hashes.items():
            body = (source / rel).read_bytes()
            if sha(body) != expected:
                raise InstallError("Runtime source changed during private installation")
            out = temp / rel
            out.write_bytes(body)
            os.chmod(out, 0o700 if rel.endswith(".py") else 0o600)
        installation_step("virtual environment creation",
                          [sys.executable, "-m", "venv", str(temp / "venv")], 90)
        python = runtime_python(temp)
        requirements = [str(temp / name) for name in PROFILES[args.profile]]
        installation_step("hash-pinned dependency synchronisation",
                          [uv, "--no-config", "pip", "sync", "--python", str(python),
                           "--require-hashes",
                           "--default-index", "https://pypi.org/simple", *requirements], 600)
        installation_step("dependency compatibility check",
                          [uv, "--no-config", "pip", "check", "--python", str(python)], 90)
        current_source = source_info(args.source, include_entrypoint=include_entrypoint)
        if (current_source[1], current_source[2], current_source[3], current_source[4]) != (
                revision, hashes, dirty, identity):
            raise InstallError("Committed installation source changed during preparation")
        marker = {"schema": "uk-aq-luna-installation.v1", "installer_version": VERSION,
                  "profile": args.profile, "revision": revision, "source_sha256": identity,
                  "files": hashes, "created_at": datetime.now(timezone.utc).isoformat()}
        if entrypoint_hash is not None:
            marker["installer_entrypoint_sha256"] = entrypoint_hash
        marker_path = temp / "luna-installation.json"
        marker_path.write_text(json.dumps(marker, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        os.chmod(marker_path, 0o600)
        # Parsing source alone cannot detect a missing packaged import. Exercise
        # the actual installed entry points without loading any private binding.
        for entrypoint in ("overnight.py", "overnight_manager_mcp.py", "overnight_delegation_server.py",
                           "oscar_mcp.py"):
            installation_step(f"packaged entry point check: {entrypoint}",
                              [str(python), "-E", "-s", "-B", str(temp / entrypoint), "--help"], 30)
        os.rename(temp, final)
    except Exception:
        shutil.rmtree(temp, ignore_errors=True)
        raise
    if emit_result:
        emit({"status": "prepared", "version": version, "profile": args.profile,
              "source_sha256": identity, "dependencies": [{"file": name, "sha256": hashes[name]}
                                                           for name in PROFILES[args.profile]],
              "structural_validation": "passed",
              "intended_mcp": {"identifier": "uk-aq-luna", "name": "UK AQ Luna Development Controller",
                               "command": "~/.local/bin/luna", "args": ["mcp"]},
              "activation": "not performed"})
    return version


def launcher_text():
    return '''#!/bin/sh
# uk-aq-luna-managed-launcher
ROOT="$HOME/.local/share/uk-aq-overnight"
TARGET=$(CDPATH= cd -P "$ROOT/current" 2>/dev/null && pwd -P) || {
  echo "Luna is not activated" >&2
  exit 1
}
PY="$TARGET/venv/bin/python"
if [ ! -r "$TARGET/luna-installation.json" ]; then echo "Luna is not activated" >&2; exit 1; fi
case "$1" in
  version|status) exec "$PY" -E -s -B "$TARGET/install_luna.py" status ;;
  activate) [ "$#" -eq 2 ] || exit 2; exec "$PY" -E -s -B "$TARGET/install_luna.py" activate "$2" ;;
  rollback) exec "$PY" -E -s -B "$TARGET/install_luna.py" rollback ;;
  mcp) exec "$PY" -E -s -B "$TARGET/overnight_manager_mcp.py" --settings "$HOME/.config/uk-aq-overnight/manager.json" ;;
  *) exec "$PY" -E -s -B "$TARGET/overnight.py" --root "$HOME/.local/state/uk-aq-overnight" --operator "$HOME/.config/uk-aq-overnight/operator.json" "$@" ;;
esac
'''


def launcher_snapshot():
    if not os.path.lexists(BIN):
        return None
    info = BIN.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
        raise InstallError("~/.local/bin/luna is not a managed regular launcher")
    body = BIN.read_bytes()
    if b"uk-aq-luna-managed-launcher" not in body:
        raise InstallError("~/.local/bin/luna already exists and is not Luna-managed")
    return body, stat.S_IMODE(info.st_mode)


def install_cli():
    BIN.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = BIN.parent
    if parent.resolve() != parent or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o022:
        raise InstallError("~/.local/bin is not a canonical operator-owned PATH directory")
    launcher_snapshot()
    fd, name = tempfile.mkstemp(prefix=".luna-", suffix=".new", dir=parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(launcher_text())
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, 0o755)
        os.replace(temp, BIN)
        directory = os.open(parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)


def link_snapshot(path):
    if not os.path.lexists(path):
        return None
    if not path.is_symlink():
        raise InstallError("Activation link collides with an existing local file")
    return os.readlink(path)


def restore_link(path, value):
    if value is None:
        if os.path.lexists(path):
            if not path.is_symlink():
                raise InstallError("Activation recovery found an unexpected local file")
            path.unlink()
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        return
    temp = path.parent / f".{path.name}.{uuid4().hex}.restore"
    try:
        os.symlink(value, temp)
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)


def restore_launcher(snapshot):
    if snapshot is None:
        if os.path.lexists(BIN):
            if BIN.is_symlink() or not BIN.is_file():
                raise InstallError("Launcher recovery found an unexpected local file")
            BIN.unlink()
            directory = os.open(BIN.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        return
    body, mode = snapshot
    fd, name = tempfile.mkstemp(prefix=".luna-restore-", dir=BIN.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(body)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, mode)
        os.replace(temp, BIN)
        directory = os.open(BIN.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)


def activation_snapshot(root=None):
    root = root or ROOT
    status(emit_result=False)
    return {"current": link_snapshot(root / "current"),
            "previous": link_snapshot(root / "previous"),
            "launcher": launcher_snapshot()}


def recover_activation(before, target):
    target = Path(target).resolve(strict=True)
    prior = None
    if before["current"] is not None:
        prior = (ROOT / "current").parent.joinpath(before["current"]).resolve(strict=True)
    expected_current = os.path.relpath(target, ROOT)
    expected_previous = (os.path.relpath(prior, ROOT)
                         if prior is not None and prior != target else before["previous"])
    observed_current = link_snapshot(ROOT / "current")
    observed_previous = link_snapshot(ROOT / "previous")
    expected_launcher = (launcher_text().encode("utf-8"), 0o755)
    observed_launcher = launcher_snapshot()
    if (observed_current not in (before["current"], expected_current) or
            observed_previous not in (before["previous"], expected_previous) or
            observed_launcher not in (before["launcher"], expected_launcher)):
        raise InstallError("Activation state changed unexpectedly; automatic recovery was withheld")
    restore_link(ROOT / "current", before["current"])
    restore_link(ROOT / "previous", before["previous"])
    restore_launcher(before["launcher"])


def _target_for_version(version):
    root = private_root()
    versions = version_root().resolve(strict=True)
    target = (versions / version).resolve(strict=True)
    if target.parent != versions:
        raise InstallError("Select an exact prepared version")
    info = target.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InstallError("Prepared version directory is not private")
    return root, target, validate_version(target)


def switch_target(version, *, expected_identity=None):
    root, target, marker = _target_for_version(version)
    if expected_identity is not None and marker["source_sha256"] != expected_identity:
        raise InstallError("Prepared version identity changed before activation")
    current, previous = root / "current", root / "previous"
    previous_value = link_snapshot(previous)
    current_value = link_snapshot(current)
    versions = (root / "versions").resolve(strict=True)
    if previous_value is not None and previous.resolve(strict=True).parent != versions:
        raise InstallError("The previous link points outside retained Luna versions")
    old = None
    if current_value is not None:
        old = (current.parent / current_value).resolve(strict=True)
        if old.parent != versions:
            raise InstallError("The current link points outside retained Luna versions")
    if old != target:
        if old is not None:
            atomic_link(previous, old)
        install_cli()
        atomic_link(current, target)
    elif not BIN.is_file() or BIN.is_symlink() or BIN.read_text(encoding="utf-8") != launcher_text():
        install_cli()
    return marker


def activate(version, *, expected_identity=None, guarded=False, server_bindings=None):
    root, target, marker = _target_for_version(version)
    profile = marker["profile"]
    guard = nullcontext(None) if guarded else activation_guard(profile)
    with guard as lock_scope:
        locked_root, locked_target, locked_marker = _target_for_version(version)
        if (locked_root != root or locked_target != target or locked_marker["source_sha256"] != marker["source_sha256"] or
                locked_marker["profile"] != profile):
            raise InstallError("The prepared runtime changed while activation locks were acquired")
        active, active_marker = current_target()
        if active_marker and active_marker["profile"] != profile:
            raise InstallError("The selected profile differs from the existing installation")
        bindings = (server_bindings if server_bindings is not None else
                    lock_scope["server_bindings"] if lock_scope is not None else
                    _forced_server_bindings() if profile == "full-controller" else [])
        before = activation_snapshot(root)
        try:
            marker = switch_target(version, expected_identity=expected_identity)
            active, active_marker = current_target()
            if active != target or active_marker["source_sha256"] != marker["source_sha256"]:
                raise InstallError("The selected runtime is not the active verified version")
            verification = verify_runtime(active, profile, server_bindings=bindings, via_launcher=True)
        except Exception:
            try:
                recover_activation(before, target)
            except Exception:
                raise InstallError("Activation failed and exact prior-state recovery was incomplete") from None
            raise InstallError("Activation verification failed; the exact prior activation was restored") from None
    return {"status": "activated", "version": version, "profile": profile,
            "verification": verification, "cli": "~/.local/bin/luna"}


def status(*, emit_result=True):
    root = ROOT
    if os.path.lexists(root):
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise InstallError("Private Luna installation root is not safe")
    current, previous = root / "current", root / "previous"
    versions = root / "versions"
    if os.path.lexists(versions):
        version_info = versions.lstat()
        if (not stat.S_ISDIR(version_info.st_mode) or version_info.st_uid != os.getuid() or
                version_info.st_mode & 0o077 or versions.resolve(strict=True) != versions):
            raise InstallError("Version storage is not private")
    active_path = current.resolve(strict=True) if current.is_symlink() else None
    versions_resolved = versions.resolve(strict=True) if versions.exists() else None
    if active_path is not None and (versions_resolved is None or active_path.parent != versions_resolved):
        raise InstallError("The current link points outside retained Luna versions")
    active_marker = validate_version(active_path) if active_path else None
    if os.path.lexists(current) and not current.is_symlink():
        raise InstallError("The current activation path is not a symbolic link")
    prior_path = previous.resolve(strict=True) if previous.is_symlink() else None
    if os.path.lexists(previous) and not previous.is_symlink():
        raise InstallError("The previous activation path is not a symbolic link")
    if prior_path is not None and (versions_resolved is None or prior_path.parent != versions_resolved):
        raise InstallError("The previous link points outside retained Luna versions")
    prepared = sorted(p.name for p in versions.iterdir() if p.is_dir()) if versions.is_dir() else []
    try:
        launcher = launcher_snapshot()
    except InstallError:
        cli_state = "conflict"
    else:
        cli_state = ("ready" if launcher and launcher[0].decode("utf-8") == launcher_text()
                     and os.access(BIN, os.X_OK) else
                     "outdated" if launcher and os.access(BIN, os.X_OK) else "missing")
    result = {"installer_version": VERSION, "active": active_path.name if active_path else None,
              "active_revision": active_marker.get("revision") if active_marker else None,
              "active_profile": active_marker.get("profile") if active_marker else None,
              "active_source_sha256": active_marker.get("source_sha256") if active_marker else None,
              "previous": prior_path.name if prior_path else None, "prepared_versions": prepared,
              "permanent_cli": cli_state}
    if emit_result:
        emit(result)
    return result


def rollback(*, guarded=False, verify=True):
    root = private_root()
    current, previous = root / "current", root / "previous"
    active_before, active_marker_before = current_target()
    if active_before is None or active_marker_before is None:
        raise InstallError("No active Luna runtime is available to roll back")
    profile = active_marker_before["profile"]
    guard = nullcontext(None) if guarded else activation_guard(profile)
    with guard as lock_scope:
        active, active_marker = current_target()
        if (active != active_before or active_marker is None or
                active_marker["source_sha256"] != active_marker_before["source_sha256"] or
                active_marker["profile"] != profile):
            raise InstallError("The current Luna installation changed while rollback locks were acquired")
        if not previous.is_symlink():
            raise InstallError("No retained previous runtime is available")
        target = previous.resolve(strict=True)
        if target.parent != (root / "versions").resolve(strict=True):
            raise InstallError("The previous link points outside retained Luna versions")
        marker = validate_version(target)
        if marker["profile"] != profile:
            raise InstallError("Rollback target has a different installation profile")
        bindings = (lock_scope["server_bindings"] if lock_scope is not None else
                    _forced_server_bindings() if profile == "full-controller" else [])
        snapshot = activation_snapshot(root)
        try:
            switch_target(target.name, expected_identity=marker["source_sha256"])
            if verify:
                active, active_marker = current_target()
                if active != target or active_marker["source_sha256"] != marker["source_sha256"]:
                    raise InstallError("The rollback target is not the active verified version")
                verification = verify_runtime(target, profile, server_bindings=bindings, via_launcher=True)
            else:
                verification = None
        except Exception:
            try:
                recover_activation(snapshot, target)
            except Exception:
                raise InstallError("Rollback verification failed and exact activation recovery was incomplete") from None
            raise InstallError("Rollback verification failed; the exact prior activation was restored") from None
    stale_pins = [binding["version"] for binding in bindings
                  if not binding["current"] and binding["version"] != target.name]
    return {"status": "rolled_back", "version": target.name, "profile": profile,
            "verification": verification,
            "restricted_ssh_pin": "manual update required" if stale_pins else
            "current or already aligned" if bindings else "not configured or not applicable",
            "manual_actions": (["Review and update any version-pinned Pro authorized_keys command separately"]
                               if stale_pins else []) +
            ["Restart open Codex desktop and VS Code manually if they should load the restored runtime"]}


def private_json(path, *, limit=2_000_000):
    path = Path(path).expanduser()
    try:
        info = path.lstat()
        parent = path.parent.resolve(strict=True)
        parent_info = parent.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or
                info.st_nlink != 1 or parent != path.parent or parent_info.st_uid != os.getuid() or
                parent_info.st_mode & 0o077):
            raise InstallError("A required private local binding is not safe")
        with path.open("rb") as handle:
            data = handle.read(limit + 1)
    except FileNotFoundError:
        raise InstallError("A required private local binding is unavailable") from None
    except OSError:
        raise InstallError("A required private local binding could not be checked") from None
    if len(data) > limit:
        raise InstallError("A required private local binding exceeds its size limit")
    try:
        value = json.loads(data)
    except (UnicodeError, ValueError):
        raise InstallError("A required private local binding is invalid") from None
    if not isinstance(value, dict):
        raise InstallError("A required private local binding is invalid")
    return value


def private_directory(path):
    path = Path(path).expanduser().resolve()
    parts = {part.casefold() for part in path.parts}
    if any(part.startswith("dropbox") for part in parts) or parts & {"cloudstorage", "mobile documents"}:
        raise InstallError("Controller state must remain outside synchronised storage")
    try:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
    except OSError:
        raise InstallError("Controller state directory could not be checked") from None
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or
            path.resolve(strict=True) != path):
        raise InstallError("Controller state directory is not private")
    return path


def _absolute_setting(value):
    if not isinstance(value, str) or not value:
        raise InstallError("A required private local binding is invalid")
    path = Path(value).expanduser()
    if not path.is_absolute():
        raise InstallError("A required private local binding is invalid")
    return path.resolve()


def _operator_checkout_roots(operator_path):
    operator = private_json(operator_path)
    catalogue_path = _absolute_setting(operator.get("catalogue"))
    catalogue = private_json(catalogue_path)
    toolbox = catalogue.get("toolbox", {})
    resolved = toolbox.get("resolved_catalogue", {}) if isinstance(toolbox, dict) else {}
    repositories = (resolved.get("repositories") if isinstance(resolved, dict) else None)
    if repositories is None:
        repositories = catalogue.get("repositories", {})
    if not isinstance(repositories, dict) or len(repositories) > 100:
        raise InstallError("Registered local TEST checkout scope could not be checked safely")
    roots = set()
    for entry in repositories.values():
        if not isinstance(entry, dict):
            raise InstallError("Registered local TEST checkout scope could not be checked safely")
        local = entry.get("local_checkout")
        if local is None:
            continue
        if not isinstance(local, dict):
            raise InstallError("Registered local TEST checkout scope could not be checked safely")
        root = _absolute_setting(local.get("root"))
        roots.add(root)
    return roots


def _operator_codex_locks(operator_path):
    operator = private_json(operator_path)
    config_path = _absolute_setting(operator.get("controller_config"))
    config = private_json(config_path)
    codex_home = _absolute_setting(config.get("codex_home"))
    return {codex_home / "overnight.lock"}


def _forced_server_bindings():
    authorized = Path.home() / ".ssh/authorized_keys"
    ssh_dir = authorized.parent
    if not os.path.lexists(ssh_dir):
        return []
    try:
        ssh_info = ssh_dir.lstat()
    except OSError:
        raise InstallError("Restricted Pro delegation binding could not be inspected safely") from None
    if (not stat.S_ISDIR(ssh_info.st_mode) or ssh_info.st_uid != os.getuid() or
            ssh_info.st_mode & 0o077 or ssh_dir.resolve(strict=True) != ssh_dir):
        raise InstallError("Restricted Pro delegation binding could not be inspected safely")
    try:
        info = authorized.lstat()
    except FileNotFoundError:
        return []
    except OSError:
        raise InstallError("Restricted Pro delegation binding could not be inspected safely") from None
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or
            info.st_size > 256_000):
        raise InstallError("Restricted Pro delegation binding could not be inspected safely")
    try:
        text = authorized.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        raise InstallError("Restricted Pro delegation binding could not be inspected safely") from None
    result = []
    pattern = re.compile(r'(?:^|,)command="((?:[^"\\]|\\.)*)"')
    for line in text.splitlines():
        match = pattern.search(line)
        if not match:
            continue
        command = re.sub(r'\\(["\\])', r'\1', match.group(1))
        if DELEGATION_SERVER not in command:
            continue
        try:
            words = shlex.split(command)
        except ValueError:
            raise InstallError("Restricted Pro delegation binding could not be inspected safely") from None
        try:
            script_index = next(i for i, word in enumerate(words) if word.endswith("/" + DELEGATION_SERVER))
            settings_index = words.index("--settings")
            settings = words[settings_index + 1]
        except (StopIteration, ValueError, IndexError):
            raise InstallError("Restricted Pro delegation binding could not be inspected safely") from None
        version_match = re.search(r"/versions/([^/]+)/" + re.escape(DELEGATION_SERVER) + r"$", words[script_index])
        current_bound = re.search(r"/current/" + re.escape(DELEGATION_SERVER) + r"$", words[script_index]) is not None
        result.append({"version": version_match.group(1) if version_match else None,
                       "current": current_bound, "settings": Path(settings).expanduser()})
    return result


def activation_inputs(profile=None):
    states = {Path.home() / ".local/state/uk-aq-overnight"}
    roots = set()
    operation_locks = set()
    manager_present = os.path.lexists(MANAGER_SETTINGS)
    manager_state = None
    server_bindings = []
    if manager_present:
        manager = private_json(MANAGER_SETTINGS, limit=8192)
        if type(manager.get("version")) is not int or manager["version"] != 1:
            raise InstallError("Local Luna manager binding is unsupported")
        manager_state = _absolute_setting(manager.get("state"))
        states.add(manager_state)
        operator = _absolute_setting(manager.get("operator"))
        roots.update(_operator_checkout_roots(operator))
        if profile == "full-controller":
            operation_locks.update(_operator_codex_locks(operator))
    if profile == "full-controller":
        server_bindings = _forced_server_bindings()
        for binding in server_bindings:
            server = private_json(binding["settings"], limit=8192)
            if type(server.get("version")) is not int or server["version"] != 1:
                raise InstallError("Restricted Pro delegation binding is unsupported")
            server_state = _absolute_setting(server.get("state"))
            if manager_state is not None and server_state != manager_state:
                raise InstallError("The Pro manager and restricted server must share one controller state")
            states.add(server_state)
            operator = _absolute_setting(server.get("operator"))
            roots.update(_operator_checkout_roots(operator))
            operation_locks.update(_operator_codex_locks(operator))
    return states, roots, manager_present, server_bindings, operation_locks


def activation_guard(profile=None):
    from overnight_checkout import checkout_lock
    from overnight_policy import fingerprint
    from overnight_state import lock

    @contextmanager
    def guarded():
        inputs = activation_inputs(profile)
        states, roots, manager_present, server_bindings, operation_locks = inputs
        with ExitStack() as stack:
            state_dirs = [private_directory(state_path) for state_path in sorted(states, key=str)]

            def enter_lock(lock_path, message, *, reservation_kind="controller"):
                if os.path.lexists(lock_path):
                    info = lock_path.lstat()
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                            info.st_mode & 0o077 or info.st_nlink != 1):
                        raise InstallError(message)
                try:
                    stack.enter_context(lock(lock_path, reservation_kind=reservation_kind))
                except OSError:
                    raise InstallError(message) from None

            # Admission and execution use initial-launch -> execution slot ->
            # controller -> checkout -> Codex -> proposals.
            for state in state_dirs:
                enter_lock(state / "queue-dispatch.lock", "Stop the dispatcher before runtime activation or rollback")
                enter_lock(state / "initial-launch.lock", "Controller admission lock file is not private")
            for state in state_dirs:
                slots = private_directory(state / "execution-slots")
                for slot in (1, 2):
                    enter_lock(slots / f"slot-{slot}.lock", "Controller execution slot is active")
            for state in state_dirs:
                enter_lock(state / "controller.lock", "Controller lock file is not private")
            lock_dir = Path.home() / ".local/state/uk-aq-overnight-checkout-locks"
            known_lock_paths = set()
            for root in sorted(roots, key=str):
                lock_path = lock_dir / (fingerprint(str(root)) + ".lock")
                known_lock_paths.add(lock_path)
                if os.path.lexists(lock_path):
                    info = lock_path.lstat()
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                            info.st_mode & 0o077 or info.st_nlink != 1):
                        raise InstallError("Local checkout reservation file is not private")
                try:
                    stack.enter_context(checkout_lock(root))
                except OSError:
                    raise InstallError("Local checkout reservation could not be acquired") from None
            if os.path.lexists(lock_dir):
                directory_info = lock_dir.lstat()
                if (not stat.S_ISDIR(directory_info.st_mode) or directory_info.st_uid != os.getuid() or
                        directory_info.st_mode & 0o077 or lock_dir.resolve(strict=True) != lock_dir):
                    raise InstallError("Local checkout reservation directory is not private")
                for lock_path in sorted(lock_dir.glob("*.lock")):
                    if lock_path in known_lock_paths:
                        continue
                    info = lock_path.lstat()
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                            info.st_mode & 0o077 or info.st_nlink != 1):
                        raise InstallError("Local checkout reservation file is not private")
                    enter_lock(lock_path, "Local checkout reservation could not be acquired",
                               reservation_kind="checkout")
            for lock_path in sorted(operation_locks, key=str):
                state = private_directory(lock_path.parent)
                lock_path = state / lock_path.name
                enter_lock(lock_path, "Local Codex operation lock is not private")
            for state in state_dirs:
                enter_lock(state / "proposals.lock", "Controller admission lock file is not private")
            refreshed = activation_inputs(profile)
            if refreshed != inputs:
                raise InstallError("Activation configuration or reservation scope changed while locks were acquired")
            for state in state_dirs:
                check_quiescent(state)
            yield {"manager_configured": manager_present, "server_bindings": server_bindings}
    return guarded()


def check_quiescent(state_root=None):
    database = Path(state_root or (Path.home() / ".local/state/uk-aq-overnight")) / "state.sqlite3"
    if not os.path.lexists(database):
        return
    try:
        info = database.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                info.st_mode & 0o077 or info.st_nlink != 1):
            raise InstallError("Controller state is not a private regular file")
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=2)
        try:
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if not tables:
                return
            required = {"runs", "tasks", "experiments", "invocations", "operations", "git_journal", "controls"}
            if not required <= tables:
                raise InstallError("Controller state cannot prove that all work is quiescent")
            rows = connection.execute("SELECT id,status FROM runs LIMIT 10001").fetchall()
            if len(rows) > 10000:
                raise InstallError("Controller state exceeds its safe quiescence-check limit")
            if "controller_queue" in tables:
                queued = connection.execute("SELECT 1 FROM controller_queue WHERE status IN "
                                             "('queued','waiting','starting','running','cancelling') LIMIT 1").fetchone()
                if queued:
                    raise InstallError("A persistent queue task may still be active or waiting")
                for table in ("execution_reservations", "repository_reservations"):
                    if table in tables and connection.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
                        raise InstallError("A persistent queue reservation needs safe reconciliation")
            safe_terminal = {"completed", "stopped", "failed", "retained", "blocked", "exhausted", "cancelled"}
            if any(row[1] not in safe_terminal for row in rows):
                raise InstallError("A controller or delegated job may be active or resumable")
            invocation_columns = {row[1] for row in connection.execute("PRAGMA table_info(invocations)")}
            settled = " AND reconciled_at IS NULL" if "reconciled_at" in invocation_columns else ""
            unfinished = connection.execute("SELECT 1 FROM invocations WHERE (finished IS NULL OR exit_code IS NULL)" + settled + " LIMIT 1").fetchone()
            operations = connection.execute("""SELECT 1 FROM operations WHERE
                status IN ('pending','unknown','needs_rollback') OR finished IS NULL LIMIT 1""").fetchone()
            journal = connection.execute("""SELECT 1 FROM git_journal WHERE
                state='pending' OR resolved IS NULL LIMIT 1""").fetchone()
            controls = connection.execute("SELECT 1 FROM controls WHERE state='sending' LIMIT 1").fetchone()
            if any((unfinished, operations, journal, controls)):
                raise InstallError("A controller or delegated job may be active or require recovery")
        finally:
            connection.close()
    except InstallError:
        raise
    except (OSError, sqlite3.Error):
        raise InstallError("Controller state could not be checked safely") from None


def _safe_environment(target=None):
    path = "/usr/bin:/bin:/usr/sbin:/sbin"
    if target is not None:
        path = str(target / "venv/bin") + ":" + path
    return {"PATH": path, "HOME": str(Path.home()), "PYTHONNOUSERSITE": "1",
            "PYTHONDONTWRITEBYTECODE": "1", "UV_NO_CONFIG": "1"}


def _silent(argv, *, timeout=30, input_data=None, capture=False, target=None):
    try:
        result = subprocess.run(argv, input=input_data, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=timeout, env=_safe_environment(target),
                                stdin=subprocess.DEVNULL if input_data is None else None)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode:
        return None
    if capture and len(result.stdout) > 2_000_000:
        return None
    return result.stdout if capture else True


def _approved_homebrew_cellar(path, info):
    if (path not in HOMEBREW_CELLARS or not stat.S_ISDIR(info.st_mode) or
            info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o775):
        return False
    try:
        prefix = path.parent
        prefix_info = prefix.lstat()
        if (not stat.S_ISDIR(prefix_info.st_mode) or prefix.resolve(strict=True) != prefix or
                prefix_info.st_mode & 0o022):
            return False
    except OSError:
        return False
    group = _silent(["/usr/bin/stat", "-f", "%Sg", str(path)], timeout=3, capture=True)
    return group is not None and group.strip() == b"admin"


def _check_interpreter_ancestor(path, info):
    if not stat.S_ISDIR(info.st_mode):
        raise InstallError("Resolved interpreter ancestor is not a directory")
    if info.st_mode & stat.S_IWOTH:
        raise InstallError("Resolved interpreter ancestor is world-writable")
    if info.st_mode & stat.S_IWGRP:
        if path in HOMEBREW_CELLARS:
            if not _approved_homebrew_cellar(path, info):
                raise InstallError(
                    "Homebrew Cellar group-write permissions do not match the reviewed operator/admin 0775 layout")
        else:
            raise InstallError("Resolved interpreter ancestor is group-writable outside a standard Homebrew Cellar")


def runtime_python(target):
    target = Path(target)
    venv = target / "venv"
    bindir = venv / "bin"
    interpreter = bindir / "python"
    for label, directory in (("virtual environment", venv), ("virtual environment bin", bindir)):
        try:
            info = directory.lstat()
        except OSError:
            raise InstallError(f"Prepared runtime {label} directory is missing or cannot be inspected") from None
        if not stat.S_ISDIR(info.st_mode):
            raise InstallError(f"Prepared runtime {label} path is not a real directory")
        if info.st_uid != os.getuid():
            raise InstallError(f"Prepared runtime {label} directory is not owned by the current operator")
        if info.st_mode & stat.S_IWOTH:
            raise InstallError(f"Prepared runtime {label} directory is world-writable")
        if info.st_mode & stat.S_IWGRP:
            raise InstallError(f"Prepared runtime {label} directory is group-writable")
        try:
            if directory.resolve(strict=True) != directory:
                raise InstallError(f"Prepared runtime {label} directory is not canonical")
        except OSError:
            raise InstallError(f"Prepared runtime {label} directory cannot be resolved") from None
    try:
        link = interpreter.lstat()
    except OSError:
        raise InstallError("Prepared runtime Python link is missing or cannot be inspected") from None
    if stat.S_ISLNK(link.st_mode):
        if link.st_uid != os.getuid():
            raise InstallError("Prepared runtime Python link is not owned by the current operator")
    elif not stat.S_ISREG(link.st_mode):
        raise InstallError("Prepared runtime Python path is neither a regular file nor a symbolic link")
    elif link.st_uid != os.getuid():
        raise InstallError("Prepared runtime Python file is not owned by the current operator")
    elif link.st_mode & stat.S_IWOTH:
        raise InstallError("Prepared runtime Python file is world-writable")
    elif link.st_mode & stat.S_IWGRP:
        raise InstallError("Prepared runtime Python file is group-writable")
    try:
        resolved = interpreter.resolve(strict=True)
        executable = resolved.stat()
    except OSError:
        raise InstallError("Prepared runtime Python link target is missing or cannot be resolved") from None
    if not stat.S_ISREG(executable.st_mode):
        raise InstallError("Resolved runtime Python target is not a regular file")
    if executable.st_uid not in (0, os.getuid()):
        raise InstallError("Resolved runtime Python target is not owned by root or the current operator")
    if executable.st_mode & stat.S_IWOTH:
        raise InstallError("Resolved runtime Python target is world-writable")
    if executable.st_mode & stat.S_IWGRP:
        raise InstallError("Resolved runtime Python target is group-writable")
    if not os.access(interpreter, os.X_OK):
        raise InstallError("Resolved runtime Python target is not executable")
    for parent in resolved.parents:
        try:
            parent_info = parent.stat()
        except OSError:
            raise InstallError("Resolved interpreter ancestor cannot be inspected") from None
        _check_interpreter_ancestor(parent, parent_info)
        if parent == Path("/"):
            break
    probe = _silent([str(interpreter), "-E", "-s", "-B", "-c",
                     "import json,sys; print(json.dumps([list(sys.version_info[:2]),sys.prefix,sys.base_prefix]))"],
                    timeout=10, capture=True, target=target)
    try:
        version, prefix, base_prefix = json.loads(probe.decode("utf-8", "strict")) if probe is not None else (None, None, None)
    except (UnicodeError, ValueError, TypeError):
        version, prefix, base_prefix = None, None, None
    try:
        venv_root = str(venv.resolve(strict=True))
    except OSError:
        venv_root = None
    if version != [3, 14] or prefix != venv_root or base_prefix in (None, venv_root):
        raise InstallError("Prepared runtime Python is not a compatible CPython 3.14 virtual environment")
    return interpreter


def check_install_paths():
    if ROOT.resolve() != ROOT:
        raise InstallError("Private Luna installation path is not canonical")
    for path in (Path.home(), Path.home() / ".local", Path.home() / ".local/share"):
        if not os.path.lexists(path):
            continue
        info = path.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                info.st_mode & 0o022 or path.resolve(strict=True) != path):
            raise InstallError("Private Luna installation parent is not operator-owned and safe")
    for path in (ROOT, ROOT / "versions"):
        if not os.path.lexists(path):
            continue
        info = path.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                info.st_mode & 0o077 or path.resolve(strict=True) != path):
            raise InstallError("Private Luna installation path is not safe")
    bin_parent = BIN.parent
    if os.path.lexists(bin_parent):
        info = bin_parent.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                info.st_mode & 0o022 or bin_parent.resolve(strict=True) != bin_parent):
            raise InstallError("~/.local/bin is not a canonical operator-owned PATH directory")
    if os.path.lexists(BIN):
        launcher_snapshot()
    return True


def checked_uv():
    found = shutil.which("uv")
    if not found:
        raise InstallError("Install the reviewed uv executable and make it available on PATH")
    uv = Path(found).resolve(strict=True)
    info = uv.stat()
    if (not stat.S_ISREG(info.st_mode) or not os.access(uv, os.X_OK) or
            info.st_mode & 0o022 or info.st_uid not in (0, os.getuid())):
        raise InstallError("The uv executable is not a safe reviewed local executable")
    return uv


def current_target():
    if not os.path.lexists(ROOT):
        return None, None
    root_info = ROOT.lstat()
    if (not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != os.getuid() or
            root_info.st_mode & 0o077 or ROOT.resolve(strict=True) != ROOT):
        raise InstallError("Private Luna installation root is not safe")
    current = ROOT / "current"
    if not os.path.lexists(current):
        return None, None
    if not current.is_symlink():
        raise InstallError("The current activation path is not a symbolic link")
    target = current.resolve(strict=True)
    versions = ROOT / "versions"
    if not os.path.lexists(versions):
        raise InstallError("The current link points outside retained Luna versions")
    info = versions.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
            info.st_mode & 0o077 or versions.resolve(strict=True) != versions or target.parent != versions):
        raise InstallError("The current link points outside retained Luna versions")
    return target, validate_version(target)


def _manager_ready():
    if not os.path.lexists(MANAGER_SETTINGS):
        return False
    manager = private_json(MANAGER_SETTINGS, limit=8192)
    allowed = {"version", "state", "operator", "client", "delegation", "registration"}
    if (set(manager) - allowed or not {"version", "state", "operator", "client"} <= set(manager) or
            type(manager["version"]) is not int or manager["version"] != 1):
        raise InstallError("Local Luna manager binding is unsupported")
    _absolute_setting(manager["state"])
    _operator_checkout_roots(_absolute_setting(manager["operator"]))
    return True


def _manager_check(target):
    if not _silent([str(runtime_python(target)), "-E", "-s", "-B",
                    str(target / "overnight_manager_mcp.py"), "--settings",
                    str(MANAGER_SETTINGS), "--check-config"], timeout=30, target=target):
        raise InstallError("Local Luna manager configuration is not ready")


def _server_checks(target, bindings):
    checks = []
    for binding in bindings:
        settings = binding["settings"]
        if not _silent([str(runtime_python(target)), "-E", "-s", "-B",
                        str(target / DELEGATION_SERVER), "--settings", str(settings),
                        "--check-config"], timeout=30, target=target):
            raise InstallError("Restricted Pro delegation configuration is not ready")
        checks.append({"status": "ready", "pinned_version": binding["version"],
                       "uses_current_link": binding["current"]})
    return checks


def mcp_probe(target, profile, *, through_launcher=False):
    python = runtime_python(target)
    if through_launcher:
        command, arguments = str(BIN), ["mcp"]
    else:
        command = str(python)
        arguments = ["-E", "-s", "-B", str(target / "overnight_manager_mcp.py"),
                     "--settings", str(MANAGER_SETTINGS)]
    probe = r'''import asyncio, json, sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

async def exchange():
    server = StdioServerParameters(command=sys.argv[1], args=json.loads(sys.argv[2]),
                                   env=json.loads(sys.argv[3]))
    async with stdio_client(server, errlog=sys.stderr) as (read, write):
        async with ClientSession(read, write) as session:
            initialized = await session.initialize()
            listed = await session.list_tools()
            protocol = getattr(initialized, "protocol_version", None)
            if protocol is None:
                protocol = getattr(initialized, "protocolVersion", None)
            info = getattr(initialized, "server_info", None)
            if info is None:
                info = getattr(initialized, "serverInfo", None)
            next_cursor = getattr(listed, "next_cursor", None)
            if next_cursor is None:
                next_cursor = getattr(listed, "nextCursor", None)
            print(json.dumps({"protocol": protocol,
                              "server_name": info.name if info else None,
                              "tool_names": [tool.name for tool in listed.tools],
                              "next_cursor": next_cursor}, separators=(",", ":")))

asyncio.run(asyncio.wait_for(exchange(), timeout=20))
'''
    output = _silent([str(python), "-E", "-s", "-B", "-c", probe, command,
                      json.dumps(arguments), json.dumps(_safe_environment(target))],
                     timeout=30, capture=True, target=target)
    if output is None:
        raise InstallError("Fresh local MCP protocol verification failed")
    try:
        observed = json.loads(output.decode("utf-8", "strict"))
        protocol = observed.get("protocol")
        raw_names = observed.get("tool_names")
    except (UnicodeError, ValueError, AttributeError):
        raise InstallError("Fresh local MCP protocol verification returned invalid messages") from None
    if (not isinstance(observed, dict) or not isinstance(protocol, str) or
            not re.fullmatch(r"\d{4}-\d{2}-\d{2}", protocol) or
            observed.get("server_name") != "UK AQ Luna Development Controller" or
            not isinstance(raw_names, list) or observed.get("next_cursor") is not None):
        raise InstallError("Fresh local MCP initialisation or tool discovery was incomplete")
    if any(not isinstance(name, str) for name in raw_names):
        raise InstallError("The local MCP tool catalogue is invalid")
    names = set(raw_names)
    if len(names) != len(raw_names):
        raise InstallError("The local MCP tool catalogue contains duplicate capabilities")
    expected = set(LOCAL_CAPABILITIES)
    delegation_capabilities = (DELEGATION_CAPABILITIES if "overnight_queue.py" in validate_version(target)["files"] else
                               {name for name in DELEGATION_CAPABILITIES if not name.startswith("queue_")})
    delegation = names & delegation_capabilities
    if profile == "full-controller":
        expected |= delegation_capabilities - {"prepare_receipt"}
    elif profile == "toolbox-client":
        optional = names - LOCAL_CAPABILITIES
        if optional and optional != delegation_capabilities:
            raise InstallError("The toolbox-client delegation capability set is incomplete or unexpected")
        configured = private_json(MANAGER_SETTINGS, limit=8192).get("delegation") is not None
        if configured != bool(optional):
            raise InstallError("The toolbox-client delegation tools do not match its local binding")
        expected |= optional
        if names - (LOCAL_CAPABILITIES | delegation_capabilities):
            raise InstallError("The toolbox-client profile exposed an executor-only capability")
    else:
        raise InstallError("The selected runtime profile is unsupported")
    if names != expected:
        raise InstallError("The selected runtime capability set does not match its approved profile")
    delegation_status = ("configured; endpoint not probed" if profile == "toolbox-client" and delegation else
                         "not configured; endpoint not probed" if profile == "toolbox-client" else
                         "local controller tools verified; no remote endpoint probed")
    return {"status": "verified", "protocol": protocol, "tool_count": len(names),
            "local_capabilities": "complete", "delegation": delegation_status}


def _launcher_status(target, marker):
    expected = {"active": Path(target).name, "active_revision": marker["revision"],
                "active_profile": marker["profile"], "active_source_sha256": marker["source_sha256"],
                "permanent_cli": "ready"}
    for command in ("version", "status"):
        output = _silent([str(BIN), command], timeout=15, capture=True, target=target)
        try:
            observed = json.loads(output.decode("utf-8", "strict")) if output is not None else None
        except (UnicodeError, ValueError):
            observed = None
        if (not isinstance(observed, dict) or
                any(observed.get(key) != value for key, value in expected.items()
                    if key != "permanent_cli") or
                observed.get("permanent_cli") not in {"ready", "present"}):
            raise InstallError("The managed Luna launcher did not resolve the selected runtime")
    return {"version": "verified", "status": "verified", "active_runtime": Path(target).name}


def verify_runtime(target, profile, *, check_cli=True, server_bindings=None, via_launcher=None):
    marker = validate_version(target)
    if marker["profile"] != profile:
        raise InstallError("Installed runtime profile does not match the requested profile")
    if via_launcher is None:
        via_launcher = check_cli
    python = runtime_python(target)
    uv = checked_uv()
    if not _silent([str(uv), "--no-config", "pip", "check", "--python", str(python)],
                   timeout=90, target=target):
        raise InstallError("Installed runtime dependency compatibility check failed")
    _manager_check(target)
    bindings = server_bindings if server_bindings is not None else (
        _forced_server_bindings() if profile == "full-controller" else [])
    server_status = _server_checks(target, bindings)
    launcher = None
    if check_cli:
        snapshot = launcher_snapshot()
        if snapshot is None or snapshot[0].decode("utf-8") != launcher_text() or not os.access(BIN, os.X_OK):
            raise InstallError("Permanent Luna CLI launcher is not ready")
        launcher = _launcher_status(target, marker)
    mcp = mcp_probe(target, profile, through_launcher=via_launcher)
    return {"runtime_integrity": "verified", "dependencies": "compatible",
            "permanent_cli": "ready" if check_cli else "pending_activation",
            "launcher": launcher,
            "manager_configuration": "ready", "mcp": mcp,
            "restricted_server_bindings": server_status}


def _readiness_report(source, profile):
    if sys.platform != "darwin":
        raise InstallError("The single-command installer is supported on macOS")
    if sys.version_info[:2] != (3, 14):
        raise InstallError("Run the installer with reviewed CPython 3.14")
    _, revision, hashes, dirty, identity, _ = source_info(source, include_entrypoint=True)
    if dirty:
        raise InstallError("Commit or remove scoped runtime and installer changes before installation")
    uv = checked_uv()
    if _silent([str(uv), "--version"], timeout=10) is None:
        raise InstallError("The reviewed uv executable is not ready")
    check_install_paths()
    current, current_marker = current_target()
    if current_marker and current_marker["profile"] != profile:
        raise InstallError("The requested profile differs from the existing installation profile")
    if not _manager_ready():
        return {"status": "setup_required", "profile": profile, "source_revision": revision,
                "source_sha256": identity, "runtime_files": len(hashes),
                "manager_configuration": "missing",
                "required_action": "Complete the existing reviewed local manager binding before installation"}
    same_version = bool(current_marker and current_marker["source_sha256"] == identity)
    if not same_version:
        states = activation_inputs(profile)[0]
        for state in states:
            state = Path(state)
            parts = {part.casefold() for part in state.parts}
            if (any(part.startswith("dropbox") for part in parts) or
                    parts & {"cloudstorage", "mobile documents"}):
                raise InstallError("Controller state must remain outside synchronised storage")
            if os.path.lexists(state):
                info = state.lstat()
                if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                        info.st_mode & 0o077 or state.resolve(strict=True) != state):
                    raise InstallError("Controller state directory is not private")
            check_quiescent(state)
    return {"status": "ready", "profile": profile, "source_revision": revision,
            "source_sha256": identity, "runtime_files": len(hashes),
            "active_revision": current_marker["revision"] if current_marker else None,
            "active_profile": current_marker["profile"] if current_marker else None,
            "same_version": same_version,
            "quiescence": "not required for a same-version check" if same_version else
            "observed; rechecked under activation locks",
            "mcp": "read-only fresh verification for same-version runtime" if same_version else
            "checked against the prepared runtime during installation"}


def workflow(source, profile, *, check_only=False):
    report = _readiness_report(source, profile)
    if check_only:
        if report.get("same_version"):
            active, marker = current_target()
            bindings = _forced_server_bindings() if profile == "full-controller" else []
            report["verification"] = verify_runtime(active, profile, server_bindings=bindings)
        emit(report)
        return 0 if report["status"] == "ready" else 1
    if report["status"] != "ready":
        emit(report)
        return 1
    _, revision, hashes, dirty, identity, _ = source_info(source, include_entrypoint=True)
    current, current_marker = current_target()
    if current is not None and current_marker["source_sha256"] == identity:
        try:
            bindings = _forced_server_bindings() if profile == "full-controller" else []
            verified = verify_runtime(current, profile, server_bindings=bindings)
            stale_pins = [binding["version"] for binding in bindings
                          if not binding["current"] and binding["version"] != current.name]
            emit({"status": "no_upgrade_required", "profile": profile, "source_revision": revision,
                  "active_revision": current_marker["revision"], "source_sha256": identity,
                  "verification": verified, "rollback_available": os.path.islink(ROOT / "previous"),
                  "restricted_ssh_pin": "manual update required" if stale_pins else
                  "current or already aligned" if bindings else "not configured or not applicable",
                  "manual_actions": (["Review and update any version-pinned Pro authorized_keys command separately"]
                                     if stale_pins else []),
                  "client_refresh": "No runtime change; restart open clients manually only if they still use an earlier runtime"})
            return 0
        except InstallError:
            pass
    args = argparse.Namespace(source=str(Path(source).resolve(strict=True)), profile=profile,
                              source_sha256=identity)
    version = prepare(args, include_entrypoint=True, emit_result=False)
    prepared = (ROOT / "versions" / version).resolve(strict=True)
    marker = validate_version(prepared)
    if marker["source_sha256"] != identity or marker["profile"] != profile or marker["revision"] != revision:
        raise InstallError("Prepared runtime does not match the committed source and selected profile")
    source_after = source_info(source, include_entrypoint=True)
    if (source_after[1], source_after[2], source_after[3], source_after[4]) != (
            revision, hashes, dirty, identity):
        raise InstallError("Committed installer source changed during preparation")
    preverified = verify_runtime(prepared, profile, check_cli=False)
    with activation_guard(profile) as lock_scope:
        if not lock_scope["manager_configured"]:
            raise InstallError("Complete the existing reviewed local manager binding before activation")
        source_locked = source_info(source, include_entrypoint=True)
        if (source_locked[1], source_locked[2], source_locked[3], source_locked[4]) != (
                revision, hashes, dirty, identity):
            raise InstallError("Committed installer source changed before activation")
        _, locked_marker = current_target()
        if locked_marker and locked_marker["profile"] != profile:
            raise InstallError("The requested profile differs from the existing installation profile")
        activation = activate(version, expected_identity=identity, guarded=True,
                              server_bindings=lock_scope["server_bindings"])
        verified = activation["verification"]
        server_bindings = lock_scope["server_bindings"]
    stale_pins = [binding["version"] for binding in server_bindings
                  if not binding["current"] and binding["version"] != version]
    emit({"status": "installed", "profile": profile, "source_revision": revision,
          "active_revision": marker["revision"], "version": version,
          "preactivation_verification": preverified, "verification": verified,
          "rollback_available": os.path.islink(ROOT / "previous"),
          "restricted_ssh_pin": "manual update required" if stale_pins else
          "current or already aligned" if server_bindings else "not configured or not applicable",
          "manual_actions": ["Review and update any version-pinned Pro authorized_keys command separately"
                             ] if stale_pins else [],
          "client_refresh": "Restart open Codex desktop and VS Code manually to load the updated Luna MCP runtime"})
    return 0


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    for name in ("inspect", "prepare"):
        sub = commands.add_parser(name)
        sub.add_argument("--source", required=True)
        sub.add_argument("--profile", choices=tuple(PROFILES), required=True)
        if name == "prepare":
            sub.add_argument("--source-sha256", required=True)
    workflow_parser = commands.add_parser("workflow", help="prepare, activate and verify one selected profile")
    workflow_parser.add_argument("--source", required=True)
    workflow_parser.add_argument("--profile", choices=tuple(PROFILES), required=True)
    workflow_parser.add_argument("--check", action="store_true")
    activation = commands.add_parser("activate")
    activation.add_argument("version")
    commands.add_parser("status")
    commands.add_parser("rollback")
    args = cli.parse_args()
    try:
        if args.command == "inspect": inspect(args)
        elif args.command == "prepare": prepare(args)
        elif args.command == "workflow": return workflow(args.source, args.profile, check_only=args.check)
        elif args.command == "activate": emit(activate(args.version))
        elif args.command == "status": status()
        else: emit(rollback())
    except Exception as exc:
        if isinstance(exc, InstallError):
            message = str(exc)
        elif exc.__class__.__name__ == "LockBusy":
            message = "A local controller or checkout operation is active; retry explicitly after it finishes"
        else:
            message = "Operation failed safely; inspect the private local state and retry only after review"
        print(f"Luna installer error: {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
