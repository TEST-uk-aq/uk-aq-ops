"""Operator-owned configuration and deterministic preparation of exact TEST proposals."""
from contextlib import contextmanager, nullcontext
from copy import deepcopy
import json
import math
import os
import sqlite3
from pathlib import Path
import subprocess
import sys
from threading import Event, Thread
import time
from uuid import uuid4

from overnight_codex import Codex
from overnight_isolation import verify_isolation
from overnight_policy import (
    LOCAL_PINNED_BASELINE, PolicyError, REVISION, WINDOWS, allows_baseline_advance, canonical, clean, contains_secret, controller_fingerprint,
    deadline, eligible_local_baselines, file_hash, fingerprint, integer, keys, overnight_auth_home, outside_sync,
    private_dir, private_file, rate_observation, reasoning_effort, slug, text, usage_available, usage_stop,
    utc, validate_manifest,
)
from overnight_proposals import (
    authorise, compile_manifest, resolve_catalogue, reviewed_instruction_pins, save_proposal, summary,
)
from overnight_remote import (
    GitTransport, capability_requirements, evidence_authority, require_authority, reviewed_checks, scoped_git_token,
)
from overnight_state import lock, unique_fields, write_atomic


def private_path(value):
    path = Path(text(value, "private path")).expanduser()
    resolved = outside_sync(path)
    if not path.is_absolute() or path != resolved:
        raise PolicyError("Use a canonical absolute private path")
    return resolved


def private_parent(path):
    parent = path.parent
    info = parent.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PolicyError("Use a private operator configuration directory")
    if any((ancestor / ".git").exists() for ancestor in (parent, *parent.parents)):
        raise PolicyError("Keep operator configuration outside Git working trees")


def read_object(path, *, private=True, limit=1_000_000):
    if private:
        path = private_file(private_path(str(path)))
        private_parent(path)
    with path.open("rb") as handle:
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        raise PolicyError("JSON exceeds its size limit")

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
        keys(data, ("version", "controller_config", "catalogue", "capability_review"), ("oscar",))
        if type(data["version"]) is not int or data["version"] != 1:
            raise PolicyError("Unsupported operator configuration")
        self.config_path = private_path(data["controller_config"])
        self.catalogue_path = private_path(data["catalogue"])
        self.review_path = private_path(data["capability_review"])
        private_parent(self.review_path)
        self.oscar = data.get("oscar")
        if self.oscar is not None:
            keys(self.oscar, ("settings", "enable_proposals"), ("management_minutes", "previous_run", "launchd_label", "ready_port"))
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


def compile_request(catalogue, request, ident):
    keys(request, ("objectives", "deadline", "reserves"), ("instructions", "reasoning_effort", "start_at"))
    text(request["deadline"], "London deadline", 40)
    keys(request["reserves"], tuple(WINDOWS))
    selections = request["objectives"]
    if not isinstance(selections, list) or not 1 <= len(selections) <= 100:
        raise PolicyError("Select at least one and at most 100 objectives")
    profiles = reviewed_objectives(catalogue)
    tasks, repos, operations = [], {}, set()
    common = text(request["instructions"], "run instructions", 2000) if "instructions" in request else None
    overnight = catalogue["defaults"]["mode"] == "overnight"
    for selection in selections:
        keys(selection, (), ("template", "free_form", "priority", "instructions", "reasoning_effort"))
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
        repo = slug(task["repo"])
        if repo not in catalogue["repositories"]:
            raise PolicyError("Select a reviewed repository profile")
        git = names(profile.get("git", []), 5, "Git permission")
        specs = repos.setdefault(repo, {"git": ["branch", "commit"] if overnight else []})
        specs["git"] = sorted(set(specs["git"]) | set(git))
        if overnight:
            specs["branch"] = "overnight/run-" + ident[:20]
        for operation in names(profile.get("operations", []), 20, "operation"):
            approved = catalogue["operations"].get(operation)
            if not approved or approved["repo"] != repo:
                raise PolicyError("Select a reviewed operation for this objective's repository")
            operations.add(operation)
        tasks.append(task)
    return {"repositories": repos, "tasks": tasks, "operations": sorted(operations),
            **({"start_at": request["start_at"]} if "start_at" in request else {}),
            "deadline": request["deadline"], "reserves": request["reserves"],
            "reasoning_effort": request.get("reasoning_effort", catalogue["defaults"].get("reasoning_effort", "medium"))}


@contextmanager
def record_invocation(root, action, *, failure_code=lambda _: 1):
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


def transport(store, config, until, *, check=lambda: None):
    def tick(**_):
        check()
        if time.time() >= until:
            raise PolicyError("Deadline has already passed")

    return GitTransport(store.root, config, scoped_git_token(config), tick, store=store)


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
    return (all(review.get(key) == val for key, val in expected.items())
            and type(expiry) in (int, float) and deadline(manifest["deadline"]) <= expiry <= time.time() + 7 * 86400
            and reviewed_checks(evidence, checks)
            and (not hosted or reviewed_checks(evidence.get("hosted_evidence"), hosted)))


def requires_evidence(manifest):
    return manifest["mode"] == "overnight" or any(op["class"] == "evidence" for op in manifest["operations"].values())


def prepare_run(store, operator, request):
    with record_invocation(store.root, "prepare-run") as (log, directory, progress):
        config, catalogue = operator.controller_config(), operator.catalogue()
        needs_git = catalogue["defaults"]["mode"] == "overnight"
        if needs_git:
            # Managed Git caches supersede the optional legacy documents checkout.
            config.pop("docs_checkout", None)
        config, catalogue = resolve_catalogue(store, config, catalogue, cache=needs_git)
        ident = uuid4().hex
        log["stage"] = "validating_request"
        compiled = compile_request(catalogue, request, ident)
        manifest = compile_manifest(config, catalogue, compiled, store.root, provisional=needs_git)
        until = deadline(manifest["deadline"])
        if manifest["usage"]["mode"] != "required" or until > time.time() + 7 * 86400:
            raise PolicyError("Use included allowance monitoring and a deadline within seven days")
        source = controller_fingerprint()
        manifest["controller_sha256"] = source
        log["stage"] = "checking_local_boundary_and_authentication"
        try:
            private_file(overnight_auth_home() / "auth.json")
        except FileNotFoundError:
            raise PolicyError("Dedicated overnight sign-in is missing. Run the local login preflight") from None
        verify_isolation(store.root)
        baselines, observed_main = {}, {}
        allow_advance = eligible_local_baselines(manifest)
        if allow_advance:
            manifest["baseline_policy"] = LOCAL_PINNED_BASELINE
        if needs_git:
            log["stage"] = "synchronising_test_sources"
            git = transport(store, config, until)
            for name, spec in manifest["repos"].items():
                review = catalogue["repositories"][name].get("review")
                if not review or not REVISION.fullmatch(review["revision"]):
                    raise PolicyError(f"Pin the operator-reviewed instruction revision for {name}")
                progress(f"Synchronising reviewed TEST repository {name}")
                with git.repository_cache(name) as cache:
                    main = repository_baseline(git, name, spec, allow_advance=allow_advance)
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
        capability = fingerprint([config, catalogue])
        expected = review_fields(config, capability, source, needs_git=needs_git)
        state = "not_applicable"
        if requires_evidence(manifest):
            state = "current" if review_current(operator, expected, manifest) else "operator_review_required"
        if state == "operator_review_required":
            template = directory / "capability-review.template.json"
            write_atomic(template, (json.dumps(review_template(expected, manifest), indent=2) + "\n").encode())
            log["capability_review_template"] = template.name
        preflight = {"proposal": ident, "checked_at": utc(), "status": "prepared", "isolation": "passed",
                     "dedicated_auth": "present",
                     "allowance": "checked_at_start" if "start_at" in manifest else "checked_at_launch",
                     "start_at": manifest.get("start_at"), "capability_review": state,
                     "controller_sha256": source, "docs_revision": manifest.get("docs_revision"),
                     "baselines": baselines, "observed_main": observed_main}
        proposal = save_proposal(store, config, catalogue, manifest, ident=ident, preflight=preflight)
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
    if manifest["controller_sha256"] != controller_fingerprint():
        raise PolicyError("The reviewed controller installation changed")
    return row, config, manifest


def review_template(fields, manifest):
    checks, hosted = capability_requirements(manifest)
    evidence = {key: "" for key in sorted(checks)}
    if hosted:
        evidence["hosted_evidence"] = {name: "" for name in sorted(hosted)}
    return {**fields, "expires_at_epoch": None, "evidence": evidence}


def capability_review(store, ident):
    draft = summary(store, ident)
    row, config, manifest = exact_proposal(store, ident, draft["sha256"])
    fields = review_fields(config, row["capabilities"], manifest["controller_sha256"],
                           needs_git=manifest["mode"] == "overnight")
    return review_template(fields, manifest)


def verify_included_allowance(store, config, policy):
    with lock(private_dir(Path(config["codex_home"])) / "overnight.lock"):
        with Codex(config, store.root, lambda: None) as codex:
            observed = rate_observation(codex.call("account/rateLimits/read", timeout=12),
                                        policy["bucket"], time.time())
    now = time.time()
    reason = usage_stop(observed, policy, now)
    if reason or not usage_available(observed, policy, now):
        raise PolicyError(reason or "Fresh included allowance is required in both windows")
    return observed


def bind_oscar(store, operator, run_id, *, activate=True):
    spec = operator.oscar
    if spec is None:
        return "disabled"
    run = store.run(run_id) if run_id is not None else None
    staged = {"state": str(store.root), "run": run_id, "operator": str(operator.path),
              "enable_proposals": spec["enable_proposals"]}
    if previous := spec.get("previous_run"):
        store.run(previous)
        staged["previous_run"] = previous
    minutes = spec.get("management_minutes", 0)
    if activate and minutes and run and run["deadline"] > time.time():
        # Anchor the grant to the first launch claim so a retry cannot extend it.
        receipt = store.one("SELECT occurred,message FROM events WHERE run=? AND kind='proposal_initial_launch'",
                            run_id)
        launched = receipt["occurred"]
        until = min(run["deadline"], launched + 60 * minutes, json.loads(receipt["message"])["manage_until"])
        if until > time.time():
            staged["management"] = {"run": run_id, "until_utc": utc(until).replace("+00:00", "Z")}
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


def recheck_sources(store, config, manifest, until, *, progress=lambda _: None, check=None):
    git = transport(store, config, until, **({"check": check} if check is not None else {}))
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
        if manifest["mode"] == "overnight":
            with record_invocation(store.root, "authorise-proposal") as (log, _, progress):
                log["proposal"] = ident
                log["observed_main"] = recheck_sources(store, config, manifest, deadline(manifest["deadline"]),
                                                       progress=progress)
                result = authorise(store, ident, digest, evidence)
                log.update(result)
                return result
    return authorise(store, ident, digest, evidence)


def launch_run(store, operator, ident, digest, spawn, *, caffeinate):
    with record_invocation(store.root, "launch-run") as (log, _, progress), lock(store.root / "initial-launch.lock"):
        row, config, manifest = exact_proposal(store, ident, digest)
        until = deadline(manifest["deadline"])
        if until <= time.time():
            raise PolicyError("Deadline has already passed")
        if row["run"]:
            run_id = row["run"]
            if store.one("SELECT 1 FROM events WHERE run=? AND kind='proposal_initial_launch'", run_id):
                raise PolicyError("Initial launch was already claimed. Inspect its status before any recovery")
            with store.tx():
                store.assert_open(run_id)
            if store.one("SELECT 1 FROM invocations WHERE run=?", run_id):
                raise PolicyError("This run already started. Use the controller's ordinary recovery commands")
        scheduled = "start_at" in manifest
        with (nullcontext() if scheduled else lock(store.root / "controller.lock")):
            if manifest["mode"] == "overnight":
                log["observed_main"] = recheck_sources(store, config, manifest, until, progress=progress)
            fields = review_fields(config, row["capabilities"], manifest["controller_sha256"],
                                   needs_git=manifest["mode"] == "overnight")
            review_path = operator.review_path if requires_evidence(manifest) else None
            if review_path and not review_current(operator, fields, manifest):
                raise PolicyError("Complete or refresh the matching operator capability review")
            if not scheduled:
                log["allowance"] = verify_included_allowance(store, config, manifest["usage"])
            if not row["run"]:
                run_id = authorise(store, ident, digest, review_path)["run"]
            approved = store.run(run_id)
            if manifest["mode"] == "overnight":
                require_authority(approved)
            evidence_authority(approved)
            log.update(proposal=ident, run=run_id)
            minutes = operator.oscar.get("management_minutes", 0) if operator.oscar else 0
            with store.tx():
                store.assert_open(run_id)
                if scheduled:
                    store.set_scheduled_wait(run_id, "waiting_for_start_time")
                store.event(run_id, "proposal_initial_launch",
                            canonical({"proposal": ident, "manage_until": min(until, time.time() + minutes * 60)}))
        # The runner acquires controller.lock itself and repeats its normal admission checks.
        try:
            result = spawn(store, run_id, caffeinate=caffeinate)
        except OSError:
            with store.tx():
                store.update("DELETE FROM events WHERE run=? AND kind='proposal_initial_launch'", run_id)
                store.update("UPDATE runs SET status='ready',phase=NULL WHERE id=? AND status='scheduled'", run_id)
            raise
        store.event(run_id, "proposal_launched", str(result["launcher_pid"]))
        if scheduled:
            result.update(start_at=manifest["start_at"], status=store.run(run_id)["status"])
        log.update(result)
        try:
            result["oscar_binding"] = bind_oscar(store, operator, run_id)
        except (OSError, ValueError, sqlite3.Error) as exc:
            result.update(oscar_binding="failed", oscar_error=clean(exc, 250))
        log.update(result)
        return result


def bind_launched(store, operator, ident, digest):
    row, _, _ = exact_proposal(store, ident, digest)
    run = row["run"]
    if not run or not store.one("SELECT 1 FROM events WHERE run=? AND kind='proposal_launched'", run):
        raise PolicyError("No initial launch recorded for this proposal")
    return {"run": run, "oscar_binding": bind_oscar(store, operator, run)}
