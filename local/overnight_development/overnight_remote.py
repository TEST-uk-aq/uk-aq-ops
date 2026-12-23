"""Restricted TEST Git transport and operator-pinned deployment/validation adapters."""
import base64
from contextlib import contextmanager
import hashlib
import json
import math
import os
from tempfile import TemporaryDirectory
from pathlib import Path
import re
import sqlite3
import time
from urllib import parse, request, error
from uuid import uuid4

from overnight_evidence import EvidenceError, WIRE_LIMIT, billing_evidence_metadata, validate_query
from overnight_isolation import capture, minimal_env
from overnight_policy import (PolicyError, REVISION, allows_baseline_advance, canonical, clean, controller_fingerprint, redact, file_hash, keys,
                              load_json, private_file, relative, contains_secret, evidence_profile, fingerprint, slug, utc)
from overnight_state import BILLING_KINDS, evidence_category, lock


AUTHORITY_MARKER = "<!-- uk-aq-overnight-authority: system_docs/overnight_development/contract.md -->"
# Exact previously approved Ops instructions at the v1.1 baseline.
OPS_LEGACY_RULE = "df47c7a60ad0b2d2c485fb51990d2916f169a32b9612174f570e3f55a280b479"


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        raise PolicyError("Redirect refused by the GitHub capability broker")


def capability_requirements(manifest):
    checks = {"codex_boundary", "included_only_account"}
    if manifest["mode"] == "overnight":
        checks.update({"test_repository_access", "main_and_merge_protection", "system_docs_read_only",
                       "branch_workflow_permissions"})
    operations = manifest["operations"]
    if any(spec["class"] != "evidence" for spec in operations.values()):
        checks.update({"adapter_credentials", "shared_test_coordination", "candidate_execution_boundary"})
    hosted = {name for name, spec in operations.items() if spec["class"] == "evidence"}
    return checks, hosted


def reviewed_checks(record, required):
    return isinstance(record, dict) and all(
        isinstance(record.get(key), str) and record[key].strip() for key in required
    )


def require_authority(run):
    config = run["config"]
    try:
        attestation = load_json(private_file(Path(config["authority"])), 32000)
        token_file = private_file(Path(config["git_credentials"]))
    except KeyError:
        raise PolicyError("Overnight mode requires operator authority evidence and a scoped TEST credential file") from None
    checks, _ = capability_requirements(run["manifest"])
    if (attestation.get("scope_sha256") != run["scope_hash"] or
            attestation.get("codex_sha256") != file_hash(Path(config["codex_binary"])) or
            attestation.get("credential_sha256") != file_hash(token_file) or
            not isinstance(attestation.get("expires_at_epoch"), (int, float)) or
            not run["deadline"] <= attestation["expires_at_epoch"] <= time.time() + 86400 * 7 or
            not reviewed_checks(attestation.get("evidence"), checks)):
        raise PolicyError("Operator verification is missing, expired, or bound to a different run or credential")
    if "controller_sha256" in attestation and attestation["controller_sha256"] != controller_fingerprint():
        raise PolicyError("The authorised controller source pin changed")
    return scoped_git_token(config)


def scoped_git_token(config):
    try:
        token_file = private_file(Path(config["git_credentials"]))
    except KeyError:
        raise PolicyError("Configure the existing scoped TEST Git credential file") from None
    token = token_file.read_text().strip()
    if not re.fullmatch(r"(github_pat_[A-Za-z0-9_]{25,250}|ghs_[A-Za-z0-9_]{25,250})", token):
        raise PolicyError("Use a restricted GitHub App installation token or fine-grained GitHub credential")
    return token


def evidence_authority(run, *, proposal_sha256=None):
    names = {name for name, op in run["manifest"]["operations"].items() if op["class"] == "evidence"}
    if not names:
        return
    config = run["config"]
    try:
        review = load_json(private_file(Path(config["authority"])), 32_000)
        if "daytime_evidence_queries" in run["manifest"]:
            if (run["manifest"].get("development_profile") != "daytime" or review.get("daytime_task_authority") != 1
                    or review.get("scope_sha256") != run["scope_hash"]
                    or review.get("proposal_sha256") != proposal_sha256
                    or review.get("controller_sha256") != controller_fingerprint()
                    or review.get("codex_sha256") != file_hash(Path(config["codex_binary"]))
                    or time.time() >= run["deadline"]):
                raise PolicyError("Missing exact, current operator task authority for daytime evidence")
            return
        checks = review["evidence"]
        records = checks["hosted_evidence"]
        expiry = review["expires_at_epoch"]
        if (review["scope_sha256"] != run["scope_hash"] or
                review["codex_sha256"] != file_hash(Path(config["codex_binary"])) or
                type(expiry) not in (int, float) or not math.isfinite(expiry) or
                not run["deadline"] <= expiry <= time.time() + 7 * 86400 or
                not isinstance(checks["codex_boundary"], str) or not checks["codex_boundary"].strip() or
                not isinstance(checks["included_only_account"], str) or
                not checks["included_only_account"].strip() or
                not isinstance(records, dict) or any(not isinstance(records.get(name), str) or
                                                      not records[name].strip() for name in names)):
            raise PolicyError("Missing or expired evidence capability review")
    except (KeyError, OSError, ValueError, TypeError) as exc:
        if isinstance(exc, PolicyError):
            raise
        raise PolicyError("Invalid evidence capability review") from None


class WorkspaceFetchTimeout(TimeoutError):
    """A read-only workspace fetch exhausted its bounded retries."""


class PinnedBaselineConflict(PolicyError):
    """A structurally checked local candidate needs operator review."""


class GitTransport:
    def __init__(self, home, config, token, tick, *, store=None, cache_event=lambda _: None, read_only=False):
        self.home, self.config, self.token, self.tick = home, config, token, tick
        self.store = store
        self.cache_event = cache_event
        self.read_only = read_only
        self.owner = config["test_owner"]
        self.root = Path(config["repositories_root"])

    def url(self, repo):
        return f"https://github.com/{self.owner}/{repo}.git"

    def git(self, directory, *args, remote=False, success=(0,), timeout=45, safe_finish=False,
            limit=65536, index=None, local_transfer=False,
            git_dir=None, exact=False, payload=None, truncate=False):
        env = minimal_env(self.home)
        if index is not None:
            env["GIT_INDEX_FILE"] = str(index)
        command_config = {"core.hooksPath": "/dev/null", "core.fsmonitor": "false", "credential.helper": "",
                          "core.sshCommand": "/usr/bin/false", "http.followRedirects": "false",
                          "protocol.allow": "never", "protocol.https.allow": "always",
                          "commit.gpgSign": "false", "maintenance.auto": "false", "gc.auto": "0"}
        if self.read_only:
            if (remote or local_transfer or index is not None or args[0] not in {
                    "config", "cat-file", "show-ref", "merge-base", "diff-tree", "ls-tree"}):
                raise PolicyError("Git operation is outside candidate review")
            command_config.update({"protocol.https.allow": "never", "core.attributesFile": "/dev/null"})
            env.update({"GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1",
                        "GIT_ATTR_NOSYSTEM": "1", "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"})
            if git_dir is not None:
                # Explicit object store. Ignore the checkout, including its index and attributes.
                env.update({"GIT_DIR": str(git_dir), "GIT_IMPLICIT_WORK_TREE": "0",
                            "GIT_INDEX_FILE": str(git_dir / "uk-aq-review-no-index")})
                command_config["core.bare"] = "true"
        if local_transfer:
            if remote or args[0] != "fetch":
                raise PolicyError("Local Git transfer is restricted to controller fetches")
            command_config["protocol.file.allow"] = "always"
        if remote:
            credentials = base64.b64encode(f"x-access-token:{self.token}".encode()).decode()
            command_config["http.https://github.com/.extraHeader"] = f"Authorization: Basic {credentials}"
        if self.config.get("git_author"):
            author = self.config["git_author"]
            env.update({"GIT_AUTHOR_NAME": author["name"], "GIT_AUTHOR_EMAIL": author["email"],
                        "GIT_COMMITTER_NAME": author["name"], "GIT_COMMITTER_EMAIL": author["email"]})
        env["GIT_CONFIG_COUNT"] = str(len(command_config))
        for i, (key, value) in enumerate(command_config.items()):
            env[f"GIT_CONFIG_KEY_{i}"] = key
            env[f"GIT_CONFIG_VALUE_{i}"] = value
        tick = (lambda: self.tick(safe_finish=True)) if safe_finish else self.tick
        try:
            status, output = capture(["/usr/bin/git", *args], directory, env, timeout, tick=tick,
                                     limit=limit, structured=self.read_only, payload=payload)
        except TimeoutError:
            # Report only the operation name, never the authenticated environment.
            raise TimeoutError(f"Git {args[0]} timed out after {timeout} seconds") from None
        if status not in success or (len(output) > limit and not (self.read_only and truncate)):
            # Git stderr may include a remote response or credential-bearing hook output.
            raise PolicyError(f"Git {args[0]} failed or output exceeded its limit (exit {status})")
        return output if exact else output.decode("utf-8", errors="strict").rstrip("\n")

    def api(self, path, method="GET", payload=None):
        if self.read_only:
            raise PolicyError("GitHub API is outside candidate review")
        self.tick(safe_finish=method != "GET")
        url = "https://api.github.com" + path
        req = request.Request(url, method=method,
                              data=canonical(payload).encode() if payload is not None else None,
                              headers={"Authorization": "Bearer " + self.token, "User-Agent": "uk-aq-overnight",
                                       "Accept": "application/vnd.github+json", "Content-Type": "application/json"})
        opener = request.build_opener(request.ProxyHandler({}), NoRedirect())
        try:
            with opener.open(req, timeout=10) as handle:
                data = handle.read(262145)
            if len(data) > 262144:
                raise PolicyError("GitHub response exceeded broker limit")
            return json.loads(data)
        except error.HTTPError as exc:
            raise PolicyError(f"GitHub capability request returned HTTP {exc.code}") from None

    def repository_main(self, repo, *, require_push=False, require_protection=True):
        remote = self.api(f"/repos/{self.owner}/{repo}")
        if (remote.get("full_name", "").casefold() != f"{self.owner}/{repo}".casefold()
                or remote.get("default_branch") != "main" or remote.get("archived")):
            raise PolicyError("GitHub did not confirm the expected TEST repository and main branch")
        if require_push and remote.get("permissions", {}).get("push") is not True:
            raise PolicyError("GitHub did not confirm candidate push access")
        main = self.api(f"/repos/{self.owner}/{repo}/branches/main")
        if require_protection and main.get("protected") is not True:
            raise PolicyError("GitHub does not report main as protected")
        return main.get("commit", {}).get("sha")

    def remote_refs(self, directory, repo, branch_ref, timeout=45):
        output = self.git(directory, "ls-remote", "--refs", self.url(repo), "refs/heads/main", branch_ref,
                          remote=True, timeout=timeout)
        return {ref: sha for sha, ref in (line.split("\t") for line in output.splitlines())}

    def verify_config(self, directory, repo, *, bare=False):
        gitdir = directory if bare else directory / ".git"
        if directory.is_symlink() or not gitdir.is_dir() or gitdir.is_symlink():
            raise PolicyError("Use a dedicated standard clone")
        for special in ("config", "objects", "objects/info", "objects/pack", "refs", "HEAD", "packed-refs"):
            item = gitdir / special
            if item.is_symlink():
                raise PolicyError("Alternate Git metadata is outside controller scope")
        if any((gitdir / item).exists() or (gitdir / item).is_symlink() for item in
               ("config.worktree", "objects/info/alternates", "objects/info/http-alternates",
                "info/attributes", "info/grafts", "refs/replace", "commondir", "shallow")):
            raise PolicyError("Alternate Git configuration or object stores are refused")
        # Read without includes and before running commands against this clone.
        entries = self.git(self.home, "config", "--file", str(gitdir / "config"), "--no-includes", "--null", "--list")
        known = {"core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
                 "core.ignorecase", "core.precomposeunicode", "remote.origin.url"}
        seen = {}
        for entry in entries.strip("\0").split("\0"):
            key, _, value = entry.partition("\n")
            if key not in known or key in seen:
                raise PolicyError("Unapproved configuration in dedicated Git checkout")
            seen[key] = value
        if seen.get("remote.origin.url") != self.url(repo) or seen.get("core.bare") != ("true" if bare else "false"):
            raise PolicyError("Dedicated checkout remote differs from the operator-authorised TEST repository")

    @staticmethod
    def private_git_directory(path):
        path.mkdir(mode=0o700, exist_ok=True)
        if path.is_symlink() or not path.is_dir() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid():
            raise PolicyError("Use private controller-owned TEST Git directories")
        return path

    def cache_path(self, repo):
        return self.root / "cache" / slug(self.owner) / (slug(repo) + ".git")

    @contextmanager
    def repository_cache(self, repo):
        location = self.cache_path(repo)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        for path in (self.root, self.root / "cache", location.parent):
            self.private_git_directory(path)
        with lock(location.with_suffix(".lock")):
            if not location.exists() and not location.is_symlink():
                with TemporaryDirectory(prefix="init-", dir=location.parent) as staging:
                    initial = Path(staging) / "repo.git"
                    self.private_git_directory(initial)
                    self.git(initial, "init", "--bare", "--template=", "--initial-branch=main")
                    self.git(initial, "config", "--local", "remote.origin.url", self.url(repo))
                    initial.rename(location)
            self.private_git_directory(location)
            self.verify_config(location, repo, bare=True)
            yield location

    def has_commit(self, directory, revision):
        if not REVISION.fullmatch(revision or ""):
            raise PolicyError("Expected an exact TEST Git revision")
        return self.git(directory, "cat-file", "-t", revision, success=(0, 128), timeout=10) == "commit"

    def is_ancestor(self, directory, pinned, observed):
        return self.git(directory, "merge-base", pinned, observed, success=(0, 1)) == pinned

    @staticmethod
    def cached_ref(revision):
        if not REVISION.fullmatch(revision or ""):
            raise PolicyError("Expected an exact TEST Git revision")
        return "refs/uk-aq/commits/" + revision

    def fetch_objects(self, directory, source, refspec, *, remote, attempts=1, log=lambda _: None):
        for attempt in range(1, attempts + 1):
            direction = "Remote TEST Git" if remote else "Local Git"
            log(f"{direction} object transfer attempt {attempt}/{attempts} (300-second timeout)")
            try:
                self.git(directory, "fetch", "--no-tags", "--no-write-fetch-head", "--atomic", source, refspec,
                         remote=remote, local_transfer=not remote, timeout=300)
            except TimeoutError:
                if attempt == attempts:
                    raise WorkspaceFetchTimeout("Git object transfer exhausted its timeout") from None
            else:
                return

    def record_cache(self, repo, operation, outcome, started):
        self.cache_event({"repo": repo, "operation": operation, "outcome": outcome,
                          "elapsed_ms": round((time.monotonic() - started) * 1000)})

    def cache_origin_ref(self, cache, repo, ref, revision, *, attempts=1, log=lambda _: None):
        started, outcome = time.monotonic(), "hit"
        pinned = self.cached_ref(revision)
        if not self.has_commit(cache, revision):
            outcome = "retained_reuse"
            self.reuse_retained_object(cache, repo, revision, log)
            if not self.has_commit(cache, revision):
                outcome = "remote_fetch"
                observed = "refs/uk-aq/observed/" + ref.removeprefix("refs/heads/")
                self.fetch_objects(cache, self.url(repo), f"+{ref}:{observed}",
                                   remote=True, attempts=attempts, log=log)
                if self.git(cache, "rev-parse", "--verify", observed) != revision or not self.has_commit(cache, revision):
                    raise PolicyError(f"TEST branch changed during synchronisation for {repo}. Prepare a fresh proposal")
        self.git(cache, "update-ref", pinned, revision)
        self.record_cache(repo, "main" if ref == "refs/heads/main" else "candidate_ref", outcome, started)
        return pinned

    def cache_main(self, cache, repo, revision, *, attempts=1, log=lambda _: None):
        pinned = self.cache_origin_ref(cache, repo, "refs/heads/main", revision, attempts=attempts, log=log)
        self.git(cache, "update-ref", "refs/heads/main", revision)
        return pinned

    def reuse_retained_object(self, cache, repo, revision, log):
        if self.store is None:
            return
        retained = self.store.one("""
            SELECT g.branch
            FROM experiments e JOIN tasks t ON e.run=t.run AND e.task=t.id
                 JOIN git_state g ON g.run=e.run AND g.repo=t.repo
            WHERE t.repo=? AND e.candidate=? AND e.status='retained'
            ORDER BY e.finished DESC LIMIT 1
        """, repo, revision)
        if not retained:
            return
        branch = retained["branch"]
        if not branch.startswith("overnight/"):
            return
        parent = self.root / "clones" / repo
        checkout = parent / slug(branch.removeprefix("overnight/"))
        if not checkout.is_dir() or parent.is_symlink() or parent.parent.is_symlink():
            return
        try:
            self.verify_config(checkout, repo)
            if self.has_commit(checkout, revision):
                self.fetch_objects(cache, str(checkout), f"{revision}:{self.cached_ref(revision)}",
                                   remote=False, log=log)
        except (OSError, PolicyError, WorkspaceFetchTimeout):
            # The historical checkout is optional. The already verified TEST ref is the fallback.
            log(f"{repo}: could not reuse the retained object for the exact TEST revision")

    def cache_reviewed_commit(self, cache, repo, revision, *, log=lambda _: None):
        started, outcome = time.monotonic(), "hit"
        pinned = self.cached_ref(revision)
        if not self.has_commit(cache, revision):
            outcome = "remote_fetch"
            self.fetch_objects(cache, self.url(repo), f"{revision}:{pinned}", remote=True, log=log)
        if not self.has_commit(cache, revision):
            raise PolicyError(f"The exact reviewed TEST revision is unavailable for {repo}")
        self.git(cache, "update-ref", pinned, revision)
        self.record_cache(repo, "reviewed_commit", outcome, started)

    def verify_agents(self, directory, repo, revision, spec):
        pins = {"AGENTS.md": spec["agents_sha256"], **spec.get("agents_files", {})}
        # Include ancestor instructions of exact file scopes and nested instructions
        # inside declared directory scopes, plus a possible root override.
        names = {"AGENTS.md", "AGENTS.override.md"}
        if spec.get("source_mode") == "repository":
            target_paths = []
        else:
            for prefix in spec["read"] + spec["write"]:
                path = relative(prefix)
                names.update((parent / filename).as_posix() for parent in path.parents
                             for filename in ("AGENTS.md", "AGENTS.override.md"))
            target_paths = sorted(names | set(spec["read"] + spec["write"]))
        entries = self.git(directory, "--literal-pathspecs", "ls-tree", "-r", "--name-only", "-z", revision,
                           "--", *target_paths, limit=1_000_000).split("\0")
        found = {name for name in entries if Path(name).name.casefold() in {"agents.md", "agents.override.md"}}
        if "AGENTS.md" not in found or not found <= pins.keys():
            raise PolicyError("Applicable instructions include an unreviewed or missing AGENTS.md/override")
        instructions = ""
        for name in sorted(found):
            code, raw = capture(["/usr/bin/git", "cat-file", "blob", f"{revision}:{name}"], directory,
                                minimal_env(self.home), 15, tick=self.tick, limit=65536)
            if code or len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != pins[name]:
                raise PolicyError(f"Applicable instructions differ from the operator-reviewed {name}")
            if name == "AGENTS.md":
                instructions = raw.decode("utf-8")
        opted_in = AUTHORITY_MARKER in instructions.splitlines()
        legacy = repo == "uk-aq-ops" and pins["AGENTS.md"] == OPS_LEGACY_RULE
        if not (opted_in or legacy):
            raise PolicyError("Repository instructions lack the explicit Overnight Development contract opt-in")


class Git(GitTransport):
    def __init__(self, store, run, tick, log=lambda _: None):
        def cache_event(event):
            try:
                store.event(run["id"], "git_cache_timing", canonical(event))
            except sqlite3.Error:
                log("Unable to persist Git cache timing diagnostic")

        super().__init__(store.root / run["id"], run["config"], require_authority(run), tick, store=store,
                         cache_event=cache_event)
        self.run, self.log = run, log
        self.allow_advance = allows_baseline_advance(run["manifest"])
        self.run_id = run["id"]
        self.clone_root = self.root / "clones"

    def docs(self, name):
        path = relative(name)
        if not path.parts or path.parts[0] not in {"system_docs", "plans"} or path.suffix.lower() != ".md":
            raise PolicyError("Only pinned System Docs Markdown is available")
        repo = self.config["docs_repo"]
        directory = Path(self.config["docs_checkout"])
        revision = self.run["manifest"]["docs_revision"]
        if directory == self.cache_path(repo):
            with self.repository_cache(repo) as cache:
                if not self.has_commit(cache, revision):
                    main = self.repository_main(repo, require_protection=False)
                    self.cache_main(cache, repo, main, attempts=2, log=self.log)
                    self.cache_reviewed_commit(cache, repo, revision, log=self.log)
                data = self.git(cache, "show", f"{revision}:{path}", exact=True)
        else:
            if not directory.is_dir() or not (directory / ".git").is_dir():
                raise PolicyError("Authoritative System Docs checkout is unavailable")
            remote = self.git(directory, "config", "--local", "--no-includes", "--get", "remote.origin.url")
            if remote != self.url(repo):
                raise PolicyError("Authoritative System Docs checkout has an unexpected origin")
            data = self.git(directory, "show", f"{revision}:{path}", exact=True)
        from overnight_policy import content_digest
        expected = self.run["manifest"].get("docs_authority", {}).get("files", {}).get(name)
        if expected is not None and content_digest(data) != expected:
            raise PolicyError("Pinned overnight System Docs content differs from its recorded authority")
        return {"path": name, "revision": revision, "text": redact(data.decode("utf-8").rstrip("\n"))}

    def prepare(self, repo):
        started = time.monotonic()
        spec = self.run["manifest"]["repos"].get(repo)
        if not spec or repo.casefold() == self.config["docs_repo"].casefold():
            raise PolicyError("Repository is outside this run's authorised workspace scope")
        branch = spec["branch"]
        branch_ref = "refs/heads/" + branch
        self.clone_root.mkdir(mode=0o700, exist_ok=True)
        if self.clone_root.is_symlink() or self.clone_root.stat().st_mode & 0o077:
            raise PolicyError("The dedicated clone directory must be private")
        parent = self.clone_root / repo
        parent.mkdir(mode=0o700, exist_ok=True)
        if parent.is_symlink() or parent.stat().st_mode & 0o077:
            raise PolicyError("The dedicated project clone parent must be private")
        directory = parent / branch.split("/")[1]
        row = self.store.one("SELECT * FROM git_state WHERE run=? AND repo=?", self.run_id, repo)
        pending_elsewhere = self.store.one("SELECT j.id FROM git_journal j JOIN git_state g "
                                          "ON g.run=j.run AND g.repo=j.repo WHERE j.repo=? AND g.branch=? "
                                          "AND j.state='pending' AND j.run<>?", repo, branch, self.run_id)
        if pending_elsewhere:
            raise PolicyError("An earlier run has an unresolved Git journal for this branch")
        if not directory.exists():
            if directory.is_symlink() or row:
                raise PolicyError("Dedicated clone is missing or is an unexpected link")
            directory.mkdir(mode=0o700)
            self.git(directory, "init", "--template=", "--initial-branch=main")
            self.git(directory, "config", "--local", "remote.origin.url", self.url(repo))
        self.verify_config(directory, repo)
        pinned = spec.get("baseline_revision")
        require_push = bool(pinned and "push" in spec["git"])
        if row:
            self.repository_main(repo, require_push=require_push)
            if self.git(directory, "symbolic-ref", "HEAD") != branch_ref:
                raise PolicyError("Dedicated checkout is no longer on its authorised branch")
            self.verify_agents(directory, repo, row["head"], spec)
            self.record_cache(repo, "workspace", "workspace_reuse", started)
            return directory
        if self.git(directory, "status", "--porcelain=v1", "--untracked-files=all"):
            raise PolicyError("Dedicated clone has existing changes requiring operator review")
        remote_main = "refs/remotes/origin/main"
        remote_branch = "refs/remotes/origin/" + branch
        with self.repository_cache(repo) as cache:
            current = self.repository_main(repo, require_push=require_push)
            refs = self.remote_refs(directory, repo, branch_ref)
            main = refs.get("refs/heads/main", "")
            if not REVISION.fullmatch(main):
                raise PolicyError("Could not establish a TEST main baseline")
            if pinned and (current != main or branch_ref in refs or (not self.allow_advance and main != pinned)):
                raise PolicyError("The reviewed TEST main or unused candidate branch changed before checkout")
            remote_head = refs.get(branch_ref)
            cache_ref = self.cache_main(cache, repo, main, attempts=2, log=self.log)
            baseline = pinned or main
            if baseline != main:
                self.cache_reviewed_commit(cache, repo, baseline, log=self.log)
                if not self.is_ancestor(cache, baseline, main):
                    raise PolicyError("The reviewed development baseline is outside TEST main ancestry")
                cache_ref = self.cached_ref(baseline)
            checked_refs = [(cache_ref, remote_main, baseline)]
            self.verify_agents(cache, repo, baseline, spec)
            if remote_head is not None:
                cache_ref = self.cache_origin_ref(cache, repo, branch_ref, remote_head, attempts=2, log=self.log)
                self.verify_agents(cache, repo, remote_head, spec)
                checked_refs.append((cache_ref, remote_branch, remote_head))
            for cache_ref, destination, revision in checked_refs:
                transfer_started, outcome = time.monotonic(), "workspace_hit"
                if self.has_commit(directory, revision):
                    self.git(directory, "update-ref", destination, revision)
                else:
                    outcome = "local_transfer"
                    self.fetch_objects(directory, str(cache), f"+{cache_ref}:{destination}", remote=False,
                                       attempts=2, log=self.log)
                if self.git(directory, "rev-parse", "--verify", destination) != revision:
                    raise PolicyError("Workspace copy differs from the authorised TEST revision")
                self.record_cache(repo, "workspace_objects", outcome, transfer_started)
        main_revision = baseline
        head = remote_head or main_revision
        self.store.event(self.run_id, "git_cache",
                         f"{repo}: workspace baseline {main_revision}; observed TEST main {main}")
        self.verify_agents(directory, repo, main_revision, spec)
        self.verify_agents(directory, repo, head, spec)
        base = self.git(directory, "merge-base", main_revision, head) if branch_ref in refs else main_revision
        if not REVISION.fullmatch(base):
            raise PolicyError("Could not establish the overnight branch baseline")
        existing = self.git(directory, "for-each-ref", "--format=%(objectname)", branch_ref)
        if existing and existing != head:
            raise PolicyError("Existing overnight branch differs from authoritative remote state")
        if existing:
            self.git(directory, "switch", branch)
        else:
            self.git(directory, "switch", "--create", branch, head)
        self.store.update("INSERT INTO git_state (run,repo,branch,baseline,head,pushed) VALUES (?,?,?,?,?,?)",
                          self.run_id, repo, branch, base, head, head if branch_ref in refs else None)
        return directory

    def cache_retained(self, workspace, revision):
        repo = workspace.task["repo"]
        spec = self.run["manifest"]["repos"][repo]
        self.verify_config(workspace.path, repo)
        branch = "refs/heads/" + spec["branch"]
        if self.git(workspace.path, "rev-parse", "--verify", branch) != revision:
            raise PolicyError("Retained history differs from the authorised branch head")
        with self.repository_cache(repo) as cache:
            pinned = self.cached_ref(revision)
            if not self.has_commit(cache, revision):
                self.fetch_objects(cache, str(workspace.path), f"{revision}:{pinned}", remote=False, log=self.log)
            if not self.has_commit(cache, revision):
                raise PolicyError("Retained candidate copy could not be verified")
            retained = f"refs/uk-aq/retained/{slug(self.run_id)}/{revision}"
            self.git(cache, "update-ref", retained, revision)
        self.store.event(self.run_id, "git_cache", f"{repo}: retained exact candidate {revision} in the local cache")

    def state(self, repo):
        return self.store.one("SELECT * FROM git_state WHERE run=? AND repo=?", self.run_id, repo)

    def tree_changes(self, workspace, before, after):
        output = self.git(workspace.path, "diff-tree", "--no-commit-id", "--no-renames",
                          "-r", "-z", "--name-only", before, after)
        return set(filter(None, output.split("\0")))

    def verify_tree(self, workspace, baseline, tree, changes):
        if workspace.task["repo"] == "uk-aq-ops" and self.git(
                workspace.path, "--literal-pathspecs", "ls-tree", "-z", tree, "--",
                "local/overnight_development/overnight-allowance.toml"):
            raise PolicyError("Operator allowance settings cannot enter a delegated candidate")
        actual = self.tree_changes(workspace, baseline, tree)
        if actual != set(changes):
            raise PolicyError(f"Candidate tree differs: missing {sorted(set(changes) - actual)}, "
                              f"unexpected {sorted(actual - set(changes))}")
        for name in changes:
            path = workspace.target(name)
            entry = self.git(workspace.path, "--literal-pathspecs", "ls-tree", "-z", tree, "--", name)
            if not path.exists():
                if entry:
                    raise PolicyError(f"Candidate tree retained the deleted file {name}")
                continue
            blob = self.git(workspace.path, "hash-object", "--no-filters", "--", name)
            mode = "100755" if path.stat().st_mode & 0o100 else "100644"
            if entry != f"{mode} blob {blob}\t{name}\0":
                raise PolicyError(f"Candidate tree content or executable mode mismatch: {name}")

    def verify_input_tree(self, workspace, tree, *, changing=()):
        inputs = list(workspace.inputs(workspace.spec["read"] + workspace.spec["write"]))
        paths = sorted(name for name, _, _ in inputs)
        if not paths:
            return
        output = "".join(self.git(workspace.path, "--literal-pathspecs", "ls-tree", "-r", "-z", tree,
                                  "--", *paths[offset:offset + 40], limit=1_000_000)
                         for offset in range(0, len(paths), 40))
        entries = dict((path, metadata) for item in output.split("\0") if item
                       for metadata, path in [item.split("\t", 1)])
        for name, data, mode in inputs:
            if name in changing:
                continue
            if name not in entries:
                raise PolicyError(f"Structural input is absent from the candidate Git tree: {name}")
            header = f"blob {len(data)}\0".encode()
            blob = hashlib.sha1(header + data, usedforsecurity=False).hexdigest()
            expected = "100755" if mode & 0o100 else "100644"
            if entries[name] != f"{expected} blob {blob}":
                raise PolicyError(f"Structural input bytes or executable mode differ from the Git tree: {name}")

    def record_candidate(self, workspace, revision, journal=None):
        experiment = self.store.one("SELECT structural FROM experiments WHERE run=? AND task=? AND number=?",
                                    *workspace.identity)
        checks = json.loads(experiment["structural"] or "{}")
        digest, inputs = workspace.candidate_hash(), workspace.validation_digest()
        for check in checks.values():
            if check["candidate_digest"] == digest and check.get("input_digest") == inputs:
                check["revision"] = revision
            else:
                check.pop("revision", None)
        with self.store.tx():
            self.store.update("UPDATE git_state SET head=? WHERE run=? AND repo=?", revision, self.run_id,
                              workspace.task["repo"])
            self.store.update("UPDATE experiments SET candidate=?,structural=? WHERE run=? AND task=? AND number=?",
                              revision, canonical(checks), *workspace.identity)
            if journal:
                self.confirm(journal, "Exact parent, tree, index and commit verified")

    def pending_candidate(self, workspace):
        return self.store.one("SELECT * FROM git_journal WHERE run=? AND repo=? AND task=? AND action='commit_local' "
                              "AND state='pending'", self.run_id, workspace.task["repo"], workspace.task["id"])

    def recover_candidate(self, workspace, journal):
        evidence = json.loads(journal["evidence"])
        revision, parent, tree = journal["revision"], evidence["parent"], evidence["tree"]
        if evidence["experiment"] != workspace.identity[2] or workspace.validation_digest() != evidence["inputs"]:
            raise PolicyError("Pending local candidate no longer matches the verified workspace")
        self.verify_tree(workspace, parent, tree, workspace.changes())
        self.verify_input_tree(workspace, tree)
        provenance = self.git(workspace.path, "show", "-s", "--format=%P%n%T", revision)
        if provenance.splitlines() != [parent, tree]:
            raise PolicyError("Candidate commit differs from its journalled parent or tree")
        head = self.git(workspace.path, "rev-parse", "HEAD")
        index_tree = self.git(workspace.path, "write-tree")
        old_tree = self.git(workspace.path, "rev-parse", parent + "^{tree}")
        if head not in {parent, revision} or index_tree not in {old_tree, tree}:
            raise PolicyError("An unrelated HEAD or staged index blocks local commit recovery")
        if head == parent:
            self.tick()
            self.git(workspace.path, "update-ref", "HEAD", revision, parent, safe_finish=True)
        if index_tree != tree:
            self.git(workspace.path, "read-tree", revision, safe_finish=True)
        self.record_candidate(workspace, revision, journal["id"])
        return revision

    def verify_candidate(self, workspace, experiment):
        revision = experiment["candidate"]
        actual = self.git(workspace.path, "rev-parse", "HEAD")
        if actual != revision or actual != self.state(workspace.task["repo"])["head"]:
            raise PolicyError("The validated candidate is no longer the branch head")
        if self.git(workspace.path, "status", "--porcelain=v1", "--untracked-files=all"):
            raise PolicyError("Candidate checkout has unrelated or uncommitted changes")
        self.verify_tree(workspace, experiment["baseline"], revision, workspace.changes())
        self.verify_input_tree(workspace, revision)
        return revision

    def commit(self, workspace, summary):
        repo = workspace.task["repo"]
        row = self.state(repo)
        changes = set(workspace.changes())
        actual = self.git(workspace.path, "rev-parse", "HEAD")
        if actual != row["head"]:
            raise PolicyError("Unknown local commit outcome; inspect the clone before retrying")
        modified = set(filter(None, self.git(workspace.path, "diff", "--no-renames", "--name-only", "-z", "HEAD").split("\0")))
        untracked = set(filter(None, self.git(workspace.path, "ls-files", "--others", "--exclude-standard", "-z").split("\0")))
        unexpected = (modified | untracked) - changes
        if unexpected or self.git(workspace.path, "diff", "--cached", "--name-only"):
            raise PolicyError(f"Dedicated clone has staged or unrelated changes: {sorted(unexpected)}")
        for name in sorted(changes - (modified | untracked)):
            if self.git(workspace.path, "check-ignore", "-v", "--", name, success=(0, 1)):
                raise PolicyError(f"Git ignores intended candidate path {name}; choose a tracked path or request review")
            raise PolicyError(f"Intended candidate change is missing from Git: {name}")
        self.verify_input_tree(workspace, actual, changing=changes)
        if not changes:
            self.record_candidate(workspace, actual)
            return actual
        if "commit" not in workspace.spec["git"]:
            raise PolicyError("Candidate commits are outside run authority")
        for name in sorted(changes):
            if workspace.target(name).is_file():
                raw = self.git(workspace.path, "hash-object", "--no-filters", "--", name)
                filtered = self.git(workspace.path, "hash-object", f"--path={name}", "--", name)
                if raw != filtered:
                    raise PolicyError(f"Git attributes would change the checked bytes of {name}")
        with TemporaryDirectory(prefix="stage-", dir=self.home) as stage:
            index = Path(stage) / "index"
            self.git(workspace.path, "read-tree", actual, index=index)
            self.git(workspace.path, "--literal-pathspecs", "add", "-A", "--", *sorted(changes), index=index)
            tree = self.git(workspace.path, "write-tree", index=index)
            self.verify_tree(workspace, actual, tree, changes)
            self.verify_input_tree(workspace, tree)
        candidate = self.git(workspace.path, "commit-tree", tree, "-p", actual, "-m",
                             "Overnight candidate: " + clean(summary, 160).replace("\n", " "))
        evidence = canonical({"parent": actual, "tree": tree, "experiment": workspace.identity[2],
                              "inputs": workspace.validation_digest()})
        ident = self.journal(workspace, "commit_local", candidate, evidence=evidence)
        return self.recover_candidate(workspace, {"id": ident, "revision": candidate, "evidence": evidence})

    def pending_revert(self, workspace, experiment):
        return self.store.one("SELECT id FROM git_journal WHERE run=? AND repo=? AND task=? AND action='revert' "
                              "AND revision=? AND state='pending'", self.run_id, workspace.task["repo"],
                              workspace.task["id"], experiment["candidate"])

    def reverse(self, workspace, experiment):
        repo = workspace.task["repo"]
        candidate = experiment["candidate"]
        state = self.state(repo)
        if "revert" not in workspace.spec["git"] or state["head"] != candidate:
            raise PolicyError("Candidate reversal is outside authority or the branch moved")
        actual = self.git(workspace.path, "rev-parse", "HEAD")
        pending = self.pending_revert(workspace, experiment)
        if actual != candidate and not pending:
            raise PolicyError("Unknown change at the candidate branch head")
        if self.git(workspace.path, "status", "--porcelain=v1", "--untracked-files=all"):
            raise PolicyError("Candidate reversal requires a clean checkout")
        if actual == candidate:
            ident = pending["id"] if pending else self.journal(workspace, "revert", candidate)
            self.tick()
            self.git(workspace.path, "revert", "--no-edit", candidate, safe_finish=True)
            actual = self.git(workspace.path, "rev-parse", "HEAD", safe_finish=True)
        else:
            ident = pending["id"]
        parent = self.git(workspace.path, "rev-parse", actual + "^", safe_finish=True)
        actual_tree = self.git(workspace.path, "rev-parse", actual + "^{tree}", safe_finish=True)
        original_tree = self.git(workspace.path, "rev-parse", experiment["baseline"] + "^{tree}", safe_finish=True)
        if parent != candidate or actual_tree != original_tree:
            raise PolicyError("Candidate reversal could not be verified against its parent and original tree")
        return actual, ident, state["pushed"] == candidate

    def require_strict_baseline(self, workspace):
        pinned = workspace.spec.get("baseline_revision")
        if not pinned or self.allow_advance:
            return
        repo = workspace.task["repo"]
        main = self.repository_main(repo, require_push="push" in workspace.spec["git"])
        if main != pinned:
            self.store.event(self.run_id, "git_divergence", f"{repo}: pinned {pinned}; observed TEST main {main}")
            raise PinnedBaselineConflict("TEST main moved outside the strict proposal baseline")

    def assess_pinned_baseline(self, workspace):
        if not self.allow_advance:
            self.require_strict_baseline(workspace)
            return
        repo = workspace.task["repo"]
        spec = self.run["manifest"]["repos"][repo]
        pinned = spec["baseline_revision"]
        with self.repository_cache(repo) as cache:
            main = self.repository_main(repo)
            self.cache_main(cache, repo, main, attempts=2, log=self.log)
            self.store.event(self.run_id, "git_divergence", f"{repo}: pinned {pinned}; observed TEST main {main}")
            if main == pinned:
                return
            if not self.is_ancestor(cache, pinned, main):
                raise PinnedBaselineConflict("The pinned revision is outside current TEST main ancestry")
            try:
                self.verify_agents(cache, repo, main, spec)
            except PolicyError:
                raise PinnedBaselineConflict("Current TEST main has unreviewed repository instructions") from None
            paths = sorted(set(spec["read"] + spec["write"]))
            conflicts = self.git(cache, "--literal-pathspecs", "diff", "--no-renames", "--name-only", "-z",
                                 pinned, main, "--", *paths, limit=1_000_000)
            if conflicts:
                detail = clean(", ".join(path for path in conflicts.split("\0") if path), 400)
                raise PinnedBaselineConflict(f"TEST main changed within reviewed source scope ({detail})")

    def candidate(self, workspace, summary):
        experiment = self.store.one("SELECT * FROM experiments WHERE run=? AND task=? AND number=?", *workspace.identity)
        if experiment["candidate"]:
            revision = self.verify_candidate(workspace, experiment)
            self.record_candidate(workspace, revision)
            return revision
        pending = self.pending_candidate(workspace)
        return self.recover_candidate(workspace, pending) if pending else self.commit(workspace, summary)

    def publish_reversal(self, workspace, journal):
        revision = journal["revision"]
        if "push" not in workspace.spec["git"]:
            raise PolicyError("Exact reversal publication requires push authority")
        if (self.state(workspace.task["repo"])["head"] != revision or
                self.git(workspace.path, "rev-parse", "HEAD") != revision):
            raise PolicyError("Reversal publication requires the exact journalled checkout head")
        self.publish(workspace, revision, update_pr=False)
        self.confirm(journal["id"], "Remote branch confirmed at the exact reversal commit")

    def publish(self, workspace, revision, *, update_pr=True):
        repo = workspace.task["repo"]
        allowed = workspace.spec["git"]
        row = self.state(repo)
        branch = row["branch"]
        ref = "refs/heads/" + branch
        if "push" not in allowed:
            return
        self.tick()
        self.verify_config(workspace.path, repo)
        if update_pr:
            self.require_strict_baseline(workspace)
        remote_head = self.git(workspace.path, "ls-remote", "--refs", self.url(repo), ref, remote=True)
        current = remote_head.split("\t", 1)[0] if remote_head else None
        self.store.update("UPDATE git_journal SET state='confirmed',resolved=?,evidence=? "
                          "WHERE run=? AND repo=? AND action='push' AND revision=? AND state='pending'",
                          time.time(), "ls-remote observed exact branch revision", self.run_id, repo, current)
        if current not in (row["pushed"], revision):
            raise PolicyError("Remote overnight branch moved independently")
        if current != revision:
            pending = self.store.one("SELECT id FROM git_journal WHERE run=? AND repo=? AND action='push' AND state='pending'",
                                     self.run_id, repo)
            if pending:
                raise PolicyError("A prior push has an unresolved outcome; inspect the remote branch before retrying")
            ident = self.journal(workspace, "push", revision)
            self.git(workspace.path, "push", "--no-verify", self.url(repo),
                     f"{revision}:{ref}", remote=True, safe_finish=True)
            confirmed = self.git(workspace.path, "ls-remote", "--refs", self.url(repo), ref, remote=True, safe_finish=True)
            if confirmed.partition("\t")[0] != revision:
                raise PolicyError("Push outcome is uncertain")
            self.confirm(ident, "ls-remote confirmed exact branch revision")
        self.store.update("UPDATE git_state SET pushed=? WHERE run=? AND repo=?", revision, self.run_id, repo)
        if not update_pr or "pr" not in allowed:
            return
        self.tick()
        endpoint = f"/repos/{self.owner}/{repo}/pulls"
        query = parse.urlencode({"head": f"{self.owner}:{branch}", "base": "main", "state": "open"})
        matches = self.api(f"{endpoint}?{query}")
        if not isinstance(matches, list) or len(matches) > 1:
            raise PolicyError("Existing overnight pull request is ambiguous")
        if matches:
            pr = matches[0]
            if row["pr"] not in (None, pr["number"]):
                raise PolicyError("Existing overnight pull request changed independently")
        else:
            if row["pr"] is not None or self.store.one("SELECT 1 FROM git_journal WHERE run=? AND repo=? "
                                                      "AND action='pr' AND state='pending'", self.run_id, repo):
                raise PolicyError("Previous pull request is closed or its creation requires reconciliation")
            ident = self.journal(workspace, "pr", revision)
            pr = self.api(endpoint, "POST", {"head": branch, "base": "main", "draft": True,
                                             "title": f"Overnight development ({branch})",
                                             "body": "Controller-managed TEST candidate. Operational acceptance requires the run evidence and operator review."})
            self.confirm(ident, "GitHub returned the draft pull request")
        if (pr["head"]["ref"] != branch or pr["head"]["repo"]["full_name"].casefold() != f"{self.owner}/{repo}".casefold()
                or pr["base"]["ref"] != "main" or not pr.get("draft")):
            raise PolicyError("Pull request is outside the authorised draft branch workflow")
        url = f'https://github.com/{self.owner}/{repo}/pull/{int(pr["number"])}'
        self.store.update("UPDATE git_state SET pr=?,pr_url=? WHERE run=? AND repo=?",
                          pr["number"], url, self.run_id, repo)
        self.store.update("UPDATE git_journal SET state='confirmed',resolved=?,evidence=? "
                          "WHERE run=? AND repo=? AND action='pr' AND state='pending'",
                          time.time(), url, self.run_id, repo)

    def journal(self, workspace, action, revision, *, evidence=None):
        self.tick()
        ident = uuid4().hex
        with self.store.tx():
            self.store.assert_open(self.run_id)
            self.store.update("INSERT INTO git_journal (id,run,repo,task,action,revision,state,started,evidence) VALUES (?,?,?,?,?,?,?,?,?)",
                              ident, self.run_id, workspace.task["repo"], workspace.task["id"], action, revision,
                              "pending", time.time(), evidence)
        return ident

    def confirm(self, ident, evidence):
        self.store.update("UPDATE git_journal SET state='confirmed',resolved=?,evidence=? WHERE id=?",
                          time.time(), evidence, ident)


def verify_receipt_revision(op_class, candidate, restores, previous, receipt):
    status = receipt["status"]
    if status == "needs_rollback" and op_class not in {"deploy", "validate"}:
        raise PolicyError("Only deployment or validation may declare a rollback incident")
    if status == "rejected" or op_class == "inspect":
        return
    expected = restores if op_class == "rollback" else candidate
    if not expected or receipt["revision"] != expected:
        raise PolicyError(f"{op_class} receipt revision does not match {expected}")
    if op_class in {"deploy", "rollback"} and (not receipt["previous_revision"] or
                                                receipt["previous_revision"] == expected or
                                                previous is not None and receipt["previous_revision"] != previous):
        raise PolicyError("Deployment receipt lacks matching previous revision evidence")


def bounded_problem(value):
    return clean(value, 280) if isinstance(value, str) and value else "Provider rejected the evidence read"


class Operations:
    def __init__(self, store, run, tick):
        self.store, self.run, self.tick = store, run, tick

    def candidate_has_impact(self, revision):
        if self.store.one("SELECT 1 FROM operations WHERE candidate=? AND class NOT IN ('inspect','evidence') "
                          "AND status IN ('pending','unknown','needs_rollback')", revision):
            return True
        if self.store.one("SELECT 1 FROM deployed WHERE revision=?", revision):
            return True
        # A historical deployment is harmless only once independently superseded
        # or marked rolled_back by a confirmed restoration.
        return self.store.one("SELECT 1 FROM operations o LEFT JOIN deployed d USING(resource) "
                              "WHERE o.candidate=? AND o.class='deploy' AND o.status='confirmed' "
                              "AND (d.last_known IS NOT 1 OR d.revision IS NULL)", revision) is not None

    def execute(self, workspace, name, revision):
        spec = self.run["manifest"]["operations"].get(name)
        if (not spec or spec["repo"] != workspace.task["repo"] or spec["class"] == "evidence"
                or not REVISION.fullmatch(revision)):
            raise PolicyError("Operation or candidate is outside run authority")
        adapter = Path(spec["adapter"])
        if adapter.is_symlink() or file_hash(adapter) != spec["sha256"]:
            raise PolicyError("Operation adapter differs from the operator-authorised executable")
        op_class = spec["class"]
        resource = spec["resource"]
        if self.store.one("SELECT 1 FROM operations WHERE target=? AND resource<>? AND class!='evidence' LIMIT 1", spec["target"], resource):
            raise PolicyError("This target already has a different recorded resource identity")
        current = self.store.one("SELECT * FROM deployed WHERE resource=?", resource)
        prior = current["revision"] if current and current["last_known"] else None
        if current and current["target"] != spec["target"]:
            raise PolicyError("Shared resource identity has a different target")
        if op_class == "deploy" and prior == revision:
            raise PolicyError("This exact revision is already deployed; use its validation capability")
        pending = self.store.one("SELECT id,candidate,previous,status FROM operations WHERE resource=? AND class NOT IN ('inspect','evidence') "
                                 "AND status IN ('pending','unknown','needs_rollback') ORDER BY started DESC", resource)
        if pending and op_class not in {"inspect", "rollback"}:
            raise PolicyError("An earlier operation has an unresolved outcome for this resource")
        if op_class == "rollback":
            pending = self.store.one("SELECT id,candidate,previous,status FROM operations WHERE resource=? AND class='deploy' "
                                     "AND status='needs_rollback' ORDER BY started DESC", resource)
            if pending is None and spec["scope"].get("restore_confirmed_candidate") is True:
                pending = self.store.one("SELECT id,candidate,previous,status FROM operations WHERE resource=? "
                                         "AND run=? AND task=? AND experiment=? AND class='deploy' AND status='confirmed' "
                                         "ORDER BY started DESC", resource, *workspace.identity)
            if (not pending or not pending["previous"] or pending["previous"] == pending["candidate"]
                    or prior != pending["candidate"] or revision != pending["candidate"] or
                    self.store.one("SELECT 1 FROM operations WHERE resource=? AND class NOT IN ('inspect','evidence') AND status IN ('pending','unknown')", resource)):
                raise PolicyError("Rollback requires a journalled incident or authorised experiment restoration, "
                                  "the known serving candidate and no unknown outcome")
        ident = uuid4().hex
        expiry = self.run["deadline"]
        self.tick()
        with self.store.tx():
            self.store.assert_open(self.run["id"])
            if self.store.one("SELECT count(*) AS total FROM operations WHERE run=? AND name=?", self.run["id"], name)["total"] >= spec["max_calls"]:
                raise PolicyError("Operation call budget is exhausted")
            self.store.update("INSERT INTO operations "
                              "(id,run,task,experiment,name,class,target,resource,candidate,previous,started,status,rollback,"
                              "restores_revision,incident) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                              ident, *workspace.identity, name, op_class, spec["target"], resource, revision, prior,
                              time.time(), "pending", spec["rollback"], pending["previous"] if op_class == "rollback" else None,
                              pending["id"] if op_class == "rollback" else None)
        scope = {"operation_id": ident, "run": self.run["id"], "task": workspace.task["id"], "class": op_class,
                 "repository": self.run["config"]["test_owner"] + "/" + workspace.task["repo"],
                 "candidate_revision": revision, "target": spec["target"], "resource": resource,
                 "previously_observed_revision": prior, "scope": spec["scope"], "run_deadline_epoch": expiry,
                 "rollback_to": pending["previous"] if pending and op_class == "rollback" else None}
        if op_class == "deploy":
            scope["candidate_branch"] = workspace.spec.get("branch")
        home = self.store.root / self.run["id"]
        try:
            # The adapter is trusted and credentialed. It never receives a local candidate
            # directory or model-controlled shell string. It owns the domain lock and CAS.
            code, output = capture([str(adapter)], home, minimal_env(home), spec["timeout"],
                                   payload=canonical(scope).encode() + b"\n",
                                   tick=lambda: self.tick(safe_finish=True), limit=32768, structured=True)
            if code or len(output) > 32768:
                raise PolicyError(f"Adapter outcome unconfirmed (exit {code})")
            receipt = json.loads(output)
            keys(receipt, ("operation_id", "target", "status", "revision", "previous_revision", "evidence"),
                 ("provider_id", "accepted", "metrics"))
            if (receipt["operation_id"] != ident or receipt["target"] != spec["target"]
                    or receipt["status"] not in {"confirmed", "rejected", "needs_rollback"}
                    or any(sha is not None and not REVISION.fullmatch(sha)
                           for sha in (receipt["revision"], receipt["previous_revision"]))):
                raise PolicyError("Adapter receipt does not match the authorised operation")
            verify_receipt_revision(op_class, revision, scope["rollback_to"], prior, receipt)
            if not isinstance(receipt["evidence"], str) or not receipt["evidence"].strip():
                raise PolicyError("Adapter must return provider or domain evidence")
            if "accepted" in receipt and (type(receipt["accepted"]) is not bool or op_class != "validate"):
                raise PolicyError("Operational acceptance belongs to a validation adapter")
            accepted = (op_class == "validate" and receipt["status"] == "confirmed" and
                        receipt.get("accepted") is True and receipt["revision"] == revision)
            safe_receipt = {"evidence": clean(receipt["evidence"], 1000),
                            "provider_id": clean(receipt.get("provider_id", ""), 300),
                            "revision": receipt["revision"], "accepted": accepted}
            if receipt.get("metrics"):
                safe_receipt["metrics"] = clean(canonical(receipt["metrics"]), 1500)
            with self.store.tx():
                result_status = receipt["status"]
                if op_class == "validate" and result_status == "needs_rollback":
                    if receipt["revision"] != revision or prior != revision:
                        raise PolicyError("Rollback request does not match the verified deployment")
                    deployment = self.store.one("SELECT id,previous FROM operations WHERE resource=? AND candidate=? "
                                                "AND class='deploy' AND status='confirmed' ORDER BY started DESC",
                                                resource, revision)
                    if deployment and deployment["previous"] and deployment["previous"] != revision:
                        self.store.update("UPDATE operations SET status='needs_rollback' WHERE id=?", deployment["id"])
                        result_status = "rejected"
                    else:
                        raise PolicyError("Validation identified a rollback need without a confirmed deployment baseline")
                if op_class in {"deploy", "rollback", "inspect"} and receipt["status"] != "rejected" and receipt["revision"]:
                    self.set_deployed(spec, receipt["revision"], ident, 1)
                self.store.update("UPDATE operations SET status=?,previous=?,finished=?,evidence=? WHERE id=?",
                                  result_status, receipt["previous_revision"] or prior, time.time(),
                                  canonical(safe_receipt), ident)
                if op_class == "rollback" and receipt["status"] == "confirmed":
                    self.store.update("UPDATE operations SET status='rolled_back' WHERE id=?", pending["id"])
            return {"id": ident, "status": result_status, "disposition": receipt["status"], **safe_receipt}
        except (ValueError, OSError, RuntimeError, TypeError, TimeoutError) as exc:
            with self.store.tx():
                self.store.update("UPDATE operations SET status='unknown',finished=?,evidence=? WHERE id=?",
                                  time.time(), canonical({"problem": clean(str(exc), 300) if isinstance(exc, PolicyError)
                                                         else type(exc).__name__}), ident)
                if op_class in {"deploy", "rollback"}:
                    self.set_deployed(spec, prior, ident, 0)
            raise PolicyError(f"Remote operation {ident} outcome is uncertain; establish domain state before retrying") from None

    def evidence(self, workspace, name, raw_query):
        spec = self.run["manifest"]["operations"].get(name)
        task = json.loads(workspace.task["spec"])
        if (not spec or spec["repo"] != workspace.task["repo"] or spec["class"] != "evidence"
                or name not in task.get("evidence_operations", self.run["manifest"]["operations"])):
            raise PolicyError("Evidence operation is outside this objective's repository authority")
        if not isinstance(raw_query, str) or len(raw_query) > 8500 or contains_secret(raw_query):
            raise PolicyError("Evidence query must be bounded JSON without sensitive data")
        try:
            query = json.loads(raw_query)
            validate_query(query, spec["scope"])
        except EvidenceError as exc:
            raise PolicyError(str(exc)) from None
        except (ValueError, RecursionError, TypeError):
            raise PolicyError("Evidence query must be a supported typed JSON object") from None

        cursor = query.pop("cursor", None)
        query_hash = fingerprint(query)
        exact_queries = self.run["manifest"].get("daytime_evidence_queries")
        if exact_queries is not None and query_hash not in {fingerprint(item) for item in exact_queries.get(name, [])}:
            raise PolicyError("Evidence query differs from the exact operator-confirmed TEST task")
        evidence_profile(spec)
        adapter = Path(spec["adapter"])
        if adapter.is_symlink() or file_hash(adapter) != spec["sha256"]:
            raise PolicyError("Evidence adapter differs from the operator-authorised executable")
        if cursor:
            old = self.store.one("SELECT evidence FROM operations WHERE id=? AND run=? AND task=? "
                                 "AND name=? AND class='evidence' AND status='confirmed'",
                                 cursor, workspace.identity[0], workspace.identity[1], name)
            prior = json.loads(old["evidence"]) if old else {}
            if prior.get("query_sha256") != query_hash or not prior.get("continuation"):
                raise PolicyError("Use the previous receipt's cursor with the same authorised evidence query")
            query["cursor"] = prior["continuation"]

        ident, deadline = uuid4().hex, self.run["deadline"]
        self.tick()
        budget = min(spec["timeout"], math.floor(deadline - time.time()))
        if budget < 8:
            raise PolicyError("Insufficient time before the run deadline for an evidence read")
        with self.store.tx():
            self.store.assert_open(self.run["id"])
            count = self.store.one("SELECT count(*) AS total FROM operations WHERE run=? AND name=?",
                                   self.run["id"], name)["total"]
            if count >= spec["max_calls"]:
                raise PolicyError("Evidence call budget is exhausted")
            self.store.update("INSERT INTO operations "
                              "(id,run,task,experiment,name,class,target,resource,candidate,started,status,rollback) "
                              "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                              ident, *workspace.identity, name, "evidence", spec["target"], spec["resource"],
                              "", time.time(), "pending", spec["rollback"])
        kind = query["kind"]
        provider = spec["scope"]["provider"]
        provenance = {"category": evidence_category(kind), "provider": provider, "kind": kind, "environment": "test",
                      "resource": spec["resource"], "query_sha256": query_hash,
                      **{key: query[key] for key in ("start", "end", "revision", "metric", "source") if key in query}}
        if "daytime_capabilities" in self.run["manifest"]:
            provenance.update(approval="persistent_daytime",
                              boundary_sha256=self.run["manifest"]["daytime_boundary_sha256"],
                              operation_scope_sha256=fingerprint(spec))
        try:
            body = {"operation_id": ident, "target": spec["target"], "scope": spec["scope"],
                    "query": query, "budget_seconds": budget - 1}
            home = self.store.root / self.run["id"]
            code, output = capture([spec["scope"]["python"], "-I", str(adapter)], home, minimal_env(home), budget,
                                   payload=canonical(body).encode(), tick=self.tick, limit=WIRE_LIMIT, structured=True)
            if code or len(output) > WIRE_LIMIT:
                raise PolicyError("Evidence adapter failed or exceeded its response budget")
            receipt = json.loads(output)
            keys(receipt, ("operation_id", "target", "status"), ("data", "limitations", "problem"))
            if receipt["operation_id"] != ident or receipt["target"] != spec["target"]:
                raise PolicyError("Evidence receipt does not match the admitted operation")
            if receipt["status"] == "rejected":
                raise PolicyError(bounded_problem(receipt.get("problem")))
            if (receipt["status"] != "confirmed" or not isinstance(receipt.get("data"), dict) or
                    not isinstance(receipt["data"].get("rows"), list) or
                    not isinstance(receipt.get("limitations"), list) or
                    any(not isinstance(item, str) for item in receipt["limitations"])):
                raise PolicyError("Invalid evidence response structure")
            rows = receipt["data"]
            if kind in BILLING_KINDS:
                billing_meta = billing_evidence_metadata(query)
                if any(rows.get(key) != value for key, value in billing_meta.items()):
                    raise PolicyError("Billing evidence generation or exact window differs from the admitted query")
                provenance.update(billing_meta)
            continuation = rows.pop("next_cursor", None)
            if continuation and (not isinstance(continuation, str)
                                 or not re.fullmatch(r"[A-Za-z0-9_./+=:-]{1,4096}", continuation)):
                continuation = None
                receipt["limitations"].append("Provider page cursor was unavailable. Narrow the query.")
            if len(rows["rows"]) > spec["scope"].get("max_rows", 100) or contains_secret(canonical(rows)):
                raise PolicyError("Evidence page exceeded its row boundary or contained probable credentials")
            provenance.update({"retrieved_at": utc(), "rows_returned": len(rows["rows"]),
                               "more": bool(rows.get("more")), "limitations": [clean(v, 280) for v in receipt["limitations"]]})
            if isinstance(rows.get("observed_revision"), str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", rows["observed_revision"]):
                provenance["revision"] = rows["observed_revision"]
            if kind == "local_billing" and isinstance(rows.get("coverage"), dict):
                provenance["billing_coverage"] = {key: rows["coverage"].get(key) for key in
                    ("source_current", "history_comparison_ready", "watermark_at",
                     "last_success_at", "observed_usage_dates", "requested_usage_dates")}
            if continuation:
                rows["next_cursor"] = ident
            self.store.update("UPDATE operations SET status='confirmed',finished=?,evidence=? WHERE id=?",
                              time.time(), canonical({**provenance, "continuation": continuation}), ident)
            return {"id": ident, "status": "confirmed", "provenance": provenance, "untrusted_data": rows}
        except (TimeoutError, PolicyError, ValueError, OSError, RuntimeError, TypeError) as exc:
            reason = bounded_problem(str(exc)) if isinstance(exc, PolicyError) else "Evidence read failed or timed out"
            self.store.update("UPDATE operations SET status='rejected',finished=?,evidence=? WHERE id=?",
                              time.time(), canonical({**provenance, "problem": reason}), ident)
            raise PolicyError(f"Evidence {ident}: {reason}") from None
        finally:
            self.store.update("UPDATE operations SET status='rejected',finished=?,evidence=? WHERE id=? AND status='pending'",
                              time.time(), canonical({**provenance, "problem": "Evidence read interrupted"}), ident)

    def set_deployed(self, spec, revision, ident, confirmed):
        self.store.update("INSERT INTO deployed (resource,target,revision,recorded,operation,last_known) VALUES (?,?,?,?,?,?) "
                          "ON CONFLICT(resource) DO UPDATE SET revision=excluded.revision,recorded=excluded.recorded,"
                          "operation=excluded.operation,last_known=excluded.last_known",
                          spec["resource"], spec["target"], revision, time.time(), ident, confirmed)
