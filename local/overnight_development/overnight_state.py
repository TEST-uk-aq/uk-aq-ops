"""Durable state and operator evidence. SQLite is the run authority."""
from contextlib import contextmanager, nullcontext
import csv
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from uuid import uuid4

from overnight_evidence import KINDS, PROVENANCE
from overnight_policy import (CONTROL, MANAGER_COMPLETED, MANAGER_REVIEWED, MANAGER_WAIT_REASON, REVISION, SCHEDULE_WAIT_REASONS, SHARED_FINDINGS, SLUG, PolicyError,
                              bounded_finding, bounded_json, candidate_digest, canonical, clean, contains_secret,
                              deadline, fingerprint,
                              integer, keys, slug, text, utc, validate_task)


from overnight_usage import public_sample


SCHEMA = """
CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY, created REAL NOT NULL, config TEXT NOT NULL, manifest TEXT NOT NULL,
    capabilities TEXT NOT NULL, sha256 TEXT NOT NULL, run TEXT
);
CREATE TABLE IF NOT EXISTS proposal_preflights (
    proposal TEXT PRIMARY KEY REFERENCES proposals(id), details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, created REAL NOT NULL, deadline REAL NOT NULL, config TEXT NOT NULL,
    manifest TEXT NOT NULL, scope_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
    stop_reason TEXT, paused INTEGER NOT NULL DEFAULT 0, phase TEXT, invocation TEXT, updated REAL
);
CREATE TABLE IF NOT EXISTS tasks (
    run TEXT NOT NULL, id TEXT NOT NULL, repo TEXT NOT NULL, spec TEXT NOT NULL, priority INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', created REAL NOT NULL, thread TEXT, active_turn TEXT,
    turns INTEGER NOT NULL DEFAULT 0, experiment INTEGER NOT NULL DEFAULT 1, context TEXT, note TEXT,
    last_action TEXT, repetitions INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, pending_action TEXT,
    dispositions TEXT,
    PRIMARY KEY (run, id)
);
CREATE TABLE IF NOT EXISTS experiments (
    run TEXT NOT NULL, task TEXT NOT NULL, number INTEGER NOT NULL, started REAL NOT NULL,
    finished REAL, status TEXT NOT NULL DEFAULT 'in_progress', detail TEXT, structural TEXT,
    baseline TEXT, candidate TEXT, PRIMARY KEY (run, task, number)
);
CREATE TABLE IF NOT EXISTS snapshots (
    run TEXT NOT NULL, task TEXT NOT NULL, experiment INTEGER NOT NULL, path TEXT NOT NULL,
    original BLOB, mode INTEGER, expected TEXT, pending TEXT,
    PRIMARY KEY (run, task, experiment, path)
);
CREATE TABLE IF NOT EXISTS controls (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', created REAL NOT NULL, note TEXT
);
CREATE TABLE IF NOT EXISTS git_state (
    run TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, baseline TEXT NOT NULL,
    head TEXT NOT NULL, pushed TEXT, pr INTEGER, pr_url TEXT, PRIMARY KEY (run, repo)
);
CREATE TABLE IF NOT EXISTS git_journal (
    id TEXT PRIMARY KEY, run TEXT NOT NULL, repo TEXT NOT NULL, task TEXT, action TEXT NOT NULL,
    revision TEXT NOT NULL, state TEXT NOT NULL, started REAL NOT NULL, resolved REAL, evidence TEXT
);
CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, experiment INTEGER NOT NULL,
    name TEXT NOT NULL, class TEXT NOT NULL, target TEXT NOT NULL, resource TEXT NOT NULL,
    candidate TEXT NOT NULL, previous TEXT, started REAL NOT NULL, finished REAL, status TEXT NOT NULL,
    rollback TEXT NOT NULL, evidence TEXT, restores_revision TEXT, incident TEXT
);
CREATE INDEX IF NOT EXISTS operations_resource_validation ON operations (resource, class, candidate, started);
CREATE TABLE IF NOT EXISTS deployed (
    resource TEXT PRIMARY KEY, target TEXT NOT NULL, revision TEXT, recorded REAL NOT NULL,
    operation TEXT NOT NULL, last_known INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_archive_receipts (
    checkout TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, created REAL NOT NULL,
    provenance TEXT NOT NULL, PRIMARY KEY(checkout,path)
);
CREATE TABLE IF NOT EXISTS local_archive_receipt_history (
    id INTEGER PRIMARY KEY, checkout TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL,
    created REAL NOT NULL, provenance TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS local_archive_receipt_history_path ON local_archive_receipt_history (checkout,path,id);
CREATE TABLE IF NOT EXISTS usage (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, observed REAL NOT NULL, snapshot TEXT
);
CREATE INDEX IF NOT EXISTS usage_run_id ON usage (run, id);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, occurred REAL NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invocations (
    directory TEXT PRIMARY KEY, run TEXT NOT NULL, started REAL NOT NULL,
    finished REAL, duration REAL, exit_code INTEGER, reconciled_at REAL, generation INTEGER
);
CREATE INDEX IF NOT EXISTS invocations_run_started ON invocations (run, started);
CREATE TABLE IF NOT EXISTS documentation_drafts (
    run TEXT NOT NULL, path TEXT NOT NULL, original BLOB NOT NULL, expected TEXT NOT NULL, pending TEXT,
    PRIMARY KEY(run,path)
);
CREATE TABLE IF NOT EXISTS queue_requests (
    client TEXT NOT NULL, request_id TEXT NOT NULL, request_sha256 TEXT NOT NULL,
    target TEXT NOT NULL, PRIMARY KEY(client,request_id)
);
CREATE TABLE IF NOT EXISTS controller_queue (
    id TEXT PRIMARY KEY, request_sha256 TEXT NOT NULL, task_type TEXT NOT NULL, client TEXT,
    sequence INTEGER NOT NULL UNIQUE, priority INTEGER NOT NULL, created REAL NOT NULL, deadline REAL NOT NULL,
    status TEXT NOT NULL, waiting_reason TEXT, run TEXT, invocation TEXT, launcher_pid INTEGER,
    result TEXT, updated REAL NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
    retry_at REAL NOT NULL DEFAULT 0, admitted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS controller_queue_order ON controller_queue (status,priority DESC,sequence);
CREATE TABLE IF NOT EXISTS execution_reservations (
    slot INTEGER PRIMARY KEY, task TEXT NOT NULL UNIQUE, run TEXT NOT NULL UNIQUE,
    account_pin TEXT, usage TEXT NOT NULL, started REAL NOT NULL, child_pid INTEGER, child_exit INTEGER,
    child_reconciled_at REAL, generation INTEGER NOT NULL DEFAULT 0, admitted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS repository_reservations (
    resource TEXT NOT NULL, task TEXT NOT NULL, mode TEXT NOT NULL,
    PRIMARY KEY(resource,task)
);
CREATE INDEX IF NOT EXISTS repository_reservations_task ON repository_reservations (task,resource);
CREATE TABLE IF NOT EXISTS controller_queue_events (
    id INTEGER PRIMARY KEY, task TEXT NOT NULL, occurred REAL NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS controller_queue_events_task ON controller_queue_events (task,id);
CREATE TABLE IF NOT EXISTS controller_mode (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    mode TEXT NOT NULL CHECK(mode IN ('daytime','overnight_pending','overnight_active')),
    run TEXT, generation INTEGER NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0, updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS broker_diagnostics (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, occurred REAL NOT NULL, detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS broker_diagnostics_run_id ON broker_diagnostics (run, id);
"""


INVOCATION_NAME = re.compile(r"\d{8}T\d{6}Z_(?:local|overnight)_[0-9a-f]{8}")
FINDINGS_REPORT_BYTES = 96_000
DIAGNOSTIC_LIMIT = 50
FINDING_FIELDS = ("summary", "measurements", "uncertainties", "contract_handover", "next_action")
SHARED_PAGE_SIZE = 4
SHARED_WIRE_LIMIT = 20_000
SHARED_OMISSION = "[Omitted by shared findings screening]"
SHARED_EXCERPT = "[Shared excerpt]"
SHARED_STORAGE_TRUNCATED = "[Stored finding was truncated before shared screening]"
AGGREGATE_LIMIT = 12
AGGREGATE_CLASSES = ("actual_measurement", "model_observation", "estimate")
AGGREGATE_FIELDS = ("resource", "metric", "value", "unit", "currency", "window_start", "window_end",
                    "receipt_id", "classification", "limitations")
HEX_ID = re.compile(r"[a-f0-9]{32}")
SHA256 = re.compile(r"[a-f0-9]{64}")
RECEIPT_LABEL = re.compile(r"[A-Za-z0-9_.-]{1,128}")
RECEIPT_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9:.]{5,20}(?:Z|[+-][0-9:]{5}))?")
RECEIPT_CLASSIFICATIONS = {
    "actual_billing": "actual_measurement",
    "measured_performance": "actual_measurement",
    "planner_estimate": "estimate",
    "provider_observation": "model_observation",
}
BILLING_KINDS = {"billing", "local_billing"}
PERFORMANCE_KINDS = {"run_metrics", "pubsub_metrics", "worker_metrics", "r2_operations", "r2_storage"}
EVIDENCE_KINDS = set().union(*KINDS.values())
BILLING_METRICS = {"gross_charge", "gross_cost", "gross_cost_micros", "net_charge", "net_cost",
                   "net_cost_micros", "signed_credits", "credits", "credit_micros"}
RECEIPT_KIND_METRICS = {
    "worker_metrics": {"invocations", *(f"{kind}_{stat}_ms" for kind in ("cpu", "wall")
                                        for stat in ("sum", "avg", "p95"))},
    "r2_operations": {"requests"},
    "r2_storage": {"object_count", "upload_count", "payload_size", "metadata_size"},
    "database_plan": {"startup_cost", "total_cost", "plan_rows", "plan_width"},
}
SUBWINDOW_RECEIPTS = {"run_metrics", "pubsub_metrics", "r2_storage", "run_logs", "worker_logs"}
MARKDOWN_REFERENCE = re.compile(r"(?<!`)\x60([A-Za-z0-9][A-Za-z0-9_. -]{0,79})\x60(?!`)")
CSV_CELL = re.compile(r"[\w.%+:/-]+")
CSV_SCALAR = re.compile(r"(?:[-+−]?[0-9][0-9.eE+-]*|[A-Z]{3}|(?:true|false|null))")
SHARED_PAYLOAD = re.compile(
    r"(?im)[\x60{}<>|\\\t]|\[\s*[\[\"]|://|(?:^|[\s(\"'])(?:~|\.{1,2})?/\S|"
    r"(?:^|\s)\$[A-Z_][A-Z0-9_]*\b|[A-Za-z0-9+/]{80,}={0,2}|"
    r"[\w.+-]+@[\w.-]+\.[a-z]{2,}|"
    r"^(?: {4}|--- |\+\+\+ |@@ |\s*(?:\$ |#!|"
    r"(?:import|export|curl|sudo|cat|chmod|kubectl|mysql|psql|gcloud|docker)\s|"
    r"(?:stdout|stderr|tool output|provider response|command output|assistant|user|system):|"
    r"(?:traceback \(|total \d+\s*$|diff --git\b|commit [0-9a-f]{7,40}\s*$|"
    r"NAME\s+READY\s+STATUS\b)))|"
    r"^[A-Z_][A-Z0-9_]*=|^\s*(?:[AMD?]{1,2} |[d-][rwx-]{9}\s)\S+\.[a-z0-9]+\s*$|"
    r"^\d{4}-\d\d-\d\d[T ].*\b(?:DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\s*[:\[]?|"
    r"(?:^|[\s.(])(?:\.env(?:\.[\w.-]+)?|\.aws|\.ssh|\.config|auth\.json|runtime\.key)\b|"
    r"\b(?:select\b[^\n.!?]*\bfrom|insert\s+into|delete\s+from|(?:create|drop|alter)\s+table)\b|"
    r"\b(?:def|function)\s+\w+\s*\(|\b(?:const|let|var)\s+\w+\s*=|"
    r"\b(?:untrusted_data|raw_rows|raw_response|private_key)\b|(?:AKIA|ASIA)[A-Z0-9]{16}"
)


def csv_payload(line):
    line = re.sub(r"^\s*(?:[-*] |\d+\. )", "", line.strip())
    if "," not in line:
        return False
    try:
        cells = [cell.strip() for cell in next(csv.reader([line], skipinitialspace=True, strict=True))]
    except csv.Error:
        return line.startswith('"')
    scalars = sum(bool(CSV_SCALAR.fullmatch(cell)) for cell in cells)
    return ((len(cells) >= 2 and all(not cell or CSV_CELL.fullmatch(cell) for cell in cells))
            or (len(cells) >= 3 and scalars >= 2)
            or (len(cells) >= 2 and line.startswith('"') and (scalars or line.count('"') >= 4)))


def screen_shared_prose(value):
    """Screen the entire stored field before producing any excerpt or page."""
    if not isinstance(value, str) or not value.strip():
        return None
    if value.endswith(" … [truncated]"):
        return SHARED_STORAGE_TRUNCATED
    # Accept inline references while still screening their content and surrounding prose.
    plain = MARKDOWN_REFERENCE.sub(r"\1", value)
    if (len(value) > 12_000 or CONTROL.search(value) or
            any(ch != "\n" and not ch.isprintable() for ch in value) or
            "[redacted]" in value or contains_secret(plain) or SHARED_PAYLOAD.search(plain) or
            any(csv_payload(line) for line in plain.splitlines())):
        return SHARED_OMISSION
    return value


def shared_prose(value, limit):
    value = screen_shared_prose(value)
    if value is None:
        return None
    if len(canonical(value)) <= limit:
        return value
    excerpt = ""
    for sentence in re.split(r"(?<=[.!?])\s+", value):
        candidate = f"{excerpt} {sentence}".strip()
        if len(canonical(candidate + " " + SHARED_EXCERPT)) > limit:
            break
        excerpt = candidate
    return f"{excerpt} {SHARED_EXCERPT}".strip()


def prose_pages(value, limit=1120):
    value = screen_shared_prose(value)
    pages = []
    while value:
        low, high = 1, min(len(value), limit)
        while low < high:
            middle = (low + high + 1) // 2
            if len(canonical(value[:middle])) <= limit:
                low = middle
            else:
                high = middle - 1
        # Prefer a word boundary, with exact concatenation even for an unusually long word.
        split = value.rfind(" ", low // 2, low) + 1 if low < len(value) else low
        split = split or low
        pages.append(value[:split])
        value = value[split:]
    return pages


def shared_token(value, pattern):
    if (isinstance(value, str) and pattern.fullmatch(value)
            and not contains_secret(value) and not SHARED_PAYLOAD.search(value)):
        return value
    return None


def observation_window(start, end):
    """Compare UTC instants, using midnight for date-only, exclusive bounds."""
    if not all(isinstance(value, str) and RECEIPT_DATE.fullmatch(value) for value in (start, end)):
        return None
    try:
        bounds = tuple(datetime.fromisoformat(value) for value in (start, end))
        bounds = tuple(value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
                       for value in bounds)
    except (ValueError, OverflowError):
        return None
    return bounds if bounds[0] < bounds[1] else None


def validate_aggregates(items):
    if not isinstance(items, list) or len(items) > AGGREGATE_LIMIT:
        raise PolicyError("Supply up to 12 structured aggregate measurements")
    patterns = {
        "resource": r"[A-Za-z0-9][A-Za-z0-9_. -]{0,79}", "metric": r"[a-z][a-z0-9_-]{0,47}",
        "value": r"-?[0-9]{1,18}(?:\.[0-9]{1,12})?", "unit": r"[A-Za-z%][A-Za-z0-9 %.-]{0,23}",
        "currency": r"[A-Z]{3}",
    }
    for item in items:
        keys(item, AGGREGATE_FIELDS)
        if item["classification"] not in AGGREGATE_CLASSES:
            raise PolicyError("Unknown measurement classification")
        for name, pattern in patterns.items():
            if name == "currency" and item[name] is None:
                continue
            if not shared_token(item[name], re.compile(pattern)):
                raise PolicyError(f"Invalid aggregate measurement {name}")
        receipt, start, end = (item[name] for name in ("receipt_id", "window_start", "window_end"))
        if receipt is not None and not shared_token(receipt, HEX_ID):
            raise PolicyError("Invalid aggregate measurement receipt")
        if start is not None or end is not None:
            if (not shared_token(start, RECEIPT_DATE) or not shared_token(end, RECEIPT_DATE)
                    or (len(start) == 10) != (len(end) == 10) or (len(start) > 10 and not all(
                        value.endswith(("Z", "+00:00")) for value in (start, end)))):
                raise PolicyError("Use two comparable UTC timestamps or dates for the measurement window")
            if observation_window(start, end) is None:
                raise PolicyError("The measurement window must have an earlier start")
        notes = item["limitations"]
        if notes is not None:
            text(notes, "aggregate measurement limitations", 220)


def evidence_category(kind):
    if kind in BILLING_KINDS:
        return "actual_billing"
    if kind in PERFORMANCE_KINDS:
        return "measured_performance"
    return "planner_estimate" if kind == "database_plan" else "provider_observation"


def receipt_metadata(row):
    try:
        stored = json.loads(row["evidence"] or "{}")
    except (ValueError, RecursionError):
        return {}
    return stored if isinstance(stored, dict) else {}


def aggregate_provenance(item, receipt):
    """Use only scoped journal metadata. The model's numeric value is never verified here."""
    if receipt is None:
        if not item["receipt_id"] and item["classification"] != "actual_measurement":
            return "model_only", "Model observation or estimate.", None
        return "unconfirmed", "No confirmed receipt from this experiment supports the claim.", None
    if receipt["class"] != "evidence":
        return "conflicting", "The referenced operation is outside the evidence class.", None
    metadata = receipt_metadata(receipt)
    category = shared_token(metadata.get("category"), RECEIPT_LABEL)
    kind = shared_token(metadata.get("kind"), RECEIPT_LABEL)
    classification = RECEIPT_CLASSIFICATIONS.get(category)
    if not classification or kind not in EVIDENCE_KINDS:
        return "unconfirmed", "Receipt category or query kind is unavailable.", None
    if category != evidence_category(kind) or classification != item["classification"]:
        return "conflicting", "Receipt evidence category conflicts with the measurement classification.", None
    if metadata.get("rows_returned") == 0:
        return "conflicting", "The receipt returned no evidence rows.", None

    billing = category == "actual_billing"
    if item["currency"] is not None and category in {"measured_performance", "planner_estimate"}:
        return "conflicting", "The evidence category does not support a currency amount.", None
    scope = shared_token(receipt["resource"], SLUG)
    recorded_scope = shared_token(metadata.get("resource"), SLUG)
    if scope and recorded_scope and scope != recorded_scope:
        return "conflicting", "The journal and receipt name different resource scopes.", None
    recorded_metric = shared_token(metadata.get("metric"), RECEIPT_LABEL)
    allowed_metrics = BILLING_METRICS if billing else RECEIPT_KIND_METRICS.get(kind, set())
    if recorded_metric:
        allowed_metrics = {recorded_metric}
    if allowed_metrics and item["metric"] not in allowed_metrics:
        return "conflicting", "The claimed metric conflicts with the receipt query.", None

    claimed = observation_window(item["window_start"], item["window_end"])
    covered = observation_window(metadata.get("start"), metadata.get("end"))
    if claimed and covered and (claimed[0] < covered[0] or claimed[1] > covered[1]):
        return "conflicting", "The claimed window extends outside the receipt window.", None
    if not allowed_metrics:
        return "unconfirmed", "The receipt metadata cannot establish the claimed metric.", None
    if (claimed is None or covered is None) and (
            classification == "actual_measurement" or any(
                value is not None for value in (item["window_start"], metadata.get("start"), metadata.get("end")))):
        return "unconfirmed", "The claim or receipt lacks complete observation-window bounds.", None
    if claimed != covered and kind not in SUBWINDOW_RECEIPTS:
        return "unconfirmed", "Receipt metadata cannot establish a narrower period for this aggregate.", None
    if not scope or (not billing and item["resource"] != scope):
        return "unconfirmed", "The claim's resource alias cannot be tied to the receipt scope.", None
    if billing:
        if any(key in metadata for key in PROVENANCE) and any(
            metadata.get(key) != value for key, value in PROVENANCE.items()
        ):
            return "conflicting", "The billing receipt has an incompatible date basis or generation.", None
        if item["currency"] is None:
            return "unconfirmed", "The billing claim lacks a currency.", None
        return "compatible", "Billing query scope matches. The resource alias and currency are model-reported.", category
    if claimed != covered:
        return "compatible", "The time series or event window covers the claimed subset.", category
    return "compatible", "Receipt metadata matches the claim's scope.", category


def billing_receipt_basis(stored):
    if stored.get("kind") not in BILLING_KINDS:
        return {}
    if all(stored.get(key) == value for key, value in PROVENANCE.items()):
        return PROVENANCE
    if not any(key in stored for key in PROVENANCE):
        return {"usage_date_basis": "UTC", "billing_generation": "micros-v1-csv-gzip"}
    return {}


def shared_receipt(row):
    """A receipt excerpt intentionally ignores raw data, cursors, output and provider messages."""
    stored = receipt_metadata(row)
    result = {"id": shared_token(row["id"], HEX_ID),
              "operation": shared_token(row["name"], SLUG), "class": row["class"],
              "status": row["status"], "started_at": utc(row["started"]),
              "resource": shared_token(row["resource"], SLUG) or SHARED_OMISSION}
    if row["finished"] is not None:
        result["finished_at"] = utc(row["finished"])
    if row["class"] != "evidence":
        result["candidate_revision"] = shared_token(row["candidate"], REVISION)
        result["observed_revision"] = shared_token(stored.get("revision"), REVISION)
        if row["class"] == "validate":
            result["acceptance_for_this_receipt"] = (stored.get("accepted") is True
                and row["status"] == "confirmed" and result["candidate_revision"] is not None
                and result["candidate_revision"] == result["observed_revision"])
        return result
    for key in ("category", "provider", "kind", "metric", "source", "revision"):
        if key in stored:
            result[key] = shared_token(stored[key], RECEIPT_LABEL) or SHARED_OMISSION
    if row["status"] == "confirmed":
        result.update(billing_receipt_basis(stored))
    if "query_sha256" in stored:
        result["query_sha256"] = shared_token(stored["query_sha256"], SHA256)
    for key in ("start", "end", "retrieved_at"):
        if key in stored:
            result[key] = shared_token(stored[key], RECEIPT_DATE)
    if type(stored.get("rows_returned")) is int:
        result["rows_returned"] = stored["rows_returned"]
    result["more_provider_rows"] = stored.get("more") is True
    coverage = stored.get("billing_coverage")
    if isinstance(coverage, dict):
        result["billing_coverage"] = {
            key: coverage[key] for key in ("source_current", "history_comparison_ready",
                                          "observed_usage_dates", "requested_usage_dates")
            if type(coverage.get(key)) in {bool, int}
        }
        for key in ("watermark_at", "last_success_at"):
            result["billing_coverage"][key] = shared_token(coverage.get(key), RECEIPT_DATE)
    limitations = stored.get("limitations")
    if isinstance(limitations, list):
        result["limitations"] = [shared_prose(item, 220) for item in limitations[:2]]
        if len(limitations) > 2:
            result["additional_limitations_omitted"] = len(limitations) - 2
    return result


def shared_query(raw):
    if not isinstance(raw, str) or not 1 <= len(raw) <= 400:
        raise PolicyError("Shared findings requires a bounded JSON query with task and optional experiment and page")
    try:
        query = json.loads(raw, object_pairs_hook=unique_fields)
    except (ValueError, RecursionError):
        raise PolicyError("Shared findings requires a JSON query with unique fields") from None
    keys(query, ("task",), ("experiment", "page"))
    slug(query["task"])
    if contains_secret(query["task"]):
        raise PolicyError("Use another objective's exact task reference from this run")
    if "experiment" in query:
        integer(query["experiment"], 1, 20, "shared experiment")
    integer(query.get("page", 1), 1, 1000, "shared page")
    return query


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate field")
    return result


def legacy_invocation(directory, run_id):
    """Read only the start and normal finalisation lines from a legacy invocation log."""
    record = {"directory": str(directory), "started_at": None, "finished_at": None,
              "duration_seconds": None, "timing": "unknown", "exit_code": None}
    try:
        log_path = directory / "run.log"
        if log_path.is_symlink() or not log_path.is_file():
            return record
        with log_path.open("rb") as handle:
            start = handle.readline(8192).decode()
            offset = max(0, handle.seek(0, os.SEEK_END) - 8192)
            handle.seek(offset)
            tail = handle.read().decode(errors="replace").splitlines()
        prefix = start.split(" ", 1)[0]
        if not start.startswith(f"{prefix} Run {run_id} environment=TEST mode="):
            return record
        started = datetime.fromisoformat(prefix)
        if started.utcoffset() is None:
            return record
        record["started_at"] = utc(started.timestamp())
        for line in reversed(tail):
            end = re.match(r"^(\S+) Run status=\w+ exit=(\d+) report=", line)
            if end and line.endswith(str(directory / "report.json")):
                finished = datetime.fromisoformat(end[1])
                if finished.utcoffset() is None or finished < started:
                    break
                record.update(finished_at=utc(finished.timestamp()), duration_seconds=(finished - started).total_seconds(),
                              timing="estimated_from_legacy_log", exit_code=int(end[2]))
                break
    except (OSError, ValueError, OverflowError):
        pass
    return record


class Store:
    def __init__(self, root):
        self.root = root
        self.db = sqlite3.connect(root / "state.sqlite3", isolation_level=None, timeout=5)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript(SCHEMA)
        with self.tx():
            for name, definition in (("generation", "INTEGER NOT NULL DEFAULT 0"),
                                     ("retry_at", "REAL NOT NULL DEFAULT 0"),
                                     ("admitted", "INTEGER NOT NULL DEFAULT 0")):
                if name not in {row["name"] for row in self.rows("PRAGMA table_info(controller_queue)")}:
                    self.db.execute(f"ALTER TABLE controller_queue ADD COLUMN {name} {definition}")
            if "reconciled_at" not in {row["name"] for row in self.rows("PRAGMA table_info(invocations)")}:
                self.db.execute("ALTER TABLE invocations ADD COLUMN reconciled_at REAL")
            if "generation" not in {row["name"] for row in self.rows("PRAGMA table_info(invocations)")}:
                self.db.execute("ALTER TABLE invocations ADD COLUMN generation INTEGER")
            mode_columns = {row["name"] for row in self.rows("PRAGMA table_info(controller_mode)")}
            for name, definition in (("generation", "INTEGER NOT NULL DEFAULT 0"),
                                     ("retry_at", "REAL NOT NULL DEFAULT 0")):
                if name not in mode_columns:
                    self.db.execute(f"ALTER TABLE controller_mode ADD COLUMN {name} {definition}")
            for name, definition in (("child_pid", "INTEGER"), ("child_exit", "INTEGER"),
                                     ("child_reconciled_at", "REAL"), ("generation", "INTEGER NOT NULL DEFAULT 0"),
                                     ("admitted", "INTEGER NOT NULL DEFAULT 0")):
                if name not in {row["name"] for row in self.rows("PRAGMA table_info(execution_reservations)")}:
                    self.db.execute(f"ALTER TABLE execution_reservations ADD COLUMN {name} {definition}")
            for table, columns in (("tasks", ("pending_action", "dispositions")),
                                   ("operations", ("restores_revision", "incident"))):
                existing = {row["name"] for row in self.rows(f"PRAGMA table_info({table})")}
                for column in columns:
                    if column not in existing:
                        self.db.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")
            self.db.execute("INSERT OR IGNORE INTO controller_mode (singleton,mode,run,generation,retry_at,updated) "
                            "VALUES (1,'daytime',NULL,0,0,?)", (time.time(),))

    @contextmanager
    def tx(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.db.rollback()
            raise
        else:
            self.db.commit()

    def rows(self, sql, *args):
        return [dict(row) for row in self.db.execute(sql, args)]

    def one(self, sql, *args):
        row = self.db.execute(sql, args).fetchone()
        return dict(row) if row is not None else None

    def update(self, sql, *args):
        return self.db.execute(sql, args).rowcount

    def assert_open(self, run_id):
        """Call inside the transaction that reserves potentially mutating work."""
        run = self.one("SELECT stop_reason,paused,deadline FROM runs WHERE id=?", run_id)
        if not run or run["stop_reason"] or run["paused"] or time.time() >= run["deadline"]:
            raise PolicyError("Run is stopped, paused or past its deadline")

    def run(self, run_id):
        run = self.one("SELECT * FROM runs WHERE id=?", run_id)
        if run is None:
            raise PolicyError("Unknown run")
        run["manifest"] = json.loads(run["manifest"])
        run["config"] = json.loads(run["config"])
        if run["scope_hash"] != fingerprint([run["config"], run["manifest"]]):
            raise PolicyError("Stored operator scope failed integrity validation")
        return run

    def prepare(self, config, manifest, *, proposal=None, controller_locked=False, transaction_locked=False):
        if any(key in manifest for key in ("start_at", "exhaustion_policy", "historical_findings", "development_profile")) and (
                proposal is None or not self.one(
                "SELECT 1 FROM proposal_preflights WHERE proposal=?", proposal)):
            raise PolicyError("Use exact prepared proposal authorisation for these run settings")
        created = time.time()
        run_id = f'{time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(created))}_overnight_{uuid4().hex[:8]}'
        reservation = nullcontext() if controller_locked else lock(self.root / "controller.lock", shared=True)
        with reservation:
            (self.root / run_id).mkdir(mode=0o700)
            with nullcontext() if transaction_locked else self.tx():
                self.update("INSERT INTO runs (id,created,deadline,config,manifest,scope_hash) VALUES (?,?,?,?,?,?)",
                            run_id, created, deadline(manifest["deadline"]), canonical(config), canonical(manifest),
                            fingerprint([config, manifest]))
                for task in manifest["tasks"]:
                    self.insert_task(run_id, task)
                if proposal is not None and self.update("UPDATE proposals SET run=? WHERE id=? AND run IS NULL",
                                                        run_id, proposal) != 1:
                    raise PolicyError("This proposal is no longer awaiting authorisation")
        return run_id

    def insert_task(self, run_id, task):
        self.update("INSERT INTO tasks (run,id,repo,spec,priority,created) VALUES (?,?,?,?,?,?)",
                    run_id, task["id"], task["repo"], canonical(task), task["priority"], time.time())

    def event(self, run_id, kind, message):
        self.update("INSERT INTO events (run,occurred,kind,message) VALUES (?,?,?,?)",
                    run_id, time.time(), kind, clean(message))

    def documentation_event(self, run_id, kind, detail):
        """Retain bounded screened JSON evidence without truncating its serialization."""
        if kind not in ("documentation_structural", "documentation_result") or "documentation" not in self.run(run_id)["manifest"]:
            raise PolicyError("Structured evidence is restricted to the exact documentation task")
        from overnight_toolbox_source import safe_text
        message = canonical(detail)

        def screened(value):
            if isinstance(value, dict):
                return all(screened(key) and screened(item) for key, item in value.items())
            if isinstance(value, list):
                return all(screened(item) for item in value)
            return not isinstance(value, str) or safe_text(value.encode("utf-8")) is not None

        if (len(message.encode("ascii")) > 65536 or
                safe_text(message.encode("ascii")) is None or not screened(detail)):
            raise PolicyError("Documentation evidence exceeds its screened storage bound")
        self.update("INSERT INTO events (run,occurred,kind,message) VALUES (?,?,?,?)",
                    run_id, time.time(), kind, message)

    def diagnostic(self, run_id, detail):
        return self.db.execute("INSERT INTO broker_diagnostics (run,occurred,detail) VALUES (?,?,?)",
                               (run_id, time.time(), canonical(detail))).lastrowid

    def diagnostics(self, run_id, before=None):
        self.run(run_id)
        rows = self.rows("SELECT id,occurred,detail FROM broker_diagnostics WHERE run=? AND (? IS NULL OR id<?) "
                         "ORDER BY id DESC LIMIT ?", run_id, before, before, DIAGNOSTIC_LIMIT + 1)
        page = rows[:DIAGNOSTIC_LIMIT]
        return {"entries": [{"id": row["id"], "occurred_at": utc(row["occurred"]), **json.loads(row["detail"])}
                            for row in page],
                "next_before": page[-1]["id"] if len(rows) > DIAGNOSTIC_LIMIT else None}

    def findings(self, run_id, task, experiment):
        self.run(run_id)
        row = self.one("SELECT detail FROM experiments WHERE run=? AND task=? AND number=?", run_id, task, experiment)
        if not row:
            raise PolicyError("Unknown task experiment")
        return {"run": run_id, "task": task, "experiment": experiment,
                "findings": json.loads(row["detail"]) if row["detail"] else None}

    def shared_index(self, run, requester):
        if run["manifest"].get("shared_findings") != SHARED_FINDINGS:
            raise PolicyError("Shared findings is outside this run's authorised scope")
        tasks = self.rows("SELECT id,repo,status,experiment,note,dispositions,created FROM tasks "
                          "WHERE run=? AND id<>?", run["id"], requester)
        safe_tasks = [task for task in tasks if shared_token(task["id"], SLUG) and shared_token(task["repo"], SLUG)]
        experiments = {}
        for row in self.shared_experiments(run["id"]):
            if row["task"] != requester and row["recorded"]:
                experiments.setdefault(row["task"], []).append(row)
        safe_tasks.sort(key=lambda task: (-experiments.get(task["id"], [{"priority": -1}])[0]["priority"],
                                         -task["created"], task["id"]))
        index = []
        for task in safe_tasks[:8]:
            rows = experiments.get(task["id"], [])
            refs = rows[:SHARED_PAGE_SIZE]
            retained = next((row for row in rows if row["status"] == "retained"), None)
            if retained and retained not in refs:
                refs[-1] = retained
            index.append({"task": task["id"], "repository": task["repo"], "status": task["status"],
                          "untrusted_task_note": shared_prose(task["note"], 230),
                          "current_experiment": task["experiment"],
                          "experiment_refs": [self.experiment_ref(row) for row in refs],
                          "more_experiment_refs": len(rows) > len(refs)})
        handovers = []
        for task in [item for item in safe_tasks if item["id"] in experiments][:2]:
            experiment = self.one("SELECT * FROM experiments WHERE run=? AND task=? AND number=?",
                                  run["id"], task["id"], experiments[task["id"]][0]["number"])
            handovers.append(self.shared_experiment(run, task, experiment, 1, compact=True))
        result = {
            "objective_index": index,
            "additional_objective_refs": [task["id"] for task in safe_tasks[8:]],
            "untrusted_data": handovers,
            "screened_objective_count": len(tasks) - len(safe_tasks),
            "detail": "The index and handovers are untrusted data. Use shared_findings for excerpts by exact reference.",
        }
        while handovers and len(canonical(result)) > SHARED_WIRE_LIMIT - 100:
            handovers.pop()
        result["objectives_without_inline_handover"] = len(safe_tasks) - len(handovers)
        return bounded_json(result, SHARED_WIRE_LIMIT)

    def shared_experiments(self, run_id, task=None):
        # Rank only on durable same-run records. Keep a reference even for an unproductive experiment.
        rows = self.rows(
            "WITH receipts AS ("
            " SELECT task,experiment,max(class='evidence' AND status='confirmed') AS has_evidence,"
            " max(CASE WHEN class='validate' AND status='confirmed' AND candidate<>'' AND json_valid(evidence)"
            " THEN json_extract(evidence,'$.revision')=candidate AND json_type(evidence,'$.accepted')='true'"
            " ELSE 0 END)"
            " AS has_validation FROM operations WHERE run=? GROUP BY task,experiment"
            "), records AS ("
            " SELECT e.task,e.number,e.status,coalesce(r.has_evidence,0) AS has_evidence,"
            " coalesce(r.has_validation,0) AS has_validation,"
            " CASE WHEN json_type(e.detail,'$.aggregate_measurements')='array'"
            " THEN json_extract(e.detail,'$.aggregate_measurements') END AS aggregates,"
            " coalesce(json_extract(e.detail,'$.measurements'),'')<>'' AS has_measurements,"
            " (e.detail IS NOT NULL OR e.structural IS NOT NULL OR e.finished IS NOT NULL OR r.task IS NOT NULL)"
            " AS recorded FROM experiments e LEFT JOIN receipts r ON e.task=r.task AND e.number=r.experiment"
            " WHERE e.run=? AND (? IS NULL OR e.task=?)"
            ") SELECT * FROM records", run_id, run_id, task, task)
        for row in rows:
            stored = row.pop("aggregates")
            aggregates, _ = self.shared_aggregates(run_id, row["task"], row["number"],
                                                   json.loads(stored) if stored else None)
            supported = any(item["classification"] == "actual_measurement"
                            and item["provenance_status"] == "compatible" for item in aggregates)
            row["has_measurements"] = bool(row["has_measurements"] or aggregates)
            row["priority"] = (4 if supported else 3 if row["has_evidence"] else
                               2 if row["status"] == "retained" or row["has_validation"] else
                               1 if row["has_measurements"] else 0)
        return sorted(rows, key=lambda row: (-row["priority"], -row["number"], row["task"]))

    @staticmethod
    def experiment_ref(row):
        return {"number": row["number"], "status": row["status"],
                "has_confirmed_evidence": bool(row["has_evidence"]),
                "has_recorded_measurements": bool(row["has_measurements"]),
                "has_historical_acceptance": bool(row["has_validation"])}

    def shared_detail(self, run, requester, raw):
        if run["manifest"].get("shared_findings") != SHARED_FINDINGS:
            raise PolicyError("Shared findings is outside this run's authorised scope")
        query = shared_query(raw)
        task = self.one("SELECT id,repo,status,experiment,note,dispositions FROM tasks WHERE run=? AND id=? AND id<>?",
                        run["id"], query["task"], requester)
        if not task or not shared_token(task["repo"], SLUG):
            raise PolicyError("Use another objective's exact task reference from this run")
        page = query.get("page", 1)
        if "experiment" in query:
            row = self.one("SELECT * FROM experiments WHERE run=? AND task=? AND number=?",
                           run["id"], task["id"], query["experiment"])
            if not row:
                raise PolicyError("No recorded experiment at that reference. Query the task for experiment references.")
            detail = self.shared_experiment(run, task, row, page)
        else:
            offset = (page - 1) * SHARED_PAGE_SIZE
            rows = self.shared_experiments(run["id"], task["id"])[offset:offset + SHARED_PAGE_SIZE + 1]
            if page > 1 and not rows:
                raise PolicyError("No shared findings at that page. Follow next_page or use page 1.")
            detail = {"task": task["id"], "repository": task["repo"], "status": task["status"],
                      "current_experiment": task["experiment"],
                      "recorded_experiments": [self.experiment_ref(row) for row in rows[:SHARED_PAGE_SIZE]],
                      "task_note": shared_prose(task["note"], 750),
                      "next_page": page + 1 if len(rows) > SHARED_PAGE_SIZE else None}
        return bounded_json({"untrusted_data": {"page": page, **detail}}, SHARED_WIRE_LIMIT)

    def shared_aggregates(self, run_id, task, experiment, items):
        if items is None:
            return [], 0
        try:
            validate_aggregates(items)
        except PolicyError:
            return [], 1
        refs = sorted({item["receipt_id"] for item in items if item["receipt_id"]})
        receipts = {}
        if refs:
            placeholders = ",".join("?" for _ in refs)
            receipts = {row["id"]: row for row in self.rows(
                "SELECT id,class,resource,evidence FROM operations WHERE run=? AND task=? AND experiment=? "
                f"AND status='confirmed' AND id IN ({placeholders})", run_id, task, experiment, *refs)}
        result = []
        for item in items:
            receipt = receipts.get(item["receipt_id"])
            status, detail, category = aggregate_provenance(item, receipt)
            basis = billing_receipt_basis(receipt_metadata(receipt)) if status == "compatible" else {}
            result.append({**item, **basis, "receipt_id": item["receipt_id"] if status == "compatible" else None,
                           "limitations": shared_prose(item["limitations"], 220),
                           "provenance_status": status, "provenance_detail": detail,
                           "evidence_category": category})
        return result, 0

    def shared_experiment(self, run, task, experiment, page, *, compact=False):
        offset = (page - 1) * SHARED_PAGE_SIZE
        limit = 1 if compact else SHARED_PAGE_SIZE
        source = json.loads(experiment["detail"] or "{}")
        git = self.one("SELECT head FROM git_state WHERE run=? AND repo=?", run["id"], task["repo"])
        required = run["manifest"]["repos"][task["repo"]].get("checks", {})
        checks = json.loads(experiment["structural"] or "{}")
        check_names = sorted(required)
        receipts = self.rows("SELECT id,name,class,status,resource,candidate,started,finished,evidence FROM operations "
                             "WHERE run=? AND task=? AND experiment=? ORDER BY started DESC,id DESC LIMIT ? OFFSET ?",
                             run["id"], task["id"], experiment["number"], limit + 1, offset)
        dispositions = json.loads(task.get("dispositions") or "{}")
        names = sorted(name for name, item in dispositions.items() if item.get("experiment") == experiment["number"])
        aggregates, omitted = self.shared_aggregates(run["id"], task["id"], experiment["number"],
                                                     source.get("aggregate_measurements"))
        narrative = {}
        continuations = {}
        for field in FINDING_FIELDS:
            if field not in source:
                continue
            if compact:
                narrative[field] = shared_prose(source[field], 640)
                if narrative[field] and narrative[field].endswith(SHARED_EXCERPT):
                    continuations[field] = 1
            else:
                chunks = prose_pages(source[field])
                if len(chunks) >= page:
                    narrative[field] = chunks[page - 1]
                    if len(chunks) > page:
                        continuations[field] = page + 1
        if not compact and page > 1 and not (receipts or check_names[offset:] or names[offset:]
                                             or aggregates[offset:] or narrative):
            raise PolicyError("No shared findings at that page. Follow next_page or use page 1.")
        last_validation = self.one(
            "SELECT id,name,class,status,resource,candidate,started,finished,evidence FROM operations "
            "WHERE run=? AND task=? AND experiment=? AND candidate=? AND class='validate' "
            "ORDER BY started DESC,id DESC LIMIT 1",
            run["id"], task["id"], experiment["number"], experiment["candidate"])
        verified = {
            "task_status": task["status"], "experiment_status": experiment["status"],
            "started_at": utc(experiment["started"]),
            "finished_at": utc(experiment["finished"]) if experiment["finished"] is not None else None,
            "baseline_revision": shared_token(experiment["baseline"], REVISION),
            "candidate_revision": shared_token(experiment["candidate"], REVISION),
            "recorded_repository_head": shared_token(git["head"], REVISION) if git else None,
            "reversal_revision": shared_token(source.get("revert_revision"), REVISION),
            "checks_recorded": len(checks), "checks_required": len(required),
            "checks_with_nonzero_exit": sum(check.get("exit_code", 0) != 0 for check in checks.values()),
            "receipts": [shared_receipt(row) for row in receipts[:limit]],
            "latest_validation_in_experiment": shared_receipt(last_validation) if last_validation else None,
            "acceptance_scope": "Historical run receipts only. Current provider state is unknown.",
        }
        if aggregates[offset:] or (page == 1 and omitted):
            narrative["aggregate_measurements"] = aggregates[offset:offset + (3 if compact else limit)]
            narrative["measurement_verification"] = "Values and calculations are model-reported. Compatible receipts establish provenance only."
            if omitted:
                narrative["omitted_measurements"] = omitted
        if not compact:
            verified["checks"] = [
                {"name": shared_token(name, SLUG),
                 "exit_code": checks.get(name, {}).get("exit_code"),
                 "checked_revision": shared_token(checks.get(name, {}).get("revision"), REVISION),
                 "checked_digest": shared_token(checks.get(name, {}).get("candidate_digest"), SHA256)}
                for name in check_names[offset:offset + limit]
            ]
            narrative["completion_dispositions"] = [
                {"criterion": shared_token(name, SLUG), "status": dispositions[name]["status"],
                 "evidence": shared_prose(dispositions[name]["evidence"], 550)}
                for name in names[offset:offset + limit]
            ]
        result = {"task": task["id"], "repository": task["repo"], "experiment": experiment["number"],
                  "controller_records": verified, "model_reported": narrative}
        if continuations:
            result["narrative_continuations"] = continuations
        if compact:
            result["detail_available"] = True
        else:
            more = (len(receipts) > limit or len(check_names) > offset + limit or len(names) > offset + limit
                    or len(aggregates) > offset + limit or bool(continuations))
            result["next_page"] = page + 1 if more else None
        return result

    def invocation_timing(self, run):
        invocations = self.rows("SELECT directory,started,finished,duration,exit_code,reconciled_at,generation "
                                "FROM invocations WHERE run=?", run["id"])
        measured_starts = {row["directory"]: row["started"] for row in invocations}
        records = {row["directory"]: {"directory": row["directory"], "started_at": utc(row["started"]),
                                      "finished_at": utc(row["finished"]) if row["finished"] is not None else None,
                                      "duration_seconds": row["duration"], "exit_code": row["exit_code"],
                                      "generation": row["generation"],
                                      "reconciled_at": utc(row["reconciled_at"]) if row["reconciled_at"] is not None else None,
                                      "timing": ("reconciled_exit_unknown" if row["reconciled_at"] is not None and
                                                 (row["finished"] is None or row["exit_code"] is None) else
                                                 "measured" if row["duration"] is not None else "unfinished")}
                   for row in invocations}
        directory = self.root / run["id"]
        if directory.is_dir():
            for path in directory.iterdir():
                if (str(path) not in records and INVOCATION_NAME.fullmatch(path.name) and
                        not path.is_symlink() and path.is_dir()):
                    records[str(path)] = legacy_invocation(path, run["id"])
        latest = records.get(run["invocation"], {})
        ordered = sorted(records.values(), key=lambda item: Path(item["directory"]).name)
        known = [item["duration_seconds"] for item in ordered if item["duration_seconds"] is not None]
        if latest.get("timing") == "unfinished":
            latest["timing"] = "finish_unrecorded"
        for item in ordered:
            if item["timing"] == "unfinished":
                item["timing"] = "interrupted_unknown"
        missing = len(ordered) - len(known)
        if run["invocation"] and not latest:
            missing += 1
        first_start = None
        if ordered and ordered[0]["started_at"]:
            first = ordered[0]
            first_start = measured_starts.get(first["directory"])
            if first_start is None:
                first_start = datetime.fromisoformat(first["started_at"]).timestamp()
        wait = max(0, round(first_start - run["created"])) if first_start is not None else None
        return {"invocation_started_at": latest.get("started_at"), "invocation_finished_at": latest.get("finished_at"),
                "invocation_duration_seconds": latest.get("duration_seconds"), "elapsed_seconds": latest.get("duration_seconds"),
                "pre_invocation_wait_seconds": wait,
                "invocation_timing": latest.get("timing", "unknown" if run["invocation"] else "not_started"),
                "cumulative_active_seconds": round(sum(known), 3) if known and not missing else None,
                "recorded_active_seconds": round(sum(known), 3),
                "cumulative_timing": ("unknown" if missing or not known else
                                      "estimated" if any(item["timing"] == "estimated_from_legacy_log" for item in ordered)
                                      else "measured"),
                "invocations_with_unknown_duration": missing, "invocations": ordered}

    def set_scheduled_wait(self, run_id, reason):
        if reason not in SCHEDULE_WAIT_REASONS:
            raise PolicyError("Unknown scheduled waiting reason")
        current = self.one("SELECT status FROM runs WHERE id=?", run_id)
        if self.update("UPDATE runs SET status='scheduled',phase=?,updated=? WHERE id=? "
                       "AND stop_reason IS NULL AND paused=0 AND invocation IS NULL "
                       "AND (status!='scheduled' OR phase IS NOT ?)", reason, time.time(), run_id, reason):
            # Callers hold the same writer transaction as the transition.
            self.event(run_id, "scheduled_wait_started" if current["status"] != "scheduled"
                       else "scheduled_wait_reason", reason)

    def close_wait(self, run_id, status, reason):
        if status in {"scheduled", "awaiting_manager"}:
            kind = "scheduled" if status == "scheduled" else "manager"
            self.event(run_id, f"{kind}_wait_ended", reason)

    def latch_locked(self, run_id, run, reason):
        if self.update("UPDATE runs SET stop_reason=?, phase=NULL,status='stopped',updated=? "
                       "WHERE id=? AND stop_reason IS NULL", clean(reason, 500), time.time(), run_id):
            self.close_wait(run_id, run["status"], reason)
            self.event(run_id, "stop", reason)

    def latch(self, run_id, reason):
        with self.tx():
            self.latch_locked(run_id, self.one("SELECT status FROM runs WHERE id=?", run_id), reason)

    def has_pending_work(self, run_id):
        return self.one("SELECT 1 FROM tasks WHERE run=? AND (active_turn IS NOT NULL OR "
                        "status IN ('queued','paused','interrupted','running'))", run_id) is not None

    def exhaust_if_empty(self, run_id):
        # Submissions, completion and the stop latch share this writer transaction.
        with self.tx():
            run = self.run(run_id)
            if run["paused"] or run["stop_reason"] or time.time() >= run["deadline"]:
                return None
            if self.has_pending_work(run_id):
                return None
            if run["manifest"].get("exhaustion_policy") != MANAGER_REVIEWED:
                self.latch_locked(run_id, run, "Useful authorised work exhausted")
                return "stopped"
            if run["status"] != "awaiting_manager":
                self.update("UPDATE runs SET status='awaiting_manager',phase=NULL,updated=? WHERE id=?", time.time(), run_id)
                self.event(run_id, "manager_wait_started", MANAGER_WAIT_REASON)
            return "awaiting_manager"

    def steering_receipts(self, run_id, receipt=None):
        suffix, args = ("AND c.id=?", (receipt,)) if receipt is not None else ("", ())
        rows = self.rows("SELECT c.id AS receipt,c.task,c.created,c.state,c.note,t.status AS task_status,r.stop_reason "
                         "FROM controls c JOIN tasks t ON t.run=c.run AND t.id=c.task JOIN runs r ON r.id=c.run "
                         f"WHERE c.run=? AND c.kind='steer' {suffix} ORDER BY c.id DESC LIMIT 20", run_id, *args)
        result = []
        for row in rows:
            state = row["state"]
            if state == "queued" and (row["stop_reason"] or
                    row["task_status"] not in {"queued", "running", "paused", "interrupted"}):
                state = "undelivered"
            delivery = json.loads(row["note"]) if state == "delivered" and row["note"] else {}
            result.append({"receipt": row["receipt"], "task": row["task"], "accepted_at": utc(row["created"]),
                           "delivery": state, "delivered_via": delivery.get("via"),
                           "delivered_at": delivery.get("at")})
        if receipt is not None:
            if not result:
                raise PolicyError("Unknown steering receipt for this run")
            return result[0]
        return result

    def steering_outcome(self, receipt, state, via=None):
        note = canonical({"via": via, "at": utc()}) if via else None
        self.update("UPDATE controls SET state=?,note=? WHERE id=? AND state='sending'", state, note, receipt)

    def control(self, run_id, command, data, *, source="operator", grant=None, active_from=None):
        with self.tx():
            run = self.run(run_id)
            now = time.time()
            if source == "oscar":
                if grant is not None and run["manifest"].get("exhaustion_policy") == MANAGER_REVIEWED:
                    approved = self.one("SELECT message FROM events WHERE run=? AND kind='proposal_initial_launch'",
                                        run_id)
                    if approved:
                        window = json.loads(approved["message"])
                        active_from = max(active_from or 0, window["manage_from"])
                        grant = min(grant, window["manage_until"])
                    else:
                        grant = None
                if grant is None or now >= grant or (active_from is not None and now < active_from):
                    raise PolicyError("Oscar management grant is unavailable or expired")
            if command == "stop":
                self.latch_locked(run_id, run, "Operator or Oscar stop")
                if not run["stop_reason"]:
                    self.event(run_id, "management_decision", canonical({"action": "stop", "by": source}))
                return {"status": "stopped"}
            if run["stop_reason"] or now >= run["deadline"]:
                raise PolicyError("Run is permanently stopped or past deadline")
            if command == "complete":
                wait_id = integer(data["wait_id"], 1, 2**53 - 1, "manager wait ID")
                wait = self.one("SELECT id FROM events WHERE run=? AND kind='manager_wait_started' ORDER BY id DESC LIMIT 1",
                                run_id)
                if (run["status"] != "awaiting_manager" or not wait or wait_id != wait["id"] or
                        self.has_pending_work(run_id) or self.one(
                            "SELECT 1 FROM operations WHERE run=? AND status='pending' UNION ALL "
                            "SELECT 1 FROM git_journal WHERE run=? AND state='pending' LIMIT 1", run_id, run_id)):
                    raise PolicyError("Completion requires the current manager wait and an empty work queue")
                self.latch_locked(run_id, run, MANAGER_COMPLETED)
                self.event(run_id, "management_decision",
                           canonical({"action": "complete", "by": source, "wait_id": wait_id}))
                return {"status": "completed"}
            if command == "pause":
                self.close_wait(run_id, run["status"], "pause")
                self.update("UPDATE runs SET paused=1,phase=CASE WHEN status IN ('awaiting_manager','scheduled') "
                            "THEN NULL ELSE phase END,status='paused' WHERE id=?", run_id)
                self.event(run_id, "pause", "Operator or Oscar requested pause")
                self.event(run_id, "management_decision", canonical({"action": "pause", "by": source}))
            elif command == "resume" and source == "operator":
                if not run["paused"] and run["status"] != "interrupted":
                    raise PolicyError("Only paused or interrupted runs can be explicitly resumed")
                if self.one("SELECT 1 FROM execution_reservations WHERE run=?", run_id):
                    raise PolicyError("Settle the interrupted invocation before resuming this run")
                from overnight_queue import _settlement_blocker, enqueue_run
                if blocker := _settlement_blocker(self, run_id):
                    raise PolicyError(f"Reconcile the interrupted invocation before resuming: {blocker}")
                if run["manifest"].get("mode") == "overnight":
                    mode = self.one("SELECT mode,run FROM controller_mode WHERE singleton=1")
                    if mode and mode["run"] not in (None, run_id):
                        raise PolicyError("Another overnight programme owns the exclusive mode")
                    # Preserve an existing active/pending mode and its original schedule.
                    if mode and mode["run"] == run_id:
                        self.update("UPDATE controller_mode SET retry_at=0,updated=? WHERE singleton=1", now)
                self.update("UPDATE runs SET paused=0,status='ready',phase=NULL,updated=? WHERE id=?",
                            now, run_id)
                if self.one("SELECT 1 FROM controller_queue WHERE id=? AND task_type IN ('daytime','documentation')", run_id):
                    enqueue_run(self, run_id, resume=True, locked=True)
                self.event(run_id, "resume", "Operator requested resume")
            elif command == "submit":
                manifest = run["manifest"]
                if set(data) == {"id", "template", "priority"}:
                    template = next((task for task in manifest.get("templates", []) + manifest["tasks"]
                                     if task["id"] == data["template"]), None)
                    if template is None:
                        raise PolicyError("Submission must match an operator-authorised objective template")
                    data = {**template, **data}
                task = validate_task(data, manifest, submitted=True)
                if self.one("SELECT count(*) AS total FROM tasks WHERE run=?", run_id)["total"] >= manifest["max_tasks"]:
                    raise PolicyError("Run task budget is exhausted")
                if self.one("SELECT 1 FROM tasks WHERE run=? AND lower(id)=lower(?)", run_id, task["id"]):
                    raise PolicyError("Task id already exists")
                self.insert_task(run_id, task)
                if run["status"] == "awaiting_manager":
                    self.close_wait(run_id, run["status"], "submit")
                    self.update("UPDATE runs SET status='ready',phase=NULL,updated=? WHERE id=?", now, run_id)
                self.event(run_id, "submit", f'Queued authorised objective as {task["id"]}')
                self.event(run_id, "management_decision", canonical(
                    {"action": "submit", "by": source, "task": task["id"], "template": task["template"]}))
            elif command in {"reprioritise", "steer"}:
                task_id = slug(data["task"])
                task = self.one("SELECT status FROM tasks WHERE run=? AND id=?", run_id, task_id)
                if not task or task["status"] not in {"queued", "running", "paused", "interrupted"}:
                    raise PolicyError("Task cannot be managed in its current state")
                if command == "reprioritise":
                    priority = integer(data["priority"], -100, 100, "priority")
                    self.update("UPDATE tasks SET priority=? WHERE run=? AND id=?", priority, run_id, task_id)
                    self.event(run_id, "priority", f"{task_id} priority {priority}")
                else:
                    message = clean(text(data["message"], "steering message", 2000))
                    pending = self.one("SELECT count(*) AS total FROM controls WHERE run=? AND task=? AND state='queued'",
                                       run_id, task_id)["total"]
                    if pending >= 10:
                        raise PolicyError("Too many pending steering messages for this task")
                    cursor = self.db.execute("INSERT INTO controls (run,task,kind,message,created) VALUES (?,?,?,?,?)",
                                             (run_id, task_id, "steer", message, time.time()))
                    return {"status": "accepted", "receipt": cursor.lastrowid, "delivery": "queued"}
            else:
                raise PolicyError("Unsupported control")
        return {"status": "accepted"}

    def wait_timing(self, run, kind):
        start = None
        total = 0.0
        rows = self.rows("SELECT id,kind,occurred FROM events WHERE run=? AND kind IN (?,?) ORDER BY id",
                             run["id"], f"{kind}_wait_started", f"{kind}_wait_ended")
        for row in rows:
            if row["kind"].endswith("_started"):
                start = row
            elif start:
                total += max(0, min(row["occurred"], run["deadline"]) - start["occurred"])
                start = None
        if start:
            total += max(0, min(time.time(), run["deadline"]) - start["occurred"])
        if not rows and kind == "scheduled" and run["manifest"].get("start_at"):
            return None, None
        return start, round(total, 3)

    def management(self, run, page=1):
        manifest = run["manifest"]
        count = self.one("SELECT count(*) AS total FROM tasks WHERE run=?", run["id"])["total"]
        capacity = max(0, manifest["max_tasks"] - count)
        templates = manifest.get("templates", []) + manifest["tasks"]
        if run["stop_reason"] or time.time() >= run["deadline"] or not capacity:
            templates = []
        offset = (page - 1) * 12
        start, elapsed = self.wait_timing(run, "manager")
        current = run["status"] == "awaiting_manager" and start
        return {"run": run["id"], "policy": manifest.get("exhaustion_policy", "autonomous"),
                "awaiting_manager": bool(current), "reason": MANAGER_WAIT_REASON if current else None,
                "wait_id": current["id"] if current else None,
                "entered_at": utc(current["occurred"]) if current else None,
                "waiting_seconds": elapsed, "remaining_task_capacity": capacity,
                "templates": [{key: task[key] for key in ("id", "repo", "objective", "priority")}
                              for task in templates[offset:offset + 12]],
                "next_page": page + 1 if offset + 12 < len(templates) else None}

    def recorded_events(self, run_id, kind, limit=20):
        return [{**json.loads(row["message"]), "at": utc(row["occurred"])}
                for row in self.rows("SELECT occurred,message FROM events WHERE run=? AND kind=? AND json_valid(message) "
                                     "ORDER BY id DESC LIMIT ?", run_id, kind, limit)]

    def diagnostics_summary(self, run):
        run_id = run["id"]
        development = self.one("SELECT sum(json_extract(message,'$.elapsed_ms')) AS ms,count(*) AS attempts FROM events "
                               "WHERE run=? AND kind='task_attempt_timing' AND json_valid(message)", run_id)
        git_cache = self.rows("SELECT json_extract(message,'$.outcome') AS outcome,count(*) AS count,"
                              "sum(json_extract(message,'$.elapsed_ms')) AS elapsed_ms FROM events "
                              "WHERE run=? AND kind='git_cache_timing' AND json_valid(message) GROUP BY 1", run_id)
        return {"management": self.management(run),
                "scheduled_wait_seconds": self.wait_timing(run, "scheduled")[1],
                "recorded_development_seconds": round(development["ms"] / 1000, 3) if development["attempts"] else None,
                "recorded_task_attempts": development["attempts"],
                "manager_decisions": self.recorded_events(run_id, "management_decision"),
                "steering": self.steering_receipts(run_id),
                "git_cache": {"totals": git_cache, "recent": self.recorded_events(run_id, "git_cache_timing")}}

    def report(self, run_id):
        run = self.run(run_id)
        proposal = self.one("SELECT id,created FROM proposals WHERE run=?", run_id)
        settings = {}
        for row in self.rows("SELECT message FROM events WHERE id IN (SELECT max(id) FROM events "
                             "WHERE run=? AND kind IN ('codex_thread','codex_timing') AND json_valid(message) "
                             "GROUP BY json_extract(message,'$.task'))", run_id):
            detail = json.loads(row["message"])
            settings[detail["task"]] = {key: detail.get(key) for key in ("model", "effective_effort", "effort_source")}
        tasks = self.rows("SELECT id,repo,spec,priority,status,thread,active_turn,turns,experiment,note,dispositions "
                          "FROM tasks WHERE run=? ORDER BY priority DESC,created", run_id)
        for task in tasks:
            task["spec"] = json.loads(task["spec"])
            task["historical_findings_supplied"] = self.rows(
                "SELECT DISTINCT json_extract(message,'$.handoff') AS id,json_extract(message,'$.sha256') AS sha256 "
                "FROM events WHERE run=? AND kind='historical_finding_supplied' AND json_valid(message) "
                "AND json_extract(message,'$.task')=? ORDER BY 1", run_id, task["id"])
            task["codex"] = {"requested_effort": task["spec"].get("reasoning_effort", run["manifest"].get("reasoning_effort")),
                             **settings.get(task["id"], {})}
            recorded = json.loads(task.pop("dispositions") or "{}")
            task["completion_dispositions"] = {
                name: recorded.get(name, {"status": "outstanding"})
                for name in task["spec"].get("completion_criteria", {})}
        experiments = self.rows("SELECT task,number,started,finished,status,detail,structural,baseline,candidate "
                                "FROM experiments WHERE run=? ORDER BY started", run_id)
        remaining = FINDINGS_REPORT_BYTES
        for item in reversed(experiments):
            item["detail"] = json.loads(item["detail"]) if item["detail"] else None
            if item["detail"]:
                omitted = []
                for field, value in list(item["detail"].items()):
                    size = len(canonical(value))
                    if size > remaining:
                        item["detail"][field] = "[Omitted from report. See private findings evidence.]"
                        omitted.append(field)
                    else:
                        remaining -= size
                if omitted:
                    item["findings_evidence"] = {"task": item["task"], "experiment": item["number"], "fields": omitted}
            recorded = json.loads(item["structural"]) if item["structural"] else {}
            item["structural"] = {name: {field: check.get(field) for field in ("exit_code", "candidate_digest", "input_digest", "revision")}
                                  for name, check in recorded.items()}
        ops = self.rows("SELECT * FROM operations WHERE run=? ORDER BY started", run_id)
        for op in ops:
            op["evidence"] = json.loads(op["evidence"]) if op["evidence"] else None
            if op["class"] == "evidence":
                op["candidate"] = None
                if op["evidence"]:
                    op["evidence"].pop("continuation", None)
                    if op["status"] == "confirmed":
                        op["evidence"].update(billing_receipt_basis(op["evidence"]))
        deployed = self.rows("SELECT resource,target,revision,operation,last_known,recorded FROM deployed "
                             "WHERE resource IN (SELECT resource FROM operations WHERE run=? AND class!='evidence')", run_id)
        deployed_by_resource = {row["resource"]: row for row in deployed}
        task_repos = {task["id"]: task["repo"] for task in tasks}
        validation_cache = {}
        for item in experiments:
            required = run["manifest"]["repos"][task_repos[item["task"]]].get("checks", {})
            actual = [op for op in ops if (op["task"], op["experiment"]) == (item["task"], item["number"])]
            snapshots = self.rows("SELECT path,original,expected,pending FROM snapshots "
                                  "WHERE run=? AND task=? AND experiment=?", run_id, item["task"], item["number"])
            tested = {check["candidate_digest"] for check in item["structural"].values()}
            consistent = ((item["status"] == "reverted" and len(tested) == 1) or
                          (tested == {candidate_digest(snapshots)} and not any(row["pending"] for row in snapshots)))
            candidate = item["candidate"]
            structural = (bool(required) and set(required) <= item["structural"].keys() and consistent
                          and all(item["structural"][name]["exit_code"] == 0 for name in required)
                          and len({item["structural"][name]["input_digest"] for name in required}) == 1
                          and all(item["structural"][name]["input_digest"] for name in required))
            bound = (bool(candidate) and all(check["revision"] == candidate for check in item["structural"].values()))
            history = [op for op in actual if candidate and op["candidate"] == candidate
                       and (op["evidence"] or {}).get("revision") == candidate]
            deployments = [op for op in history if op["class"] == "deploy"
                           and op["status"] in {"confirmed", "rolled_back", "needs_rollback"}]
            acceptances = [op for op in history if op["class"] == "validate" and op["status"] == "confirmed"
                           and op["evidence"].get("accepted") is True]
            resources = sorted({op["resource"] for op in history if op["class"] in {"deploy", "validate"}})
            latest_validations = []
            for resource in resources:
                key = (resource, candidate)
                if key not in validation_cache:
                    last = self.one("SELECT id,run,target,status,candidate,started,evidence FROM operations "
                                    "WHERE resource=? AND candidate=? AND class='validate' ORDER BY started DESC,id DESC LIMIT 1",
                                    *key)
                    if last:
                        evidence = json.loads(last.pop("evidence") or "{}")
                        last["accepted"] = None
                        if last["status"] == "confirmed" and evidence.get("revision") == candidate:
                            last["accepted"] = evidence.get("accepted")
                        elif last["status"] in {"rejected", "needs_rollback"}:
                            last["accepted"] = False
                        last["started_at"] = utc(last.pop("started"))
                        last["resource"] = resource
                    validation_cache[key] = last
                if validation_cache[key]:
                    latest_validations.append(validation_cache[key])
            item["verified_stages"] = {
                "implementation": item["status"],
                "workspace_checks_passed": bool(structural),
                "structural_checks_passed": bool(structural and (run["manifest"]["mode"] == "local" or bound)),
                "deployment_confirmed": bool(deployments),
                "deployed_now": None,
                "last_recorded_deployment_matches_candidate": [
                    resource for resource in resources if (current := deployed_by_resource.get(resource))
                    and current["last_known"] == 1 and current["revision"] == candidate],
                "operational_acceptance_recorded": bool(acceptances),
                "current_deployment_acceptance": None,
                "acceptance_scope": "Historical run evidence; current provider state unknown",
                "latest_recorded_validations": latest_validations,
            }
        usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? ORDER BY id DESC LIMIT 1", run_id)
        last_known_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND json_extract(snapshot,'$.observed_epoch') IS NOT NULL ORDER BY id DESC LIMIT 1", run_id)
        first_usage = self.one("SELECT observed,snapshot FROM usage WHERE run=? AND json_extract(snapshot,'$.observed_epoch') IS NOT NULL ORDER BY id LIMIT 1", run_id)
        timings = self.rows("SELECT message FROM events WHERE run=? AND kind='codex_timing' AND json_valid(message) "
                            "ORDER BY id DESC LIMIT ?", run_id, DIAGNOSTIC_LIMIT + 1)
        return {"id": run_id, "mode": run["manifest"]["mode"], "status": run["status"], "phase": run["phase"],
                "action_delivery": run["config"].get("action_delivery", "direct"),
                "reasoning_effort": run["manifest"].get("reasoning_effort"),
                "codex_turns": {"entries": [json.loads(row["message"]) for row in timings[:DIAGNOSTIC_LIMIT]],
                                "more_in_journal": len(timings) > DIAGNOSTIC_LIMIT},
                "created_at": utc(run["created"]), "deadline": run["manifest"]["deadline"],
                "start_at": run["manifest"].get("start_at"),
                "waiting_reason": run["phase"] if run["status"] == "scheduled" else None,
                "authorised_at": utc(run["created"]), "proposal_created_at": utc(proposal["created"]) if proposal else None,
                "proposal": proposal["id"] if proposal else None, **self.invocation_timing(run), **self.diagnostics_summary(run),
                "stop_reason": run["stop_reason"], "invocation": run["invocation"],
                "tasks": tasks, "experiments": experiments, "operations": ops,
                "git": self.rows("SELECT repo,branch,baseline,head,pushed,pr,pr_url FROM git_state WHERE run=?", run_id),
                "git_journal": self.rows("SELECT id,repo,action,revision,state,started,resolved,evidence FROM git_journal "
                                         "WHERE run=? ORDER BY started", run_id),
                "deployed": deployed,
                "usage_mode": run["manifest"]["usage"]["mode"],
                "usage_policy": run["manifest"]["usage"],
                "starting_usage": public_sample(json.loads(first_usage["snapshot"])) if first_usage else None,
                "usage_observed_at": utc(usage["observed"]) if usage else None,
                "usage": public_sample(json.loads(usage["snapshot"])) if usage and usage["snapshot"] else None,
                "last_known_usage": public_sample(json.loads(last_known_usage["snapshot"])) if last_known_usage else None,
                "broker_diagnostics": self.diagnostics(run_id),
                "evidence": self.rows("SELECT occurred,kind,message FROM events WHERE run=? AND kind NOT IN ('codex_timing','usage_turn_admitted','usage_operator') "
                                      "ORDER BY id DESC LIMIT 100", run_id)}


class LockBusy(PolicyError):
    """Another controller currently holds a local execution lock."""

    def __init__(self, message, *, wait_seconds=0.0, requested_mode="exclusive", reservation_kind="controller"):
        super().__init__(message)
        self.wait_seconds = max(0.0, float(wait_seconds))
        self.requested_mode = requested_mode
        self.reservation_kind = reservation_kind


@contextmanager
def lock(path, *, shared=False, observer=None, reservation_kind="controller"):
    started = time.monotonic()
    mode = "shared" if shared else "exclusive"
    with path.open("a") as handle:
        try:
            fcntl.flock(handle, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        except BlockingIOError:
            elapsed = time.monotonic() - started
            if observer:
                observer(elapsed, False, mode)
            raise LockBusy("Another local controller operation holds the reservation", wait_seconds=elapsed,
                           requested_mode=mode, reservation_kind=reservation_kind) from None
        elapsed = time.monotonic() - started
        if observer:
            observer(elapsed, True, mode)
        yield


def write_atomic(path, data):
    temp = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


class Invocation:
    """One work directory per launch/resume. Phase logging belongs to the controller."""
    def __init__(self, store, run, mode, mirror=True, *, scheduled=False, generation=None):
        started = time.time()
        self.invoked = time.monotonic()
        self.store = store
        self.run = run
        self.mirror = mirror
        self.generation = generation
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(started))
        self.directory = store.root / run / f"{stamp}_{mode}_{uuid4().hex[:8]}"
        self.directory.mkdir(mode=0o700)
        self.handle = (self.directory / "run.log").open("x", encoding="utf-8", buffering=1)
        self.phase = None
        self.started = time.monotonic()
        self.last = self.started
        try:
            with self.store.tx():
                if self.generation is None:
                    reservation = self.store.one("SELECT generation FROM execution_reservations WHERE run=?", run)
                    queue = self.store.one("SELECT generation FROM controller_queue WHERE id=?", run)
                    self.generation = reservation["generation"] if reservation else queue["generation"] if queue else None
                if scheduled:
                    self.store.assert_open(run)
                    current = self.store.one("SELECT status FROM runs WHERE id=?", run)
                    self.store.close_wait(run, current["status"], "admitted")
                    self.store.update("UPDATE runs SET status='ready',phase=NULL WHERE id=?", run)
                self.store.update("INSERT INTO invocations (directory,run,started,generation) VALUES (?,?,?,?)",
                                  str(self.directory), run, started, self.generation)
                self.store.update("UPDATE runs SET invocation=? WHERE id=?", str(self.directory), run)
                if self.generation is not None:
                    self.store.update("UPDATE controller_queue SET invocation=? WHERE id=? AND generation=? "
                                      "AND status IN ('running','cancelling')",
                                      str(self.directory), run, self.generation)
        except BaseException:
            self.handle.close()
            raise
        self.log(f"Run {run} environment=TEST mode={mode} pid={os.getpid()} work={self.directory}")

    def log(self, message):
        line = f"{utc()} {clean(message, 4000)}"
        try:
            self.handle.write(line + "\n")
        except OSError:
            print("Warning: unable to write overnight run log", file=sys.stderr, flush=True)
        if self.mirror:
            print(line, file=sys.stderr, flush=True)

    def begin(self, phase):
        self.phase = phase
        self.started = self.last = time.monotonic()
        self.store.update("UPDATE runs SET phase=? WHERE id=?", phase, self.run)
        self.log(f"Started {phase}")

    def tick(self, *, retry_wait_ms=None):
        now = time.monotonic()
        if self.phase and now - self.last >= 15:
            self.last = now
            retry = f" · waiting after Codex retry notice for {retry_wait_ms / 1000:.1f}s" if retry_wait_ms is not None else ""
            self.log(f"{self.phase} elapsed={self.elapsed()} ETA=unknown{retry}")

    def elapsed(self):
        elapsed = int(time.monotonic() - self.started)
        return f"{elapsed // 3600:02d}:{elapsed // 60 % 60:02d}:{elapsed % 60:02d}"

    def finish(self, success=True):
        if self.phase:
            self.log(f'{"Finished" if success else "Failed"} {self.phase} elapsed={self.elapsed()}')
            self.phase = None
            self.store.update("UPDATE runs SET phase=NULL WHERE id=?", self.run)

    def record_exit(self, code):
        self.store.update("UPDATE invocations SET finished=?,duration=?,exit_code=? "
                          "WHERE directory=? AND finished IS NULL",
                          time.time(), round(time.monotonic() - self.invoked, 3), code, str(self.directory))

    def finalise(self):
        code = None
        try:
            exit_record = self.store.one("SELECT exit_code FROM invocations WHERE directory=?", str(self.directory))
            code = exit_record["exit_code"] if exit_record else None
            report = self.store.report(self.run)
            report["exit_code"] = code
            write_atomic(self.directory / "report.json", (json.dumps(report, indent=2) + "\n").encode())
            write_atomic(self.directory / "morning.md", render_report(report).encode())
            self.log(f'Run status={report["status"]} exit={code} invocation_seconds={report["invocation_duration_seconds"]} '
                     f'report={self.directory / "report.json"}')
        except (OSError, sqlite3.Error) as exc:
            self.log(f"Unable to write final diagnostic report ({type(exc).__name__}), exit={code}")
        finally:
            self.handle.close()


def render_report(report):
    reason = report["stop_reason"] or "None recorded"
    lines = [f'# UK AQ overnight run {report["id"]}', "",
             f'**{report["status"]}** · deadline {report["deadline"]}', "", f"Stop reason — {reason}",
             "", "## Execution timing", "",
             f'- Proposal created — {report["proposal_created_at"] or "No proposal recorded"}',
             f'- Run authorised — {report["authorised_at"]}']
    if report.get("start_at"):
        lines.append(f'- Planned start — {report["start_at"]}')
        if report.get("waiting_reason"):
            lines.append(f'- Waiting — {report["waiting_reason"].replace("_", " ")}')
    if report["pre_invocation_wait_seconds"] is not None:
        lines.append(f'- Time from authorisation to first invocation — {report["pre_invocation_wait_seconds"]} seconds')
    for item in report["invocations"]:
        duration = item["duration_seconds"]
        lines.append(f'- {Path(item["directory"]).name} · {item["started_at"] or "Unknown start"} to '
                     f'{item["finished_at"] or "Unknown finish"} · '
                     f'{f"{duration:g} seconds" if duration is not None else "Unknown duration"}'
                     f' ({item["timing"].replace("_", " ")})')
    if not report["invocations"]:
        lines.append("- No invocation timing recorded.")
    cumulative = report["cumulative_active_seconds"]
    if cumulative is None:
        lines.append(f'- Cumulative invocation time unknown · {report["recorded_active_seconds"]:g} seconds recorded')
    else:
        lines.append(f'- Cumulative invocation time — {cumulative:g} seconds ({report["cumulative_timing"]})')
    if timing := report.get("management"):
        lines.append(f'- Manager waiting — {timing["waiting_seconds"]:g} seconds')
        if timing["awaiting_manager"]:
            lines.append(f'- Awaiting manager review since {timing["entered_at"]} · wait {timing["wait_id"]} '
                         f'· {timing["remaining_task_capacity"]} remaining task slots')
    if (scheduled := report.get("scheduled_wait_seconds")) is not None and report.get("start_at"):
        lines.append(f'- Scheduled waiting — {scheduled:g} seconds')
    if (development := report.get("recorded_development_seconds")) is not None:
        lines.append(f'- Recorded development — {development:g} seconds across '
                     f'{report["recorded_task_attempts"]} task attempts')
    if decisions := report.get("manager_decisions"):
        lines.extend(["", "## Recent management decisions", ""])
        for item in decisions:
            task = f' · {item["task"]} from {item["template"]}' if item["action"] == "submit" else ""
            lines.append(f'- {item["at"]} · {item["by"]} · {item["action"]}{task}')
    if replies := report.get("steering"):
        lines.extend(["", "## Recent steering receipts", ""])
        for reply in replies:
            via = f' via {reply["delivered_via"]}' if reply["delivered_via"] else ""
            lines.append(f'- {reply["receipt"]} · {reply["task"]} · {reply["delivery"]}{via}')
    if cache := report.get("git_cache", {}).get("totals"):
        lines.extend(["", "## Measured Git cache operations", ""])
        for item in cache:
            lines.append(f'- {item["outcome"]} · {item["count"]} operations · {item["elapsed_ms"]} ms')
    lines.extend(["", "## Objectives and tasks", ""])
    if "action_delivery" in report:
        lines.extend([f'- Action delivery — {report["action_delivery"]}',
                      f'- Run reasoning effort — {report.get("reasoning_effort") or "Codex default"}',
                      "- Allowance observations describe shared account balances. Concurrent usage and reporting delay can affect them.", ""])
    for task in report["tasks"]:
        spec = task["spec"]
        lines += [f'- **{task["id"]}** · {task["status"]} · {task["repo"]} · {task["turns"]} turns',
                  f'  - Objective — {clean(spec["objective"])}', f'  - Completion — {clean(spec["completion"])}']
        for handoff in task.get("historical_findings_supplied", []):
            lines.append(f'  - Historical handoff supplied — {handoff["id"]} · SHA-256 {handoff["sha256"]}')
        if codex := task.get("codex"):
            effective = codex.get("effective_effort")
            source = f' ({codex["effort_source"].replace("_", " ")})' if effective and codex.get("effort_source") else ""
            lines.append(f'  - Codex model — {codex.get("model") or "unknown"}'
                         f' · requested effort {codex["requested_effort"] or "Codex default"}'
                         f' · reported effort {effective or "unknown"}{source}')
        if task["note"]:
            lines.append(f'  - Outcome — {task["note"]}')
        for name, item in task["completion_dispositions"].items():
            lines.append(f'  - **{name}** · {item["status"].replace("_", " ")} · {clean(spec["completion_criteria"][name])}')
            if item.get("evidence"):
                lines.append(f'    - {item["evidence"]} (experiment {item["experiment"]}, turn {item["turn"]})')
    lines.extend(["", "## Experiments", ""])
    for exp in report["experiments"]:
        stages = exp["verified_stages"]
        lines += [f'- {exp["task"]} #{exp["number"]} · **{exp["status"]}**',
                  f'  - Baseline — {exp["baseline"] or "Unrecorded"}',
                  f'  - Candidate — {exp["candidate"] or "Uncommitted or unrecorded"}',
                  f'  - Structural validation — {exp["structural"] or "Unverified"}',
                  f'  - Historical deployment confirmed — {stages["deployment_confirmed"]}',
                  f'  - Historical operational acceptance in this run — {stages["operational_acceptance_recorded"]}',
                  '  - Current deployment and acceptance — unknown']
        for receipt in stages["latest_recorded_validations"]:
            accepted = receipt["accepted"] if receipt["accepted"] is not None else "unknown"
            lines.append(f'  - Latest local validation for {receipt["target"]} at this revision — {receipt["status"]}, '
                         f'accepted={accepted} · run {receipt["run"]} · operation {receipt["id"]}')
        for field, value in (exp["detail"] or {}).items():
            if value:
                value = str(value).replace("\n", "\n    ")
                lines.append(f'  - {field.replace("_", " ").capitalize()} — {value}')
        if exp.get("findings_evidence"):
            lines.append(f'  - Private findings — `evidence {report["id"]} --findings {exp["task"]} {exp["number"]}`')
    lines.extend(["", "## Git, deployments and operational validation", ""])
    for row in report["git"]:
        lines.append(f'- {row["repo"]} `{row["branch"]}` · baseline `{row["baseline"]}` · head `{row["head"]}`'
                     f' · pushed `{row["pushed"] or "unrecorded"}` · PR {row["pr_url"] or "unrecorded"}')
    for row in report["git_journal"]:
        if row["state"] != "confirmed":
            lines.append(f'- {row["state"]} Git journal `{row["id"]}` · {row["action"]} for {row["repo"]} at `{row["revision"]}`')
    for op in report["operations"]:
        lines.append(f'- {op["class"]} {op["target"]} · {op["status"]} · receipt `{op["id"]}`'
                     if op["class"] == "evidence" else
                     f'- {op["class"]} {op["target"]} · {op["status"]} · candidate `{op["candidate"]}`'
                     f' · previous `{op["previous"] or "unknown"}` · rollback {op["rollback"]}')
        evidence = op["evidence"] or {}
        if evidence:
            lines.append(f'  - Evidence — {json.dumps(evidence, ensure_ascii=False)}')
    for row in report["deployed"]:
        lines.append(f'- {row["target"]} · {"last recorded confirmation" if row["last_known"] else "local record uncertain"}'
                     f' · revision `{row["revision"] or "unknown"}` at {utc(row["recorded"])}')
    if not report["operations"]:
        lines.append("- No deployment or real TEST operation was recorded.")
    diagnostics = report["broker_diagnostics"]
    lines.extend(["", "## Broker diagnostics", ""])
    if not diagnostics["entries"]:
        lines.append("- No structured broker diagnostics recorded.")
    for entry in diagnostics["entries"]:
        step = f' · step {entry["step"]}' if entry["step"] is not None else ""
        identifier = f' ({entry["identifier"]})' if entry["identifier"] else ""
        lines.append(f'- #{entry["id"]} {entry["occurred_at"]} · {entry["task"]} experiment {entry["experiment"]} '
                     f'turn {entry["turn"]}{step} · {entry["kind"]} · {entry["action"]}{identifier} '
                     f'· {entry["reason"]} · unexecuted {entry["unexecuted"]}')
    if diagnostics["next_before"] is not None:
        lines.append(f'- Earlier diagnostics — `evidence {report["id"]} --before {diagnostics["next_before"]}`')
    lines.extend(["", "## Allowance", "", f'- Mode — {report["usage_mode"]}'])
    if report["usage_mode"] == "required":
        for name in ("five_hour", "weekly"):
            policy = report["usage_policy"][name]
            lines.append(f'- {name.replace("_", " ")} stop at {sum(policy.values()):g}% remaining'
                         f' (reserve {policy["reserve"]:g}%, buffer {policy["buffer"]:g}%)')
        for label, snapshot in (("Starting", report["starting_usage"]),
                                ("Final recorded" if report["usage"] else "Last known",
                                 report["usage"] or report["last_known_usage"])):
            if not snapshot:
                lines.append(f"- {label} allowance unavailable")
                continue
            values = [f'{name.replace("_", " ")} {snapshot[name]["remaining"]:.2f}%'
                      f' (resets {snapshot[name]["reset_at"]})'
                      for name in ("five_hour", "weekly") if name in snapshot]
            lines.append(f'- {label} allowance at {snapshot["observed_at"]} — ' + ", ".join(values))
    lines.extend(["", "## Follow-up", ""])
    for task in report["tasks"]:
        if task["status"] not in {"completed"}:
            lines.append(f'- {task["id"]} · {task["note"] or "Review the recorded phase and experiment before continuing."}')
    if any(op["class"] != "evidence" and op["status"] in {"pending", "unknown", "needs_rollback"}
           for op in report["operations"]):
        lines.append("- Establish actual TEST state from domain evidence before any retry or rollback.")
    return "\n".join(lines) + "\n"
