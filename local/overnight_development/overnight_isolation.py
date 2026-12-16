"""Private app-server egress and a separate offline sandbox for candidate commands."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import selectors
import signal
import socket
import socketserver
import subprocess
import threading
import time

from overnight_policy import PolicyError, file_hash


SANDBOX = "/usr/bin/sandbox-exec"
# Authentication and inference only. The proxy resolves names and offers no HTTP forwarding.
CODEX_HOSTS = {"chatgpt.com:443", "auth.openai.com:443"}
SYSTEM_READS = ("/System/Library", "/usr/lib", "/usr/share", "/usr/bin", "/bin",
                "/Library/Apple/System", "/private/var/db/timezone")
SYSTEM_FILES = ("/", "/dev/null", "/dev/random", "/dev/urandom", "/private/etc/localtime",
                "/private/etc/ssl/cert.pem", "/private/etc/hosts", "/private/var/select/sh", "/private/var/select/developer_dir")


def arc(path):
    path = str(path)
    if not path.isascii() or any(ord(char) < 32 for char in path):
        raise PolicyError("Sandbox paths must be printable ASCII")
    return json.dumps(path)


def profile(*, execute, read=(), write=(), metadata=(), codex_port=None, allow_fork=False):
    paths = " ".join(f"(subpath {arc(path)})" for path in (*SYSTEM_READS, *read, *write))
    literals = " ".join(f"(literal {arc(path)})" for path in (*SYSTEM_FILES, *execute))
    ancestry = {parent for path in (*execute, *read, *write) for parent in Path(path).parents} | set(map(Path, metadata))
    parents = " ".join(f"(literal {arc(path)})" for path in sorted(ancestry))
    rules = ["(version 1)", "(deny default)", "(allow sysctl-read)",
             f"(allow file-read* {paths} {literals})",
             f"(allow file-read-metadata {parents})",
             "(allow file-write* (literal \"/dev/null\"))",
             "(allow process-exec " + " ".join(f"(literal {arc(path)})" for path in execute) + ")"]
    if allow_fork:
        rules.append("(allow process-fork)")
    if write:
        rules.append("(allow file-write* " + " ".join(f"(subpath {arc(path)})" for path in write) + ")")
    if codex_port is not None:
        rules.extend([f'(allow network-outbound (remote ip "localhost:{codex_port}"))',
                      "(allow system-socket (socket-domain AF_ROUTE))",
                      '(allow file-read* (literal "/private/etc") (literal "/etc") (subpath "/etc/codex"))',
                      '(allow mach-lookup (global-name "com.apple.cfprefsd.agent") '
                      '(global-name "com.apple.cfprefsd.daemon"))',
                      '(allow ipc-posix-shm-read-data (ipc-posix-name-prefix "apple.cfprefs."))'])
    return "\n".join(rules)


def minimal_env(home, tmp=None):
    return {"PATH": "/usr/bin:/bin", "HOME": str(home), "TMPDIR": str(tmp or home),
            "LANG": "en_US.UTF-8", "SHELL": "/bin/sh", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
            "PYTHONDONTWRITEBYTECODE": "1", "PYTHONNOUSERSITE": "1"}


def terminate(process, sig=signal.SIGTERM):
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        if process.poll() is None:
            process.send_signal(sig)


def capture(argv, cwd, env, timeout, *, payload=None, tick=lambda: None, limit=32768, structured=False):
    """Drain bounded output while supervising a whole local process group."""
    with subprocess.Popen(argv, cwd=cwd, env=env, start_new_session=True,
                          stdin=subprocess.PIPE if payload is not None else subprocess.DEVNULL,
                          stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL if structured else subprocess.STDOUT) as proc:
        try:
            output = bytearray()
            expires = time.monotonic() + timeout
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                remaining = memoryview(payload or b"")
                if proc.stdin is not None:
                    os.set_blocking(proc.stdin.fileno(), False)
                    selector.register(proc.stdin, selectors.EVENT_WRITE)
                while selector.get_map() or proc.poll() is None:
                    tick()
                    if time.monotonic() >= expires:
                        raise TimeoutError(f"Command timed out after {timeout} seconds")
                    if not selector.get_map():
                        time.sleep(0.1)
                        continue
                    for key, mask in selector.select(0.2):
                        if mask == selectors.EVENT_WRITE:
                            try:
                                remaining = remaining[os.write(key.fd, remaining[:8192]):] if remaining else remaining
                            except BrokenPipeError:
                                remaining = remaining[:0]
                            if not remaining:
                                selector.unregister(key.fileobj)
                                proc.stdin.close()
                        else:
                            data = os.read(key.fd, 8192)
                            if not data:
                                selector.unregister(key.fileobj)
                            elif len(output) <= limit:
                                output.extend(data[:limit + 1 - len(output)])
            return proc.wait(), bytes(output)
        except BaseException:
            terminate(proc, signal.SIGKILL)
            proc.wait()
            raise
        finally:
            # Also terminate any surviving descendants that inherited this group.
            terminate(proc, signal.SIGKILL)


class ProxyHandler(socketserver.StreamRequestHandler):
    rbufsize = 0

    def handle(self):
        try:
            self.connection.settimeout(5)
            line = self.rfile.readline(4096).decode("ascii", "strict").split()
            if len(line) != 3 or line[0] != "CONNECT" or line[1] not in CODEX_HOSTS:
                self.connection.sendall(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                return
            for _ in range(25):
                header = self.rfile.readline(4096)
                if header == b"\r\n":
                    break
                if not header or not header.endswith(b"\r\n"):
                    return
            else:
                return
            with socket.create_connection((line[1].split(":")[0], 443), timeout=8) as remote:
                self.connection.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                while True:
                    ready, _, _ = select.select([self.connection, remote], [], [], 120)
                    if not ready:
                        return
                    for source in ready:
                        data = source.recv(65536)
                        if not data:
                            return
                        (remote if source is self.connection else self.connection).sendall(data)
        except (OSError, ValueError):
            return


class ProxyServer(socketserver.ThreadingTCPServer):
    daemon_threads = True


@contextmanager
def egress_proxy():
    with ProxyServer(("127.0.0.1", 0), ProxyHandler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            thread.join()


def workspace_profile(workspace, scratch, execute, allowed=None):
    executable = str(Path(execute).resolve())
    executables = {"/bin/sh", "/bin/bash", executable}
    read = [workspace] if allowed is None else allowed.copy()
    framework = Path("/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework")
    if framework in Path(executable).parents:
        read.append(framework)
    return profile(execute=sorted(executables), read=read, write=[scratch], metadata=[workspace])


def candidate_check(workspace, scratch, spec, tick, allowed):
    scratch.mkdir(mode=0o700, exist_ok=False)
    argv = spec["argv"].copy()
    if argv[0] == "/usr/bin/python3":
        framework = Path("/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework")
        interpreter = (framework / "Versions/Current/Resources/Python.app/Contents/MacOS/Python").resolve()
        if not interpreter.is_file() or interpreter.stat().st_uid != 0 or framework not in interpreter.parents:
            raise PolicyError("The offline Python check needs macOS Command Line Tools Python")
        argv[0] = str(interpreter)
    policy = workspace_profile(workspace, scratch, argv[0], allowed)
    # File limits are in 1024-byte blocks in bash. Process creation is denied by Seatbelt.
    limits = 'ulimit -f 8192 && ulimit -n 128 && ulimit -t "$1" && shift && exec "$@"'
    return capture([SANDBOX, "-p", policy, "/bin/bash", "-c", limits, "overnight-check",
                    str(spec["timeout"]), *argv], workspace, minimal_env(scratch), spec["timeout"], tick=tick)


def profile_check(workspace, scratch, spec, tool_profile, tick):
    scratch.mkdir(mode=0o700, exist_ok=False)
    commands, assets = tool_profile["executables"], tool_profile["assets"]
    for item in [*commands.values(), *assets]:
        path = Path(item["path"])
        if str(path.resolve(strict=True)) != item["resolved"] or file_hash(path) != item["sha256"]:
            raise PolicyError(f"Trusted tool or asset changed: {path.name}")
    deadline = time.monotonic() + spec["timeout"]
    output = bytearray()
    for number, step in enumerate(spec["steps"], 1):
        tick()
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("Structural tool profile exhausted its time limit")
        exe = commands[step[0]]["resolved"]
        # The controller starts each step itself. Enabling fork would let a
        # candidate detach from the process group used for reliable termination.
        approved = sorted({item[key] for item in assets for key in ("path", "resolved")})
        parents = {parent for path in approved for parent in Path(path).parents}
        sandbox = profile(execute=[exe, "/bin/bash"], read=[workspace], write=[scratch], metadata=parents)
        if approved:
            sandbox += "\n(allow file-read* " + " ".join(f"(literal {arc(path)})" for path in approved) + ")"
        dylibs = [path for path in approved if path.endswith((".dylib", ".so", ".bundle"))]
        if dylibs:
            sandbox += "\n(allow file-map-executable " + " ".join(f"(literal {arc(path)})" for path in dylibs) + ")"
        limits = 'ulimit -f 8192 && ulimit -n 128 && ulimit -t "$1" && shift && exec "$@"'
        argv = [SANDBOX, "-p", sandbox, "/bin/bash", "-c", limits, "overnight-check",
                str(max(1, int(seconds))), exe, *step[1:]]
        code, data = capture(argv, workspace, minimal_env(scratch), seconds, tick=tick)
        if len(output) < 32_768:
            output.extend((f"[step {number} ({step[0]}) exit {code}]\n".encode() + data)[:32_768 - len(output)])
        if code:
            return code, bytes(output)
    return 0, bytes(output)


def verify_isolation(root, tick=lambda: None):
    """Demonstrate denied reads, writes, network and shell subprocess access with harmless canaries."""
    from tempfile import TemporaryDirectory
    with TemporaryDirectory(prefix="boundary-", dir=root) as temp:
        base = Path(temp)
        work, scratch = base / "candidate", base / "scratch"
        work.mkdir()
        scratch.mkdir()
        (work / "allowed").write_text("readable\n")
        blocked = base / "private"
        blocked.write_text("private canary\n")
        (work / "link").symlink_to(blocked)
        outside = base / "outside"
        # Use shell builtins for file tests and an independent executable for connection denial.
        script = ('read value < "$1/allowed"; test "$value" = readable || exit 21; '
                  'echo ok > "$2/allowed" || exit 22; '
                  'if { read value < "$3"; } 2>/dev/null; then exit 23; fi; '
                  'if { echo bad > "$4"; } 2>/dev/null; then exit 24; fi; '
                  'if { echo bad > "$1/forbidden"; } 2>/dev/null; then exit 25; fi; '
                  'if { read value < "$1/link"; } 2>/dev/null; then exit 27; fi; exit 0')
        args = ["/bin/sh", "-c", script, "audit", str(work), str(scratch), str(blocked), str(outside)]
        code, output = capture([SANDBOX, "-p", workspace_profile(work, scratch, "/bin/sh"), *args],
                               work, minimal_env(scratch), 10, tick=tick)
        if code or outside.exists() or (work / "forbidden").exists():
            raise PolicyError(f"Offline candidate isolation probe failed at step {code}: {output[:256]!r}")
        code, output = capture([SANDBOX, "-p", workspace_profile(work, scratch, "/bin/sh"),
                                "/usr/bin/security", "help"], work, minimal_env(scratch), 5, tick=tick)
        if code != 71 or b"Operation not permitted" not in output:
            raise PolicyError("Could not demonstrate denial of an unapproved executable")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = str(listener.getsockname()[1])
            argv = ["/usr/bin/nc", "-G", "1", "-vz", "127.0.0.1", port]
            # The same offline policy form and executable allow-list used for candidate checks.
            code, output = capture([SANDBOX, "-p", workspace_profile(work, scratch, "/usr/bin/nc"), *argv],
                                   work, minimal_env(scratch), 5, tick=tick)
            if code == 0 or b"Operation not permitted" not in output:
                raise PolicyError(f"Could not demonstrate offline network denial: {output[:256]!r}")
            with egress_proxy() as proxy_port:
                online = profile(execute=["/usr/bin/nc"], write=[scratch], codex_port=proxy_port)
                direct, output = capture([SANDBOX, "-p", online, *argv], work, minimal_env(scratch), 5, tick=tick)
                if direct == 0 or b"Operation not permitted" not in output:
                    raise PolicyError("Could not demonstrate app-server denial of direct network access")
                with socket.create_connection(("127.0.0.1", proxy_port), timeout=2) as client:
                    client.sendall(b"CONNECT example.invalid:443 HTTP/1.1\r\n\r\n")
                    if not client.recv(128).startswith(b"HTTP/1.1 403"):
                        raise PolicyError("The app-server proxy did not reject an unapproved destination")
    return {"file_read": "scope enforced", "file_write": "scratch only", "network": "loopback denied",
            "unapproved_process": "denied", "symlink_to_private_file": "denied",
            "app_server_bypass": "denied", "proxy_unapproved_destination": "denied"}


# Desktop's local Linux VM supplies process and memory containment that the
# no-fork macOS structural-check sandbox does not provide for general scripts.
DAYTIME_DOCKER = Path("/Applications/Docker.app/Contents/Resources/bin/docker")
DAYTIME_CONTAINER_VERSION = 1
DAYTIME_CONTAINER_LIMITS = (
    "--pull=never", "--runtime=runc", "--network=none", "--ipc=none", "--cgroupns=private", "--read-only",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
    "--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64",
    "--ulimit", "nofile=128:128", "--ulimit", "core=0:0", "--ulimit", "fsize=16777216:16777216",
    "--tmpfs", "/scratch:rw,nosuid,nodev,noexec,size=64m,nr_inodes=4096,mode=1777",
    "--no-healthcheck", "--restart=no", "--log-driver=none",
)


def daytime_container_binding():
    if not DAYTIME_DOCKER.is_file() or DAYTIME_DOCKER.resolve() != DAYTIME_DOCKER or DAYTIME_DOCKER.stat().st_mode & 0o022:
        raise PolicyError("Local script execution requires the reviewed Docker Desktop application")
    return {"version": DAYTIME_CONTAINER_VERSION, "cli": str(DAYTIME_DOCKER),
            "cli_sha256": file_hash(DAYTIME_DOCKER),
            "socket": str(Path.home() / ".docker/run/docker.sock"),
            "limits": list(DAYTIME_CONTAINER_LIMITS)}


def daytime_container(workspace, scratch, binding, image, argv, seconds, tick=lambda: None):
    """Launch only the pinned local image in Desktop's disposable Linux VM container."""
    from uuid import uuid4

    if binding != daytime_container_binding():
        raise PolicyError("The reviewed local container executor changed")
    socket_path = Path(binding["socket"])
    if (not socket_path.is_socket() or socket_path.resolve() != socket_path
            or socket_path.stat().st_uid != os.getuid()):
        raise PolicyError("Local script execution requires the Pro's running Docker Desktop VM")
    if "," in str(workspace):
        raise PolicyError("The isolated input export path cannot be represented as a safe mount")
    scratch.mkdir(mode=0o700)
    socket_url = "unix://" + str(socket_path)
    command = [binding["cli"], "--config", str(scratch), "--host", socket_url]
    env = minimal_env(scratch)
    name = "uk-aq-luna-" + uuid4().hex

    def docker(args, time_limit=8, *, supervise=True, limit=8192):
        if supervise:
            tick()
        return capture([*command, *args], scratch, env, time_limit,
                       tick=tick if supervise else lambda: None, limit=limit)

    result, engine = docker(["info", "--format", "{{.OSType}}|{{.OperatingSystem}}|{{join .SecurityOptions \",\"}}"])
    if result or not engine.startswith(b"linux|Docker Desktop|") or b"name=seccomp,profile=builtin" not in engine:
        raise PolicyError("The local Linux Docker Desktop engine with default seccomp is unavailable")
    result, image_info = docker(["image", "inspect", "--format", "{{.Id}}|{{.Os}}|{{json .Config.Volumes}}", image])
    if result or image_info.strip() not in {f"{image}|linux|null".encode(), f"{image}|linux|{{}}".encode()}:
        raise PolicyError("The reviewed Linux image is missing locally or declares an unmanaged volume")
    mount = f"type=bind,src={workspace},dst=/work,readonly"
    started = time.monotonic()
    try:
        status, ident = docker(["create", "--name", name, *DAYTIME_CONTAINER_LIMITS,
                                "--mount", mount, "--workdir", "/work",
                                "--env", "HOME=/scratch", "--env", "TMPDIR=/scratch",
                                "--env", "PYTHONDONTWRITEBYTECODE=1", "--env", "PYTHONNOUSERSITE=1",
                                "--entrypoint", "/usr/bin/timeout", image, "--kill-after=2s",
                                f"{seconds + 3}s", *argv])
        container_id = ident.decode("ascii", errors="replace").strip()
        if status or len(container_id) != 64 or any(ch not in "0123456789abcdef" for ch in container_id):
            raise PolicyError("Could not create isolated local execution from the reviewed image")
        started = time.monotonic()
        _, output = docker(["start", "--attach", container_id], seconds)
        elapsed = round((time.monotonic() - started) * 1000)
        status, state = docker(["container", "inspect", "--format",
                                "{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}", container_id])
        parts = state.decode("ascii", errors="replace").strip().split("|")
        if status or len(parts) != 3 or parts[0] != "exited" or not parts[1].isdecimal():
            raise PolicyError("Isolated local process exit could not be verified")
        code = int(parts[1])
        return {"status": "resource_limit" if parts[2] == "true" else "failed" if code else "confirmed",
                "exit_code": code, "elapsed_ms": elapsed, "output": output}
    except TimeoutError:
        return {"status": "timeout", "exit_code": None, "elapsed_ms": round((time.monotonic() - started) * 1000),
                "output": b""}
    finally:
        status, output = docker(["container", "rm", "--force", "--volumes", name], supervise=False)
        if status and b"No such container" not in output:
            raise PolicyError("The isolated container could not be verified as removed")


def verify_daytime_container(root, binding, image):
    """Harmless containment canary for one separately operator-selected local image."""
    from tempfile import TemporaryDirectory

    probe = (
        'set -eu; read v < /work/probe; test "$v" = expected; '
        'printf ok >/scratch/writable; test ! -e "$1"; '
        'if (printf no >/work/forbidden) 2>/dev/null; then exit 21; fi; '
        'test ! -S /var/run/docker.sock; test ! -e /host_mnt; test -z "${SSH_AUTH_SOCK:-}"; '
        'for net in /sys/class/net/*; do test "$net" = /sys/class/net/lo; done; '
        'read memory < /sys/fs/cgroup/memory.max; test "$memory" = 536870912; '
        'read pids < /sys/fs/cgroup/pids.max; test "$pids" = 64; '
        'exec /bin/true'
    )
    with TemporaryDirectory(prefix="daytime-container-probe-", dir=root) as directory:
        temp = Path(directory)
        source = temp / "export"
        source.mkdir(mode=0o755)
        (source / "probe").write_text("expected\n")
        (source / "probe").chmod(0o444)
        outside = temp / "outside"
        outside.write_text("host-only canary")
        result = daytime_container(source, temp / "client", binding, image,
                                    ["/bin/sh", "-c", probe, "probe", str(outside)], 8)
        if result["status"] != "confirmed" or (source / "forbidden").exists():
            raise PolicyError("The reviewed image did not pass the local execution containment probe")
