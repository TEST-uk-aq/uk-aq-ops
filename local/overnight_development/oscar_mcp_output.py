"""Allowlisted remote views of the controller's private JSON-lines responses."""
from datetime import datetime
import math
import re
import unicodedata

from overnight_policy import (CONTROL, MANAGER_COMPLETED, MANAGER_WAIT_REASON, SCHEDULE_WAIT_REASONS,
                              SHARED_FINDINGS, SHARED_FINDINGS_SCOPE, SINGLE_OBJECTIVE_FINDINGS_SCOPE, redact, slug)


OMITTED = "[omitted by MCP projection]"
REDACTED = "[withheld by MCP projection]"
HEX = r"[0-9a-f]"
RUN = rf"[0-9]{{8}}T[0-9]{{6}}Z_(?:local|overnight)_{HEX}{{8}}"
PROPOSAL = rf"{HEX}{{32}}"
BRANCH = re.compile(r"[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*")
FINDINGS = ("summary", "measurements", "uncertainties", "contract_handover", "next_action")
SENSITIVE_EXCERPT = re.compile(
    r"(?im)"  # Paths, URLs, quoted excerpts, code, config, credential and local-account material
    r"[`<>{}\[\]\\]|(?:^|\s)(?:[/~]|[A-Za-z]:[/\\])|[A-Za-z0-9_.-]+/[A-Za-z_.-]|"
    r"\b(?:https?|file|ssh)\s*:|[\w.+-]+@[\w.-]+|"
    r"\b(?:password|passphrase|secret|credential|bearer|api[-_ ]?key|auth\.json|keychain|"
    r"private[-_ ]?key|runtime\.key|environment variable|config(?:uration)? file|file contents?)\b|"
    r"(?:^|[\s.(])(?:\.env(?:\.[\w.-]+)?|\.aws|\.ssh|\.config|settings\.json)\b|"
    r"\b[A-Za-z_][\w.-]*\s*=|\b(?:sk-|ghp_|github_pat_|AKIA|ASIA|AIza|xox[baprs]-)[\w-]+|"
    r"\b[A-Za-z0-9_+=.-]{32,}\b"
)
STOP_REASONS = {
    "Operator or Oscar stop",
    "Useful authorised work exhausted",
    MANAGER_COMPLETED,
    "Europe/London deadline reached",
    "Codex reported available paid usage credits; included-only operation required",
    "Codex reported that included allowance or spend control was reached",
    "Codex reported a hard allowance or spend limit",
    "Included-only Codex use could not be established",
    "Unexpected native Codex execution capability surfaced",
}


class ResponseError(ValueError):
    """Unexpected or out-of-bounds controller response."""


def obj(value):
    if type(value) is not dict:
        raise ResponseError()
    return value


def string(value):
    if type(value) is not str:
        raise ResponseError()
    return value


def number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ResponseError()
    return value


def integer(value):
    if type(value) is not int:
        raise ResponseError()
    return value


def boolean(value):
    if type(value) is not bool:
        raise ResponseError()
    return value


def literal(pattern):
    def project(value):
        if not re.fullmatch(pattern, string(value)):
            raise ResponseError()
        return value
    return project


def ident(value):
    slug(string(value))
    return value if redact(value) == value and not SENSITIVE_EXCERPT.search(value) else REDACTED


def revision(value):
    # Legacy local scratch records can use an empty revision.
    return None if value == "" else literal(rf"{HEX}{{40}}")(value)


def branch(value):
    if value == "":
        return None
    if (len(string(value)) > 160 or not BRANCH.fullmatch(value) or ".." in value
            or any(redact(part) != part or SENSITIVE_EXCERPT.search(part) for part in value.split("/"))):
        return REDACTED
    return value


def timestamp(value):
    literal(r"\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?")(value)
    datetime.fromisoformat(value)
    return value


def nullable(project):
    return lambda value: None if value is None else project(value)


def record(value, fields, *, required=()):
    value = obj(value)
    if not set(required) <= value.keys():
        raise ResponseError()
    return {field: project(value[field]) for field, project in fields.items() if field in value}


def rows(value, project, limit, *, latest=False):
    if type(value) is not list:
        raise ResponseError()
    selected = value[-limit:] if latest else value[:limit]
    return {"items": [project(item) for item in selected], "total": len(value), "omitted": len(value) - len(selected)}


def named(value, project, limit=24):
    value = obj(value)
    result = {}
    for name in list(value)[:limit]:
        safe_name = ident(name)
        if safe_name != REDACTED:
            result[safe_name] = project(value[name])
    return {"items": result, "omitted": len(value) - len(result)}


def prose(value):
    """Return short prose as data. Keep source, logs and ambiguous excerpts local."""
    value = string(value)
    if (len(value) > 12_000 or CONTROL.search(value) or redact(value) != value
            or any(unicodedata.category(char) in {"Cf", "Cs"} for char in value)):
        return REDACTED
    # Split only unequivocal paragraphs. Refuse indented, quoted, fenced, or structured text.
    safe = []
    used = 0
    omitted = False
    for paragraph in re.split(r"\n\s*\n", value):
        if not paragraph.strip():
            continue
        if (SENSITIVE_EXCERPT.search(paragraph) or
                re.search(r"(?m)^\s*(?:[>#]|---|from |import |SELECT |curl |Traceback|[ 	]{4})", paragraph) or
                re.search(r'["“”«»]', paragraph)):
            omitted = True
            continue
        paragraph = " ".join(paragraph.split())
        used += len(paragraph) + 1
        if used > 900:
            omitted = True
            continue
        safe.append(paragraph)
    if omitted:
        safe.append(OMITTED)
    return " ".join(safe)


def phase(value):
    value = string(value)
    if value in SCHEDULE_WAIT_REASONS or value in {"awaiting manager review", "verifying the local execution boundary", "starting isolated Codex stdio",
                 "checking included allowance", "restarting the Codex app-server after a protocol failure"}:
        return value
    match = re.fullmatch(r"([^ ]+) (workspace and session|experiment \d{1,3} turn \d{1,3}|"
                         r"reversal publication recovery|processing [a-z_]{1,24} request)", value)
    if match:
        return f"{ident(match[1])} {match[2]}"
    return OMITTED


def receipt_id(value):
    return literal(PROPOSAL)(value)


def stop_reason(value):
    value = string(value)
    if value in STOP_REASONS or re.fullmatch(r"(?:five_hour|weekly) allowance reached its stop trigger \(\d{1,3}\.\d{2}% remaining\)", value):
        return value
    return OMITTED


def usage(value):
    window = lambda item: record(item, {"remaining": number, "reset_at": timestamp})
    return record(value, {"observed_at": timestamp, "paid_capacity": boolean,
                          "ordinary_usage_allowed": nullable(boolean), "limit_reached": boolean,
                          "five_hour": window, "weekly": window})


def management(value):
    return record(value, {"run": literal(RUN), "policy": literal("autonomous|manager_reviewed"),
                          "awaiting_manager": boolean, "reason": nullable(literal(MANAGER_WAIT_REASON)),
                          "wait_id": nullable(integer), "entered_at": nullable(timestamp),
                          "waiting_seconds": number, "remaining_task_capacity": integer,
                          "templates": lambda items: rows(items, lambda item: record(
                              item, {"id": ident, "repo": ident, "objective": prose, "priority": integer}), 12),
                          "next_page": nullable(integer)}, required=("run", "awaiting_manager", "wait_id"))


def steering(value):
    return record(value, {"receipt": integer, "task": ident, "accepted_at": timestamp,
                          "delivery": literal("queued|sending|delivered|uncertain|undelivered"),
                          "delivered_via": nullable(literal("turn_start|turn_steer")),
                          "delivered_at": nullable(timestamp)},
                  required=("receipt", "delivery"))


def cache_event(value):
    return record(value, {"repo": ident, "operation": ident, "outcome": ident, "elapsed_ms": integer, "at": timestamp})


def cache_summary(value):
    return record(value, {"totals": lambda items: rows(items, lambda item: record(
                              item, {"outcome": ident, "count": integer, "elapsed_ms": integer}), 12),
                          "recent": lambda items: rows(items, cache_event, 12)})


STATUS = {
    "id": literal(RUN), "mode": literal(r"local|overnight"), "status": ident, "phase": nullable(phase),
    "deadline": timestamp, "stop_reason": nullable(stop_reason), "start_at": nullable(timestamp),
    "waiting_reason": nullable(literal("|".join(SCHEDULE_WAIT_REASONS))),
    "invocation_started_at": nullable(timestamp), "invocation_finished_at": nullable(timestamp),
    "invocation_duration_seconds": nullable(number), "invocation_timing": ident,
    "usage_mode": ident, "usage_observed_at": nullable(timestamp), "usage": nullable(usage),
    "management": management,
}


def objective(value):
    return record(value, {"id": ident, "repo": ident, "priority": integer, "template": nullable(ident),
                          "objective": prose, "completion": prose, "baseline": nullable(prose),
                          "completion_criteria": lambda item: named(item, prose, 12),
                          "reasoning_effort": nullable(ident),
                          "historical_findings": lambda items: rows(items, ident, 2),
                          "evidence_operations": lambda items: rows(items, ident, 20)},
                  required=("id", "repo", "objective", "completion", "priority"))


def task(value):
    disposition = lambda item: record(item, {"status": ident, "experiment": integer, "turn": integer,
                                              "evidence": prose}, required=("status",))
    return record(value, {"id": ident, "repo": ident, "priority": integer, "status": ident, "turns": integer,
                          "experiment": integer, "note": nullable(prose), "spec": objective,
                          "historical_findings_supplied": lambda items: rows(items, lambda item: record(
                              item, {"id": ident, "sha256": literal(rf"{HEX}{{64}}")}), 2),
                          "codex": lambda item: record(item, {"requested_effort": nullable(ident),
                                                              "effective_effort": nullable(ident),
                                                              "effort_source": nullable(ident), "model": nullable(ident)}),
                          "completion_dispositions": lambda item: named(item, disposition, 12)},
                  required=("id", "repo", "status", "spec"))


def validation(value):
    return record(value, {"id": receipt_id, "status": ident, "candidate": nullable(revision),
                          "accepted": nullable(boolean), "started_at": timestamp})


def experiment(value):
    stages = lambda item: record(item, {
        "implementation": ident, "workspace_checks_passed": boolean, "structural_checks_passed": boolean,
        "deployment_confirmed": boolean, "deployed_now": nullable(boolean),
        "operational_acceptance_recorded": boolean, "current_deployment_acceptance": nullable(boolean),
        "latest_recorded_validations": lambda values: rows(values, validation, 12),
    })
    digest = nullable(literal(rf"{HEX}{{64}}"))
    check = lambda item: record(item, {"exit_code": nullable(integer), "revision": nullable(revision),
                                       "candidate_digest": digest, "input_digest": digest})
    return record(value, {"task": ident, "number": integer, "started": number, "finished": nullable(number),
                          "status": ident, "baseline": nullable(revision), "candidate": nullable(revision),
                          "detail": nullable(lambda item: record(item, {
                              **{field: prose for field in FINDINGS}, "retention_hold": prose, "revert_revision": revision})),
                          "verified_stages": stages, "structural": lambda item: named(item, check),
                          "findings_evidence": lambda item: record(item, {"task": ident, "experiment": integer})},
                  required=("task", "number", "started", "status"))


def git(value):
    return record(value, {"repo": ident, "branch": nullable(branch), "baseline": nullable(revision),
                          "head": nullable(revision), "pushed": nullable(revision), "pr": nullable(integer)},
                  required=("repo",))


def operation(value):
    if isinstance(value, dict) and value.get("class") == "evidence":
        receipt = lambda item: record(item, {
            "category": literal(r"actual_billing|measured_performance|provider_observation|planner_estimate"),
            "provider": ident, "kind": ident, "environment": literal("test"), "resource": ident,
            "start": timestamp, "end": timestamp, "retrieved_at": timestamp,
            "rows_returned": integer, "more": boolean, "revision": ident,
            "limitations": lambda items: rows(items, prose, 8),
            "usage_date_basis": literal(r"UTC|America/Los_Angeles"),
            "billing_generation": literal(r"micros-v1-csv-gzip|pacific-v2-micros-csv-gzip"),
            "billing_coverage": lambda item: record(item, {
                "source_current": boolean, "history_comparison_ready": boolean,
                "watermark_at": nullable(timestamp), "last_success_at": nullable(timestamp),
                "observed_usage_dates": integer, "requested_usage_dates": integer,
            }),
        })
    else:
        receipt = lambda item: record(item, {"accepted": boolean, "revision": nullable(revision)})
    return record(value, {"id": receipt_id, "task": ident, "experiment": integer, "name": ident, "class": ident,
                          "candidate": nullable(revision), "previous": nullable(revision), "started": number,
                          "finished": nullable(number), "status": ident, "evidence": nullable(receipt),
                          "restores_revision": nullable(revision)}, required=("id", "status"))


def diagnostics(value):
    entry = lambda item: record(item, {"id": integer, "occurred_at": timestamp, "kind": ident, "task": ident,
                                        "experiment": integer, "turn": integer, "action": ident,
                                        "step": nullable(integer), "unexecuted": integer,
                                        "elapsed_ms": integer,
                                        "outcome": literal(r"finished|failed|rejected|interrupted|admission_interrupted|error")},
                                       required=("id", "kind"))
    return record(value, {"entries": lambda items: rows(items, entry, 30), "next_before": nullable(integer)},
                  required=("entries",))



def codex_turns(value):
    """Bounded, newest-first diagnostics; never expose protocol text or thread/turn IDs."""
    def structured_validation(raw):
        value = string(raw)
        if len(value) > 400 or CONTROL.search(value) or redact(value) != value:
            return REDACTED
        if value in {"$: structured JSON response is required", "$: JSON syntax is invalid"}:
            return value
        prefix = "Action validation: "
        if not value.startswith(prefix):
            return REDACTED
        requirement = value[len(prefix):]
        fields = (r"action|path|content|expected|name|summary|measurements|uncertainties|"
                  r"contract_handover|next_action|start_line|end_line|find|query|batch|"
                  r"completion_dispositions|aggregate_measurements|criterion|status|evidence|"
                  r"resource|metric|value|unit|currency|window_start|window_end|receipt_id|"
                  r"limitations|classification")
        location = rf"\$(?:(?:\.(?:{fields}))|\[(?:[0-9]|1[01])\]){{0,5}}"
        reason = (r"required field missing|additional fields are prohibited|"
                  r"expected (?:object|array|string|null|array or null|string or null)|"
                  r"expected an allowed value \([a-z_, ]{1,180}\)|maximum 12 items|"
                  r"nesting exceeds the structured action schema")
        if re.fullmatch(rf"{location}: (?:{reason})", requirement):
            return value
        if re.fullmatch(r"Invalid aggregate measurement (?:resource|metric|value|unit|currency|receipt|limitations)",
                        requirement):
            return value
        return value if requirement in {
            "Invalid controller action fields", "Invalid identifier",
            "Evidence query must be bounded JSON without sensitive data",
            "Supply up to 12 structured aggregate measurements",
            "Unknown measurement classification",
            "Use two comparable UTC timestamps or dates for the measurement window",
            "The measurement window must have an earlier start",
            "A batch requires 1 to 12 bounded local actions",
            "Only a batch action may carry batch entries",
            "Only retain, complete and block may carry up to 12 completion dispositions",
            "Invalid completion disposition", "Invalid completion evidence",
        } else REDACTED

    def nonnegative(raw):
        if not 0 <= integer(raw) <= 2**53 - 1:
            raise ResponseError()
        return raw

    def http_status(raw):
        if not 100 <= integer(raw) <= 599:
            raise ResponseError()
        return raw

    category = literal(
        r"contextWindowExceeded|sessionBudgetExceeded|usageLimitExceeded|rateLimitExceeded|"
        r"flexUnavailable|serverOverloaded|modelNotFound|policyCapacityUnavailable|cyberPolicy|"
        r"misalignmentPolicyViolation|tooManyDenials|internalServerError|unauthorized|badRequest|"
        r"threadRollbackFailed|sandboxError|other|httpConnectionFailed|responseStreamConnectionFailed|"
        r"responseStreamDisconnected|responseTooManyFailedAttempts|activeTurnNotSteerable"
    )
    error_fields = {"category": nullable(category), "http_status": nullable(http_status)}
    error = lambda item: record(item, {**error_fields, "will_retry": nullable(boolean),
                                       "elapsed_ms": nonnegative})
    durations = ("thread_rpc_ms", "turn_ack_ms", "first_output_ms", "first_token_ms",
                 "reported_duration_ms", "elapsed_ms", "retry_wait_ms", "tool_processing_ms",
                 "action_elapsed_ms", "interrupt_request_ms", "interrupt_ack_ms")
    entry = lambda item: record(item, {
        "task": ident, "turn_number": nonnegative,
        "model": nullable(ident), "requested_effort": nullable(ident), "effective_effort": nullable(ident),
        "account_allowance_before": nullable(usage), "account_allowance_after": nullable(usage),
        "effort_source": nullable(literal(r"thread_response|settings_notification|reasoningEffort|effort")),
        "thread_session": literal(r"start|resume"),
        "turn_start": literal(r"unconfirmed|rejected|acknowledged"),
        "first_output_event": literal(r"item/started|item/completed|item/tool/call"),
        "terminal_status": literal(r"completed|interrupted|failed|inProgress|unknown"),
        "terminal_error": lambda raw: record(raw, error_fields),
        "error_count": nonnegative, "errors": lambda items: rows(items, error, 5),
        "tool_requests": nonnegative,
        "structured_output": literal(r"valid|invalid"),
        "structured_validation": structured_validation,
        "action": nullable(literal(r"list|search|read|write|edit|delete|check|shared_findings|evidence|"
                                   r"batch|operation|retain|complete|revert|continue|block")),
        "action_outcome": literal(r"finished|failed|interrupted"),
        "interrupt_ack": literal(r"unobserved|rejected|acknowledged"),
        **{field: nullable(nonnegative) for field in durations},
    }, required=("task", "turn_number"))
    result = record(value, {"entries": lambda items: rows(items, entry, 10),
                            "more_in_journal": boolean},
                    required=("entries", "more_in_journal"))
    return result


def deployment(value):
    def flag(raw):
        if integer(raw) not in (0, 1):
            raise ResponseError()
        return bool(raw)
    return record(value, {"revision": nullable(revision), "operation": receipt_id, "last_known": flag, "recorded": number})


def journal(value):
    return record(value, {"id": receipt_id, "repo": ident, "action": ident, "revision": revision, "state": ident,
                          "started": number, "resolved": nullable(number)}, required=("id", "state"))


EVIDENCE = {
    "evidence": lambda items: rows(items, lambda item: record(item, {"occurred": number, "kind": ident}), 25),
    "broker_diagnostics": diagnostics, "git": lambda items: rows(items, git, 24),
    "git_journal": lambda items: rows(items, journal, 30, latest=True),
    "operations": lambda items: rows(items, operation, 24, latest=True),
    "deployed": lambda items: rows(items, deployment, 24),
}


def proposal(value):
    policy = lambda item: record(item, {"mode": ident, "five_hour": allowance, "weekly": allowance})
    sharing = lambda item: record(item, {
        "policy": nullable(literal(re.escape(SHARED_FINDINGS))),
        "scope": literal("|".join(re.escape(value) for value in
                                 (SHARED_FINDINGS_SCOPE, SINGLE_OBJECTIVE_FINDINGS_SCOPE,
                                  "Disabled for this legacy proposal."))),
    }, required=("policy", "scope"))
    repo = lambda item: record(item, {"branch": branch, "git": lambda entries: rows(entries, ident, 10),
                                      "baseline_revision": revision,
                                      "checks": lambda entries: named(entries, lambda _: True)})
    return record(value, {"proposal": literal(PROPOSAL), "sha256": literal(rf"{HEX}{{64}}"),
                          "capabilities_sha256": literal(rf"{HEX}{{64}}"), "created_at": timestamp,
                          "authorised_run": nullable(literal(RUN)), "deadline": timestamp, "start_at": nullable(timestamp),
                          "mode": literal(r"local|overnight"), "usage": policy, "docs_revision": nullable(revision),
                          "action_delivery": literal(r"direct|structured_only"),
                          "baseline_policy": literal(r"strict|local_only_pinned"),
                          "codex_model": nullable(ident), "reasoning_effort": nullable(ident),
                          "shared_findings": sharing,
                          "exhaustion_policy": literal("autonomous|manager_reviewed"),
                          "management_minutes": nullable(integer),
                          "follow_up_templates": lambda items: rows(items, objective, 12),
                          "historical_findings": lambda items: named(items, lambda item: record(item, {
                              "sha256": literal(rf"{HEX}{{64}}"),
                              "repositories": lambda repos: rows(repos, ident, 15)}), 12),
                          "objectives": lambda items: rows(items, objective, 12),
                          "budgets": lambda item: record(item, {
                              "turns_per_task": integer, "experiments_per_task": integer, "max_tasks": integer}),
                          "repositories": lambda item: named(item, repo),
                          "operations": lambda item: named(item, lambda op: record(op, {
                              "class": ident, "repo": ident, "max_calls": integer, "timeout": number}))},
                  required=("proposal", "sha256", "authorised_run", "mode", "deadline", "objectives"))


def allowance(value):
    return record(value, {"reserve": number, "buffer": number})


PROSE_FIELDS = {*FINDINGS, "completion", "objective", "note", "evidence"}


def without_prose(value):
    if isinstance(value, list):
        return [without_prose(item) for item in value]
    if isinstance(value, dict):
        return {key: OMITTED if key in PROSE_FIELDS and isinstance(item, str)
                else without_prose(item) for key, item in value.items()}
    return value


def project(method, value, run, proposal_id=None):
    if method in ("status", "report"):
        required = ("id", "status", "mode", "deadline")
        fields = STATUS
        if method == "report":
            fields = {**fields, **EVIDENCE, "authorised_at": timestamp, "proposal_created_at": nullable(timestamp),
                      "action_delivery": literal(r"direct|structured_only"), "reasoning_effort": nullable(ident),
                      "codex_turns": codex_turns, "git_cache": cache_summary,
                      "steering": lambda items: rows(items, steering, 12),
                      "manager_decisions": lambda items: rows(items, lambda item: record(item, {
                          "action": ident, "by": literal("oscar|operator"), "task": ident, "template": ident,
                          "wait_id": integer, "at": timestamp}), 12),
                      "scheduled_wait_seconds": nullable(number), "recorded_development_seconds": nullable(number),
                      "recorded_task_attempts": integer,
                      "pre_invocation_wait_seconds": nullable(number), "cumulative_active_seconds": nullable(number),
                      "cumulative_timing": ident, "tasks": lambda items: rows(items, task, 12),
                      "experiments": lambda items: rows(items, experiment, 12, latest=True)}
            required += ("tasks", "experiments", "evidence")
        output = record(value, fields, required=required)
        if output["id"] != run or ("management" in output and output["management"]["run"] != run):
            raise ResponseError()
        return output
    if method == "management":
        output = management(value)
        if output["run"] != run:
            raise ResponseError()
        return output
    if method == "steering":
        return steering(value)
    if method == "tasks":
        return rows(value, task, 24)
    if method == "experiments":
        return rows(value, experiment, 20, latest=True)
    if method == "evidence":
        return record(value, EVIDENCE, required=("evidence", "operations", "git"))
    if method == "previous_findings":
        output = record(value, {"run": literal(RUN), "experiments": lambda items: rows(items, experiment, 12),
                                "next_page": nullable(integer), "total": integer},
                        required=("run", "experiments", "next_page", "total"))
        if output["run"] != run:
            raise ResponseError()
        return output
    if method == "objectives":
        profile = lambda item: record(item, {"task": objective, "git": lambda items: rows(items, ident, 5),
                                             "operations": lambda items: rows(items, ident, 20)}, required=("task",))
        return record(value, {"objectives": lambda items: named(items, profile, 12),
                              "next_page": nullable(integer), "reasoning_effort": ident,
                              "historical_findings": lambda items: named(items, lambda repos: rows(repos, ident, 15), 12),
                              "repositories": lambda items: named(items, lambda repo: record(repo, {
                                  "git": lambda permissions: rows(permissions, ident, 5)}), 15),
                              "operations": lambda items: named(items, lambda op: record(op, {
                                  "repo": ident, "class": ident}), 20),
                              "allowance": lambda item: record(item, {"five_hour": allowance, "weekly": allowance})},
                      required=("objectives", "next_page"))
    if method == "preflight":
        output = record(value, {
            "proposal": literal(PROPOSAL), "checked_at": timestamp, "status": literal("prepared"),
            "isolation": literal("passed"), "dedicated_auth": literal("present"),
            "allowance": literal("checked_at_launch|checked_at_start"), "start_at": nullable(timestamp),
            "capability_review": literal("current|operator_review_required|not_applicable"),
            "docs_revision": nullable(revision), "baselines": lambda item: named(item, revision, 15),
            "observed_main": lambda item: named(item, revision, 15),
            "git_cache": lambda items: rows(items, cache_event, 24),
        }, required=("proposal", "status", "checked_at"))
        if output["proposal"] != proposal_id:
            raise ResponseError()
        return output
    if method in ("proposal", "propose", "prepare_run"):
        output = proposal(value)
        if proposal_id is not None and output["proposal"] != proposal_id:
            raise ResponseError()
        if method in {"propose", "prepare_run"} and output["authorised_run"] is not None:
            raise ResponseError()
        return output
    if method == "steer":
        return record(value, {"status": literal("accepted"), "receipt": integer, "delivery": literal("queued")},
                      required=("status", "receipt", "delivery"))
    expected = {"stop": "stopped", "complete": "completed"}.get(method, "accepted")
    if obj(value) != {"status": expected}:
        raise ResponseError()
    return {"status": expected}


def project_review(method, value, approval, params):
    """Allowlist typed results and bind their identities back to the local approval."""
    from overnight_review import (INVENTORY_FILES, INVENTORY_PAGE_SIZE, MAX_HUNKS,
                                  OMISSIONS, OUTCOMES, Unavailable, reviewed_path, screened)

    def bounded_int(low, high):
        def check(item):
            if not low <= integer(item) <= high:
                raise ResponseError()
            return item
        return check

    def positive(item):
        if integer(item) < 1:
            raise ResponseError()
        return item

    def nonnegative(item):
        if integer(item) < 0:
            raise ResponseError()
        return item

    def path(item):
        return str(reviewed_path(string(item)))

    def file(item):
        fields = {"path": path, "status": literal("A|M|D"), "additions": bounded_int(0, 1_000_000),
                  "deletions": bounded_int(0, 1_000_000), "archive_of": nullable(path)}
        result = record(item, fields, required=fields)
        if (result["archive_of"] is None) == result["path"].startswith("archive/"):
            raise ResponseError()
        return result

    def candidate(item, entry, extra):
        identity = {"candidate_id": entry.id, "repository": entry.repository, "run": entry.run,
                    "task": entry.task, "experiment": entry.experiment, "candidate": entry.candidate}
        item = obj(item)
        if any(type(item.get(key)) is not type(value) or item[key] != value for key, value in identity.items()):
            raise ResponseError()
        fields = {"baseline": nullable(literal(rf"{HEX}{{40}}")),
                  "disposition": literal("retained|held|unavailable"), "available": boolean,
                  "reason": nullable(literal("|".join(OUTCOMES))),
                  "structural": literal("passed|not_recorded|unconfirmed"),
                  "deployment": literal("confirmed|rolled_back|not_recorded|unconfirmed"),
                  "operational_acceptance": literal("accepted|not_recorded|unconfirmed"),
                  "file_total": nullable(positive), **extra}
        projected = record(item, fields, required=fields)
        available = projected["available"]
        if (available != (projected["reason"] is None) or available != (projected["file_total"] is not None)
                or available and (projected["disposition"] != "retained" or projected["baseline"] is None)):
            raise ResponseError()
        return {**identity, **projected}

    def inventory_files(item):
        if type(item) is not list or len(item) > INVENTORY_FILES:
            raise ResponseError()
        return [file(entry) for entry in item]

    try:
        if method == "retained_candidates":
            page = params["page"]
            entries = sorted(approval.candidates)
            first = (page - 1) * INVENTORY_PAGE_SIZE
            batch = entries[first:first + INVENTORY_PAGE_SIZE]
            next_page = page + 1 if first + len(batch) < len(entries) else None
            fields = {"page": integer, "total": integer, "next_page": nullable(integer), "candidates": lambda i: i}
            result = record(value, fields, required=fields)
            items = result["candidates"]
            if (result["page"] != page or result["total"] != len(entries) or result["next_page"] != next_page or
                    type(items) is not list or len(items) != len(batch)):
                raise ResponseError()
            projected = [candidate(item, approval.candidates[ident],
                                   {"files": inventory_files, "files_omitted": nullable(nonnegative)})
                         for item, ident in zip(items, batch)]
            for item in projected:
                total = item["file_total"]
                count = len(item["files"])
                if (count != (min(total, INVENTORY_FILES) if total else 0) or
                        item["files_omitted"] != (total - count if total else None)):
                    raise ResponseError()
            return {**result, "candidates": projected}

        entry = approval.candidates.get(params["candidate_id"])
        if method != "candidate_diff" or entry is None:
            raise ResponseError()
        fields = {"file": nullable(file), "file_page": positive,
                  "next_file_page": nullable(positive),
                  "hunk_page": bounded_int(1, MAX_HUNKS), "next_hunk_page": nullable(bounded_int(1, MAX_HUNKS)),
                  "hunk_total": nullable(bounded_int(0, 1_000_000)), "patch_header": nullable(string),
                  "hunk": nullable(string), "omission": nullable(literal("|".join(OMISSIONS)))}
        result = candidate(value, entry, fields)
        file_page, hunk_page = params["file_page"], params["hunk_page"]
        file_total, hunk_total = result["file_total"] or 0, result["hunk_total"]
        if (result["file_page"] != file_page or result["hunk_page"] != hunk_page or
                (result["file"] is not None) != (file_page <= file_total) or
                result["next_file_page"] != (file_page + 1 if file_page < file_total else None)):
            raise ResponseError()
        if (result["file"] is None or result["omission"] is not None) and (
                result["hunk"] is not None or result["patch_header"] is not None):
            raise ResponseError()
        archived = result["file"] is not None and result["file"]["archive_of"] is not None
        if archived != (result["omission"] == "archive_copy"):
            raise ResponseError()
        if result["omission"] != "patch_limit":
            if result["next_hunk_page"] != (hunk_page + 1 if hunk_total and hunk_page < hunk_total else None):
                raise ResponseError()
        elif result["next_hunk_page"] is not None:
            raise ResponseError()
        if result["file"] is not None:
            for field in ("patch_header", "hunk"):
                if result[field] is not None:
                    screened(result[field], repository=entry.repository, path=result["file"]["path"])
        return result
    except Unavailable:
        raise ResponseError() from None


def project_documentation(method, value):
    """Expose exact, screened draft pages and typed evidence for this bound task only."""
    from overnight_documentation import document_path
    from overnight_toolbox_source import safe_text

    digest = literal(r"[0-9a-f]{64}")
    task = literal(RUN)
    statuses = {"queued", "waiting", "starting", "running", "cancelling", "completed", "failed", "stopped",
                "cancelled", "expired", "interrupted", "rejected", "allowance_exhausted"}

    def status(data):
        result = record(data, {"id": task, "status": string, "priority": integer, "waiting_reason": nullable(string),
                               "generation": integer, "created": number, "deadline": number, "position": nullable(integer)},
                        required=("id", "status", "generation"))
        if result["status"] not in statuses:
            raise ResponseError()
        reason = result.get("waiting_reason")
        if reason is not None and (len(reason) > 150 or redact(reason) != reason or not re.fullmatch(r"[A-Za-z0-9 _.-]+", reason)):
            result["waiting_reason"] = REDACTED
        return result

    def exact_text(data, limit):
        data = string(data)
        if len(data) > limit or safe_text(data.encode()) is None:
            raise ResponseError()
        return data

    if method == "documentation_list":
        value = obj(value)
        if not isinstance(value.get("tasks"), list) or len(value["tasks"]) > 20:
            raise ResponseError()
        return {"tasks": [status(row) for row in value["tasks"]], "next_page": nullable(integer)(value["next_page"])}
    if method == "documentation_diff":
        result = record(value, {"id": task, "path": document_path, "view": string, "page": integer,
                                "next_page": nullable(integer), "text": lambda v: exact_text(v, 3000),
                                "original_sha256": digest, "proposed_sha256": digest, "content_sha256": digest,
                                "baseline_revision": revision}, required=("id", "path", "text", "content_sha256", "baseline_revision"))
        if result.get("view") not in ("diff", "replacement"):
            raise ResponseError()
        return result
    if method == "documentation_result":
        result = status(value)
        result["baseline_revision"] = revision(value["baseline_revision"])
        result["page"] = integer(value["page"])
        result["next_page"] = nullable(integer)(value["next_page"])
        result["result_sha256"] = digest(value["result_sha256"])
        result["findings_state"] = literal("recorded|not_recorded|historical_evidence_unavailable")(value["findings_state"])
        if not isinstance(value["files"], list) or len(value["files"]) > 12:
            raise ResponseError()
        result["files"] = [record(row, {"path": document_path, "original_sha256": digest, "proposed_sha256": digest},
                                  required=("path", "original_sha256", "proposed_sha256")) for row in value["files"]]
        findings = value.get("findings")
        result["findings"] = None if findings is None else record(findings, {name: lambda v: exact_text(v, 800) for name in FINDINGS})
        refs = obj(value.get("source_refs", {}))
        if len(refs) > 54:
            raise ResponseError()
        result["source_refs"] = [record(row, {"repository": ident, "path": lambda v: exact_text(v, 240),
                                              "revision": revision, "sha256": digest},
                                        required=("repository", "path", "revision", "sha256")) for row in refs.values()]
        structural = value.get("structural_evidence")
        if structural is not None:
            structural = obj(structural)
            result["structural_evidence"] = {"check": literal("markdown_structure_and_draft_identity")(structural["check"]),
                                             "exit_code": integer(structural["exit_code"]),
                                             "files": [record(row, {"path": document_path, "sha256": digest}, required=("path", "sha256"))
                                                       for row in structural["files"]],
                                             "problems": [exact_text(item, 300) for item in structural["problems"]]}
        return result
    if method in {"documentation_submit", "documentation_status", "documentation_cancel", "documentation_reprioritise"}:
        return status(value)
    raise ResponseError()
