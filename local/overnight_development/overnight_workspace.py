"""Brokered paths, reversible edits, and pinned structural checks."""
import os
from pathlib import Path
import stat
from tempfile import mkdtemp
from datetime import datetime
import shutil

from overnight_isolation import candidate_check
from overnight_policy import LONDON, PolicyError, SENSITIVE, candidate_digest, clean, content_digest, relative
from overnight_state import write_atomic


MAX_FILE = 1_000_000
MAX_TRANSFER = 48_000
PROTECTED = {".git", ".github", ".codex", ".agents", "archive", "system_docs",
             "node_modules", "package-lock.json", "auth.json"}
SENSITIVE_FILES = {".env", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".ssh",
                   "credentials.json", "secrets.json", ".gitmodules", ".gitattributes",
                   ".gitconfig", ".gitignore", "known_hosts"}


def permitted(path, allow):
    return any(path == relative(prefix) or relative(prefix) in path.parents for prefix in allow)


def safe_name(path, *, write=False):
    for part in path.parts:
        lower = part.casefold()
        if (lower in SENSITIVE_FILES or lower.startswith((".env.", ".aws", ".gnupg", ".config")) or
                lower.endswith((".pem", ".p12", ".key", ".sqlite", ".sqlite3", ".keystore"))):
            raise PolicyError("Protected credential or state path")
        if (lower in PROTECTED and (write or lower not in {".github"})) or lower.startswith(".git") and lower != ".github":
            raise PolicyError("Protected repository path")
        if write and lower in {"agents.md", "agents.override.md", "makefile", "dockerfile", "package.json"}:
            raise PolicyError("Protected instructions or execution entry point")


class Workspace:
    def __init__(self, store, run, task, directory, tick):
        self.store, self.run, self.task, self.tick = store, run, task, tick
        self.path = directory
        self.spec = run["manifest"]["repos"][task["repo"]]
        # Immutable experiment id so a replay cannot accidentally use the next snapshot.
        self.identity = (run["id"], task["id"], task["experiment"])

    def scoped(self, name, *, write=False):
        path = relative(name)
        safe_name(path, write=write)
        if not permitted(path, self.spec["write" if write else "read"]):
            raise PolicyError("Path is outside the operator-authorised scope")
        target = self.path / path
        cursor = self.path
        for part in path.parts:
            cursor = cursor / part
            if not cursor.exists() and not cursor.is_symlink():
                continue
            info = cursor.lstat()
            if (cursor.is_symlink() or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)) or
                    stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
                raise PolicyError("Symbolic links, hard links and special files are outside file authority")
        return target

    @staticmethod
    def file(path):
        if not path.exists():
            return None
        if not path.is_file() or path.stat().st_size > MAX_FILE:
            raise PolicyError("Only small regular UTF-8 files are supported by the file broker")
        return path.read_bytes()

    def read(self, name, start=None, end=None):
        target = self.scoped(name)
        body = self.file(target)
        if body is None:
            return {"path": name, "sha256": "missing", "text": None}
        content = body.decode("utf-8")
        if start is not None or end is not None:
            try:
                first, last = int(start), int(end)
            except (TypeError, ValueError):
                raise PolicyError("Provide both start_line and end_line as decimal strings") from None
            lines = content.splitlines(keepends=True)
            if not 1 <= first <= last <= len(lines) or last - first > 600:
                raise PolicyError("Read range must be valid one-based lines, at most 601 at a time")
            content = "".join(lines[first - 1:last])
        if len(content.encode()) > MAX_TRANSFER:
            return {"path": name, "sha256": content_digest(body), "lines": len(content.splitlines()),
                    "hint": "Select a smaller line range"}
        if SENSITIVE.search(content):
            raise PolicyError("Refusing to share a file section containing credential-like text")
        return {"path": name, "sha256": content_digest(body), "text": content}

    def edit(self, name, find, replacement, expected):
        if not find or len(find.encode()) > MAX_TRANSFER or len(replacement.encode()) > MAX_TRANSFER:
            raise PolicyError("Supply bounded exact text for a scoped edit")
        original = self.file(self.scoped(name, write=True))
        if original is None or content_digest(original) != expected:
            raise PolicyError("Read the current file digest before editing")
        if SENSITIVE.search(replacement):
            raise PolicyError("The proposed edit appears to contain credentials")
        before = original.decode("utf-8")
        if before.count(find) != 1:
            raise PolicyError("The proposed edit must match exactly once")
        return self.save(name, before.replace(find, replacement, 1).encode(), expected, narrow_edit=True)

    def list_files(self):
        found = {}
        for prefix in sorted(set(self.spec["read"] + self.spec["write"])):
            candidate = self.path / relative(prefix)
            if candidate.is_dir() and not candidate.is_symlink():
                for root, dirs, files in os.walk(candidate, followlinks=False):
                    dirs[:] = [name for name in sorted(dirs) if not name.startswith(".") and
                               name.casefold() not in PROTECTED and not (Path(root) / name).is_symlink()]
                    for name in sorted(files):
                        entry = str((Path(root) / name).relative_to(self.path))
                        try:
                            self.scoped(entry, write=not permitted(relative(entry), self.spec["read"]))
                        except PolicyError:
                            continue
                        found[entry] = True
                        if len(found) >= 150:
                            return {"paths": sorted(found), "truncated": True}
            else:
                try:
                    self.scoped(prefix, write=not permitted(relative(prefix), self.spec["read"]))
                except PolicyError:
                    continue
                found[prefix] = candidate.is_file()
        return {"paths": [{"path": key, "exists": value} for key, value in sorted(found.items())]}

    def rows(self):
        return self.store.rows("SELECT * FROM snapshots WHERE run=? AND task=? AND experiment=? ORDER BY path",
                               *self.identity)

    def archive(self, path, before, mode):
        if before is None or self.run["manifest"]["mode"] == "local":
            return
        source_like = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".sh",
                       ".sql", ".rs", ".go", ".rb", ".java", ".c", ".cpp", ".swift"}
        if path.suffix.lower() not in source_like or any(
                part.casefold().startswith(("test", "fixture", "docs", "generated")) for part in path.parts):
            return
        # The archive is written by the controller using the exact repository-relative path.
        archive = f'archive/{datetime.now(LONDON).date().isoformat()}/{path.as_posix()}'
        self.archive_target(archive)
        target = self.path / archive
        if not target.exists():
            self.save(archive, before, internal=True, file_mode=mode)

    def archive_target(self, name):
        path = relative(name)
        if path.parts[0] != "archive":
            raise PolicyError("Invalid archive provenance")
        cursor = self.path
        for part in path.parts:
            cursor = cursor / part
            if cursor.is_symlink():
                raise PolicyError("Unsafe archive path")
            if cursor.exists():
                info = cursor.lstat()
                if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
                    raise PolicyError("Unsafe archive path")
        return cursor

    def target(self, name):
        return self.archive_target(name) if name.startswith("archive/") else self.scoped(name, write=True)

    def save(self, name, content, expected=None, *, internal=False, file_mode=None, narrow_edit=False):
        path = relative(name)
        target = self.archive_target(name) if internal else self.scoped(name, write=True)
        before = self.file(target)
        old_digest = content_digest(before)
        if not internal and expected != old_digest:
            raise PolicyError("File changed or expected digest missing; read it before editing")
        if content == before:
            raise PolicyError("Proposed edit does not change the file")
        limit = MAX_FILE if internal or narrow_edit else MAX_TRANSFER
        if content is not None and (len(content) > limit or not internal and not narrow_edit
                                    and SENSITIVE.search(content.decode("utf-8"))):
            raise PolicyError("Proposed content exceeds file limits or appears to contain credentials")
        mode = stat.S_IMODE(target.stat().st_mode) if before is not None else file_mode
        row = self.store.one("SELECT expected,pending FROM snapshots WHERE run=? AND task=? AND experiment=? AND path=?",
                             *self.identity, name)
        if row and (row["pending"] or row["expected"] != old_digest):
            raise PolicyError("File has an unresolved or external edit")
        if row is None and len(self.rows()) >= 40:
            raise PolicyError("Experiment file limit reached")
        if not internal:
            self.archive(path, before, mode)
        new_digest = content_digest(content)
        self.store.update("INSERT INTO snapshots (run,task,experiment,path,original,mode,expected,pending) "
                          "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(run,task,experiment,path) DO UPDATE SET pending=excluded.pending",
                          *self.identity, name, before, mode, old_digest, new_digest)
        self.apply(target, content, mode)
        self.store.update("UPDATE snapshots SET expected=?,pending=NULL WHERE run=? AND task=? AND experiment=? AND path=?",
                          new_digest, *self.identity, name)
        return {"path": name, "sha256": new_digest}

    @staticmethod
    def apply(target, content, mode):
        if content is None:
            target.unlink(missing_ok=True)
        else:
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_atomic(target, content)
            # Preserve existing checkout modes and give new files a private readable mode.
            target.chmod((mode or 0o600) & 0o777)

    def reconcile(self):
        for row in self.rows():
            observed = content_digest(self.file(self.target(row["path"])))
            if observed not in (row["pending"], row["expected"]):
                raise PolicyError("Workspace differs from its recorded experiment; operator review required")
            if row["pending"]:
                self.store.update("UPDATE snapshots SET expected=?,pending=NULL WHERE run=? AND task=? AND experiment=? AND path=?",
                                  observed, *self.identity, row["path"])

    def restore(self):
        self.reconcile()
        for row in self.rows():
            target = self.target(row["path"])
            original = content_digest(row["original"])
            self.store.update("UPDATE snapshots SET pending=? WHERE run=? AND task=? AND experiment=? AND path=?",
                              original, *self.identity, row["path"])
            self.apply(target, row["original"], row["mode"])
            self.store.update("UPDATE snapshots SET expected=?,pending=NULL WHERE run=? AND task=? AND experiment=? AND path=?",
                              original, *self.identity, row["path"])

    def confirm_restored(self):
        for row in self.rows():
            original = content_digest(row["original"])
            if content_digest(self.file(self.target(row["path"]))) != original:
                raise PolicyError("Git reversal did not restore the recorded experiment files")
            self.store.update("UPDATE snapshots SET expected=?,pending=NULL WHERE run=? AND task=? AND experiment=? AND path=?",
                              original, *self.identity, row["path"])

    def changes(self):
        self.reconcile()
        return [row["path"] for row in self.rows() if row["expected"] != content_digest(row["original"])]

    def candidate_hash(self):
        return candidate_digest(self.rows())

    def check(self, name, scratch_root):
        if name not in self.spec.get("checks", {}):
            raise PolicyError("Structural check is outside run authority")
        # Export only scoped regular files to disposable storage. The real clone and
        # broker state never appear in the command's filesystem sandbox.
        temp = Path(mkdtemp(prefix="check-", dir=scratch_root))
        workspace = temp / "candidate"
        workspace.mkdir()
        try:
            files = set()
            total_bytes = 0
            for prefix in sorted(set(self.spec["read"] + self.spec["write"])):
                path = self.path / relative(prefix)
                if path.is_symlink():
                    raise PolicyError("Structural check scope includes a symbolic link")
                entries = (path,) if not path.is_dir() else self.walk_files(path)
                for entry in entries:
                    if not entry.is_file() or entry in files:
                        continue
                    name_in_repo = entry.relative_to(self.path).as_posix()
                    try:
                        self.scoped(name_in_repo, write=not permitted(relative(name_in_repo), self.spec["read"]))
                    except PolicyError:
                        continue
                    size = entry.stat().st_size
                    if size > MAX_FILE or len(files) >= 2000 or total_bytes + size > 32_000_000:
                        raise PolicyError("Structural check export exceeds its bounded file limits")
                    data = entry.read_bytes()
                    if SENSITIVE.search(data.decode("utf-8", errors="ignore")):
                        continue
                    out = workspace / name_in_repo
                    out.parent.mkdir(parents=True, exist_ok=True)
                    out.write_bytes(data)
                    files.add(entry)
                    total_bytes += size
            code, output = candidate_check(workspace, temp / "scratch", self.spec["checks"][name], self.tick, [workspace])
            return {"check": name, "candidate_digest": self.candidate_hash(), "exit_code": code,
                    "output": clean(output.decode(errors="replace"), 4000)}
        finally:
            shutil.rmtree(temp)

    @staticmethod
    def walk_files(path):
        for root, dirs, files in os.walk(path, followlinks=False):
            dirs[:] = [directory for directory in sorted(dirs)
                       if not directory.startswith(".") and directory.casefold() not in PROTECTED and
                       not (Path(root) / directory).is_symlink()]
            yield from (Path(root) / file for file in sorted(files))
