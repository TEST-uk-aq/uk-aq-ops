"""Private standing authority for bounded direct daytime TEST admission.

Only the local operator CLI activates or disables a reviewed policy. Interactive
MCP clients can inspect status and submit an exact eligible proposal, never
write policy or approval records.
"""
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import re
import time

from overnight_policy import (LONDON, WINDOWS, PolicyError, canonical, clean, contains_secret, deadline, evidence_profile, file_hash, fingerprint,
                              integer, is_within, keys, overnight_auth_home, private_dir, private_file, relative, slug,
                              text, validate_check_rules, validate_config)
from overnight_state import lock, unique_fields, write_atomic


# Bump when daytime isolation, protected-path or source/broker semantics materially change.
SECURITY_BOUNDARY_VERSION = 3
NATIVE_DEPENDENCY_PREFIXES = tuple(Path(path) for path in (
    "/opt/local/lib", "/opt/homebrew/Cellar", "/opt/homebrew/lib",
    "/usr/local/Cellar", "/usr/local/lib", "/Library/Developer/CommandLineTools/Library/Frameworks",
))
EXTENSIONS = {"read_only_evidence", "local_execution"}


def _private_json(path):
    path = Path(path)
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise PolicyError("Standing daytime policy is not a private ordinary file")
    private_file(path)
    parent = path.parent.stat()
    if parent.st_mode & 0o077 or parent.st_uid != os.getuid():
        raise PolicyError("Standing daytime policy directory must be private")
    raw = path.read_bytes()
    if len(raw) > 32768:
        raise PolicyError("Standing daytime policy exceeds its bounded size")
    value = json.loads(raw, object_pairs_hook=unique_fields)
    digest = fingerprint(value) if isinstance(value, dict) and value.get("version") == 3 else hashlib.sha256(raw).hexdigest()
    return value, digest


def validate(policy):
    shared = {"version", "id", "mode", "clients", "repositories", "checks", "archives",
                "models", "speeds", "efforts", "five_hour_reserve", "five_hour_buffer",
                "weekly_reserve", "weekly_buffer",
                "max_turns", "max_seconds", "max_jobs", "max_reserved_turns",
                "expires_at_epoch"}
    fields = {
        1: {"capabilities_sha256", "paths", "max_files", "max_read_files"},
        2: {"capabilities_sha256"},
        3: {"bindings"},
    }
    version = policy.get("version") if isinstance(policy, dict) else None
    extended = type(version) is int and version == 3 and bool(EXTENSIONS.intersection(policy))
    defaults = {"default_reasoning_effort"} if version == 3 and "default_reasoning_effort" in policy else set()
    if (type(version) is not int or version not in fields
            or set(policy) != shared | fields[version] | (EXTENSIONS if extended else set()) | defaults):
        raise PolicyError("Use the exact standing daytime policy schema")
    slug(policy["id"])
    if policy["mode"] not in ("manual", "automatic_bounded"):
        raise PolicyError("Select manual or automatic_bounded daytime mode")
    if type(policy["archives"]) is not bool:
        raise PolicyError("Specify exact standing archive eligibility")
    for key in ("clients", "repositories", "checks", "models", "speeds", "efforts",
                *(("paths",) if policy["version"] == 1 else ())):
        values = policy[key]
        if not isinstance(values, list) or (not values and not (version >= 2 and key == "checks")) or len(values) > 40:
            raise PolicyError("Standing policy lists must be finite and distinct")
        for value in values:
            if not isinstance(value, str) or len(value) > 160:
                raise PolicyError("Standing policy contains an invalid selector")
            if key == "paths":
                if relative(value).as_posix() != value:
                    raise PolicyError("Standing policy source ceiling is not canonical")
            elif key in ("clients", "repositories", "checks", "models"):
                slug(value)
                if contains_secret(value):
                    raise PolicyError("Standing policy selectors must be non-sensitive identifiers")
        if len(set(values)) != len(values):
            raise PolicyError("Standing policy lists must be distinct")
    if not set(policy["speeds"]) <= {"standard", "fast"} or not set(policy["efforts"]) <= {"medium", "high", "xhigh"}:
        raise PolicyError("Standing daytime speeds must be standard or fast and efforts must be medium, high or xhigh")
    if defaults and policy["default_reasoning_effort"] not in policy["efforts"]:
        raise PolicyError("default_reasoning_effort must be one of the permitted efforts")
    for key, ceiling in (("five_hour_reserve", 100), ("five_hour_buffer", 100),
                         ("weekly_reserve", 100), ("weekly_buffer", 100),
                         *((("max_files", 40), ("max_read_files", 40)) if policy["version"] == 1 else ()),
                         ("max_turns", 100),
                         ("max_seconds", 86400), ("max_jobs", 100), ("max_reserved_turns", 1000)):
        value = policy[key]
        if policy["version"] >= 2 and key in ("max_jobs", "max_reserved_turns") and value is None:
            continue
        if type(value) is not int or not 0 < value <= ceiling:
            raise PolicyError("Standing policy bounds must be finite positive integers")
    expiry = policy["expires_at_epoch"]
    if not (policy["version"] >= 2 and expiry is None) and (
            type(expiry) not in (int, float) or not time.time() < expiry <= time.time() + 7 * 86400):
        raise PolicyError("Standing daytime authority must expire within seven days")
    if version < 3:
        if not isinstance(policy["capabilities_sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", policy["capabilities_sha256"]):
            raise PolicyError("Pin the reviewed controller capability identity")
    else:
        bindings = policy["bindings"]
        if not isinstance(bindings, dict) or set(bindings) != set(policy["clients"]):
            raise PolicyError("Bind each standing client to its reviewed local or restricted SSH transport")
        for binding in bindings.values():
            if binding == {"transport": "local"}:
                continue
            if (not isinstance(binding, dict) or set(binding) != {"transport", "instance"}
                    or binding["transport"] != "ssh" or not isinstance(binding["instance"], str)
                    or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", binding["instance"])):
                raise PolicyError("Pin the reviewed restricted SSH Pro instance")
    if extended:
        reads, local = policy["read_only_evidence"], policy["local_execution"]
        if not isinstance(reads, dict) or len(reads) > 20 or not isinstance(local, dict) or set(local) - set(policy["repositories"]):
            raise PolicyError("Select named TEST evidence and local execution for standing repositories")
        for name, review in reads.items():
            slug(name)
            keys(review, ("verified_test_identity", "verified_read_only_grants", "reference"))
            if (review["verified_test_identity"] is not True or review["verified_read_only_grants"] is not True
                    or contains_secret(text(review["reference"], "verified TEST read-only grant reference", 300))):
                raise PolicyError("Confirm the TEST identity and effective read-only grant with a screened review reference")
        for rule in local.values():
            validate_local_execution(rule)
    return policy


def validate_local_execution(rule):
    if isinstance(rule, dict) and rule.get("backend") == "native":
        keys(rule, ("backend", "tool_profile", "read_roots", "max_calls", "timeout"))
        if rule["tool_profile"] is not None:
            slug(rule["tool_profile"])
        roots = rule["read_roots"]
        if not isinstance(roots, list) or len(roots) > 16:
            raise PolicyError("Select up to 16 reviewed native dependency directories")
        for path in roots:
            text(path, "native dependency directory", 500)
            if not Path(path).is_absolute() or any(ord(char) < 32 for char in path) or contains_secret(path):
                raise PolicyError("Select absolute screened native dependency paths")
        if len(set(roots)) != len(roots):
            raise PolicyError("Native dependency directories must be distinct")
    else:
        keys(rule, ("image", "max_calls", "timeout"))
        image = rule["image"]
        if image is not None and (not isinstance(image, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", image)):
            raise PolicyError("Pin the complete local Linux image ID, or select inspection only with null")
    integer(rule["max_calls"], 1, 20, "local execution calls per job")
    integer(rule["timeout"], 1, 120, "local execution seconds")


def native_binding(store_root, config, rule, private_paths=()):
    from fnmatch import fnmatchcase
    import stat
    from overnight_isolation import (NATIVE_BOOTSTRAP, NATIVE_CODEX_VERSION, NATIVE_DENIED_NAMES, NATIVE_OUTPUT_LIMIT,
                                     NATIVE_PROFILE, NATIVE_PROFILE_VERSION, NATIVE_SHELLS)

    binary = Path(config["codex_binary"])
    profile_name = rule["tool_profile"]
    profile = config.get("tool_profiles", {}).get(profile_name) if profile_name else {"executables": {}, "assets": []}
    if profile is None or set(profile["executables"]) & (NATIVE_SHELLS.keys() | {"git"}):
        raise PolicyError("Select a reviewed native tool profile with no reserved aliases")
    executables = dict(NATIVE_SHELLS)
    tools = {}
    for name, item in profile["executables"].items():
        if Path(item["resolved"]).stat().st_mode & (stat.S_ISUID | stat.S_ISGID):
            raise PolicyError("Native tools must run without set-id privileges")
        executables[name] = item["resolved"]
        tools["tool-" + name] = item
    tools.update({f"asset-{index}": item for index, item in enumerate(profile["assets"])})
    roots = {}
    for raw in rule["read_roots"]:
        path = Path(raw)
        if path.resolve(strict=True) != path or not path.is_dir() or not any(
                path != prefix and is_within(path, prefix) for prefix in NATIVE_DEPENDENCY_PREFIXES):
            raise PolicyError("Use canonical subdirectories of reviewed native package installations")
        info = path.stat()
        if info.st_uid not in {0, os.getuid()} or info.st_mode & 0o022:
            raise PolicyError("Native dependency directories must be owner-controlled")
        roots[str(path)] = [info.st_dev, info.st_ino, info.st_mode]
    home = Path.home().resolve()
    private = sorted({str(path) for path in private_paths})
    if any(not Path(path).is_absolute() or any(ord(char) < 32 for char in path) for path in private):
        raise PolicyError("Invalid private native profile exclusions")
    deny = {*private, str(store_root), config["codex_home"], config["repositories_root"], str(overnight_auth_home()),
            *(str(home / name) for name in (".codex", ".config", ".ssh", ".aws", ".gnupg", "Library/Keychains")),
            "/private/tmp", "/private/var/tmp", "/private/var/run", "/usr/bin/sudo", "/usr/bin/su", "/usr/bin/newgrp",
            "/usr/bin/login", "/usr/bin/crontab", "/usr/bin/at"}
    files = sorted({item[key] for item in tools.values() for key in ("path", "resolved")})
    if (any(is_within(Path(path), Path(parent)) for path in [*files, *roots] for parent in deny)
            or any(fnmatchcase(part.casefold(), pattern) for path in [*files, *roots]
                   for part in Path(path).parts for pattern in NATIVE_DENIED_NAMES)
            or any((parent / ".git").exists() for path in [*files, *roots] for parent in Path(path).parents)):
        raise PolicyError("Native dependencies overlap a checkout or protected controller or credential paths")
    return {"version": NATIVE_PROFILE_VERSION, "profile": NATIVE_PROFILE, "codex_version": NATIVE_CODEX_VERSION,
            "binary": str(binary), "binary_sha256": file_hash(binary),
            "executables": executables, "tools": tools, "files": files, "read_roots": roots, "deny": sorted(deny), "private_paths": private,
            "profile_semantics": {"root": "deny", "minimal": "read", "source": "read", "scratch": "write",
                                  "network": False, "denied_names": list(NATIVE_DENIED_NAMES),
                                  "bootstrap_sha256": fingerprint(NATIVE_BOOTSTRAP), "output_bytes": NATIVE_OUTPUT_LIMIT}}


def reviewed_evidence(store, config, catalogue, policy):
    from overnight_proposals import catalogue_review

    registered = catalogue["operations"]
    selected = {}
    for name in policy["read_only_evidence"]:
        op = registered.get(name)
        if (not op or op.get("class") != "evidence" or op.get("repo") not in policy["repositories"]
                or op.get("scope", {}).get("environment") != "test"):
            raise PolicyError(f"Standing evidence {name} is outside registered read-only TEST authority")
        keys(op, ("class", "repo", "target", "resource", "adapter", "timeout", "max_calls", "scope", "rollback"),
             ("sha256",))
        slug(op["resource"])
        if contains_secret(text(op["target"], "TEST evidence target", 200)):
            raise PolicyError("Use a screened TEST target identity")
        integer(op["timeout"], 8, 90, "evidence seconds")
        integer(op["max_calls"], 1, 20, "evidence calls")
        selected[name] = dict(op)
    effective = catalogue_review(config, {"defaults": {}, "repositories": {}, "operations": selected},
                                 store.root, cache=True)["operations"]
    reviewed_adapter = file_hash(Path(__file__).with_name("overnight_evidence.py"))
    for op in effective.values():
        if op["sha256"] != reviewed_adapter or not os.access(op["adapter"], os.X_OK):
            raise PolicyError("Standing reads require the reviewed built-in read-only evidence adapter")
        evidence_profile(op)
    return effective


def public_evidence(operations):
    return {name: {"repository": op["repo"], "resource": op["resource"], "target": op["target"],
                   "provider": op["scope"]["provider"], "kinds": op["scope"]["kinds"],
                   "max_calls": op["max_calls"], "timeout": op["timeout"],
                   "max_rows": op["scope"].get("max_rows", 100),
                   "max_window_days": op["scope"].get("max_window_days", 14)}
            for name, op in operations.items()}


def capabilities_for(boundary, repo):
    if boundary["version"] == 1:
        return None, {}
    local = boundary["local_execution"].get(repo)
    capabilities = {"version": boundary["version"], "local_execution": local,
                    "container": boundary["container"] if local and local.get("image") else None}
    if boundary["version"] == SECURITY_BOUNDARY_VERSION:
        capabilities["native"] = boundary["native"].get(repo)
    return capabilities, {name: op for name, op in boundary["read_only_evidence"].items() if op["repo"] == repo}


def marker(store):
    return private_dir(store.root) / "daytime-policy-active.json"


def installed_runtime_pin():
    from install_luna import InstallError, validate_version

    try:
        installed = validate_version(Path(__file__).resolve().parent)
    except (InstallError, OSError, ValueError, TypeError) as exc:
        raise PolicyError("Persistent daytime work requires an intact reviewed Luna installation") from exc
    if installed["profile"] != "full-controller":
        raise PolicyError("Persistent daytime work requires the Pro full-controller profile")
    return installed["source_sha256"]


def security_boundary(store, operator, policy):
    """Canonical authority inputs, independent of current source and installed runtime bytes."""
    from overnight_checkout import actual_repository, checkout_identity, register, source_paths
    from overnight_isolation import SYSTEM_FILES, SYSTEM_READS
    from overnight_workspace import OPERATIONAL_SETTINGS, PROTECTED, SENSITIVE_FILES

    config = operator.controller_config()
    for key in ("git_credentials", "docs_checkout", "codex_model", "codex_speed"):
        config.pop(key, None)
    catalogue = operator.catalogue()
    tools = {rule["profile"] for repo in policy["repositories"]
             for rule in catalogue["repositories"][repo].get("daytime_checks", {}).values() if "profile" in rule}
    native_rules = {repo: rule for repo, rule in policy.get("local_execution", {}).items() if rule.get("backend") == "native"}
    tools.update(rule["tool_profile"] for rule in native_rules.values() if rule["tool_profile"])
    config["tool_profiles"] = {name: config.get("tool_profiles", {})[name] for name in tools}
    validate_config(config, store.root, fill_tool_hashes=True)
    if config["action_delivery"] != "structured_only":
        raise PolicyError("Persistent daytime execution requires structured broker delivery")
    docs, docs_identity = checkout_identity(catalogue["local_system_docs"], config["test_owner"], config["docs_repo"])
    repositories = {}
    for repo in sorted(policy["repositories"]):
        entry, local, root, identity = register(catalogue, config, repo)
        ceiling = entry["policy"]
        rules = entry.get("daytime_checks", {})
        validate_check_rules(rules, config)
        if (ceiling.get("source_mode") != "repository" or ceiling.get("read") != ["."]
                or ceiling.get("write") != ["."] or not local["archive_writes"] or not policy["archives"]
                or set(policy["checks"]) - set(rules)
                or not any(rule.get("builtin") == "scoped-diff-check" for rule in rules.values())):
            raise PolicyError(f"Review ordinary daytime source, archive and structural authority for {repo}")
        checks = {name: rule for name, rule in rules.items() if not policy["checks"] or name in policy["checks"]}
        if checks != rules:
            raise PolicyError(f"Standing policy must include all required daytime checks for {repo}")
        git_info = (root / ".git").stat()
        repositories[repo] = {
            "root": str(root), "identity": identity, "git_identity": [git_info.st_dev, git_info.st_ino],
            "repository": actual_repository(repo), "checks": checks, "source_mode": "repository",
            "read": ceiling["read"], "write": ceiling["write"],
            "archive_exempt": source_paths(local.get("archive_exempt", []), empty=True),
            "archive_required": source_paths(local.get("archive_required", []), empty=True),
        }
    state_info = store.root.stat()
    extended = EXTENSIONS <= policy.keys()
    boundary = {
        "version": SECURITY_BOUNDARY_VERSION if native_rules else 2 if extended else 1, "environment": "TEST", "test_owner": config["test_owner"],
        "repositories": repositories,
        "system_docs": [config["docs_repo"], str(docs), docs_identity],
        "executor": {"profile": "full-controller", "uid": os.getuid(), "state": str(store.root),
                     "state_identity": [state_info.st_dev, state_info.st_ino],
                     "operator": str(operator.path), "isolation": "structured_only",
                     "auth_home": str(overnight_auth_home()),
                     **{key: config[key] for key in ("codex_binary", "codex_home", "repositories_root", "codex_account_sha256")}},
        "tool_profiles": {name: config["tool_profiles"][name] for name in sorted(tools)},
        "allowance": {"mode": "included_only", "base": catalogue["defaults"]["usage"],
                      "daytime": catalogue.get("usage_profiles", {}).get("daytime", {})},
        "isolation": {"system_files": SYSTEM_FILES, "system_reads": SYSTEM_READS},
        "source_protections": {"directories": sorted(PROTECTED), "sensitive_files": sorted(SENSITIVE_FILES),
                               "operational_settings": sorted(OPERATIONAL_SETTINGS)},
        "bindings": policy["bindings"], "execution_policy": {key: policy[key] for key in
            ("models", "speeds", "efforts", "default_reasoning_effort") if key in policy},
        "broker": {"source": True, "archives": True, "named_checks": True, "operations": [],
                   "git": [], "live": False, "shell": False},
    }
    if extended:
        from overnight_isolation import daytime_container_binding

        local = policy["local_execution"]
        container = daytime_container_binding() if any(rule.get("image") for rule in local.values()) else None
        reads = reviewed_evidence(store, config, catalogue, policy)
        boundary.update(read_only_evidence=reads, local_execution=local, container=container)
        boundary["broker"].update(operations=sorted(reads), shell=container is not None or bool(native_rules))
    if native_rules:
        private = [operator.path, operator.config_path, operator.catalogue_path, operator.review_path, operator.daytime_policy]
        private.extend(entry["path"] for entry in operator.history.values())
        if operator.oscar:
            private.append(Path(operator.oscar["settings"]).expanduser())
        boundary["native"] = {repo: native_binding(store.root, config, rule, private)
                              for repo, rule in native_rules.items()}
    return boundary


def policy_review(store, operator):
    if getattr(operator, "daytime_policy", None) is None:
        raise PolicyError("Configure a private operator daytime policy first")
    policy, digest = _private_json(operator.daytime_policy)
    validate(policy)
    if policy["version"] != 3 or policy["mode"] != "automatic_bounded":
        raise PolicyError("Use an automatic_bounded version-3 persistent daytime policy")
    installed_runtime_pin()
    boundary = security_boundary(store, operator, policy)
    # Account pin and private executor/tool paths remain in the private binding.
    return {"status": "ready_for_operator_review",
            "review_sha256": fingerprint([digest, boundary]),
            "policy": policy, "boundary_version": boundary["version"],
            "test_owner": boundary["test_owner"], "repositories": boundary["repositories"],
            "broker": boundary["broker"],
            "read_only_evidence": public_evidence(boundary.get("read_only_evidence", {})),
            "local_execution": boundary.get("local_execution", {}),
            "native_commands": {repo: sorted(binding["executables"]) for repo, binding in boundary.get("native", {}).items()}}


def current(store, operator):
    path = getattr(operator, "daytime_policy", None)
    if path is None or not marker(store).exists():
        return {"mode": "manual", "status": "inactive"}, None, None
    try:
        policy, digest = _private_json(path)
        activation, _ = _private_json(marker(store))
        validate(policy)
        if (not isinstance(activation, dict) or activation.get("policy_sha256") != digest
                or activation.get("policy_id") != policy["id"]
                or activation.get("mode") != "automatic_bounded" or policy["mode"] != "automatic_bounded"):
            raise PolicyError("Standing daytime activation no longer matches the reviewed policy")
        boundary = None
        if policy["version"] == 3:
            boundary = security_boundary(store, operator, policy)
            if (activation.get("version") != 2 or activation.get("boundary_version") != boundary["version"]
                    or activation.get("boundary_sha256") != fingerprint(boundary)):
                return {"mode": "manual", "status": "boundary_review_required"}, None, None
        elif "version" in activation:
            raise PolicyError("Incompatible standing daytime activation")
    except (OSError, ValueError, TypeError, KeyError, PolicyError):
        return {"mode": "manual", "status": "stale_or_invalid"}, None, None
    return {"mode": "automatic_bounded", "status": "active", "policy_id": policy["id"],
            "capability_approval": "persistent" if boundary is not None else "legacy_expiring",
            "expires_at_epoch": policy["expires_at_epoch"], "max_jobs": policy["max_jobs"],
            "max_reserved_turns": policy["max_reserved_turns"]}, policy, boundary


def preferred(permitted, legacy_default):
    return legacy_default if legacy_default in permitted else permitted[0]


def execution_limits(policy, catalogue):
    """One effective projection of standing and reviewed catalogue constraints."""
    from overnight_codex import DEFAULT_MODEL

    base = catalogue["defaults"]
    usage = base["usage"]
    profile = catalogue.get("usage_profiles", {}).get("daytime", {})
    standing_minima = {window: {key: policy[f"{window}_{key}"] for key in ("reserve", "buffer")}
                       for window in WINDOWS}
    minima = {window: {key: max(floor, usage[window][key], profile.get(window, {}).get(key, 0))
                       for key, floor in rules.items()} for window, rules in standing_minima.items()}
    maximum_seconds = min(policy["max_seconds"], 86400)
    return {
        "models": policy["models"], "default_model": preferred(policy["models"], DEFAULT_MODEL),
        "efforts": policy["efforts"], "default_reasoning_effort": policy.get(
            "default_reasoning_effort", preferred(policy["efforts"], "high")),
        "speeds": policy["speeds"], "default_speed": preferred(policy["speeds"], "standard"),
        "max_turns": policy["max_turns"], "default_turns": min(base["turns_per_task"], policy["max_turns"]),
        "max_seconds": maximum_seconds, "default_duration_seconds": maximum_seconds,
        "expires_at_epoch": policy["expires_at_epoch"], "standing_minimums": standing_minima, "minimums": minima,
        "allowance": {"mode": "included_only", "paid_fallback": False, "monitoring": "required",
                      "poll_seconds": usage["poll_seconds"], "max_age_seconds": usage["max_age_seconds"],
                      "absent_window": profile.get("window_plan", usage.get("window_plan", {})).get("absent_window")},
        "repositories": policy["repositories"], "checks": policy["checks"], "archives": policy["archives"],
        "max_jobs": policy["max_jobs"], "max_reserved_turns": policy["max_reserved_turns"],
        "immediate_only": True, "max_objectives": 1, "max_experiments_per_objective": 1,
        "source_mode": "exact_files" if policy["version"] == 1 else "repository",
        "checks_mode": "selected" if policy["checks"] else "all_reviewed", "git_publication": False,
        "remote_mutation": False, "live": False,
        **({key: policy[key] for key in ("max_files", "max_read_files")} if policy["version"] == 1 else {}),
    }


def policy_conflict(field, value, permitted, default=None, *, omit=True):
    # Never include unscreened arbitrary user text in preparation/admission errors.
    requested = clean(repr(value), 100)
    message = f"{field}: requested {requested}; permitted {permitted}"
    if default is not None:
        message += f"; default {default!r}"
    message += "; omit the override to inherit the default in a fresh proposal" if omit else "; omission cannot resolve this restriction"
    raise PolicyError(message)


def validate_execution(limits, manifest, config, *, preparation=False, now=None, objective_defaults=None):
    """Check effective settings at both preparation and exact admission."""
    now = time.time() if now is None else now
    prefix = "request" if preparation else "manifest"
    for key, value, allowed, default in (
        ("model", config["codex_model"], "models", "default_model"),
        ("reasoning_effort", manifest["reasoning_effort"], "efforts", "default_reasoning_effort"),
        ("speed", config["codex_speed"], "speeds", "default_speed"),
    ):
        if value not in limits[allowed]:
            field = f"{prefix}.{key}" if preparation or key == "reasoning_effort" else f"config.codex_{key}"
            policy_conflict(field, value, limits[allowed], limits[default])
    for index, task in enumerate(manifest["tasks"]):
        default = objective_defaults[index] if objective_defaults is not None else manifest["reasoning_effort"]
        effort = task.get("reasoning_effort", default)
        if effort not in limits["efforts"]:
            location = "objectives" if preparation else "tasks"
            can_inherit = default in limits["efforts"]
            policy_conflict(f"{prefix}.{location}[{index}].reasoning_effort", effort,
                            limits["efforts"], default if can_inherit else None, omit=can_inherit)
    turns = manifest["turns_per_task"]
    if type(turns) is not int or not 1 <= turns <= limits["max_turns"]:
        policy_conflict(f"{prefix}.turns_per_task", turns, f"1 to {limits['max_turns']}", limits["default_turns"])
    until = deadline(manifest["deadline"])
    if not now < until <= now + limits["max_seconds"]:
        policy_conflict(f"{prefix}.deadline", manifest["deadline"],
                        f"future deadline within {limits['max_seconds']} seconds", limits["default_duration_seconds"])
    expiry = limits["expires_at_epoch"]
    if expiry is not None and until > expiry:
        policy_conflict(f"{prefix}.deadline", manifest["deadline"],
                        f"no later than {datetime.fromtimestamp(expiry, LONDON).isoformat()}",
                        "remaining standing authority duration")
    usage = manifest["usage"]
    if usage["mode"] != "required":
        policy_conflict("manifest.usage.mode", usage["mode"], "required included-only monitoring", "required", omit=False)
    for window, minima in limits["minimums"].items():
        for key, floor in minima.items():
            value = usage[window][key]
            if type(value) not in (int, float) or not math.isfinite(value) or not floor <= value <= 100:
                field = f"request.{key}s.{window}" if preparation else f"manifest.usage.{window}.{key}"
                policy_conflict(field, value, f"{floor} to 100 percent", floor)
        if sum(usage[window].values()) > 100:
            field = f"request.reserves.{window} + request.buffers.{window}" if preparation else f"manifest.usage.{window}"
            policy_conflict(field, usage[window], "reserve plus buffer at most 100 percent", minima,
                            omit=sum(minima.values()) <= 100)


def inherit_execution(request, catalogue, limits, *, now=None):
    """Resolve omissions only; reject incompatible explicit settings before model discovery."""
    now = time.time() if now is None else now
    resolved = deepcopy(request)
    for field, default in (("model", "default_model"), ("reasoning_effort", "default_reasoning_effort"),
                           ("speed", "default_speed")):
        resolved.setdefault(field, limits[default])
    turns = resolved.pop("turns_per_task", limits["default_turns"])
    until = now + limits["default_duration_seconds"]
    if limits["expires_at_epoch"] is not None:
        until = min(until, limits["expires_at_epoch"])
    resolved.setdefault("deadline", datetime.fromtimestamp(math.floor(until), LONDON).isoformat())
    usage = {"mode": catalogue["defaults"]["usage"]["mode"]}
    for window, minima in limits["minimums"].items():
        usage[window] = {}
        for key, floor in minima.items():
            values = resolved.setdefault(key + "s", {})
            usage[window][key] = values.setdefault(window, floor)
    objective_defaults = [catalogue.get("objectives", {}).get(task.get("template"), {}).get("task", {}).get(
        "reasoning_effort", resolved["reasoning_effort"]) for task in resolved["objectives"]]
    validate_execution(limits, {"reasoning_effort": resolved["reasoning_effort"], "tasks": resolved["objectives"],
                                "turns_per_task": turns, "deadline": resolved["deadline"], "usage": usage},
                       {"codex_model": resolved["model"], "codex_speed": resolved["speed"]},
                       preparation=True, now=now, objective_defaults=objective_defaults)
    catalogue["defaults"]["turns_per_task"] = turns
    return resolved


def status(store, operator, *, client=None, transport=None, repository=None):
    state, policy, boundary = current(store, operator)
    if policy is not None:
        state["execution_policy"] = execution_limits(policy, operator.catalogue())
    if policy is not None and client is not None:
        state["client_eligible"] = (client in policy["clients"] and
                                    (policy["version"] < 3 or policy["bindings"][client] == transport))
    if boundary is not None and state.get("client_eligible", True) and repository in boundary["repositories"]:
        capabilities, operations = capabilities_for(boundary, repository)
        if capabilities is not None:
            state["standing_evidence"] = public_evidence(operations)
            state["local_execution"] = capabilities["local_execution"]
            if capabilities.get("native"):
                state["native_commands"] = sorted(capabilities["native"]["executables"])
    return state


@contextmanager
def active(store, operator):
    with lock(store.root / "daytime-policy.lock"):
        state, policy, boundary = current(store, operator)
        if state["status"] != "active":
            raise PolicyError(f"No current operator-activated bounded daytime policy ({state['status']})")
        yield policy, boundary


def activate(store, operator, digest):
    if getattr(operator, "daytime_policy", None) is None:
        raise PolicyError("Configure a private operator daytime policy first")
    with lock(store.root / "daytime-policy.lock"):
        policy, actual = _private_json(operator.daytime_policy)
        validate(policy)
        boundary = security_boundary(store, operator, policy) if policy["version"] == 3 else None
        reviewed = fingerprint([actual, boundary]) if boundary is not None else actual
        if reviewed != digest or policy["mode"] != "automatic_bounded":
            raise PolicyError("Review the exact standing policy and capability boundary digest")
        from overnight_isolation import verify_isolation
        from overnight_preparation import confirm_local_operation
        if boundary is not None:
            installed_runtime_pin()
            verify_isolation(store.root)
            if boundary.get("container"):
                from overnight_isolation import verify_daytime_container

                for image in sorted({rule["image"] for rule in boundary["local_execution"].values() if rule.get("image")}):
                    verify_daytime_container(store.root, boundary["container"], image)
            if boundary.get("native"):
                from overnight_isolation import verify_native_command

                # All native profiles share the same helper and containment semantics.
                verify_native_command(store.root, next(iter(boundary["native"].values())))
        confirm_local_operation("Activate bounded daytime TEST policy", policy["id"], digest)
        if _private_json(operator.daytime_policy)[1] != actual or (
                boundary is not None and security_boundary(store, operator, policy) != boundary):
            raise PolicyError("The standing policy or security boundary changed during operator confirmation")
        record = {"mode": "automatic_bounded", "policy_id": policy["id"],
                  "policy_sha256": actual, "activated_at": time.time()}
        if boundary is not None:
            record.update(version=2, boundary_version=boundary["version"],
                          boundary_sha256=fingerprint(boundary))
        write_atomic(marker(store), canonical(record).encode())
    return {"status": "active", "policy_id": policy["id"], "expires_at_epoch": policy["expires_at_epoch"],
            "capability_approval": "persistent" if boundary is not None else "legacy_expiring"}


def disable(store):
    with lock(store.root / "daytime-policy.lock"):
        from overnight_preparation import confirm_local_operation
        confirm_local_operation("Disable bounded daytime TEST policy", "all clients", "immediate")
        path = marker(store)
        if path.exists():
            path.unlink()
    return {"mode": "manual", "status": "disabled"}


def eligible(store, operator, policy, boundary, row, manifest, client, transport, *, exclude_run=None):
    if client not in policy["clients"] or manifest.get("manager_client") != client:
        raise PolicyError("Interactive client is outside standing daytime authority")
    if manifest.get("development_profile") != "daytime" or manifest.get("start_at"):
        raise PolicyError("Only immediate direct daytime proposals are eligible")
    if boundary is None:
        if row["capabilities"] != policy["capabilities_sha256"]:
            raise PolicyError("Standing authority is for a different reviewed controller capability")
    elif (policy["bindings"][client] != transport
          or manifest.get("daytime_boundary_sha256") != fingerprint(boundary)):
        raise PolicyError("Client transport or exact proposal differs from persistent daytime authority")
    if (manifest["mode"] != "local" or "daytime_evidence_queries" in manifest or
            any(rule["git"] for rule in manifest["repos"].values())):
        raise PolicyError("Standing daytime policy cannot grant Git publication, manual evidence or remote mutation")
    repo = manifest["tasks"][0]["repo"]
    if repo not in policy["repositories"] or set(manifest["repos"]) != {repo}:
        raise PolicyError("Repository is outside standing daytime authority")
    capabilities, operations = capabilities_for(boundary, repo) if boundary is not None else (None, {})
    if manifest.get("daytime_capabilities") != capabilities or manifest["operations"] != operations:
        raise PolicyError("Exact proposal capabilities differ from the reviewed standing TEST scope")
    direct = manifest["direct_checkout"]
    if boundary is not None:
        approved = boundary["repositories"][repo]
        if any(direct.get(key) != approved[key] for key in
               ("root", "identity", "source_mode", "archive_exempt", "archive_required")):
            raise PolicyError("Proposal checkout or archive policy differs from persistent daytime authority")
    files = direct["files"]
    writes = manifest["repos"][repo]["write"]
    reads = manifest["repos"][repo]["read"]
    catalogue = operator.catalogue()
    catalogue_repo = catalogue.get("repositories", {}).get(repo)
    if catalogue_repo is None:
        raise PolicyError("Repository is no longer in the reviewed controller catalogue")
    reviewed_checks = catalogue_repo.get("daytime_checks", {}) if policy["version"] >= 2 else {}
    admitted_checks = manifest["repos"][repo]["checks"]
    if (policy["version"] == 1 and
            (len(writes) > policy["max_files"] or len(files) - len(writes) > policy["max_read_files"]
             or not all(any(name == p or name.startswith(p.rstrip("/") + "/") for p in policy["paths"])
                        for name in files)) or
            policy["version"] >= 2 and (direct.get("source_mode") != "repository" or
                                         manifest["repos"][repo].get("source_mode") != "repository") or
            policy["version"] == 1 and not set(admitted_checks) <= set(policy["checks"]) or
            policy["version"] >= 2 and (
                not reviewed_checks or
                admitted_checks != {name: rule for name, rule in reviewed_checks.items()
                                    if not policy["checks"] or name in policy["checks"]} or
                bool(set(policy["checks"]) - set(reviewed_checks)))):
        raise PolicyError("Source scope or named checks exceed standing authority")
    if not policy["archives"] or not catalogue_repo["local_checkout"]["archive_writes"]:
        raise PolicyError("First-copy TEST archives are outside standing authority")
    selected = json.loads(row["config"])
    validate_execution(execution_limits(policy, catalogue), manifest, selected)
    if boundary is not None:
        executor = boundary["executor"]
        if (any(selected.get(key) != executor[key] for key in
                ("codex_binary", "codex_home", "repositories_root", "codex_account_sha256"))
                or selected.get("action_delivery") != executor["isolation"]
                or selected["test_owner"] != boundary["test_owner"]
                or [selected["docs_repo"], direct["docs_root"], direct["docs_identity"]] != boundary["system_docs"]
                or any(selected.get("tool_profiles", {}).get(name) != profile
                       for name, profile in boundary["tool_profiles"].items())
                or admitted_checks != boundary["repositories"][repo]["checks"]):
            raise PolicyError("Exact proposal exceeds the reviewed daytime security boundary")
    count = store.one("""SELECT COUNT(*) AS n FROM events WHERE kind='automatic_daytime_admission'
                       AND json_extract(message,'$.policy_id')=? AND (? IS NULL OR run!=?)""", policy["id"], exclude_run, exclude_run)["n"]
    if policy["max_jobs"] is not None and count >= policy["max_jobs"]:
        raise PolicyError("Standing daytime aggregate job ceiling is reached")
    reserved = store.one("""SELECT COALESCE(SUM(json_extract(r.manifest,'$.turns_per_task')),0) AS n
                          FROM events e JOIN runs r ON r.id=e.run
                          WHERE e.kind='automatic_daytime_admission'
                          AND json_extract(e.message,'$.policy_id')=? AND (? IS NULL OR e.run!=?)""", policy["id"], exclude_run, exclude_run)["n"]
    if policy["max_reserved_turns"] is not None and reserved + manifest["turns_per_task"] > policy["max_reserved_turns"]:
        raise PolicyError("Standing daytime aggregate turn ceiling is reached")
    return policy["id"]
