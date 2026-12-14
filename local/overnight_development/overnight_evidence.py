"""Trusted hosted evidence adapter. The only executable interface is one stdin receipt."""
from contextlib import contextmanager
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
from urllib import error, parse, request

from zoneinfo import ZoneInfo


# This executable is individually hash-pinned and runs with Python -I.
# Keep these values aligned with local/gcp_billing/billing_generation.py.
GENERATION = "pacific-v2-micros-csv-gzip"
PROVENANCE = {"usage_date_basis": "America/Los_Angeles", "billing_generation": GENERATION}
PACIFIC = ZoneInfo(PROVENANCE["usage_date_basis"])
BILLING_TABLES = {"standard": "daily_costs", "detailed": "resource_daily_costs"}


def pacific_date(instant):
    return instant.astimezone(PACIFIC).date()


WIRE_LIMIT = 32_768
KINDS = {
    "supabase": {"sql", "database_metadata", "database_plan"},
    "local_mysql": {"local_billing"},
    "google": {"run_metadata", "run_logs", "run_metrics", "pubsub_metrics", "billing"},
    "cloudflare": {"worker_metadata", "worker_logs", "worker_metrics", "worker_schedules",
                   "r2_bucket", "r2_objects", "r2_operations", "r2_storage"},
}
WINDOWED = {"run_logs", "run_metrics", "pubsub_metrics", "billing", "local_billing", "worker_logs", "worker_metrics",
            "r2_operations", "r2_storage"}
NAME = r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}"
IDENTIFIER = r"[a-z_][a-z_0-9]{0,62}"
RFC3339 = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z"
RUN_METRICS = {
    "request_count": ("request_count", "sum"),
    "request_latency": ("request_latencies", "p50 p95 p99"),
    "startup_latency": ("container/startup_latencies", "p50 p95 p99"),
    "billable_time": ("container/billable_instance_time", "sum"),
    "cpu_utilization": ("container/cpu/utilizations", "p50 p95 p99"),
    "memory_utilization": ("container/memory/utilizations", "p50 p95 p99"),
    "instances": ("container/instance_count", "mean max"),
}
PUBSUB_METRICS = {
    "backlog": ("subscription/num_undelivered_messages", "mean max"),
    "oldest_unacked": ("subscription/oldest_unacked_message_age", "mean max"),
    "delivered": ("subscription/sent_message_count", "sum"),
    "acknowledged": ("subscription/ack_message_count", "sum"),
    "expired_ack_deadlines": ("subscription/expired_ack_deadlines_count", "sum"),
}
ALIGNERS = {"sum": "ALIGN_SUM", "mean": "ALIGN_MEAN", "max": "ALIGN_MAX",
            **{f"p{n}": f"ALIGN_PERCENTILE_{n:02d}" for n in (50, 95, 99)}}


def query_guidance(kinds):
    details = {
        "sql": "sql is one SELECT over approved schema-qualified relations; offset and declared start/end are optional.",
        "database_metadata": "Lists approved relations, readable columns, indexes and table statistics.",
        "database_plan": "sql is one approved SELECT; returns estimated plan without running the SELECT.",
        "run_metadata": "Optional revision name; defaults to latest ready. Includes traffic split.",
        "run_logs": "Optional revision, severity, log_type (all, request, system) and continuation cursor.",
        "run_metrics": "Optional revision, response_class (1xx–5xx for request metrics), alignment_seconds and cursor.",
        "pubsub_metrics": "Optional alignment_seconds and continuation cursor.",
        "billing": "Require exact Pacific midnights expressed as UTC timestamps and the approved source (standard/detailed). Optional group_by "
                   "(day, service, sku, resource), service and SKU IDs; resource requires Detailed.",
        "local_billing": "Require exact Pacific midnights expressed as UTC timestamps. Optional source (standard/detailed), group_by (day, service, sku, "
                         "resource), project/service/SKU IDs; exact resource_name requires Detailed. Read coverage before use.",
        "worker_logs": "Optional trigger (scheduled, fetch, queue, alarm) and exact outcome.",
        "worker_metrics": "Optional trigger and outcome; returns sampled counts, CPU and wall times by outcome.",
        "worker_metadata": "Current settings and recent deployments, with projected version allocations.",
        "worker_schedules": "Cron metadata. Use worker_logs or worker_metrics for execution evidence.",
        "r2_bucket": "Configured bucket metadata.",
        "r2_objects": "Projected object metadata; optional prefix and continuation cursor.",
        "r2_operations": "Requests by operation within the approved bucket.",
        "r2_storage": "Bucket storage and object-count points.",
    }
    result = {name: details[name] for name in sorted(kinds)}
    for kind in ("billing", "local_billing"):
        if kind in result:
            result[kind] += " Compare only receipts with the same billing date basis and generation."
    for kind, metrics in (("run_metrics", RUN_METRICS), ("pubsub_metrics", PUBSUB_METRICS)):
        if kind in result:
            result[kind] += " Required metric and its supported aggregation values: " + str(
                {name: options.split() for name, (_, options) in metrics.items()})
    result["common"] = ("Set kind; optionally set integer limit. Historical operations require start and end as UTC "
                        "RFC3339 timestamps ending in Z. Use the same request with the returned cursor for continuation.")
    return result


class EvidenceError(ValueError):
    """A fixed, safe explanation suitable for the receipt."""


def require(condition, message):
    if not condition:
        raise EvidenceError(message)


def fields(value, required, optional=()):
    require(isinstance(value, dict) and set(required) <= value.keys() <= set(required) | set(optional),
            "Unexpected or missing evidence fields")


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def natural(value, low, high):
    return type(value) is int and low <= value <= high


def parse_time(value):
    require(matches(value, RFC3339), "Use an RFC 3339 UTC timestamp ending in Z")
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        raise EvidenceError("Invalid UTC timestamp") from None


def utc(value):
    return value.isoformat().replace("+00:00", "Z")


def encode(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False, default=scalar).encode()


def scalar(value):
    if isinstance(value, datetime):
        return utc(value.replace(tzinfo=timezone.utc)) if value.tzinfo is None else utc(value)
    if isinstance(value, (date, timedelta, Decimal)):
        return str(value)
    return "[unsupported value type]"


def digest(value):
    return hashlib.sha256(value).hexdigest()


def private_bytes(path, max_bytes):
    path = Path(path)
    require(path.is_absolute() and path.resolve() == path, "Use canonical private evidence file paths")
    metadata = path.lstat()
    parent = path.parent.stat()
    require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1 and metadata.st_uid == os.getuid()
            and not metadata.st_mode & 0o077 and parent.st_uid == os.getuid() and not parent.st_mode & 0o077,
            "Evidence files and their containing directory must be private and operator-owned")
    with path.open("rb") as handle:
        data = handle.read(max_bytes + 1)
    require(len(data) <= max_bytes, "Private evidence file exceeds its byte limit")
    return data


def validate_scope(scope):
    fields(scope, ("environment", "provider", "kinds", "profile", "profile_sha256", "credential_sha256",
                   "python", "python_sha256"), ("max_rows", "max_window_days", "max_bytes_billed"))
    provider = scope["provider"]
    kinds = scope["kinds"]
    require(scope["environment"] == "test" and isinstance(provider, str) and provider in KINDS,
            "Evidence authority must name a supported TEST provider")
    require(isinstance(kinds, list) and kinds and all(isinstance(k, str) and k in KINDS[provider] for k in kinds)
            and len(kinds) == len(set(kinds)), "Select specific supported evidence query types")
    for name in ("profile_sha256", "credential_sha256", "python_sha256"):
        require(matches(scope[name], r"[0-9a-f]{64}"), "Pin the profile, credential and interpreter SHA-256")
    for name in ("profile", "python"):
        require(isinstance(scope[name], str) and Path(scope[name]).is_absolute(),
                "Select absolute, operator-installed evidence paths")
    require(natural(scope.get("max_rows", 100), 1, 250), "Evidence row cap must be within 1–250")
    require(natural(scope.get("max_window_days", 14), 1, 93), "Evidence window cap must be within 1–93 days")
    if provider == "google":
        require(len({"run" if kind.startswith("run_") else kind for kind in kinds}) == 1,
                "Select a separate evidence operation for each Google Cloud resource")
    if provider == "cloudflare":
        require(len({kind.split("_")[0] for kind in kinds}) == 1,
                "Select a separate evidence operation for each Cloudflare resource")
    if "billing" in kinds:
        require(natural(scope.get("max_bytes_billed"), 10_485_760, 10_737_418_240),
                "Billing requires an explicit maximum bytes billed between 10 MiB and 10 GiB")
    else:
        require("max_bytes_billed" not in scope, "Only billing queries can have a bytes billed budget")


def load_binding(scope, *, check_path=None):
    path = Path(scope["profile"])
    if check_path is not None:
        check_path(path)
    raw = private_bytes(path, 32_768)
    require(digest(raw) == scope["profile_sha256"], "Evidence profile has changed since review")
    profile = json.loads(raw)
    require(isinstance(profile, dict) and profile.get("provider") == scope["provider"],
            "Evidence profile does not match the reviewed provider")
    key = profile.get("credential")
    require(isinstance(key, str) and Path(key).is_absolute(), "Use an absolute private evidence credential path")
    if check_path is not None:
        check_path(Path(key))
    credential = private_bytes(key, 32_768)
    require(digest(credential) == scope["credential_sha256"], "Evidence credential has changed since review")
    return profile, credential


def validate_query(q, scope):
    require(isinstance(q, dict) and isinstance(q.get("kind"), str) and q["kind"] in scope["kinds"],
            "Select a query type authorised for this evidence operation")
    kind = q["kind"]
    required, optional = {"kind"}, {"limit"}
    if kind in WINDOWED:
        required.update(("start", "end"))
    if kind in {"sql", "database_plan"}:
        required.add("sql")
        optional.update(("start", "end"))
        if kind == "sql":
            optional.add("offset")
        require(("start" in q) == ("end" in q), "Supply both declared SQL window timestamps or neither")
        require(isinstance(q.get("sql"), str) and 1 <= len(q["sql"]) <= 6000,
                "Supply one bounded PostgreSQL SELECT")
        require(natural(q.get("offset", 0), 0, 10_000), "SQL result offset is outside the allowed range")
    if kind == "run_metadata":
        optional.add("revision")
    if kind == "run_logs":
        optional.update(("revision", "severity", "log_type", "cursor"))
        require(q.get("severity", "DEFAULT") in ("DEFAULT", "INFO", "NOTICE", "WARNING", "ERROR", "CRITICAL"),
                "Unknown Cloud Logging severity")
        require(q.get("log_type", "all") in ("all", "request", "system"), "Unknown Cloud Logging stream")
    if kind.endswith("_metrics") and kind != "worker_metrics":
        required.add("metric")
        optional.update(("aggregation", "alignment_seconds", "cursor"))
        if kind == "run_metrics":
            optional.update(("revision", "response_class"))
            require("response_class" not in q or (q.get("metric") in ("request_count", "request_latency")
                    and q["response_class"] in ("1xx", "2xx", "3xx", "4xx", "5xx")), "Unknown response class")
        metric_map = RUN_METRICS if kind == "run_metrics" else PUBSUB_METRICS
        metric = q.get("metric")
        require(isinstance(metric, str) and metric in metric_map, "Unknown metric")
        aligners = metric_map[metric][1].split()
        require(q.get("aggregation", aligners[0]) in aligners, "Aggregation is unavailable for this metric")
        require(natural(q.get("alignment_seconds", 3600), 60, 86400), "Use a 60–86400 second alignment")
    if kind in {"billing", "local_billing"}:
        optional.update(("group_by", "service", "sku", "source", "resource_name"))
        require(q.get("group_by", "service") in ("service", "sku", "day", "resource"), "Unknown billing grouping")
        require(q.get("source", "standard") in ("standard", "detailed"), "Select Standard or Detailed")
        if q.get("group_by") == "resource" or "resource_name" in q:
            require(q.get("source") == "detailed", "Resource attribution requires Detailed")
            require("resource_name" not in q or matches(q["resource_name"], r"[A-Za-z0-9_./:-]{1,512}"),
                    "Use an exact Detailed resource name")
        if kind == "local_billing":
            optional.add("project")
        for key in ("service", "sku", "project"):
            require(key not in q or matches(q[key], NAME), "Use exact project, billing service or SKU IDs")
    if kind in {"worker_logs", "worker_metrics"}:
        optional.update(("outcome", "trigger"))
        require("outcome" not in q or matches(q["outcome"], NAME), "Use an exact Worker outcome")
        require(q.get("trigger", "all") in ("all", "scheduled", "fetch", "queue", "alarm"),
                "Unknown Worker invocation trigger")
    if kind == "r2_objects":
        optional.update(("prefix", "cursor"))
        prefix = q.get("prefix", "")
        require(isinstance(prefix, str) and len(prefix) <= 512 and all(c.isprintable() for c in prefix),
                "Invalid R2 object prefix")
    fields(q, required, optional)
    require("revision" not in q or matches(q["revision"], NAME), "Use an exact revision name")
    require("cursor" not in q or matches(q["cursor"], r"[A-Za-z0-9_./+=:-]{1,4096}"),
            "Invalid provider page cursor")
    require(natural(q.get("limit", min(50, scope.get("max_rows", 100))), 1, scope.get("max_rows", 100)),
            "Requested rows exceed the authorised cap")
    if "start" in q or kind in WINDOWED:
        start, end = parse_time(q["start"]), parse_time(q["end"])
        now = datetime.now(timezone.utc)
        maximum = scope.get("max_window_days", 14)
        if kind in {"billing", "local_billing"}:
            first, last = billing_window_dates(q)
            require(0 < (last - first).days <= maximum and end <= now,
                    "Billing window exceeds the authorised Pacific days or ends in the future")
        else:
            require(timedelta(0) < end - start <= timedelta(days=maximum) and end <= now + timedelta(minutes=2),
                    "Query window exceeds the authorised duration or ends in the future")


def billing_window_dates(q):
    try:
        bounds = tuple(parse_time(q[key]).astimezone(PACIFIC) for key in ("start", "end"))
    except OverflowError:
        raise EvidenceError("Invalid Pacific billing bounds") from None
    require(all(bound.time() == time.min for bound in bounds),
            "Billing windows must use exact Pacific midnights expressed in UTC")
    return tuple(bound.date() for bound in bounds)


def billing_evidence_metadata(q):
    return {**PROVENANCE, "start": q["start"], "end": q["end"]}


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        raise EvidenceError("Provider redirect refused")


class HTTP:
    def __init__(self, token, timeout):
        self.token = token
        self.timeout = timeout
        self.opener = request.build_opener(request.ProxyHandler({}), NoRedirect())

    def read(self, url, params=None, body=None, form=None, headers=None):
        if params:
            url += "?" + parse.urlencode(params)
        headers = {"Accept": "application/json", **(headers or {})}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        if body is not None:
            headers["Content-Type"] = "application/json"
        data = None if body is None else encode(body)
        if form is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            data = parse.urlencode(form).encode()
        req = request.Request(url, data=data, headers=headers)
        try:
            with self.opener.open(req, timeout=self.timeout) as response:
                raw = response.read(2_000_001)
        except error.HTTPError as exc:
            # Error bodies may echo bindings or queries. Keep only the status.
            exc.close()
            raise EvidenceError(f"Provider returned HTTP {exc.code}") from None
        require(len(raw) <= 2_000_000, "Provider response too large. Narrow the window or page size")
        return json.loads(raw)


def pick(value, names):
    return {name: value[name] for name in names.split() if name in value}


def provider_path(*parts):
    return "/".join(parse.quote(part, safe="") for part in parts)


# Only qualified, reviewed relations and built-in operators/functions are usable.
# The server transaction and privileges are separate controls.
PG_NODES = set("""
    SelectStmt ResTarget ColumnRef A_Star A_Const String Integer Float Boolean List
    RangeVar Alias JoinExpr RangeSubselect A_Expr BoolExpr NullTest BooleanTest
    SortBy FuncCall TypeCast TypeName CaseExpr CaseWhen CoalesceExpr NullIfExpr
    SQLValueFunction WithClause CommonTableExpr SubLink GroupingSet WindowDef
""".split())
PG_FUNCTIONS = set("""
    count sum avg min max stddev stddev_pop stddev_samp variance var_pop var_samp
    percentile_cont percentile_disc corr regr_slope date_trunc date_bin date_part
    extract to_char round trunc abs ceil floor lower upper length nullif
    row_number rank dense_rank lag lead first_value last_value
    json_extract_path_text jsonb_extract_path_text json_array_length jsonb_array_length
""".split())
PG_OPERATORS = {"=", "<>", "!=", ">", "<", ">=", "<=", "+", "-", "*", "/", "%", "~~", "!~~",
                "~~*", "!~~*", "->", "->>", "#>", "#>>", "||", "BETWEEN", "NOT BETWEEN"}
PG_TYPES = set("""
    bool int2 int4 int8 numeric float4 float8 text varchar date time timestamp timestamptz interval
    json jsonb uuid
""".split())


def postgres_select(sql, relations):
    from pglast import parser, parse_sql
    from pglast.stream import RawStream

    try:
        nodes = json.loads(parser.parse_sql_json(sql))["stmts"]
        require(len(nodes) == 1 and "SelectStmt" in nodes[0]["stmt"], "Use exactly one PostgreSQL SELECT")
    except parser.ParseError:
        raise EvidenceError("PostgreSQL query could not be parsed as a SELECT") from None

    def walk(value, ctes=frozenset()):
        if isinstance(value, list):
            for item in value:
                walk(item, ctes)
            return
        if not isinstance(value, dict):
            return
        for key, node in value.items():
            if not key[0].isupper():
                walk(node, ctes)
                continue
            require(key in PG_NODES, "SQL construct is outside the approved SELECT dialect")
            if key == "SelectStmt":
                clause = node.get("withClause", {})
                require(not node.get("intoClause") and not node.get("lockingClause"),
                        "SELECT INTO and locking queries are unavailable")
                require(not clause.get("recursive"), "Recursive queries are unavailable")
                visible = set(ctes)
                for entry in clause.get("ctes", []):
                    cte = entry["CommonTableExpr"]
                    walk(cte["ctequery"], frozenset(visible))
                    visible.add(cte["ctename"])
                walk({k: v for k, v in node.items() if k != "withClause"}, frozenset(visible))
                continue
            if key == "RangeVar":
                schema, relation = node.get("schemaname"), node["relname"]
                require(not node.get("catalogname") and (
                    schema is None and relation in ctes or f"{schema}.{relation}" in relations),
                    "Relations must be schema-qualified and explicitly approved")
            elif key == "FuncCall":
                parts = [part["String"]["sval"] for part in node["funcname"]]
                require(parts[-1] in PG_FUNCTIONS and parts[:-1] in ([], ["pg_catalog"]),
                        "Only reviewed PostgreSQL built-in functions are available")
            elif key == "A_Expr":
                parts = [part["String"]["sval"] for part in node.get("name", [])]
                require(len(parts) <= 1 and all(part in PG_OPERATORS for part in parts),
                        "SQL operator is outside the approved SELECT dialect")
            elif key == "TypeName":
                parts = [part["String"]["sval"] for part in node["names"]]
                require(parts[-1] in PG_TYPES and parts[:-1] in ([], ["pg_catalog"]),
                        "SQL cast type is outside the approved SELECT dialect")
            walk(node, ctes)

    walk(nodes[0]["stmt"])
    return RawStream()(parse_sql(sql)[0].stmt)


ROLE_CHECK = """
SELECT current_user, current_setting('transaction_read_only') = 'on',
       NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls),
       NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid),
       NOT pg_catalog.has_database_privilege(current_database(), 'CREATE,TEMP'),
       NOT EXISTS (
         SELECT FROM pg_catalog.pg_namespace n
         WHERE pg_catalog.has_schema_privilege(n.oid, 'CREATE')
            OR (n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                AND n.nspname <> ALL(%s)
                AND pg_catalog.has_schema_privilege(n.oid, 'USAGE'))
       ),
       NOT EXISTS (
         SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
           AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           AND ((c.relkind IN ('r', 'p', 'v', 'm', 'f')
                 AND (pg_catalog.has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')
                      OR pg_catalog.has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
                      OR (pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
                          AND (n.nspname || '.' || c.relname <> ALL(%s) OR c.relkind = 'f'
                               OR (c.relkind = 'v' AND NOT COALESCE(
                                   'security_invoker=true' = ANY(c.reloptions), false))))))
                OR (c.relkind = 'S' AND pg_catalog.has_sequence_privilege(c.oid, 'USAGE,UPDATE')))
       ),
       NOT EXISTS (
         SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         WHERE n.nspname = ANY(%s) AND c.relkind IN ('r', 'p', 'v', 'm')
           AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid <> 0
           AND t.typnamespace <> 'pg_catalog'::regnamespace
           AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')
       ),
       NOT EXISTS (
         SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
       ),
       NOT EXISTS (
         SELECT FROM pg_catalog.pg_shdepend
         WHERE refclassid = 'pg_catalog.pg_authid'::regclass AND refobjid = r.oid AND deptype = 'o'
       )
FROM pg_catalog.pg_roles r WHERE rolname = current_user
"""
PG_METADATA = """
SELECT n.nspname AS schema, c.relname AS relation, c.relkind AS kind,
       (SELECT json_agg(json_build_object('name', a.attname, 'type',
                                         format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(c.oid, a.attnum, 'SELECT')) AS columns,
       (SELECT json_agg(ci.relname ORDER BY ci.relname)
        FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid WHERE i.indrelid = c.oid) AS indexes,
       s.seq_scan, s.idx_scan, s.n_live_tup, s.n_dead_tup, s.last_analyze, s.last_autoanalyze
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE n.nspname || '.' || c.relname = ANY(%s)
  AND has_any_column_privilege(c.oid, 'SELECT')
ORDER BY n.nspname, c.relname LIMIT %s
"""


def distinct_fields(pairs):
    columns = dict(pairs)
    require(len(columns) == len(pairs), "Use unique column aliases in the PostgreSQL result")
    return columns


def postgres(profile, credential, q, limit, seconds):
    import psycopg

    fields(profile, ("provider", "credential", "host", "port", "database", "user", "role",
                     "relations", "root_cert", "root_cert_sha256"))
    for field in ("host", "database", "user", "role"):
        require(matches(profile[field], NAME), "Invalid private PostgreSQL connection binding")
    require(natural(profile["port"], 1, 65535), "Invalid private PostgreSQL port")
    relations = profile["relations"]
    require(isinstance(relations, list) and 0 < len(relations) <= 200
            and all(matches(item, IDENTIFIER + r"\." + IDENTIFIER) and
                    item.split(".")[0] not in {"pg_catalog", "auth", "vault", "storage", "extensions",
                                              "information_schema", "net", "cron"} for item in relations),
            "Review and list permitted PostgreSQL evidence relations")
    root = profile["root_cert"]
    require(Path(root).parent == Path(profile["credential"]).parent
            and digest(private_bytes(root, 64_000)) == profile["root_cert_sha256"],
            "PostgreSQL TLS root does not match the reviewed private certificate")
    sql = postgres_select(q["sql"], set(relations)) if "sql" in q else None
    statement_ms = max(500, (seconds - 4) * 1000)
    options = (f"-c default_transaction_read_only=on -c statement_timeout={statement_ms} "
               "-c lock_timeout=750 -c idle_in_transaction_session_timeout=4000 "
               "-c search_path=pg_catalog -c work_mem=4096 -c jit=off")
    with psycopg.connect(host=profile["host"], port=profile["port"], dbname=profile["database"],
                         user=profile["user"], password=credential.decode().removesuffix("\n"), sslmode="verify-full", gssencmode="disable",
                         sslrootcert=root, connect_timeout=min(5, max(2, seconds // 3)), options=options,
                         application_name="uk_aq_overnight_evidence", autocommit=True) as conn:
        conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        try:
            schemas = sorted({item.split(".")[0] for item in relations})
            check = conn.execute(ROLE_CHECK, (schemas, relations, schemas)).fetchone()
            require(check and check[0] == profile["role"] and all(check[1:]),
                    "PostgreSQL role failed the restricted read-only privilege check")
            offset = q.get("offset", 0)
            if q["kind"] == "database_plan":
                cursor = conn.execute("EXPLAIN (FORMAT JSON, COSTS TRUE) " + sql)
                rows = cursor.fetchall()
                columns = [column.name for column in cursor.description]
            elif sql:
                # RawServerCursor uses native parameters. User SQL was parsed as one
                # SELECT, deparsed and then placed within the server-side cursor.
                with psycopg.RawServerCursor(conn, "evidence") as cursor:
                    cursor.execute(f"""
                        SELECT CASE WHEN octet_length(item) <= 12000 THEN item END
                        FROM (SELECT row_to_json(evidence_row)::text AS item
                              FROM ({sql}) AS evidence_row
                              LIMIT {limit + 1} OFFSET {offset}) AS evidence_page
                    """)
                    raw = cursor.fetchmany(limit + 1)
                    require(all(item is not None for item, in raw),
                            "PostgreSQL row exceeds the response budget. Select fewer columns")
                    rows = [json.loads(item, parse_float=Decimal, object_pairs_hook=distinct_fields)
                            for item, in raw]
                    columns = list(rows[0]) if rows else []
            else:
                cursor = conn.execute(PG_METADATA, (relations, limit + 1))
                rows = cursor.fetchall()
                columns = [column.name for column in cursor.description]
        finally:
            conn.rollback()
    data = {"columns": columns, "rows": rows[:limit], "more": len(rows) > limit}
    if more := len(rows) > limit:
        if sql and offset + limit <= 10_000:
            data["next_offset"] = offset + limit
    notes = ["The SQL window is caller-declared. SQL predicates determine coverage."] if "start" in q else []
    if more:
        notes.append("Use a deterministic ORDER BY for additional SQL pages, or narrow and aggregate the query.")
    return data, notes


def google_token(credential, identity, seconds, billing_query):
    from google.auth import crypt, jwt

    info = json.loads(credential)
    require(matches(identity, r"[a-z0-9_.-]+@[a-z0-9.-]+\.gserviceaccount\.com"),
            "Provide the reviewed Google runtime service account")
    token_url = "https://oauth2.googleapis.com/token"
    scope = "https://www.googleapis.com/auth/"
    scope += "bigquery" if billing_query else "cloud-platform"
    oauth = HTTP(None, seconds)
    if info.get("type") == "impersonated_service_account":
        endpoint = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + identity + ":generateAccessToken"
        source = info["source_credentials"]
        require(not info.get("delegates") and source.get("type") == "authorized_user" and
                parse.unquote(info["service_account_impersonation_url"]) == endpoint,
                "Google impersonation must match the exact reviewed service account")
        form = {key: source[key] for key in ("client_id", "client_secret", "refresh_token")}
        form["grant_type"] = "refresh_token"
        token = oauth.read(token_url, form=form)["access_token"]
        return HTTP(token, seconds).read(endpoint, body={"scope": [scope], "lifetime": "300s"})["accessToken"]

    require(info.get("type") == "service_account" and info.get("token_uri") == token_url
            and info.get("client_email") == identity,
            "Google credential does not match the reviewed service account or OAuth endpoint")
    now = int(datetime.now(timezone.utc).timestamp())
    assertion = jwt.encode(crypt.RSASigner.from_service_account_info(info),
                           {"iss": identity, "aud": token_url, "iat": now, "exp": now + 300, "scope": scope})
    response = oauth.read(token_url, form={
        "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion.decode()})
    return response["access_token"]


def google(profile, credential, q, limit, seconds, max_bytes):
    fields(profile, ("provider", "credential", "project", "identity"),
           ("region", "service", "subscription", "project_number", "log_view", "diagnostic_fields",
            "billing_view", "billing_source", "billing_job_project", "billing_location", "billing_account",
            "billing_reconciled_generation"))
    for key, value in profile.items():
        if key not in {"credential", "identity", "log_view", "diagnostic_fields"}:
            require(matches(value, NAME), "Invalid private Google Cloud resource binding")
    project, kind = profile["project"], q["kind"]
    if kind == "billing":
        source = q.get("source", "standard")
        require(source == profile.get("billing_source", "standard"), "Billing source differs from the authorised view")
        require(profile.get("billing_reconciled_generation") == GENERATION,
                "The approved TEST billing generation is unavailable")
        require(matches(profile.get("billing_view"), rf"[a-z0-9-]+\.[A-Za-z0-9_]+\.uk_aq_billing_{source}_pacific_v2"),
                "The evidence profile requires the approved Pacific billing view")
    http = HTTP(google_token(credential, profile["identity"], min(6, seconds), kind == "billing"), min(12, seconds))
    if kind == "billing":
        return bigquery(http, profile, q, limit, seconds, max_bytes)
    if kind in {"run_metadata", "run_logs", "run_metrics"}:
        region, service = profile["region"], profile["service"]
        revision = q.get("revision")
        require(not revision or revision.startswith(service + "-"), "Revision must belong to the authorised service")
        if kind == "run_metadata":
            return cloud_run_metadata(http, project, region, service, revision, profile.get("project_number"))
        labels = {"project_id": project, "location": region, "service_name": service}
        if revision:
            labels["revision_name"] = revision
        if kind == "run_logs":
            return cloud_logging(http, profile, q, limit, labels)
        resource_type, prefix, metric_map = "cloud_run_revision", "run", RUN_METRICS
    else:
        labels = {"project_id": project, "subscription_id": profile["subscription"]}
        resource_type, prefix, metric_map = "pubsub_subscription", "pubsub", PUBSUB_METRICS
    metric, choices = metric_map[q["metric"]]
    aggregation = q.get("aggregation", choices.split()[0])
    alignment = q.get("alignment_seconds", 3600)
    predicates = [f'resource.type = "{resource_type}"', f'metric.type = "{prefix}.googleapis.com/{metric}"',
                  f'project = "{project}"']
    predicates += [f'resource.labels.{name} = "{value}"' for name, value in labels.items()]
    if code := q.get("response_class"):
        predicates.append(f'metric.labels.response_code_class = "{code}"')
    params = {"filter": " AND ".join(predicates), "interval.startTime": q["start"], "interval.endTime": q["end"],
              "aggregation.alignmentPeriod": f"{alignment}s", "aggregation.perSeriesAligner": ALIGNERS[aggregation],
              "view": "FULL", "pageSize": limit}
    if q.get("cursor"):
        params["pageToken"] = q["cursor"]
    answer = http.read(f"https://monitoring.googleapis.com/v3/projects/{project}/timeSeries", params)
    rows = []
    for series in answer.get("timeSeries", []):
        resource = series.get("resource", {})
        require(resource.get("type") == resource_type and all(
            resource.get("labels", {}).get(k) == v for k, v in labels.items()), "Monitoring result outside approved resource")
        for point in series.get("points", []):
            rows.append({**pick(point, "interval value"), "resource": resource["labels"],
                         "metric": pick(series["metric"].get("labels", {}), "response_code response_code_class state delivery_type"), "unit": series.get("unit")})
    require(not answer.get("executionErrors"), "Cloud Monitoring returned partial execution errors")
    return {"rows": rows, "next_cursor": answer.get("nextPageToken"), "aggregation": aggregation,
            "alignment_seconds": alignment}, ["Alignment applies per time series and label set."]


def cloud_run_metadata(http, project, region, service, revision, project_number):
    path = provider_path("projects", project, "locations", region, "services", service)
    base = "https://run.googleapis.com/v2/" + path
    data = http.read(base)
    expected = {path}
    if project_number:
        require(matches(project_number, r"[0-9]{6,20}"), "Invalid reviewed Cloud Run project number")
        expected.add(provider_path("projects", project_number, "locations", region, "services", service))
    require(data.get("name") in expected, "Cloud Run result outside the approved service")
    service_info = pick(data, "name generation observedGeneration reconciling latestReadyRevision latestCreatedRevision")
    service_info["terminal_condition"] = pick(data.get("terminalCondition", {}), "state reason severity")
    service_info["traffic"] = [pick(t, "type revision percent tag") for t in data.get("trafficStatuses", [])]
    service_info["scaling"] = pick(data.get("scaling", {}), "minInstanceCount maxInstanceCount scalingMode")
    selected = revision or data.get("latestReadyRevision", "").rsplit("/", 1)[-1]
    if not selected:
        return {"rows": [service_info]}, ["No ready revision was reported."]
    require(matches(selected, NAME) and selected.startswith(service + "-"), "Unexpected Cloud Run revision identity")
    deployed = http.read(base + "/revisions/" + selected)
    # Revision names are children of the service in the v2 REST API.
    require(deployed.get("name") in {item + "/revisions/" + selected for item in expected}, "Unexpected Cloud Run revision response")
    revision_info = pick(deployed, "name generation createTime updateTime timeout maxInstanceRequestConcurrency")
    revision_info["scaling"] = pick(deployed.get("scaling", {}), "minInstanceCount maxInstanceCount")
    revision_info["containers"] = [
        {**pick(c, "name image"), "resources": pick(c.get("resources", {}), "limits cpuIdle startupCpuBoost")}
        for c in deployed.get("containers", [])]
    return {"rows": [{"service": service_info, "revision": revision_info}], "observed_revision": selected}, [
        "Use observed traffic allocations to identify serving revisions. The latest ready revision is not a traffic guarantee."]


def cloud_logging(http, profile, q, limit, labels):
    project = profile["project"]
    view = profile["log_view"]
    require(matches(view, rf"projects/{re.escape(project)}/locations/{NAME}/buckets/{NAME}/views/{NAME}"),
            "Select a reviewed TEST Cloud Logging view")
    diagnostics = profile.get("diagnostic_fields", [])
    require(isinstance(diagnostics, list) and len(diagnostics) <= 30 and
            all(matches(x, IDENTIFIER) for x in diagnostics), "Invalid structured logging field selection")
    filters = ['resource.type="cloud_run_revision"', f'timestamp >= "{q["start"]}"',
               f'timestamp < "{q["end"]}"', f'severity >= {q.get("severity", "DEFAULT")}']
    filters += [f'resource.labels.{k}="{v}"' for k, v in labels.items()]
    log_types = {"request": "requests", "system": "varlog/system"}
    if q.get("log_type") in log_types:
        filters.append(f'log_id("run.googleapis.com/{log_types[q["log_type"]]}")')
    body = {"resourceNames": [view], "filter": " AND ".join(filters), "orderBy": "timestamp desc", "pageSize": limit}
    if q.get("cursor"):
        body["pageToken"] = q["cursor"]
    result = http.read("https://logging.googleapis.com/v2/entries:list", body=body)
    rows = []
    for entry in result.get("entries", []):
        resource = entry.get("resource", {})
        actual = resource.get("labels", {})
        require(resource.get("type") == "cloud_run_revision" and all(actual.get(k) == v for k, v in labels.items()),
                "Logging returned an entry outside the approved resource")
        payload = entry.get("jsonPayload", {})
        rows.append({**pick(entry, "timestamp severity insertId logName"), "revision": actual.get("revision_name"),
                     "http": pick(entry.get("httpRequest", {}), "status latency requestSize responseSize"),
                     "diagnostics": {k: payload[k] for k in diagnostics
                                     if type(payload.get(k)) in (int, float, bool)}})
    return {"rows": rows, "next_cursor": result.get("nextPageToken")}, [
        "Free-form messages, URLs, headers and arbitrary log payloads are excluded."]


def bigquery(http, profile, q, limit, seconds, max_bytes):
    view = profile["billing_view"]
    require("billing_account" in profile, "Select the TEST billing account in the private profile")
    source = q.get("source", "standard")
    start, end = billing_window_dates(q)
    group = {"day": "usage_date", "service": "service_id", "sku": "sku_id",
             "resource": "resource_name"}[q.get("group_by", "service")]
    params = {"project": ("STRING", profile["project"]), "account": ("STRING", profile["billing_account"]),
              "start": ("DATE", start.isoformat()), "end": ("DATE", end.isoformat()),
              "basis": ("STRING", PROVENANCE["usage_date_basis"]), "generation": ("STRING", GENERATION)}
    filters = ["project_id = @project", "billing_account_id = @account",
               "usage_date >= @start", "usage_date < @end"]
    for key in ("service", "sku"):
        if key in q:
            filters.append(f"{key}_id = @{key}")
            params[key] = ("STRING", q[key])
    if "resource_name" in q:
        filters.append("resource_name = @resource")
        params["resource"] = "STRING", q["resource_name"]
    where = " AND ".join(filters)
    sql = f"""SELECT {group}, currency,
        SUM(IF(usage_date_basis = @basis AND billing_generation = @generation,
               CAST(gross_cost_micros AS BIGNUMERIC), ERROR('Incompatible billing view generation'))) AS gross_cost_micros,
        SUM(CAST(credit_micros AS BIGNUMERIC)) AS credit_micros,
        SUM(CAST(gross_cost_micros AS BIGNUMERIC) + credit_micros) AS net_cost_micros
        FROM `{view}` WHERE {where} GROUP BY 1, 2 ORDER BY 1, 2 LIMIT {limit + 1}"""
    body = {"query": sql, "useLegacySql": False, "parameterMode": "NAMED", "maxResults": limit + 1,
            "maximumBytesBilled": str(max_bytes), "timeoutMs": min(8, seconds - 2) * 1000,
            "jobTimeoutMs": str((seconds - 1) * 1000), "location": profile["billing_location"],
            "queryParameters": [{"name": k, "parameterType": {"type": t}, "parameterValue": {"value": v}}
                                for k, (t, v) in params.items()]}
    result = http.read(f'https://bigquery.googleapis.com/bigquery/v2/projects/{profile["billing_job_project"]}/queries',
                       body=body)
    require(result.get("jobComplete") and not result.get("errors"),
            "Billing job did not return a complete result. Its submitted job may have incurred charges")
    rows = [[cell["v"] for cell in row["f"]] for row in result.get("rows", [])]
    return {"columns": [group, "currency", "gross_cost_micros", "credit_micros", "net_cost_micros"],
            "rows": rows[:limit], "more": len(rows) > limit or bool(result.get("pageToken")),
            "bytes_billed": result.get("totalBytesBilled"), "billing_source": source,
            **billing_evidence_metadata(q)}, [
        "Export charges for the selected TEST project. Late credits or adjustments can change totals.",
        "These totals do not attribute service-level charges to an individual Cloud Run revision."]


BILLING_FILTERS = {"service": "service_id", "sku": "sku_id", "project": "project_id",
                   "resource_name": "resource_name", "resource_global_name": "resource_global_name"}
BILLING_MONEY = ("gross_cost_micros", "credit_micros", "net_cost_micros")
BILLING_WINDOW = "usage_date >= %s AND usage_date < %s"


def billing_reader_config(profile):
    fields(profile, ("provider", "credential", "socket", "database", "user", "account"),
           ("freshness_hours",))
    database, user = profile["database"], profile["user"]
    require(matches(database, IDENTIFIER) and matches(user, IDENTIFIER) and matches(profile["account"], NAME)
            and Path(profile["socket"]).is_absolute() and Path(profile["socket"]).is_socket(),
            "Invalid private local billing reader binding")
    freshness_hours = profile.get("freshness_hours", 48)
    require(natural(freshness_hours, 12, 168), "Local billing freshness must be 12–168 hours")
    return freshness_hours


def billing_filters(profile, q):
    filters = "billing_account_id = %s"
    args = [profile["account"]]
    for key, column in BILLING_FILTERS.items():
        if key in q:
            filters += f" AND {column} = %s"
            args.append(q[key])
    return filters, args


def billing_ready(cur, account):
    cur.execute("SELECT * FROM sync_state")
    ready = {row["source_kind"] for row in cur.fetchall()
             if all(row.get(key) == value for key, value in PROVENANCE.items())
             and row.get("billing_account_id") == account and row.get("reconciled_at")
             and row["watermark_at"] and row["last_success_at"] and row["backfill_cutoff"]
             and row["backfill_next_date"] and row["backfill_last_date"]
             and row["backfill_next_date"] > row["backfill_last_date"]}
    if ready != set(BILLING_TABLES):
        return False
    for table in BILLING_TABLES.values():
        cur.execute(f"SELECT DISTINCT billing_account_id FROM {table} LIMIT 2")
        if {row["billing_account_id"] for row in cur.fetchall()} != {account}:
            return False
    return True


@contextmanager
def billing_snapshot(profile, credential, seconds):
    import pymysql

    freshness_hours = billing_reader_config(profile)
    database = profile["database"]
    with pymysql.connect(unix_socket=profile["socket"], user=profile["user"], database=database,
                         password=credential.decode().removesuffix("\n"), autocommit=True, charset="utf8mb4",
                         cursorclass=pymysql.cursors.DictCursor, connect_timeout=3,
                         read_timeout=min(seconds - 1, 8), write_timeout=min(seconds - 1, 8)) as db, db.cursor() as cur:
        cur.execute("SELECT DATABASE() AS db_name, CURRENT_USER() AS identity, CURRENT_ROLE() AS roles")
        session = cur.fetchone()
        user = profile["user"]
        grantee = f" TO `{user}`@`localhost`"
        required = {f"GRANT SELECT ON `{database}`.`{table}`{grantee}" for table in
                    ("sync_state", "sync_runs", *BILLING_TABLES.values())}
        required.add(f"GRANT USAGE ON *.*{grantee}")
        # Without FOR, SHOW GRANTS includes mandatory roles.
        cur.execute("SHOW GRANTS")
        actual = {next(iter(row.values())) for row in cur.fetchall()}
        require(session == {"db_name": database, "identity": f"{user}@localhost", "roles": "NONE"}
                and actual == required, "MySQL identity lacks the exact read-only billing grants")
        cur.execute("SET SESSION MAX_EXECUTION_TIME = %s", ((seconds - 2) * 1000,))
        cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        cur.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        try:
            require(billing_ready(cur, profile["account"]),
                    "Billing requires reconciled Pacific history for both sources")
            yield cur, freshness_hours
        finally:
            db.rollback()


def billing_metadata(cur, source, account, freshness_hours):
    table = BILLING_TABLES[source]
    cur.execute("""SELECT last_attempt_at, last_success_at, watermark_at, newest_export_time,
                   earliest_usage_date, backfill_last_date, reconciled_at, last_error_code
                   FROM sync_state WHERE source_kind = %s""", (source,))
    state = cur.fetchone()
    cur.execute("""SELECT source_window_end, finished_at FROM sync_runs
                   WHERE source_kind=%s AND mode='incremental' AND status='success'
                   ORDER BY started_at DESC, run_id DESC LIMIT 1""", (source,))
    incremental = cur.fetchone()
    bounds = {}
    for field, order in (("first_day", "ASC"), ("last_day", "DESC")):
        cur.execute(f"SELECT usage_date FROM {table} WHERE billing_account_id=%s "
                    f"ORDER BY usage_date {order} LIMIT 1", (account,))
        row = cur.fetchone()
        bounds[field] = row["usage_date"] if row else None
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    threshold = now - timedelta(hours=freshness_hours)
    current = bool(state and incremental and incremental["finished_at"] and
                   incremental["finished_at"] >= threshold and state["watermark_at"]
                   and state["watermark_at"] >= threshold and not state["last_error_code"])
    return state, {**bounds, "last_incremental": incremental, "freshness_hours": freshness_hours,
                   "source_current": current}


def billing_dates(cur, source, account, start, stop):
    table = BILLING_TABLES[source]
    cur.execute(f"SELECT DISTINCT usage_date FROM {table} WHERE {BILLING_WINDOW} AND billing_account_id=%s",
                (start, stop, account))
    return {row["usage_date"] for row in cur.fetchall()}


def local_billing(profile, credential, q, limit, seconds):
    source = q.get("source", "standard")
    table = BILLING_TABLES[source]
    require(profile["database"] == "uk_aq_gcp_billing_test", "Billing evidence requires the TEST reporting database")
    start, stop = billing_window_dates(q)
    group = {"day": "usage_date", "service": "service_id", "sku": "sku_id",
             "resource": "resource_name"}[q.get("group_by", "service")]
    filters, args = billing_filters(profile, q)
    with billing_snapshot(profile, credential, seconds) as (cur, freshness_hours):
        state, metadata = billing_metadata(cur, source, profile["account"], freshness_hours)
        require(state is not None, "Local billing sync state is unavailable")
        observed = billing_dates(cur, source, profile["account"], start, stop)
        cur.execute(f"""SELECT {group}, currency, SUM(gross_cost_micros) AS gross_cost_micros,
                    SUM(credit_micros) AS credit_micros, SUM(net_cost_micros) AS net_cost_micros
                    FROM {table} WHERE {BILLING_WINDOW} AND {filters} GROUP BY {group}, currency
                    ORDER BY {group}, currency LIMIT %s""", (start, stop, *args, limit + 1))
        rows = cur.fetchall()
    days = {start + timedelta(days=i) for i in range((stop-start).days)}
    current = metadata["source_current"]
    suitable = current and days == observed and stop <= pacific_date(datetime.now(timezone.utc))
    coverage = {**state, **metadata,
                "observed_usage_dates": len(observed), "requested_usage_dates": len(days),
                "dates_without_facts": sorted(days - observed),
                "history_comparison_ready": suitable}
    return {"rows": rows[:limit], "more": len(rows) > limit, "billing_source": source, "coverage": coverage,
            **billing_evidence_metadata(q)}, [
        "Derived from the local collector's committed TEST copy. Google Cloud Billing export is authoritative.",
        "Date coverage applies to the billing account. A project or resource can have fewer billable days.",
        "A date without facts may be a valid empty day or missing data. Later provider corrections remain possible.",
        "Standard and Detailed overlap. Use Detailed for resource attribution and keep unattributed rows separate.",
    ]


def cloudflare(profile, credential, q, limit, seconds):
    fields(profile, ("provider", "credential", "account"), ("worker", "bucket", "jurisdiction"))
    account = profile["account"]
    require(matches(account, r"[a-f0-9]{32}"), "Invalid private Cloudflare account binding")
    token = credential.decode().strip()
    require(matches(token, r"[A-Za-z0-9_-]{20,300}"), "Expected a dedicated Cloudflare API token")
    http = HTTP(token, min(12, seconds))
    account_path = f"https://api.cloudflare.com/client/v4/accounts/{account}"
    kind = q["kind"]
    if kind.startswith("worker_"):
        worker = profile["worker"]
        require(matches(worker, NAME), "Invalid private Worker binding")
        if kind in {"worker_logs", "worker_metrics"}:
            return worker_telemetry(http, account_path, worker, q, limit)
        base = account_path + "/workers/scripts/" + worker
        if kind == "worker_schedules":
            schedules = cloudflare_result(http.read(base + "/schedules"))["schedules"]
            return {"rows": [pick(s, "cron created_on modified_on") for s in schedules]}, [
                "For actual scheduler executions query worker_metrics or worker_logs with trigger scheduled."]
        settings = cloudflare_result(http.read(base + "/script-settings"))
        deployment_response = http.read(base + "/deployments", {"page": 1, "per_page": min(limit, 50)})
        deployments = cloudflare_result(deployment_response)["deployments"]
        rows = [{**pick(item, "id created_on strategy source"),
                 "versions": [pick(v, "version_id percentage") for v in item.get("versions", [])]}
                for item in deployments]
        observability = settings.get("observability") or {}
        config = {**pick(settings, "logpush"),
                  "observability": {**pick(observability, "enabled head_sampling_rate"),
                                    "logs": pick(observability.get("logs") or {},
                                                 "enabled head_sampling_rate invocation_logs persist")}}
        return {"rows": rows, "settings": config, "more": len(rows) >= min(limit, 50)}, [
            "Deployment IDs and traffic allocations are provider observations. Settings omit all binding values."]
    bucket = profile["bucket"]
    require(matches(bucket, r"[a-z0-9][a-z0-9-]{1,62}"), "Invalid private R2 bucket binding")
    if kind in {"r2_operations", "r2_storage"}:
        return r2_analytics(http, account, bucket, q, limit)
    base = account_path + "/r2/buckets/" + bucket
    jurisdiction = profile.get("jurisdiction", "default")
    require(jurisdiction in ("default", "eu", "us", "fedramp", "fedramp-high"), "Invalid private R2 jurisdiction")
    headers = {"cf-r2-jurisdiction": jurisdiction}
    if kind == "r2_bucket":
        row = cloudflare_result(http.read(base, headers=headers))
        require(row.get("name") == bucket, "Unexpected R2 bucket response")
        return {"rows": [pick(row, "name creation_date location jurisdiction storage_class")]}, []
    params = {"per_page": limit, "prefix": q.get("prefix", "")}
    if q.get("cursor"):
        params["cursor"] = q["cursor"]
    result = http.read(base + "/objects", params, headers=headers)
    rows = [pick(row, "key size last_modified etag storage_class") for row in cloudflare_result(result)]
    paging = result.get("result_info", {})
    return {"rows": rows, "next_cursor": paging.get("cursor") if paging.get("is_truncated") else None,
            "more": bool(paging.get("is_truncated"))}, ["Object contents and arbitrary metadata are excluded."]


def cloudflare_result(payload):
    require(payload.get("success") is True and payload.get("result") is not None,
            "Cloudflare API diagnostic unavailable for this token, resource or plan")
    return payload["result"]


def worker_telemetry(http, account_path, worker, q, limit):
    def equals(key, value):
        return {"key": key, "type": "string", "operation": "eq", "value": value}

    metrics = q["kind"] == "worker_metrics"
    filters = [equals("$metadata.service", worker)]
    if q.get("trigger", "all") != "all":
        filters.append(equals("$workers.eventType", q["trigger"]))
    if "outcome" in q:
        filters.append(equals("$workers.outcome", q["outcome"]))
    params = {"filterCombination": "and", "filters": filters}
    if metrics:
        filters.append(equals("$metadata.type", "cf-worker-event"))
        params["calculations"] = [{"alias": "invocations", "operator": "count"}] + [
            {"alias": f"{name}_{agg}_ms", "operator": agg, "key": "$workers." + key, "keyType": "number"}
            for name, key in (("cpu", "cpuTimeMs"), ("wall", "wallTimeMs")) for agg in ("sum", "avg", "p95")]
        params["groupBys"] = [{"value": "$workers.outcome", "type": "string"}]
    req = {"queryId": "uk-aq-overnight-evidence", "dry": True, "ignoreSeries": True,
           "limit": min(limit, 100), "parameters": params, "view": "calculations" if metrics else "events",
           "timeframe": {field: int(parse_time(q[key]).timestamp() * 1000)
                         for field, key in (("from", "start"), ("to", "end"))}}
    result = cloudflare_result(http.read(account_path + "/workers/observability/telemetry/query", body=req))
    notes = ["Workers Logs must already be enabled. Provider retention and sampling limit coverage."]
    if metrics:
        rows = [{"metric": calc["alias"], **pick(row, "value count sampleInterval"),
                 "groups": [pick(g, "key value") for g in row.get("groups", [])]}
                for calc in result.get("calculations", []) for row in calc.get("aggregates", [])]
        return {"rows": rows, "more": len(rows) >= limit}, notes + [
            "The provider can estimate counts and timings from sampled data. These are usage observations before pricing."]
    events = result.get("events", {})
    rows = []
    for item in events.get("events", []):
        metadata = item.get("$metadata", {})
        require(metadata.get("service") == worker, "Cloudflare returned an event outside the approved Worker")
        rows.append({**pick(item, "timestamp"), **pick(metadata, "type level statusCode"),
                     **pick(item.get("$workers", {}), "eventType outcome cpuTimeMs wallTimeMs scriptVersion")})
    return {"rows": rows, "more": bool(events.get("count", 0) > len(rows) or len(rows) >= min(limit, 100))}, notes + [
        "Narrow the time window for more events. Free-form messages and request data are excluded."]


def r2_analytics(http, account, bucket, q, limit):
    operations = q["kind"] == "r2_operations"
    dataset = "r2OperationsAdaptiveGroups" if operations else "r2StorageAdaptiveGroups"
    projection = "sum { requests } dimensions { actionType }" if operations else (
        "max { objectCount uploadCount payloadSize metadataSize } dimensions { datetime }")
    order = "" if operations else "orderBy: [datetime_DESC]"
    query = """query ($account: string!, $start: Time!, $end: Time!, $bucket: string!) {
      viewer { accounts(filter: {accountTag: $account}) {
        DATASET(limit: LIMIT filter: {datetime_geq: $start datetime_leq: $end bucketName: $bucket} ORDER) {
          PROJECTION
        }
      }}
    }""".replace("DATASET", dataset).replace("LIMIT", str(limit)).replace("ORDER", order).replace("PROJECTION", projection)
    variables = {"account": account, "start": q["start"], "end": q["end"], "bucket": bucket}
    result = http.read("https://api.cloudflare.com/client/v4/graphql", body={"query": query, "variables": variables})
    require(not result.get("errors") and len(result.get("data", {}).get("viewer", {}).get("accounts", [])) == 1,
            "Bucket-scoped R2 analytics unavailable for this token, resource or plan")
    rows = result["data"]["viewer"]["accounts"][0][dataset]
    return {"rows": rows, "more": len(rows) >= limit}, [
        "Provider analytics can be sampled. Usage is distinct from attributable invoiced charges."]


def answer(payload):
    scope, q = payload["scope"], payload["query"]
    validate_scope(scope)
    validate_query(q, scope)
    profile, credential = load_binding(scope)
    seconds = payload["budget_seconds"]
    limit = q.get("limit", min(50, scope.get("max_rows", 100)))
    provider = scope["provider"]
    if provider == "supabase":
        data, notes = postgres(profile, credential, q, limit, seconds)
    elif provider == "google":
        data, notes = google(profile, credential, q, limit, seconds, scope.get("max_bytes_billed"))
    elif provider == "local_mysql":
        data, notes = local_billing(profile, credential, q, limit, seconds)
    else:
        data, notes = cloudflare(profile, credential, q, limit, seconds)

    rows = data["rows"]
    if len(rows) > limit:
        data.update(rows=rows[:limit], more=True, next_cursor=None)
    if data.get("next_cursor"):
        data["more"] = True
    encoded = encode(data)
    if provider != "google":
        secret = encode(credential.decode().removesuffix("\n"))[1:-1]
        require(len(secret) >= 12 and secret not in encoded, "Evidence page failed credential screening")
    if len(encoded) > 28_000:
        raise EvidenceError("Evidence page exceeds the response budget. Reduce rows, columns or window")
    return {"status": "confirmed", "data": data, "limitations": notes}


def main():
    payload = json.loads(sys.stdin.buffer.read(WIRE_LIMIT))
    receipt = {"operation_id": payload["operation_id"], "target": payload["target"]}
    try:
        receipt.update(answer(payload))
    except EvidenceError as exc:
        receipt.update(status="rejected", problem=str(exc))
    except ImportError:
        receipt.update(status="rejected", problem="Evidence runtime dependencies are unavailable")
    except (ValueError, KeyError, OSError, TypeError, RuntimeError):
        receipt.update(status="rejected", problem="Evidence configuration or provider response is invalid or unavailable")
    except Exception:
        # SDK/driver diagnostics can echo SQL, connection parameters or provider data.
        receipt.update(status="rejected", problem="Provider read failed or exceeded its query deadline")
    sys.stdout.buffer.write(encode(receipt) + b"\n")


if __name__ == "__main__":
    main()
