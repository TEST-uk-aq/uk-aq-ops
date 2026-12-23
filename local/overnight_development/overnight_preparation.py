"""Operator-owned configuration and deterministic preparation of exact TEST proposals."""
from contextlib import ExitStack, contextmanager, nullcontext
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import math
import os
import re
import sqlite3
from pathlib import Path
import subprocess
import sys
from threading import Event, Thread
import time
from uuid import uuid4

from overnight_codex import Codex, DEFAULT_MODEL
from overnight_checkout import checkout_lock, prepare_checkout, standalone_archive, validate_checkout
from overnight_isolation import verify_isolation
from overnight_policy import (
    LOCAL_PINNED_BASELINE, MANAGER_REVIEWED, PolicyError, REVISION, WINDOWS, allows_baseline_advance, canonical, clean, contains_secret, controller_fingerprint,
    deadline, eligible_local_baselines, file_hash, fingerprint, integer, is_within, keys, overnight_auth_home, outside_sync,
    private_dir, private_file, reasoning_effort, slug, start_epoch, text, usage_available, usage_stop,
    registered_repository, utc, validate_manifest,
)
from overnight_proposals import (
    authorise, capability_fingerprint, catalogue_review, compile_manifest, resolve_catalogue, reviewed_instruction_pins,
    save_proposal, summary,
)
from overnight_remote import (
    GitTransport, capability_requirements, evidence_authority, require_authority, reviewed_checks, scoped_git_token,
)
from overnight_state import LockBusy, lock, screen_shared_prose, unique_fields, validate_aggregates, write_atomic
from overnight_usage import public_sample
from overnight_queue import enqueue_run, execution_capacity


class PrivatePathError(PolicyError):
    """Fixed diagnostics safe to show without revealing the configured path."""


def private_path(value, *, must_exist=False, field="private path"):
    try:
        path = Path(text(value, field)).expanduser()
    except (PolicyError, RuntimeError):
        raise PrivatePathError(f"Provide a valid {field} with a resolvable home directory") from None
    if not path.is_absolute():
        raise PrivatePathError(f"Use an absolute {field}")
    if ".." in path.parts:
        raise PrivatePathError(f"Remove parent-directory traversal from the {field}")
    try:
        for parent in reversed(path.parents):
            if parent.is_symlink():
                raise PrivatePathError(f"A parent directory of the {field} is a symbolic link. Store the resolved path")
        if path.is_symlink():
            raise PrivatePathError(f"The {field} is a symbolic link. Store the resolved path")
        resolved = outside_sync(path)
        if path != resolved:
            raise PrivatePathError(f"Use the resolved canonical {field}")
        if must_exist:
            path.stat()
    except PrivatePathError:
        raise
    except PolicyError as error:
        raise PrivatePathError(str(error)) from None
    except FileNotFoundError:
        raise PrivatePathError(f"The {field} does not exist. Check the local configuration") from None
    except NotADirectoryError:
        raise PrivatePathError(f"A parent component of the {field} is not a directory") from None
    except PermissionError:
        raise PrivatePathError(f"Check that the operator can access the {field} and its parent directories") from None
    except (OSError, RuntimeError, ValueError):
        raise PrivatePathError(f"Cannot resolve the {field}. Check local filesystem access") from None
    return path


def private_parent(path):
    parent = path.parent
    try:
        info = parent.stat()
    except (OSError, ValueError):
        raise PrivatePathError("Use an existing, accessible operator configuration directory") from None
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PrivatePathError("Use an operator-owned configuration directory with mode 0700")
    if any((ancestor / ".git").exists() for ancestor in (parent, *parent.parents)):
        raise PrivatePathError("Keep operator configuration outside Git working trees")


def read_object(path, *, private=True, limit=1_000_000, sha256=None):
    if private:
        path = private_path(str(path), must_exist=True, field="configuration file path")
        try:
            private_file(path)
        except PolicyError:
            raise PrivatePathError("Use a private, operator-owned regular configuration file with one hard link and mode 0600") from None
        private_parent(path)
    with path.open("rb") as handle:
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        raise PolicyError("JSON exceeds its size limit")
    if sha256 is not None and hashlib.sha256(raw).hexdigest() != sha256:
        raise PolicyError("Reviewed historical handoff differs from its pinned digest")

    def finite(value):
        result = float(value)
        if not math.isfinite(result):
            raise PolicyError("Use finite JSON numbers")
        return result

    def invalid(_):
        raise PolicyError("Use finite JSON numbers")

    value = json.loads(raw, object_pairs_hook=unique_fields, parse_constant=invalid, parse_float=finite)
    if not isinstance(value, dict):
        raise PolicyError("Expected a JSON object")
    return value


class Operator:
    def __init__(self, path):
        self.path = private_path(str(path))
        data = read_object(self.path)
        keys(data, ("version", "controller_config", "catalogue", "capability_review"),
             ("oscar", "historical_findings", "manager_account", "daytime_policy", "documentation_policy"))
        if type(data["version"]) is not int or data["version"] != 1:
            raise PolicyError("Unsupported operator configuration")
        self.config_path = private_path(data["controller_config"])
        self.catalogue_path = private_path(data["catalogue"])
        self.review_path = private_path(data["capability_review"])
        self.daytime_policy = private_path(data["daytime_policy"]) if "daytime_policy" in data else None
        self.documentation_policy = private_path(data["documentation_policy"]) if "documentation_policy" in data else None
        private_parent(self.review_path)
        self.history = data.get("historical_findings", {})
        if not isinstance(self.history, dict) or len(self.history) > 12:
            raise PolicyError("Use up to 12 private reviewed historical handoffs")
        for name, entry in self.history.items():
            slug(name)
            keys(entry, ("path", "sha256", "repositories"))
            private_path(entry["path"])
            if (not isinstance(entry["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", entry["sha256"])
                    or not names(entry["repositories"], 15, "historical repository")):
                raise PolicyError("Pin each historical handoff digest and repository scope")
        self.manager_account = data.get("manager_account", "unknown")
        if self.manager_account not in ("same", "separate", "unknown"):
            raise PolicyError("Review whether the manager and executor share an allowance account")
        self.oscar = data.get("oscar")
        if self.oscar is not None:
            keys(self.oscar, ("settings", "enable_proposals"), ("management_minutes", "previous_run", "launchd_label", "ready_port", "documentation_binding"))
            path = private_path(self.oscar["settings"])
            private_parent(path)
            if path in (self.path, self.config_path, self.catalogue_path, self.review_path):
                raise PolicyError("Use a separate Oscar settings file")
            if type(self.oscar["enable_proposals"]) is not bool:
                raise PolicyError("Set explicit Oscar proposal access")
            integer(self.oscar.get("management_minutes", 0), 0, 1440, "Oscar management minutes")
            if "launchd_label" in self.oscar:
                slug(self.oscar["launchd_label"])
            if "ready_port" in self.oscar:
                if "launchd_label" not in self.oscar:
                    raise PolicyError("Oscar readiness check requires the approved LaunchAgent label")
                integer(self.oscar["ready_port"], 1, 65535, "Oscar loopback readiness port")
            if "previous_run" in self.oscar:
                slug(self.oscar["previous_run"])
            if "documentation_binding" in self.oscar:
                slug(self.oscar["documentation_binding"])
                if self.documentation_policy is None:
                    raise PolicyError("A documentation binding requires separate local policy")

    def catalogue(self):
        return read_object(self.catalogue_path)

    def controller_config(self):
        config = read_object(self.config_path)
        config.setdefault("action_delivery", "structured_only")
        if "authority" in config or "codex_account_sha256" not in config:
            raise PolicyError("Use the dedicated pinned Codex sign-in and exact proposal authority")
        return config


def reviewed_objectives(catalogue):
    profiles = catalogue.get("objectives", {})
    if not isinstance(profiles, dict) or len(profiles) > 100:
        raise PolicyError("Use up to 100 named reviewed objectives")
    for name, profile in profiles.items():
        slug(name)
        keys(profile, ("task",), ("git", "operations"))
        task = profile["task"]
        if not isinstance(task, dict) or task.get("id") != name or task.get("repo") not in catalogue["repositories"]:
            raise PolicyError("A reviewed objective must name its exact task and repository profile")
    return profiles


def objective_page(catalogue, page):
    profiles = reviewed_objectives(catalogue)
    offset = (page - 1) * 12
    ids = sorted(profiles)
    usage = catalogue["defaults"]["usage"]
    return {"objectives": {name: profiles[name] for name in ids[offset:offset + 12]},
            "next_page": page + 1 if offset + 12 < len(ids) else None,
            "repositories": {name: {"git": entry["policy"]["git"]}
                             for name, entry in catalogue["repositories"].items()},
            "operations": {name: {"repo": op["repo"], "class": op["class"]}
                           for name, op in catalogue["operations"].items()},
            "reasoning_effort": catalogue["defaults"].get("reasoning_effort", "medium"),
            "allowance": {window: usage[window] for window in WINDOWS} if usage["mode"] == "required" else {}}


def names(values, maximum, field):
    if not isinstance(values, list) or len(values) > maximum:
        raise PolicyError(f"Invalid {field} selection")
    values = [slug(value) for value in values]
    if len(set(values)) != len(values):
        raise PolicyError(f"Duplicate {field} selection")
    return values


def reviewed_handoff(entry):
    body = read_object(entry["path"], limit=12_000, sha256=entry["sha256"])
    keys(body, ("schema", "environment", "source", "observed_at", "findings", "limitations", "evidence"),
         ("source_run", "source_task", "source_repo", "experiment", "baseline", "candidate", "outcome", "measurements"))
    if body["schema"] != "uk-aq-overnight-handoff.v1" or body["environment"] != "TEST":
        raise PolicyError("Use a reviewed TEST historical handoff")
    body["observed_at"] = datetime.fromtimestamp(start_epoch(body["observed_at"]), timezone.utc).isoformat()
    for field in ("source_run", "source_task", "source_repo", "outcome"):
        if field in body:
            slug(body[field])
            if contains_secret(body[field]):
                raise PolicyError("Historical identifiers must be screened")
    for field in ("baseline", "candidate"):
        if field in body and not REVISION.fullmatch(body[field]):
            raise PolicyError("Historical revisions must be exact Git revisions")
    if "experiment" in body:
        integer(body["experiment"], 1, 20, "historical experiment")
    evidence = body["evidence"]
    if not isinstance(evidence, dict) or len(evidence) > 12:
        raise PolicyError("Use bounded historical evidence references")
    for label, digest in evidence.items():
        slug(label)
        if contains_secret(label) or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
            raise PolicyError("Historical evidence references require exact digests")
    for field, maximum in (("findings", 12), ("limitations", 8)):
        if not isinstance(body[field], list) or not 1 <= len(body[field]) <= maximum:
            raise PolicyError("Supply bounded historical observations and limitations")
    def checked_prose(value, maximum):
        text(value, "historical handoff prose", maximum)
        if screen_shared_prose(value) != value:
            raise PolicyError("Historical handoff contains material excluded by shared findings screening")

    checked_prose(body["source"], 500)
    for value in body["findings"] + body["limitations"]:
        checked_prose(value, 800)
    validate_aggregates(body.get("measurements", []))
    for measurement in body.get("measurements", []):
        if measurement["receipt_id"] is not None:
            raise PolicyError("Historical observations cannot cite current-run receipts")
        if measurement["limitations"] is not None:
            checked_prose(measurement["limitations"], 220)
    return body


def compile_request(catalogue, request, ident, *, test_owner=None, repository_aliases=None):
    keys(request, ("objectives", "deadline"),
         ("reserves", "instructions", "reasoning_effort", "start_at", "exhaustion_policy", "follow_up_templates",
          "profile", "model", "speed", "baseline_revision", "docs_revision", "buffers", "usage_phase",
          "files", "read_files", "allow_dirty", "contracts", "evidence_queries"))
    text(request["deadline"], "London deadline", 40)
    reserves = request.get("reserves", {})
    keys(reserves, (), tuple(WINDOWS))
    profile_name = request.get("profile", "overnight" if catalogue["defaults"]["mode"] == "overnight" else None)
    if profile_name not in (None, "daytime", "overnight"):
        raise PolicyError("Select daytime or overnight")
    if profile_name and catalogue["defaults"]["mode"] != "overnight":
        raise PolicyError("Development profiles require a reviewed TEST Git catalogue")
    daytime = profile_name == "daytime"
    if not daytime and any(field in request for field in ("files", "read_files", "allow_dirty", "evidence_queries")):
        raise PolicyError("Exact local checkout files belong to the direct daytime profile")
    if daytime and (not isinstance(request["objectives"], list) or len(request["objectives"]) != 1 or any(
            key in request for key in ("start_at", "exhaustion_policy", "follow_up_templates"))):
        raise PolicyError("Daytime requires a single objective and immediate, autonomous execution")
    if profile_name:
        if catalogue["defaults"]["usage"].get("mode") != "required":
            raise PolicyError("Development profiles require included-only allowance monitoring")
        # The catalogue's existing limits are a floor for either reserve profile.
        usage = catalogue["defaults"]["usage"]
        profiles = catalogue.get("usage_profiles", {})
        keys(profiles, (), ("daytime", "overnight"))
        overrides = profiles.get(profile_name, {})
        keys(overrides, (), (*WINDOWS, "window_plan"))
        for window in WINDOWS:
            rule = overrides.get(window, {})
            keys(rule, (), ("reserve", "buffer"))
            for key, value in rule.items():
                if type(value) not in (int, float) or not math.isfinite(value) or value < usage[window][key]:
                    raise PolicyError("Profile reserves and buffers must preserve existing minima")
                usage[window][key] = value
        if "window_plan" in overrides:
            usage["window_plan"] = overrides["window_plan"]
        buffers = request.get("buffers", {})
        keys(buffers, (), tuple(WINDOWS))
        for window, value in buffers.items():
            if type(value) not in (int, float) or not math.isfinite(value) or value < usage[window]["buffer"]:
                raise PolicyError("Requested buffer is below the reviewed minimum")
            usage[window]["buffer"] = value
    elif any(key in request for key in ("model", "speed", "buffers", "usage_phase", "baseline_revision")):
        raise PolicyError("These settings require a development profile")
    selections = request["objectives"]
    if not isinstance(selections, list) or not 1 <= len(selections) <= 100:
        raise PolicyError("Select at least one and at most 100 objectives")
    follow_up = request.get("follow_up_templates", [])
    if not isinstance(follow_up, list) or len(follow_up) > 24:
        raise PolicyError("Select up to 24 reviewed follow-up templates")
    profiles = reviewed_objectives(catalogue)
    tasks, templates, repos, operations = [], [], {}, set()
    common = text(request["instructions"], "run instructions", 2000) if "instructions" in request else None
    overnight = catalogue["defaults"]["mode"] == "overnight"
    entries = [(item, False) for item in selections] + [(item, True) for item in follow_up]
    for selection, is_follow_up in entries:
        fields = ("priority", "reasoning_effort", "historical_findings")
        if is_follow_up:
            keys(selection, ("template",), fields)
        else:
            keys(selection, (), (*fields, "template", "free_form", "instructions"))
        if ("template" in selection) == ("free_form" in selection):
            raise PolicyError("Select one reviewed template or describe one free-form objective")
        if "template" in selection:
            profile = profiles.get(slug(selection["template"]))
            if profile is None:
                raise PolicyError("Unknown reviewed objective")
            task = deepcopy(profile["task"])
        else:
            profile = selection["free_form"]
            keys(profile, ("task",), ("git", "operations"))
            task = deepcopy(profile["task"])
            keys(task, ("id", "repo", "objective", "completion"),
                 ("baseline", "completion_criteria", "required_operations"))
            task["priority"] = 0
        if "priority" in selection:
            task["priority"] = integer(selection["priority"], -100, 100, "objective priority")
        if "reasoning_effort" in selection:
            task["reasoning_effort"] = reasoning_effort(selection["reasoning_effort"])
        instructions = [task["objective"]]
        if common:
            instructions.append("Instructions for this run\n" + common)
        if "instructions" in selection:
            instructions.append("Instructions for this objective\n" +
                                text(selection["instructions"], "objective instructions", 2000))
        task["objective"] = text("\n\n".join(instructions), "objective")
        if contains_secret(canonical(task)):
            raise PolicyError("Objective text contains credential-like material")
        repo = (registered_repository(task["repo"], catalogue["repositories"], test_owner,
                                      aliases=repository_aliases) if test_owner is not None else
                slug(task["repo"]))
        task["repo"] = repo
        if repo not in catalogue["repositories"]:
            raise PolicyError("Select a reviewed repository profile")
        git = names(profile.get("git", []), 5, "Git permission")
        specs = repos.setdefault(repo, {"git": ["branch", "commit"] if overnight and not daytime else []})
        if daytime and (set(git) - {"branch", "commit"} or profile.get("operations")):
            raise PolicyError("Daytime broker reads require exact evidence_queries on the current task")
        if not daytime:
            specs["git"] = sorted(set(specs["git"]) | set(git))
        if overnight and not daytime:
            specs["branch"] = "overnight/run-" + ident[:20]
        task["evidence_operations"] = []
        for operation in names(profile.get("operations", []), 20, "operation"):
            approved = catalogue["operations"].get(operation)
            if not approved or approved["repo"] != repo:
                raise PolicyError("Select a reviewed operation for this objective's repository")
            operations.add(operation)
            if approved["class"] == "evidence":
                task["evidence_operations"].append(operation)
        if daytime:
            task["evidence_operations"] = sorted(request.get("evidence_queries", {}))
            operations.update(task["evidence_operations"])
        task["historical_findings"] = names(selection.get("historical_findings", []), 2, "historical findings")
        (templates if is_follow_up else tasks).append(task)
    if "baseline_revision" in request:
        if not daytime or not REVISION.fullmatch(request["baseline_revision"]):
            raise PolicyError("Supply one exact protected TEST main revision for the daytime objective")

    return {"repositories": repos, "tasks": tasks, "templates": templates, "operations": sorted(operations),
            **({"start_at": request["start_at"]} if "start_at" in request else {}),
            **({"reserves": reserves} if reserves else {}),
            "deadline": request["deadline"],
            "reasoning_effort": request.get("reasoning_effort", "high" if profile_name
                                            else catalogue["defaults"].get("reasoning_effort", "medium"))}


def management_window(operator, manifest, now):
    if manifest.get("exhaustion_policy") != MANAGER_REVIEWED:
        return None
    minutes = operator.oscar.get("management_minutes", 0) if operator.oscar else 0
    planned = start_epoch(manifest["start_at"]) if "start_at" in manifest else now
    start = max(now, planned)
    until = deadline(manifest["deadline"])
    if not minutes or minutes != manifest["management_minutes"] or until > start + minutes * 60:
        raise PolicyError("The reviewed Oscar grant must cover the planned development window through the deadline")
    return start, until


@contextmanager
def record_invocation(root, action, *, failure_code=lambda _: 1, mirror=True):
    directory = root / f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}_{action}_{uuid4().hex[:8]}"
    directory.mkdir(mode=0o700)
    started, monotonic = time.time(), time.monotonic()
    report = {}
    with (directory / "operation.log").open("x", buffering=1) as handle:
        done = Event()

        def log(message):
            entry = f"{utc()} {message}"
            try:
                handle.write(entry + "\n")
            except OSError:
                print("Warning: unable to append preparation log", file=sys.stderr, flush=True)
            if mirror:
                print(entry, file=sys.stderr, flush=True)

        def heartbeat():
            while not done.wait(15):
                log(f"{action} elapsed={int(time.monotonic() - monotonic)}s ETA=unknown")

        log(f"Started {action} environment=TEST pid={os.getpid()} work={directory}")
        thread = Thread(target=heartbeat, daemon=True)
        thread.start()
        code = 1
        try:
            yield report, directory, log
            code = 0
        except Exception as exc:
            code = failure_code(exc)
            reason = clean(exc, 500)
            report["error"] = reason
            log(reason)
            raise
        finally:
            done.set()
            thread.join()
            elapsed = round(time.monotonic() - monotonic, 3)
            try:
                write_atomic(directory / "report.json", canonical({
                    "action": action, "environment": "TEST", "started_at": utc(started), "finished_at": utc(),
                    "elapsed_seconds": elapsed, "exit_code": code, **report,
                }).encode())
            except OSError:
                log("Warning: unable to write preparation report")
            log(f"Finished {action} exit={code} elapsed={elapsed}s report={directory / 'report.json'}")


def archive_operation(store, operator, repository, files, action, expected=None, *, mirror=True, **scope):
    with record_invocation(store.root, f"archive-{action}", mirror=mirror) as (log, _, progress):
        progress(f"Checking {len(files)} explicit local TEST archive path(s)")
        result = standalone_archive(store, operator, repository, files, action, expected, **scope)
        log.update(result)
        return result


def transport(store, config, until, *, check=lambda: None, cache_event=lambda _: None):
    def tick(**_):
        check()
        if time.time() >= until:
            raise PolicyError("Deadline has already passed")

    return GitTransport(store.root, config, scoped_git_token(config), tick, store=store, cache_event=cache_event)


def repository_baseline(git, name, spec, *, allow_advance=False):
    branch_ref = "refs/heads/" + spec["branch"]
    main = git.repository_main(name, require_push="push" in spec["git"])
    refs = git.remote_refs(git.home, name, branch_ref, timeout=10)
    if not REVISION.fullmatch(main or "") or refs.get("refs/heads/main") != main or branch_ref in refs:
        raise PolicyError(f"TEST main moved or the candidate branch is already present for {name}")
    clone = git.root / "clones" / name / spec["branch"].split("/")[1]
    if clone.exists() or clone.is_symlink():
        raise PolicyError(f"A dedicated checkout already exists for {name}")
    if not allow_advance and spec.get("baseline_revision", main) != main:
        raise PolicyError(f"TEST main changed for {name}. Prepare a fresh proposal")
    return main


def synchronise_baseline(git, cache, name, main, pinned, *, progress):
    git.cache_main(cache, name, main, log=progress)
    if pinned != main:
        git.cache_reviewed_commit(cache, name, pinned, log=progress)
        if not git.is_ancestor(cache, pinned, main):
            raise PolicyError(f"The reviewed baseline for {name} is outside current TEST main ancestry")


def verify_docs(git, manifest, *, synchronise=False, progress=lambda _: None):
    repo = git.config["docs_repo"]
    progress(f"Checking exact System Docs revision in TEST repository {repo}")
    revision = manifest["docs_revision"]
    with git.repository_cache(repo) as cache:
        main = git.repository_main(repo, require_protection=False)
        if synchronise or not git.has_commit(cache, revision):
            git.cache_main(cache, repo, main, log=progress)
        git.cache_reviewed_commit(cache, repo, revision, log=progress)
        git.git(cache, "cat-file", "-e", f"{revision}:system_docs/overnight_development/contract.md", timeout=10)
        from overnight_policy import content_digest
        from overnight_workspace import MAX_FILE
        for name, expected in manifest.get("docs_authority", {}).get("files", {}).items():
            body = git.git(cache, "cat-file", "blob", f"{revision}:{name}", exact=True, limit=MAX_FILE, timeout=10)
            if content_digest(body) != expected:
                raise PolicyError(f"Pinned overnight System Docs cache differs: {name}")
    return str(git.cache_path(repo))


def review_fields(config, capabilities, source, *, needs_git):
    record = {"capabilities_sha256": capabilities, "controller_sha256": source,
              "codex_sha256": file_hash(Path(config["codex_binary"]))}
    if needs_git:
        record["credential_sha256"] = file_hash(private_file(Path(config["git_credentials"])))
    return record


def review_current(operator, expected, manifest):
    try:
        review = read_object(operator.review_path, limit=32000)
    except FileNotFoundError:
        return False
    expiry = review.get("expires_at_epoch")
    checks, hosted = capability_requirements(manifest)
    evidence = review.get("evidence")
    if "direct_checkout" in manifest:
        checks.update(("local_checkout_scope", "scoped_archive_policy"))
    return (all(review.get(key) == val for key, val in expected.items())
            and type(expiry) in (int, float) and deadline(manifest["deadline"]) <= expiry <= time.time() + 7 * 86400
            and reviewed_checks(evidence, checks)
            and (not hosted or reviewed_checks(evidence.get("hosted_evidence"), hosted)))


def requires_evidence(manifest):
    return "direct_checkout" in manifest or manifest["mode"] == "overnight" or any(op["class"] == "evidence" for op in manifest["operations"].values())


def prepare_run(store, operator, request, *, manager_client=None, remote_baseline=None,
                remote_request_id=None, manager_transport=None, local_request_id=None):
    original_request = deepcopy(request)
    with record_invocation(store.root, "prepare-run") as (log, directory, progress):
        delegation_timings = log.setdefault("delegation_timings", {})
        config, catalogue = operator.controller_config(), operator.catalogue()
        catalogue_overnight = catalogue["defaults"]["mode"] == "overnight"
        profile = request.get("profile", "overnight" if catalogue_overnight else None)
        daytime = profile == "daytime"
        needs_git = catalogue_overnight and not daytime
        if needs_git or daytime:
            legacy_docs_root = config.pop("docs_checkout", None)
            if legacy_docs_root and not catalogue.get("local_system_docs") and (
                    catalogue.get("toolbox", {}).get("resolved_catalogue") is None):
                catalogue["local_system_docs"] = legacy_docs_root
        if daytime:
            config.pop("git_credentials", None)
            queries = request.get("evidence_queries", {})
            if not isinstance(queries, dict) or contains_secret(canonical(queries)):
                raise PolicyError("Use named TEST evidence operations with exact typed query objects")
            available = catalogue["operations"]
            if any(name not in available or available[name]["class"] != "evidence" for name in queries):
                raise PolicyError("Select only registered read-only TEST evidence operations")
            catalogue["operations"] = {name: available[name] for name in queries}
        config, catalogue, repository_aliases, docs_authority = resolve_catalogue(
            store, config, catalogue, cache=needs_git or daytime, return_aliases=True,
            requested_docs_revision=request.get("docs_revision"), contracts=request.get("contracts", []))
        standing = boundary = limits = None
        if daytime and manager_client is not None and not queries:
            from overnight_daytime_policy import current, execution_limits, inherit_execution

            _, standing, boundary = current(store, operator)
            if (standing is not None and manager_client in standing["clients"]
                    and (standing["version"] < 3 or standing["bindings"][manager_client] == manager_transport)):
                selections = request.get("objectives", [])
                if isinstance(selections, list) and len(selections) == 1:
                    selection = selections[0]
                    reviewed = selection.get("free_form") or reviewed_objectives(catalogue).get(selection.get("template"))
                    if reviewed is not None:
                        requested_repo = registered_repository(reviewed["task"]["repo"], catalogue["repositories"],
                                                               config["test_owner"], aliases=repository_aliases)
                        if requested_repo in standing["repositories"]:
                            limits = execution_limits(standing, catalogue)
                            request = inherit_execution(request, catalogue, limits)
        if daytime and "deadline" not in request:
            raise PolicyError("Supply request.deadline for manual daytime preparation or use active standing defaults")
        if daytime and "turns_per_task" in request:
            raise PolicyError("request.turns_per_task override requires applicable active standing daytime authority")
        ident = uuid4().hex
        log["stage"] = "validating_request"
        compiled = compile_request(catalogue, request, ident, test_owner=config["test_owner"],
                                   repository_aliases=repository_aliases)
        options = {}
        if not daytime and docs_authority is not None:
            options["docs_authority"] = docs_authority
        if daytime:
            repo = compiled["tasks"][0]["repo"]
            if remote_baseline is not None:
                from overnight_delegation_baseline import compare, observe
                local_baseline = observe(operator, repo, request.get("files", []), request.get("read_files", []),
                                         timings=delegation_timings)
                from overnight_toolbox_source import require_selected_docs_revision
                require_selected_docs_revision(local_baseline["docs_revision"], docs_authority["revision"])
                if not isinstance(remote_baseline, dict):
                    raise PolicyError("Air preparation requires exact shared checkout evidence")
                if remote_baseline.get("docs_revision") != local_baseline["docs_revision"]:
                    from overnight_toolbox_source import approved_revision
                    air_revision = approved_revision(remote_baseline.get("docs_revision"))
                    raise PolicyError(f"Air System Docs HEAD {air_revision} differs from "
                                      f"Pro HEAD {local_baseline['docs_revision']}; prepare again after sync")
                if compare(remote_baseline, local_baseline)["status"] != "matched":
                    raise PolicyError("Air and Pro scoped TEST checkout baselines differ")
                options["air_baseline"] = remote_baseline
                if not isinstance(remote_request_id, str) or not re.fullmatch(r"[a-f0-9]{64}", remote_request_id):
                    raise PolicyError("Bind the remote preparation to one stable request identity")
                options["delegation_request_id"] = remote_request_id
            progress("Reviewing the bounded TEST working-tree and index baseline")
            direct, reads, writes = prepare_checkout(catalogue, config, repo, request,
                                                     docs_authority=docs_authority, timings=delegation_timings)
            options["direct_checkout"] = direct
            if queries:
                options["daytime_evidence_queries"] = queries
            options["permission_ceiling"] = deepcopy(catalogue["repositories"][repo]["policy"])
            if writes:
                from overnight_policy import validate_check_rules
                rules = catalogue["repositories"][repo]["daytime_checks"]
                validate_check_rules(rules, config)
                if any("applies_to" not in rule for rule in rules.values()):
                    raise PolicyError("Direct daytime checks require reviewed file applicability")
                classes = {"markdown" if name.lower().endswith(".md") else
                           "python" if name.lower().endswith(".py") else "all" for name in writes}
                selected = (rules if direct.get("source_mode") == "repository" else
                            {name: rule for name, rule in rules.items()
                             if "all" in rule["applies_to"] or classes.intersection(rule["applies_to"])})
                if not any(rule.get("builtin") == "scoped-diff-check" for rule in selected.values()):
                    raise PolicyError("Direct daytime edits require the reviewed scoped whitespace check")
                if direct.get("source_mode") != "repository" and any(kind in classes and not any(kind in rule["applies_to"] for rule in selected.values())
                       for kind in ("python", "markdown")):
                    raise PolicyError("Python and Markdown edits need their applicable reviewed structural checks")
                catalogue["repositories"][repo]["policy"]["checks"] = selected
            catalogue["defaults"].update(mode="local", experiments_per_task=1, max_tasks=1)
            catalogue["repositories"][repo]["policy"].update(
                read=reads if direct.get("source_mode") == "repository" else reads + sorted(direct["instructions"]),
                write=writes)

        until = deadline(request["deadline"])
        if not time.time() < until <= time.time() + (86400 if profile == "daytime" else 7 * 86400):
            raise PolicyError("Set a future deadline within 24 hours for daytime or seven days for overnight")
        if manager_client is not None:
            if profile != "daytime":
                raise PolicyError("A local manager may prepare only daytime work")
            options["manager_client"] = slug(manager_client)
            if not compiled["operations"]:
                from overnight_daytime_policy import capabilities_for, installed_runtime_pin
                if (boundary is not None and repo in standing["repositories"]
                        and standing["bindings"].get(manager_client) == manager_transport):
                    options["daytime_boundary_sha256"] = fingerprint(boundary)
                    options["daytime_runtime_sha256"] = installed_runtime_pin()
                    capabilities, operations = capabilities_for(boundary, repo)
                    if capabilities is not None:
                        options["daytime_capabilities"] = capabilities
                        catalogue["operations"] = operations
                        compiled["operations"] = sorted(operations)
                        compiled["tasks"][0]["evidence_operations"] = sorted(operations)
        if profile:
            speed = request.get("speed", "standard")
            if speed not in ("standard", "fast"):
                raise PolicyError("Select Standard or a reviewed advertised speed")
            if "model" in request:
                slug(request["model"])
            effort = reasoning_effort(compiled["reasoning_effort"])
            config.pop("codex_speed", None)
            config.pop("codex_model", None)
            efforts = {task.get("reasoning_effort", effort) for task in compiled["tasks"] + compiled["templates"]} | {effort}
            # Inert preparation never acquires the dedicated authentication lease.
            # Pin the requested/default model and verify the actual catalogue at admission.
            model = slug(request.get("model", DEFAULT_MODEL))
            config.update(codex_speed=speed, codex_model=model)
            options.update(development_profile=profile, manager_account=operator.manager_account,
                           usage_phase=request.get("usage_phase", "implementation"),
                           codex_sha256=file_hash(Path(config["codex_binary"])))
        if "exhaustion_policy" in request:
            if request["exhaustion_policy"] != MANAGER_REVIEWED:
                raise PolicyError("Select manager_reviewed or omit the exhaustion policy")
            minutes = operator.oscar.get("management_minutes", 0) if operator.oscar else 0
            if not minutes:
                raise PolicyError("The reviewed Oscar grant must cover the planned development window through the deadline")
            options.update(exhaustion_policy=MANAGER_REVIEWED, management_minutes=minutes)
        historical = {}
        for task in compiled["tasks"] + compiled["templates"]:
            for name in task["historical_findings"]:
                entry = operator.history.get(name)
                if not entry or task["repo"] not in entry["repositories"]:
                    raise PolicyError("Select a reviewed historical handoff for this objective's repository")
                if name not in historical:
                    path = private_path(entry["path"])
                    managed = (store.root, Path(config["repositories_root"]), Path(config["codex_home"]),
                               overnight_auth_home())
                    if any(is_within(path, directory) for directory in managed):
                        raise PolicyError("Keep reviewed historical handoffs outside managed state and workspace paths")
                    historical[name] = {"sha256": entry["sha256"], "repositories": [],
                                        "findings": reviewed_handoff(entry)}
                if task["repo"] not in historical[name]["repositories"]:
                    historical[name]["repositories"].append(task["repo"])
        manifest = compile_manifest(config, catalogue, compiled, store.root, provisional=needs_git,
                                    prepared={**options, "historical_findings": historical},
                                    repository_aliases=repository_aliases)
        if limits is not None:
            from overnight_daytime_policy import validate_execution

            validate_execution(limits, manifest, config, preparation=True)
        management_window(operator, manifest, time.time())
        until = deadline(manifest["deadline"])
        if manifest["usage"]["mode"] != "required" or until > time.time() + 7 * 86400:
            raise PolicyError("Use included allowance monitoring and a deadline within seven days")
        source = controller_fingerprint()
        manifest["controller_sha256"] = source
        log["stage"] = "checking_local_boundary"
        verify_isolation(store.root)
        baselines, observed_main, cache_events = {}, {}, []
        allow_advance = eligible_local_baselines(manifest)
        if allow_advance:
            manifest["baseline_policy"] = LOCAL_PINNED_BASELINE
        if needs_git:
            log["stage"] = "synchronising_test_sources"
            git = transport(store, config, until, cache_event=cache_events.append)
            for name, spec in manifest["repos"].items():
                review = catalogue["repositories"][name].get("review")
                if not review or not REVISION.fullmatch(review["revision"]):
                    raise PolicyError(f"Pin the operator-reviewed instruction revision for {name}")
                progress(f"Synchronising reviewed TEST repository {name}")
                with git.repository_cache(name) as cache:
                    started = time.monotonic()
                    try:
                        main = repository_baseline(git, name, spec, allow_advance=allow_advance)
                    finally:
                        delegation_timings["remote_repository_baseline_seconds"] = round(
                            delegation_timings.get("remote_repository_baseline_seconds", 0.0) +
                            time.monotonic() - started, 6)
                    pinned = spec.get("baseline_revision", main)
                    progress(f"{name}: reviewed baseline {pinned}; observed TEST main {main}")
                    synchronise_baseline(git, cache, name, main, pinned, progress=progress)
                    git.cache_reviewed_commit(cache, name, review["revision"], log=progress)
                    pins = reviewed_instruction_pins(cache, review, store.root)
                    if any(spec.get(key, value) != value for key, value in pins.items()):
                        raise PolicyError(f"Catalogue instruction fingerprints disagree with the reviewed commit for {name}")
                    spec.update(pins)
                    git.verify_agents(cache, name, pinned, spec)
                spec["baseline_revision"] = baselines[name] = pinned
                observed_main[name] = main
            config["docs_checkout"] = verify_docs(git, manifest, synchronise=True, progress=progress)
        validate_manifest(manifest, config, store.root)
        from overnight_checkout import verify_prepared_docs
        verify_prepared_docs(config, manifest)
        capability = capability_fingerprint(config, catalogue, manifest)
        state = "not_applicable"
        if "daytime_evidence_queries" in manifest:
            state = "exact_operator_task_confirmation_required"
        elif "daytime_boundary_sha256" in manifest:
            state = "persistent_standing"
        elif requires_evidence(manifest):
            expected = review_fields(config, capability, source, needs_git=needs_git)
            state = "current" if review_current(operator, expected, manifest) else "operator_review_required"
        if state == "operator_review_required":
            template = directory / "capability-review.template.json"
            write_atomic(template, (json.dumps(review_template(expected, manifest), indent=2) + "\n").encode())
            log["capability_review_template"] = template.name
        preflight = {"proposal": ident, "checked_at": utc(), "status": "prepared", "isolation": "passed",
                     "dedicated_auth": "checked_at_admission",
                     "allowance": "checked_at_admission",
                     "start_at": manifest.get("start_at"), "capability_review": state,
                     "controller_sha256": source, "docs_revision": manifest.get("docs_revision"),
                     "baselines": baselines, "observed_main": observed_main}
        if daytime:
            preflight["local_baseline"] = {"repository": repo, "head": direct["head"],
                                           "reviewed_dirty": [name for name, item in direct["files"].items() if item["dirty"]]}
        preflight["git_cache"] = cache_events
        request_identity = None
        if manager_client is not None and remote_request_id is None:
            request_digest = fingerprint([original_request, manifest.get("direct_checkout"), manager_transport, standing, boundary])
            request_identity = (manager_client, local_request_id or request_digest, request_digest)
        proposal = save_proposal(store, config, catalogue, manifest, ident=ident, preflight=preflight,
                                 request_identity=request_identity)
        log.update(stage="saved", proposal=ident, preflight=preflight)
        return proposal


def preflight(store, ident):
    row = store.one("SELECT details FROM proposal_preflights WHERE proposal=?", ident)
    if row is None:
        raise PolicyError("No preparation preflight for this proposal")
    return json.loads(row["details"])


def exact_proposal(store, ident, digest):
    row = store.one("SELECT * FROM proposals WHERE id=?", ident)
    if row is None or row["sha256"] != digest:
        raise PolicyError("Supply the full fingerprint of the exact reviewed proposal")
    config, manifest = json.loads(row["config"]), json.loads(row["manifest"])
    if digest != fingerprint([config, manifest, row["capabilities"]]):
        raise PolicyError("Stored proposal no longer matches its fingerprint")
    preflight(store, ident)
    if "codex_sha256" in manifest and manifest["codex_sha256"] != file_hash(Path(config["codex_binary"])):
        raise PolicyError("The reviewed Codex binary changed")
    if manifest["controller_sha256"] != controller_fingerprint():
        raise PolicyError("The reviewed controller installation changed")
    if "daytime_runtime_sha256" in manifest:
        from overnight_daytime_policy import installed_runtime_pin
        if manifest["daytime_runtime_sha256"] != installed_runtime_pin():
            raise PolicyError("The installed runtime differs from the exact daytime proposal")
    return row, config, manifest


def review_template(fields, manifest):
    checks, hosted = capability_requirements(manifest)
    evidence = {key: "" for key in sorted(checks)}
    if hosted:
        evidence["hosted_evidence"] = {name: "" for name in sorted(hosted)}
    if "direct_checkout" in manifest:
        evidence.update(local_checkout_scope="", scoped_archive_policy="")
    return {**fields, "expires_at_epoch": None, "evidence": evidence}


def capability_review(store, ident):
    draft = summary(store, ident)
    row, config, manifest = exact_proposal(store, ident, draft["sha256"])
    fields = review_fields(config, row["capabilities"], manifest["controller_sha256"],
                           needs_git=manifest["mode"] == "overnight")
    return review_template(fields, manifest)


def bind_oscar(store, operator, run_id, *, activate=True):
    spec = operator.oscar
    if spec is None:
        return "disabled"
    run = store.run(run_id) if run_id is not None else None
    if run and run["manifest"].get("development_profile") == "daytime":
        raise PolicyError("Daytime local bindings are independent of Oscar")
    staged = {"state": str(store.root), "run": run_id, "operator": str(operator.path),
              "enable_proposals": spec["enable_proposals"]}
    if binding := spec.get("documentation_binding"):
        staged["documentation_binding"] = binding
    if previous := spec.get("previous_run"):
        store.run(previous)
        staged["previous_run"] = previous
    minutes = spec.get("management_minutes", 0)
    manager_reviewed = run and run["manifest"].get("exhaustion_policy") == MANAGER_REVIEWED
    if activate and manager_reviewed and minutes != run["manifest"]["management_minutes"]:
        raise PolicyError("The local management settings differ from the approved proposal")
    if activate and minutes and run and run["deadline"] > time.time():
        # Anchor the grant to the first launch claim so a retry cannot extend it.
        receipt = store.one("SELECT occurred,message FROM events WHERE run=? AND kind='proposal_initial_launch' "
                            "ORDER BY id LIMIT 1", run_id)
        if receipt is None:
            raise PolicyError("The original launch grant is unavailable for Oscar rebinding")
        launched = receipt["occurred"]
        recorded = json.loads(receipt["message"])
        if manager_reviewed:
            start, until = recorded["manage_from"], recorded["manage_until"]
        else:
            start = None
            until = min(run["deadline"], launched + 60 * minutes, recorded["manage_until"])
        if until > time.time():
            def instant(epoch):
                return datetime.fromtimestamp(epoch, timezone.utc).isoformat().replace("+00:00", "Z")

            staged["management"] = {"run": run_id, "until_utc": instant(until) if start is not None
                                    else utc(until).replace("+00:00", "Z")}
            if start is not None:
                staged["management"]["from_utc"] = instant(start)
    path = private_path(spec["settings"])
    if path.exists() or path.is_symlink():
        private_file(path)
    with lock(path.with_name(path.name + ".lock")):
        before = None
        if path.exists():
            prior = read_object(path, limit=8192)
            if prior.get("operator") != str(operator.path) or prior.get("state") != str(store.root):
                raise PolicyError("Use a new Oscar settings path for this operator and controller state")
            before = path.read_bytes()
        write_atomic(path, (canonical(staged) + "\n").encode())
        if activate and (label := spec.get("launchd_label")):
            command = ["/bin/launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{label}"]
            try:
                env = {"PATH": "/usr/bin:/bin"}
                subprocess.run(command, check=True, timeout=15, capture_output=True, env=env)
                if port := spec.get("ready_port"):
                    subprocess.run(["/usr/bin/curl", "--noproxy", "*", "--fail", "--silent", "--show-error",
                                    "--retry", "5", "--retry-connrefused", "--max-time", "3", "--retry-max-time", "12",
                                    f"http://127.0.0.1:{port}/readyz"],
                                   check=True, timeout=15, capture_output=True, env=env)
            except (OSError, subprocess.SubprocessError):
                if before is None:
                    path.unlink()
                else:
                    write_atomic(path, before)
                    try:
                        subprocess.run(command, check=True, timeout=15, capture_output=True, env=env)
                    except (OSError, subprocess.SubprocessError):
                        raise PolicyError("Oscar service reload and recovery failed. Its previous settings were restored") from None
                raise PolicyError("Oscar service reload failed. The previous binding was restored") from None
            return "reloaded"
    return "staged"


def recheck_sources(store, config, manifest, until, *, progress=lambda _: None, check=None,
                    cache_event=lambda _: None):
    from overnight_checkout import verify_prepared_docs
    verify_prepared_docs(config, manifest)
    git = transport(store, config, until, check=check or (lambda: None), cache_event=cache_event)
    allow_advance = allows_baseline_advance(manifest)
    observed = {}
    for name, spec in manifest["repos"].items():
        progress(f"Rechecking pinned TEST repository {name}")
        with git.repository_cache(name) as cache:
            main = repository_baseline(git, name, spec, allow_advance=allow_advance)
            pinned = spec["baseline_revision"]
            observed[name] = main
            progress(f"{name}: authorised baseline {pinned}; observed TEST main {main}")
            synchronise_baseline(git, cache, name, main, pinned, progress=progress)
            git.verify_agents(cache, name, pinned, spec)
    if config["docs_checkout"] == str(git.cache_path(config["docs_repo"])):
        verify_docs(git, manifest, progress=progress)
    return observed


def approve_proposal(store, ident, digest, evidence):
    row = store.one("SELECT config,manifest,sha256,run FROM proposals WHERE id=?", ident)
    if row and not row["run"] and row["sha256"] == digest and store.one(
            "SELECT 1 FROM proposal_preflights WHERE proposal=?", ident):
        _, config, manifest = exact_proposal(store, ident, digest)
        if manifest.get("development_profile") == "daytime":
            raise PolicyError("Use launch-run to approve and launch the exact daytime proposal")
        if manifest["mode"] == "overnight":
            with record_invocation(store.root, "authorise-proposal") as (log, _, progress):
                log["proposal"] = ident
                log["git_cache"] = []
                log["observed_main"] = recheck_sources(store, config, manifest, deadline(manifest["deadline"]),
                                                       progress=progress, cache_event=log["git_cache"].append)
                result = authorise(store, ident, digest, evidence)
                log.update(result)
                return result
    return authorise(store, ident, digest, evidence)


def confirm_local_operation(operation, identity, digest):
    """Require the operator to act in the macOS GUI. stdin and RPC cannot confirm."""
    if not sys.stdin.isatty():
        raise PolicyError("Run this command in the operator's local Terminal")
    script = (
        'on run argv\n'
        'display dialog ("Review in Terminal before approving." & return & item 1 of argv & return & '
        'item 2 of argv & return & item 3 of argv) with title "UK AQ Development Controller" '
        'buttons {"Cancel", "Approve TEST run"} default button "Cancel" cancel button "Cancel" giving up after 90\n'
        'if button returned of result is "Approve TEST run" then return "approved"\n'
        'end run'
    )
    result = subprocess.run(["/usr/bin/osascript", "-e", script, operation, identity, digest],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={"PATH": "/usr/bin:/bin"}, timeout=95, check=False)
    if result.returncode or result.stdout.strip() != b"approved":
        raise PolicyError("The operator did not confirm the exact TEST run")


def require_daytime_launch(store, run):
    if run["manifest"].get("development_profile") != "daytime":
        return
    receipt = store.one("""SELECT p.id,p.sha256,e.message FROM proposals p JOIN events e ON e.run=p.run
                           WHERE p.run=? AND e.kind='proposal_initial_launch'""", run["id"])
    if receipt is None:
        raise PolicyError("Use the exact locally confirmed or standing daytime launch")
    claim = json.loads(receipt["message"])
    if claim.get("proposal") != receipt["id"] or claim.get("sha256") != receipt["sha256"]:
        raise PolicyError("Daytime launch receipt differs from the approved proposal")
    if "daytime_evidence_queries" in run["manifest"]:
        if claim.get("daytime_evidence_sha256") != fingerprint(run["manifest"]["daytime_evidence_queries"]):
            raise PolicyError("Daytime TEST evidence lacks its exact local operator task confirmation")
        evidence_authority(run, proposal_sha256=receipt["sha256"])
        return
    if "daytime_boundary_sha256" in claim:
        admission = store.one("SELECT message FROM events WHERE run=? AND kind='automatic_daytime_admission'",
                              run["id"])
        boundary = claim["daytime_boundary_sha256"]
        accepted = json.loads(admission["message"]) if admission else {}
        manifest = run["manifest"]
        capabilities = manifest.get("daytime_capabilities")
        capability_pin = fingerprint([capabilities, manifest["operations"]]) if capabilities is not None else None
        if (manifest.get("daytime_boundary_sha256") != boundary
                or (capabilities is None and manifest["operations"])
                or accepted.get("daytime_capabilities_sha256") != capability_pin
                or claim.get("daytime_capabilities_sha256") != capability_pin
                or accepted.get("daytime_boundary_sha256") != boundary
                or accepted.get("sha256") != receipt["sha256"] or accepted.get("proposal") != receipt["id"]
                or accepted.get("client") != run["manifest"].get("manager_client")
                or run["config"].get("authority")):
            raise PolicyError("Persistent daytime launch is missing its exact standing admission receipt")
        from overnight_daytime_policy import installed_runtime_pin
        if run["manifest"].get("daytime_runtime_sha256") != installed_runtime_pin():
            raise PolicyError("The installed runtime differs from the exact daytime admission")
        return
    review_path = run["config"].get("authority")
    if not review_path:
        raise PolicyError("Direct checkout capability approval is missing")
    review = read_object(review_path, limit=32000)
    expiry = review.get("expires_at_epoch")
    required = capability_requirements(run["manifest"])[0] | {"local_checkout_scope", "scoped_archive_policy"}
    if (review.get("scope_sha256") != run["scope_hash"] or
            review.get("controller_sha256") != run["manifest"]["controller_sha256"] or
            review.get("codex_sha256") != file_hash(Path(run["config"]["codex_binary"])) or
            type(expiry) not in (int, float) or not run["deadline"] <= expiry <= time.time() + 7 * 86400 or
            not reviewed_checks(review.get("evidence"), required)):
        raise PolicyError("Direct checkout capability approval is expired or differs from the run")


@contextmanager
def current_queue_authority(store, run, *, initial):
    """Keep active policy stable through the admission transition, reusing exact proposal evidence."""
    if "documentation" in run["manifest"]:
        from overnight_documentation import admission_authority
        with admission_authority(store, run, initial=initial) as evidence:
            yield evidence
        return
    require_daytime_launch(store, run)
    if initial:
        from overnight_checkout import verify_prepared_docs
        verify_prepared_docs(run["config"], run["manifest"])
    receipt = store.one("SELECT message FROM events WHERE run=? AND kind='automatic_daytime_admission'", run["id"])
    if not receipt or not initial:
        yield
        return
    from overnight_daytime_policy import active, eligible
    accepted = json.loads(receipt["message"])
    if not all(key in accepted for key in ("operator", "transport", "policy_sha256")):
        raise PolicyError("Queued automatic job lacks current standing authority evidence")
    operator = Operator(accepted["operator"])
    row, _, manifest = exact_proposal(store, accepted["proposal"], accepted["sha256"])
    with active(store, operator) as (policy, boundary):
        if policy["id"] != accepted["policy_id"] or fingerprint(policy) != accepted["policy_sha256"]:
            raise PolicyError("Queued standing daytime authority changed")
        eligible(store, operator, policy, boundary, row, manifest, accepted["client"], accepted["transport"],
                 exclude_run=run["id"])
        if "air_baseline" in manifest:
            from overnight_delegation_baseline import compare, _observe_locked
            direct = manifest["direct_checkout"]
            broad = direct.get("source_mode") == "repository"
            repo = manifest["tasks"][0]["repo"]
            writes = [] if broad else manifest["repos"][repo]["write"]
            reads = [] if broad else sorted(set(direct["files"]) - set(writes))
            observed = _observe_locked(operator, repo, writes, reads)
            from overnight_toolbox_source import require_selected_docs_revision
            require_selected_docs_revision(observed["docs_revision"], manifest["docs_revision"])
            if compare(manifest["air_baseline"], observed)["status"] != "matched":
                raise PolicyError("Queued Air and Pro scoped baselines no longer match")
        yield


def launch_run(store, operator, ident, digest, spawn, *, caffeinate, automatic_client=None,
               remote_baseline=None, manager_transport=None):
    from overnight_daytime_policy import active, eligible
    if automatic_client is not None:
        saved = store.one("SELECT p.run,e.message FROM proposals p JOIN events e ON e.run=p.run "
                          "WHERE p.id=? AND p.sha256=? AND e.kind='automatic_daytime_admission'", ident, digest)
        if saved and all(json.loads(saved["message"]).get(k) == v for k, v in
                         {"client": automatic_client, "proposal": ident, "sha256": digest}.items()):
            from overnight_queue import queue_status
            return {"run": saved["run"], "proposal": ident, "status": queue_status(store, saved["run"], client=automatic_client)["status"],
                    "admission": "already_claimed"}
    policy_context = active(store, operator) if automatic_client is not None else nullcontext((None, None))
    with (record_invocation(store.root, "launch-run") as (log, _, progress),
          lock(store.root / "initial-launch.lock"), policy_context as (standing, boundary)):
        delegation_timings = log.setdefault("delegation_timings", {})
        row, config, manifest = exact_proposal(store, ident, digest)
        until = deadline(manifest["deadline"])
        if until <= time.time():
            raise PolicyError("Deadline has already passed")
        daytime = manifest.get("development_profile") == "daytime"
        execution_capacity(store)
        if automatic_client is not None and row["run"]:
            prior = store.one("SELECT message FROM events WHERE run=? AND kind='automatic_daytime_admission'", row["run"])
            if prior and all(json.loads(prior["message"]).get(k) == v for k, v in
                             {"client": automatic_client, "proposal": ident, "sha256": digest}.items()):
                from overnight_queue import queue_status
                return {"run": row["run"], "proposal": ident, "status": queue_status(store, row["run"])["status"],
                        "admission": "already_claimed"}
        if automatic_client is not None:
            if not daytime:
                raise PolicyError("Standing authority admits only direct daytime work")
            eligible(store, operator, standing, boundary, row, manifest, automatic_client, manager_transport)
            if "air_baseline" in manifest:
                if remote_baseline is None or remote_baseline != manifest["air_baseline"]:
                    if isinstance(remote_baseline, dict):
                        from overnight_toolbox_source import require_selected_docs_revision
                        require_selected_docs_revision(remote_baseline.get("docs_revision"), manifest["docs_revision"])
                    raise PolicyError("Air scoped baseline changed after preparation")
                from overnight_delegation_baseline import compare, observe
                direct = manifest["direct_checkout"]
                broad = direct.get("source_mode") == "repository"
                writes = [] if broad else manifest["repos"][manifest["tasks"][0]["repo"]]["write"]
                reads = [] if broad else sorted(set(direct["files"]) - set(writes))
                observed = observe(operator, manifest["tasks"][0]["repo"], writes, reads,
                                   timings=delegation_timings)
                from overnight_toolbox_source import require_selected_docs_revision
                require_selected_docs_revision(observed["docs_revision"], manifest["docs_revision"])
                if compare(remote_baseline, observed)["status"] != "matched":
                    raise PolicyError("Air and Pro scoped TEST checkout baselines differ at admission")
        elif daytime:
            if "daytime_capabilities" in manifest:
                raise PolicyError("Use automatic admission for the exact reviewed standing capabilities")
            operation = ("Confirm task-scoped TEST evidence reads and launch" if manifest["operations"]
                         else "Launch daytime TEST proposal")
            if manifest["operations"]:
                # Expose the bounded actions to the operator before the dialog. The exact
                # digest also covers the repo, source baseline, adapter and target pins.
                print(canonical({name: {"target": spec["target"], "resource": spec["resource"],
                                        "queries": manifest["daytime_evidence_queries"][name]}
                                 for name, spec in manifest["operations"].items()}), file=sys.stderr)
            confirm_local_operation(operation, ident, digest)
        window = management_window(operator, manifest, time.time())
        if row["run"]:
            run_id = row["run"]
            if store.one("SELECT 1 FROM events WHERE run=? AND kind='proposal_initial_launch'", run_id):
                if automatic_client is not None:
                    prior = store.one("""SELECT message FROM events WHERE run=? AND kind='automatic_daytime_admission'
                                         ORDER BY id DESC LIMIT 1""", run_id)
                    if prior:
                        receipt = json.loads(prior["message"])
                        if (receipt.get("client"), receipt.get("proposal"), receipt.get("sha256")) == (
                                automatic_client, ident, digest):
                            return {"run": run_id, "proposal": ident, "status": store.run(run_id)["status"],
                                    "admission": "already_claimed"}
                raise PolicyError("Initial launch was already claimed. Inspect its status before any recovery")
            with store.tx():
                store.assert_open(run_id)
            if store.one("SELECT 1 FROM invocations WHERE run=?", run_id):
                raise PolicyError("This run already started. Use the controller's ordinary recovery commands")
        scheduled = "start_at" in manifest
        # initial-launch.lock already serializes inert submission and installer activation.
        # Only overnight source preparation needs the controller execution lock.
        submission_scope = (nullcontext() if daytime else lock(store.root / "controller.lock", shared=True))
        with submission_scope:
            from overnight_checkout import verify_prepared_docs
            verify_prepared_docs(config, manifest)
            if daytime:
                # The worker repeats exact validation after it owns the exclusive
                # checkout reservation, which allows safe queued work.
                log["delegation_timings"] = dict(delegation_timings)
            if manifest["mode"] == "overnight":
                log["git_cache"] = []
                log["observed_main"] = recheck_sources(store, config, manifest, until, progress=progress,
                                                       cache_event=log["git_cache"].append)
            boundary_pin = fingerprint(boundary) if boundary is not None else None
            task_evidence = "daytime_evidence_queries" in manifest
            if task_evidence:
                registered = operator.catalogue()["operations"]
                if not set(manifest["operations"]) <= set(registered):
                    raise PolicyError("A confirmed TEST evidence capability is no longer registered")
                selected = {name: registered[name] for name in manifest["operations"]}
                reviewed = catalogue_review(config, {"defaults": {}, "repositories": {}, "operations": selected},
                                            store.root, cache=True)
                if reviewed["operations"] != manifest["operations"]:
                    raise PolicyError("Registered TEST evidence scope changed; prepare a new exact task")
            review_path = (operator.review_path if boundary_pin is None and not task_evidence
                           and requires_evidence(manifest) else None)
            if review_path:
                fields = review_fields(config, row["capabilities"], manifest["controller_sha256"],
                                       needs_git=manifest["mode"] == "overnight")
                if not review_current(operator, fields, manifest):
                    raise PolicyError("Complete or refresh the matching operator capability review")
            if row["run"] and daytime:
                previously_approved = store.run(run_id)
                if bool(previously_approved["config"].get("authority")) != (boundary_pin is None):
                    raise PolicyError("The existing exact run cannot change its approved capability mode")
            if not row["run"]:
                run_id = authorise(store, ident, digest, review_path, operator_confirmed=daytime,
                                   daytime_boundary=boundary_pin,
                                   controller_locked=True)["run"]
            approved = store.run(run_id)
            if manifest["mode"] == "overnight":
                require_authority(approved)
            if "daytime_capabilities" not in manifest:
                evidence_authority(approved, proposal_sha256=digest)
            log.update(proposal=ident, run=run_id)
            minutes = operator.oscar.get("management_minutes", 0) if operator.oscar and not daytime else 0
            with store.tx():
                store.assert_open(run_id)
                if scheduled:
                    store.set_scheduled_wait(run_id, "waiting_for_start_time")
                grant = {"manage_from": window[0], "manage_until": window[1]} if window else {
                    "manage_until": min(until, time.time() + minutes * 60)}
                if boundary_pin is not None:
                    grant["daytime_boundary_sha256"] = boundary_pin
                capability_receipt = {}
                if "daytime_capabilities" in manifest:
                    capability_receipt["daytime_capabilities_sha256"] = fingerprint(
                        [manifest["daytime_capabilities"], manifest["operations"]])
                    grant.update(capability_receipt)
                if task_evidence:
                    grant["daytime_evidence_sha256"] = fingerprint(manifest["daytime_evidence_queries"])
                store.event(run_id, "proposal_initial_launch", canonical({"proposal": ident, "sha256": digest, **grant}))
                if automatic_client is not None:
                    store.event(run_id, "automatic_daytime_admission", canonical({"policy_id": standing["id"],
                                                                                  "client": automatic_client,
                                                                                  "operator": str(operator.path),
                                                                                  "transport": manager_transport,
                                                                                  "policy_sha256": fingerprint(standing),
                                                                                  "proposal": ident, "sha256": digest,
                                                                                  **capability_receipt,
                                                                                  **({"daytime_boundary_sha256": boundary_pin}
                                                                                     if boundary_pin is not None else {})}))
                if daytime:
                    enqueue_run(store, run_id, locked=True)
                    result = {"run": run_id, "status": "queued", "admission": "queued"}
                else:
                    from overnight_queue import request_overnight
                    result = request_overnight(store, run_id, locked=True)
        if scheduled:
            result["start_at"] = manifest["start_at"]
        log.update(result)
        try:
            result["oscar_binding"] = "independent_local" if daytime else bind_oscar(store, operator, run_id)
        except (OSError, ValueError, sqlite3.Error) as exc:
            result.update(oscar_binding="failed", oscar_error=clean(exc, 250))
        log.update(result)
        if automatic_client is not None and delegation_timings:
            result["performance"] = {"delegation_timings": dict(delegation_timings)}
            log["performance"] = result["performance"]
        return result


def bind_launched(store, operator, ident, digest):
    row, _, _ = exact_proposal(store, ident, digest)
    run = row["run"]
    if not run:
        raise PolicyError("No initial launch recorded for this proposal")
    receipt = store.one("SELECT message FROM events WHERE run=? AND kind='proposal_initial_launch' ORDER BY id LIMIT 1", run)
    if receipt:
        launch = json.loads(receipt["message"])
        if launch.get("proposal") != ident or launch.get("sha256", digest) != digest:
            raise PolicyError("The initial launch receipt belongs to a different proposal")
    elif not store.one("SELECT 1 FROM events WHERE run=? AND kind='proposal_launched'", run):
        raise PolicyError("No initial launch recorded for this proposal")
    return {"run": run, "oscar_binding": bind_oscar(store, operator, run)}
