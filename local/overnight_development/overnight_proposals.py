"""Compile Oscar's bounded requests into drafts for explicit operator authorisation."""
from contextlib import nullcontext
from copy import deepcopy
from datetime import datetime, time as wall_time, timedelta, timezone
import hashlib
import json
from pathlib import Path
import time
from uuid import uuid4

from overnight_isolation import capture, minimal_env
from overnight_policy import (LONDON, PolicyError, REVISION, SHARED_FINDINGS, SHARED_FINDINGS_SCOPE,
                              SINGLE_OBJECTIVE_FINDINGS_SCOPE, canonical, deadline,
                              file_hash, fingerprint, keys, load_json, private_file, registered_repository,
                              relative, reviewed_repository_aliases, slug, start_epoch, utc,
                              validate_config, validate_manifest)
from overnight_state import lock, write_atomic


def reviewed_instruction_pins(checkout, review, root):
    revision = review["revision"]
    if not REVISION.fullmatch(revision):
        raise PolicyError("Provide the exact commit whose repository instructions the operator reviewed")
    paths = review.get("paths", [])
    if not isinstance(paths, list) or len(paths) > 60:
        raise PolicyError("Use up to 60 reviewed instruction paths")
    env = minimal_env(root)
    hashes = {}
    for item in ["AGENTS.md", *paths]:
        path = relative(item)
        if path.name not in {"AGENTS.md", "AGENTS.override.md"}:
            raise PolicyError("Review may pin only repository instruction files")
        code, body = capture(["/usr/bin/git", "cat-file", "blob", f"{revision}:{path}"],
                             checkout, env, 10, limit=65_536, structured=True)
        if code or len(body) > 65_536:
            raise PolicyError(f"Could not read pinned instructions: {path}")
        hashes[str(path)] = hashlib.sha256(body).hexdigest()
    root_pin = hashes.pop("AGENTS.md")
    return {"agents_sha256": root_pin, "agents_files": hashes}


def catalogue_review(config, catalogue, root, *, cache=False):
    """Resolve trusted local adapters and retain the reviewed instruction identities."""
    keys(catalogue, ("defaults", "repositories", "operations"), ("objectives", "usage_profiles", "local_system_docs"))
    if not isinstance(catalogue["repositories"], dict) or not isinstance(catalogue["operations"], dict):
        raise PolicyError("Catalogue repositories and operations must be named objects")
    for name, entry in catalogue["repositories"].items():
        slug(name)
        keys(entry, ("policy",), ("review", "local_checkout", "daytime_checks"))
        if "review" not in entry:
            continue
        review = entry["review"]
        keys(review, ("revision",), ("checkout", "paths"))
        if cache:
            review.pop("checkout", None)
            continue
        if "checkout" not in review:
            raise PolicyError("Use the automatic preparation workflow for reviewed repositories without a legacy checkout")
        repo = Path(review["checkout"]).expanduser().resolve(strict=True)
        env = minimal_env(root)
        code, remote = capture(["/usr/bin/git", "config", "--local", "--no-includes", "--get", "remote.origin.url"],
                               repo, env, 10)
        if code or remote.decode().strip() != f'https://github.com/{config["test_owner"]}/{name}.git':
            raise PolicyError(f"Unexpected TEST origin for instruction review of {name}")
        pins = reviewed_instruction_pins(repo, review, root)
        review["checkout"] = str(repo)
        policy = entry["policy"]
        policy["agents_sha256"] = pins["agents_sha256"]
        if pins["agents_files"]:
            policy["agents_files"] = pins["agents_files"]
    for name, op in catalogue["operations"].items():
        slug(name)
        path = Path(op["adapter"]).expanduser().resolve(strict=True)
        digest = file_hash(path)
        if op.get("sha256", digest) != digest:
            raise PolicyError(f"Pinned operation adapter changed: {name}")
        op.update(adapter=str(path), sha256=digest)
    return catalogue


def resolve_catalogue(store, config, catalogue, *, cache=False, return_aliases=False,
                      requested_docs_revision=None, contracts=()):
    config = validate_config(deepcopy(config), store.root, fill_tool_hashes=True)
    catalogue = deepcopy(catalogue)
    toolbox = catalogue.get("toolbox", {})
    resolved = toolbox.get("resolved_catalogue") if isinstance(toolbox, dict) else None
    aliases = reviewed_repository_aliases(resolved, catalogue, config["test_owner"])
    docs_authority = None
    # Legacy scratch-only manifests may have no registered documentation at all.
    # A configured registration, overnight proposal, or explicit revision must
    # resolve through the ordinary authoritative checkout.
    if (resolved is not None or catalogue.get("local_system_docs") or config.get("docs_checkout")
            or catalogue["defaults"]["mode"] == "overnight" or requested_docs_revision is not None):
        from overnight_toolbox_source import capture_docs_authority, registered_docs_git
        reader = registered_docs_git(catalogue, config, store.root)
        docs_authority = capture_docs_authority(reader, requested_docs_revision, contracts)
        catalogue["local_system_docs"] = docs_authority["root"]
        catalogue["defaults"]["docs_revision"] = docs_authority["revision"]
    else:
        catalogue["defaults"].pop("docs_revision", None)
    # The local manager's standalone sources and promotion reviews convey no executor authority.
    catalogue.pop("toolbox", None)
    catalogue = catalogue_review(config, catalogue, store.root, cache=cache)
    return (config, catalogue, aliases, docs_authority) if return_aliases else (config, catalogue)


def propose(store, config, catalogue, request):
    if "start_at" in request:
        raise PolicyError("Use prepare-run for scheduled initial startup")
    config, catalogue, aliases, authority = resolve_catalogue(
        store, config, catalogue, return_aliases=True, requested_docs_revision=request.get("docs_revision"))
    manifest = compile_manifest(config, catalogue, request, store.root, repository_aliases=aliases)
    if authority is not None:
        manifest["docs_authority"] = authority
        from overnight_checkout import verify_prepared_docs
        verify_prepared_docs(config, manifest)
    return save_proposal(store, config, catalogue, manifest)


def compile_manifest(config, catalogue, request, root, *, provisional=False, prepared=None, repository_aliases=None):
    keys(request, ("repositories", "tasks"), ("operations", "deadline", "reserves", "reasoning_effort", "start_at", "docs_revision",
                                             *(("templates",) if prepared is not None else ())))
    defaults = catalogue["defaults"]
    keys(defaults, ("mode", "usage", "turns_per_task", "experiments_per_task", "max_tasks", "exclusions"),
         ("docs_revision", "deadline", "deadline_local", "reasoning_effort"))
    tasks = deepcopy(request["tasks"])
    if isinstance(tasks, list):
        for task in tasks:
            if isinstance(task, dict) and "repo" in task:
                task["repo"] = registered_repository(task["repo"], catalogue["repositories"],
                                                       config["test_owner"], aliases=repository_aliases)
    manifest = {"version": 1, **deepcopy(defaults), "tasks": tasks, "shared_findings": SHARED_FINDINGS}
    if prepared is not None:
        manifest.update(prepared, templates=request["templates"])
    if "start_at" in request:
        manifest["start_at"] = datetime.fromtimestamp(start_epoch(request["start_at"]), timezone.utc).isoformat()
    if "reasoning_effort" in request:
        manifest["reasoning_effort"] = request["reasoning_effort"]
    elif manifest["mode"] == "overnight":
        manifest.setdefault("reasoning_effort", "medium")
    local_default = manifest.pop("deadline_local", None)
    manifest["deadline"] = request.get("deadline") or defaults.get("deadline")
    if not manifest["deadline"] and local_default:
        now = datetime.now(LONDON)
        clock = wall_time.fromisoformat(local_default)
        if clock.tzinfo is not None:
            raise PolicyError("Catalogue deadline_local must be a London wall time, such as 06:00")
        future = datetime.combine(now.date(), clock)
        if future <= now.replace(tzinfo=None):
            future += timedelta(days=1)
        manifest["deadline"] = future.isoformat()
    if not manifest["deadline"]:
        raise PolicyError("Enter a London deadline or set a catalogue deadline")
    if "reserves" in request:
        keys(request["reserves"], (), ("five_hour", "weekly"))
        if manifest["usage"]["mode"] != "required":
            raise PolicyError("Reserves require monitored allowance")
        for window, value in request["reserves"].items():
            if type(value) not in {int, float} or value < manifest["usage"][window]["reserve"]:
                raise PolicyError("Requested reserve is below the approved minimum")
            manifest["usage"][window]["reserve"] = value
    manifest["repos"] = {}
    if not isinstance(request["repositories"], dict):
        raise PolicyError("Select named repository profiles")
    for name, selection in request["repositories"].items():
        keys(selection, (), ("branch", "git", "checks", "baseline_revision"))
        repository = registered_repository(name, catalogue["repositories"], config["test_owner"],
                                           aliases=repository_aliases)
        if repository in manifest["repos"]:
            raise PolicyError("Select each registered repository only once")
        entry = catalogue["repositories"].get(repository)
        if not entry:
            raise PolicyError(f"Repository profile is unavailable: {name}")
        base = deepcopy(entry["policy"])
        git = selection.get("git", [])
        checks = selection.get("checks", list(base.get("checks", {})))
        if (not isinstance(git, list) or not set(git) <= set(base["git"])
                or not isinstance(checks, list) or set(checks) != base.get("checks", {}).keys()):
            raise PolicyError("Select a supported Git subset and keep the profile's required structural checks")
        base["git"] = git
        if "branch" in selection:
            base["branch"] = selection["branch"]
        if "baseline_revision" in selection:
            base["baseline_revision"] = selection["baseline_revision"]
        manifest["repos"][repository] = base
    requested_ops = request.get("operations", [])
    if not isinstance(requested_ops, list) or any(name not in catalogue["operations"] for name in requested_ops):
        raise PolicyError("Select approved operation names")
    manifest["operations"] = {name: catalogue["operations"][name] for name in requested_ops}
    return validate_manifest(manifest, config, root, provisional=provisional)


def save_proposal(store, config, catalogue, manifest, *, ident=None, preflight=None, request_identity=None):
    capabilities = capability_fingerprint(config, catalogue, manifest)
    digest = fingerprint([config, manifest, capabilities])
    ident = ident or uuid4().hex
    with store.tx():
        if request_identity is None and manifest.get("delegation_request_id"):
            request_id = manifest["delegation_request_id"]
            request_identity = (manifest["manager_client"], request_id, request_id)
        if request_identity is not None:
            client, request_id, request_digest = request_identity
            existing = store.one("SELECT target,request_sha256 FROM queue_requests WHERE client=? AND request_id=?", client, request_id)
            if existing:
                if existing["request_sha256"] != request_digest:
                    raise PolicyError("Initial request identity was reused with different content or scope")
                return summary(store, existing["target"])
            store.update("INSERT INTO queue_requests VALUES (?,?,?,?)", client, request_id, request_digest, ident)
        store.update("INSERT INTO proposals (id,created,config,manifest,capabilities,sha256) VALUES (?,?,?,?,?,?)",
                     ident, time.time(), canonical(config), canonical(manifest), capabilities, digest)
        if preflight is not None:
            store.update("INSERT INTO proposal_preflights (proposal,details) VALUES (?,?)", ident, canonical(preflight))
    return summary(store, ident)


def capability_fingerprint(config, catalogue, manifest):
    # Current committed authority is pinned to each proposal, independently of
    # persistent machine capabilities.
    permissions = deepcopy(catalogue)
    permissions["defaults"].pop("docs_revision", None)
    if manifest.get("development_profile") != "daytime":
        return fingerprint([config, permissions])
    if "permission_ceiling" in manifest:
        repo = manifest["tasks"][0]["repo"]
        permissions["repositories"][repo]["policy"] = manifest["permission_ceiling"]
    for entry in permissions["repositories"].values():
        entry.pop("review", None)
    return fingerprint([config, permissions])


def summary(store, ident):
    row = store.one("SELECT * FROM proposals WHERE id=?", ident)
    if not row:
        raise PolicyError("Unknown run proposal")
    manifest = json.loads(row["manifest"])
    config = json.loads(row["config"])
    direct = manifest.get("direct_checkout")
    public_direct = ({"source_mode": "repository", "head": direct["head"],
                      "inventory_sha256": fingerprint(direct["files"]),
                      "pre_existing_edits": sum(bool(item["dirty"]) for item in direct["files"].values())}
                     if direct and direct.get("source_mode") == "repository" else
                     {key: value for key, value in direct.items()
                      if key not in ("identity", "git_identity", "docs_identity")}
                     if direct else None)
    return {"proposal": ident, "sha256": row["sha256"],
            **({"direct_checkout": public_direct} if direct else {}), "capabilities_sha256": row["capabilities"],
            "created_at": utc(row["created"]), "authorised_run": row["run"],
            "deadline": manifest["deadline"], "start_at": manifest.get("start_at"), "mode": manifest["mode"],
            "baseline_policy": manifest.get("baseline_policy", "strict"),
            "exhaustion_policy": manifest.get("exhaustion_policy", "autonomous"),
            "management_minutes": manifest.get("management_minutes"),
            "follow_up_templates": manifest.get("templates", []),
            "historical_findings": manifest.get("historical_findings", {}),
            "action_delivery": config.get("action_delivery", "direct"),
            "codex_model": config.get("codex_model"), "codex_speed": config.get("codex_speed"),
            "development_profile": manifest.get("development_profile"), "usage_phase": manifest.get("usage_phase"),
            "manager_account": manifest.get("manager_account"), "reasoning_effort": manifest.get("reasoning_effort"),
            "shared_findings": {
                "policy": None if manifest.get("development_profile") == "daytime" else manifest.get("shared_findings"),
                "scope": (SINGLE_OBJECTIVE_FINDINGS_SCOPE if manifest.get("development_profile") == "daytime" else
                          SHARED_FINDINGS_SCOPE if manifest.get("shared_findings") else "Disabled for this legacy proposal.")
            },
            "usage": manifest["usage"], "docs_revision": manifest.get("docs_revision"),
            "docs_files": (direct["docs_files"] if direct and "docs_files" in direct
                           else manifest.get("docs_authority", {}).get("files", {})),
            "objectives": manifest["tasks"], "exclusions": manifest["exclusions"],
            "budgets": {key: manifest[key] for key in ("turns_per_task", "experiments_per_task", "max_tasks")},
            "repositories": {name: {key: spec[key] for key in ("branch", "git", "read", "write", "checks", "agents_sha256", "agents_files", "baseline_revision")
                                     if key in spec} for name, spec in manifest["repos"].items()},
            "operations": {name: {key: spec[key] for key in
                                  (("class", "repo", "target", "resource", "max_calls", "timeout")
                                   if "daytime_evidence_queries" in manifest or "daytime_capabilities" in manifest else
                                   ("class", "repo", "target", "resource", "adapter", "sha256", "scope", "max_calls", "timeout", "rollback"))}
                           for name, spec in manifest["operations"].items()},
            **({"standing_capabilities": {"local_execution": manifest["daytime_capabilities"]["local_execution"]}}
               if "daytime_capabilities" in manifest else {}),
            **({"daytime_evidence_queries": manifest["daytime_evidence_queries"]}
               if "daytime_evidence_queries" in manifest else {})}


def authorise(store, ident, digest, evidence_path=None, *, operator_confirmed=False, daytime_boundary=None,
              controller_locked=False):
    from overnight_remote import evidence_authority, require_authority
    reservation = nullcontext() if controller_locked else lock(store.root / "controller.lock", shared=True)
    with reservation, lock(store.root / "proposals.lock"):
        row = store.one("SELECT * FROM proposals WHERE id=?", ident)
        if not row or row["run"] or row["sha256"] != digest:
            raise PolicyError("Review the exact current, unauthorised proposal fingerprint")
        config = json.loads(row["config"])
        manifest = json.loads(row["manifest"])
        if fingerprint([config, manifest, row["capabilities"]]) != digest:
            raise PolicyError("Stored proposal no longer matches its fingerprint")
        if manifest.get("development_profile") == "daytime" and not operator_confirmed:
            raise PolicyError("Daytime proposals require exact launch-run and local operator confirmation")
        validate_config(config, store.root)
        validate_manifest(manifest, config, store.root)
        from overnight_checkout import verify_prepared_docs
        verify_prepared_docs(config, manifest)
        has_evidence = any(op["class"] == "evidence" for op in manifest["operations"].values())
        if daytime_boundary is not None:
            if (manifest.get("development_profile") != "daytime"
                    or (manifest["operations"] and "daytime_capabilities" not in manifest)
                    or manifest.get("daytime_boundary_sha256") != daytime_boundary or evidence_path is not None):
                raise PolicyError("Persistent authority is outside the exact daytime proposal")
        elif "daytime_capabilities" in manifest:
            raise PolicyError("Standing capabilities require exact standing admission")
        elif manifest["mode"] == "overnight" or has_evidence or "direct_checkout" in manifest:
            if "daytime_evidence_queries" in manifest:
                # Only launch-run reaches this branch after the local Terminal dialog.
                verified = {"daytime_task_authority": 1, "proposal_sha256": digest,
                            "controller_sha256": manifest["controller_sha256"], "codex_sha256": manifest["codex_sha256"]}
            else:
                if not evidence_path:
                    raise PolicyError("Supply the operator-verified catalogue capability record")
                verified = load_json(private_file(evidence_path.expanduser()))
                if verified.get("capabilities_sha256") != row["capabilities"]:
                    raise PolicyError("Capability evidence is for a different catalogue")
                pin = manifest.get("controller_sha256")
                if pin:
                    from overnight_policy import controller_fingerprint
                    if verified.get("controller_sha256") != pin or pin != controller_fingerprint():
                        raise PolicyError("Capability evidence is for a different installed controller")
            directory = store.root / "proposal-authorities"
            directory.mkdir(mode=0o700, exist_ok=True)
            authority = directory / (ident + ".json")
            config["authority"] = str(authority)
            scope = fingerprint([config, manifest])
            write_atomic(authority, canonical({**verified, "scope_sha256": scope}).encode())
            run_authority = {"config": config, "manifest": manifest, "scope_hash": scope,
                             "deadline": deadline(manifest["deadline"])}
            if manifest["mode"] == "overnight":
                require_authority(run_authority)
            if has_evidence:
                evidence_authority(run_authority, proposal_sha256=digest)
        run = store.prepare(config, manifest, proposal=ident, controller_locked=True)
        return {"run": run, "scope_sha256": store.run(run)["scope_hash"], "proposal": ident}
