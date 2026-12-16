"""Private standing authority for bounded direct daytime TEST admission.

Only the local operator CLI activates or disables a reviewed policy. Interactive
MCP clients can inspect status and submit an exact eligible proposal, never
write policy or approval records.
"""
from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import stat
import time

from overnight_policy import PolicyError, canonical, private_dir, relative, slug
from overnight_state import lock, write_atomic


def _private_json(path):
    path = Path(path)
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise PolicyError("Standing daytime policy is not a private ordinary file")
    mode = path.stat().st_mode
    if not stat.S_ISREG(mode) or mode & 0o077:
        raise PolicyError("Standing daytime policy must have private permissions")
    if path.parent.stat().st_mode & 0o077:
        raise PolicyError("Standing daytime policy directory must be private")
    raw = path.read_bytes()
    if len(raw) > 32768:
        raise PolicyError("Standing daytime policy exceeds its bounded size")
    return json.loads(raw), hashlib.sha256(raw).hexdigest()


def validate(policy):
    shared = {"version", "id", "mode", "clients", "repositories", "checks", "archives",
                "models", "speeds", "efforts", "five_hour_reserve", "five_hour_buffer",
                "weekly_reserve", "weekly_buffer",
                "max_turns", "max_seconds", "max_jobs", "max_reserved_turns",
                "expires_at_epoch", "capabilities_sha256"}
    if not isinstance(policy, dict) or policy.get("version") not in (1, 2) or set(policy) != (
            shared | ({"paths", "max_files", "max_read_files"} if policy["version"] == 1 else set())):
        raise PolicyError("Use the exact standing daytime policy schema")
    slug(policy["id"])
    if policy["mode"] not in ("manual", "automatic_bounded"):
        raise PolicyError("Select manual or automatic_bounded daytime mode")
    if type(policy["archives"]) is not bool:
        raise PolicyError("Specify exact standing archive eligibility")
    for key in ("clients", "repositories", "checks", "models", "speeds", "efforts",
                *(("paths",) if policy["version"] == 1 else ())):
        values = policy[key]
        if not isinstance(values, list) or (not values and not (policy["version"] == 2 and key == "checks")) or len(values) > 40 or len(set(values)) != len(values):
            raise PolicyError("Standing policy lists must be finite and distinct")
        for value in values:
            if not isinstance(value, str) or len(value) > 160:
                raise PolicyError("Standing policy contains an invalid selector")
            if key == "paths":
                if relative(value).as_posix() != value:
                    raise PolicyError("Standing policy source ceiling is not canonical")
            elif key in ("clients", "repositories", "checks", "models"):
                slug(value)
    if not set(policy["speeds"]) <= {"standard", "fast"} or not set(policy["efforts"]) <= {"low", "medium", "high", "xhigh"}:
        raise PolicyError("Standing policy model settings are unsupported")
    for key, ceiling in (("five_hour_reserve", 100), ("five_hour_buffer", 100),
                         ("weekly_reserve", 100), ("weekly_buffer", 100),
                         *((("max_files", 40), ("max_read_files", 40)) if policy["version"] == 1 else ()),
                         ("max_turns", 100),
                         ("max_seconds", 86400), ("max_jobs", 100), ("max_reserved_turns", 1000)):
        value = policy[key]
        if policy["version"] == 2 and key in ("max_jobs", "max_reserved_turns") and value is None:
            continue
        if type(value) is not int or not 0 < value <= ceiling:
            raise PolicyError("Standing policy bounds must be finite positive integers")
    expiry = policy["expires_at_epoch"]
    if not (policy["version"] == 2 and expiry is None) and (
            type(expiry) not in (int, float) or not time.time() < expiry <= time.time() + 7 * 86400):
        raise PolicyError("Standing daytime authority must expire within seven days")
    if not isinstance(policy["capabilities_sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", policy["capabilities_sha256"]):
        raise PolicyError("Pin the reviewed controller capability identity")
    return policy


def marker(store):
    return private_dir(store.root) / "daytime-policy-active.json"


def status(store, operator):
    path = getattr(operator, "daytime_policy", None)
    active = marker(store)
    if path is None or not active.exists():
        return {"mode": "manual", "status": "inactive"}
    try:
        policy, digest = _private_json(path)
        activation, _ = _private_json(active)
        validate(policy)
        if (activation.get("policy_sha256") != digest or activation.get("policy_id") != policy["id"]
                or activation.get("mode") != "automatic_bounded" or policy["mode"] != "automatic_bounded"):
            raise PolicyError("Standing daytime activation no longer matches the reviewed policy")
    except (OSError, ValueError, TypeError, KeyError, PolicyError):
        return {"mode": "manual", "status": "stale_or_invalid"}
    return {"mode": "automatic_bounded", "status": "active", "policy_id": policy["id"],
            "expires_at_epoch": policy["expires_at_epoch"], "max_jobs": policy["max_jobs"],
            "max_reserved_turns": policy["max_reserved_turns"]}


@contextmanager
def active(store, operator):
    with lock(store.root / "daytime-policy.lock"):
        state = status(store, operator)
        if state["status"] != "active":
            raise PolicyError("No current operator-activated bounded daytime policy")
        policy, _ = _private_json(operator.daytime_policy)
        yield policy


def activate(store, operator, digest):
    if getattr(operator, "daytime_policy", None) is None:
        raise PolicyError("Configure a private operator daytime policy first")
    with lock(store.root / "daytime-policy.lock"):
        policy, actual = _private_json(operator.daytime_policy)
        validate(policy)
        if actual != digest or policy["mode"] != "automatic_bounded":
            raise PolicyError("Review the exact bounded automatic policy digest")
        from overnight_preparation import confirm_local_operation
        confirm_local_operation("Activate bounded daytime TEST policy", policy["id"], digest)
        write_atomic(marker(store), canonical({"mode": "automatic_bounded", "policy_id": policy["id"],
                                              "policy_sha256": digest, "activated_at": time.time()}).encode())
    return {"status": "active", "policy_id": policy["id"], "expires_at_epoch": policy["expires_at_epoch"]}


def disable(store):
    with lock(store.root / "daytime-policy.lock"):
        from overnight_preparation import confirm_local_operation
        confirm_local_operation("Disable bounded daytime TEST policy", "all clients", "immediate")
        path = marker(store)
        if path.exists():
            path.unlink()
    return {"mode": "manual", "status": "disabled"}


def eligible(store, operator, policy, row, manifest, client):
    if client not in policy["clients"] or manifest.get("manager_client") != client:
        raise PolicyError("Interactive client is outside standing daytime authority")
    if manifest.get("development_profile") != "daytime" or manifest.get("start_at"):
        raise PolicyError("Only immediate direct daytime proposals are eligible")
    if row["capabilities"] != policy["capabilities_sha256"]:
        raise PolicyError("Standing authority is for a different reviewed controller capability")
    if (manifest["mode"] != "local" or manifest["operations"] or
            any(rule["git"] for rule in manifest["repos"].values())):
        raise PolicyError("Standing daytime policy cannot grant Git or provider operations")
    repo = manifest["tasks"][0]["repo"]
    if repo not in policy["repositories"] or set(manifest["repos"]) != {repo}:
        raise PolicyError("Repository is outside standing daytime authority")
    direct = manifest["direct_checkout"]
    files = direct["files"]
    writes = manifest["repos"][repo]["write"]
    reads = manifest["repos"][repo]["read"]
    catalogue_repo = operator.catalogue().get("repositories", {}).get(repo)
    if catalogue_repo is None:
        raise PolicyError("Repository is no longer in the reviewed controller catalogue")
    reviewed_checks = catalogue_repo.get("daytime_checks", {}) if policy["version"] == 2 else {}
    admitted_checks = manifest["repos"][repo]["checks"]
    if (policy["version"] == 1 and
            (len(writes) > policy["max_files"] or len(files) - len(writes) > policy["max_read_files"]
             or not all(any(name == p or name.startswith(p.rstrip("/") + "/") for p in policy["paths"])
                        for name in files)) or
            policy["version"] == 2 and (direct.get("source_mode") != "repository" or
                                         manifest["repos"][repo].get("source_mode") != "repository") or
            policy["version"] == 1 and not set(admitted_checks) <= set(policy["checks"]) or
            policy["version"] == 2 and (
                not reviewed_checks or
                admitted_checks != {name: rule for name, rule in reviewed_checks.items()
                                    if not policy["checks"] or name in policy["checks"]} or
                bool(set(policy["checks"]) - set(reviewed_checks)))):
        raise PolicyError("Source scope or named checks exceed standing authority")
    if not policy["archives"] or not catalogue_repo["local_checkout"]["archive_writes"]:
        raise PolicyError("First-copy TEST archives are outside standing authority")
    if (manifest["turns_per_task"] > policy["max_turns"]
            or datetime.fromisoformat(manifest["deadline"].replace("Z", "+00:00")).timestamp() - time.time() > policy["max_seconds"]
            or (policy["expires_at_epoch"] is not None and
                datetime.fromisoformat(manifest["deadline"].replace("Z", "+00:00")).timestamp() > policy["expires_at_epoch"])
            or manifest["usage"]["mode"] != "required"
            or manifest["usage"]["five_hour"]["reserve"] < policy["five_hour_reserve"]
            or manifest["usage"]["five_hour"]["buffer"] < policy["five_hour_buffer"]
            or manifest["usage"]["weekly"]["reserve"] < policy["weekly_reserve"]
            or manifest["usage"]["weekly"]["buffer"] < policy["weekly_buffer"]
            or manifest["reasoning_effort"] not in policy["efforts"]):
        raise PolicyError("Budget or included allowance differs from standing authority")
    selected = json.loads(row["config"])
    if selected.get("codex_model") not in policy["models"] or selected.get("codex_speed") not in policy["speeds"]:
        raise PolicyError("Model or speed is outside standing authority")
    count = store.one("""SELECT COUNT(*) AS n FROM events WHERE kind='automatic_daytime_admission'
                       AND json_extract(message,'$.policy_id')=?""", policy["id"])["n"]
    if policy["max_jobs"] is not None and count >= policy["max_jobs"]:
        raise PolicyError("Standing daytime aggregate job ceiling is reached")
    reserved = store.one("""SELECT COALESCE(SUM(json_extract(r.manifest,'$.turns_per_task')),0) AS n
                          FROM events e JOIN runs r ON r.id=e.run
                          WHERE e.kind='automatic_daytime_admission'
                          AND json_extract(e.message,'$.policy_id')=?""", policy["id"])["n"]
    if policy["max_reserved_turns"] is not None and reserved + manifest["turns_per_task"] > policy["max_reserved_turns"]:
        raise PolicyError("Standing daytime aggregate turn ceiling is reached")
    return policy["id"]
