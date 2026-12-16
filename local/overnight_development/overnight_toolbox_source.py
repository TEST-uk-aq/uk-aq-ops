"""Bounded, read-only local source observations for the interactive toolbox."""
from dataclasses import dataclass
from datetime import datetime
from difflib import SequenceMatcher, unified_diff
import hashlib
import os
from pathlib import Path
import re
import stat
import time

from overnight_checkout import parent_fd, read_at, read_fd, source_path
from overnight_isolation import SANDBOX, arc, capture, minimal_env, profile
from overnight_policy import REVISION, PolicyError, contains_secret, content_digest, fingerprint, relative
from overnight_workspace import MAX_FILE, permitted

MAX_SCOPE = 80
MAX_SOURCE_BYTES = 12_000_000
MAX_GIT_METADATA = 2_000_000
OPERATIONAL = {"cloudflare/scheduler/jobs.toml", "local/overnight_development/overnight-allowance.toml"}
GENERATION = {".venv", "venv", "node_modules", "dist", "build", "generated", "__pycache__", "coverage",
              ".pytest_cache", ".terraform", ".wrangler", ".cache", "archive", "archives"}
NATIVE_GIT = (
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    "/usr/bin/git",
)


class Unavailable(PolicyError):
    pass


class Drift(PolicyError):
    pass


def safe_source_name(value):
    path = source_path(value)
    if any(part.casefold() in GENERATION or
           any(not char.isprintable() for char in part) for part in path.parts):
        raise PolicyError("Excluded generated or unsafe source path")
    return path


def permitted_source(value, allow):
    return permitted(safe_source_name(value), allow)


def is_safe(value):
    try:
        safe_source_name(value)
        return True
    except PolicyError:
        return False


def scope_label(name, shared, operational):
    if name.casefold() in OPERATIONAL or permitted(relative(name.casefold()), [path.casefold() for path in operational]):
        return "operational_configuration"
    if name in shared:
        return "shared_template"
    if Path(name).suffix.lower() in (".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".csv"):
        return "unclassified_configuration"
    return "source"


def safe_text(data):
    if data is None:
        return None
    try:
        value = data.decode("utf-8")
    except UnicodeError:
        return None
    if (contains_secret(value) or any(not char.isprintable() and char not in "\n\r\t" for char in value)
            or re.search(r"-----BEGIN [^-\n]*PRIVATE KEY-----", value)):
        return None
    return value


def exact_paths(values, *, maximum=MAX_SCOPE):
    if not isinstance(values, list) or not 1 <= len(values) <= maximum:
        raise PolicyError("Select a bounded nonempty list of exact source paths")
    paths = [safe_source_name(value).as_posix() for value in values]
    if len({name.casefold() for name in paths}) != len(paths):
        raise PolicyError("Select distinct source paths")
    return paths


def utc_epoch(value):
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if result.tzinfo is None:
            raise ValueError()
        return result.timestamp()
    except (AttributeError, ValueError, OverflowError):
        raise PolicyError("Use a reviewed timestamp with an explicit offset") from None


def approved_revision(value):
    if not isinstance(value, str) or not REVISION.fullmatch(value):
        raise PolicyError("An exact local commit ID is required")
    return value


def regular_metadata(path, *, optional=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return None
        raise Unavailable("Required local Git metadata is missing") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise PolicyError("Unsafe local Git metadata")
    return info


@dataclass(frozen=True)
class Blob:
    state: str
    mode: str | None = None
    size: int | None = None
    digest: str | None = None
    data: bytes | None = None
    proof: object = None

    @classmethod
    def measured(cls, data, mode):
        size = len(data)
        if b"\x00" in data:
            return cls("binary", mode, size, proof=content_digest(data))
        if safe_text(data) is None:
            return cls("withheld", mode, None, proof=content_digest(data))
        digest = content_digest(data)
        return cls("present", mode, size, digest, data, digest)

    def public(self):
        return {"state": self.state, "mode": self.mode, "size": self.size, "sha256": self.digest}


def change_kind(left, right):
    if "conflicted" in (left.state, right.state):
        return "conflicted"
    if "unsupported_type" in (left.state, right.state):
        return "type_changed" if left.mode != right.mode and left.state != "missing" and right.state != "missing" else "unsupported"
    if left.state not in ("present", "missing") or right.state not in ("present", "missing"):
        return "unknown"
    if left.state == right.state == "missing":
        return "identical"
    if left.state == "missing":
        return "added"
    if right.state == "missing":
        return "deleted"
    if left.digest != right.digest:
        return "modified"
    return "identical" if left.mode == right.mode else "mode_changed"


def line_stats(left, right):
    if left.state not in ("present", "missing") or right.state not in ("present", "missing"):
        return None
    a, b = [(blob.data or b"").splitlines(keepends=True) for blob in (left, right)]
    if len(a) + len(b) > 5000 or (len(left.data or b"") + len(right.data or b"")) > 120_000:
        return None
    inserted = deleted = 0
    for action, start_a, end_a, start_b, end_b in SequenceMatcher(None, a, b).get_opcodes():
        if action != "equal":
            inserted += end_b - start_b
            deleted += end_a - start_a
    return {"added": inserted, "deleted": deleted}


def diff_lines(old, new, left, right):
    if line_stats(left, right) is None:
        return None
    result = []
    for line in unified_diff((left.data or b"").decode().splitlines(keepends=True),
                             (right.data or b"").decode().splitlines(keepends=True),
                             "/dev/null" if left.state == "missing" else "a/" + old,
                             "/dev/null" if right.state == "missing" else "b/" + new):
        if len(line.encode()) > 700 or safe_text(line.encode()) is None:
            return None
        result.append(line if line.endswith("\n") else line+"\n")
        if not line.endswith("\n"):
            result.append("\\ No newline at end of file\n")
    return result


class LocalGit:
    """A fixed Git read vocabulary with no network, filesystem writes or subprocesses."""
    allowed = {"config", "symbolic-ref", "rev-parse", "show-ref", "cat-file", "ls-files",
               "ls-tree", "check-ignore", "merge-base"}

    def __init__(self, root, state, owner, repository, tick, *, committed_only=False):
        if not isinstance(root, str) or not Path(root).is_absolute():
            raise PolicyError("Register a canonical absolute local source")
        self.root, self.state, self.tick = Path(root), state, tick
        self.committed_only = committed_only
        if self.root.resolve(strict=True) != self.root or not self.root.is_dir():
            raise PolicyError("The registered source is not a canonical checkout")
        self.git_dir = self.root / ".git"
        if self.git_dir.is_symlink() or not self.git_dir.is_dir():
            raise PolicyError("The registered source requires its own ordinary Git object directory")
        for name in ("HEAD", "config"):
            regular_metadata(self.git_dir / name)
        for name in ("commondir", "objects/info/alternates", "objects/info/http-alternates"):
            if os.path.lexists(self.git_dir / name):
                raise PolicyError("External Git object stores are outside the local capability")
        if (self.git_dir / "objects").is_symlink():
            raise PolicyError("Linked Git object stores are outside the local capability")
        self.binary = next((item for item in NATIVE_GIT if Path(item).is_file() and Path(item).stat().st_uid == 0), None)
        if not self.binary:
            raise Unavailable("No trusted local Git executable")
        expected = f"{owner}/{repository}"
        allowed = {f"{prefix}{expected}{suffix}\n".encode()
                   for prefix in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
                   for suffix in ("", ".git")}
        if self.run("config", "--local", "--no-includes", "--get-all", "remote.origin.url", limit=8192) not in allowed:
            raise PolicyError("Local source origin differs from the registered repository identity")
        info = self.root.stat()
        self.identity = (info.st_dev, info.st_ino)
        metadata = self.git_dir.stat()
        self.git_identity = (metadata.st_dev, metadata.st_ino)

    def validate_root(self):
        for path, identity in ((self.root,self.identity),(self.git_dir,self.git_identity)):
            observed=path.lstat()
            if not stat.S_ISDIR(observed.st_mode) or (observed.st_dev,observed.st_ino)!=identity:
                raise Drift("Registered local source identity changed during inspection")
        if self.root.resolve(strict=True)!=self.root:
            raise Drift("Registered local source path changed during inspection")

    def run(self, command, *args, limit=MAX_GIT_METADATA, success=(0,), extra_read=(), with_status=False):
        self.tick()
        if command not in self.allowed or self.committed_only and command in ("ls-files", "check-ignore"):
            raise PolicyError("Git operation is outside the local read capability")
        env = {**minimal_env(self.state), "LC_ALL": "C", "GIT_DIR": str(self.git_dir),
               "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1",
               "GIT_ATTR_NOSYSTEM": "1", "GIT_IMPLICIT_WORK_TREE": "0"}
        if command != "check-ignore":
            env["GIT_LITERAL_PATHSPECS"] = "1"
        if not self.committed_only:
            env["GIT_WORK_TREE"] = str(self.root)
        policy = profile(execute=[self.binary], read=[self.git_dir],
                         metadata=[self.root, *(path.parent for path in extra_read)])
        if extra_read:
            policy += "\n(allow file-read* " + " ".join(f"(literal {arc(path)})" for path in extra_read) + ")"
        opts = [SANDBOX, "-p", policy, self.binary, "-c", "core.fsmonitor=false",
                "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null",
                "-c", "protocol.allow=never", "-c", "credential.helper=", "-c", "maintenance.auto=false"]
        if self.committed_only:
            opts += ["-c", "core.bare=true"]
        # Seatbelt permits Git metadata reads, not arbitrary checkout/state directory reads.
        # Explicit GIT_DIR/GIT_WORK_TREE select the repository from a neutral working directory.
        code, data = capture([*opts, command, *args], Path("/"),
                             env, 8, limit=limit, tick=self.tick, structured=True)
        if len(data) > limit:
            raise Unavailable("Local Git output exceeded the bounded metadata limit")
        if code == 71:
            raise Unavailable("The local sandbox is unavailable")
        if code not in success:
            raise Unavailable("Required local Git object or metadata is unavailable")
        return (code,data) if with_status else data

    def is_commit_ancestor(self, prior, proposed):
        if self.run("cat-file","-t",approved_revision(prior),limit=16)!=b"commit\n":
            return False
        if prior == proposed:
            return False
        code,_=self.run("merge-base","--is-ancestor",prior,approved_revision(proposed),success=(0,1),
                        limit=64,with_status=True)
        return code==0

    def header(self):
        oid = self.run("rev-parse", "--verify", "--quiet", "HEAD^{commit}", success=(0, 1)).decode().strip()
        branch = self.run("symbolic-ref", "--quiet", "HEAD", success=(0, 1)).decode().strip()
        if branch and (not branch.startswith("refs/heads/") or safe_text(branch.encode()) is None):
            raise PolicyError("Unsafe local HEAD reference")
        # An absent symbolic ref is unborn only if it has no local target.
        if not oid and (not branch or self.run("show-ref", "--verify", branch, success=(0, 128))):
            raise Unavailable("Local HEAD is unresolved")
        if (self.git_dir / "index.lock").exists():
            raise Drift("Local index is being changed")
        index, _ = read_at(self.root, relative(".git/index"), identity=self.identity, limit=32_000_000)
        shared = self.run("rev-parse", "--shared-index-path").decode().strip()
        shared_data = None
        if shared:
            if not re.fullmatch(r"\.git/sharedindex\.[0-9a-f]{40}", shared):
                raise PolicyError("Unsafe split-index path")
            shared_data, _ = read_at(self.root, relative(shared), identity=self.identity, limit=32_000_000)
            if shared_data is None:
                raise Unavailable("Split-index object is unavailable")
        return {"head": approved_revision(oid) if oid else None,
                "branch": branch.removeprefix("refs/heads/") if branch else None,
                "head_state": "unborn" if not oid else "attached" if branch else "detached",
                "index": fingerprint([content_digest(index), content_digest(shared_data)])}

    def tree(self, revision):
        result = {}
        if revision:
            if self.run("cat-file","-t",approved_revision(revision),limit=16) != b"commit\n":
                raise PolicyError("The selected source revision must be a commit")
            for row in self.run("ls-tree", "-rz", "--full-tree", approved_revision(revision)).split(b"\0"):
                if row:
                    meta, raw_name = row.split(b"\t", 1)
                    mode, kind, oid = meta.decode("ascii").split()
                    result[raw_name.decode("utf-8", errors="surrogateescape")] = (mode, kind, approved_revision(oid))
        return result

    def index(self):
        result = {}
        for row in self.run("ls-files", "--stage", "-z").split(b"\0"):
            if not row:
                continue
            metadata, filename = row.split(b"\t", 1)
            mode, oid, stage = metadata.decode("ascii").split()
            name = filename.decode("utf-8", errors="surrogateescape")
            result[name] = ((mode, "blob", approved_revision(oid)) if stage == "0" else None)
        return result

    def blob(self, entry):
        if entry is None:
            return Blob("missing")
        mode, kind, oid = entry
        if kind != "blob" or mode not in ("100644", "100755"):
            return Blob("unsupported_type", mode)
        size = int(self.run("cat-file", "-s", oid, limit=64))
        if size > MAX_FILE:
            return Blob("oversize", mode, size, proof=oid)
        data = self.run("cat-file", "blob", oid, limit=size)
        if len(data) != size or hashlib.sha1(f"blob {size}\0".encode() + data, usedforsecurity=False).hexdigest() != oid:
            raise Drift("Local Git object does not match its recorded identity")
        return Blob.measured(data, mode)

    def exact_committed(self, revision, name):
        # Used for individually registered contracts and instructions. Never enumerate an entire documentation area.
        revision = approved_revision(revision)
        path = relative(name)
        row = self.run("ls-tree", "-z", revision, "--", path.as_posix(), limit=2048)
        if not row:
            return Blob("missing")
        meta, output_name = row.removesuffix(b"\0").split(b"\t", 1)
        if output_name != name.encode():
            raise PolicyError("Local Git returned a different path")
        mode, kind, oid = meta.decode("ascii").split()
        return self.blob((mode,kind,approved_revision(oid)))

    def check_untracked(self, name):
        path = safe_source_name(name)
        ignore_files = [self.root / parent / ".gitignore" for parent in path.parents]
        for item in ignore_files:
            regular_metadata(item, optional=True)
        return not bool(self.run("check-ignore", "--", name, success=(0, 1), extra_read=ignore_files, limit=2048))


class RepoSource:
    def __init__(self, git, repo, entry, policy, settings, *, environment="TEST", revision=None):
        self.git, self.repo, self.entry = git, repo, entry
        self.policy, self.settings, self.environment = policy, settings, environment
        self.revision = revision
        self.header = git.header() if revision is None else None
        self.index = git.index() if revision is None else {}
        self._trees, self._objects, self.working = {}, {}, {}
        self._untracked_names = None
        self.work_bytes = 0

    def endpoint(self, endpoint):
        if self.environment == "LIVE":
            if endpoint != self.revision:
                raise PolicyError("LIVE comparison requires the exact registered committed revision")
            return endpoint
        if endpoint == "head":
            return self.header["head"]
        if endpoint in ("index", "worktree") or endpoint.startswith("archive:"):
            return endpoint
        endpoint = approved_revision(endpoint)
        if endpoint != self.header["head"] and endpoint not in self.settings.get("commits", []):
            raise PolicyError("Commit is outside the registered TEST comparison revisions")
        return endpoint

    def entries(self, endpoint):
        effective = self.endpoint(endpoint)
        if effective in ("index", "worktree"):
            return self.index
        if effective is not None:
            if effective not in self._trees:
                self._trees[effective] = self.git.tree(effective)
        return self._trees.get(effective, {})

    def allow(self, name):
        return permitted_source(name, self.policy)

    def untracked(self):
        if self.entry.get("policy", {}).get("source_mode") != "repository":
            return self.settings.get("untracked", [])
        if self._untracked_names is None:
            result = []
            for current, dirs, files in os.walk(self.git.root, followlinks=False):
                self.git.tick()
                parent = Path(current)
                dirs[:] = sorted(name for name in dirs if not (parent / name).is_symlink() and
                                 is_safe((parent / name).relative_to(self.git.root).as_posix()))
                for item in files:
                    path = parent / item
                    name = path.relative_to(self.git.root).as_posix()
                    if (path.is_symlink() or name in self.index or name in self.entries("head") or
                            not is_safe(name) or not self.allow(name)):
                        continue
                    if self.git.check_untracked(name):
                        result.append(name)
            self._untracked_names = sorted(result)
        return self._untracked_names

    def select(self, paths, endpoints, *, offset=0, maximum=MAX_SCOPE):
        excluded = 0
        if paths is not None:
            names = exact_paths(paths)
            if any(not self.allow(name) for name in names):
                raise PolicyError("Some selected files are outside the reviewed repository scope")
        else:
            candidates = set()
            for endpoint in endpoints:
                candidates.update(self.entries(endpoint))
            if "worktree" in endpoints:
                candidates.update(self.untracked())
            names = sorted(name for name in candidates if is_safe(name) and self.allow(name))
            excluded = len(candidates) - len(names)
        chosen = names[offset:offset + maximum]
        return chosen, {"selected": len(names), "inspected": len(chosen),
                        "omitted": len(names) - len(chosen), "excluded": excluded,
                        "source_offset": offset,
                        "remaining_after_page": max(0, len(names) - offset - len(chosen))}

    def instructions(self, names):
        if self.environment == "LIVE":
            return {}
        revision = approved_revision(self.header["head"])
        applicable = {"AGENTS.md", "AGENTS.override.md"}
        for name in names:
            for parent in safe_source_name(name).parents:
                applicable.update(str(parent / filename) for filename in ("AGENTS.md", "AGENTS.override.md"))
        committed_entries = self.entries("head")
        selected = {name for name in applicable if name in committed_entries}
        if "AGENTS.md" not in selected:
            raise PolicyError("Current committed repository instructions are unavailable")
        result = {}
        for name in sorted(applicable):
            data, _ = read_at(self.git.root, relative(name), identity=self.git.identity)
            if data is None and name not in selected:
                continue
            if data is None or name not in selected or safe_text(data) is None:
                raise PolicyError("Applicable local instructions require operator review")
            committed = self.git.exact_committed(revision, name)
            if committed.state != "present" or committed.digest != content_digest(data):
                raise Drift("Applicable local instructions drifted from their reviewed revision")
            result[name] = committed.digest
        return result

    def working_file(self, name):
        untracked = name not in self.index and name not in self.entries("head")
        path = safe_source_name(name)
        try:
            with parent_fd(self.git.root, path, identity=self.git.identity) as fd:
                info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
                if untracked and (name not in self.untracked() or not self.git.check_untracked(name)):
                    return Blob("outside_untracked_scope")
                mode = "100755" if info.st_mode & 0o100 else "100644"
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    return Blob("unsupported_type", "120000" if stat.S_ISLNK(info.st_mode) else "special",
                                proof=(info.st_ino,info.st_mtime_ns,info.st_ctime_ns))
                if info.st_size > MAX_FILE:
                    return Blob("oversize", mode, info.st_size, proof=(info.st_ino,info.st_mtime_ns,info.st_ctime_ns))
                data, read_mode = read_fd(fd,path.name)
                if data is None:
                    raise Drift("A scoped source changed while it was being read")
                return Blob.measured(data, "100755" if read_mode & 0o100 else "100644")
        except FileNotFoundError:
            return Blob("missing")
        except (OSError, PolicyError) as exc:
            if isinstance(exc, Drift):
                raise
            return Blob("unavailable")

    def file(self, endpoint, name):
        self.git.tick()
        if not self.allow(name):
            raise PolicyError("File is outside the reviewed source scope")
        effective = self.endpoint(endpoint)
        if effective and effective.startswith("archive:"):
            raise PolicyError("Archive endpoints require an exact controller receipt")
        if effective == "worktree":
            if name not in self.working:
                self.working[name] = self.working_file(name)
            measured = self.working[name]
        else:
            entries = self.entries(endpoint)
            if name in entries and entries[name] is None:
                return Blob("conflicted")
            entry = entries.get(name)
            if entry not in self._objects:
                self._objects[entry] = self.git.blob(entry)
            measured = self._objects[entry]
        self.work_bytes += len(measured.data or b"")
        if self.work_bytes > MAX_SOURCE_BYTES:
            raise Unavailable("Scoped source exceeds the byte budget")
        return measured

    def archive(self, store, endpoint, name):
        if self.environment != "TEST" or not self.allow(name):
            raise PolicyError("Archive source is outside the approved TEST scope")
        day = endpoint.removeprefix("archive:")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            raise PolicyError("An exact London archive date is required")
        datetime.strptime(day,"%Y-%m-%d")
        path = f"archive/{day}/{name}"
        receipt = store.one("SELECT sha256 FROM local_archive_receipts WHERE checkout=? AND path=?",
                            fingerprint([str(self.git.root), list(self.git.identity)]), path)
        if receipt is None:
            return Blob("unverified_archive")
        data, mode = read_at(self.git.root, relative(path), identity=self.git.identity)
        if data is None or content_digest(data) != receipt["sha256"]:
            return Blob("unavailable")
        return Blob.measured(data, "100755" if mode & 0o100 else "100644")

    def identity(self, endpoint):
        resolved = self.endpoint(endpoint)
        result = {"repository": self.repo, "environment": self.environment, "endpoint": endpoint,
                  "revision": resolved if resolved and REVISION.fullmatch(resolved) else
                  self.header["head"] if self.header and not endpoint.startswith("archive:") else None}
        if self.header and endpoint in ("index", "worktree"):
            result["index"] = self.header["index"]
        if self.environment == "LIVE":
            result["source_observed_at"] = self.settings["observed_at"]
            age = time.time()-utc_epoch(self.settings["observed_at"])
            result["source_age_seconds"] = round(age)
            result["freshness"] = "within_reviewed_age" if 0 <= age <= self.settings.get("max_age_seconds",86400) else "stale"
        return result

    def validate(self):
        self.git.validate_root()
        if self.environment == "LIVE":
            return
        if self.git.header() != self.header:
            raise Drift("HEAD or the index changed during the observation")
        for name, prior in self.working.items():
            current = self.working_file(name)
            if prior != current or prior.state == "unavailable":
                raise Drift("An exact working-tree file changed or could not be revalidated")
