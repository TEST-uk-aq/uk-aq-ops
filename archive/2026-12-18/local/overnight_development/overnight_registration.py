"""Operator-reviewed, local-only repository catalogue lifecycle."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

from overnight_checkout import checkout_lock
from overnight_policy import PolicyError, canonical
from overnight_preparation import private_parent, private_path
from overnight_state import LockBusy, lock
from overnight_toolbox_source import LocalGit, RepoSource, approved_revision, is_safe, permitted_source, safe_source_name

MAX_REGISTRATION_TEXT_BYTES = 128_000_000
EXCLUDED = {".git", ".venv", "venv", "node_modules", "dist", "build", "generated", "__pycache__",
            "archive", "archives", "logs", "coverage", ".cache", ".wrangler", ".terraform"}
TEST_IDENTITIES = {
    "uk-aq-ops": "uk-aq-ops", "uk-aq-ingest": "uk-aq-ingest",
    "uk-aq-integrity-factory": "uk-aq-integrity-factory", "uk-aq-media": "uk-aq-media",
    "uk-aq-population-ingest": "uk-aq-population-ingest", "uk-aq-schema": "uk-aq-schema",
    "uk-aq-website": "TEST-uk-aq.github.io", "uk-aq-naei-data": "uk-aq-naei-data",
    "uk-aq-sensors-ingest": "uk-aq-sensors-ingest",
}
LIVE_TEST_MAP = {"ops": "uk-aq-ops", "ingest": "uk-aq-ingest", "integrity-factory": "uk-aq-integrity-factory",
                 "media": "uk-aq-media", "population-ingest": "uk-aq-population-ingest", "schema": "uk-aq-schema",
                 "website-main": "uk-aq-website", "website-beta": "uk-aq-website"}


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def read_json(path, maximum=2_000_000):
    path = private_file(path)
    raw = path.read_bytes()
    if len(raw) > maximum:
        raise PolicyError("Local registration JSON exceeds its size limit")
    value = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(value, dict):
        raise PolicyError("Local registration must be a JSON object")
    return value


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise PolicyError("Local registration contains duplicate keys")
        result[key] = value
    return result


def private_file(path, *, create=False):
    path = private_path(str(path), must_exist=not create, field="registration file path")
    parent = path.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = parent.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PolicyError("Use an operator-owned private registration directory")
    if path.exists():
        item = path.lstat()
        if not stat.S_ISREG(item.st_mode) or item.st_uid != os.getuid() or item.st_mode & 0o077:
            raise PolicyError("Use a private regular registration file")
    return path


def atomic_json(path, value, *, replace=True):
    path = private_file(path, create=True)
    raw = (json.dumps(value, ensure_ascii=True, indent=2, sort_keys=True) + "\n").encode()
    fd, name = tempfile.mkstemp(prefix=".luna-registration-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(name, path)
        else:
            try:
                os.link(name, path)
            except FileExistsError:
                raise PolicyError("Registration settings already exist. Choose a new output file") from None
            os.unlink(name)
        dfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def atomic_bytes(path, raw):
    path = private_file(path, create=True)
    fd, name = tempfile.mkstemp(prefix=".luna-registration-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        dfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def load_policy(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"), object_pairs_hook=unique)
    version = data.get("version")
    if (data.get("schema"), version) not in (("uk-aq-luna-repository-policy.v1", 1),
                                                ("uk-aq-luna-repository-policy.v2", 2)):
        raise PolicyError("Unsupported shared repository policy")
    if set(data) != {"schema", "version", "authoritative_docs", "repositories", "live_evidence_targets",
                     "excluded_operational_paths", "protected_path_classes"}:
        raise PolicyError("Shared repository policy fields changed")
    if set(data["repositories"]) != set(TEST_IDENTITIES) or set(data["live_evidence_targets"]) != set(LIVE_TEST_MAP):
        raise PolicyError("Shared policy omits a required registered repository or comparison target")
    docs = data["authoritative_docs"]
    if (docs.get("id"), docs.get("environment"), docs.get("owner"), docs.get("repository"),
            docs.get("read_only"), docs.get("executor_catalogue")) != (
            "test-system-docs", "TEST_DOCS", "TEST-uk-aq", "uk-aq-system-docs", True, False):
        raise PolicyError("Authoritative TEST System Docs identity is fixed and read-only")
    for ident, entry in data["repositories"].items():
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,62}", ident):
            raise PolicyError("Invalid shared repository identifier")
        if entry.get("environment") != "TEST":
            raise PolicyError("TEST registration has an invalid source-only scope")
        if ((version == 1 and "source_mode" in entry) or
                (version == 2 and ident in {"uk-aq-naei-data", "uk-aq-sensors-ingest"}
                 and "source_mode" in entry)):
            raise PolicyError("Repository mode cannot be mixed with legacy or unavailable registration")
        if version == 2 and ident not in {"uk-aq-naei-data", "uk-aq-sensors-ingest"}:
            if (entry.get("source_mode") != "repository" or "read" in entry or
                    "write_eligible" in entry or entry.get("verified") is not True):
                raise PolicyError("Reviewed TEST applications require repository source eligibility")
            entry["read"] = ["."]
            entry["write_eligible"] = ["."]
        elif not isinstance(entry.get("read"), list) or not isinstance(entry.get("write_eligible"), list):
            raise PolicyError("TEST registration has an invalid source-only scope")
        if entry.get("owner") != "TEST-uk-aq" or entry.get("repository") != TEST_IDENTITIES[ident]:
            raise PolicyError("The local source identity is outside the registered TEST repository catalogue")
        if ident in {"uk-aq-naei-data", "uk-aq-sensors-ingest"} and entry.get("verified") is not False:
            raise PolicyError("NAEI Data and Sensors Ingest remain unavailable until separately reviewed")
        if any(path != "." and not permitted_source(path, entry["read"]) for path in entry["write_eligible"]):
            raise PolicyError("Write eligibility must be within the reviewed read scope")
        for path in (*entry["read"], *entry["write_eligible"]):
            if path == "." and version == 2 and entry.get("source_mode") == "repository":
                continue
            if safe_source_name(path).as_posix() != path:
                raise PolicyError("Repository scopes must use canonical safe relative paths")
    for name, target in data["live_evidence_targets"].items():
        suffix = name.removeprefix("optional-live-")
        if target.get("test_repository") != LIVE_TEST_MAP[suffix] or target.get("target") != f"optional-live-{name}":
            raise PolicyError("LIVE committed-source targets must retain their exact TEST mapping")
    return data


def init(local_path, policy_path, catalogue_path):
    """Create a new unreviewed machine registration from the shipped template."""
    local_path = private_path(str(local_path), field="registration settings path")
    private_parent(local_path)
    paths = {}
    for field, supplied in (("policy", policy_path), ("operator_catalogue", catalogue_path)):
        try:
            path = supplied.expanduser()
            if not path.is_absolute():
                raise PolicyError("Supply absolute source paths for registration setup")
            resolved = private_file(path.resolve(strict=True))
            private_parent(resolved)
            paths[field] = str(resolved)
        except PolicyError:
            raise
        except (OSError, RuntimeError, ValueError):
            raise PolicyError("Check that the registration policy and operator catalogue exist and are accessible") from None
    load_policy(paths["policy"])
    template = Path(__file__).with_name("registration-local.example.json")
    value = json.loads(template.read_text(encoding="utf-8"), object_pairs_hook=unique)
    atomic_json(local_path, {**value, **paths}, replace=False)
    return {"status": "created"}


def scope_files(root, scopes):
    names, directories = set(), 0
    for scope in scopes:
        path = root if scope == "." else root / safe_source_name(scope)
        if not path.exists() or path.is_symlink():
            continue
        if path.is_file():
            names.add(scope)
            continue
        for current, dirs, files in os.walk(path, followlinks=False):
            directories += 1
            if directories > 3000:
                raise PolicyError("Registration scope exceeds its bounded inventory limit")
            current_path = Path(current)
            dirs[:] = sorted(d for d in dirs if d not in EXCLUDED and not (current_path / d).is_symlink()
                             and is_safe((current_path / d).relative_to(root).as_posix()))
            for filename in files:
                item = current_path / filename
                if item.is_symlink() or not item.is_file():
                    continue
                if filename == ".env" or filename.startswith(".env.") and filename not in {".env.example", ".env.template", ".env.sample"}:
                    continue
                relative = item.relative_to(root).as_posix()
                if not is_safe(relative):
                    continue
                names.add(relative)
    return names


def instruction_identities(root, scopes):
    candidates = {"AGENTS.md", "AGENTS.override.md"}
    for name in scope_files(root, scopes):
        parts = Path(name).parts
        for depth in range(1, len(parts)):
            parent = Path(*parts[:depth])
            candidates.update((str(parent / "AGENTS.md"), str(parent / "AGENTS.override.md")))
    result = {}
    for name in sorted(candidates):
        path = root / name
        if not path.exists():
            continue
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 256_000:
            raise PolicyError("An applicable repository instruction is not a bounded regular file")
        result[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    if "AGENTS.md" not in result:
        raise PolicyError("The registered checkout is missing its required root AGENTS.md")
    return result


def validate_scopes(root, scopes):
    if not isinstance(scopes, list) or not scopes:
        raise PolicyError("A verified repository needs explicit read scopes")
    for value in scopes:
        path = root if value == "." else root / safe_source_name(value)
        if path.is_symlink() or not (path.is_dir() or path.is_file()) or path.resolve(strict=True) != path:
            raise PolicyError("A reviewed source path is missing or unsafe")


def inspect_test(ident, spec, local, policy, state):
    if spec.get("verified") is False:
        return {"id": ident, "status": "unavailable", "reason": "repository identity, ownership, role and instruction review is pending"}
    mapping = local["registrations"].get(ident)
    if mapping is None or mapping.get("enabled") is not True:
        return {"id": ident, "status": "disabled"}
    root_text = mapping.get("root")
    if not isinstance(root_text, str) or not root_text:
        return {"id": ident, "status": "unavailable", "reason": "local checkout is not configured"}
    root = Path(root_text).expanduser()
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise PolicyError("Use the canonical local checkout path")
    if not root.is_dir() or root.is_symlink():
        return {"id": ident, "status": "unavailable", "reason": "local checkout is not an ordinary directory"}
    if ident == "test-system-docs":
        git = LocalGit(str(root), state, spec["owner"], spec["repository"], lambda: None, committed_only=True)
        return inspect_docs(ident, spec, root, git)
    validate_scopes(root, spec["read"])
    git = LocalGit(str(root), state, spec["owner"], spec["repository"], lambda: None)
    with checkout_lock(git.root, shared=True):
        return inspect_checkout(ident, spec, root, git)


def inspect_docs(ident, spec, root, git):
    # Authoritative documentation is a separate committed-source capability.
    # Never pass system_docs through the application source broker, and never
    # inspect the documentation working tree or index.
    revision = approved_revision(git.run("rev-parse", "--verify", "HEAD^{commit}", limit=64).decode().strip())
    overview = git.exact_committed(revision, "system_docs/SYSTEM_OVERVIEW.md")
    if overview.state != "present":
        raise PolicyError("The committed authoritative System Docs router is unavailable")
    instruction = git.exact_committed(revision, "AGENTS.md")
    if instruction.state != "present":
        raise PolicyError("The committed authoritative System Docs instructions are unavailable")
    instructions = {"AGENTS.md": instruction.digest}
    git.validate_root()
    if git.run("rev-parse", "--verify", "HEAD^{commit}", limit=64).decode().strip() != revision:
        raise PolicyError("System Docs HEAD changed during committed-source observation")
    return {"id": ident, "environment": "TEST_DOCS", "owner": spec["owner"], "repository": spec["repository"],
            "status": "reviewable", "head": revision, "branch": None, "index": None,
            "source_mode": "committed_only", "dirty_source_files": None, "dirty_files_sha256": None,
            "dirty_file_identities": {}, "instruction_files": instructions,
            "root_identity": list(git.identity), "git_identity": list(git.git_identity), "root": str(root)}


def inspect_checkout(ident, spec, root, git):
    head = git.header()
    if not head["head"]:
        return {"id": ident, "status": "unavailable", "reason": "checkout has no committed HEAD"}
    source_entry = {"review": {"revision": head["head"], "paths": []}}
    source = RepoSource(git, ident, source_entry, spec["read"], {})
    committed = source.entries("head")
    index_entries = source.index
    tracked = set(committed) | set(index_entries)
    scoped_tracked = {name for name in tracked if is_safe(name) and source.allow(name)}
    work = scope_files(root, spec["read"])
    dirty_files, observed, excluded = {}, {}, {}
    text_bytes = 0

    def observe(name):
        # Compare bounded screened local reads with existing Git object IDs,
        # without launching cat-file for each unchanged tracked object.
        blob = source.working_file(name)
        if blob.state == "unavailable":
            raise PolicyError("A tracked source could not be safely observed")
        if blob.state == "present":
            oid = hashlib.sha1(f"blob {len(blob.data)}".encode() + bytes(1) + blob.data,
                               usedforsecurity=False).hexdigest()
            identity = (blob.mode, "blob", oid)
        else:
            identity = None
        return blob, identity

    for name in sorted(scoped_tracked):
        if name in index_entries and index_entries[name] is None:
            raise PolicyError("A scoped index entry is conflicted")
        base, index = committed.get(name), index_entries.get(name)
        blob, current = observe(name)
        text_bytes += len(blob.data or b"")
        if text_bytes > MAX_REGISTRATION_TEXT_BYTES:
            raise PolicyError("Registration exceeds its screened text byte budget")
        observed[name] = (blob.state, blob.mode, blob.size, blob.proof, current)
        if blob.state not in {"present", "missing"}:
            # Withheld content and fingerprints must not enter the proposal.
            excluded[blob.state] = excluded.get(blob.state, 0) + 1
            continue
        if base != index or index != current:
            dirty_files[name] = {"head": base, "index": index,
                                 "worktree": [blob.state, blob.digest, blob.mode]}

    # Re-observe local evidence to detect changes during review. Do not
    # retain file bodies or disclose excluded material's internal proof.
    for name, prior in observed.items():
        blob, current = observe(name)
        if prior != (blob.state, blob.mode, blob.size, blob.proof, current):
            raise PolicyError("Tracked source changed during registration")
    instructions = instruction_identities(root, spec["read"])
    source.entry["review"]["paths"] = sorted(instructions)
    source.instructions(sorted(scoped_tracked | work))
    source.validate()
    root_stat, git_stat = root.stat(), (root / ".git").stat()
    return {"id": ident, "environment": spec.get("environment", "TEST_DOCS" if ident == "test-system-docs" else "TEST"),
            "owner": spec["owner"], "repository": spec["repository"],
            "status": "reviewable", "head": head["head"], "branch": head["branch"],
            "index": head["index"], "dirty_source_files": len(dirty_files),
            "untracked_source_files_excluded": len(work - tracked),
            "tracked_nontext_or_unsafe_excluded": excluded,
            "dirty_files_sha256": digest(dirty_files), "dirty_file_identities": dirty_files,
            "instruction_files": instructions,
            "root_identity": [root_stat.st_dev, root_stat.st_ino], "git_identity": [git_stat.st_dev, git_stat.st_ino],
            "root": str(root), "owner": spec["owner"], "repository": spec["repository"]}


def inspect_all(local_path, policy_path, state):
    local = read_json(local_path)
    policy = load_policy(policy_path)
    if local.get("schema") != "uk-aq-luna-local-registration.v1" or local.get("version") != 1:
        raise PolicyError("Unsupported machine-local registration")
    if set(local) - {"schema", "version", "policy", "operator_catalogue", "registrations", "live_evidence",
                     "last_applied", "last_catalogue_sha256", "last_live_digests"}:
        raise PolicyError("Machine-local registration contains unsupported fields")
    if Path(local["policy"]).expanduser().resolve(strict=True) != Path(policy_path).resolve(strict=True):
        raise PolicyError("Machine registration points to a different shared policy")
    expected_repos = set(policy["repositories"])
    expected_live = {target["target"] for target in policy["live_evidence_targets"].values()}
    if (not isinstance(local.get("registrations"), dict) or set(local["registrations"]) != expected_repos | {policy["authoritative_docs"]["id"]}
            or not isinstance(local.get("live_evidence"), dict) or set(local["live_evidence"]) != expected_live):
        raise PolicyError("Machine registration selections do not match the reviewed shared policy")
    for ident in expected_repos:
        item = local["registrations"][ident]
        if set(item) != {"enabled", "archive_enabled", "root"} or type(item["enabled"]) is not bool or \
                type(item["archive_enabled"]) is not bool or not isinstance(item["root"], str):
            raise PolicyError("Use explicit private TEST repository selections")
    docs_entry = local["registrations"][policy["authoritative_docs"]["id"]]
    if set(docs_entry) != {"enabled", "root"} or type(docs_entry["enabled"]) is not bool or not isinstance(docs_entry["root"], str):
        raise PolicyError("Use a separate read-only System Docs checkout selection")
    for ident, item in local["live_evidence"].items():
        if set(item) != {"enabled", "owner", "repository", "root", "revision", "observed_at", "paths"} or \
                type(item["enabled"]) is not bool or any(not isinstance(item[field], str) for field in
                ("owner", "repository", "root", "revision", "observed_at")) or not isinstance(item["paths"], list):
            raise PolicyError("Use an exact optional committed-source registration")
    rows = []
    for ident, spec in policy["repositories"].items():
        print(f"Registration: inspecting {ident}", file=sys.stderr, flush=True)
        try:
            row = inspect_test(ident, spec, local, policy, state)
        except LockBusy:
            row = {"id": ident, "status": "busy", "reason": "controller checkout reservation is active"}
        except (PolicyError, OSError, ValueError, RuntimeError) as exc:
            safe_reasons = {
                "Registration exceeds its screened text byte budget",
                "Registration scope exceeds its bounded tracked file inventory",
                "Registration scope exceeds its bounded file inventory",
                "Registration scope exceeds its bounded inventory limit",
                "A tracked source could not be safely observed",
                "A scoped index entry is conflicted",
                "Tracked source changed during registration",
                "Applicable local instructions drifted from their reviewed revision",
                "Applicable local instructions require operator review",
                "Local Git output exceeded the bounded metadata limit",
                "Local source origin differs from the registered repository identity",
                "A reviewed source path is missing or unsafe",
                "HEAD or the index changed during the observation",
            }
            reason = str(exc) if isinstance(exc, PolicyError) and str(exc) in safe_reasons else "local identity or bounded scope validation failed"
            row = {"id": ident, "status": "blocked", "reason": reason}
        rows.append(row)
    docs = policy["authoritative_docs"]
    print("Registration: inspecting committed TEST System Docs", file=sys.stderr, flush=True)
    try:
        docs_row = inspect_test(docs["id"], {**docs, "read": ["system_docs"]}, local, policy, state)
    except LockBusy:
        docs_row = {"id": docs["id"], "status": "busy", "reason": "controller checkout reservation is active"}
    except (PolicyError, OSError, ValueError, RuntimeError):
        docs_row = {"id": docs["id"], "status": "blocked", "reason": "authoritative System Docs identity or scope validation failed"}
    rows.append(docs_row)
    return local, policy, rows


def public_rows(rows):
    return [{key: value for key, value in row.items() if key not in ("root", "root_identity", "git_identity", "dirty_file_identities")}
            for row in rows]


def status(local_path, policy_path, state, repository=None, *, inventory=False):
    """Inspect durable identity/permission selection without a source inventory."""
    local = read_json(local_path)
    policy = load_policy(policy_path)
    catalogue = read_json(private_path(local["operator_catalogue"], must_exist=True))
    resolved = catalogue.get("toolbox", {}).get("resolved_catalogue", {})
    if not isinstance(resolved, dict):
        raise PolicyError("The local reviewed registration is unavailable")
    ids = [repository] if repository else (["test-system-docs"] if not inventory else
                                          [*policy["repositories"], "test-system-docs"])
    rows = []
    for ident in ids:
        if ident != "test-system-docs" and ident not in policy["repositories"]:
            raise PolicyError("Select a registered TEST repository")
        selection = local["registrations"].get(ident, {})
        entry = (resolved.get("system_docs") if ident == "test-system-docs" else
                 resolved.get("repositories", {}).get(ident))
        if selection.get("enabled") is not True:
            rows.append({"id": ident, "status": "disabled", "review_required": False})
            continue
        if not isinstance(entry, dict):
            rows.append({"id": ident, "status": "unavailable", "review_required": True})
            continue
        spec = policy["authoritative_docs"] if ident == "test-system-docs" else policy["repositories"][ident]
        root = selection["root"]
        try:
            git = LocalGit(root, state, spec["owner"], spec["repository"], lambda: None,
                           committed_only=ident == "test-system-docs")
            expected = entry if ident == "test-system-docs" else entry["registration"]
            root_stat, git_stat = git.root.stat(), git.git_dir.stat()
            identity_ok = entry.get("root", entry.get("local_checkout", {}).get("root")) == root
            if ident != "test-system-docs":
                identity_ok = (identity_ok
                               and expected.get("root_identity") == [root_stat.st_dev, root_stat.st_ino]
                               and expected.get("git_identity") == [git_stat.st_dev, git_stat.st_ino])
            if ident == "test-system-docs":
                current = approved_revision(git.run("rev-parse", "--verify", "HEAD^{commit}", limit=64).decode().strip())
                permission_ok = entry.get("owner") == spec["owner"] and entry.get("repository") == spec["repository"]
            else:
                current = git.header()["head"]
                expected_write = (spec["write_eligible"] if selection.get("archive_enabled") is True else [])
                permission_ok = (entry["policy"].get("read") == spec["read"]
                                 and entry["policy"].get("write") == expected_write
                                 and entry.get("local_checkout", {}).get("archive_writes") is selection.get("archive_enabled")
                                 and expected.get("owner") == spec["owner"]
                                 and expected.get("repository") == spec["repository"])
            needs_review = not (identity_ok and permission_ok
                                and resolved.get("policy_digest") == hashlib.sha256(Path(policy_path).read_bytes()).hexdigest())
            rows.append({"id": ident, "status": "observed" if not needs_review else "review_required",
                         "current_committed_head": current, "review_required": needs_review,
                         "source_advanced_since_registration": current != entry.get("revision", expected.get("head"))})
        except (PolicyError, OSError, ValueError, KeyError):
            rows.append({"id": ident, "status": "unavailable", "review_required": True})
    return {"status": "observed", "policy_version": policy["version"], "repositories": rows,
            "coverage": {"selected": len(ids), "inspected": len(rows)}}


def review(local_path, policy_path, state, review_path):
    local, policy, rows = inspect_all(local_path, policy_path, state)
    catalogue_digest = hashlib.sha256(Path(local["operator_catalogue"]).read_bytes()).hexdigest()
    changes = []
    for row in rows:
        current = {key: row.get(key) for key in ("status", "head", "index", "dirty_source_files", "dirty_files_sha256", "instruction_files")}
        prior = local.get("last_applied", {}).get(row["id"], {}).get("observation")
        changed = (["new_registration"] if prior is None else
                   [key for key in current if current.get(key) != prior.get(key)])
        if changed:
            changes.append({"id": row["id"], "changed_fields": changed,
                            "before": {key: prior.get(key) for key in changed if prior} if prior else None,
                            "after": {key: current.get(key) for key in changed}})
    prior_catalogue = local.get("last_catalogue_sha256")
    policy_hash = hashlib.sha256(Path(policy_path).read_bytes()).hexdigest()
    prior_policy = next((item.get("policy_digest") for item in local.get("last_applied", {}).values()), None)
    live = local.get("live_evidence", {})
    prior_live = local.get("last_live_digests", {})
    live_changes = []
    for ident, spec in sorted(live.items()):
        normalized = {key: spec.get(key) for key in ("enabled", "owner", "repository", "root", "revision", "observed_at", "paths")}
        current_hash = digest(normalized)
        if prior_live.get(ident) != current_hash:
            live_changes.append({"id": ident, "status": "new" if ident not in prior_live else
                                 "disabled" if spec.get("enabled") is not True else "changed"})
    for ident in sorted(set(prior_live) - set(live)):
        live_changes.append({"id": ident, "status": "removed"})
    proposal = {"schema": "uk-aq-luna-registration-review.v1", "created_at": datetime.now(timezone.utc).isoformat(),
                "policy_digest": policy_hash,
                "local_config_digest": hashlib.sha256(Path(local_path).read_bytes()).hexdigest(),
                "catalogue_digest": catalogue_digest, "repositories": rows, "live_evidence": live}
    proposal["sha256"] = digest(proposal)
    if len(canonical(proposal).encode()) > 1_800_000:
        raise PolicyError("Exact registration evidence exceeds its private review bound")
    atomic_json(review_path, proposal)
    return {"status": "review_required", "sha256": proposal["sha256"], "policy_version": policy["version"],
            "repositories": public_rows(rows), "changes": changes,
            "live_evidence_changes": live_changes,
            "catalogue_changed_since_apply": prior_catalogue is not None and prior_catalogue != catalogue_digest,
            "policy_changed_since_apply": prior_policy is not None and prior_policy != policy_hash,
            "catalogue_will_be_updated": bool(rows), "live_evidence_ids": sorted(live),
            "instruction_rule": "Review exact listed instruction identities; apply requires this exact digest and a fresh matching inventory."}


def apply(local_path, policy_path, state, review_path, sha256):
    review_data = read_json(review_path)
    if review_data.get("sha256") != sha256 or digest({k:v for k,v in review_data.items() if k!="sha256"}) != sha256:
        raise PolicyError("The exact registration review digest does not match")
    local, policy, rows = inspect_all(local_path, policy_path, state)
    if hashlib.sha256(Path(policy_path).read_bytes()).hexdigest() != review_data["policy_digest"] or \
            hashlib.sha256(Path(local_path).read_bytes()).hexdigest() != review_data["local_config_digest"] or \
            digest(rows) != digest(review_data["repositories"]):
        raise PolicyError("Repository identity, contents or instructions changed after review; refresh the proposal")
    requested = {ident for ident, selection in local["registrations"].items()
                 if selection.get("enabled") is True}
    unavailable = [row["id"] for row in rows if row["id"] in requested and row["status"] != "reviewable"]
    if unavailable:
        raise PolicyError("An enabled TEST repository or System Docs checkout is unavailable or needs renewed review")
    catalogue_path = private_path(local["operator_catalogue"], must_exist=True)
    current_catalogue_digest = hashlib.sha256(catalogue_path.read_bytes()).hexdigest()
    if current_catalogue_digest != review_data.get("catalogue_digest"):
        raise PolicyError("The operator catalogue changed after the registration review")
    catalogue = read_json(catalogue_path)
    if not isinstance(catalogue.get("repositories"), dict) or not isinstance(catalogue.get("defaults"), dict):
        raise PolicyError("The existing operator catalogue is not compatible")
    toolbox = catalogue.setdefault("toolbox", {})
    if not isinstance(toolbox, dict):
        raise PolicyError("Existing toolbox settings require explicit operator reconciliation")
    resolved = {"schema": "uk-aq-luna-resolved-catalogue.v1", "version": 1,
                "policy_digest": review_data["policy_digest"], "repositories": {}, "live_sources": {},
                "system_docs": None,
                "live_source_map": {target["target"]: target["test_repository"]
                                    for ident, target in policy["live_evidence_targets"].items()}}
    for row in rows:
        if row["status"] != "reviewable":
            continue
        spec = policy["repositories"].get(row["id"], policy["authoritative_docs"] if row["id"] == "test-system-docs" else None)
        if spec is None:
            continue
        root = row["root"]
        if row["id"] == "test-system-docs":
            resolved["system_docs"] = {"root": root, "owner": spec["owner"], "repository": spec["repository"],
                                        "revision": row["head"], "instruction_files": row["instruction_files"]}
            catalogue["local_system_docs"] = root
            catalogue["defaults"]["docs_revision"] = row["head"]
            continue
        archive_enabled = local["registrations"].get(row["id"], {}).get("archive_enabled") is True
        entry = {"local_checkout": {"root": root, "archive_writes": archive_enabled},
                 "review": {"revision": row["head"], "paths": sorted(row["instruction_files"])},
                 "policy": {"read": spec["read"],
                            "write": spec["write_eligible"] if archive_enabled else [],
                            **({"source_mode": "repository"} if spec.get("source_mode") == "repository" else {})},
                 "registration": {"environment": "TEST", "owner": spec["owner"],
                                  "repository": spec["repository"], "write_eligible": spec["write_eligible"],
                                  "root_identity": row["root_identity"], "git_identity": row["git_identity"],
                                  "head": row["head"], "instruction_files": row["instruction_files"],
                                  "enabled": True}}
        resolved["repositories"][row["id"]] = entry
        if spec.get("source_mode") == "repository":
            executor = catalogue.get("repositories", {}).get(row["id"])
            if executor is None:
                from overnight_installation import profile_for
                if profile_for(__file__) == "full-controller":
                    executor = catalogue["repositories"][row["id"]] = {
                        "policy": {"read": ["."], "write": ["."] if archive_enabled else [],
                                   "git": [], "checks": {}, "source_mode": "repository"},
                        "local_checkout": {"root": root, "archive_writes": archive_enabled},
                        "review": {"revision": row["head"],
                                   "paths": sorted(row["instruction_files"])}
                    }
            if executor is not None:
                if not isinstance(executor.get("policy"), dict):
                    raise PolicyError("Reviewed executor profile is incomplete")
                local_checkout = executor.setdefault("local_checkout", {})
                if not isinstance(local_checkout, dict):
                    raise PolicyError("Reviewed local checkout profile is incomplete")
                local_checkout.update(root=root, archive_writes=archive_enabled)
                executor["review"] = {"revision": row["head"],
                                      "paths": sorted(row["instruction_files"])}
                executor["policy"]["read"] = ["."]
                executor["policy"]["write"] = ["."] if archive_enabled else []
                executor["policy"]["source_mode"] = "repository"
                executor["policy"]["agents_sha256"] = row["instruction_files"]["AGENTS.md"]
                executor["policy"]["agents_files"] = {name: digest for name, digest in
                                                       row["instruction_files"].items() if name != "AGENTS.md"}
                checks = executor.setdefault("daytime_checks", {})
                if not isinstance(checks, dict):
                    raise PolicyError("Reviewed daytime checks require an exact object")
                for builtin, applicability in (("python-parse", "python"),
                                                ("markdown-structure", "markdown"),
                                                ("scoped-diff-check", "all")):
                    if not any(rule.get("builtin") == builtin for rule in checks.values() if isinstance(rule, dict)):
                        name = f"luna-{builtin}"
                        rule = {"builtin": builtin, "timeout": 30, "applies_to": [applicability]}
                        if name in checks and checks[name] != rule:
                            raise PolicyError("Existing reviewed daytime check name conflicts with repository defaults")
                        checks[name] = rule
    for ident, reg in local.get("live_evidence", {}).items():
        target = next((entry for entry in policy["live_evidence_targets"].values()
                       if entry.get("target") == ident), None)
        if not target or reg.get("enabled") is not True:
            continue
        if not all(isinstance(reg.get(k), str) and reg[k] for k in ("owner", "repository", "root", "revision", "observed_at")):
            raise PolicyError("Enabled committed evidence requires an exact identity, checkout, revision and observation time")
        if reg["owner"].casefold().startswith("test-") or reg["owner"].casefold() == "test-uk-aq":
            raise PolicyError("Keep LIVE committed evidence under a separate non-TEST identity")
        approved_revision(reg["revision"])
        try:
            observed = datetime.fromisoformat(reg["observed_at"].replace("Z", "+00:00"))
            if observed.tzinfo is None or observed.timestamp() > datetime.now(timezone.utc).timestamp():
                raise ValueError()
        except (ValueError, OverflowError):
            raise PolicyError("Use an exact past LIVE evidence observation timestamp with an offset") from None
        root = Path(reg["root"]).expanduser()
        if not root.is_absolute() or root.resolve(strict=True) != root:
            raise PolicyError("Use the canonical committed-evidence checkout path")
        source = LocalGit(str(root), state, reg["owner"], reg["repository"], lambda: None, committed_only=True)
        if source.run("cat-file", "-t", reg["revision"], limit=16) != b"commit\n":
            raise PolicyError("The exact locally registered LIVE commit is unavailable")
        root_stat, git_stat = source.root.stat(), source.git_dir.stat()
        paths = reg.get("paths", [])
        if not isinstance(paths, list) or not paths or len(paths) > 80:
            raise PolicyError("Select a bounded exact committed LIVE file scope")
        paths = [safe_source_name(name).as_posix() for name in paths]
        if len(set(paths)) != len(paths):
            raise PolicyError("Select distinct committed LIVE files")
        resolved["live_sources"][ident] = {"enabled": True, "root": str(root), "owner": reg["owner"],
                                           "repository": reg["repository"], "revision": reg["revision"],
                                           "observed_at": reg["observed_at"], "paths": paths,
                                           "root_identity": [root_stat.st_dev, root_stat.st_ino],
                                           "git_identity": [git_stat.st_dev, git_stat.st_ino]}
    # Only v2 source eligibility changes executor profiles; Git, operations and other settings remain reviewed.
    old_resolved = toolbox.get("resolved_catalogue", {})
    previously_managed = set(old_resolved.get("live_sources", {})) if isinstance(old_resolved, dict) else set()
    prior_manual_live = {key: value for key, value in toolbox.get("live_sources", {}).items()
                         if key not in previously_managed}
    toolbox["resolved_catalogue"] = resolved
    toolbox.setdefault("repositories", {})
    toolbox["live_sources"] = {**prior_manual_live, **resolved["live_sources"]}
    toolbox["live_source_map"] = {**toolbox.get("live_source_map", {}), **resolved["live_source_map"]}
    prior = {key: value for key, value in toolbox.items() if key != "resolved_catalogue"}
    backup_dir = private_path(str(Path(state).expanduser() / "registration-backups"), must_exist=False)
    backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup = backup_dir / f"catalogue-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{current_catalogue_digest[:12]}.json"
    if backup.exists():
        raise PolicyError("A same-identity private catalogue backup already exists")
    with lock(Path(state).expanduser() / "controller.lock"):
        if (hashlib.sha256(catalogue_path.read_bytes()).hexdigest() != current_catalogue_digest or
                hashlib.sha256(Path(local_path).read_bytes()).hexdigest() != review_data["local_config_digest"]):
            raise PolicyError("The operator catalogue or registration changed during apply; review again")
        atomic_bytes(backup, catalogue_path.read_bytes())
        atomic_json(catalogue_path, catalogue)
        applied = local.setdefault("last_applied", {})
        for row in rows:
            if row["status"] == "reviewable":
                observed = {key: row.get(key) for key in ("head", "index", "dirty_source_files", "dirty_files_sha256", "instruction_files")}
                applied[row["id"]] = {"observation_digest": digest(observed), "observation": observed,
                                       "policy_digest": review_data["policy_digest"]}
        local["last_live_digests"] = {
            ident: digest({key: spec.get(key) for key in ("enabled", "owner", "repository", "root", "revision", "observed_at", "paths")})
            for ident, spec in local.get("live_evidence", {}).items()}
        local["last_catalogue_sha256"] = hashlib.sha256(catalogue_path.read_bytes()).hexdigest()
        atomic_json(local_path, local)
    return {"status": "applied", "catalogue_backup": backup.name, "repositories": len(resolved["repositories"]),
            "live_evidence": len(resolved["live_sources"]), "system_docs": bool(resolved["system_docs"]),
            "preserved_toolbox_settings": sorted(prior)}


def refresh(local_path, policy_path, state, review_path):
    """Refresh is proposal-only: every refreshed identity still requires explicit apply."""
    return review(local_path, policy_path, state, review_path)


def rollback(local_path, state, backup_name, backup_sha256, current_sha256):
    local = read_json(local_path)
    catalogue_path = private_path(local["operator_catalogue"], must_exist=True)
    safe_name = Path(backup_name).name
    if safe_name != backup_name or not re.fullmatch(r"catalogue-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.json", safe_name):
        raise PolicyError("Select an exact generated private catalogue backup name")
    backup = Path(state).expanduser() / "registration-backups" / safe_name
    backup = private_file(backup)
    old, current = backup.read_bytes(), catalogue_path.read_bytes()
    if hashlib.sha256(old).hexdigest() != backup_sha256 or hashlib.sha256(current).hexdigest() != current_sha256:
        raise PolicyError("The exact private backup or current catalogue digest does not match")
    restored = json.loads(old, object_pairs_hook=unique)
    if not isinstance(restored, dict) or not isinstance(restored.get("repositories"), dict):
        raise PolicyError("The selected private backup is not an operator catalogue")
    with lock(Path(state).expanduser() / "controller.lock"):
        if hashlib.sha256(catalogue_path.read_bytes()).hexdigest() != current_sha256:
            raise PolicyError("The operator catalogue changed during rollback")
        atomic_bytes(catalogue_path, old)
    return {"status": "rolled_back", "backup": safe_name, "restored_sha256": hashlib.sha256(old).hexdigest(),
            "new_registration_review_required": True}
