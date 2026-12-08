"""Restricted TEST Git transport and operator-pinned deployment/validation adapters."""
import base64
import hashlib
import json
from pathlib import Path
import re
import time
from urllib import parse, request, error
from uuid import uuid4

from overnight_isolation import capture, minimal_env
from overnight_policy import (PolicyError, REVISION, canonical, clean, file_hash, keys,
                              load_json, private_file, relative)


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        raise PolicyError("Redirect refused by the GitHub capability broker")


def require_authority(run):
    config = run["config"]
    try:
        attestation = load_json(private_file(Path(config["authority"])), 32000)
        token_file = private_file(Path(config["git_credentials"]))
    except KeyError:
        raise PolicyError("Overnight mode requires operator authority evidence and a scoped TEST credential file") from None
    checks = {"codex_boundary", "test_repository_access", "main_and_merge_protection",
              "system_docs_read_only", "branch_workflow_permissions"}
    if run["manifest"]["operations"]:
        checks.update({"adapter_credentials", "shared_test_coordination", "candidate_execution_boundary"})
    if (attestation.get("scope_sha256") != run["scope_hash"] or
            attestation.get("codex_sha256") != file_hash(Path(config["codex_binary"])) or
            attestation.get("credential_sha256") != file_hash(token_file) or
            not isinstance(attestation.get("expires_at_epoch"), (int, float)) or
            not run["deadline"] <= attestation["expires_at_epoch"] <= time.time() + 86400 * 7 or
            not isinstance(attestation.get("evidence"), dict) or
            any(not isinstance(attestation["evidence"].get(key), str) or not attestation["evidence"][key].strip()
                for key in checks)):
        raise PolicyError("Operator verification is missing, expired, or bound to a different run or credential")
    token = token_file.read_text().strip()
    if not re.fullmatch(r"(github_pat_[A-Za-z0-9_]{25,250}|ghs_[A-Za-z0-9_]{25,250})", token):
        raise PolicyError("Use a restricted GitHub App installation token or fine-grained GitHub credential")
    return token


class Git:
    def __init__(self, store, run, tick):
        self.store, self.run, self.tick = store, run, tick
        self.config = run["config"]
        self.run_id = run["id"]
        self.owner = self.config["test_owner"]
        self.home = store.root / run["id"]
        self.token = require_authority(run)
        self.root = Path(self.config["repositories_root"])
        self.clone_root = self.root / "clones"

    def url(self, repo):
        return f"https://github.com/{self.owner}/{repo}.git"

    def git(self, directory, *args, remote=False, success=(0,), timeout=45, safe_finish=False, limit=65536):
        env = minimal_env(self.home)
        command_config = {"core.hooksPath": "/dev/null", "core.fsmonitor": "false", "credential.helper": "",
                          "core.sshCommand": "/usr/bin/false", "http.followRedirects": "false",
                          "protocol.allow": "never", "protocol.https.allow": "always",
                          "commit.gpgSign": "false", "maintenance.auto": "false", "gc.auto": "0"}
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
        status, output = capture(["/usr/bin/git", *args], directory, env, timeout, tick=tick, limit=limit)
        if status not in success or len(output) > limit:
            # Git stderr may include a remote response or credential-bearing hook output.
            raise PolicyError(f"Git {args[0]} failed or output exceeded its limit (exit {status})")
        return output.decode("utf-8", errors="strict").rstrip("\n")

    def verify_config(self, directory, repo):
        gitdir = directory / ".git"
        if directory.is_symlink() or not gitdir.is_dir() or gitdir.is_symlink():
            raise PolicyError("Use a dedicated standard clone")
        for special in ("config", "objects", "refs", "HEAD"):
            item = gitdir / special
            if item.is_symlink():
                raise PolicyError("Alternate Git metadata is outside controller scope")
        if any((gitdir / item).exists() or (gitdir / item).is_symlink() for item in
               ("config.worktree", "objects/info/alternates", "objects/info/http-alternates",
                "info/attributes", "info/grafts", "refs/replace", "commondir")):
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
        if seen.get("remote.origin.url") != self.url(repo) or seen.get("core.bare") != "false":
            raise PolicyError("Dedicated checkout remote differs from the operator-authorised TEST repository")

    def docs(self, name):
        path = relative(name)
        if not path.parts or path.parts[0] not in {"system_docs", "plans"} or path.suffix.lower() != ".md":
            raise PolicyError("Only pinned System Docs Markdown is available")
        directory = Path(self.config["docs_checkout"])
        if not directory.is_dir() or not (directory / ".git").is_dir():
            raise PolicyError("Authoritative System Docs checkout is unavailable")
        remote = self.git(directory, "config", "--local", "--no-includes", "--get", "remote.origin.url")
        if remote != self.url(self.config["docs_repo"]):
            raise PolicyError("Authoritative System Docs checkout has an unexpected origin")
        revision = self.run["manifest"]["docs_revision"]
        return {"path": name, "revision": revision, "text": self.git(directory, "show", f"{revision}:{path}")}

    def prepare(self, repo):
        spec = self.run["manifest"]["repos"][repo]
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
        remote_repo = self.api(f"/repos/{self.owner}/{repo}")
        if (remote_repo.get("full_name", "").casefold() != f"{self.owner}/{repo}".casefold()
                or remote_repo.get("default_branch") != "main" or remote_repo.get("archived")):
            raise PolicyError("GitHub did not confirm the expected TEST repository and main branch")
        main = self.api(f"/repos/{self.owner}/{repo}/branches/main")
        if main.get("protected") is not True:
            raise PolicyError("GitHub does not report main as protected")
        if row:
            if self.git(directory, "symbolic-ref", "HEAD") != branch_ref:
                raise PolicyError("Dedicated checkout is no longer on its authorised branch")
            self.verify_agents(directory, repo, row["head"])
            return directory
        if self.git(directory, "status", "--porcelain=v1", "--untracked-files=all"):
            raise PolicyError("Dedicated clone has existing changes requiring operator review")
        remote_main = "refs/remotes/origin/main"
        remote_branch = "refs/remotes/origin/" + branch
        available = self.git(directory, "ls-remote", "--refs", self.url(repo), "refs/heads/main", branch_ref, remote=True)
        refs = dict((ref, sha) for sha, ref in (line.split("\t") for line in available.splitlines()))
        if not REVISION.fullmatch(refs.get("refs/heads/main", "")):
            raise PolicyError("Could not establish a TEST main baseline")
        refspecs = [f"+refs/heads/main:{remote_main}"]
        if branch_ref in refs:
            refspecs.append(f"+{branch_ref}:{remote_branch}")
        self.git(directory, "fetch", "--no-tags", self.url(repo), *refspecs, remote=True)
        main_revision = self.git(directory, "rev-parse", remote_main)
        head = self.git(directory, "rev-parse", remote_branch) if branch_ref in refs else main_revision
        self.verify_agents(directory, repo, main_revision)
        self.verify_agents(directory, repo, head)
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

    def verify_agents(self, directory, repo, revision):
        spec = self.run["manifest"]["repos"][repo]
        pins = {"AGENTS.md": spec["agents_sha256"], **spec.get("agents_files", {})}
        # Include ancestor instructions of exact file scopes and nested instructions
        # inside declared directory scopes, plus a possible root override.
        names = {"AGENTS.md", "AGENTS.override.md"}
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
                instructions = raw.decode("utf-8").lower()
        if "overnight" not in instructions or "main" not in instructions:
            raise PolicyError("The repository does not document a compatible overnight Git mode")

    def state(self, repo):
        return self.store.one("SELECT * FROM git_state WHERE run=? AND repo=?", self.run_id, repo)

    def api(self, path, method="GET", payload=None):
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

    def commit(self, workspace, summary):
        repo = workspace.task["repo"]
        row = self.state(repo)
        changes = workspace.changes()
        actual = self.git(workspace.path, "rev-parse", "HEAD")
        if actual != row["head"]:
            # A crash after commit but before recording it is safe only after operator reconciliation.
            raise PolicyError("Unknown local commit outcome; inspect the clone before retrying")
        modified = set(filter(None, self.git(workspace.path, "diff", "--name-only", "-z", "HEAD").split("\0")))
        untracked = set(filter(None, self.git(workspace.path, "ls-files", "--others", "--exclude-standard", "-z").split("\0")))
        if not modified | untracked <= set(changes) or self.git(workspace.path, "diff", "--cached", "--name-only"):
            raise PolicyError("Dedicated clone contains unrelated or staged changes")
        if not modified and not untracked:
            return actual
        if "commit" not in workspace.spec["git"]:
            raise PolicyError("Candidate commits are outside run authority")
        for name in sorted(modified | untracked):
            path = workspace.target(name)
            if path.is_file():
                raw = self.git(workspace.path, "hash-object", "--no-filters", "--", name)
                staged = self.git(workspace.path, "hash-object", f"--path={name}", "--", name)
                if raw != staged:
                    raise PolicyError("Git attributes would change checked candidate bytes; use the repository's canonical encoding")
        self.git(workspace.path, "--literal-pathspecs", "add", "-A", "--", *sorted(modified | untracked))
        # Git transaction must finish once the index has been staged.
        self.git(workspace.path, "commit", "--no-verify", "-m",
                 "Overnight candidate: " + clean(summary, 160).replace("\n", " "), safe_finish=True)
        candidate = self.git(workspace.path, "rev-parse", "HEAD", safe_finish=True)
        self.store.update("UPDATE git_state SET head=? WHERE run=? AND repo=?", candidate, self.run_id, repo)
        return candidate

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

    def candidate(self, workspace, summary, publish=False):
        repo = workspace.task["repo"]
        revision = self.commit(workspace, summary)
        self.store.update("UPDATE experiments SET candidate=? WHERE run=? AND task=? AND number=?",
                          revision, *workspace.identity)
        if publish:
            self.publish(workspace, revision)
        return revision

    def publish(self, workspace, revision):
        repo = workspace.task["repo"]
        allowed = workspace.spec["git"]
        row = self.state(repo)
        branch = row["branch"]
        ref = "refs/heads/" + branch
        if "push" not in allowed:
            return
        self.tick()
        self.verify_config(workspace.path, repo)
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
        if "pr" not in allowed:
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

    def journal(self, workspace, action, revision):
        self.tick()
        ident = uuid4().hex
        with self.store.tx():
            self.store.assert_open(self.run_id)
            self.store.update("INSERT INTO git_journal (id,run,repo,task,action,revision,state,started) VALUES (?,?,?,?,?,?,?,?)",
                              ident, self.run_id, workspace.task["repo"], workspace.task["id"], action, revision,
                              "pending", time.time())
        return ident

    def confirm(self, ident, evidence):
        self.store.update("UPDATE git_journal SET state='confirmed',resolved=?,evidence=? WHERE id=?",
                          time.time(), evidence, ident)


class Operations:
    def __init__(self, store, run, tick):
        self.store, self.run, self.tick = store, run, tick

    def execute(self, workspace, name, revision):
        spec = self.run["manifest"]["operations"].get(name)
        if not spec or spec["repo"] != workspace.task["repo"] or not REVISION.fullmatch(revision):
            raise PolicyError("Operation or candidate is outside run authority")
        adapter = Path(spec["adapter"])
        if adapter.is_symlink() or file_hash(adapter) != spec["sha256"]:
            raise PolicyError("Operation adapter differs from the operator-authorised executable")
        op_class = spec["class"]
        resource = spec["resource"]
        if self.store.one("SELECT 1 FROM operations WHERE target=? AND resource<>? LIMIT 1", spec["target"], resource):
            raise PolicyError("This target already has a different recorded resource identity")
        current = self.store.one("SELECT * FROM deployed WHERE resource=?", resource)
        prior = current["revision"] if current and current["last_known"] else None
        if current and current["target"] != spec["target"]:
            raise PolicyError("Shared resource identity has a different target")
        pending = self.store.one("SELECT id,candidate,previous,status FROM operations WHERE resource=? "
                                 "AND status IN ('pending','unknown','needs_rollback') ORDER BY started DESC", resource)
        if pending and op_class not in {"inspect", "rollback"}:
            raise PolicyError("An earlier operation has an unresolved outcome for this resource")
        if op_class == "rollback":
            pending = self.store.one("SELECT id,candidate,previous,status FROM operations WHERE resource=? AND class='deploy' "
                                     "AND status='needs_rollback' ORDER BY started DESC", resource)
            if (not pending or not pending["previous"] or prior != pending["candidate"] or
                    self.store.one("SELECT 1 FROM operations WHERE resource=? AND status IN ('pending','unknown')", resource)):
                raise PolicyError("Rollback requires an identified incident, a known deployed candidate and no unknown outcome")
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
            wanted = scope["rollback_to"] if op_class == "rollback" else revision
            if (op_class in {"deploy", "rollback"} and receipt["status"] != "rejected" and
                    (receipt["revision"] != wanted or not receipt["previous_revision"] or
                     prior is not None and receipt["previous_revision"] != prior)):
                raise PolicyError("Deployment receipt lacks matching candidate and previous revision evidence")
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
                    if deployment and deployment["previous"]:
                        self.store.update("UPDATE operations SET status='needs_rollback' WHERE id=?", deployment["id"])
                        result_status = "rejected"
                    else:
                        raise PolicyError("Validation identified a rollback need without a confirmed deployment baseline")
                if op_class in {"deploy", "rollback", "inspect"} and receipt["status"] != "rejected":
                    self.set_deployed(spec, receipt["revision"], ident, 1)
                self.store.update("UPDATE operations SET status=?,previous=?,finished=?,evidence=? WHERE id=?",
                                  result_status, receipt["previous_revision"] or prior, time.time(),
                                  canonical(safe_receipt), ident)
                if op_class == "rollback" and receipt["status"] == "confirmed":
                    self.store.update("UPDATE operations SET status='rolled_back' WHERE id=?", pending["id"])
            return {"id": ident, "status": receipt["status"], **safe_receipt}
        except (ValueError, OSError, RuntimeError, TypeError, TimeoutError) as exc:
            with self.store.tx():
                self.store.update("UPDATE operations SET status='unknown',finished=?,evidence=? WHERE id=?",
                                  time.time(), canonical({"problem": clean(str(exc), 300) if isinstance(exc, PolicyError)
                                                         else type(exc).__name__}), ident)
                if op_class in {"deploy", "rollback"}:
                    self.set_deployed(spec, prior, ident, 0)
            raise PolicyError(f"Remote operation {ident} outcome is uncertain; establish domain state before retrying") from None

    def set_deployed(self, spec, revision, ident, confirmed):
        self.store.update("INSERT INTO deployed (resource,target,revision,recorded,operation,last_known) VALUES (?,?,?,?,?,?) "
                          "ON CONFLICT(resource) DO UPDATE SET revision=excluded.revision,recorded=excluded.recorded,"
                          "operation=excluded.operation,last_known=excluded.last_known",
                          spec["resource"], spec["target"], revision, time.time(), ident, confirmed)
