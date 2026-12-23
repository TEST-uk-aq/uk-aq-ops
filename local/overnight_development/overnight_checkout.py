"""Approved ordinary TEST checkouts and deterministic local archives."""
from contextlib import contextmanager
from datetime import datetime
from difflib import unified_diff
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import re
import stat
import subprocess
import time
from uuid import uuid4

from overnight_policy import (CREDENTIAL_SCREENING_DIAGNOSTIC, LONDON, REVISION, CredentialScreeningError,
                              PolicyError, canonical, clean, contains_secret, content_digest, fingerprint, integer,
                              keys, private_dir, relative, slug)
from overnight_isolation import daytime_container, native_command
from overnight_remote import AUTHORITY_MARKER
from overnight_state import lock
from overnight_workspace import MAX_FILE, Workspace, archive_eligible, permitted, safe_name

MAX_PATHS = 40
# Internal local Git metadata batches, not an MCP source permission limit.
GIT_METADATA_PATHS = 256
GIT_METADATA_ARG_BYTES = 48_000
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@contextmanager
def _timed(timings, name):
    if timings is None:
        yield
        return
    started = time.monotonic()
    try:
        yield
    finally:
        timings[name] = round(timings.get(name, 0.0) + time.monotonic() - started, 6)


def source_path(value, *, write=False):
    path = relative(value)
    if any(ord(ch) < 32 or ch in ":*?[]\\" for ch in value) or contains_secret(value):
        raise PolicyError("Use a screened source path")
    if any(part.casefold() in {"private", "secrets", "credentials", "logs", "backups", "transcripts"}
           or (part.casefold().startswith(".env") and part.casefold() not in
               {".env.example", ".env.template", ".env.sample"})
           or part.casefold().startswith(("credentials.", "secrets.", "auth.", ".venv", ".vscode"))
           or part.casefold().endswith((".local.json", ".local.toml", ".local.yaml", ".local.yml"))
           or part.casefold().endswith((".log", ".bak", ".zip", ".tar", ".gz"))
           for part in path.parts):
        raise PolicyError("Private, credential and generated paths are outside the checkout capability")
    safe_name(path, write=write)
    return path


def source_paths(values, *, write=False, empty=False, maximum=MAX_PATHS):
    if not isinstance(values, list) or len(values) < int(not empty) or maximum is not None and len(values) > maximum:
        raise PolicyError("Supply a bounded list of exact source paths")
    paths = [source_path(value, write=write).as_posix() for value in values]
    if len({path.casefold() for path in paths}) != len(paths):
        raise PolicyError("Use distinct source paths")
    return sorted(paths)


def website_archive_workflow(name, repository):
    path = relative(name)
    return (repository == "uk-aq-website" and len(path.parts) == 3
            and path.parts[:2] == (".github", "workflows")
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.ya?ml", path.name) is not None)


def archive_relative(name, repository, day):
    path = relative(name)
    destination = f"workflows/{path.name}" if website_archive_workflow(name, repository) else name
    return relative(f"archive/{day}/{destination}")


def actual_repository(repository):
    return "TEST-uk-aq.github.io" if repository == "uk-aq-website" else repository


@contextmanager
def parent_fd(root, path, *, create=False, identity=None):
    # Each step is anchored to a descriptor; symlink swaps cannot redirect a write.
    fd = os.open(root, DIR_FLAGS)
    try:
        st = os.fstat(fd)
        if identity is not None and list(identity) != [st.st_dev, st.st_ino]:
            raise PolicyError("Approved checkout directory identity changed")
        for part in path.parts[:-1]:
            if create:
                try:
                    os.mkdir(part, mode=0o755, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def read_fd(fd, name, limit=MAX_FILE):
    try:
        leaf = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None, None
    with os.fdopen(leaf, "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            raise PolicyError("Expected a small regular file without links")
        data = handle.read(limit + 1)
        after = os.fstat(handle.fileno())
        stamp = lambda item: (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns)
        current = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if len(data) > limit or stamp(before) != stamp(after) or stamp(after) != stamp(current):
            raise PolicyError("File changed during the broker read")
        return data, stat.S_IMODE(before.st_mode)


def read_at(root, path, *, identity=None, limit=MAX_FILE):
    try:
        with parent_fd(root, path, identity=identity) as fd:
            return read_fd(fd, path.name, limit)
    except FileNotFoundError:
        return None, None


def stat_at(root, path, *, identity=None, limit=MAX_FILE):
    """Check an archive leaf without opening or reading its contents."""
    try:
        with parent_fd(root, path, identity=identity) as fd:
            try:
                info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                return None
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit):
                raise PolicyError("Expected a small regular file without links")
            return info
    except FileNotFoundError:
        return None


def read_checkout_file(root, path, identity):
    try:
        return read_at(root, path, identity=identity)
    except (PolicyError, OSError):
        raise PolicyError(f"Scoped path is no longer a safe regular file: {path}") from None


def screened_source(data):
    if data is not None and contains_secret(data.decode("utf-8")):
        raise CredentialScreeningError()
    return data


def git(root, *args, limit=4_000_000, missing=False):
    env = {"PATH": "/usr/bin:/bin", "LANG": "C", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_OPTIONAL_LOCKS": "0", "GIT_LITERAL_PATHSPECS": "1", "GIT_NO_LAZY_FETCH": "1",
           "GIT_NO_REPLACE_OBJECTS": "1"}
    if args[0] == "check-ignore":
        del env["GIT_LITERAL_PATHSPECS"]
    try:
        result = subprocess.run(["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                                 "-c", "protocol.allow=never", *args],
                                cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=10, check=False)
    except subprocess.TimeoutExpired:
        raise PolicyError("Local Git metadata check timed out") from None
    if missing and result.returncode == 1:
        return b""
    if result.returncode or len(result.stdout) > limit:
        raise PolicyError("Local Git metadata check failed")
    return result.stdout


def metadata_batches(paths):
    """Bound internal Git argv by both path count and encoded byte length."""
    batch, size = [], 0
    for name in paths:
        length = len(os.fsencode(name)) + 1
        if length > GIT_METADATA_ARG_BYTES:
            raise PolicyError("Source path exceeds the local Git metadata argument bound")
        if batch and (len(batch) >= GIT_METADATA_PATHS or size + length > GIT_METADATA_ARG_BYTES):
            yield batch
            batch, size = [], 0
        batch.append(name)
        size += length
    if batch:
        yield batch


def checkout_identity(root, owner, repository):
    if not isinstance(root, str) or not Path(root).is_absolute():
        raise PolicyError("Register an absolute ordinary TEST checkout path")
    path = Path(root)
    if path.resolve(strict=True) != path or not path.is_dir() or (path / ".git").is_symlink() or not (path / ".git").is_dir():
        raise PolicyError("Register a real ordinary TEST checkout without linked Git metadata")
    if git(path, "rev-parse", "--show-toplevel").decode().rstrip("\n") != str(path):
        raise PolicyError("Registered path differs from the Git checkout root")
    remote = git(path, "config", "--local", "--no-includes", "--get-all", "remote.origin.url")
    expected = f"{owner}/{repository}"
    approved = {f"{prefix}{expected}{suffix}\n".encode()
                for prefix in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
                for suffix in ("", ".git")}
    if remote not in approved:
        raise PolicyError("Registered checkout must have the exact approved TEST origin")
    info = path.stat()
    return path, [info.st_dev, info.st_ino]


def git_directory_identity(root):
    path = Path(root) / ".git"
    try:
        observed = path.lstat()
    except OSError:
        raise PolicyError("Local Git directory changed during the protected operation") from None
    if not stat.S_ISDIR(observed.st_mode):
        raise PolicyError("Local Git directory changed during the protected operation")
    return [observed.st_dev, observed.st_ino]


def valid_directory_identity(value):
    return (isinstance(value, list) and len(value) == 2
            and all(type(part) is int and part >= 0 for part in value))


def validate_checkout_directories(root, identity, expected_git_identity=None):
    try:
        observed_root = Path(root).lstat()
    except OSError:
        raise PolicyError("Local checkout root changed during the protected operation") from None
    if (not stat.S_ISDIR(observed_root.st_mode)
            or [observed_root.st_dev, observed_root.st_ino] != identity):
        raise PolicyError("Local checkout root changed during the protected operation")
    observed_git_identity = git_directory_identity(root)
    if expected_git_identity is not None and observed_git_identity != expected_git_identity:
        raise PolicyError("Local Git directory changed during the protected operation")
    return observed_git_identity


def checkout_lock(path, *, shared=False, observer=None):
    directory = private_dir(Path.home() / ".local/state/uk-aq-overnight-checkout-locks")
    return lock(directory / (fingerprint(str(path)) + ".lock"), shared=shared, observer=observer,
                reservation_kind="checkout")


def checkout_header(root, identity):
    from pathlib import PurePosixPath
    head = git(root, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    if not REVISION.fullmatch(head):
        raise PolicyError("Expected a pinned local Git HEAD")
    git_dir = root / ".git"
    if git_dir.is_symlink() or (git_dir / "index.lock").exists():
        raise PolicyError("Local Git metadata is unsafe or the index is being changed")
    if git(root, "ls-files", "--unmerged", "-z", limit=1_000_000):
        raise PolicyError("Unresolved Git index conflicts block direct development")
    index_data, _ = read_at(root, PurePosixPath(".git/index"), identity=identity, limit=32_000_000)
    # The primary index includes the split-index object identity. Fingerprint those objects too.
    split = git(root, "rev-parse", "--shared-index-path").decode().strip()
    shared_data = None
    if split:
        if not re.fullmatch(r"\.git/sharedindex\.[0-9a-f]{40,64}", split):
            raise PolicyError("Unexpected split-index path")
        shared_data, _ = read_at(root, relative(split), identity=identity, limit=32_000_000)
        if shared_data is None:
            raise PolicyError("Split-index object is unavailable")
    branch = git(root, "symbolic-ref", "--quiet", "HEAD", missing=True).decode().strip()
    if branch and (not branch.startswith("refs/heads/") or contains_secret(branch)):
        raise PolicyError("Unsafe local HEAD reference")
    return {"head": head, "head_ref": branch or None, "index": fingerprint([content_digest(index_data), content_digest(shared_data)])}


def instructions(root, identity, review, scope, *, archive=False, current=False, timings=None):
    with _timed(timings, "instruction_revision_lookup_seconds"):
        revision = git(root, "rev-parse", "--verify", "HEAD^{commit}").decode().strip() if current else review["revision"]
    if not REVISION.fullmatch(revision):
        raise PolicyError("Pin the reviewed local instruction revision")
    selected = {"AGENTS.md"}
    if not current:
        for name in review.get("paths", []):
            if relative(name).name not in ("AGENTS.md", "AGENTS.override.md"):
                raise PolicyError("Pin only reviewed AGENTS instruction files")
            selected.add(name)
    applicable = {"AGENTS.md", "AGENTS.override.md"}
    for name in scope:
        for directory in relative(name).parents:
            applicable.update(str(directory / filename) for filename in ("AGENTS.md", "AGENTS.override.md"))
    if current:
        selected = set()
        with _timed(timings, "instruction_tree_lookup_seconds"):
            for batch in metadata_batches(sorted(applicable)):
                records = git(root, "ls-tree", "-rz", revision, "--", *batch)
                selected.update(record.split(b"\t", 1)[1].decode()
                                for record in records.split(b"\0") if record)
        if "AGENTS.md" not in selected:
            raise PolicyError("The current committed AGENTS authority is missing")
    result = {}
    with _timed(timings, "instruction_source_and_blob_verification_seconds"):
        for name in sorted(selected | applicable):
            path = relative(name)
            body, _ = read_at(root, path, identity=identity)
            if body is None:
                if name in selected:
                    raise PolicyError("A reviewed local instruction file is missing")
                continue
            if name not in selected:
                raise PolicyError("Review the applicable local AGENTS files before granting this scope")
            screened_source(body)
            if body != git(root, "show", f"{revision}:{name}", limit=MAX_FILE):
                raise PolicyError("Local AGENTS instructions differ from the operator-reviewed revision")
            if name == "AGENTS.md" and not archive and AUTHORITY_MARKER.encode() not in body.splitlines():
                raise PolicyError("The repository has no reviewed controller-managed implementation opt-in")
            result[name] = content_digest(body)
    return result


def blob_index(root, paths, *, timings=None):
    if not paths:
        return {}, {}
    head = {}
    with _timed(timings, "head_tree_lookup_seconds"):
        for record in git(root, "ls-tree", "-rz", "HEAD", "--", *paths).split(b"\0"):
            if record:
                meta, name = record.split(b"\t", 1)
                head[name.decode()] = (meta.split()[0], meta.split()[2])
    return head, staged_index(root, paths, timings=timings)


def staged_index(root, paths, *, timings=None):
    """Read logical staged identities without an unnecessary HEAD tree query."""
    index = {}
    with _timed(timings, "staged_index_lookup_seconds"):
        for batch in metadata_batches(paths):
            if timings is not None:
                timings["staged_index_batches"] = timings.get("staged_index_batches", 0) + 1
            for record in git(root, "ls-files", "--stage", "-z", "--", *batch).split(b"\0"):
                if record:
                    meta, name = record.split(b"\t", 1)
                    mode, object_id, stage = meta.split()
                    if stage != b"0":
                        raise PolicyError("Conflicted index paths are outside delegated scope")
                    index[name.decode()] = (mode, object_id)
    return index


def baseline_files(root, identity, paths, *, skip_unreadable=False, algorithm=None,
                   include_staged=False, timings=None):
    heads, indexed = blob_index(root, paths, timings=timings)
    if paths:
        with _timed(timings, "ignore_rule_verification_seconds"):
            if git(root, "check-ignore", "--", *paths, missing=True):
                raise PolicyError("An ignored local file is outside the approved source boundary")
    if algorithm is None:
        with _timed(timings, "git_object_format_lookup_seconds"):
            algorithm = git(root, "rev-parse", "--show-object-format").decode().strip()
    if algorithm not in ("sha1", "sha256"):
        raise PolicyError("Unsupported Git object format")
    result = {}
    if timings is not None:
        timings["baseline_files_requested"] = timings.get("baseline_files_requested", 0) + len(paths)
    with _timed(timings, "source_read_screen_and_hash_seconds"):
        for name in paths:
            try:
                body, mode = read_at(root, relative(name), identity=identity)
                screened_source(body)
            except UnicodeError:
                if skip_unreadable:
                    continue
                raise
            except PolicyError as exc:
                if skip_unreadable and str(exc) in ("Expected a small regular file without links",
                                                      "Probable credential in scoped source"):
                    continue
                raise
            except OSError:
                if skip_unreadable and (root / name).is_symlink():
                    continue
                raise
            work = None if body is None else (
                b"100755" if mode & 0o100 else b"100644",
                hashlib.new(algorithm, f"blob {len(body)}\0".encode() + body).hexdigest().encode())
            if name in indexed and indexed[name][0] not in (b"100755", b"100644"):
                raise PolicyError("Git links or special paths are outside delegated scope")
            result[name] = {"sha256": content_digest(body), "mode": mode,
                            "dirty": heads.get(name) != indexed.get(name) or indexed.get(name) != work}
    if timings is not None:
        timings["baseline_files_recorded"] = timings.get("baseline_files_recorded", 0) + len(result)
    return (result, indexed) if include_staged else result


def repository_baseline(root, identity, *, include_staged=False, timings=None):
    """Screen ordinary tracked/untracked source without disclosing file bodies."""
    names = []
    with _timed(timings, "repository_git_inventory_seconds"):
        inventory = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                        limit=16_000_000)
    with _timed(timings, "repository_inventory_path_filtering_seconds"):
        for raw in inventory.split(b"\0"):
            if not raw:
                continue
            try:
                name = raw.decode("utf-8")
                source_path(name, write=True)
            except (UnicodeError, PolicyError):
                continue
            names.append(name)
        names = sorted(set(names))
    if timings is not None:
        timings["repository_inventory_paths"] = timings.get("repository_inventory_paths", 0) + len(names)
    result = {}
    staged = {}
    with _timed(timings, "git_object_format_lookup_seconds"):
        algorithm = git(root, "rev-parse", "--show-object-format").decode().strip()
    for batch in metadata_batches(names):
        if include_staged:
            part, part_staged = baseline_files(root, identity, batch, skip_unreadable=True, algorithm=algorithm,
                                               include_staged=True, timings=timings)
            staged.update(part_staged)
        else:
            part = baseline_files(root, identity, batch, skip_unreadable=True, algorithm=algorithm,
                                  timings=timings)
        result.update(part)
    if include_staged:
        staged = {name: item for name, item in staged.items() if name in result}
        return result, staged
    return result


def register(catalogue, config, repo):
    slug(repo)
    entry = catalogue["repositories"].get(repo)
    if entry is None or repo.casefold() == config["docs_repo"].casefold():
        raise PolicyError("Select a registered ordinary TEST repository")
    local = entry.get("local_checkout")
    if local is None or "review" not in entry:
        raise PolicyError("Select an operator-registered local checkout with reviewed instructions")
    keys(local, ("root", "archive_writes"), ("archive_exempt", "archive_required"))
    if type(local["archive_writes"]) is not bool:
        raise PolicyError("Archive writes require explicit local enablement")
    registered = (catalogue.get("toolbox", {}).get("resolved_catalogue", {})
                  .get("repositories", {}).get(repo, {}))
    record = registered.get("registration")
    actual = actual_repository(repo)
    if record:
        if (record.get("environment") != "TEST" or record.get("owner") != config["test_owner"]
                or record.get("repository") != actual
                or registered.get("local_checkout", {}).get("root") != local["root"]):
            raise PolicyError("Registered TEST checkout identity differs from the direct catalogue")
    identity = checkout_identity(local["root"], config["test_owner"], actual)
    return entry, local, *identity


def prepare_checkout(catalogue, config, repo, request, *, docs_authority, timings=None):
    entry, local, path, identity = register(catalogue, config, repo)
    broad = entry["policy"].get("source_mode") == "repository"
    if broad:
        source_paths(request.get("files", []), write=True, empty=True)
        source_paths(request.get("read_files", []), empty=True)
        if request.get("allow_dirty"):
            raise PolicyError("Repository-wide proposals pin pre-existing edits automatically")
        if entry["policy"]["read"] != ["."] or entry["policy"]["write"] != ["."]:
            raise PolicyError("Repository-wide checkout needs reviewed read and archive authority")
        reads = writes = ["."]
    else:
        writes = source_paths(request.get("files"), write=True, empty=True)
        reads = sorted(set(source_paths(request.get("read_files", []), empty=True)) | set(writes))
        dirty = source_paths(request.get("allow_dirty", []), empty=True)
        if len({name.casefold() for name in reads}) != len(reads) or len(reads) > MAX_PATHS or any(not permitted(relative(name), entry["policy"]["read"]) for name in reads):
            raise PolicyError("Use bounded files within the reviewed read scope")
        if any(not permitted(relative(name), entry["policy"]["write"]) for name in writes):
            raise PolicyError("Use exact writable paths within the reviewed checkout scope")
    review = entry["review"]
    with checkout_lock(path):
        observed_path, observed_identity = checkout_identity(str(path), config["test_owner"], actual_repository(repo))
        if observed_path != path or observed_identity != identity:
            raise PolicyError("Local checkout root changed before proposal preparation")
        git_identity = git_directory_identity(path)
        validate_checkout_directories(path, identity, git_identity)
        header = checkout_header(path, identity)
        if broad:
            baseline, staged_entries = repository_baseline(path, identity, include_staged=True, timings=timings)
        else:
            baseline, staged_entries = baseline_files(path, identity, reads, include_staged=True, timings=timings)
        applicable = instructions(path, identity, review, baseline if broad else reads, current=True, timings=timings)
        if checkout_header(path, identity) != header:
            raise PolicyError("Checkout changed during baseline review")
        validate_checkout_directories(path, identity, git_identity)
        if not broad and {name for name, item in baseline.items() if item["dirty"]} != set(dirty):
            actual = sorted(name for name, item in baseline.items() if item["dirty"])
            raise PolicyError("Explicitly review the exact pre-existing scoped edits: " + ", ".join(actual))
        if request.get("baseline_revision", header["head"]) != header["head"]:
            raise PolicyError("Requested HEAD differs from the registered checkout")
        if writes and not entry.get("daytime_checks"):
            raise PolicyError("Register reviewed direct daytime structural checks for edited source")
    if docs_authority is None:
        raise PolicyError("Register the authoritative TEST System Docs checkout")
    docs = docs_authority["root"]
    docs_identity = docs_authority["identity"]
    revision = docs_authority["revision"]
    docs_pins = docs_authority["files"]
    verify_docs_pin(docs, config["test_owner"], config["docs_repo"], revision, docs_pins,
                    identity=docs_identity, require_current=True)
    with checkout_lock(path, shared=True):
        if checkout_header(path, identity) != header:
            raise PolicyError("Checkout changed during proposal preparation")
        validate_checkout_directories(path, identity, git_identity)
    staged = {name: [mode.decode(), oid.decode()] for name, (mode, oid) in staged_entries.items()}
    return {"root": str(path), "identity": identity, "git_identity": git_identity, **header, "staged": staged,
            **({"source_mode": "repository"} if broad else {}),
            "registered_repository": (catalogue.get("toolbox", {}).get("resolved_catalogue", {})
                                      .get("repositories", {}).get(repo, {}).get("registration", {})
                                      .get("repository", actual_repository(repo))),
            "files": baseline, "instructions": applicable,
            "instruction_revision": header["head"],
            "archive_exempt": source_paths(local.get("archive_exempt", []), empty=True),
            "archive_required": source_paths(local.get("archive_required", []), empty=True),
            "docs_root": str(docs), "docs_identity": docs_identity, "docs_revision": revision,
            "docs_files": docs_pins}, reads, writes


def verify_docs_pin(root, owner, repository, revision, hashes, *, identity=None, require_current=False):
    """Verify immutable committed authority without making ordinary HEAD advancement a job lock."""
    if (not isinstance(revision, str) or not REVISION.fullmatch(revision)
            or not isinstance(hashes, dict) or not hashes):
        raise PolicyError("Pinned System Docs authority is incomplete")
    docs, observed_identity = checkout_identity(root, owner, repository)
    if identity is not None and observed_identity != identity:
        raise PolicyError("Registered System Docs checkout identity changed")
    head = git(docs, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    if require_current:
        from overnight_toolbox_source import require_selected_docs_revision
        require_selected_docs_revision(head, revision)
    try:
        if git(docs, "cat-file", "-t", revision, limit=32) != b"commit\n":
            raise PolicyError("Pinned System Docs commit is unavailable")
    except PolicyError:
        raise PolicyError("Pinned System Docs commit is unavailable") from None
    if head != revision:
        try:
            git(docs, "merge-base", "--is-ancestor", revision, head, limit=32)
        except PolicyError:
            raise PolicyError("Pinned System Docs is outside current HEAD ancestry") from None
    for name, pinned in hashes.items():
        if (not isinstance(name, str) or relative(name).parts[0] != "system_docs"
                or not isinstance(pinned, str) or not re.fullmatch(r"[0-9a-f]{64}", pinned)):
            raise PolicyError("Recorded System Docs contract identity is invalid")
        try:
            row = git(docs, "ls-tree", "-z", revision, "--", name, limit=2048)
            if (not row.startswith((b"100644 blob ", b"100755 blob ")) or
                    row.split(b"\t", 1)[-1] != name.encode() + b"\0"):
                raise PolicyError("Pinned System Docs path is not a regular committed source")
            body = git(docs, "show", f"{revision}:{name}", limit=MAX_FILE)
        except PolicyError:
            raise PolicyError("Pinned System Docs contract object is unavailable") from None
        if content_digest(screened_source(body)) != pinned:
            raise PolicyError("Pinned System Docs contract hash differs from the recorded authority")
    if require_current:
        require_selected_docs_revision(git(docs, "rev-parse", "--verify", "HEAD^{commit}").decode().strip(), revision)
    return head


def verify_prepared_docs(config, manifest):
    """Revalidate fresh proposal authority without changing any recorded pin."""
    authority = manifest.get("docs_authority")
    if authority is None:
        direct = manifest.get("direct_checkout", {})
        if "docs_revision" not in direct:
            return  # historical manifest without local authority evidence
        authority = {"root": direct["docs_root"], "identity": direct["docs_identity"],
                     "revision": direct["docs_revision"], "files": direct["docs_files"]}
    if authority["revision"] != manifest["docs_revision"]:
        raise PolicyError("Recorded System Docs authority differs from the proposal revision")
    verify_docs_pin(authority["root"], config["test_owner"], config["docs_repo"], authority["revision"],
                    authority["files"], identity=authority["identity"], require_current=True)


def validate_checkout(run, *, snapshots=(), initial_admission=False, timings=None,
                      operation_git_identity=None):
    manifest, config = run["manifest"], run["config"]
    direct = manifest["direct_checkout"]
    broad = direct.get("source_mode") == "repository"
    repo = manifest["tasks"][0]["repo"]
    root, identity = checkout_identity(direct["root"], config["test_owner"],
                                       direct.get("registered_repository", actual_repository(repo)))
    if identity != direct["identity"]:
        raise PolicyError("Approved checkout root directory changed")
    if operation_git_identity is None:
        operation_git_identity = git_directory_identity(root)
    elif not valid_directory_identity(operation_git_identity):
        raise PolicyError("Current operation Git-directory identity is invalid")
    validate_checkout_directories(root, identity, operation_git_identity)
    if "git_identity" in direct:
        if (not valid_directory_identity(direct["git_identity"])
                or direct["git_identity"] != operation_git_identity):
            raise PolicyError("Approved checkout Git directory changed")
    with _timed(timings, "checkout_identity_and_header_seconds"):
        header = checkout_header(root, identity)
    changed = (header != {key: direct[key] for key in ("head", "head_ref", "index")}
               if "staged" not in direct else
               any(header[key] != direct[key] for key in (("head", "head_ref", "index") if broad else ("head", "head_ref"))))
    if changed:
        raise PolicyError("Approved checkout HEAD or index drifted")
    if "staged" in direct and not broad:
        current_staged = staged_index(root, direct["files"], timings=timings)
        staged = {name: [mode.decode(), oid.decode()] for name, (mode, oid) in current_staged.items()}
        if staged != direct["staged"]:
            raise PolicyError("Scoped staged entries changed")
    review = {"revision": direct["instruction_revision"], "paths": list(direct["instructions"])}
    if not broad:
        if instructions(root, identity, review, direct["files"], timings=timings) != direct["instructions"]:
            raise PolicyError("Pinned local instructions changed")
    if "docs_revision" in direct:
        if manifest.get("docs_revision") != direct["docs_revision"]:
            raise PolicyError("Recorded System Docs revision differs from the direct job authority")
        verify_docs_pin(direct["docs_root"], config["test_owner"], config["docs_repo"],
                        direct["docs_revision"], direct["docs_files"], identity=direct["docs_identity"],
                        require_current=initial_admission)
    owned = {row["path"]: row for row in snapshots}
    current = {}
    if broad:
        current, current_staged = repository_baseline(root, identity, include_staged=True, timings=timings)
        current_staged = {name: value for name, value in current_staged.items() if name in direct["files"]}
        staged = {name: [mode.decode(), oid.decode()] for name, (mode, oid) in current_staged.items()}
        if "staged" in direct and staged != direct["staged"]:
            raise PolicyError("Scoped staged entries changed")
        if set(current) - set(direct["files"]) - set(owned):
            raise PolicyError("Unexpected new ordinary source in the delegated checkout")
        applicable = instructions(root, identity, review, set(direct["files"]) | set(owned),
                                  current=True, timings=timings)
        if applicable != direct["instructions"]:
            raise PolicyError("Applicable repository instructions changed during delegated development")
    def observed(name):
        # The current inventory was freshly and safely read in this call.
        # Re-read excluded or absent names explicitly; never infer their state.
        if name in current:
            return current[name]["sha256"], current[name]["mode"]
        data, mode = read_checkout_file(root, source_path(name), identity)
        return content_digest(data), mode

    for name, pin in direct["files"].items():
        digest, mode = observed(name)
        row = owned.get(name)
        expected = (row["expected"], row["pending"]) if row else (pin["sha256"],)
        if digest not in expected or (digest != "missing" and mode != (
                (row["mode"] or 0o600) if row else pin["mode"])):
            raise PolicyError(f"Unexpected outside change in scope: {name}")
    if broad:
        for name, row in owned.items():
            if name not in direct["files"]:
                digest, mode = observed(name)
                if (digest not in (row["expected"], row["pending"]) or
                        digest != "missing" and mode != (row["mode"] or 0o600)):
                    raise PolicyError(f"Unexpected outside change in scope: {name}")
        if checkout_header(root, identity) != header:
            raise PolicyError("Checkout metadata changed during repository verification")
    validate_checkout_directories(root, identity, operation_git_identity)
    return root


def archive_one(store, root, identity, name, *, action, exempt, required=(), provenance=None,
                expected=None, repository=None):
    workflow = website_archive_workflow(name, repository)
    path = source_path(name, write=not workflow)
    if name in exempt or (name not in required and not workflow and not archive_eligible(path, repository)):
        return {"path": name, "status": "exempt"}
    data, mode = read_at(root, path, identity=identity)
    screened_source(data)
    day = datetime.now(LONDON).date().isoformat()
    archive = archive_relative(name, repository, day)
    base = {"path": name, "archive": str(archive), "date_london": day}
    digest = content_digest(data)
    base["source_sha256"] = digest
    if expected is not None and expected != digest:
        raise PolicyError("Current source does not match the reviewed pre-change digest")
    checkout = fingerprint([str(root), identity])
    path_key = str(archive)
    historical = store.one("SELECT sha256,created,provenance FROM local_archive_receipt_history "
                           "WHERE checkout=? AND path=? ORDER BY id DESC LIMIT 1", checkout, path_key)
    known = historical or store.one("SELECT sha256,created,provenance FROM local_archive_receipts "
                                    "WHERE checkout=? AND path=?", checkout, path_key)
    archive_info = stat_at(root, archive, identity=identity)
    if archive_info is not None and action in ("ensure", "prepare"):
        return {**base, "status": "reused",
                "first_copy_evidence": "controller_receipt" if known else "unknown"}
    if archive_info is not None:
        archived, _ = read_at(root, archive, identity=identity)
        if archived is None:
            raise PolicyError("Archive changed during explicit verification")
        screened_source(archived)
        archived_hash = content_digest(archived)
        if known and known["sha256"] != archived_hash:
            raise PolicyError("Recorded archive bytes have changed")
        missing_receipt = not known and action in ("prepare", "verify")
        return {**base, "status": "uncertain" if missing_receipt else "reused",
                "archive_sha256": archived_hash, "matches_current": archived_hash == digest,
                "first_copy_evidence": "controller_receipt" if known else "unknown",
                **({"reason": "first_copy_receipt_unavailable"} if missing_receipt else {})}
    if action in ("status", "verify"):
        return {**base, "status": "missing",
                "first_copy_evidence": "controller_receipt" if known else "absent"}
    if data is None:
        return {**base, "status": "exempt", "reason": "no_existing_source"}
    if not provenance:
        return {**base, "status": "uncertain", "reason": "pre_change_bytes_require_review"}
    if action != "prepare":
        return {**base, "status": "missing", "first_copy_evidence": "absent"}
    with parent_fd(root, archive, create=True, identity=identity) as fd:
        temp = f".uk-aq-archive-{uuid4().hex}.tmp"
        try:
            write_temp(fd, temp, data, mode)
            if read_fd(fd, temp)[0] != data or read_at(root, path, identity=identity) != (data, mode):
                raise PolicyError("Source or archive copy changed before publication")
            try:
                os.link(temp, archive.name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError:
                return archive_one(store, root, identity, name, action=action, exempt=exempt,
                                   required=required, expected=digest, repository=repository)
        finally:
            try:
                os.unlink(temp, dir_fd=fd)
            except FileNotFoundError:
                pass
        if read_fd(fd, archive.name)[0] != data:
            raise PolicyError("Exact published archive could not be verified")
        os.fsync(fd)
    if known:
        store.update("INSERT INTO local_archive_receipt_history (checkout,path,sha256,created,provenance) "
                     "VALUES (?,?,?,?,?)", checkout, path_key, digest, time.time(),
                     "recreated_after_missing_copy:" + provenance)
    else:
        store.update("INSERT INTO local_archive_receipts VALUES (?,?,?,?,?)",
                     checkout, path_key, digest, time.time(), provenance)
    return {**base, "status": "created", "archive_sha256": digest, "matches_current": True,
            "first_copy_evidence": "controller_receipt"}


def write_temp(fd, name, data, mode):
    leaf = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    with os.fdopen(leaf, "wb") as handle:
        handle.write(data)
        handle.flush()
        os.fchmod(handle.fileno(), mode if mode is not None else 0o600)
        os.fsync(handle.fileno())


def standalone_archive(store, operator, repo, files, action, expected=None, *, source=None, tick=lambda: None):
    if source is None:
        entry, local, root, identity = register(operator.catalogue(), operator.controller_config(), repo)
    else:
        entry, root, identity = source.entry, source.git.root, list(source.git.identity)
        local = entry["local_checkout"]
    paths = source_paths(files)
    for name in paths:
        source_path(name, write=not website_archive_workflow(name, repo))
    expected = expected or {}
    keys(expected, (), tuple(paths))
    if any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value) for value in expected.values()):
        raise PolicyError("Expected values must be reviewed source SHA-256 digests")
    if (action not in ("status", "prepare", "verify", "ensure") or
            action in ("prepare", "ensure") and local["archive_writes"] is not True):
        raise PolicyError("The operator has not enabled standalone archive writes here")
    if any(not permitted(relative(name), entry["policy"]["write"]) for name in paths):
        raise PolicyError("Archive source is outside the reviewed write scope")
    exempt = source_paths(local.get("archive_exempt", []), empty=True)
    required = source_paths(local.get("archive_required", []), empty=True)
    if set(required) & set(exempt):
        raise PolicyError("Archive overrides must be disjoint")
    rows = []
    with checkout_lock(root, shared=action in ("status", "verify")):
        if source is not None:
            source.validate()
        operation_git_identity = validate_checkout_directories(
            root, identity, list(source.git.git_identity) if source is not None else None)
        for name in paths:
            tick()
            try:
                workflow = website_archive_workflow(name, repo)
                needed = (archive_eligible(relative(name), repo) or workflow or name in required) and name not in exempt
                if action == "ensure":
                    # Inspect this exact path before a reused archive or an exemption can complete the batch.
                    heads, indexed = blob_index(root, [name])
                    instructions(root, identity, entry["review"], [name], archive=True, current=True)
                    observed = archive_one(store, root, identity, name, action="ensure", exempt=exempt,
                                           required=required, repository=repo)
                    if observed["status"] in ("reused", "exempt") and (observed["status"] == "reused" or not needed):
                        rows.append(observed)
                        continue
                    data, _ = read_at(root, source_path(name, write=not workflow), identity=identity)
                    if data is None:
                        if name not in heads and name not in indexed:
                            rows.append({"path": name, "status": "exempt", "reason": "no_prior_source"})
                            continue
                        raise PolicyError("Established pre-change source bytes are unavailable")
                    rows.append(archive_one(store, root, identity, name, action="prepare", exempt=exempt,
                                            required=required, provenance="observed_current_pre_edit",
                                            expected=content_digest(data), repository=repo))
                    continue
                before = expected.get(name)
                clean_baseline = False
                if source is None:
                    instructions(root, identity, entry["review"], [name], archive=True)
                    clean_baseline = needed and not baseline_files(root, identity, [name])[name]["dirty"]
                else:
                    source.instructions([name])
                    if needed:
                        head, index, work = (source.file(endpoint, name) for endpoint in ("head", "index", "worktree"))
                        if work.state == "withheld" and work.withheld_reason == "credential_screening":
                            raise CredentialScreeningError()
                        if work.state not in ("present", "missing"):
                            raise PolicyError("Archive requires reviewed regular TEST source")
                        clean_baseline = head == index == work
                        if before is None:
                            before = work.digest if work.state == "present" else "missing"
                provenance = ("operator_reviewed_pre_change" if name in expected else
                              "matches_local_head_and_index" if clean_baseline else None)
                if action == "prepare" and needed and provenance is None:
                    observed, _ = read_at(root, source_path(name, write=not workflow), identity=identity)
                    screened_source(observed)
                    if before is None:
                        before = content_digest(observed)
                    provenance = "observed_current_pre_edit"
                rows.append(archive_one(store, root, identity, name, action=action, exempt=exempt,
                                        required=required, provenance=provenance, expected=before,
                                        repository=repo))
            except (PolicyError, OSError, UnicodeError, subprocess.TimeoutExpired) as exc:
                rows.append({"path": name, "status": "blocked",
                             "reason": CREDENTIAL_SCREENING_DIAGNOSTIC
                             if isinstance(exc, CredentialScreeningError) else
                             str(exc) if isinstance(exc, PolicyError) else "unsafe_or_unreadable_file"})
        if source is not None:
            source.validate()
        validate_checkout_directories(root, identity, operation_git_identity)
    return {"repository": repo, "operation": f"archive_{action}", "files": rows}


class DirectWorkspace(Workspace):
    def __init__(self, store, run, task, tick):
        self.direct = run["manifest"]["direct_checkout"]
        self._operation_git_identity = None
        super().__init__(store, run, task, Path(self.direct["root"]), tick)

    def scoped(self, name, *, write=False):
        path = source_path(name, write=write)
        if (self.direct.get("source_mode") != "repository" and
                (name not in self.spec["write" if write else "read"] or
                (name not in self.direct["files"] and (write or name not in self.direct["instructions"])))):
            raise PolicyError("Path is outside the exact approved checkout scope")
        if self.direct.get("source_mode") == "repository":
            if git(self.path, "check-ignore", "--", name, missing=True):
                raise PolicyError("Ignored local source is outside repository-wide eligibility")
            current = instructions(self.path, self.direct["identity"],
                                   {"revision": self.direct["instruction_revision"], "paths": []},
                                   [name], current=True)
            if any(self.direct["instructions"].get(key) != value for key, value in current.items()):
                raise PolicyError("Applicable repository instructions exceed pinned authority")
        return self.path / path

    def capture_git_identity(self):
        if self._operation_git_identity is not None:
            self.verify_git_identity(self._operation_git_identity)
            return self._operation_git_identity
        observed = validate_checkout_directories(self.path, self.direct["identity"])
        if "git_identity" in self.direct:
            recorded = self.direct["git_identity"]
            if not valid_directory_identity(recorded) or recorded != observed:
                raise PolicyError("Approved checkout Git directory changed")
        return observed

    @contextmanager
    def protected_git_operation(self):
        active = self._operation_git_identity
        if active is not None:
            self.verify_git_identity(active)
            yield active
            self.verify_git_identity(active)
            return
        identity = self.capture_git_identity()
        self._operation_git_identity = identity
        try:
            yield identity
            self.verify_git_identity(identity)
        finally:
            self._operation_git_identity = None

    def verify_git_identity(self, expected):
        observed = validate_checkout_directories(self.path, self.direct["identity"], expected)
        if "git_identity" in self.direct and observed != self.direct["git_identity"]:
            raise PolicyError("Approved checkout Git directory changed")

    def verify_search_batch(self, names, operation_git_identity=None):
        if operation_git_identity is None:
            operation_git_identity = self.capture_git_identity()
        self.verify_git_identity(operation_git_identity)
        for name in names:
            source_path(name)
        if git(self.path, "check-ignore", "--", *names, missing=True):
            raise PolicyError("Ignored local source is outside repository-wide eligibility")
        current = instructions(self.path, self.direct["identity"],
                               {"revision": self.direct["instruction_revision"], "paths": []},
                               names, current=True)
        if any(self.direct["instructions"].get(key) != value for key, value in current.items()):
            raise PolicyError("Applicable repository instructions exceed pinned authority")
        self.verify_git_identity(operation_git_identity)

    def file_state(self, name, snapshot):
        return self._verified_file_state(name, snapshot, self.scoped(name))

    def _verified_file_state(self, name, snapshot, path):
        body, mode = read_checkout_file(self.path, path.relative_to(self.path), self.direct["identity"])
        digest = content_digest(body)
        if name in self.direct["instructions"] and digest != self.direct["instructions"][name]:
            raise PolicyError(f"Pinned local instructions changed: {name}")
        if name in self.direct["files"] or (self.direct.get("source_mode") == "repository" and
                                             name not in self.direct["instructions"]):
            pin = self.direct["files"].get(name, {"sha256": "missing", "mode": None})
            expected, expected_mode = (pin["sha256"],), pin["mode"]
            if snapshot:
                expected = (snapshot["expected"], snapshot["pending"])
                expected_mode = snapshot["mode"] or 0o600
            if digest not in expected or body is not None and mode != expected_mode:
                raise PolicyError(f"Unexpected outside change in scope: {name}")
        return screened_source(body), mode

    def file(self, path):
        name = path.relative_to(self.path).as_posix()
        snapshot = self.store.one("SELECT expected,pending,mode FROM snapshots "
                                  "WHERE run=? AND task=? AND experiment=? AND path=?", *self.identity, name)
        return self.file_state(name, snapshot)[0]

    def list_files(self, prefix=None, query=None):
        if self.direct.get("source_mode") == "repository":
            if query is not None and (not query.isdecimal() or int(query) < 1):
                raise PolicyError("List page must be a bounded decimal page number")
            page = int(query or "1")
            if prefix is not None:
                source_path(prefix)
            start = prefix.rstrip("/") + "/" if prefix else ""
            names = sorted(set(self.direct["files"]) | {row["path"] for row in self.rows()})
            children = {}
            for name in names:
                self.tick()
                if not name.startswith(start):
                    continue
                rest = name[len(start):]
                child = start + rest.split("/", 1)[0]
                children[child] = {"path": child, "directory": "/" in rest,
                                   "exists": True}
            ordered = list(children.values())
            offset = (page - 1) * 150
            return {"paths": ordered[offset:offset + 150], "page": page,
                    "next_query": str(page + 1) if offset + 150 < len(ordered) else None,
                    "total": len(ordered)}
        snapshots = {row["path"]: row for row in self.rows()}
        return {"paths": [{"path": name, "exists": self.file_state(name, snapshots.get(name))[0] is not None}
                          for name in sorted(set(self.spec["read"] + self.spec["write"]))]}

    def inputs(self, paths):
        snapshots = {row["path"]: row for row in self.rows()}
        size = 0
        selected = (sorted(snapshots) if self.direct.get("source_mode") == "repository" and "." in paths
                    else sorted(set(paths)))
        for name in selected:
            body, mode = self.file_state(name, snapshots.get(name))
            if body is not None:
                size += len(body)
                if size > 32_000_000:
                    raise PolicyError("Scoped input exceeds the bounded byte limit")
                yield name, body, mode

    def execute_local(self, raw, scratch_root, authority):
        """Use only admitted source bytes and disposable outputs for a daytime command."""
        if not isinstance(raw, str) or len(raw) > 12_000 or contains_secret(raw):
            raise PolicyError("Local execution requires bounded, credential-free JSON")
        try:
            request = json.loads(raw)
        except (ValueError, RecursionError):
            raise PolicyError("Local execution requires a JSON command object") from None
        keys(request, ("argv",), ("inputs", "seconds"))
        argv = request["argv"]
        if (not isinstance(argv, list) or not 1 <= len(argv) <= 40 or
                any(not isinstance(arg, str) or not 1 <= len(arg) <= 4096 or "\x00" in arg for arg in argv)
                or argv[0].startswith("-")):
            raise PolicyError("Use one bounded argument vector")
        rule = authority["local_execution"]
        started = time.monotonic()
        self.reconcile()
        if argv[0] == "git":
            if set(request) != {"argv"}:
                raise PolicyError("Git inspection uses the verified checkout journal")
            if argv == ["git", "status"]:
                rows = self.rows()
                dirty = sorted({name for name, item in self.direct["files"].items() if item["dirty"]}
                               | {row["path"] for row in rows})
                result = {"head": self.direct["head"], "changes": dirty[:80], "total_changes": len(dirty),
                          "staged_entries": len(self.direct["staged"]), "scope": "admitted files and source journal"}
            elif len(argv) in (3, 4) and argv[1] == "diff":
                source_path(argv[2])
                page = argv[3] if len(argv) == 4 else "1"
                if len(page) > 4 or not page.isascii() or not page.isdecimal():
                    raise PolicyError("Use a bounded diff page")
                result = direct_diff(self.store, self.run["id"], argv[2], int(page))
            else:
                raise PolicyError("Git inspection supports status and diff with a scoped file and optional page")
            return {"status": "confirmed", "exit_code": 0, "elapsed_ms": round((time.monotonic() - started) * 1000),
                    "input_sha256": fingerprint([self.direct["head"], self.direct["index"], self.candidate_hash()]),
                    "coverage": "reviewed source journal", "untrusted_data": result}
        native = authority.get("native")
        image = rule.get("image")
        if not native and not image:
            raise PolicyError("Only verified Git inspection is enabled for this repository")
        selectors = request.get("inputs")
        if not isinstance(selectors, list) or not 1 <= len(selectors) <= 60:
            raise PolicyError("Select exact paths or directory prefixes from the approved source inventory")
        inventory = set(self.direct["files"]) | {row["path"] for row in self.rows()}
        selected = set()
        for name in selectors:
            if not isinstance(name, str):
                raise PolicyError("Use a repository-relative source path")
            if name == ".":
                selected.update(inventory)
                continue
            source_path(name)
            matches = {path for path in inventory if path == name or path.startswith(name + "/")}
            if not matches:
                raise PolicyError("A requested local execution input is outside the approved source inventory")
            selected.update(matches)
        if not 1 <= len(selected) <= 2000:
            raise PolicyError("Select at most 2000 screened local execution inputs")
        seconds = integer(request.get("seconds", rule["timeout"]), 1, rule["timeout"], "local command seconds")
        with TemporaryDirectory(prefix="daytime-exec-", dir=scratch_root) as directory:
            root = Path(directory)
            export = root / "source"
            export.mkdir(mode=0o755)
            inputs = list(self.inputs(selected))
            if {name for name, _, _ in inputs} != selected:
                raise PolicyError("A selected local execution input is missing; narrow the exact source scope")
            identity = self.input_digest(inputs)
            for name, body, mode in inputs:
                self.tick()
                out = export / name
                out.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                # The broker runs with umask 077; the isolated mapped UID needs
                # to read only this private export, never its host parent.
                for parent in out.parents:
                    parent.chmod(0o755)
                    if parent == export:
                        break
                out.write_bytes(body)
                out.chmod(0o555 if mode & 0o100 else 0o444)
            seconds = min(seconds, int(self.run["deadline"] - time.time()))
            if seconds <= 0:
                raise PolicyError("Insufficient time before the run deadline for local execution")
            if native:
                result = native_command(export, root / "scratch", native, argv, seconds, tick=self.tick)
            else:
                result = daytime_container(export, root / "client", authority["container"], image,
                                            argv, seconds, tick=self.tick)
            self.reconcile()
            if identity != self.input_digest(self.inputs(selected)):
                raise PolicyError("Local execution inputs changed during the command")
        output = result.pop("output")
        if result["exit_code"] in (126, 127):
            result["status"] = "missing_or_inaccessible_executable"
        screen = output.decode("utf-8", errors="replace")
        limited = result.pop("output_limited", False) or len(output) > 8192
        if limited:
            screen = "[withheld: command exceeded the output capture limit]"
        elif contains_secret(screen):
            screen = "[withheld: probable credential]"
        return {**result, "input_sha256": identity,
                "coverage": {"input_files": len(inputs), "input_bytes": sum(len(body) for _, body, _ in inputs),
                             "scope": "screened source export", "backend": "native" if native else "docker",
                             **({"image": image} if image else {})},
                "output_truncated": limited or len(output) > 4000,
                "untrusted_output": clean(screen, 4000)}

    def search(self, query):
        if self.direct.get("source_mode") != "repository":
            return super().search(query)
        if not isinstance(query, str) or not 1 <= len(query) <= 200 or "\n" in query:
            raise PolicyError("Search requires a bounded single-line literal")
        matches, withheld = [], []
        snapshots = {row["path"]: row for row in self.rows()}
        for batch in metadata_batches(sorted(set(self.direct["files"]) | set(snapshots))):
            self.tick()
            operation_git_identity = self.capture_git_identity()
            self.verify_search_batch(batch, operation_git_identity)
            for name in batch:
                self.tick()
                try:
                    data, _ = self._verified_file_state(name, snapshots.get(name), self.path / source_path(name))
                    if data is None:
                        continue
                    content = data.decode("utf-8")
                except PolicyError as exc:
                    if "Probable credential" not in str(exc):
                        raise
                    withheld.append(name)
                    continue
                except UnicodeError:
                    withheld.append(name)
                    continue
                for line, value in enumerate(content.splitlines(), 1):
                    if query.casefold() in value.casefold():
                        matches.append({"path": name, "line": line, "text": value[:300]})
                        if len(matches) == 80:
                            break
                if len(matches) == 80:
                    break
            # Recheck shared authority before disclosing this batch, including early results.
            self.tick()
            self.verify_search_batch(batch, operation_git_identity)
            if len(matches) == 80:
                return {"matches": matches, "withheld": withheld[:50], "truncated": True}
        return {"matches": matches, "withheld": withheld[:50], "truncated": False}

    def reconcile(self):
        operation_git_identity = self.capture_git_identity()
        validate_checkout(self.run, snapshots=self.rows(), operation_git_identity=operation_git_identity)
        super().reconcile()
        self.verify_git_identity(operation_git_identity)

    def archive_for(self, name, action, *, expected=None):
        self.scoped(name, write=True)
        operation_git_identity = self.capture_git_identity()
        pin = self.direct["files"].get(name, {"sha256": "missing", "dirty": False})
        provenance = ("reviewed_checkout_baseline" if not pin["dirty"] else
                      "direct_workspace_pre_change" if action == "prepare" and expected is not None else None)
        receipt = archive_one(self.store, self.path, self.direct["identity"], name, action=action,
                              exempt=self.direct["archive_exempt"], required=self.direct["archive_required"],
                              expected=expected, provenance=provenance,
                              repository=self.task["repo"])
        if action == "prepare":
            if receipt["status"] in ("created", "reused"):
                archived, _ = read_at(self.path, relative(receipt["archive"]), identity=self.direct["identity"])
                if archived is None:
                    raise PolicyError("Delegated archive disappeared before evidence capture")
                screened_source(archived)
                digest = content_digest(archived)
                if receipt.get("archive_sha256") not in (None, digest):
                    raise PolicyError("New delegated archive changed before evidence capture")
                receipt["archive_sha256"] = digest
                checkout = fingerprint([str(self.path), self.direct["identity"]])
                known = self.store.one("SELECT sha256 FROM local_archive_receipt_history WHERE checkout=? AND path=? ORDER BY id DESC LIMIT 1", checkout, receipt["archive"]) or self.store.one(
                    "SELECT sha256 FROM local_archive_receipts WHERE checkout=? AND path=?", checkout, receipt["archive"])
                if known and known["sha256"] != digest:
                    receipt["first_copy_evidence"] = "historical_receipt_differs"
            self.store.event(self.run["id"], "direct_archive", canonical(receipt))
        self.verify_git_identity(operation_git_identity)
        return receipt

    def archive(self, path, before, mode):
        if before is None:
            return None
        receipt = self.archive_for(str(path), "prepare", expected=content_digest(before))
        if receipt["status"] == "uncertain":
            if receipt.get("reason") == "first_copy_receipt_unavailable":
                raise PolicyError("First-copy archive receipt is unavailable")
            raise PolicyError("Archive the reviewed dirty source before editing it")
        return {"path": receipt.get("archive", str(path)), "status": receipt["status"]}

    def save(self, name, content, expected=None, **options):
        target = self.scoped(name, write=True)
        self.reconcile()
        operation_git_identity = self.capture_git_identity()
        # The existing journal records exact screened pre-change bytes and the intended digest.
        result = super().save(name, content, expected, **options)
        if self.file(target) != content:
            raise PolicyError("Source changed after the broker write")
        self.verify_git_identity(operation_git_identity)
        return result

    def apply(self, target, content, mode):
        name = target.relative_to(self.path).as_posix()
        path = self.scoped(name, write=True).relative_to(self.path)
        row = next(row for row in self.rows() if row["path"] == name)
        self.tick()
        operation_git_identity = self.capture_git_identity()
        validate_checkout(self.run, snapshots=self.rows(), operation_git_identity=operation_git_identity)
        self.verify_git_identity(operation_git_identity)
        with parent_fd(self.path, path, create=content is not None, identity=self.direct["identity"]) as fd:
            temporary = f".uk-aq-edit-{uuid4().hex}.tmp"
            try:
                if content is not None:
                    write_temp(fd, temporary, content, mode)
                header = checkout_header(self.path, self.direct["identity"])
                changed = (header != {key: self.direct[key] for key in ("head", "head_ref", "index")}
                           if "staged" not in self.direct else
                           any(header[key] != self.direct[key] for key in
                               (("head", "head_ref", "index") if self.direct.get("source_mode") == "repository"
                                else ("head", "head_ref"))))
                if changed:
                    raise PolicyError("Approved checkout HEAD or index changed before the broker write")
                self.verify_git_identity(operation_git_identity)
                if "staged" in self.direct:
                    staged_entries = staged_index(self.path, self.direct["files"])
                    staged = {entry: [entry_mode.decode(), oid.decode()]
                              for entry, (entry_mode, oid) in staged_entries.items()}
                    if staged != self.direct["staged"]:
                        raise PolicyError("Scoped staged entries changed before the broker write")
                self.store.assert_open(self.run["id"])
                current, current_mode = read_fd(fd, path.name)
                if (content_digest(current) != row["expected"] or
                        current is not None and current_mode != (row["mode"] or 0o600)):
                    raise PolicyError("Source changed before the broker write")
                if content is None:
                    os.unlink(path.name, dir_fd=fd)
                else:
                    os.replace(temporary, path.name, src_dir_fd=fd, dst_dir_fd=fd)
                os.fsync(fd)
                self.verify_git_identity(operation_git_identity)
            finally:
                try:
                    os.unlink(temporary, dir_fd=fd)
                except FileNotFoundError:
                    pass

    def docs(self, name, start=None, end=None):
        if name not in self.direct["docs_files"]:
            raise PolicyError("System Docs file is outside the reviewed contract scope")
        root = Path(self.direct["docs_root"])
        revision = self.run["manifest"]["docs_revision"]
        if revision != self.direct["docs_revision"]:
            raise PolicyError("Recorded System Docs revision differs from the direct job authority")
        verify_docs_pin(str(root), self.run["config"]["test_owner"], self.run["config"]["docs_repo"],
                        revision, {name: self.direct["docs_files"][name]}, identity=self.direct["docs_identity"])
        data = screened_source(git(root, "show", f"{revision}:{name}", limit=MAX_FILE))
        if content_digest(data) != self.direct["docs_files"][name]:
            raise PolicyError("Reviewed System Docs content changed")
        lines = data.decode().splitlines(keepends=True)
        if start is None and end is None and len(data) > 48_000:
            return {"path": f"docs:{name}", "lines": len(lines), "hint": "Select a smaller line range"}
        if start is not None or end is not None:
            try:
                first, last = int(start or 0), int(end or 0)
            except (TypeError, ValueError):
                raise PolicyError("Use valid one-based line bounds") from None
            if not 1 <= first <= last <= len(lines) or last - first >= 601:
                raise PolicyError("Use valid one-based line bounds")
            lines = lines[first - 1:last]
        content = "".join(lines)
        if len(content.encode()) > 48_000:
            raise PolicyError("Select a smaller line range")
        return {"path": f"docs:{name}", "sha256": content_digest(data), "text": content}


def direct_report(store, run_id, page=1):
    run = store.run(run_id)
    direct = run["manifest"].get("direct_checkout")
    if not direct:
        raise PolicyError("This run does not use a direct working tree")
    rows = store.rows("SELECT task,path,expected,pending FROM snapshots WHERE run=? ORDER BY task,path", run_id)
    changes = []
    for row in rows:
        name = row["path"]
        before = direct["files"].get(name, {"sha256": "missing", "dirty": False})
        if row["expected"] == before["sha256"] and not row["pending"]:
            continue
        try:
            data, mode = read_at(Path(direct["root"]), relative(name), identity=direct["identity"])
            screened_source(data)
            current = content_digest(data)
        except (PolicyError, OSError, UnicodeError):
            current, mode = None, None
        changes.append({"path": name, "objective": row["task"], "before_sha256": before["sha256"],
                        "delegated_sha256": row["expected"], "current_sha256": current, "current_mode": mode,
                        "pre_existing_change": before["dirty"], "unresolved_write": row["pending"] is not None,
                        "matches_delegated_result": current == row["expected"] and row["pending"] is None})
    broad = direct.get("source_mode") == "repository"
    if broad and (type(page) is not int or page < 1):
        raise PolicyError("Select a positive changed-file page")
    archives = [json.loads(row["message"]) for row in store.rows(
        "SELECT message FROM events WHERE run=? AND kind='direct_archive' ORDER BY id DESC", run_id)]
    total_changes, total_archives = len(changes), len(archives)
    if broad:
        first = (page - 1) * 10
        if first >= max(total_changes, total_archives) and (total_changes or total_archives or page != 1):
            raise PolicyError("Changed-file page exceeds the report")
        changes, archives = changes[first:first + 10], archives[first:first + 10]
    local_execution = [json.loads(row["message"]) for row in store.rows(
        "SELECT message FROM events WHERE run=? AND kind='daytime_local_execution' ORDER BY id DESC LIMIT 10", run_id)]
    return {"head": direct["head"],
            **({"local_execution": local_execution} if local_execution else {}),
            "approved_paths": sorted(direct["files"]) if direct.get("source_mode") != "repository" else None,
            "source_mode": direct.get("source_mode", "exact_files"), "changes": changes,
            **({"page": page, "next_page": page + 1 if page * 10 < max(total_changes, total_archives) else None,
                "total_changes": total_changes, "total_archives": total_archives} if broad else {}),
            "unsupported_structural_classes": sorted({kind for row in store.rows(
                "SELECT message FROM events WHERE run=? AND kind='structural_unsupported'", run_id)
                for kind in json.loads(row["message"]).get("classes", [])}),
            "archives": archives}


def direct_diff(store, run_id, name, page):
    run = store.run(run_id)
    direct = run["manifest"].get("direct_checkout")
    if not direct or (name not in direct["files"] and direct.get("source_mode") != "repository") or type(page) is not int or not 1 <= page <= 2000:
        raise PolicyError("Select an exact scoped file and bounded diff page")
    row = store.one("SELECT original,expected,pending FROM snapshots WHERE run=? AND path=?", run_id, name)
    if row is None or row["pending"]:
        return {"path": name, "state": "no_confirmed_write"}
    try:
        data, _ = read_at(Path(direct["root"]), relative(name), identity=direct["identity"])
        screened_source(data)
        screened_source(row["original"])
    except (PolicyError, OSError, UnicodeError):
        return {"path": name, "state": "diff_withheld"}
    if content_digest(data) != row["expected"]:
        return {"path": name, "state": "working_tree_has_changed", "delegated_sha256": row["expected"]}
    before, after = ((value or b"").decode().splitlines(keepends=True) for value in (row["original"], data))
    pages, current, size = [], [], 0
    for line in unified_diff(before, after, "before/" + name, "after/" + name):
        length = len(line.encode())
        if length > 8000 or contains_secret(line):
            return {"path": name, "state": "diff_withheld"}
        if size + length > 8000:
            pages.append("".join(current))
            current, size = [], 0
        current.append(line)
        size += length
    if current:
        pages.append("".join(current))
    return {"path": name, "state": "verified", "page": page, "pages": len(pages),
            "next_page": page + 1 if page < len(pages) else None,
            "diff": pages[page - 1] if page <= len(pages) else None}
