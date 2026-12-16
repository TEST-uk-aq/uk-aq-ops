"""Operator-approved, read-only review of exact retained TEST commits."""
from contextlib import closing
from dataclasses import dataclass
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time

from overnight_policy import (PolicyError, REVISION, candidate_digest, canonical, contains_secret,
                              content_digest, integer, keys, outside_sync, private_file, relative, slug)
from overnight_remote import GitTransport
from overnight_state import INVOCATION_NAME, Store, unique_fields
from overnight_checkout import archive_relative
from overnight_workspace import MAX_FILE, applicable_checks, archive_eligible, permitted, safe_name


METHODS = ("retained_candidates", "candidate_diff")
MAX_APPROVAL_BYTES = 32_768
MAX_CANDIDATES = 24
INVENTORY_PAGE_SIZE = 2
INVENTORY_FILES = 3
MAX_HUNKS = 100_000
MAX_RESPONSE_BYTES = 18_000
MAX_CONTENT_BYTES = 4_000_000
MAX_PATCH_BYTES = 1_000_000
MAX_METADATA_ENTRIES = 50_000
BUDGET_SECONDS = 12
SHA256 = re.compile(r"[a-f0-9]{64}\Z")
PRIVATE_TEXT = re.compile(
    r"(?im)(?:\bfile://|(?:^|[^/\w])(?:~[\\/]|\b[A-Z]:[\\/]|"
    r"/(?:Users|home|private|tmp|var|Volumes|mnt|media|root|opt|etc)[/\\])|"
    r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b)"
)
SNAPSHOT_BUILDER = "workers/uk_aq_latest_snapshot_cloud_run/run_job.ts"
# The reviewed container default appears as a fallback and again after trim().
SNAPSHOT_CACHE_DEFAULT = re.compile(
    r'(?m)^[ +\-]?[ \t]*(?:"/tmp/uk-aq-latest-snapshot-cache"|'
    r'\)\.trim\(\) \|\| "/tmp/uk-aq-latest-snapshot-cache";)[ \t]*\r?$'
)
UNSUPPORTED_TEXT = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
RAW_CHANGE = re.compile(rb":(000000|100644|100755) (000000|100644|100755) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])")
DIFF_FLAGS = ("--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
              "--text", "--diff-algorithm=myers", "--no-indent-heuristic", "-r")
MISSING_HASH = "0" * 40
OUTCOMES = ("state_unavailable", "uncheckpointed_state", "unsupported_state", "inconsistent_provenance",
            "commit_unconfirmed", "not_retained", "missing_objects", "unsafe_git_source",
            "out_of_scope", "unsupported_content", "sensitive_content", "inspection_limit")
OMISSIONS = ("archive_copy", "patch_limit", "hunk_limit")


class Unavailable(Exception):
    """A fixed reason suitable for both the local and MCP result."""


def local_path(value, *, file=False, allow_missing=False):
    if not isinstance(value, (str, Path)):
        raise PolicyError("Use an absolute private candidate review path")
    path = Path(value).expanduser()
    if not path.is_absolute() or path != outside_sync(path):
        raise PolicyError("Use an absolute canonical candidate review path")
    if any(os.path.lexists(parent / ".git") for parent in (path, *path.parents)):
        raise PolicyError("Keep candidate review authority outside Git checkouts")
    if file:
        local_path(path.parent)
        return private_file(path)
    try:
        info = path.lstat()
    except FileNotFoundError:
        if allow_missing:
            return path
        raise
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PolicyError("Use a private, operator-owned candidate review directory")
    return path


def exact_revision(value):
    if not isinstance(value, str) or not REVISION.fullmatch(value):
        raise PolicyError("Expected an exact TEST Git revision")
    return value


def repository_identity(value):
    if not isinstance(value, str) or value.count("/") != 1 or contains_secret(value):
        raise PolicyError("Expected an approved TEST repository identity")
    owner, repo = map(slug, value.split("/"))
    if not owner.casefold().startswith("test-"):
        raise PolicyError("Expected an approved TEST repository identity")
    return owner, repo


def run_identity(value):
    if not isinstance(value, str) or not INVOCATION_NAME.fullmatch(value):
        raise PolicyError("Expected an exact controller run identity")
    return value


def safe_identifier(value):
    if contains_secret(slug(value)):
        raise PolicyError("Invalid candidate review identifier")
    return value


@dataclass(frozen=True)
class Source:
    state: Path
    repositories: Path
    earlier: tuple[Path, ...]


@dataclass(frozen=True)
class Candidate:
    id: str
    source: Source
    run: str
    task: str
    experiment: int
    repository: str
    candidate: str


@dataclass(frozen=True)
class Approval:
    path: Path
    digest: str
    enabled: bool
    candidates: dict[str, Candidate]

    @classmethod
    def load(cls, path):
        path = local_path(path, file=True)
        with path.open("rb") as handle:
            raw = handle.read(MAX_APPROVAL_BYTES + 1)
        if len(raw) > MAX_APPROVAL_BYTES:
            raise PolicyError("Candidate review approval exceeds its size limit")
        data = json.loads(raw, object_pairs_hook=unique_fields)
        keys(data, ("version", "enabled"), ("sources", "candidates"))
        if type(data["version"]) is not int or data["version"] != 1 or type(data["enabled"]) is not bool:
            raise PolicyError("Invalid candidate review approval")
        digest = hashlib.sha256(raw).hexdigest()
        candidates = {}
        if not data["enabled"]:
            return cls(path, digest, False, candidates)
        sources = data.get("sources")
        entries = data.get("candidates")
        if (type(sources) is not dict or not 1 <= len(sources) <= 4 or
                type(entries) is not dict or not 1 <= len(entries) <= MAX_CANDIDATES):
            raise PolicyError("Select bounded candidate review sources and exact candidates")
        approved_sources = {}
        for name, item in sources.items():
            keys(item, ("state", "repositories_root"), ("earlier_repositories_roots",))
            older = item.get("earlier_repositories_roots", [])
            if type(older) is not list or len(older) > 2:
                raise PolicyError("Select up to two exact earlier repository roots")
            state = local_path(item["state"])
            repositories = local_path(item["repositories_root"], allow_missing=True)
            earlier = tuple(local_path(value) for value in older)
            if len({repositories, *earlier}) != 1 + len(earlier):
                raise PolicyError("Select distinct candidate review repository roots")
            approved_sources[safe_identifier(name)] = Source(state, repositories, earlier)
        for ident, item in entries.items():
            keys(item, ("source", "run", "task", "experiment", "repository", "candidate"))
            source = approved_sources.get(safe_identifier(item["source"]))
            if not source:
                raise PolicyError("Unknown candidate review source")
            repository_identity(item["repository"])
            candidates[safe_identifier(ident)] = Candidate(
                ident, source, run_identity(item["run"]), safe_identifier(item["task"]),
                integer(item["experiment"], 1, 1000, "experiment"), item["repository"],
                exact_revision(item["candidate"]))
        return cls(path, digest, True, candidates)


def screened(value, *, repository=None, path=None):
    if UNSUPPORTED_TEXT.search(value):
        raise Unavailable("unsupported_content")
    private_text = value
    if repository == "TEST-uk-aq/uk-aq-ops" and path == SNAPSHOT_BUILDER:
        # Narrow the path detector only. Screen credentials and return bytes from the original text.
        private_text = SNAPSHOT_CACHE_DEFAULT.sub("", value)
    if contains_secret(value) or PRIVATE_TEXT.search(private_text):
        raise Unavailable("sensitive_content")
    return value


def reviewed_path(name):
    path = relative(name)
    if "\\" in name or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in name):
        raise Unavailable("out_of_scope")
    if len(canonical(name)) > 800:
        raise Unavailable("inspection_limit")
    screened(name)
    return path


class ReviewStore(Store):
    """Read a checkpointed SQLite snapshot without migrations, WAL/SHM writes or state locks."""

    def __init__(self, root, tick):
        self.root = local_path(root)
        self.path = private_file(root / "state.sqlite3")
        self.signature = self.state_signature()
        self.db = sqlite3.connect(self.path.as_uri() + "?mode=ro&immutable=1", uri=True)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA trusted_schema=OFF")
        self.db.set_progress_handler(tick, 1000)

    def state_signature(self):
        for suffix in ("-wal", "-journal"):
            sidecar = self.path.with_name(self.path.name + suffix)
            try:
                if private_file(sidecar).stat().st_size:
                    raise Unavailable("uncheckpointed_state")
            except FileNotFoundError:
                pass
        info = private_file(self.path).stat()
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def git_entry(path, *, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (not expected(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or
            not directory and info.st_nlink != 1):
        raise Unavailable("unsafe_git_source")
    return info


def verify_git_objects(git_dir, tick):
    """Validate the object-store layout before Git can follow its entries."""
    pending = [git_dir / "objects"]
    count = 0
    while pending:
        directory = pending.pop()
        git_entry(directory, directory=True)
        with os.scandir(directory) as entries:
            for item in entries:
                count += 1
                if count > MAX_METADATA_ENTRIES:
                    raise Unavailable("inspection_limit")
                if count % 256 == 0:
                    tick()
                path = Path(item.path)
                if item.is_dir(follow_symlinks=False):
                    if directory == git_dir / "objects" and re.fullmatch(r"info|pack|[0-9a-f]{2}", item.name):
                        pending.append(path)
                    else:
                        raise Unavailable("unsafe_git_source")
                elif item.name.endswith(".promisor"):
                    raise Unavailable("unsafe_git_source")
                else:
                    git_entry(path)


class ReviewGit(GitTransport):
    def __init__(self, home, roots, owner, tick):
        super().__init__(home, {"test_owner": owner, "repositories_root": str(roots)}, None, tick, read_only=True)

    def open(self, directory, repo, *, bare, ref):
        path = local_path(self.root)
        for part in directory.relative_to(self.root).parts:
            path /= part
            git_entry(path, directory=True)
        git_dir = directory if bare else directory / ".git"
        git_entry(git_dir, directory=True)
        for name in ("config", "HEAD"):
            git_entry(git_dir / name)
        if os.path.lexists(git_dir / "packed-refs"):
            git_entry(git_dir / "packed-refs")
        if os.path.lexists(git_dir / "uk-aq-review-no-index"):
            raise Unavailable("unsafe_git_source")
        self.verify_config(directory, repo, bare=bare)
        verify_git_objects(git_dir, self.tick)
        path = git_dir
        parts = ref.split("/")
        for i, part in enumerate(parts):
            path /= part
            try:
                git_entry(path, directory=i < len(parts) - 1)
            except FileNotFoundError:
                break
        else:
            with path.open("rb") as handle:
                if not re.fullmatch(rb"[0-9a-f]{40}\n", handle.read(42)):
                    raise Unavailable("unsafe_git_source")
        return git_dir

    def read(self, git_dir, *args, **kwargs):
        return self.git(self.home, *args, git_dir=git_dir, timeout=BUDGET_SECONDS, **kwargs)

    def object(self, git_dir, kind, revision):
        raw = self.read(git_dir, "cat-file", kind, revision, exact=True, limit=MAX_FILE, success=(0, 128))
        if object_hash(kind, raw) != revision:
            raise Unavailable("inconsistent_provenance" if raw else "missing_objects")
        return raw

    def resolve(self, repo, row, tick):
        commit, baseline = row["candidate"], row["baseline"]
        checkout = self.root / "clones" / repo / row["branch"].split("/")[1]
        locations = ((self.cache_path(repo), f'refs/uk-aq/retained/{row["run"]}/{commit}', True),
                     (checkout, f'refs/heads/{row["branch"]}', False))
        problems = set()
        for directory, ref, bare in locations:
            tick()
            try:
                git_dir = self.open(directory, repo, bare=bare, ref=ref)
            except FileNotFoundError:
                continue
            except Unavailable as exc:
                problems.add(str(exc))
                continue
            except (OSError, ValueError):
                problems.add("unsafe_git_source")
                continue
            try:
                observed = self.read(git_dir, "show-ref", "--verify", "--hash", ref, success=(0, 1, 128))
                if not observed:
                    problems.add("missing_objects")
                    continue
                exact_revision(observed)
                candidate_bytes = self.object(git_dir, "commit", commit)
                base_bytes = self.object(git_dir, "commit", baseline)
                expected_refs = {commit} if bare else {commit, row["recorded_head"]}
                if (observed not in expected_refs or
                        self.read(git_dir, "merge-base", commit, observed, success=(0, 1)) != commit or
                        self.read(git_dir, "merge-base", row["run_base"], baseline, success=(0, 1)) != row["run_base"]):
                    problems.add("inconsistent_provenance")
                    continue
                header = candidate_bytes.split(b"\n\n", 1)[0].split(b"\n")
                if [line for line in header if line.startswith(b"parent ")] != [f"parent {baseline}".encode()]:
                    problems.add("inconsistent_provenance")
                    continue
                for body in (candidate_bytes, base_bytes):
                    tree = re.fullmatch(rb"tree ([0-9a-f]{40})", body.partition(b"\n")[0])
                    if not tree:
                        raise Unavailable("inconsistent_provenance")
                    self.object(git_dir, "tree", tree[1].decode("ascii"))
                return git_dir
            except Unavailable as exc:
                problems.add(str(exc))
            except (OSError, ValueError):
                problems.add("unsafe_git_source")
        for reason in ("inconsistent_provenance", "unsafe_git_source", "inspection_limit"):
            if reason in problems:
                raise Unavailable(reason)
        raise Unavailable("missing_objects")


def checked_row(store, entry):
    row = store.one("""
        SELECT e.run,e.task,e.number,e.baseline,e.candidate,e.started,e.finished,e.status,e.structural,
               t.repo,t.spec,g.branch,g.baseline AS run_base,g.head AS recorded_head
        FROM experiments e JOIN tasks t ON t.run=e.run AND t.id=e.task
        LEFT JOIN git_state g ON g.run=e.run AND g.repo=t.repo
        WHERE e.run=? AND e.task=? AND e.number=?
    """, entry.run, entry.task, entry.experiment)
    if row is None:
        raise Unavailable("state_unavailable")
    if row["candidate"] != entry.candidate:
        raise Unavailable("inconsistent_provenance")
    run = store.run(entry.run)
    config, manifest = run["config"], run["manifest"]
    owner, repo = repository_identity(entry.repository)
    task = json.loads(row["spec"])
    if (manifest["mode"] != "overnight" or config["test_owner"] != owner or
            config["docs_repo"].casefold() == repo.casefold() or
            config["repositories_root"] != str(entry.source.repositories) or row["repo"] != repo or
            task["id"] != entry.task or task["repo"] != repo):
        raise Unavailable("inconsistent_provenance")
    spec = manifest["repos"][repo]
    branch = spec["branch"]
    if not branch.startswith("overnight/") or slug(branch.split("/", 1)[1]) != branch.split("/", 1)[1]:
        raise Unavailable("inconsistent_provenance")
    if (row["branch"] != branch or "commit" not in spec["git"] or
            not isinstance(spec["write"], list) or not spec["write"]):
        raise Unavailable("inconsistent_provenance")
    for field in ("baseline", "run_base", "recorded_head"):
        exact_revision(row[field])
    if row["baseline"] == entry.candidate:
        raise Unavailable("inconsistent_provenance")
    return row, spec, manifest


def journal_confirmed(store, row, repo):
    return store.one("""
        SELECT COUNT(*) AS count FROM git_journal
        WHERE run=? AND repo=? AND task=? AND revision=? AND action='commit_local'
          AND state='confirmed' AND evidence='Exact parent, tree, index and commit verified'
          AND started>=? AND resolved>=started AND resolved<=?
    """, row["run"], repo, row["task"], row["candidate"], row["started"], row["finished"])["count"] == 1


def operation_status(store, row, manifest):
    receipts = store.rows("""
        SELECT name,class,status,evidence FROM operations
        WHERE run=? AND task=? AND experiment=? AND candidate=? AND class IN ('deploy','validate')
        ORDER BY started,id LIMIT 41
    """, row["run"], row["task"], row["number"], row["candidate"])
    if len(receipts) > 40:
        return "unconfirmed", "unconfirmed"
    deployment = acceptance = "not_recorded"
    for receipt in receipts:
        operation = manifest["operations"].get(receipt["name"], {})
        if operation.get("repo") != row["repo"] or operation.get("class") != receipt["class"]:
            continue
        evidence = json.loads(receipt["evidence"] or "{}")
        exact = isinstance(evidence, dict) and evidence.get("revision") == row["candidate"]
        if receipt["class"] == "deploy":
            deployment = (receipt["status"] if exact and receipt["status"] in ("confirmed", "rolled_back")
                          else "unconfirmed")
        elif exact and receipt["status"] == "confirmed" and evidence.get("accepted") is True:
            acceptance = "accepted"
        elif acceptance != "accepted":
            acceptance = "unconfirmed"
    return deployment, acceptance


def snapshots_for(store, row):
    identity = (row["run"], row["task"], row["number"])
    sizes = store.one("SELECT count(*) AS count, COALESCE(sum(length(original)),0) AS bytes FROM snapshots "
                      "WHERE run=? AND task=? AND experiment=?", *identity)
    if sizes["bytes"] > MAX_CONTENT_BYTES:
        raise Unavailable("inspection_limit")
    rows = store.rows("SELECT path,original,mode,expected,pending FROM snapshots "
                      "WHERE run=? AND task=? AND experiment=? ORDER BY path", *identity)
    if len(rows) != sizes["count"] or any(item["pending"] is not None for item in rows):
        raise Unavailable("inconsistent_provenance")
    return {item["path"]: item for item in rows}


def structural_status(row, spec, snapshots):
    required = spec.get("checks", {})
    if spec.get("source_mode") == "repository":
        required, _ = applicable_checks(required, [name for name, item in snapshots.items()
                                                   if item["expected"] != content_digest(item["original"])])
    checks = json.loads(row["structural"] or "{}")
    if not required or not checks:
        return "not_recorded"
    digest = candidate_digest(snapshots.values())
    return "passed" if all(
        name in checks and type(checks[name].get("exit_code")) is int and checks[name]["exit_code"] == 0
        and checks[name].get("candidate_digest") == digest and checks[name].get("revision") == row["candidate"]
        and SHA256.fullmatch(checks[name].get("input_digest") or "")
        for name in required) else "unconfirmed"


def file_changes(git, git_dir, row, spec, snapshots):
    raw = git.read(git_dir, "diff-tree", *DIFF_FLAGS, "--raw", "--no-abbrev", "--numstat", "-z",
                   row["baseline"], row["candidate"], "--", exact=True)
    if raw and not raw.endswith(b"\0"):
        raise Unavailable("unsupported_content")
    fields = iter(raw.split(b"\0")[:-1])
    changes = {}
    stats = {}
    for field in fields:
        if field.startswith(b":"):
            match = RAW_CHANGE.fullmatch(field)
            if not match:
                raise Unavailable("unsupported_content")
            before_mode, after_mode, before, after, status = (value.decode("ascii") for value in match.groups())
            name = next(fields, b"").decode("utf-8")
            if name in changes:
                raise Unavailable("inconsistent_provenance")
            changes[name] = (before_mode, after_mode, before, after, status)
        else:
            added, removed, name = field.split(b"\t", 2)
            name = name.decode("utf-8")
            if not added.isdigit() or not removed.isdigit() or name in stats:
                raise Unavailable("unsupported_content")
            stats[name] = (int(added), int(removed))
    expected = {name for name, item in snapshots.items() if item["expected"] != content_digest(item["original"])}
    if not changes or changes.keys() != stats.keys():
        raise Unavailable("inconsistent_provenance")
    archives = {}
    for name in sorted(changes):
        try:
            path = reviewed_path(name)
            source_path = path
            if path.parts[0] == "archive":
                if len(path.parts) < 3 or date.fromisoformat(path.parts[1]).isoformat() != path.parts[1]:
                    raise Unavailable("out_of_scope")
                archived_name = "/".join(path.parts[2:])
                source_name = (".github/" + archived_name if row["repo"] == "uk-aq-website"
                               and archived_name.startswith("workflows/") else archived_name)
                source_path = reviewed_path(source_name)
                legacy_archive = relative(f"archive/{path.parts[1]}/{source_name}")
                if (not archive_eligible(source_path, row["repo"]) or
                        path not in (archive_relative(source_name, row["repo"], path.parts[1]),
                                     legacy_archive)):
                    raise Unavailable("out_of_scope")
                archives[name] = str(source_path)
            safe_name(source_path, write=True)
            if not permitted(source_path, spec["write"]):
                raise Unavailable("out_of_scope")
        except ValueError:
            raise Unavailable("out_of_scope") from None
    if changes.keys() != expected:
        raise Unavailable("inconsistent_provenance")

    blobs = read_blobs(git, git_dir, changes, archives, f"{git.owner}/{row['repo']}")
    files = []
    for name, (before_mode, after_mode, before, after, status) in sorted(changes.items()):
        snapshot = snapshots[name]
        earlier_bytes, current_bytes = blobs.get(before), blobs.get(after)
        mode = "100755" if (snapshot["mode"] or 0) & 0o100 else "100644"
        if (earlier_bytes != snapshot["original"] or content_digest(current_bytes) != snapshot["expected"] or
                before_mode != (mode if earlier_bytes is not None else "000000") or
                after_mode != (mode if current_bytes is not None else "000000") or
                status != ("A" if earlier_bytes is None else "D" if current_bytes is None else "M")):
            raise Unavailable("inconsistent_provenance")
        archive_of = archives.get(name)
        if archive_of:
            origin = snapshots.get(archive_of)
            if (status != "A" or origin is None or origin["original"] != current_bytes or
                    bool((origin["mode"] or 0) & 0o100) != (after_mode == "100755")):
                raise Unavailable("out_of_scope")
            if archive_of not in changes:
                baseline_entry = git.read(git_dir, "ls-tree", "-z", row["baseline"], "--", ":(literal)" + archive_of)
                if baseline_entry != f"{after_mode} blob {after}\t{archive_of}\0":
                    raise Unavailable("inconsistent_provenance")
        added, removed = stats[name]
        files.append({"path": name, "status": status, "additions": added, "deletions": removed,
                      "archive_of": archive_of})
    return files


def object_hash(kind, body):
    digest = hashlib.sha1(usedforsecurity=False)
    digest.update(f"{kind} {len(body)}\0".encode("ascii"))
    digest.update(body)
    return digest.hexdigest()


def read_blobs(git, git_dir, changes, archives, repository):
    paths_by_blob = {}
    for path, (_, _, before, after, _) in changes.items():
        for sha in (before, after):
            if sha != MISSING_HASH:
                paths_by_blob.setdefault(sha, set()).add(archives.get(path, path))
    identities = sorted(paths_by_blob)
    payload = ("\n".join(identities) + "\n").encode("ascii")
    raw = git.read(git_dir, "cat-file", "--batch-check", exact=True, payload=payload)
    lines = raw.splitlines()
    if len(lines) != len(identities):
        raise Unavailable("missing_objects")
    sizes = []
    for sha, line in zip(identities, lines):
        if line == f"{sha} missing".encode():
            raise Unavailable("missing_objects")
        prefix = f"{sha} blob ".encode()
        if not line.startswith(prefix) or not line[len(prefix):].isdigit():
            raise Unavailable("unsupported_content")
        sizes.append(int(line[len(prefix):]))
    if max(sizes, default=0) > MAX_FILE or sum(sizes) > MAX_CONTENT_BYTES:
        raise Unavailable("inspection_limit")
    headers = [f"{sha} blob {size}\n".encode() for sha, size in zip(identities, sizes)]
    expected_length = sum(sizes) + sum(map(len, headers)) + len(identities)
    raw = git.read(git_dir, "cat-file", "--batch", exact=True, payload=payload, limit=expected_length)
    if len(raw) != expected_length:
        raise Unavailable("missing_objects")
    blobs = {}
    offset = 0
    for sha, size, header in zip(identities, sizes, headers):
        start = offset + len(header)
        end = start + size
        if raw[offset:start] != header or raw[end:end + 1] != b"\n":
            raise Unavailable("inconsistent_provenance")
        body = raw[start:end]
        if object_hash("blob", body) != sha:
            raise Unavailable("inconsistent_provenance")
        try:
            content = body.decode("utf-8")
        except UnicodeDecodeError:
            raise Unavailable("unsupported_content") from None
        # A blob used in multiple source contexts must also pass the ordinary detector.
        path = SNAPSHOT_BUILDER if paths_by_blob[sha] == {SNAPSHOT_BUILDER} else None
        screened(content, repository=repository, path=path)
        blobs[sha] = body
        offset = end + 1
    return blobs


def patch_page(git, git_dir, row, file, page):
    empty = {"patch_header": None, "hunk": None, "hunk_total": None, "next_hunk_page": None, "omission": None}
    if file["archive_of"]:
        return {**empty, "omission": "archive_copy"}
    # Use one lookahead byte to distinguish oversized output from a failed Git command.
    raw = git.read(git_dir, "diff-tree", *DIFF_FLAGS, "--patch", "--unified=3", "--full-index",
                   "--src-prefix=a/", "--dst-prefix=b/", "--output-indicator-new=+",
                   "--output-indicator-old=-", "--output-indicator-context= ",
                   row["baseline"], row["candidate"], "--", ":(literal)" + file["path"],
                   exact=True, limit=MAX_PATCH_BYTES + 1, truncate=True)
    if len(raw) > MAX_PATCH_BYTES:
        return {**empty, "omission": "patch_limit"}
    if not raw.startswith(b"diff --git ") or not raw.endswith(b"\n"):
        raise Unavailable("inconsistent_provenance")
    screened(raw.decode("utf-8"), repository=f"{git.owner}/{row['repo']}", path=file["path"])
    offsets = [match.start() for match in re.finditer(rb"(?m)^@@ ", raw)]
    total = len(offsets)
    if total > MAX_HUNKS:
        return {**empty, "hunk_total": total, "omission": "patch_limit"}
    result = {**empty, "hunk_total": total, "next_hunk_page": page + 1 if page < total else None}
    if page > max(1, total):
        return result
    offsets.append(len(raw))
    header = raw[:offsets[0]].decode("utf-8")
    hunk = raw[offsets[page - 1]:offsets[page]].decode("utf-8") if total else None
    text_fields = {"patch_header": header, "hunk": hunk}
    if len(canonical(text_fields)) > 14_000:
        return {**result, "omission": "hunk_limit"}
    return {**result, **text_fields}


def inspect(approval, entry, timeout, file_page=None, hunk_page=None):
    expires = time.monotonic() + timeout
    result = {"candidate_id": entry.id, "repository": entry.repository, "run": entry.run, "task": entry.task,
              "experiment": entry.experiment, "baseline": None, "candidate": entry.candidate,
              "disposition": "unavailable", "available": False, "reason": None, "structural": "not_recorded",
              "deployment": "not_recorded", "operational_acceptance": "not_recorded", "file_total": None}
    if file_page is None:
        result.update(files=[], files_omitted=None)
    else:
        result.update(file=None, file_page=file_page, next_file_page=None, hunk_page=hunk_page,
                      hunk_total=None, next_hunk_page=None, patch_header=None, hunk=None, omission=None)

    def tick():
        if time.monotonic() >= expires:
            raise Unavailable("inspection_limit")
        return 0

    try:
        try:
            store = ReviewStore(entry.source.state, tick)
        except OSError:
            raise Unavailable("state_unavailable") from None
        with closing(store.db):
            row, spec, manifest = checked_row(store, entry)
            disposition = row["status"] if row["status"] in {"retained", "held"} else "unavailable"
            deployment, acceptance = operation_status(store, row, manifest)
            snapshots = snapshots_for(store, row)
            structural = structural_status(row, spec, snapshots)
            confirmed = disposition == "retained" and journal_confirmed(store, row, row["repo"])
            if store.state_signature() != store.signature:
                raise Unavailable("uncheckpointed_state")
            result.update(baseline=row["baseline"], disposition=disposition, structural=structural,
                          deployment=deployment, operational_acceptance=acceptance)
            if disposition != "retained":
                raise Unavailable("not_retained")
            if not confirmed:
                raise Unavailable("commit_unconfirmed")

        owner, repo = repository_identity(entry.repository)
        problems = []
        for root in (entry.source.repositories, *entry.source.earlier):
            git = ReviewGit(approval.path.parent, root, owner, tick)
            try:
                git_dir = git.resolve(repo, row, tick)
                break
            except Unavailable as exc:
                problems.append(str(exc))
        else:
            raise Unavailable(next((reason for reason in problems if reason != "missing_objects"),
                                   "missing_objects"))
        files = file_changes(git, git_dir, row, spec, snapshots)
        if file_page is None:
            result.update(files=files[:INVENTORY_FILES], files_omitted=max(0, len(files) - INVENTORY_FILES))
        elif file_page <= len(files):
            file = files[file_page - 1]
            patch = patch_page(git, git_dir, row, file, hunk_page)
            result.update(file=file, next_file_page=file_page + 1 if file_page < len(files) else None, **patch)
        result.update(available=True, file_total=len(files))
    except Unavailable as exc:
        result["reason"] = str(exc)
    except sqlite3.Error:
        result["reason"] = "inspection_limit" if time.monotonic() >= expires else "unsupported_state"
    except TimeoutError:
        result["reason"] = "inspection_limit"
    except UnicodeError:
        result["reason"] = "unsupported_content"
    except (KeyError, OSError, ValueError, TypeError, AttributeError, RecursionError):
        result["reason"] = "inconsistent_provenance"
    return result


def request_review(approval, method, params):
    if approval is None or not approval.enabled:
        raise PolicyError("Candidate review is disabled")
    if method == "retained_candidates":
        keys(params, (), ("page",))
        page = integer(params.get("page", 1), 1, MAX_CANDIDATES // INVENTORY_PAGE_SIZE, "candidate page")
        entries = sorted(approval.candidates)
        offset = (page - 1) * INVENTORY_PAGE_SIZE
        result = {"page": page, "total": len(entries),
                  "next_page": page + 1 if offset + INVENTORY_PAGE_SIZE < len(entries) else None,
                  "candidates": [inspect(approval, approval.candidates[ident], BUDGET_SECONDS / INVENTORY_PAGE_SIZE)
                                 for ident in entries[offset:offset + INVENTORY_PAGE_SIZE]]}
    elif method == "candidate_diff":
        keys(params, ("candidate_id",), ("file_page", "hunk_page"))
        entry = approval.candidates.get(safe_identifier(params["candidate_id"]))
        if entry is None:
            raise PolicyError("Candidate is outside the local review approval")
        file_page = params.get("file_page", 1)
        if type(file_page) is not int or file_page < 1:
            raise PolicyError("Diff file page must be a positive integer")
        hunk_page = integer(params.get("hunk_page", 1), 1, MAX_HUNKS, "diff hunk page")
        result = inspect(approval, entry, BUDGET_SECONDS, file_page, hunk_page)
    else:
        raise PolicyError("Unsupported candidate review action")
    if len(canonical(result)) > MAX_RESPONSE_BYTES:
        raise PolicyError("Candidate review result exceeds its limit")
    return result


def receipt(method, result=None):
    data = {"event": "candidate_review", "method": method, "outcome": "rejected"}
    if result is not None and method == "retained_candidates":
        data.update(page=result["page"], outcomes=[
            {"id": row["candidate_id"], "outcome": row["reason"] or "available"} for row in result["candidates"]])
        del data["outcome"]
    elif result is not None:
        data.update(id=result["candidate_id"], outcome=result["reason"] or result["omission"] or "available",
                    file_page=result["file_page"], hunk_page=result["hunk_page"])
    print(canonical(data), file=sys.stderr, flush=True)
