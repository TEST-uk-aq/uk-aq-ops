"""Immutable operator scope, deadline and allowance policy."""
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import stat
import time
from zoneinfo import ZoneInfo

LONDON = ZoneInfo("Europe/London")
WINDOWS = {"five_hour": 300, "weekly": 10080}
GIT_ACTIONS = {"branch", "commit", "push", "pr", "revert"}
REMOTE_CLASSES = {"deploy", "validate", "write", "migration", "reconcile", "backfill", "rollback", "inspect", "evidence"}
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\Z")
REVISION = re.compile(r"[0-9a-f]{40}\Z")
SHARED_FINDINGS = "same_run_v1"
SHARED_FINDINGS_SCOPE = ("Other objectives in this run receive screened findings and receipt provenance. "
                         "Repository and provider permissions remain task-scoped.")
SINGLE_OBJECTIVE_FINDINGS_SCOPE = "Single daytime objective; no cross-objective findings are available."
SECRET_SIGNATURE = re.compile(
    r"(?i)\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?)[\w-]{16,}|"
    r"\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|"
    r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\Z)"
)
SECRET_LITERAL = re.compile(
    r"""(?ix)\b[\w-]*(?:token|secret|password|api[_-]?key|credentials?)['"]?\s*[:=]\s*
         (?: (?P<quote>['"])(?P<quoted>[^'"\r\n]+)(?P=quote)(?!['"])
             | (?P<bare>[^\s'",;]+))"""
)
FETCH_CREDENTIALS_MODE = re.compile(
    r"""(?x)(?:(?<=\{)|(?<=,))[ \t\r\n]*
       (?P<key>credentials)
       [ \t\r\n]*:[ \t\r\n]*(?P<quote>['"])(?:omit|same-origin|include)(?P=quote)
       (?=[ \t\r\n]*[,}])"""
)
CREDENTIAL_SCREENING_DIAGNOSTIC = (
    "Source matched credential screening; archive eligibility was not determined. "
    "Source content and fingerprint withheld."
)
PLACEHOLDER = re.compile(
    r"(?i)^(?:<[^>]+>|\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|"
    r"(?:your|example|sample|dummy|placeholder|replace[-_]?me|change[-_]?me|redacted|test|fake)(?:[-_].*)?|"
    r"null|none|undefined|true|false|str|string|x{3,}|\*{3,})$"
)
CREDENTIAL_URL = re.compile(r"(?i)https?://[^\s/:@]+:(?P<password>[^\s/@]+)@")
BEARER_VALUE = re.compile(r"(?i)\bbearer\s+(?P<value>[a-z0-9_./+=-]{16,})(?![\w-])")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

# Recognise only simple --set-secrets arguments to gcloud run deploy.
SHELL_WORD = r"""(?:[^ \t\r\n"'\x60\\;&|<>()#]|"[^"\r\n\x60\\]*"|'[^'\r\n]*')+"""
SHELL_SPACE = r"(?:[ \t]|\\\r?\n)+"
CLOUD_RUN_DEPLOY = re.compile(
    rf"(?m)(?<!\\\n)(?<!\\\r\n)^[ \t]*gcloud[ \t]+run[ \t]+deploy"
    rf"(?P<args>(?:{SHELL_SPACE}{SHELL_WORD})+)[ \t]*\r?$"
)
ENV_NAME = r"[A-Z_][A-Z0-9_]*"
VERSION_SELECTOR = re.compile(r":(?:latest|[0-9]+)\Z", re.IGNORECASE)
ENV_REFERENCE = rf"\$(?:\{{{ENV_NAME}\}}|{ENV_NAME})"
NAMED_BINDING = re.compile(
    rf"{ENV_NAME}=(?:[A-Za-z0-9_][A-Za-z0-9_-]{{0,254}}|{ENV_REFERENCE}):(?:latest|[1-9][0-9]*)"
)
STEP_OUTPUT = re.compile(r"\$\{\{ steps\.([\w-]+)\.outputs\.([\w-]+) \}\}")
DYNAMIC_BINDINGS = re.compile(rf"{ENV_REFERENCE}|\$\{{\{{ (?:env|vars|secrets)\.[\w-]+ \}}\}}")
OUTPUT_EXPORT = re.compile(
    rf'(?m)^[ \t]*echo "([\w-]+)=\$\{{({ENV_NAME})\}}"[ \t]+>>[ \t]+"\$(?:\{{GITHUB_OUTPUT\}}|GITHUB_OUTPUT)"[ \t]*\r?$'
)
LIST_ASSIGNMENT = re.compile(rf'(?m)^[ \t]*({ENV_NAME})="([^"\r\n]*)"[ \t]*\r?$')



class PolicyError(ValueError):
    """A rejected configuration or scoped request."""


class CredentialScreeningError(PolicyError):
    """Source content was withheld after matching credential screening."""

    def __init__(self):
        super().__init__(CREDENTIAL_SCREENING_DIAGNOSTIC)


def shell_context(text, indent=0):
    # Keep source offsets, but ignore command lookalikes in common shell literals.
    literals = re.compile(
        rf"""(?mx)
        (?<!<)<<(?!<)(?P<tabs>-)?[ \t]*(?P<quote>['"]?)(?P<end>[A-Za-z_][A-Za-z0-9_]*)(?P=quote)
            (?=[ \t\r\n]|$)[^<\\\n]*\n[\s\S]*?(?:^[ ]{{{indent}}}(?(tabs)\t*)(?P=end)\r?$|\Z)
        | (?<!<)<<(?!<)[\s\S]*\Z
        | (?<!\S)\#[^\n]* | \\[^\r\n]
        | '[^']*(?:'|\Z) | "(?:[^"\\]|\\[\s\S])*(?:"|\Z)
        | \x60(?:[^\x60\\]|\\[\s\S])*(?:\x60|\Z)
        """
    )
    return literals.sub(lambda match: re.sub(r"[^\r\n]", "#", match[0]) if "\n" in match[0] else match[0], text)


def deploy_secret_arguments(text):
    for command in CLOUD_RUN_DEPLOY.finditer(text):
        words = list(re.finditer(SHELL_WORD, command["args"]))
        flags = [index for index, word in enumerate(words)
                 if word[0] == "--set-secrets" or word[0].startswith("--set-secrets=")]
        if len(flags) != 1:
            continue
        index = flags[0]
        if any(word[0] in ("--", '"--"', "'--'") for word in words[:index]):
            continue
        name, equals, _ = words[index][0].partition("=")
        if not equals and index + 1 == len(words):
            continue
        token = words[index] if equals else words[index + 1]
        start = command.start("args") + token.start() + (len(name) + 1 if equals else 0)
        end = command.start("args") + token.end()
        if end - start >= 2 and text[start] in ('"', "'") and text[end - 1] == text[start]:
            start, end = start + 1, end - 1
        yield start, end


def indented_blocks(text, heading, indent):
    # The supported Actions form uses ordinary two-space indentation and literal run blocks.
    return re.finditer(rf"(?m)^{heading}[ \t]*\r?\n(?P<body>(?:^(?: {{{indent}}}[^\n]*|[ \t]*\r?$)(?:\n|\Z))*)",
                       text)


def cloud_run_binding_lists(text):
    if "--set-secrets" not in text:
        return
    jobs = list(indented_blocks(text, "jobs:", 2))
    if not jobs:
        context = shell_context(text)
        for start, end in deploy_secret_arguments(context):
            if not (DYNAMIC_BINDINGS.fullmatch(context, start, end) or STEP_OUTPUT.fullmatch(context, start, end)):
                yield start, end
        return

    for jobs_block in jobs:
        for job in indented_blocks(jobs_block["body"], r"  [\w-]+:", 4):
            for steps in indented_blocks(job["body"], "    steps:", 6):
                # Only a later deploy step in this job can establish the binding context for an output.
                outputs = {}
                for step in indented_blocks(steps["body"], r"      - [^\n]*", 8):
                    # Include the step's first key, which can be written after the list dash.
                    step_text = step[0].replace("      - ", "        ", 1)
                    step_id = re.search(r"(?m)^        id: ([\w-]+)[ \t]*\r?$", step_text)
                    for run in indented_blocks(step_text, r"        run: \|", 10):
                        body = shell_context(run["body"], indent=10)
                        offset = sum(block.start("body") for block in (jobs_block, job, steps, run)) + step.start()
                        for start, end in deploy_secret_arguments(body):
                            reference = STEP_OUTPUT.fullmatch(body, start, end)
                            if reference:
                                yield from outputs.get(reference.groups(), ())
                            elif not DYNAMIC_BINDINGS.fullmatch(body, start, end):
                                yield offset + start, offset + end
                        if step_id:
                            for export in OUTPUT_EXPORT.finditer(body):
                                output, variable = export.groups()
                                locations = []
                                for assignment in LIST_ASSIGNMENT.finditer(body, 0, export.start()):
                                    if assignment[1] != variable:
                                        continue
                                    start, end = assignment.span(2)
                                    append = "${" + variable + "},"
                                    if body.startswith(append, start, end):
                                        start += len(append)
                                    if not DYNAMIC_BINDINGS.fullmatch(body, start, end):
                                        locations.append((offset + start, offset + end))
                                outputs[(step_id[1], output)] = locations


def redact(value):
    # Independent detectors see the entire text, including every binding value.
    value = SECRET_SIGNATURE.sub("[redacted]", value)
    value = CREDENTIAL_URL.sub(lambda match: match[0] if PLACEHOLDER.fullmatch(match["password"])
                                else "[redacted]", value)
    value = BEARER_VALUE.sub(lambda match: match[0] if PLACEHOLDER.fullmatch(match["value"])
                             else "[redacted]", value)

    def literal(match):
        field = "quoted" if match["quoted"] else "bare"
        captured = match[field]
        prefix = match[0][:match.start(field) - match.start()]
        if VERSION_SELECTOR.search(captured) and (match["quoted"] or "=" in prefix):
            return "[redacted]"
        if PLACEHOLDER.fullmatch(captured):
            return match[0]
        if match["bare"]:
            # Plain identifiers and expressions are common in source. Only recognise
            # unquoted assignments in explicit, shell-style uppercase key syntax.
            key, delimiter, bare_value = match[0].partition("=")
            if (not delimiter or not re.fullmatch(r"[A-Z_][A-Z0-9_]*", key)
                    or bare_value != captured or re.search(r"[(){}$\[\]\\]", captured)
                    or re.fullmatch(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+", captured)):
                return match[0]
        return "[redacted]"

    def redact_literals(text):
        fetch_modes = {(match.start("key"), match.end())
                       for match in FETCH_CREDENTIALS_MODE.finditer(text)}
        return SECRET_LITERAL.sub(
            lambda match: match[0] if match.span() in fetch_modes else literal(match), text
        )

    parts = []
    position = 0
    for start, end in sorted(set(cloud_run_binding_lists(value))):
        parts.append(redact_literals(value[position:start]))
        expands_variables = value[start - 1] != "'"
        parts.append(",".join(
            item if NAMED_BINDING.fullmatch(item) and (expands_variables or "$" not in item) else "[redacted]"
            for item in value[start:end].split(",")
        ))
        position = end
    parts.append(redact_literals(value[position:]))
    return "".join(parts)


def contains_secret(value):
    return redact(value) != value


def clean(value, limit=2000):
    return CONTROL.sub("", redact(str(value)))[:limit]


def bounded_finding(value, limit):
    """Retain redacted prose within an explicit character limit."""
    value = CONTROL.sub("", redact(value))
    if len(value) <= limit:
        return value
    marker = " … [truncated]"
    return value[:limit - len(marker)].rstrip() + marker


def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False)


def fingerprint(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def content_digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else "missing"


def candidate_digest(snapshots):
    combined = hashlib.sha256()
    for row in sorted(snapshots, key=lambda item: item["path"]):
        if row["expected"] != content_digest(row["original"]):
            combined.update(f'{row["path"]}\0{row["expected"]}\n'.encode())
    return combined.hexdigest()


def file_hash(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def controller_fingerprint():
    directory = Path(__file__).resolve().parent
    paths = [*directory.glob("overnight*.py"), directory / "oscar_mcp.py", directory / "oscar_mcp_output.py"]
    return fingerprint({path.name: file_hash(path) for path in paths})


def utc(epoch=None):
    return datetime.fromtimestamp(time.time() if epoch is None else epoch, timezone.utc).isoformat(timespec="seconds")


def deadline(value):
    requested = datetime.fromisoformat(value)
    wall = requested.replace(tzinfo=None)
    valid = {option.timestamp(): option for fold in (0, 1)
             if (option := wall.replace(tzinfo=LONDON, fold=fold))
             and datetime.fromtimestamp(option.timestamp(), LONDON).replace(tzinfo=None) == wall}
    matches = [stamp for stamp, option in valid.items()
               if requested.tzinfo is None or option.utcoffset() == requested.utcoffset()]
    if len(matches) != 1:
        raise PolicyError("Use an unambiguous Europe/London deadline, with an explicit offset during the autumn overlap")
    return matches[0]


MANAGER_REVIEWED = "manager_reviewed"
MANAGER_WAIT_REASON = "useful_authorised_work_exhausted"
MANAGER_COMPLETED = "Manager confirmed useful authorised work exhausted"


SCHEDULE_WAIT_REASONS = (
    "waiting_for_start_time", "waiting_for_controller", "waiting_for_included_allowance", "allowance_unavailable",
)


def start_epoch(value):
    value = text(value, "start_at timestamp", 40)
    if not re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}", value):
        raise PolicyError("Use an ISO 8601 start_at timestamp with a date and time")
    instant = datetime.fromisoformat(value)
    return instant.timestamp() if instant.tzinfo is not None else deadline(value)


def keys(value, required, optional=()):
    if not isinstance(value, dict) or not set(required) <= value.keys() or value.keys() - set(required) - set(optional):
        raise PolicyError("Expected fields " + ", ".join(required) + " (optional " + ", ".join(optional) + ")")


def text(value, field, limit=4000):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\x00" in value:
        raise PolicyError(f"Invalid {field}")
    return value


def slug(value):
    if not isinstance(value, str) or not SLUG.fullmatch(value) or value.endswith((".", ".lock")) or ".." in value:
        raise PolicyError("Invalid identifier")
    return value


def reviewed_repository_aliases(resolved, catalogue, test_owner):
    """Build a small alias map from reviewed TEST registration to executor profile IDs."""
    if resolved is None:
        return {}
    if (not isinstance(resolved, dict) or resolved.get("schema") != "uk-aq-luna-resolved-catalogue.v1" or
            resolved.get("version") != 1 or not isinstance(resolved.get("repositories"), dict) or
            not isinstance(catalogue, dict) or not isinstance(catalogue.get("repositories"), dict)):
        raise PolicyError("The reviewed local repository catalogue is unavailable")
    aliases = {}
    for canonical_id, entry in resolved["repositories"].items():
        slug(canonical_id)
        registration = entry.get("registration") if isinstance(entry, dict) else None
        if not isinstance(registration, dict):
            continue
        owner = registration.get("owner")
        if (registration.get("environment") != "TEST" or not isinstance(owner, str) or
                owner.casefold() != test_owner.casefold() or registration.get("enabled") is False):
            continue
        actual = slug(registration.get("repository"))
        canonical_name = slug(canonical_id)
        names = {actual, "TEST-" + actual}
        if actual.casefold() == canonical_name.casefold():
            names.add("TEST-" + canonical_name)
        for name in names:
            try:
                alias = slug(name).casefold()
            except PolicyError:
                continue
            aliases.setdefault(alias, set()).add(canonical_id)
    return {name: tuple(sorted(targets)) for name, targets in aliases.items()}


def registered_repository(value, registry, test_owner, *, aliases=None):
    """Resolve canonical IDs and only unambiguous aliases from reviewed TEST registration."""
    requested = slug(value)
    if not isinstance(registry, dict) or not isinstance(test_owner, str):
        raise PolicyError("The reviewed repository registration is unavailable")
    candidates = {requested} if requested in registry else set()
    if aliases is not None:
        if not isinstance(aliases, dict):
            raise PolicyError("The reviewed repository aliases are unavailable")
        targets = aliases.get(requested.casefold(), ())
        if not isinstance(targets, (list, tuple, set, frozenset)):
            raise PolicyError("The reviewed repository aliases are invalid")
        candidates.update(targets)
    for canonical_id, entry in registry.items():
        registration = entry.get("registration", {}) if isinstance(entry, dict) else {}
        owner = registration.get("owner")
        if (registration.get("environment") != "TEST" or not isinstance(owner, str) or
                owner.casefold() != test_owner.casefold() or not isinstance(registration.get("repository"), str)):
            continue
        try:
            canonical_name = slug(canonical_id)
            target_name = slug(registration["repository"])
            names = {target_name, "TEST-" + target_name}
            if target_name.casefold() == canonical_name.casefold():
                names.add("TEST-" + canonical_name)
            if any(requested.casefold() == name.casefold() for name in names):
                candidates.add(canonical_id)
        except PolicyError:
            continue
    if len(candidates) > 1:
        raise PolicyError("Repository identifier is ambiguous in reviewed TEST registration")
    return next(iter(candidates)) if candidates else requested


def reasoning_effort(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", value) or contains_secret(value):
        raise PolicyError("Reasoning effort must be a supported lowercase Codex effort identifier")
    if value == "ultra":
        raise PolicyError("Ultra reasoning can delegate work outside controller turn admission")
    return value


def integer(value, low, high, field):
    if type(value) is not int or not low <= value <= high:
        raise PolicyError(f"{field} must be an integer from {low} to {high}")
    return value


def relative(value):
    raw = text(value, "path", 500)
    path = PurePosixPath(raw)
    if path.is_absolute() or not path.parts or str(path) != raw or any(part in {".", ".."} for part in path.parts):
        raise PolicyError("Use a canonical repository-relative path")
    return path


def private_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        raise PolicyError(f"Expected a private, user-owned regular file named {path.name}")
    return path


def outside_sync(path):
    resolved = path.expanduser().resolve()
    parts = {part.casefold() for part in resolved.parts}
    if "users" == resolved.name.casefold() or resolved in {Path("/"), Path.home().resolve()}:
        raise PolicyError("Choose a dedicated local directory")
    if any(part.startswith("dropbox") for part in parts) or parts & {"cloudstorage", "mobile documents"}:
        raise PolicyError("Choose a dedicated directory outside synced storage")
    return resolved


def private_dir(path):
    path = outside_sync(path)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PolicyError(f"Directory {path.name} must be owned by this user and mode 0700")
    return path


def is_within(path, directory):
    return path == directory or directory in path.parents


def load_json(path, max_bytes=1_000_000):
    with Path(path).open("rb") as handle:
        data = handle.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise PolicyError("JSON file exceeds its size limit")
    return json.loads(data)


def bounded_json(value, max_bytes=32_768):
    encoded = canonical(value)
    if len(encoded) > max_bytes:
        raise PolicyError("JSON payload exceeds its size limit")
    return value


SYSTEM_TOOL_ROOTS = tuple(Path(path) for path in (
    "/bin", "/usr/bin", "/usr/lib", "/opt/local", "/opt/homebrew", "/usr/local",
    "/Library/Developer/CommandLineTools",
))


def validate_tool_profiles(config, root, *, fill=False):
    profiles = config.get("tool_profiles", {})
    if not isinstance(profiles, dict) or len(profiles) > 20:
        raise PolicyError("Provide up to 20 named tooling profiles")
    managed = [root, Path(config["codex_home"]), Path(config["repositories_root"]),
               *(Path(config[field]) for field in ("git_credentials", "authority", "docs_checkout") if config.get(field))]
    tool_root = outside_sync(Path(config["tools_root"])) if config.get("tools_root") else None
    if tool_root and any(is_within(tool_root, tree) or is_within(tree, tool_root) for tree in managed):
        raise PolicyError("The optional operator tools directory must be separate from managed state")
    allowed_roots = SYSTEM_TOOL_ROOTS + ((tool_root,) if tool_root else ())
    for name, profile in profiles.items():
        slug(name)
        keys(profile, ("executables", "assets"))
        commands, assets = profile["executables"], profile["assets"]
        if not isinstance(commands, dict) or not 1 <= len(commands) <= 12 or not isinstance(assets, list) or len(assets) > 500:
            raise PolicyError("Invalid tool profile executable or asset list")
        for alias in commands:
            slug(alias)
        size = 0
        for descriptor in [*commands.values(), *assets]:
            keys(descriptor, ("path",), ("sha256", "resolved"))
            requested = Path(text(descriptor["path"], "trusted tool path")).expanduser()
            if not requested.is_absolute() or ".." in requested.parts:
                raise PolicyError("Use an absolute installed tool or asset path")
            path = outside_sync(requested).resolve(strict=True)
            if (not path.is_file() or not all(any(item != tree and is_within(item, tree) for tree in allowed_roots)
                                             for item in (requested, path))
                    or any(is_within(item, tree) for tree in managed for item in (requested, path))):
                raise PolicyError("Allowlist individual installed tool or asset files outside managed state")
            size += path.stat().st_size
            if size > 512_000_000:
                raise PolicyError("Tool profile assets exceed the byte budget")
            digest = file_hash(path)
            if ((not fill or "sha256" in descriptor) and descriptor.get("sha256") != digest
                    or descriptor.get("resolved", str(path)) != str(path)):
                raise PolicyError(f"Pinned tool or asset changed: {path.name}")
            descriptor.update(path=str(requested), resolved=str(path), sha256=digest)
        for desc in commands.values():
            if not os.access(desc["path"], os.X_OK):
                raise PolicyError("Tool profile executable must be executable")
    return profiles


def overnight_auth_home():
    path = Path.home().resolve() / ".local/state/uk-aq-overnight-auth"
    if outside_sync(path) != path:
        raise PolicyError("Use the dedicated private overnight authentication directory")
    return path


def validate_test_owner(owner):
    if not slug(owner).casefold().startswith("test-"):
        raise PolicyError("Configure the separately named TEST GitHub owner")


def validate_config(config, root, *, fill_tool_hashes=False):
    keys(config, ("version", "codex_binary", "codex_home", "repositories_root", "test_owner", "docs_repo"),
         ("git_credentials", "git_author", "authority", "docs_checkout", "tool_profiles", "tools_root",
          "action_delivery", "codex_model", "codex_speed", "codex_account_sha256"))
    if type(config["version"]) is not int or config["version"] != 1:
        raise PolicyError("Unsupported controller configuration version")
    if config.get("action_delivery", "direct") not in ("direct", "structured_only"):
        raise PolicyError("Action delivery must be direct or structured_only")
    if "codex_model" in config and contains_secret(slug(config["codex_model"])):
        raise PolicyError("Invalid Codex model identifier")
    if "codex_speed" in config:
        if config["codex_speed"] not in ("standard", "fast") or not config.get("codex_model"):
            raise PolicyError("Pin an exact Codex model and supported speed")
    for field in ("codex_home", "repositories_root"):
        config[field] = str(outside_sync(Path(text(config[field], field))))
    runtime = Path(config["codex_home"])
    repos = Path(config["repositories_root"])
    if (runtime == repos or is_within(runtime, repos) or is_within(repos, runtime)
            or is_within(root, repos) or is_within(repos, root) or is_within(root, runtime)
            or runtime == root or runtime == (Path.home() / ".codex").resolve()):
        raise PolicyError("Use separate dedicated runtime, Codex and repository directories")
    if "codex_account_sha256" in config:
        if not re.fullmatch(r"[0-9a-f]{64}", text(config["codex_account_sha256"], "ChatGPT account pin")):
            raise PolicyError("Provide the SHA-256 of the dedicated ChatGPT account email")
        auth = overnight_auth_home()
        if any(is_within(auth, path) or is_within(path, auth) for path in (root, runtime, repos)):
            raise PolicyError("Keep overnight authentication separate from run and repository directories")
    binary = Path(text(config["codex_binary"], "codex_binary")).expanduser().resolve(strict=True)
    if not binary.is_file() or not os.access(binary, os.X_OK) or is_within(binary, runtime) or is_within(binary, repos):
        raise PolicyError("Use a trusted installed Codex binary outside the managed trees")
    config["codex_binary"] = str(binary)
    validate_test_owner(config["test_owner"])
    slug(config["docs_repo"])
    for field in ("git_credentials", "authority"):
        if config.get(field):
            path = outside_sync(Path(text(config[field], field)))
            if is_within(path, repos) or is_within(path, runtime):
                raise PolicyError(f"{field} must be outside the candidate and Codex directories")
            config[field] = str(path)
    if config.get("docs_checkout"):
        config["docs_checkout"] = str(Path(config["docs_checkout"]).expanduser().resolve(strict=True))
    validate_tool_profiles(config, root, fill=fill_tool_hashes)
    if config.get("git_author"):
        keys(config["git_author"], ("name", "email"))
        for field, value in config["git_author"].items():
            text(value, field, 180)
            if any(char in value for char in "\r\n<>"):
                raise PolicyError("Invalid Git author")
    return config


def evidence_profile(spec):
    """Verify only the selected operator-managed installation and private binding."""
    from overnight_evidence import EvidenceError, load_binding, validate_scope

    scope = spec["scope"]
    try:
        validate_scope(scope)
        private_root = (Path.home() / ".config" / "uk-aq-overnight").resolve(strict=True)
        if private_root != outside_sync(private_root) or private_root.stat().st_uid != os.getuid() or (
                private_root.stat().st_mode & 0o077):
            raise PolicyError("Evidence requires the private overnight configuration directory")
        for item in (scope["profile"], scope["python"], spec["adapter"]):
            path = Path(item)
            if not is_within(path, private_root) or not is_within(path.parent.resolve(strict=True), private_root):
                raise PolicyError("Install evidence profiles, adapters and runtime inside the private overnight directory")
        private_file(Path(spec["adapter"]))
        runtime = Path(scope["python"])
        if not runtime.is_file() or not os.access(runtime, os.X_OK) or file_hash(runtime) != scope["python_sha256"]:
            raise PolicyError("Evidence interpreter differs from the exact reviewed runtime")
        profile, _ = load_binding(scope)
        credential = Path(profile["credential"])
        billing_credentials = private_root.parent.parent / ".local/share/uk-aq-gcp-billing/TEST/credentials"
        approved_existing = (scope["provider"] == "local_mysql" and
                             credential == billing_credentials / "mysql-reader-password") or (
                                 scope["provider"] == "google" and scope["kinds"] == ["billing"] and
                                 credential == billing_credentials / "google-application-credentials.json")
        if credential.parent != Path(scope["profile"]).parent and not approved_existing:
            raise PolicyError("Use a colocated evidence credential or the approved private TEST billing credential")
    except EvidenceError as exc:
        raise PolicyError(str(exc)) from None
    except (OSError, ValueError, TypeError) as exc:
        if isinstance(exc, PolicyError):
            raise
        raise PolicyError("Evidence installation or private binding is unavailable") from None


LOCAL_PINNED_BASELINE = "local_only_pinned"


def eligible_local_baselines(manifest):
    return (manifest["mode"] == "overnight"
            and all(set(repo["git"]) <= {"branch", "commit"} for repo in manifest["repos"].values())
            and all(op["class"] == "evidence" for op in manifest["operations"].values()))


def allows_baseline_advance(manifest):
    return manifest.get("baseline_policy") == LOCAL_PINNED_BASELINE and eligible_local_baselines(manifest)


def validate_check_rules(checks, config):
    if not isinstance(checks, dict) or len(checks) > 20:
        raise PolicyError("Invalid structural checks")
    for check, rule in checks.items():
        slug(check)
        if not isinstance(rule, dict):
            raise PolicyError("Invalid structural check rule")
        applicability = rule.get("applies_to")
        if applicability is not None and (not isinstance(applicability, list) or not applicability
                or any(not isinstance(item, str) for item in applicability)
                or len(set(applicability)) != len(applicability)
                or not set(applicability) <= {"python", "markdown", "javascript", "typescript",
                                              "shell", "sql", "yaml", "json", "all"}):
            raise PolicyError("Structural check applicability must be an exact reviewed file class")
        optional = ("applies_to",)
        if "builtin" in rule:
            keys(rule, ("builtin", "timeout"), optional)
            if rule["builtin"] not in {"python-parse", "markdown-structure", "scoped-diff-check"}:
                raise PolicyError("Unknown deterministic structural check")
            if rule["builtin"] == "python-parse" and applicability != ["python"]:
                raise PolicyError("Python parse must apply exactly to Python files")
            if rule["builtin"] == "markdown-structure" and applicability != ["markdown"]:
                raise PolicyError("Markdown structure must apply exactly to Markdown files")
            if rule["builtin"] == "scoped-diff-check" and applicability != ["all"]:
                raise PolicyError("Scoped whitespace check must apply to all edited files")
        elif "profile" in rule:
            keys(rule, ("profile", "steps", "timeout"), optional)
            profile = config.get("tool_profiles", {}).get(rule["profile"])
            steps = rule["steps"]
            if not profile or not isinstance(steps, list) or not 1 <= len(steps) <= 12:
                raise PolicyError("Select an approved tool profile and up to 12 steps")
            allowed = profile["executables"]
        else:
            keys(rule, ("argv", "timeout"), optional)
            steps = [rule["argv"]]
            allowed = {"/usr/bin/python3", "/bin/sh", "/bin/bash", "/usr/bin/true", "/usr/bin/false"}
        for argv in (() if "builtin" in rule else steps):
            if not isinstance(argv, list) or not argv or argv[0] not in allowed:
                raise PolicyError("Structural check executable is outside the approved profile")
            for argument in argv:
                text(argument, "structural check argument", 4000)
        integer(rule["timeout"], 1, 180, "structural check timeout")


def validate_manifest(manifest, config, root, *, provisional=False):
    keys(manifest, ("version", "mode", "deadline", "usage", "turns_per_task", "experiments_per_task",
                    "max_tasks", "repos", "operations", "tasks", "exclusions"),
         ("docs_revision", "docs_authority", "templates", "shared_findings", "reasoning_effort", "controller_sha256", "start_at", "baseline_policy",
          "exhaustion_policy", "management_minutes", "historical_findings", "development_profile",
          "manager_client", "manager_account", "usage_phase", "direct_checkout", "codex_sha256",
          "air_baseline", "delegation_request_id", "permission_ceiling", "daytime_boundary_sha256",
          "daytime_runtime_sha256", "daytime_evidence_queries", "daytime_capabilities"))
    if type(manifest["version"]) is not int or manifest["version"] != 1 or manifest["mode"] not in {"local", "overnight"}:
        raise PolicyError("Unsupported run manifest version or mode")
    if "shared_findings" in manifest and manifest["shared_findings"] != SHARED_FINDINGS:
        raise PolicyError("Unsupported shared findings policy")
    if "controller_sha256" in manifest and manifest["controller_sha256"] != controller_fingerprint():
        raise PolicyError("The proposal's installed controller source pin changed")
    if "reasoning_effort" in manifest:
        reasoning_effort(manifest["reasoning_effort"])
    if manifest["mode"] == "overnight" and (
        (not provisional and not config.get("docs_checkout")) or not REVISION.fullmatch(manifest.get("docs_revision", ""))
    ):
        raise PolicyError("Pin an authoritative TEST System Docs revision and configure its checkout")
    if "docs_authority" in manifest:
        authority = manifest["docs_authority"]
        keys(authority, ("root", "identity", "revision", "files"))
        if (authority["revision"] != manifest.get("docs_revision") or
                not REVISION.fullmatch(authority["revision"]) or not isinstance(authority["root"], str)
                or not Path(authority["root"]).is_absolute() or not isinstance(authority["identity"], list)
                or len(authority["identity"]) != 2 or not all(type(v) is int and v >= 0 for v in authority["identity"])
                or not isinstance(authority["files"], dict) or not authority["files"]):
            raise PolicyError("Incomplete recorded System Docs authority")
        for name, digest in authority["files"].items():
            if relative(name).parts[0] != "system_docs" or not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise PolicyError("Invalid recorded System Docs contract identity")
    until = deadline(manifest["deadline"])
    if until <= time.time():
        raise PolicyError("Deadline has already passed")
    if "start_at" in manifest and start_epoch(manifest["start_at"]) >= until:
        raise PolicyError("Scheduled start must be before the deadline")
    integer(manifest["turns_per_task"], 1, 100, "turns_per_task")
    integer(manifest["experiments_per_task"], 1, 20, "experiments_per_task")
    integer(manifest["max_tasks"], 1, 100, "max_tasks")
    profile = manifest.get("development_profile")
    if profile is not None:
        if (profile not in ("daytime", "overnight") or
                manifest["mode"] != ("local" if profile == "daytime" else "overnight")
                or not re.fullmatch(r"[0-9a-f]{64}", manifest.get("codex_sha256", ""))
                or not config.get("codex_account_sha256") or not config.get("codex_speed")
                or not manifest.get("reasoning_effort") or not manifest.get("docs_revision")
                or manifest.get("manager_account") not in ("same", "separate", "unknown")
                or manifest.get("usage_phase") not in ("implementation", "rework")):
            raise PolicyError("A development profile requires pinned TEST, executor and account settings")
        if profile == "daytime":
            if ("start_at" in manifest or "exhaustion_policy" in manifest or manifest.get("templates")
                    or len(manifest["tasks"]) != 1 or len(manifest["repos"]) != 1
                    or manifest["max_tasks"] != 1 or manifest["experiments_per_task"] != 1
                    or "direct_checkout" not in manifest or "git_credentials" in config
                    or any(spec["git"] for spec in manifest["repos"].values())):
                raise PolicyError("Daytime requires one immediate local-only objective")
            if "manager_client" in manifest:
                slug(manifest["manager_client"])
        elif "manager_client" in manifest or "direct_checkout" in manifest:
            raise PolicyError("The local manager binding is restricted to daytime")
    elif any(key in manifest for key in ("manager_client", "manager_account", "usage_phase", "direct_checkout", "codex_sha256")):
        raise PolicyError("Select a development profile")
    boundary_pins = {"daytime_boundary_sha256", "daytime_runtime_sha256"}
    if boundary_pins.intersection(manifest) and (
            profile != "daytime" or "manager_client" not in manifest
            or (manifest["operations"] and "daytime_capabilities" not in manifest)
            or any(not re.fullmatch(r"[a-f0-9]{64}", manifest.get(key, "")) for key in boundary_pins)):
        raise PolicyError("Persistent daytime authority is for bound source-only proposals")
    usage = manifest["usage"]
    if isinstance(usage, dict) and usage.get("mode") == "disabled":
        keys(usage, ("mode", "operator_reason"))
        text(usage["operator_reason"], "usage disable reason", 500)
    else:
        keys(usage, ("mode", "bucket", "poll_seconds", "max_age_seconds", *WINDOWS), ("window_plan",))
        if "window_plan" in usage:
            plan = usage["window_plan"]
            keys(plan, ("plan_type", "absent_window", "operator_evidence"))
            slug(plan["plan_type"])
            if plan["absent_window"] not in WINDOWS or contains_secret(text(plan["operator_evidence"], "window evidence", 500)):
                raise PolicyError("Pin the plan and reviewed evidence for one legitimately absent window")
        if usage["mode"] != "required":
            raise PolicyError("Explicitly select required or disabled usage monitoring")
        slug(usage["bucket"])
        integer(usage["poll_seconds"], 5, 300, "usage poll_seconds")
        integer(usage["max_age_seconds"], usage["poll_seconds"] + 5, 900, "usage max_age_seconds")
        for window in WINDOWS:
            rule = usage[window]
            keys(rule, ("reserve", "buffer"))
            if any(type(v) not in {float, int} or not math.isfinite(v) or not 0 <= v <= 100 for v in rule.values()) or sum(rule.values()) > 100:
                raise PolicyError("Each reserve and buffer must be a percentage and sum to at most 100")
    if "exhaustion_policy" in manifest:
        if manifest["exhaustion_policy"] != MANAGER_REVIEWED or usage["mode"] != "required":
            raise PolicyError("Manager-reviewed exhaustion requires monitored included allowance")
        integer(manifest.get("management_minutes"), 1, 1440, "Oscar management minutes")
    elif "management_minutes" in manifest:
        raise PolicyError("A pinned management duration requires manager-reviewed exhaustion")
    if "start_at" in manifest and usage["mode"] != "required":
        raise PolicyError("Scheduled startup requires monitored included allowance")
    if "codex_account_sha256" in config and usage["mode"] != "required":
        raise PolicyError("Persistent overnight authentication requires included-only allowance monitoring")
    repos = manifest["repos"]
    if not isinstance(repos, dict) or not 1 <= len(repos) <= 15:
        raise PolicyError("Authorise between one and 15 repositories or local workspaces")
    seen = set()
    for name, spec in repos.items():
        slug(name)
        if name.casefold() in seen:
            raise PolicyError("Repository names must be unique on case-insensitive filesystems")
        seen.add(name.casefold())
        keys(spec, ("read", "write", "git"), ("branch", "checks", "agents_sha256", "agents_files", "baseline_revision", "source_mode"))
        if "source_mode" in spec and (spec["source_mode"] != "repository" or
                spec["read"] != ["."] or spec["write"] not in (["."], [])):
            raise PolicyError("Repository source eligibility requires the reviewed full TEST profile")
        for field in ("read", "write", "git"):
            if not isinstance(spec[field], list):
                raise PolicyError(f"{field} must be a list")
        for item in spec["read"] + spec["write"]:
            if item == "." and spec.get("source_mode") == "repository":
                continue
            relative(item)
        if any(action not in GIT_ACTIONS for action in spec["git"]):
            raise PolicyError("Unsupported Git permission")
        if manifest["mode"] == "local" and (spec["git"] or "branch" in spec):
            raise PolicyError("Local mode uses a new run-owned workspace with no Git operations")
        if "baseline_revision" in spec and (
            manifest["mode"] != "overnight" or not REVISION.fullmatch(spec["baseline_revision"])
        ):
            raise PolicyError("A pinned TEST main baseline requires an exact overnight revision")
        if manifest["mode"] == "overnight":
            if spec.get("source_mode") == "repository" and spec["write"] != ["."]:
                raise PolicyError("Repository-wide overnight editing needs reviewed archive authority")
            branch = spec.get("branch", "")
            if name.casefold() == config["docs_repo"].casefold():
                raise PolicyError("System Docs cannot be used as a writable overnight project")
            if not branch.startswith("overnight/"):
                raise PolicyError("Overnight branches require the overnight/ namespace")
            slug(branch.removeprefix("overnight/"))
            if not {"branch", "commit"} <= set(spec["git"]):
                raise PolicyError("Overnight repositories require explicit local branch and commit authority")
            if (not provisional or "agents_sha256" in spec) and not re.fullmatch(r"[0-9a-f]{64}", spec.get("agents_sha256", "")):
                raise PolicyError("Pin the reviewed AGENTS.md with agents_sha256")
            agents_files = spec.get("agents_files", {})
            if not isinstance(agents_files, dict) or len(agents_files) > 60:
                raise PolicyError("Invalid pinned directory agent instruction files")
            for name, digest in agents_files.items():
                path = relative(name)
                if (str(path) == "AGENTS.md" or path.name not in {"AGENTS.md", "AGENTS.override.md"}
                        or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)):
                    raise PolicyError("Pin exact relative AGENTS.md or AGENTS.override.md paths and SHA-256 digests")
            if "pr" in spec["git"] and "push" not in spec["git"]:
                raise PolicyError("Pull request permission requires explicit push authority")
        if "checks" in spec:
            validate_check_rules(spec["checks"], config)
            if "direct_checkout" not in manifest and any("builtin" in rule for rule in spec["checks"].values()):
                raise PolicyError("Built-in scoped checks belong to direct daytime proposals")
    ops = manifest["operations"]
    if not isinstance(ops, dict) or len(ops) > 20:
        raise PolicyError("Authorise at most 20 named operations")
    evidence_queries = manifest.get("daytime_evidence_queries")
    standing = "daytime_capabilities" in manifest
    if standing:
        from overnight_daytime_policy import SECURITY_BOUNDARY_VERSION, native_binding, validate_local_execution
        from overnight_isolation import daytime_container_binding

        capabilities = manifest["daytime_capabilities"]
        native_version = isinstance(capabilities, dict) and capabilities.get("version") == SECURITY_BOUNDARY_VERSION
        keys(capabilities, ("version", "local_execution", "container", *(("native",) if native_version else ())))
        if (profile != "daytime" or not boundary_pins <= manifest.keys()
                or capabilities["version"] not in (2, SECURITY_BOUNDARY_VERSION) or "daytime_evidence_queries" in manifest
                or any(spec.get("class") != "evidence" for spec in ops.values())):
            raise PolicyError("Standing capabilities require persistent, read-only daytime authority")
        local = capabilities["local_execution"]
        if local is not None:
            validate_local_execution(local)
        wants_native = bool(local and local.get("backend") == "native")
        if wants_native and not native_version:
            raise PolicyError("Native execution needs the reviewed daytime native capability format")
        binding = capabilities.get("native")
        private_paths = binding.get("private_paths", []) if isinstance(binding, dict) else []
        if (not isinstance(private_paths, list) or len(private_paths) > 20
                or binding != (native_binding(root, config, local, private_paths) if wants_native else None)):
            raise PolicyError("Exact native command binding differs from the reviewed local executor")
        if capabilities["container"] != (daytime_container_binding() if local and local.get("image") else None):
            raise PolicyError("Exact sandbox binding differs from the reviewed local executor")
    if "daytime_evidence_queries" in manifest or (profile == "daytime" and ops and not standing):
        if (profile != "daytime" or not isinstance(evidence_queries, dict)
                or not 1 <= len(evidence_queries) <= 8 or set(evidence_queries) != set(ops)):
            raise PolicyError("Direct daytime operations require exact named TEST evidence queries")
        bounded_json(evidence_queries, 12_000)
        if contains_secret(canonical(evidence_queries)):
            raise PolicyError("Evidence queries must not contain credential-like material")
    for op, spec in ops.items():
        slug(op)
        keys(spec, ("class", "repo", "target", "resource", "adapter", "sha256", "timeout", "max_calls",
                    "scope", "rollback"))
        if evidence_queries is not None:
            from overnight_evidence import EvidenceError, validate_query
            queries = evidence_queries[op]
            if (spec.get("class") != "evidence" or not isinstance(queries, list) or not 1 <= len(queries) <= 8
                    or any(not isinstance(query, dict) or "cursor" in query for query in queries)
                    or len({fingerprint(query) for query in queries}) != len(queries)):
                raise PolicyError("Daytime evidence permits distinct, bounded read queries with broker-managed pagination")
            try:
                for query in queries:
                    validate_query(query, spec["scope"])
            except EvidenceError as exc:
                raise PolicyError(str(exc)) from None
            if contains_secret(spec["target"]):
                raise PolicyError("TEST evidence target must be a screened resource identity")
        if spec["class"] not in REMOTE_CLASSES or spec["repo"] not in repos:
            raise PolicyError("Unsupported remote operation class or repository")
        slug(spec["resource"])
        text(spec["target"], "target", 200)
        text(spec["rollback"], "rollback requirements")
        bounded_json(spec["scope"], 8000)
        integer(spec["timeout"], 1, 3600, "operation timeout")
        integer(spec["max_calls"], 1, 20, "operation call limit")
        path = outside_sync(Path(text(spec["adapter"], "adapter"))).resolve(strict=True)
        if any(is_within(path, Path(config[field])) for field in ("repositories_root", "codex_home")):
            raise PolicyError("Operation adapters must be installed outside managed trees")
        if not path.is_file() or not os.access(path, os.X_OK) or file_hash(path) != spec["sha256"]:
            raise PolicyError("Operation adapter does not match its pinned executable hash")
        spec["adapter"] = str(path)
        if spec["class"] == "evidence":
            integer(spec["timeout"], 8, 90, "evidence timeout")
            if usage["mode"] != "required":
                raise PolicyError("Hosted evidence requires current included-allowance monitoring")
            evidence_profile(spec)
            for managed in (root, Path(config["repositories_root"]), Path(config["codex_home"])):
                if any(is_within(Path(entry), managed) for entry in
                       (path, spec["scope"]["profile"], spec["scope"]["python"])):
                    raise PolicyError("Evidence assets must be outside run and Codex paths")
        elif manifest["mode"] == "local":
            raise PolicyError("Candidate and operational capabilities require overnight mode")
    if "baseline_policy" in manifest and (
        not allows_baseline_advance(manifest) or any("baseline_revision" not in spec for spec in repos.values())
    ):
        raise PolicyError("Advancing TEST main requires exact pins, local-only Git and read-only evidence")
    if not isinstance(manifest["exclusions"], list):
        raise PolicyError("exclusions must be a list")
    for exclusion in manifest["exclusions"]:
        text(exclusion, "exclusion", 500)
    if not isinstance(manifest["tasks"], list) or len(manifest["tasks"]) > manifest["max_tasks"]:
        raise PolicyError("Invalid initial task list")
    templates = manifest.get("templates", [])
    if not isinstance(templates, list) or len(templates) > 100:
        raise PolicyError("Invalid authorised objective templates")
    history = manifest.get("historical_findings", {})
    if not isinstance(history, dict) or len(history) > 12:
        raise PolicyError("Use up to 12 reviewed historical handoffs per proposal")
    for name, handoff in history.items():
        slug(name)
        keys(handoff, ("sha256", "repositories", "findings"))
        if (not isinstance(handoff["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", handoff["sha256"])
                or not isinstance(handoff["repositories"], list) or not handoff["repositories"]
                or any(repo not in repos for repo in handoff["repositories"])
                or len(canonical(handoff["findings"]).encode()) > 7_000):
            raise PolicyError("Invalid reviewed historical handoff")
    objectives = manifest["tasks"] + templates
    for task in objectives:
        validate_task(task, manifest)
    if len({task["id"].casefold() for task in objectives}) != len(objectives):
        raise PolicyError("Duplicate task or template id")
    return manifest


def validate_task(task, manifest, *, submitted=False):
    keys(task, ("id", "repo", "objective", "completion", "priority"),
         ("template", "baseline", "required_operations", "completion_criteria", "reasoning_effort",
          "historical_findings", "evidence_operations"))
    if "reasoning_effort" in task:
        reasoning_effort(task["reasoning_effort"])
    slug(task["id"])
    if task["repo"] not in manifest["repos"]:
        raise PolicyError("Task is outside authorised repositories")
    integer(task["priority"], -100, 100, "priority")
    for field in ("objective", "completion"):
        text(task[field], field)
    if task.get("baseline"):
        text(task["baseline"], "baseline")
    criteria = task.get("completion_criteria", {})
    if not isinstance(criteria, dict) or len(criteria) > 12:
        raise PolicyError("completion_criteria must map up to 12 named criteria to descriptions")
    for name, description in criteria.items():
        slug(name)
        text(description, "completion criterion", 600)
    required = task.get("required_operations", {})
    if not isinstance(required, dict):
        raise PolicyError("required_operations must map authorised names to receipt states")
    for name, state in required.items():
        operation = manifest["operations"].get(name)
        if (not operation or operation["repo"] != task["repo"] or state not in {"confirmed", "accepted"}
                or operation["class"] in {"inspect", "rollback", "evidence"}
                or state == "accepted" and operation["class"] != "validate"):
            raise PolicyError("Task requires a receipt outside its authorised operation scope")
    for field, maximum in (("historical_findings", 2), ("evidence_operations", 20)):
        if field not in task:
            continue
        values = task[field]
        if (not isinstance(values, list) or len(values) > maximum
                or any(not isinstance(name, str) for name in values) or len(set(values)) != len(values)):
            raise PolicyError(f"Invalid objective {field} selection")
        for name in values:
            slug(name)
            if field == "historical_findings":
                selected = manifest.get(field, {}).get(name)
                permitted = selected and task["repo"] in selected["repositories"]
            else:
                selected = manifest["operations"].get(name)
                permitted = selected and selected["repo"] == task["repo"] and selected["class"] == "evidence"
            if not permitted:
                raise PolicyError(f"Objective {field} is outside its authorised repository scope")
    if submitted:
        template = next((item for item in manifest["tasks"] + manifest.get("templates", [])
                         if item["id"] == task.get("template")), None)
        if (not template or template["repo"] != task["repo"] or task["objective"] != template["objective"]
                or task["completion"] != template["completion"] or task.get("baseline") != template.get("baseline")
                or required != template.get("required_operations", {})
                or criteria != template.get("completion_criteria", {})
                or any(task.get(field, template.get(field)) != template.get(field)
                       for field in ("historical_findings", "evidence_operations"))
                or task.get("reasoning_effort", template.get("reasoning_effort")) != template.get("reasoning_effort")):
            raise PolicyError("Submission must match an operator-authorised objective template")
        for field in ("reasoning_effort", "historical_findings", "evidence_operations"):
            if field in template:
                task.setdefault(field, template[field])
    return task


def paid_capacity(payload):
    if not isinstance(payload, dict):
        return False
    buckets = payload.get("rateLimitsByLimitId")
    snapshots = [payload.get("rateLimits"), *(buckets.values() if isinstance(buckets, dict) else ())]
    return any(isinstance(credits, dict) and (credits.get("hasCredits") is True or credits.get("unlimited") is True)
               for item in snapshots if isinstance(item, dict) for credits in [item.get("credits")])


def rate_observation(payload, bucket, observed, *, account_pin=None, account_session=None, policy=None):
    if not isinstance(payload, dict):
        return None
    buckets = payload.get("rateLimitsByLimitId") or {}
    if not isinstance(buckets, dict):
        return None
    snapshot = buckets.get(bucket) if buckets else payload.get("rateLimits")
    if not isinstance(snapshot, dict) or snapshot.get("limitId") not in {bucket, None}:
        return None
    if not buckets and snapshot.get("limitId") != bucket:
        return None
    result = {"paid_capacity": paid_capacity(payload), "bucket": bucket, "observed_at": utc(observed), "observed_epoch": observed,
              "ordinary_usage_allowed": payload.get("ordinaryUsageAllowed"),
              "limit_reached": bool(snapshot.get("rateLimitReachedType") or snapshot.get("spendControlReached"))}
    backend_account = payload.get("accountId")
    if account_pin and isinstance(backend_account, str) and 0 < len(backend_account) <= 256:
        result["_account_key"] = fingerprint([account_pin, backend_account])
    elif account_pin and backend_account is None and account_session:
        # A verified connection is the comparison boundary when workspace identity is absent.
        # This key confers no included-usage permission and cannot join across reconnects.
        result["_account_key"] = fingerprint([account_pin, None, account_session])
    pending = {"primary": snapshot.get("primary"), "secondary": snapshot.get("secondary")}
    plan = (policy or {}).get("window_plan")
    names = {duration: name for name, duration in WINDOWS.items()}
    for item in pending.values():
        if not isinstance(item, dict):
            continue
        name = names.get(item.get("windowDurationMins"))
        if not name:
            continue
        used = item.get("usedPercent")
        reset = item.get("resetsAt")
        if (name in result or type(used) not in {float, int} or not 0 <= used <= 100
                or type(reset) not in {float, int} or not math.isfinite(reset)
                or not observed < reset <= observed + 8 * 86400):
            return None
        result[name] = {"remaining": 100 - used, "reset_at": utc(reset), "reset_epoch": reset,
                        "duration_minutes": item["windowDurationMins"]}
    if (plan and snapshot.get("planType") == plan["plan_type"] and
            sum(item is None for item in pending.values()) == 1 and len(WINDOWS.keys() & result.keys()) == 1
            and plan["absent_window"] not in result):
        result["not_applicable_windows"] = [plan["absent_window"]]
    return result


def usage_stop(observation, policy, now):
    if not observation or now - observation["observed_epoch"] > policy["max_age_seconds"]:
        return None
    if observation.get("paid_capacity"):
        return "Codex reported available paid usage credits; included-only operation required"
    if observation["ordinary_usage_allowed"] is False or observation["limit_reached"]:
        return "Codex reported that included allowance or spend control was reached"
    for name in WINDOWS:
        window = observation.get(name)
        if window and now < window["reset_epoch"] and window["remaining"] <= sum(policy[name].values()):
            return f'{name} allowance reached its stop trigger ({window["remaining"]:.2f}% remaining)'
    return None


def usage_available(observation, policy, now):
    return (observation is not None and observation["ordinary_usage_allowed"] is True
            and not observation.get("paid_capacity") and now - observation["observed_epoch"] <= policy["max_age_seconds"]
            and 0 <= now - observation["observed_epoch"]
            and all((name in observation and now < observation[name]["reset_epoch"]) or
                    name in observation.get("not_applicable_windows", ()) for name in WINDOWS))
