"""Private socket reader and collection metadata for the local Billing page."""

from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, time, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from zoneinfo import ZoneInfo

TABLES = {"standard": "daily_costs", "detailed": "resource_daily_costs"}
MONEY = ("gross_cost_micros", "credit_micros", "net_cost_micros")
RESOURCE_FIELDS = ("project_id", "resource_name", "resource_global_name")
FRESHNESS_HOURS = 48


class BillingError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code


def configuration_error():
    return BillingError(503, "BILLING_READER_CONFIG", "Check the private Billing reader configuration.")


def distinct_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


@dataclass
class Reader:
    socket: str
    database: str
    user: str
    account: str
    password: str = field(repr=False)
    resources: dict


def read_configuration():
    try:
        environment = os.environ["UK_AQ_ENV_NAME"].lower()
        path = Path(os.environ["UK_AQ_DASHBOARD_BILLING_READER_CONFIG"])
        if environment not in {"test", "live"} or not path.is_absolute():
            raise ValueError()
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError()
            raw = stream.read(131_073)
        if len(raw) > 131_072:
            raise ValueError()
        data = json.loads(raw, object_pairs_hook=distinct_fields)
        if set(data) != {"socket", "database", "user", "billing_account_id", "password", "resource_identities"}:
            raise ValueError()
        database = f"uk_aq_gcp_billing_{environment}"
        user = f"{database}_dash_ro"
        socket = Path(data["socket"])
        account, password = data["billing_account_id"], data["password"]
        if (
            data["database"] != database or data["user"] != user
            or not socket.is_absolute() or not socket.is_socket()
            or not re.fullmatch(r"[A-Z0-9]{6}(?:-[A-Z0-9]{6}){2}", account)
            or type(password) is not str or not 12 <= len(password) <= 512
        ):
            raise ValueError()
        entries = data["resource_identities"]
        if type(entries) is not list or len(entries) > 128:
            raise ValueError()
        resources = {}
        for entry in entries:
            if set(entry) != set(RESOURCE_FIELDS):
                raise ValueError()
            identity = tuple(entry[field] for field in RESOURCE_FIELDS)
            project, name, global_name = identity
            if (
                not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}", project)
                or not re.fullmatch(r"[A-Za-z0-9_./:@-]{1,512}", name)
                or not re.fullmatch(r"//[A-Za-z0-9_./:@-]{1,510}", global_name)
            ):
                raise ValueError()
            key = hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
            if key in resources:
                raise ValueError()
            resources[key] = identity
        return Reader(str(socket), database, user, account, password, resources)
    except (KeyError, ValueError, TypeError, OSError):
        raise configuration_error() from None


@contextmanager
def billing_snapshot(reader):
    try:
        import pymysql
    except ImportError:
        raise BillingError(503, "BILLING_DRIVER_MISSING", "Install the dashboard MySQL dependency.") from None

    with pymysql.connect(
        unix_socket=reader.socket, database=reader.database, user=reader.user, password=reader.password,
        autocommit=True, charset="utf8mb4", cursorclass=pymysql.cursors.DictCursor,
        connect_timeout=3, read_timeout=7, write_timeout=3,
    ) as db, db.cursor() as cur:
        cur.execute("SELECT DATABASE() AS db_name, CURRENT_USER() AS identity, CURRENT_ROLE() AS roles")
        session = cur.fetchone()
        grantee = f" TO `{reader.user}`@`localhost`"
        expected = {f"GRANT SELECT ON `{reader.database}`.`{table}`{grantee}"
                    for table in (*TABLES.values(), "sync_state", "sync_runs")}
        expected.add(f"GRANT USAGE ON *.*{grantee}")
        # SHOW GRANTS without FOR also includes mandatory roles.
        cur.execute("SHOW GRANTS")
        actual = {next(iter(row.values())) for row in cur.fetchall()}
        if (session != {"db_name": reader.database, "identity": f"{reader.user}@localhost", "roles": "NONE"}
                or actual != expected):
            raise BillingError(503, "BILLING_READER_GRANTS", "Billing requires the exact dedicated read-only MySQL grants.")
        cur.execute("SET SESSION MAX_EXECUTION_TIME = 4500")
        cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        cur.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        try:
            snapshot_at = utc_now()
            observed = {}
            for source, table in TABLES.items():
                cur.execute(f"SELECT DISTINCT billing_account_id FROM {table} LIMIT 2")
                accounts = {row["billing_account_id"] for row in cur.fetchall()}
                if accounts - {reader.account}:
                    raise BillingError(503, "BILLING_ACCOUNT_MISMATCH", "Local billing facts do not match the configured account.")
                observed[source] = bool(accounts)
            yield cur, observed, snapshot_at
        finally:
            db.rollback()


def safe_error(value):
    return value if isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", value) else None


def collection_state(cur, source, verified, now):
    # The metadata tables have no account column. Only expose metadata for
    # sources with locally committed facts that matched the configured account.
    if not verified:
        return {"status": "No account facts available"}
    cur.execute("""SELECT last_attempt_at, last_success_at, watermark_at, newest_export_time,
                          earliest_usage_date, backfill_cutoff, backfill_next_date,
                          backfill_last_date, last_error_code
                   FROM sync_state WHERE source_kind = %s""", (source,))
    state = cur.fetchone()
    if not state:
        return {"status": "No collection state"}
    has_error = bool(state["last_error_code"])
    state["last_error_code"] = safe_error(state["last_error_code"])
    cur.execute("""SELECT finished_at FROM sync_runs
                   WHERE source_kind = %s AND mode = 'incremental' AND status = 'success'
                   ORDER BY started_at DESC, run_id DESC LIMIT 1""", (source,))
    incremental = cur.fetchone()
    threshold = now.replace(tzinfo=None) - timedelta(hours=FRESHNESS_HOURS)
    if has_error:
        status = "Last attempt failed"
    elif state["backfill_next_date"] and state["backfill_last_date"] and (
        state["backfill_next_date"] <= state["backfill_last_date"]
    ):
        status = "Backfill in progress"
    elif not state["last_success_at"]:
        status = "No successful collection recorded"
    elif (incremental and incremental["finished_at"] and incremental["finished_at"] >= threshold
          and state["watermark_at"] and state["watermark_at"] >= threshold):
        status = "Current"
    else:
        status = "Stale or awaiting incremental collection"
    return {
        **state, "status": status, "freshness_hours": FRESHNESS_HOURS,
        "last_incremental_success_at": incremental["finished_at"] if incremental else None,
    }


def recent_runs(cur, source):
    cur.execute("""SELECT mode, started_at, finished_at, status, prior_watermark, resulting_watermark,
                          JSON_LENGTH(affected_dates) AS affected_days, rows_written, files_written,
                          query_bytes_reserved, error_code
                   FROM sync_runs WHERE source_kind = %s
                   ORDER BY started_at DESC, run_id DESC LIMIT 20""", (source,))
    rows = cur.fetchall()
    for row in rows:
        row["error_code"] = safe_error(row["error_code"])
        for key in ("rows_written", "files_written", "query_bytes_reserved"):
            row[key] = str(row[key])
    return rows


def next_schedule(now):
    zone = ZoneInfo("Europe/London")
    local = now.astimezone(zone)
    scheduled = datetime.combine(local.date(), time(13), tzinfo=zone)
    if scheduled <= local:
        scheduled += timedelta(days=1)
    return scheduled.isoformat()


def utc_now():
    return datetime.now(timezone.utc)
