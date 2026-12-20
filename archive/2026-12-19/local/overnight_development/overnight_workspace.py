"""Brokered paths, reversible edits, and pinned structural checks."""
import ast
import difflib
import os
import re
from pathlib import Path
import stat
from tempfile import mkdtemp
from datetime import datetime
import shutil
import subprocess

from overnight_isolation import candidate_check, profile_check
from overnight_policy import LONDON, PolicyError, candidate_digest, clean, contains_secret, content_digest, fingerprint, relative
from overnight_state import write_atomic


MAX_FILE = 1_000_000
MAX_TRANSFER = 48_000
MAX_READ_LINES = 601
PROTECTED = {".git", ".codex", ".agents", "archive", "archives", "system_docs", "system_docs_legacy",
             "node_modules", ".venv", "venv", "dist", "build", "generated", "__pycache__",
             "coverage", ".pytest_cache", ".terraform", ".wrangler", ".cache", "auth.json",
             "private", "secrets", "credentials", "logs", "backups", "transcripts"}
SENSITIVE_FILES = {".env", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".ssh",
                   "credentials.json", "secrets.json", ".gitmodules", ".gitconfig", "known_hosts"}
OPERATIONAL_SETTINGS = {"cloudflare/scheduler/jobs.toml"}


def permitted(path, allow):
    return any(prefix == "." or path == relative(prefix) or relative(prefix) in path.parents for prefix in allow)


def safe_name(path, *, write=False):
    if contains_secret(path.as_posix()) or any(ord(char) < 32 for char in path.as_posix()):
        raise PolicyError("Use a screened ordinary source path")
    if path.as_posix().casefold() == "local/overnight_development/overnight-allowance.toml":
        raise PolicyError("Operator allowance settings are outside delegated source authority")
    if write and path.as_posix().casefold() in OPERATIONAL_SETTINGS:
        raise PolicyError("Operational settings require separate authority")
    for part in path.parts:
        lower = part.casefold()
        template = lower in {".env.example", ".env.template", ".env.sample"}
        if ((lower in SENSITIVE_FILES or lower.startswith((".env.", ".aws", ".gnupg", ".config"))) and not template or
                lower.endswith((".pem", ".p12", ".key", ".sqlite", ".sqlite3", ".keystore"))):
            raise PolicyError("Protected credential or state path")
        if (lower in PROTECTED or
                (lower.startswith((".env", ".aws", ".gnupg", ".config", "credentials.", "secrets.", "auth.")) and not template) or
                lower.endswith((".local.json", ".local.toml", ".local.yaml", ".local.yml",
                                ".log", ".bak", ".zip", ".tar", ".gz"))):
            raise PolicyError("Protected repository path")
        if write and lower in {"agents.md", "agents.override.md", "agents_base.md"}:
            raise PolicyError("Repository authority instructions require separate review")


def archive_eligible(path, repository=None):
    source_like = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".sh",
                   ".sql", ".rs", ".go", ".rb", ".java", ".c", ".cpp", ".swift",
                   ".html", ".css"}
    workflow = path.parts[:2] == (".github", "workflows") and path.suffix.lower() in {".yml", ".yaml"}
    implementation = path.name.casefold() in {"dockerfile", "makefile"}
    excluded = {"test", "tests", "__tests__", "fixtures", "fixture", "docs", "documentation", "generated"}
    return (path.suffix.lower() in source_like or workflow or implementation) and not any(
        part.casefold() in excluded for part in path.parts[:-1]) and not (
        not workflow and path.name.casefold().startswith(("test_", "test-")))


def applicable_checks(checks, paths):
    classes = set()
    suffixes = {".py": "python", ".md": "markdown", ".js": "javascript",
                ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
                ".ts": "typescript", ".tsx": "typescript", ".sh": "shell",
                ".sql": "sql", ".yaml": "yaml", ".yml": "yaml", ".json": "json"}
    for name in paths:
        if not name.startswith("archive/"):
            classes.add(suffixes.get(Path(name).suffix.lower(), "other"))
    selected = {name: rule for name, rule in checks.items()
                if "applies_to" not in rule or "all" in rule["applies_to"]
                or classes.intersection(rule["applies_to"])}
    supported = {kind for rule in selected.values() for kind in rule.get("applies_to", [])}
    return selected, sorted(classes - supported)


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
        if self.spec.get("source_mode") == "repository":
            result = subprocess.run(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c",
                                     "protocol.allow=never", "check-ignore", "--", path.as_posix()],
                                    cwd=self.path, env={"PATH": "/usr/bin:/bin", "LANG": "C",
                                                        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                                                        "GIT_OPTIONAL_LOCKS": "0"},
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=3)
            if result.returncode == 0:
                raise PolicyError("Ignored source is outside repository-wide eligibility")
            if result.returncode != 1:
                raise PolicyError("Git source eligibility check failed")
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
        if contains_secret(content):
            raise PolicyError("File contains a probable literal credential and cannot be shared")
        if start is not None or end is not None:
            lines = content.splitlines(keepends=True)
            try:
                first, last = int(start), int(end)
            except (TypeError, ValueError):
                first = last = 0
            if not 1 <= first <= last <= len(lines) or last - first + 1 > MAX_READ_LINES:
                example = next((n for n, line in enumerate(lines, 1) if len(line.encode()) <= MAX_TRANSFER), None)
                if example is not None:
                    hint = f'Example: start_line="{example}", end_line="{example}".'
                elif lines:
                    hint = 'Example within line bounds: start_line="1", end_line="1". No line fits the byte limit.'
                else:
                    hint = "The file is empty, so omit the range."
                raise PolicyError(
                    f"Read range must use one-based decimal strings within the file's {len(lines)} lines, "
                    f"at most {MAX_READ_LINES} at a time. {hint}"
                )
            content = "".join(lines[first - 1:last])
        if len(content.encode()) > MAX_TRANSFER:
            return {"path": name, "sha256": content_digest(body), "lines": len(content.splitlines()),
                    "hint": "Select a smaller line range"}
        return {"path": name, "sha256": content_digest(body), "text": content}

    def edit(self, name, find, replacement, expected):
        if not find or len(find.encode()) > MAX_TRANSFER or len(replacement.encode()) > MAX_TRANSFER:
            raise PolicyError("Supply bounded exact text for a scoped edit")
        original = self.file(self.scoped(name, write=True))
        if original is None or content_digest(original) != expected:
            raise PolicyError("Read the current file digest before editing")
        before = original.decode("utf-8")
        if before.count(find) != 1:
            raise PolicyError("The proposed edit must match exactly once")
        return self.save(name, before.replace(find, replacement, 1).encode(), expected, narrow_edit=True)

    def list_files(self, prefix=None, query=None):
        if query is not None and (not query.isdecimal() or int(query) < 1):
            raise PolicyError("List page must be a bounded decimal page number")
        page = int(query or "1")
        found = {}
        scopes = [prefix] if prefix is not None else sorted(set(self.spec["read"] + self.spec["write"]))
        for selected in scopes:
            writing = selected != "." and not permitted(relative(selected), self.spec["read"])
            candidate = self.path if selected == "." else self.scoped(selected, write=writing)
            if candidate.is_dir() and not candidate.is_symlink():
                for root, dirs, files in os.walk(candidate, followlinks=False):
                    self.tick()
                    dirs[:] = [name for name in sorted(dirs) if name.casefold() not in PROTECTED
                               and not (Path(root) / name).is_symlink()]
                    for name in sorted(files):
                        self.tick()
                        entry = str((Path(root) / name).relative_to(self.path))
                        try:
                            self.scoped(entry, write=not permitted(relative(entry), self.spec["read"]))
                        except PolicyError:
                            continue
                        found[entry] = True
            else:
                try:
                    self.scoped(selected, write=writing)
                except PolicyError:
                    continue
                found[selected] = candidate.is_file()
        ordered = sorted(found.items())
        if self.spec.get("source_mode") != "repository" and query is None and prefix is None:
            if len(ordered) > 150:
                return {"paths": [name for name, _ in ordered[:150]], "truncated": True}
            return {"paths": [{"path": key, "exists": value} for key, value in ordered]}
        offset = (page - 1) * 150
        return {"paths": [{"path": key, "exists": value} for key, value in ordered[offset:offset + 150]],
                "page": page, "next_query": str(page + 1) if offset + 150 < len(ordered) else None,
                "total": len(ordered)}

    def rows(self):
        return self.store.rows("SELECT * FROM snapshots WHERE run=? AND task=? AND experiment=? ORDER BY path",
                               *self.identity)

    def archive(self, path, before, mode):
        if before is None or self.run["manifest"]["mode"] == "local":
            return
        if not archive_eligible(path, self.task["repo"]):
            return
        from overnight_checkout import archive_relative
        archive = archive_relative(path.as_posix(), self.task["repo"],
                                   datetime.now(LONDON).date().isoformat()).as_posix()
        self.archive_target(archive)
        target = self.path / archive
        if target.exists():
            archived = self.file(target)
            recorded = self.store.one("SELECT expected,pending FROM snapshots "
                                      "WHERE run=? AND task=? AND experiment=? AND path=?", *self.identity, archive)
            if archived is None or (recorded and (recorded["pending"] or recorded["expected"] != content_digest(archived))):
                raise PolicyError("Original-source archive has unresolved or changed bytes")
            return {"path": archive, "status": "reused"}
        self.save(archive, before, internal=True, file_mode=mode)
        if self.file(target) != before:
            raise PolicyError("Original-source archive bytes could not be verified")
        return {"path": archive, "status": "created"}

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
        if content is not None and (len(content) > limit or not internal
                                    and contains_secret(content.decode("utf-8"))):
            raise PolicyError("Proposed content exceeds file limits or appears to contain credentials")
        mode = stat.S_IMODE(target.stat().st_mode) if before is not None else file_mode
        row = self.store.one("SELECT expected,pending,mode FROM snapshots WHERE run=? AND task=? AND experiment=? AND path=?",
                             *self.identity, name)
        if row and (row["pending"] or row["expected"] != old_digest or
                    before is not None and bool(mode & 0o100) != bool((row["mode"] or 0) & 0o100)):
            raise PolicyError("File has an unresolved or external edit")
        archive = None if internal else self.archive(path, before, mode)
        new_digest = content_digest(content)
        self.store.update("INSERT INTO snapshots (run,task,experiment,path,original,mode,expected,pending) "
                          "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(run,task,experiment,path) DO UPDATE SET pending=excluded.pending",
                          *self.identity, name, before, mode, old_digest, new_digest)
        self.apply(target, content, row["mode"] if row else mode)
        self.store.update("UPDATE snapshots SET expected=?,pending=NULL WHERE run=? AND task=? AND experiment=? AND path=?",
                          new_digest, *self.identity, name)
        result = {"path": name, "sha256": new_digest}
        if archive:
            result["automatic_archive"] = archive
        return result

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
            target = self.target(row["path"])
            observed = content_digest(self.file(target))
            if (observed not in (row["pending"], row["expected"]) or observed != "missing" and
                    bool(target.stat().st_mode & 0o100) != bool((row["mode"] or 0) & 0o100)):
                raise PolicyError(f"Workspace content or executable mode changed outside the broker: {row['path']}")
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

    def search(self, query):
        if not isinstance(query, str) or not 1 <= len(query) <= 200 or "\n" in query:
            raise PolicyError("Search requires a nonempty single-line literal")
        matches, withheld = [], []
        if self.spec.get("source_mode") == "repository":
            def ordinary_source():
                for target in self.walk_files(self.path):
                    self.tick()
                    name = target.relative_to(self.path).as_posix()
                    try:
                        self.scoped(name)
                    except PolicyError:
                        continue
                    if target.is_file() and target.stat().st_size > MAX_FILE:
                        withheld.append(name)
                        continue
                    data = self.file(target)
                    if data is not None:
                        yield name, data
            source = ordinary_source()
        else:
            source = ((name, data) for name, data, _ in self.inputs(self.spec["read"]))
        for name, data in source:
            content = data.decode("utf-8", errors="replace")
            if contains_secret(content):
                withheld.append(name)
                continue
            for line, value in enumerate(content.splitlines(), 1):
                if query.casefold() in value.casefold():
                    matches.append({"path": name, "line": line, "text": value[:300]})
                    if len(matches) == 80:
                        return {"matches": matches, "withheld": withheld[:50], "truncated": True}
        return {"matches": matches, "withheld": withheld[:50], "truncated": False}

    def inputs(self, paths):
        seen = set()
        total = 0
        broad = self.spec.get("source_mode") == "repository" and "." in paths
        direct = "direct_checkout" in self.run.get("manifest", {})
        selected = sorted(set(paths))
        if broad:
            selected = [name for name in self.changes() if not name.startswith("archive/")]
            if not direct:
                checks, _ = applicable_checks(self.spec.get("checks", {}), selected)
                for rule in checks.values():
                    for argv in (rule.get("steps", []) if "profile" in rule else
                                 [rule["argv"]] if "argv" in rule else []):
                        previous = None
                        for argument in argv[1:]:
                            if previous in ("-c", "-e", "--eval"):
                                previous = argument
                                continue
                            previous = argument
                            if argument.startswith("-") or argument.startswith("/") or any(ch.isspace() for ch in argument):
                                continue
                            if argument in (".", "./"):
                                raise PolicyError("Approved structural check requires an unsupported whole-repository input")
                            name = argument.removeprefix("./")
                            target = self.path / name
                            if not (target.exists() or target.is_symlink() or "/" in name or Path(name).suffix):
                                continue
                            path = relative(name)
                            safe_name(path)
                            if not target.exists() and not target.is_symlink():
                                raise PolicyError(f"Required structural-check input is missing: {name}")
                            selected.append(name)
                selected = sorted(set(selected))
        for prefix in selected:
            path = self.path / relative(prefix)
            # Validate prefixes before walking them, including symlink ancestors.
            if not path.exists() and not path.is_symlink():
                continue
            self.scoped(prefix, write=not permitted(relative(prefix), self.spec["read"]))
            for entry in self.walk_files(path) if path.is_dir() else (path,):
                if entry in seen:
                    continue
                name = entry.relative_to(self.path).as_posix()
                # Reserved metadata and dependency trees are intentionally outside the export.
                try:
                    safe_name(relative(name), write=not permitted(relative(name), self.spec["read"]))
                except PolicyError:
                    continue
                target = self.scoped(name, write=not permitted(relative(name), self.spec["read"]))
                try:
                    data = self.file(target)
                except PolicyError as error:
                    if broad:
                        raise PolicyError(f"Required structural input cannot be safely exported: {name}") from None
                    raise
                if data is None:
                    raise PolicyError(f"Scoped file disappeared while collecting inputs: {name}")
                if broad:
                    try:
                        content = data.decode("utf-8")
                    except UnicodeError:
                        raise PolicyError(f"Required structural input is not UTF-8 text: {name}") from None
                    if "\x00" in content or contains_secret(content):
                        raise PolicyError(f"Required structural input is binary or credential-bearing: {name}")
                seen.add(entry)
                total += len(data)
                if (not broad and len(seen) > 2000 or total > 32_000_000):
                    raise PolicyError("Required structural inputs exceed the bounded input limit" if broad else
                                      "Scoped input exceeds the bounded file or byte limit")
                yield name, data, stat.S_IMODE(target.stat().st_mode)

    @staticmethod
    def input_digest(inputs):
        return fingerprint(sorted((name, content_digest(data), bool(mode & 0o100)) for name, data, mode in inputs))

    def validation_digest(self):
        return self.input_digest(self.inputs(self.spec["read"] + self.spec["write"]))

    def check(self, name, scratch_root):
        if name not in self.spec.get("checks", {}):
            raise PolicyError("Structural check is outside run authority")
        temp = Path(mkdtemp(prefix="check-", dir=scratch_root))
        workspace = temp / "candidate"
        workspace.mkdir()
        try:
            self.reconcile()
            candidate = self.candidate_hash()
            inputs = list(self.inputs(self.spec["read"] + self.spec["write"]))
            for path, data, mode in inputs:
                if contains_secret(data.decode("utf-8", errors="ignore")):
                    raise PolicyError(f"Structural check incomplete: probable literal credential in {path}")
                out = workspace / path
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(data)
                out.chmod(0o700 if mode & 0o100 else 0o600)
            identity = self.input_digest(inputs)
            check = self.spec["checks"][name]
            if "builtin" in check:
                code, output = self.builtin_check(check["builtin"], workspace)
            elif "profile" in check:
                tools = self.run["config"]["tool_profiles"][check["profile"]]
                code, output = profile_check(workspace, temp / "scratch", check, tools, self.tick)
            else:
                code, output = candidate_check(workspace, temp / "scratch", check, self.tick, [workspace])
            self.reconcile()
            if candidate != self.candidate_hash() or identity != self.validation_digest():
                raise PolicyError("Candidate changed while the structural check was running")
            return {"check": name, "candidate_digest": candidate, "input_digest": identity, "exit_code": code,
                    "output": clean(output.decode(errors="replace"), 4000)}
        finally:
            shutil.rmtree(temp)

    def builtin_check(self, kind, workspace):
        direct = "direct_checkout" in self.run.get("manifest", {})
        toolbox = "manifest" not in self.run
        if kind == "scoped-diff-check" and not direct:
            raise PolicyError("Scoped baseline whitespace checking requires a direct daytime proposal")
        if not (direct or toolbox):
            raise PolicyError("Built-in scoped checks require direct daytime or exact toolbox inputs")
        problems = []
        originals = {row["path"]: row["original"] for row in self.rows()} if kind == "scoped-diff-check" else {}
        # check() reconciles before exporting inputs and again after execution.
        # Derive the same changed-file set from the already reconciled journal here.
        names = ([row["path"] for row in self.rows() if row["expected"] != content_digest(row["original"])]
                 if direct and self.run["manifest"]["direct_checkout"].get("source_mode") == "repository"
                 else self.spec["write"] if direct else self.spec["read"])
        for name in names:
            target = workspace / name
            data = target.read_bytes() if target.is_file() else b""
            if kind == "python-parse" and name.lower().endswith(".py") and data:
                try:
                    ast.parse(data.decode("utf-8"), filename=name)
                except (SyntaxError, UnicodeError):
                    problems.append(f"{name}: Python parse failed")
            elif kind == "markdown-structure" and name.lower().endswith(".md"):
                if not data or not data.endswith(b"\n"):
                    problems.append(f"{name}: Markdown is empty or has no final newline")
                fence = None
                for line in data.decode("utf-8").splitlines():
                    match = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
                    if match:
                        marker = match[1]
                        if fence is None:
                            fence = marker
                        elif (marker[0] == fence[0] and len(marker) >= len(fence)
                              and not line[match.end():].strip()):
                            fence = None
                if fence is not None:
                    problems.append(f"{name}: Markdown fence is unclosed")
            elif kind == "scoped-diff-check":
                baseline = self.run["manifest"]["direct_checkout"]["files"].get(name, {"sha256": "missing"})["sha256"]
                if name not in originals:
                    if content_digest(data if target.is_file() else None) != baseline:
                        raise PolicyError("Unedited scoped file differs from its approved baseline")
                    continue
                original = originals[name]
                if content_digest(original) != baseline:
                    raise PolicyError("Edit snapshot differs from its approved baseline")
                before = (original or b"").decode("utf-8").splitlines(keepends=True)
                after = data.decode("utf-8").splitlines(keepends=True)
                matcher = difflib.SequenceMatcher(None, before, after, autojunk=False)
                for tag, _, _, first, last in matcher.get_opcodes():
                    if tag not in ("replace", "insert"):
                        continue
                    for index in range(first, last):
                        line = after[index].rstrip("\r\n")
                        if line.endswith((" ", "\t")):
                            problems.append(f"{name}:{index + 1}: trailing whitespace")
                if after and after[-1].strip() == "" and len(after) > len(before):
                    problems.append(f"{name}: added blank line at end of file")
        return (1 if problems else 0), "\n".join(problems).encode()

    @staticmethod
    def walk_files(path):
        for root, dirs, files in os.walk(path, followlinks=False):
            allowed = []
            for directory in sorted(dirs):
                try:
                    safe_name(relative(directory))
                except PolicyError:
                    continue
                entry = Path(root) / directory
                if entry.is_symlink():
                    raise PolicyError(f"Structural/search scope contains a symbolic link directory: {entry.name}")
                allowed.append(directory)
            dirs[:] = allowed
            yield from (Path(root) / file for file in sorted(files))
