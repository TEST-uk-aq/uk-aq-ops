#!/usr/bin/env python3
"""Prepare, activate, inspect or roll back a versioned private Luna installation."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile

VERSION = "1.1.0"
ROOT = Path.home() / ".local/share/uk-aq-overnight"
BIN = Path.home() / ".local/bin/luna"
FILES = (
    "overnight.py", "overnight_checkout.py", "overnight_codex.py", "overnight_daytime_policy.py",
    "overnight_delegation.py", "overnight_delegation_baseline.py", "overnight_delegation_server.py",
    "overnight_evidence.py",
    "overnight_installation.py", "overnight_isolation.py", "overnight_local_account.py", "overnight_policy.py", "overnight_preparation.py",
    "overnight_proposals.py", "overnight_registration.py", "overnight_remote.py", "overnight_review.py", "overnight_runner.py",
    "overnight_state.py", "overnight_toolbox.py", "overnight_toolbox_args.py", "overnight_toolbox_source.py",
    "overnight_usage.py", "overnight_workspace.py", "overnight_manager_mcp.py", "oscar_mcp.py",
    "oscar_mcp_output.py", "oscar_billing.py", "install_luna.py", "requirements-oscar-mcp.txt",
    "requirements-toolbox.txt", "requirements-evidence.txt", "repository-registration.example.json",
    "registration-local.example.json", "local-manager.example.json", "daytime-policy.example.json",
    "delegation-client.example.json", "delegation-server.example.json",
)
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


def source_info(source):
    source = Path(source).expanduser().resolve(strict=True)
    if not source.is_dir() or not (source / ".git").is_dir():
        raise InstallError("Select the local ordinary TEST uk-aq-ops checkout")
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
    hashes = {}
    for name in FILES:
        path = source / "local/overnight_development" / name
        if not path.is_file() or path.is_symlink() or path.stat().st_size > 5_000_000:
            raise InstallError("Reviewed runtime source set is incomplete or unsafe")
        body = path.read_bytes()
        try:
            if name.endswith(".py"):
                compile(body.decode("utf-8"), name, "exec")
            elif name.endswith(".json"):
                json.loads(body)
        except (UnicodeError, SyntaxError, ValueError):
            raise InstallError("A selected runtime source file failed structural validation") from None
        hashes[name] = sha(body)
    rels = ["local/overnight_development/" + name for name in FILES]
    changed = git(source, "diff", "--name-only", "HEAD", "--", *rels)
    untracked = git(source, "ls-files", "--others", "--exclude-standard", "--", *rels)
    if changed.returncode or untracked.returncode:
        raise InstallError("Unable to inspect scoped runtime source changes")
    dirty = sorted(set(changed.stdout.decode("utf-8", "replace").splitlines()) |
                   set(untracked.stdout.decode("utf-8", "replace").splitlines()))
    identity = sha(json.dumps({"revision": revision, "files": hashes, "dirty": dirty}, sort_keys=True).encode())
    return source / "local/overnight_development", revision, hashes, dirty, identity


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
    temp = link.parent / f".{link.name}.{os.getpid()}.new"
    if temp.exists() or temp.is_symlink():
        raise InstallError("A temporary activation path already exists")
    os.symlink(os.path.relpath(target, link.parent), temp)
    os.replace(temp, link)
    directory = os.open(link.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def inspect(args):
    _, revision, hashes, dirty, identity = source_info(args.source)
    emit({"status": "review_required", "installer_version": VERSION, "profile": args.profile,
          "revision": revision, "source_sha256": identity, "changed_runtime_files": dirty,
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
    if (marker.get("schema") != "uk-aq-luna-installation.v1" or profile not in PROFILES or
            not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision) or
            not isinstance(identity, str) or not re.fullmatch(r"[0-9a-f]{64}", identity) or
            not isinstance(files, dict) or not set(FILES) <= set(files) or len(files) > 128):
        raise InstallError("Prepared version marker is invalid or lacks required runtime modules")
    if any(not isinstance(name, str) or not re.fullmatch(
            r"(?:overnight(?:_[a-z0-9_]+)?\.py|oscar_[a-z0-9_]+\.py|install_luna\.py|requirements-[a-z0-9-]+\.txt|[a-z0-9-]+\.example\.json)", name)
           for name in files):
        raise InstallError("Prepared version includes an unsupported runtime path")
    computed = sha(json.dumps({"revision": revision, "files": files, "dirty": []},
                              sort_keys=True).encode())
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
        subprocess.run(argv, check=True, timeout=timeout, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError as exc:
        raise InstallError(f"{stage} failed (exit {exc.returncode})") from None
    except subprocess.TimeoutExpired:
        raise InstallError(f"{stage} timed out") from None
    except OSError:
        raise InstallError(f"{stage} could not start") from None


def prepare(args):
    if sys.version_info[:2] != (3, 14):
        raise InstallError("Use reviewed CPython 3.14 for the platform hash-pinned runtime")
    source, revision, hashes, dirty, identity = source_info(args.source)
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
    if final.exists():
        raise InstallError("This exact version is already prepared")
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
        python = temp / "venv/bin/python"
        installation_step("virtual environment creation",
                          [sys.executable, "-m", "venv", str(temp / "venv")], 90)
        requirements = [str(temp / name) for name in PROFILES[args.profile]]
        installation_step("hash-pinned dependency synchronisation",
                          [uv, "--no-config", "pip", "sync", "--python", str(python),
                           "--require-hashes",
                           "--default-index", "https://pypi.org/simple", *requirements], 600)
        installation_step("dependency compatibility check",
                          [uv, "--no-config", "pip", "check", "--python", str(python)], 90)
        marker = {"schema": "uk-aq-luna-installation.v1", "installer_version": VERSION,
                  "profile": args.profile, "revision": revision, "source_sha256": identity,
                  "files": hashes, "created_at": datetime.now(timezone.utc).isoformat()}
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
    emit({"status": "prepared", "version": version, "profile": args.profile,
          "source_sha256": identity, "dependencies": [{"file": name, "sha256": hashes[name]}
                                                       for name in PROFILES[args.profile]],
          "structural_validation": "passed",
          "intended_mcp": {"identifier": "uk-aq-luna", "name": "UK AQ Luna Development Controller",
                           "command": "~/.local/bin/luna", "args": ["mcp"]},
          "activation": "not performed"})


def install_cli():
    BIN.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = BIN.parent
    if parent.resolve() != parent or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o022:
        raise InstallError("~/.local/bin is not a canonical operator-owned PATH directory")
    if BIN.exists() or BIN.is_symlink():
        old = BIN.read_text(encoding="utf-8") if BIN.is_file() and not BIN.is_symlink() else ""
        if "uk-aq-luna-managed-launcher" not in old:
            raise InstallError("~/.local/bin/luna already exists and is not Luna-managed")
    text = '''#!/bin/sh
# uk-aq-luna-managed-launcher
ROOT="$HOME/.local/share/uk-aq-overnight"
TARGET="$ROOT/current"
PY="$TARGET/venv/bin/python"
if [ ! -r "$TARGET/luna-installation.json" ]; then echo "Luna is not activated" >&2; exit 1; fi
case "${1-}" in
  version|status) exec "$PY" -E -s -B "$TARGET/install_luna.py" status ;;
  activate) [ $# -eq 2 ] || exit 2; exec "$PY" -E -s -B "$TARGET/install_luna.py" activate "$2" ;;
  rollback) exec "$PY" -E -s -B "$TARGET/install_luna.py" rollback ;;
  mcp) exec "$PY" -E -s -B "$TARGET/overnight_manager_mcp.py" --settings "$HOME/.config/uk-aq-overnight/manager.json" ;;
  *) exec "$PY" -E -s -B "$TARGET/overnight.py" --root "$HOME/.local/state/uk-aq-overnight" --operator "$HOME/.config/uk-aq-overnight/operator.json" "$@" ;;
esac
'''
    temp = BIN.with_name(f".luna-{os.getpid()}.new")
    if temp.exists():
        raise InstallError("Temporary CLI path already exists")
    temp.write_text(text, encoding="utf-8")
    os.chmod(temp, 0o755)
    os.replace(temp, BIN)


def activate(version):
    root = private_root()
    versions = version_root().resolve(strict=True)
    target = (versions / version).resolve(strict=True)
    if target.parent != versions:
        raise InstallError("Select an exact prepared version")
    target_info = target.lstat()
    if not stat.S_ISDIR(target_info.st_mode) or target_info.st_uid != os.getuid() or target_info.st_mode & 0o077:
        raise InstallError("Prepared version directory is not private")
    marker = validate_version(target)
    with activation_guard():
        current, previous = root / "current", root / "previous"
        for link in (current, previous):
            if os.path.lexists(link) and not link.is_symlink():
                raise InstallError("Activation link collides with an existing local file")
        if previous.is_symlink() and previous.resolve(strict=True).parent != versions:
            raise InstallError("The previous link points outside retained Luna versions")
        if current.is_symlink():
            old = (current.parent / os.readlink(current)).resolve(strict=True)
            if old.parent != versions:
                raise InstallError("The current link points outside retained Luna versions")
            if old != target:
                atomic_link(previous, old)
        install_cli()
        atomic_link(current, target)
    emit({"status": "activated", "version": version, "profile": marker["profile"], "cli": "~/.local/bin/luna"})


def status():
    root = private_root()
    current, previous = root / "current", root / "previous"
    active_path = current.resolve(strict=True) if current.is_symlink() else None
    if active_path is not None and active_path.parent != version_root().resolve(strict=True):
        raise InstallError("The current link points outside retained Luna versions")
    active = active_path.name if active_path else None
    active_marker = json.loads((active_path / "luna-installation.json").read_text(encoding="utf-8")) if active_path else None
    prior = previous.resolve(strict=True).name if previous.is_symlink() else None
    if previous.is_symlink() and previous.resolve(strict=True).parent != version_root().resolve(strict=True):
        raise InstallError("The previous link points outside retained Luna versions")
    prepared = sorted(p.name for p in (root / "versions").iterdir() if p.is_dir()) if (root / "versions").is_dir() else []
    emit({"installer_version": VERSION, "active": active,
          "active_revision": active_marker.get("revision") if active_marker else None,
          "active_profile": active_marker.get("profile") if active_marker else None,
          "active_source_sha256": active_marker.get("source_sha256") if active_marker else None,
          "previous": prior, "prepared_versions": prepared,
          "permanent_cli": "present" if BIN.is_file() and os.access(BIN, os.X_OK) else "missing"})


def rollback():
    root = private_root()
    current, previous = root / "current", root / "previous"
    if not previous.is_symlink():
        raise InstallError("No retained previous runtime is available")
    target = previous.resolve(strict=True)
    if target.parent != (root / "versions").resolve(strict=True):
        raise InstallError("The previous link points outside retained Luna versions")
    marker = validate_version(target)
    with activation_guard():
        old = current.resolve(strict=True) if current.is_symlink() else None
        if old:
            atomic_link(previous, old)
        atomic_link(current, target)
    emit({"status": "rolled_back", "version": target.name, "profile": marker["profile"]})


def activation_guard():
    from contextlib import contextmanager
    from overnight_state import lock

    @contextmanager
    def guarded():
        state = Path.home() / ".local/state/uk-aq-overnight"
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = state.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise InstallError("Controller state directory is not private")
        lock_path = state / "controller.lock"
        if lock_path.is_symlink():
            raise InstallError("Controller lock path must not be a link")
        if lock_path.exists():
            lock_info = lock_path.lstat()
            if not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != os.getuid() or lock_info.st_mode & 0o077:
                raise InstallError("Controller lock file is not private")
        with lock(lock_path):
            check_quiescent()
            yield
    return guarded()


def check_quiescent():
    database = Path.home() / ".local/state/uk-aq-overnight/state.sqlite3"
    if not database.exists():
        return
    info = database.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InstallError("Controller state is not a private regular file")
    try:
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=2)
        try:
            rows = connection.execute("SELECT status FROM runs LIMIT 10001").fetchall()
        finally:
            connection.close()
    except sqlite3.Error:
        raise InstallError("Controller state could not be checked safely") from None
    if len(rows) > 10000 or any(row[0] not in {"completed", "stopped", "failed", "retained", "blocked", "exhausted", "cancelled"}
           for row in rows):
        raise InstallError("A run may be active or awaiting recovery; retain the current runtime until it is resolved")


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
    activation = commands.add_parser("activate")
    activation.add_argument("version")
    commands.add_parser("status")
    commands.add_parser("rollback")
    args = cli.parse_args()
    try:
        if args.command == "inspect": inspect(args)
        elif args.command == "prepare": prepare(args)
        elif args.command == "activate": activate(args.version)
        elif args.command == "status": status()
        else: rollback()
    except (InstallError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Luna installer error: {exc if isinstance(exc, InstallError) else 'operation failed'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
