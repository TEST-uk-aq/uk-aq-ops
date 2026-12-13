"""Focused checks for the retained source disclosure boundary."""
import asyncio
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

import oscar_mcp as mcp
from overnight_policy import PolicyError, candidate_digest, canonical, content_digest, fingerprint
from oscar_mcp_output import ResponseError, project_review
from overnight_review import Approval, DIFF_FLAGS, SNAPSHOT_BUILDER, request_review
from overnight_state import Store


RUN = "20261213T120000Z_overnight_aaaaaaaa"
OWNER, REPO = "TEST-uk-aq", "uk-aq-ops"
BRANCH = "overnight/review-fixture"
FILE = "src/sample.py"
ARCHIVE = "archive/2026-12-13/" + FILE
ORIGINAL = b"before\r\n" + b"context\r\n" * 25 + b"last before"
EDITED = b"after\r\n" + b"context\r\n" * 25 + b"last after"


def private_json(path, data):
    path.write_text(canonical(data), encoding="utf-8")
    path.chmod(0o600)


def snapshot(*roots):
    return {path: (path.lstat().st_mode, path.lstat().st_mtime_ns,
                   hashlib.sha256(path.read_bytes()).digest() if path.is_file() else None)
            for root in roots for path in (root, *root.rglob("*"))}


class RetainedReviewTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="uk-aq-review-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.state = self.root / "state"
        self.repos = self.root / "repos"
        self.work = self.repos / "clones" / REPO / BRANCH.split("/")[1]
        self.grant = self.root / "approval.json"
        self.work.mkdir(parents=True, mode=0o700)
        self.repos.chmod(0o700)
        self.state.mkdir(mode=0o700)
        self.db = self.state / "state.sqlite3"
        self.git("init", "--template=", "--initial-branch=" + BRANCH)
        self.git("config", "remote.origin.url", f"https://github.com/{OWNER}/{REPO}.git")
        self.write(FILE, ORIGINAL)
        self.commit()
        self.run_base = self.head()
        self.write("src/prior.py", b"prior experiment\n")
        self.commit()
        self.base = self.head()
        self.config = {"test_owner": OWNER, "docs_repo": "uk-aq-system-docs", "repositories_root": str(self.repos)}
        self.manifest = {"mode": "overnight", "repos": {REPO: {"branch": BRANCH, "git": ["commit"],
                         "checks": {"syntax": {}}, "write": ["src"]}}, "operations": {}}
        self.data = {"version": 1, "enabled": True, "candidates": {},
                     "sources": {"current": {"state": str(self.state), "repositories_root": str(self.repos)}}}
        self.retain({FILE: EDITED, ARCHIVE: ORIGINAL})

    def git(self, *args, cwd=None):
        return subprocess.check_output(["/usr/bin/git", *args], cwd=cwd or self.work,
                                       env={"PATH": "/usr/bin:/bin", "GIT_CONFIG_GLOBAL": "/dev/null",
                                            "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C"},
                                       stderr=subprocess.DEVNULL)

    def head(self):
        return self.git("rev-parse", "HEAD").strip().decode()

    def write(self, name, contents):
        path = self.work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)

    def commit(self):
        self.git("add", "-A")
        self.git("-c", "user.email=example@example.org", "-c", "user.name=Fixture",
                 "commit", "--no-gpg-sign", "-qm", "scratch fixture")

    def retain(self, edits):
        self.git("reset", "--hard", self.base)
        rows = []
        for name, content in edits.items():
            path = self.work / name
            rows.append({"path": name, "original": path.read_bytes() if path.exists() else None,
                         "expected": content_digest(content)})
            self.write(name, content)
        self.commit()
        self.sha = self.head()
        self.data["candidates"]["review"] = {"source": "current", "run": RUN, "task": "task",
                                              "experiment": 1, "repository": f"{OWNER}/{REPO}",
                                              "candidate": self.sha}
        with closing(Store(self.state).db) as db:
            db.execute("INSERT OR REPLACE INTO runs (id,created,deadline,config,manifest,scope_hash,status) "
                       "VALUES (?,?,?,?,?,?,'stopped')",
                       (RUN, 1, 999, canonical(self.config), canonical(self.manifest),
                        fingerprint([self.config, self.manifest])))
            db.execute("INSERT OR REPLACE INTO tasks (run,id,repo,spec,priority,created) VALUES (?,?,?,?,?,?)",
                       (RUN, "task", REPO, canonical({"id": "task", "repo": REPO}), 1, 1))
            checks = {"syntax": {"revision": self.sha, "exit_code": 0, "input_digest": "a" * 64,
                                 "candidate_digest": candidate_digest(rows)}}
            db.execute("INSERT OR REPLACE INTO experiments "
                       "(run,task,number,started,finished,status,structural,baseline,candidate) VALUES (?,?,?,?,?,?,?,?,?)",
                       (RUN, "task", 1, 2, 5, "retained", canonical(checks), self.base, self.sha))
            db.execute("INSERT OR REPLACE INTO git_state (run,repo,branch,baseline,head) VALUES (?,?,?,?,?)",
                       (RUN, REPO, BRANCH, self.run_base, self.sha))
            db.execute("INSERT OR REPLACE INTO git_journal "
                       "(id,run,repo,task,action,revision,state,started,resolved,evidence) VALUES (?,?,?,?,?,?,?,?,?,?)",
                       ("journal", RUN, REPO, "task", "commit_local", self.sha, "confirmed", 3, 4,
                        "Exact parent, tree, index and commit verified"))
            db.execute("DELETE FROM snapshots")
            for row in rows:
                db.execute("INSERT INTO snapshots (run,task,experiment,path,original,mode,expected) VALUES (?,?,?,?,?,?,?)",
                           (RUN, "task", 1, row["path"], row["original"], 0o644 if row["original"] else None,
                            row["expected"]))
        self.db.chmod(0o600)

    def approval(self):
        private_json(self.grant, self.data)
        return Approval.load(self.grant)

    def diff(self, approval=None, **params):
        return request_review(approval or self.approval(), "candidate_diff", {"candidate_id": "review", **params})

    def test_exact_pages_archive_and_read_only_older_cache(self):
        cache = self.repos / "cache" / OWNER / (REPO + ".git")
        cache.mkdir(parents=True, mode=0o700)
        self.git("init", "--bare", "--template=", cwd=cache)
        self.git("config", "remote.origin.url", f"https://github.com/{OWNER}/{REPO}.git", cwd=cache)
        self.git("-c", "protocol.file.allow=always", "fetch", str(self.work),
                 f"{self.sha}:refs/uk-aq/retained/{RUN}/{self.sha}", cwd=cache)
        older = self.root / "earlier"
        self.repos.rename(older)
        self.work = older / self.work.relative_to(self.repos)
        self.data["sources"]["current"]["earlier_repositories_roots"] = [str(older)]
        self.write(FILE, b"dirty worktree\n")
        self.write(".gitattributes", b"src/* -diff\n")
        approval = self.approval()
        before = snapshot(self.state, older)
        archived = self.diff(approval)
        self.assertEqual(archived["omission"], "archive_copy", archived)
        self.assertEqual(archived["file"]["archive_of"], FILE)
        self.assertEqual(archived["next_file_page"], 2)
        first = self.diff(approval, file_page=2)
        last = self.diff(approval, file_page=2, hunk_page=2)
        self.assertEqual(first["baseline"], self.base)
        self.assertEqual(first["structural"], "passed")
        self.assertEqual(first["next_hunk_page"], 2)
        self.assertIsNone(last["next_hunk_page"])
        exact = self.git("diff-tree", *DIFF_FLAGS, "--patch", "--unified=3", "--full-index",
                         "--src-prefix=a/", "--dst-prefix=b/", self.base, self.sha, "--", FILE)
        self.assertEqual((first["patch_header"] + first["hunk"] + last["hunk"]).encode(), exact)
        self.assertIn("\r\n", first["hunk"])
        self.assertIn("\\ No newline at end of file\n", last["hunk"])
        self.assertEqual(snapshot(self.state, older), before)
        self.assertFalse(self.repos.exists())

    def test_authority_identity_held_and_missing(self):
        with self.assertRaisesRegex(PolicyError, "outside the local"):
            self.diff(candidate_id=self.sha)
        self.data["enabled"] = False
        with self.assertRaisesRegex(PolicyError, "disabled"):
            self.diff()
        self.data["enabled"] = True
        self.data["candidates"]["review"]["repository"] = "UK-AQ/uk-aq-ops"
        with self.assertRaisesRegex(PolicyError, "TEST repository"):
            self.approval()
        self.data["candidates"]["review"]["repository"] = f"{OWNER}/uk-aq-ingest"
        self.assertEqual(self.diff()["reason"], "inconsistent_provenance")
        self.data["candidates"]["review"]["repository"] = f"{OWNER}/{REPO}"
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE experiments SET status='held'")
            self.assertEqual(self.diff()["reason"], "uncheckpointed_state")
        row = self.diff()
        self.assertEqual((row["disposition"], row["reason"]), ("held", "not_retained"))
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE experiments SET status='retained'")
        (self.work / ".git" / "objects" / self.sha[:2] / self.sha[2:]).unlink()
        self.assertEqual(self.diff()["reason"], "missing_objects")

    def test_unconfirmed_commit_wrong_remote_and_symlink(self):
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE git_journal SET state='pending'")
        self.assertEqual(self.diff()["reason"], "commit_unconfirmed")
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE git_journal SET state='confirmed'")
        self.git("config", "remote.origin.url", f"https://github.com/{OWNER}/uk-aq-ingest.git")
        self.assertEqual(self.diff()["reason"], "unsafe_git_source")
        self.git("config", "remote.origin.url", f"https://github.com/{OWNER}/{REPO}.git")
        pack = self.work / ".git" / "objects" / "pack"
        pack.rmdir()
        pack.symlink_to(self.root, target_is_directory=True)
        self.assertEqual(self.diff()["reason"], "unsafe_git_source")

    def test_scope_sensitive_content_and_size_limit(self):
        for path, content, reason in (
            ("other.py", b"outside scope\n", "out_of_scope"),
            ("src/.env", b"protected\n", "out_of_scope"),
            ("src/sensitive.py", b'TOKEN="arbitrary-fixture-value"\n', "sensitive_content"),
            ("src/location.py", b'path = "/Users/fixture/source"\n', "sensitive_content"),
            ("src/binary.py", b"\x00binary\n", "unsupported_content"),
        ):
            with self.subTest(path=path):
                self.retain({FILE: EDITED, path: content})
                result = self.diff()
                self.assertEqual(result["reason"], reason)
                self.assertIsNone(result["patch_header"])
        self.retain({FILE: b"z" * 25_000 + b"\r\n" + b"context\r\n" * 25 + b"last after"})
        result = self.diff()
        self.assertEqual(result["omission"], "hunk_limit")
        self.assertIsNone(result["hunk"])
        self.assertEqual(result["hunk_total"], 2)
        self.assertEqual(result["next_hunk_page"], 2)
        self.assertIn("+last after", self.diff(hunk_page=2)["hunk"])

    def test_snapshot_container_default_preserves_diff_and_private_path_screening(self):
        self.git("reset", "--hard", self.base)
        default = b'  "/tmp/uk-aq-latest-snapshot-cache"\r\n'
        fallback = b').trim() || "/tmp/uk-aq-latest-snapshot-cache";\r\n'
        self.manifest["repos"][REPO]["write"].append(SNAPSHOT_BUILDER)
        self.write(SNAPSHOT_BUILDER, b'const localCache = (\r\n' + default + fallback)
        self.commit()
        self.base = self.head()
        instrumented = b'const localCache = (\r\n' + default + fallback + b'const transferCount = 1;\r\n'
        self.retain({SNAPSHOT_BUILDER: instrumented})
        approval = self.approval()
        result = self.diff(approval)
        params = {"candidate_id": "review", "file_page": 1, "hunk_page": 1}
        projected = project_review("candidate_diff", result, approval, params)
        patch = (projected["patch_header"] + projected["hunk"]).encode()
        expected = self.git("diff-tree", *DIFF_FLAGS, "--patch", "--unified=3", "--full-index",
                            "--src-prefix=a/", "--dst-prefix=b/", self.base, self.sha, "--", SNAPSHOT_BUILDER)
        self.assertEqual(patch, expected)
        self.assertIn(default, patch)
        for private_value in (b"/tmp/private-snapshot", b"/tmp/uk-aq-latest-snapshot-cache/private",
                              b"/tmp/uk-aq-latest-snapshot-cache-other"):
            with self.subTest(path=private_value):
                self.retain({SNAPSHOT_BUILDER: instrumented.replace(
                    b"/tmp/uk-aq-latest-snapshot-cache", private_value, 1)})
                self.assertEqual(self.diff()["reason"], "sensitive_content")
        with self.assertRaises(ResponseError):
            project_review("candidate_diff", {**result, "hunk": '+"/tmp/private-snapshot"\n'}, approval, params)
        self.retain({FILE: default})
        self.assertEqual(self.diff()["reason"], "sensitive_content")

    def test_mcp_read_only_grant_pagination_and_revocation(self):
        config, catalogue, settings = (self.root / name for name in ("config.json", "catalogue.json", "mcp.json"))
        private_json(config, {})
        private_json(catalogue, {})
        private_json(settings, {"state": str(self.state), "run": RUN, "controller_config": str(config),
                                "catalogue": str(catalogue)})
        for ident in ("earlier", "third"):
            self.data["candidates"][ident] = {**self.data["candidates"]["review"]}
        approval = self.approval()
        self.assertFalse(mcp.Binding.load(str(settings)).allows(mcp.TOOLS["candidate_diff"], discover=True))
        binding = mcp.Binding.load(str(settings), approval.path)
        self.assertTrue(binding.allows(mcp.TOOLS["candidate_diff"], discover=True))
        self.assertFalse(binding.allows(mcp.TOOLS["propose"]))
        self.assertFalse(binding.allows(mcp.TOOLS["stop"]))
        adapter = mcp.Adapter(binding)
        with self.assertRaisesRegex(mcp.AdapterError, "outside the local"):
            asyncio.run(adapter.call("candidate_diff", {"candidate_id": "not-approved"}))
        first = asyncio.run(adapter.call("retained_candidates", {}))
        self.assertEqual(first["next_page"], 2)
        page2 = asyncio.run(adapter.call("retained_candidates", {"page": 2}))
        self.assertEqual([row["candidate_id"] for row in page2["candidates"]], ["third"])
        self.assertIsNone(page2["next_page"])
        diff = asyncio.run(adapter.call("candidate_diff", {"candidate_id": "review", "file_page": 2}))
        self.assertIn("\r\n", diff["hunk"])
        self.data["enabled"] = False
        self.approval()
        with self.assertRaisesRegex(mcp.AdapterError, "approval changed"):
            asyncio.run(adapter.call("retained_candidates", {}))


if __name__ == "__main__":
    unittest.main()
