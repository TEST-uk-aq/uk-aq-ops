#!/usr/bin/env python3
"""Rolling local MySQL copies for small dashboard operational/history datasets."""
from __future__ import annotations

import hashlib
import calendar
import json
from collections import Counter
import uk_aq_dashboard_r2_billing as r2_billing
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple

RETENTION_DAYS = 30
DAILY_TASK_OVERLAP = timedelta(minutes=10)
# Include the Dashboard's 15-minute upload interval plus sync and transfer lag.
EGRESS_OVERLAP = timedelta(minutes=25)
EGRESS_MINUTE_DATASET = "service_egress_metrics_minute"
EGRESS_RECENT_DATASET = "service_egress_metrics_daily"
EGRESS_MINUTE_SECONDS = 5 * 60
EGRESS_RECENT_SECONDS = 60 * 60
EGRESS_HISTORY_SECONDS = 24 * 60 * 60
EGRESS_HYDRATION_SECONDS = 5 * 60
EGRESS_HYDRATION_RETRY_SECONDS = 60 * 60
EGRESS_HISTORY_WINDOW_DAYS = 28
EGRESS_RECENT_DAYS = 3
EGRESS_VERIFIED_STATES = {"verified", "finalized"}
SIZE_OVERLAP = timedelta(hours=2)
INGEST_OVERLAP = timedelta(minutes=10)
SIZE_SYNC_SECONDS = 60 * 60

DAILY_TASK_SELECT = (
    "run_id,task_key,task_name,platform,source,scheduled_for_date,scheduled_time_utc,"
    "scheduled_at_utc,attempt,raw_status,started_at,finished_at,failed_at,updated_at,"
    "duration_seconds,summary,error_message,log_url,effective_status,scheduled_or_started_at,"
    "finished_or_failed_at,is_failed,is_overdue,is_not_started,task_day_rank"
)

INGEST_RUN_SELECT = (
    "id,connector_id,connector_code,run_started_at,run_ended_at,run_status,run_message,"
    "last_observed_at,stations_updated,observations_upserted,timeseries_updated,series_polled,"
    "response_status,response_payload,created_at"
)

EGRESS_SELECT = (
    "bucket_minute,env_name,project_ref,service_name,source_type,source_name,route_name,query_name,"
    "window_label,status,request_count,response_rows,response_bytes_est,upstream_bytes_est,"
    "duration_ms,error_count,notes"
)
EGRESS_DIMENSIONS = "env_name,project_ref,service_name,source_type,source_name,route_name,query_name,window_label,status"
EGRESS_ORDER = ",".join(f"{field}.asc" for field in EGRESS_DIMENSIONS.split(","))
EGRESS_STATUS_VIEW = "uk_aq_service_egress_daily_status"
EGRESS_STATUS_FIELDS = ("day_utc", "state", "source_rows", "aggregate_rows", "deleted_minute_rows",
                        "late_direct_rows", "verified_at", "updated_at", "last_error")
EGRESS_DAILY_COUNTERS = ("request_count", "response_rows", "response_bytes_est", "upstream_bytes_est",
                         "cache_hit_count", "cache_miss_count", "objects_written_count", "objects_written_bytes",
                         "duration_ms", "error_count")

DB_SIZE_SELECT = "bucket_hour,database_label,database_name,size_bytes,oldest_observed_at,recorded_at"
SCHEMA_SIZE_SELECT = "bucket_hour,database_label,schema_name,size_bytes,oldest_observed_at,recorded_at"


def _cache_module():
    import uk_aq_dashboard_cache as cache
    return cache


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _parse_ts(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return _naive_utc(value)
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return _naive_utc(parsed)


def _iso(value: Any) -> Any:
    if isinstance(value, datetime):
        value = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
        return value.isoformat().replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    return value


def _int(value: Any) -> Optional[int]:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _bool(value: Any) -> Optional[bool]:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in {"true", "1", "yes", "y", "on"}:
        return True
    if text in {"false", "0", "no", "n", "off"}:
        return False
    return None


def _json(value: Any) -> Optional[str]:
    if value is None:
        return None
    return json.dumps(value, allow_nan=False, separators=(",", ":"))


def _decode_json(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (dict, list, int, float, bool)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return value


def _compact_run_identity(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, dict):
        return None
    compact = {
        key: value.get(key)
        for key in ("task_key", "run_id", "platform_run_id", "started_at", "status")
        if value.get(key) is not None
    }
    return compact or None


def _compact_integrity_backup_readiness(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    writer_runs = [
        item for item in list(value.get("writer_runs") or [])
        if isinstance(item, dict)
    ]
    compact = {
        key: value.get(key)
        for key in (
            "backup_gate_checked",
            "backup_ready",
            "blocked_reason",
            "allow_stale_dropbox",
            "backup_run_id",
            "backup_started_at",
            "backup_finished_at",
            "latest_writer_finished_at",
        )
        if key in value
    }
    compact["writer_run_count"] = (
        _int(value.get("writer_run_count"))
        if "writer_run_count" in value else len(writer_runs)
    )
    ignored = list(value.get("concurrent_writer_runs_ignored") or [])
    compact["concurrent_writer_runs_ignored_count"] = (
        _int(value.get("concurrent_writer_runs_ignored_count"))
        if "concurrent_writer_runs_ignored_count" in value else len(ignored)
    )
    running_backup = _compact_run_identity(
        value.get("running_backup") or value.get("running_backup_run")
    )
    if running_backup:
        compact["running_backup"] = running_backup
    supplied_running = list(value.get("running_writer_runs") or [])
    running_writers = [
        identity for identity in (
            _compact_run_identity(item) for item in supplied_running
        ) if identity
    ]
    if not running_writers:
        for writer in writer_runs:
            if not bool(writer.get("is_running")):
                continue
            identity = _compact_run_identity(writer.get("running_run")) or {}
            running_writers.append({
                "task_key": writer.get("task_key"),
                **identity,
            })
    if running_writers:
        compact["running_writer_runs"] = running_writers
    return compact


def _compact_daily_task_summary(task_key: str, value: Any) -> Any:
    """Keep the existing Integrity-only diagnostic compaction."""
    if task_key != "ops.history_integrity" or not isinstance(value, dict):
        return value
    compact = dict(value)
    if "backup_readiness" in compact:
        compact["backup_readiness"] = _compact_integrity_backup_readiness(
            compact.get("backup_readiness")
        )
    return compact


# MySQL TEXT permits 65,535 bytes (not characters). Keep the authoritative
# ObsAQIDB JSON untouched; store a readable first-part preview only if the
# derived local copy cannot fit.
DAILY_TASK_SUMMARY_TEXT_MAX_BYTES = 65_535


def _local_daily_task_summary_json(task_key: str, value: Any) -> Optional[str]:
    compact = _compact_daily_task_summary(task_key, value)
    original = _json(compact)
    if original is None:
        return None
    original_bytes = len(original.encode("utf-8"))
    if original_bytes <= DAILY_TASK_SUMMARY_TEXT_MAX_BYTES:
        return original

    preview = json.dumps(compact, ensure_ascii=False, indent=2, allow_nan=False)
    envelope = {
        "_local_cache_truncated": True,
        "_original_bytes": original_bytes,
        "_note": "Local MySQL summary preview only; full source remains in ObsAQIDB.",
        "_preview": "",
    }
    low, high = 0, len(preview)
    best = None
    while low <= high:
        mid = (low + high) // 2
        envelope["_preview"] = preview[:mid]
        encoded = _json(envelope)
        if len(encoded.encode("utf-8")) <= DAILY_TASK_SUMMARY_TEXT_MAX_BYTES:
            best = encoded
            low = mid + 1
        else:
            high = mid - 1
    if best is None:
        raise ValueError("Unable to bound local daily-task summary")
    return best


def _retention_start(now: Optional[datetime] = None) -> datetime:
    current = now or _utcnow()
    return current - timedelta(days=RETENTION_DAYS)


def _task_cutoff_day(now: Optional[datetime] = None) -> date:
    current = (now or _utcnow()).date()
    return current - timedelta(days=RETENTION_DAYS - 1)


def _read_state(cursor, dataset):
    cursor.execute("SELECT * FROM dashboard_sync_state WHERE dataset=%s", (dataset,))
    return cursor.fetchone() or {}


def _state(dataset: str, role: str = "writer") -> Dict[str, Any]:
    cache = _cache_module()
    with cache.connect(role) as connection:
        with connection.cursor() as cursor:
            return _read_state(cursor, dataset)


def _state_success(
    cursor,
    dataset: str,
    *,
    watermark_at: Optional[datetime],
    source_window_start: Optional[datetime],
    source_window_end: Optional[datetime],
    source_row_count: int,
    full_reconcile_day: Optional[date] = None,
) -> datetime:
    now = _naive_utc(_utcnow())
    cursor.execute(
        """
        INSERT INTO dashboard_sync_state
            (dataset,last_attempt_at,last_success_at,watermark_at,source_window_start,source_window_end,
             last_full_reconcile_day,last_full_reconcile_at,source_row_count,last_error_code)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,NULL)
        ON DUPLICATE KEY UPDATE
            last_attempt_at=VALUES(last_attempt_at),
            last_success_at=VALUES(last_success_at),
            watermark_at=COALESCE(VALUES(watermark_at),watermark_at),
            source_window_start=VALUES(source_window_start),
            source_window_end=VALUES(source_window_end),
            last_full_reconcile_day=COALESCE(VALUES(last_full_reconcile_day),last_full_reconcile_day),
            last_full_reconcile_at=CASE WHEN VALUES(last_full_reconcile_day) IS NULL
                THEN last_full_reconcile_at ELSE VALUES(last_full_reconcile_at) END,
            source_row_count=VALUES(source_row_count),
            last_error_code=NULL
        """,
        (
            dataset,
            now,
            now,
            watermark_at,
            source_window_start,
            source_window_end,
            full_reconcile_day,
            now if full_reconcile_day else None,
            max(0, int(source_row_count)),
        ),
    )
    return now


def record_sync_failure(dataset: str, code: str = "refresh_failed") -> datetime:
    cache = _cache_module()
    now = _naive_utc(_utcnow())
    with cache.connect("writer") as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO dashboard_sync_state (dataset,last_attempt_at,last_error_code)
                VALUES (%s,%s,%s)
                ON DUPLICATE KEY UPDATE last_attempt_at=VALUES(last_attempt_at),last_error_code=VALUES(last_error_code)
                """,
                (dataset, now, code[:64]),
            )
        connection.commit()
    return now


def _source_base(core, url: str) -> str:
    return core._ensure_allowed_base_url(url.rstrip("/") + "/rest/v1")


def _fetch_daily_task_rows(core, *, from_day: Optional[date] = None, day: Optional[date] = None,
                           updated_since: Optional[datetime] = None) -> List[Dict[str, Any]]:
    if not core.OBS_AQIDB_SUPABASE_URL or not core.OBS_AQIDB_SECRET_KEY:
        raise RuntimeError("ObsAQIDB daily-task source is not configured")
    base = _source_base(core, core.OBS_AQIDB_SUPABASE_URL)
    headers = core._postgrest_headers(core.OBS_AQIDB_SECRET_KEY, schema=core.OPS_SCHEMA)
    params: Dict[str, str] = {"select": DAILY_TASK_SELECT, "order": "updated_at.asc.nullsfirst,run_id.asc"}
    if day is not None:
        params["scheduled_for_date"] = f"eq.{day.isoformat()}"
    elif from_day is not None:
        params["scheduled_for_date"] = f"gte.{from_day.isoformat()}"
    if updated_since is not None:
        params["updated_at"] = f"gte.{core._to_postgrest_ts(updated_since.replace(tzinfo=timezone.utc))}"
    return core._fetch_all(base, headers, "daily_task_runs_dashboard", params, limit=1000)


def _upsert_daily_task(cursor, row: Dict[str, Any]) -> bool:
    run_id = str(row.get("run_id") or "").strip()
    task_key = str(row.get("task_key") or "").strip()
    day_text = str(row.get("scheduled_for_date") or "").strip()
    if not run_id or not task_key or not day_text:
        return False
    try:
        scheduled_day = date.fromisoformat(day_text[:10])
    except ValueError:
        return False
    local_summary_json = _local_daily_task_summary_json(task_key, row.get("summary"))
    cursor.execute(
        """
        INSERT INTO daily_task_runs
            (run_id,task_key,task_name,platform,source,scheduled_for_date,scheduled_time_utc,
             scheduled_at_utc,attempt,raw_status,started_at,finished_at,failed_at,updated_at,
             duration_seconds,summary,error_message,log_url,effective_status,scheduled_or_started_at,
             finished_or_failed_at,is_failed,is_overdue,is_not_started,source_task_day_rank)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        ON DUPLICATE KEY UPDATE
            task_key=VALUES(task_key),task_name=VALUES(task_name),platform=VALUES(platform),source=VALUES(source),
            scheduled_for_date=VALUES(scheduled_for_date),scheduled_time_utc=VALUES(scheduled_time_utc),
            scheduled_at_utc=VALUES(scheduled_at_utc),attempt=VALUES(attempt),raw_status=VALUES(raw_status),
            started_at=VALUES(started_at),finished_at=VALUES(finished_at),failed_at=VALUES(failed_at),
            updated_at=VALUES(updated_at),duration_seconds=VALUES(duration_seconds),summary=VALUES(summary),
            error_message=VALUES(error_message),log_url=VALUES(log_url),effective_status=VALUES(effective_status),
            scheduled_or_started_at=VALUES(scheduled_or_started_at),finished_or_failed_at=VALUES(finished_or_failed_at),
            is_failed=VALUES(is_failed),is_overdue=VALUES(is_overdue),is_not_started=VALUES(is_not_started),
            source_task_day_rank=VALUES(source_task_day_rank)
        """,
        (
            run_id, task_key, row.get("task_name"), row.get("platform"), row.get("source"), scheduled_day,
            row.get("scheduled_time_utc"), _parse_ts(row.get("scheduled_at_utc")), _int(row.get("attempt")),
            row.get("raw_status"), _parse_ts(row.get("started_at")), _parse_ts(row.get("finished_at")),
            _parse_ts(row.get("failed_at")), _parse_ts(row.get("updated_at")), _int(row.get("duration_seconds")),
            local_summary_json, row.get("error_message"), row.get("log_url"), row.get("effective_status"),
            _parse_ts(row.get("scheduled_or_started_at")), _parse_ts(row.get("finished_or_failed_at")),
            _bool(row.get("is_failed")), _bool(row.get("is_overdue")), _bool(row.get("is_not_started")),
            _int(row.get("task_day_rank")),
        ),
    )
    return True


def sync_daily_task_runs(core, *, force_day: Optional[date] = None) -> Dict[str, Any]:
    dataset = "daily_task_runs"
    now = _utcnow()
    cutoff_day = _task_cutoff_day(now)
    state = _state(dataset)
    if force_day is not None:
        rows = _fetch_daily_task_rows(core, day=force_day)
        source_start = datetime.combine(force_day, datetime.min.time(), tzinfo=timezone.utc)
        source_end = source_start + timedelta(days=1)
    else:
        watermark = _parse_ts((state or {}).get("watermark_at"))
        since = None
        if watermark is not None:
            since = max(_retention_start(now), watermark.replace(tzinfo=timezone.utc) - DAILY_TASK_OVERLAP)
        rows = _fetch_daily_task_rows(core, from_day=cutoff_day, updated_since=since)
        source_start = since or datetime.combine(cutoff_day, datetime.min.time(), tzinfo=timezone.utc)
        source_end = now

    cache = _cache_module()
    written = 0
    with cache.connect("writer") as connection:
        with connection.cursor() as cursor:
            if force_day is not None:
                cursor.execute("DELETE FROM daily_task_runs WHERE scheduled_for_date=%s", (force_day,))
            for row in rows:
                written += 1 if _upsert_daily_task(cursor, row) else 0
            cursor.execute("DELETE FROM daily_task_runs WHERE scheduled_for_date < %s", (cutoff_day,))
            cursor.execute("SELECT MAX(updated_at) AS watermark FROM daily_task_runs")
            watermark_row = cursor.fetchone() or {}
            _state_success(
                cursor,
                dataset,
                watermark_at=_parse_ts(watermark_row.get("watermark")),
                source_window_start=_naive_utc(source_start),
                source_window_end=_naive_utc(source_end),
                source_row_count=len(rows),
                full_reconcile_day=force_day,
            )
        connection.commit()
    return {"source_rows": len(rows), "written_rows": written, "force_day": force_day.isoformat() if force_day else None}


def daily_task_full_refresh_token(day: date, role: str = "reader") -> Optional[str]:
    state = _state("daily_task_runs", role=role)
    if not state or state.get("last_full_reconcile_day") != day:
        return None
    return _iso(state.get("last_full_reconcile_at"))


def _task_row_payload(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "run_id": row.get("run_id"),
        "task_key": row.get("task_key"),
        "task_name": row.get("task_name"),
        "platform": row.get("platform"),
        "source": row.get("source"),
        "scheduled_for_date": _iso(row.get("scheduled_for_date")),
        "scheduled_time_utc": row.get("scheduled_time_utc"),
        "scheduled_at_utc": _iso(row.get("scheduled_at_utc")),
        "attempt": row.get("attempt"),
        "raw_status": row.get("raw_status"),
        "started_at": _iso(row.get("started_at")),
        "finished_at": _iso(row.get("finished_at")),
        "failed_at": _iso(row.get("failed_at")),
        "updated_at": _iso(row.get("updated_at")),
        "duration_seconds": row.get("duration_seconds"),
        "summary": _decode_json(row.get("summary")),
        "error_message": row.get("error_message"),
        "log_url": row.get("log_url"),
        "effective_status": row.get("effective_status"),
        "scheduled_or_started_at": _iso(row.get("scheduled_or_started_at")),
        "finished_or_failed_at": _iso(row.get("finished_or_failed_at")),
        "is_failed": None if row.get("is_failed") is None else bool(row.get("is_failed")),
        "is_overdue": None if row.get("is_overdue") is None else bool(row.get("is_overdue")),
        "is_not_started": None if row.get("is_not_started") is None else bool(row.get("is_not_started")),
        "task_day_rank": row.get("source_task_day_rank"),
    }


def _task_latest_sort(row: Dict[str, Any]) -> Tuple[datetime, int, datetime, str]:
    primary = _parse_ts(row.get("scheduled_or_started_at")) or _parse_ts(row.get("scheduled_at_utc")) or _parse_ts(row.get("started_at"))
    updated = _parse_ts(row.get("updated_at"))
    minimum = datetime.min
    return (primary or minimum, _int(row.get("attempt")) or 0, updated or minimum, str(row.get("run_id") or ""))


def read_daily_task_runs(day: date, mode: str, role: str = "reader") -> Optional[List[Dict[str, Any]]]:
    if mode not in {"latest", "all"}:
        raise ValueError("mode must be latest or all")
    if day < _task_cutoff_day() or day > _utcnow().date():
        return None
    cache = _cache_module()
    with cache.connect(role) as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT * FROM daily_task_runs WHERE scheduled_for_date=%s", (day,))
            rows = cursor.fetchall() or []
    if mode == "all":
        selected = list(rows)
    else:
        latest: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            key = str(row.get("task_key") or "")
            if not key:
                continue
            prior = latest.get(key)
            if prior is None or _task_latest_sort(row) > _task_latest_sort(prior):
                latest[key] = row
        selected = list(latest.values())
    selected.sort(key=_task_latest_sort, reverse=True)
    return [_task_row_payload(row) for row in selected]


def _egress_dimension_hash(row: Dict[str, Any]) -> bytes:
    parts = [str(row.get(name) or "") for name in EGRESS_DIMENSIONS.split(",")]
    return hashlib.sha256("\0".join(parts).encode("utf-8")).digest()


def _egress_retention_day(today: date) -> date:
    prior_year = today.year - 1
    return date(prior_year, today.month, min(today.day, calendar.monthrange(prior_year, today.month)[1]))


def _egress_source(core):
    if not core.OBS_AQIDB_SUPABASE_URL or not core.OBS_AQIDB_SECRET_KEY:
        raise RuntimeError("ObsAQIDB egress source is not configured")
    base = _source_base(core, core.OBS_AQIDB_SUPABASE_URL)
    headers = core._postgrest_headers(core.OBS_AQIDB_SECRET_KEY, schema=core.PUBLIC_SCHEMA)
    env_name = str(core.os.getenv("UK_AQ_ENV_NAME") or "").strip().upper()
    if env_name not in {"TEST", "LIVE"}:
        raise RuntimeError("UK_AQ_ENV_NAME must explicitly identify TEST or LIVE for egress sync")
    return base, headers, f"eq.{env_name}"


def _egress_fetch(core, source, view, params, request_counts, *, page_size=1000, max_rows=10000):
    def count_request():
        request_counts[view] += 1

    base, headers, _ = source
    rows, truncated = core._fetch_all_limited(
        base, headers, view, params, page_size=page_size, max_rows=max_rows, on_request=count_request,
    )
    if truncated:
        raise RuntimeError("egress source read reached its row limit")
    return rows


def sync_service_egress_minute(core, request_counts) -> int:
    source = _egress_source(core)
    now = _utcnow()
    today = now.date()
    midnight = datetime.combine(today, datetime.min.time())
    watermark = _parse_ts((_state(EGRESS_MINUTE_DATASET) or {}).get("watermark_at"))
    max_bucket = watermark if watermark and watermark.date() == today else None
    since = max(midnight, max_bucket - EGRESS_OVERLAP) if max_bucket else midnight
    rows = _egress_fetch(core, source, core.SERVICE_EGRESS_MINUTE_VIEW, {
        "select": EGRESS_SELECT,
        "and": f"(bucket_minute.gte.{core._to_postgrest_ts(since)},"
               f"bucket_minute.lt.{core._to_postgrest_ts(midnight + timedelta(days=1))})",
        "env_name": source[2], "order": f"bucket_minute.asc,{EGRESS_ORDER}",
    }, request_counts)
    cache = _cache_module()
    with cache.connect("writer") as connection:
        with connection.cursor() as cursor:
            cursor.execute("DELETE FROM service_egress_metrics_minute WHERE bucket_minute < %s", (midnight,))
            for row in rows:
                bucket = _parse_ts(row.get("bucket_minute"))
                if bucket is None or bucket.date() != today:
                    continue
                max_bucket = bucket if max_bucket is None or bucket > max_bucket else max_bucket
                cursor.execute("""
                    INSERT INTO service_egress_metrics_minute
                        (bucket_minute,dimension_hash,env_name,project_ref,service_name,source_type,source_name,
                         route_name,query_name,window_label,status,request_count,response_rows,response_bytes_est,
                         upstream_bytes_est,duration_ms,error_count,notes)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                    ON DUPLICATE KEY UPDATE
                        request_count=VALUES(request_count),response_rows=VALUES(response_rows),
                        response_bytes_est=VALUES(response_bytes_est),upstream_bytes_est=VALUES(upstream_bytes_est),
                        duration_ms=VALUES(duration_ms),error_count=VALUES(error_count),notes=VALUES(notes)
                """, (
                    bucket,_egress_dimension_hash(row),str(row.get("env_name") or "unknown"),
                    str(row.get("project_ref") or ""),str(row.get("service_name") or "unknown"),
                    str(row.get("source_type") or "other"),str(row.get("source_name") or ""),
                    str(row.get("route_name") or ""),str(row.get("query_name") or ""),
                    str(row.get("window_label") or ""),str(row.get("status") or "ok"),
                    max(0,_int(row.get("request_count")) or 0),max(0,_int(row.get("response_rows")) or 0),
                    max(0,_int(row.get("response_bytes_est")) or 0),max(0,_int(row.get("upstream_bytes_est")) or 0),
                    max(0,_int(row.get("duration_ms")) or 0),max(0,_int(row.get("error_count")) or 0),
                    _json(row.get("notes")) if isinstance(row.get("notes"),dict) else None))
            _state_success(cursor,EGRESS_MINUTE_DATASET,watermark_at=max_bucket,
                           source_window_start=since,source_window_end=_naive_utc(now),source_row_count=len(rows))
        connection.commit()
    return len(rows)


def _daily_statuses(core, source, day_filter, request_counts):
    return _egress_fetch(core, source, EGRESS_STATUS_VIEW, {
        "select": ",".join(EGRESS_STATUS_FIELDS), **day_filter, "order": "day_utc.asc",
    }, request_counts, page_size=400, max_rows=400)


def _daily_range(start, end):
    return {"and": f"(day_utc.gte.{start},day_utc.lte.{end})"}


def _status_values(row):
    return (
        str(row["day_utc"]), row.get("state") or "dirty",
        *(_int(row.get(field)) or 0 for field in EGRESS_STATUS_FIELDS[2:6]),
        _parse_ts(row.get("verified_at")), _parse_ts(row.get("updated_at")),
        str(row.get("last_error") or "")[:500] or None,
    )


def _replace_egress_days(core, source, today, days, day_filter, statuses, request_counts, *, recent=False):
    verified = {row["day_utc"]: row for row in statuses if row["state"] in EGRESS_VERIFIED_STATES}
    daily = []
    if verified:
        daily = _egress_fetch(core, source, core.SERVICE_EGRESS_DAILY_VIEW, {
            "select": ",".join(("day_utc", EGRESS_DIMENSIONS, *EGRESS_DAILY_COUNTERS, "recorded_at")),
            "day_utc": "in.(" + ",".join(verified) + ")", "env_name": source[2], "order": f"day_utc.asc,{EGRESS_ORDER}",
        }, request_counts)
    if _daily_statuses(core, source, day_filter, request_counts) != statuses:
        raise RuntimeError("daily egress source changed during sync")
    counts = Counter(row["day_utc"] for row in daily)
    if any(counts[day] != _int(row.get("aggregate_rows")) or not _parse_ts(row.get("verified_at"))
           for day, row in verified.items()):
        raise RuntimeError("verified egress aggregate is incomplete")

    slots = ",".join(["%s"] * len(days))
    with _cache_module().connect("writer") as connection:
        with connection.cursor() as cursor:
            # A pass crossing midnight can overlap the next day's recent window.
            if _utcnow().date() != today:
                raise RuntimeError("UTC day changed during daily egress sync")
            cursor.execute(f"DELETE FROM service_egress_metrics_daily WHERE day_utc IN ({slots})", days)
            cursor.execute(f"DELETE FROM service_egress_daily_status WHERE day_utc IN ({slots})", days)
            if statuses:
                cursor.executemany("""INSERT INTO service_egress_daily_status
                    (day_utc,state,source_rows,aggregate_rows,deleted_minute_rows,late_direct_rows,verified_at,updated_at,last_error)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""", [_status_values(row) for row in statuses])
            if daily:
                cursor.executemany("""INSERT INTO service_egress_metrics_daily
                    (day_utc,dimension_hash,env_name,project_ref,service_name,source_type,source_name,
                     route_name,query_name,window_label,status,request_count,response_rows,response_bytes_est,
                     upstream_bytes_est,cache_hit_count,cache_miss_count,objects_written_count,
                     objects_written_bytes,duration_ms,error_count,recorded_at)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""", [
                    (row["day_utc"], _egress_dimension_hash(row),
                     *(row[field] for field in EGRESS_DIMENSIONS.split(",")),
                     *(max(0, _int(row.get(field)) or 0) for field in EGRESS_DAILY_COUNTERS),
                     _parse_ts(row.get("recorded_at"))) for row in daily
                ])
            if recent:
                cutoff = _egress_retention_day(today)
                cursor.execute("DELETE FROM service_egress_metrics_daily WHERE day_utc < %s", (cutoff,))
                cursor.execute("DELETE FROM service_egress_daily_status WHERE day_utc < %s", (cutoff,))
                _state_success(cursor, EGRESS_RECENT_DATASET, watermark_at=None,
                               source_window_start=datetime.combine(days[0], datetime.min.time()),
                               source_window_end=datetime.combine(days[-1], datetime.min.time()),
                               source_row_count=len(daily))
        connection.commit()
    return len(daily)


def sync_service_egress_recent(core, request_counts):
    source = _egress_source(core)
    today = _utcnow().date()
    days = [today - timedelta(days=offset) for offset in range(EGRESS_RECENT_DAYS, 0, -1)]
    day_filter = _daily_range(days[0], days[-1])
    statuses = _daily_statuses(core, source, day_filter, request_counts)
    return _replace_egress_days(core, source, today, days, day_filter, statuses, request_counts, recent=True)


def _local_history_index(start, end):
    with _cache_module().connect("writer") as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT * FROM service_egress_daily_status WHERE day_utc BETWEEN %s AND %s", (start, end))
            statuses = {str(row["day_utc"]): _status_values(row) for row in cursor.fetchall()}
            cursor.execute("""SELECT day_utc, COUNT(*) AS row_count FROM service_egress_metrics_daily
                WHERE day_utc BETWEEN %s AND %s GROUP BY day_utc""", (start, end))
            counts = {str(row["day_utc"]): row["row_count"] for row in cursor.fetchall()}
    return statuses, counts


def sync_service_egress_history(core, state, request_counts):
    """Compare one hydration window or one metadata-only scan of retained history."""
    source = _egress_source(core)
    today = _utcnow().date()
    cutoff = _egress_retention_day(today)
    end = today - timedelta(days=EGRESS_RECENT_DAYS + 1)
    start = cutoff
    if not state.get("hydration_complete"):
        if state.get("next_end"):
            end = min(end, max(cutoff, date.fromisoformat(state["next_end"])))
        start = max(cutoff, end - timedelta(days=EGRESS_HISTORY_WINDOW_DAYS - 1))

    statuses = _daily_statuses(core, source, _daily_range(start, end), request_counts)
    source_index = {row["day_utc"]: row for row in statuses}
    local_index, local_counts = _local_history_index(start, end)
    changed = []
    for offset in range((end - start).days + 1):
        day = (start + timedelta(days=offset)).isoformat()
        status = source_index.get(day)
        expected_rows = status["aggregate_rows"] if status and status["state"] in EGRESS_VERIFIED_STATES else 0
        if (_status_values(status) if status else None) != local_index.get(day) or expected_rows != local_counts.get(day, 0):
            changed.append(day)

    row_count = 0
    for offset in range(0, len(changed), EGRESS_HISTORY_WINDOW_DAYS):
        days = changed[offset:offset + EGRESS_HISTORY_WINDOW_DAYS]
        day_filter = {"day_utc": "in.(" + ",".join(days) + ")"}
        before = [source_index[day] for day in days if day in source_index]
        row_count += _replace_egress_days(core, source, today, days, day_filter, before, request_counts)

    # Missing or dirty dates stay visible through local status coverage. The
    # cursor tracks inspected dates, so unavailable history cannot loop forever.
    if not state.get("hydration_complete"):
        state["hydration_complete"] = start == cutoff
        state["next_end"] = None if start == cutoff else (start - timedelta(days=1)).isoformat()
    return row_count, len(changed), start, end


def _size_sync_due(dataset: str) -> bool:
    state = _state(dataset)
    last = _parse_ts((state or {}).get("last_success_at"))
    return last is None or (_naive_utc(_utcnow()) - last).total_seconds() >= SIZE_SYNC_SECONDS


def _fetch_size_rows(core, *, base: str, key: str, view: str, select: str, since: datetime) -> List[Dict[str, Any]]:
    headers = core._postgrest_headers(key, schema=core.PUBLIC_SCHEMA)
    return core._fetch_all(base, headers, view, {
        "select": select,
        "bucket_hour": f"gte.{core._to_postgrest_ts(since)}",
        "order": "bucket_hour.asc",
    }, limit=1000)


def sync_size_metrics(core, *, ingest_base: str, ingest_key: str) -> Dict[str, Any]:
    now = _utcnow()
    cutoff = _naive_utc(_retention_start(now))
    results: Dict[str, Any] = {}

    if _size_sync_due("db_size_metrics_hourly"):
        state = _state("db_size_metrics_hourly")
        watermark = _parse_ts((state or {}).get("watermark_at"))
        since = _retention_start(now) if watermark is None else max(_retention_start(now), watermark.replace(tzinfo=timezone.utc) - SIZE_OVERLAP)
        rows: List[Dict[str, Any]] = []
        rows.extend(_fetch_size_rows(core, base=ingest_base, key=ingest_key,
                                     view="uk_aq_db_size_metrics_hourly", select=DB_SIZE_SELECT, since=since))
        if core.OBS_AQIDB_SUPABASE_URL and core.OBS_AQIDB_SECRET_KEY:
            obs_base = _source_base(core, core.OBS_AQIDB_SUPABASE_URL)
            rows.extend(_fetch_size_rows(core, base=obs_base, key=core.OBS_AQIDB_SECRET_KEY,
                                         view="uk_aq_db_size_metrics_hourly", select=DB_SIZE_SELECT, since=since))
        max_bucket = watermark
        cache = _cache_module()
        with cache.connect("writer") as connection:
            with connection.cursor() as cursor:
                for row in rows:
                    bucket = _parse_ts(row.get("bucket_hour"))
                    label = str(row.get("database_label") or "").strip().lower()
                    name = str(row.get("database_name") or "").strip()
                    size = _int(row.get("size_bytes"))
                    if bucket is None or not label or size is None or size < 0:
                        continue
                    max_bucket = bucket if max_bucket is None or bucket > max_bucket else max_bucket
                    cursor.execute(
                        """INSERT INTO db_size_metrics_hourly
                           (bucket_hour,database_label,database_name,size_bytes,oldest_observed_at,recorded_at)
                           VALUES (%s,%s,%s,%s,%s,%s)
                           ON DUPLICATE KEY UPDATE size_bytes=VALUES(size_bytes),oldest_observed_at=VALUES(oldest_observed_at),recorded_at=VALUES(recorded_at)""",
                        (bucket, label, name, size, _parse_ts(row.get("oldest_observed_at")), _parse_ts(row.get("recorded_at"))),
                    )
                cursor.execute("DELETE FROM db_size_metrics_hourly WHERE bucket_hour < %s", (cutoff,))
                _state_success(cursor, "db_size_metrics_hourly", watermark_at=max_bucket,
                               source_window_start=_naive_utc(since), source_window_end=_naive_utc(now),
                               source_row_count=len(rows))
            connection.commit()
        results["db_size_metrics_hourly"] = len(rows)

    if _size_sync_due("schema_size_metrics_hourly"):
        if not core.OBS_AQIDB_SUPABASE_URL or not core.OBS_AQIDB_SECRET_KEY:
            raise RuntimeError("ObsAQIDB schema-size source is not configured")
        state = _state("schema_size_metrics_hourly")
        watermark = _parse_ts((state or {}).get("watermark_at"))
        since = _retention_start(now) if watermark is None else max(_retention_start(now), watermark.replace(tzinfo=timezone.utc) - SIZE_OVERLAP)
        obs_base = _source_base(core, core.OBS_AQIDB_SUPABASE_URL)
        rows = _fetch_size_rows(core, base=obs_base, key=core.OBS_AQIDB_SECRET_KEY,
                                view="uk_aq_schema_size_metrics_hourly", select=SCHEMA_SIZE_SELECT, since=since)
        max_bucket = watermark
        cache = _cache_module()
        with cache.connect("writer") as connection:
            with connection.cursor() as cursor:
                for row in rows:
                    bucket = _parse_ts(row.get("bucket_hour"))
                    label = str(row.get("database_label") or "").strip().lower()
                    schema = str(row.get("schema_name") or "").strip().lower()
                    size = _int(row.get("size_bytes"))
                    if bucket is None or not label or not schema or size is None or size < 0:
                        continue
                    max_bucket = bucket if max_bucket is None or bucket > max_bucket else max_bucket
                    cursor.execute(
                        """INSERT INTO schema_size_metrics_hourly
                           (bucket_hour,database_label,schema_name,size_bytes,oldest_observed_at,recorded_at)
                           VALUES (%s,%s,%s,%s,%s,%s)
                           ON DUPLICATE KEY UPDATE size_bytes=VALUES(size_bytes),oldest_observed_at=VALUES(oldest_observed_at),recorded_at=VALUES(recorded_at)""",
                        (bucket, label, schema, size, _parse_ts(row.get("oldest_observed_at")), _parse_ts(row.get("recorded_at"))),
                    )
                cursor.execute("DELETE FROM schema_size_metrics_hourly WHERE bucket_hour < %s", (cutoff,))
                _state_success(cursor, "schema_size_metrics_hourly", watermark_at=max_bucket,
                               source_window_start=_naive_utc(since), source_window_end=_naive_utc(now),
                               source_row_count=len(rows))
            connection.commit()
        results["schema_size_metrics_hourly"] = len(rows)
    return results


def _metric_rows(table: str, since: datetime, role: str) -> List[Dict[str, Any]]:
    cache = _cache_module()
    with cache.connect(role) as connection:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT * FROM {table} WHERE bucket_hour >= %s ORDER BY bucket_hour ASC", (_naive_utc(since),))
            return cursor.fetchall() or []


def read_db_size_metrics(role: str = "writer", lookback_days: int = 30) -> List[Dict[str, Any]]:
    rows = _metric_rows("db_size_metrics_hourly", _utcnow() - timedelta(days=lookback_days), role)
    return [{
        "bucket_hour": _iso(row.get("bucket_hour")), "database_label": row.get("database_label"),
        "database_name": row.get("database_name"), "size_bytes": row.get("size_bytes"),
        "oldest_observed_at": _iso(row.get("oldest_observed_at")), "recorded_at": _iso(row.get("recorded_at")),
    } for row in rows]


def read_schema_size_metrics(role: str = "writer", lookback_days: int = 30) -> List[Dict[str, Any]]:
    rows = _metric_rows("schema_size_metrics_hourly", _utcnow() - timedelta(days=lookback_days), role)
    return [{
        "bucket_hour": _iso(row.get("bucket_hour")), "database_label": row.get("database_label"),
        "schema_name": row.get("schema_name"), "size_bytes": row.get("size_bytes"),
        "oldest_observed_at": _iso(row.get("oldest_observed_at")), "recorded_at": _iso(row.get("recorded_at")),
    } for row in rows]


def _read_service_egress_minute(cursor, today):
    since = datetime.combine(today, datetime.min.time())
    cursor.execute("""SELECT * FROM service_egress_metrics_minute
        WHERE bucket_minute >= %s AND bucket_minute < %s ORDER BY bucket_minute""",
        (since, since + timedelta(days=1)))
    rows = cursor.fetchall()
    result = []
    for row in rows:
        result.append({
            "bucket_minute": _iso(row.get("bucket_minute")), "env_name": row.get("env_name"),
            "project_ref": row.get("project_ref"), "service_name": row.get("service_name"),
            "source_type": row.get("source_type"), "source_name": row.get("source_name"),
            "route_name": row.get("route_name"), "query_name": row.get("query_name"),
            "window_label": row.get("window_label"), "status": row.get("status"),
            "request_count": row.get("request_count") or 0, "response_rows": row.get("response_rows") or 0,
            "response_bytes_est": row.get("response_bytes_est") or 0,
            "upstream_bytes_est": row.get("upstream_bytes_est") or 0, "duration_ms": row.get("duration_ms") or 0,
            "error_count": row.get("error_count") or 0, "notes": _decode_json(row.get("notes")),
        })
    return result


def read_service_egress_snapshot(history_days):
    today = _utcnow().date()
    recent_cutoff = today - timedelta(days=28)
    history_cutoff = _egress_retention_day(today) if history_days == 365 else recent_cutoff
    try:
        history_state = _cache_module().read_egress_history_state()
    except (OSError, ValueError):
        history_state = {"last_error_code": "state_unavailable"}
    with _cache_module().connect("reader") as connection:
        with connection.cursor() as cursor:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            cursor.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            minute_state = _read_state(cursor, EGRESS_MINUTE_DATASET)
            recent_state = _read_state(cursor, EGRESS_RECENT_DATASET)
            minute = _read_service_egress_minute(cursor, today)
            cursor.execute("SELECT * FROM service_egress_metrics_daily WHERE day_utc >= %s AND day_utc < %s ORDER BY day_utc",
                           (recent_cutoff, today))
            daily = [{**row, "day_utc": _iso(row["day_utc"]), "recorded_at": _iso(row["recorded_at"]),
                      "dimension_hash": None} for row in cursor.fetchall()]
            cursor.execute("SELECT * FROM service_egress_daily_status WHERE day_utc >= %s AND day_utc < %s ORDER BY day_utc",
                           (history_cutoff, today))
            status = [{**row, "day_utc": _iso(row["day_utc"]), "verified_at": _iso(row["verified_at"]),
                       "updated_at": _iso(row["updated_at"])} for row in cursor.fetchall()]
            cursor.execute("""SELECT day_utc,SUM(request_count) AS request_count,COUNT(*) AS row_count,
                SUM(response_bytes_est) AS response_bytes_est,SUM(error_count) AS error_count
                FROM service_egress_metrics_daily WHERE day_utc >= %s AND day_utc < %s GROUP BY day_utc ORDER BY day_utc""",
                (history_cutoff, today))
            overview = [{**row, "day_utc": _iso(row["day_utc"]),
                         **{field: int(row[field]) for field in ("request_count", "response_bytes_est", "error_count")}}
                        for row in cursor.fetchall()]
    now = _naive_utc(_utcnow())

    def fresh(state, tolerance):
        last_success = _parse_ts(state.get("last_success_at"))
        return last_success and timedelta(0) <= now - last_success <= tolerance and not state.get("last_error_code")

    minute_error = None
    if not fresh(minute_state, timedelta(minutes=15)) or (_parse_ts(minute_state.get("source_window_end")) or datetime.min).date() != today:
        minute_error = "Current-day minute egress is stale or unavailable"
    daily_error = None
    recent_end = _parse_ts(recent_state.get("source_window_end"))
    recent_start = _parse_ts(recent_state.get("source_window_start"))
    if (not fresh(recent_state, timedelta(hours=2)) or not recent_start or not recent_end
            or recent_start.date() != today - timedelta(days=EGRESS_RECENT_DAYS)
            or recent_end.date() != today - timedelta(days=1)):
        daily_error = "Recent completed-day egress is stale or unavailable"
    history_error = None
    if history_state.get("last_error_code"):
        history_error = "Older egress history refresh failed; showing available local history"
    elif not history_state.get("hydration_complete") or not history_state.get("last_success_at"):
        history_error = "Older egress history is still being checked"
    elif not fresh(history_state, timedelta(hours=26)):
        history_error = "Older egress history is stale; showing available local history"

    return {
        "service_egress_metrics": minute, "service_egress_daily_metrics": daily,
        "service_egress_daily_status": status, "service_egress_daily_overview": overview,
        "service_egress_history_days": history_days, "service_egress_minute_error": minute_error,
        "service_egress_daily_error": daily_error, "service_egress_history_error": history_error,
        "service_egress_metrics_error": "; ".join(filter(None, (minute_error, daily_error, history_error))) or None,
    }


def store_r2_usage(usage: Dict[str, Any]) -> datetime:
    usage = r2_billing.guard_usage(usage)
    now = _utcnow()
    bucket = now.replace(minute=0, second=0, microsecond=0)
    source_generated = _parse_ts(usage.get("as_of_utc"))
    cache = _cache_module()
    with cache.connect("writer") as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                """INSERT INTO r2_usage_hourly
                   (bucket_hour,standard_used_bytes,standard_objects,class_a_used_requests,class_b_used_requests,source_generated_at,payload)
                   VALUES (%s,%s,%s,%s,%s,%s,%s)
                   ON DUPLICATE KEY UPDATE standard_used_bytes=VALUES(standard_used_bytes),standard_objects=VALUES(standard_objects),
                   class_a_used_requests=VALUES(class_a_used_requests),class_b_used_requests=VALUES(class_b_used_requests),
                   source_generated_at=VALUES(source_generated_at),payload=VALUES(payload)""",
                (_naive_utc(bucket), _int(usage.get("standard_used_bytes")), _int(usage.get("standard_objects")),
                 _int(usage.get("class_a_used_requests")), _int(usage.get("class_b_used_requests")),
                 source_generated, cache.encode_cache_payload(usage)),
            )
            cursor.execute("DELETE FROM r2_usage_hourly WHERE bucket_hour < %s", (_naive_utc(_retention_start(now)),))
            attempted_at = _state_success(cursor, "r2_usage_hourly", watermark_at=_naive_utc(bucket),
                           source_window_start=_naive_utc(bucket), source_window_end=_naive_utc(now), source_row_count=1)
        connection.commit()
    return attempted_at


def read_r2_account_snapshot():
    cache = _cache_module()
    with cache.connect("reader") as connection:
        with connection.cursor() as cursor:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            cursor.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            state = _read_state(cursor, "r2_usage_hourly")
            cursor.execute("SELECT payload FROM r2_usage_hourly ORDER BY bucket_hour DESC LIMIT 1")
            row = cursor.fetchone()
    usage = _decode_json((row or {}).get("payload"))
    return r2_billing.guard_usage(usage), state


def read_r2_usage_history(role: str = "reader", lookback_days: int = 30) -> List[Dict[str, Any]]:
    cache = _cache_module()
    since = _naive_utc(_utcnow() - timedelta(days=lookback_days))
    with cache.connect(role) as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT * FROM r2_usage_hourly WHERE bucket_hour >= %s ORDER BY bucket_hour ASC", (since,))
            rows = cursor.fetchall() or []
    result = []
    for row in rows:
        payload = _decode_json(row.get("payload")) or {}
        # Cumulative snapshots, not additive hourly usage. Legacy periods remain unknown.
        result.append({
            "bucket_hour": _iso(row.get("bucket_hour")), "standard_used_bytes": row.get("standard_used_bytes"),
            "standard_objects": row.get("standard_objects"), "class_a_used_requests": row.get("class_a_used_requests"),
            "class_b_used_requests": row.get("class_b_used_requests"), "source_generated_at": _iso(row.get("source_generated_at")),
            **{key: payload.get(key) for key in (
                "billing_period_start_utc", "billing_period_end_utc", "billing_period_source",
                "billing_period_verified_at_utc", "billing_period_fresh_until_utc", "billing_period_status",
                "billing_period_account_id", "billing_period_subscription_id", "billing_period_anchor_utc", "billing_period_subscription_start_utc",
                "billing_period_end_source", "billing_period_end_subscription_ids", "billing_period_error",
                "class_ops_window_start_utc", "class_ops_window_end_utc",
            )},
        })
    return result


def sync_ingest_runs(core, *, base_url: str, service_role_key: str) -> Dict[str, Any]:
    dataset = "ingest_runs"
    now = _utcnow()
    state = _state(dataset)
    watermark = _parse_ts((state or {}).get("watermark_at"))
    since = _retention_start(now) if watermark is None else max(_retention_start(now), watermark.replace(tzinfo=timezone.utc) - INGEST_OVERLAP)
    headers = core._postgrest_headers(service_role_key)
    rows = core._fetch_all(base_url, headers, "uk_aq_ingest_runs", {
        "select": INGEST_RUN_SELECT,
        "created_at": f"gte.{core._to_postgrest_ts(since)}",
        "order": "created_at.asc",
    }, limit=1000)
    max_created = watermark
    cache = _cache_module()
    with cache.connect("writer") as connection:
        with connection.cursor() as cursor:
            for row in rows:
                run_id = str(row.get("id") or "").strip()
                created = _parse_ts(row.get("created_at"))
                if not run_id or created is None:
                    continue
                max_created = created if max_created is None or created > max_created else max_created
                cursor.execute(
                    """INSERT INTO ingest_runs
                       (run_id,connector_id,connector_code,run_started_at,run_ended_at,run_status,run_message,
                        last_observed_at,stations_updated,observations_upserted,timeseries_updated,series_polled,
                        response_status,response_payload,created_at)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                       ON DUPLICATE KEY UPDATE connector_id=VALUES(connector_id),connector_code=VALUES(connector_code),
                        run_started_at=VALUES(run_started_at),run_ended_at=VALUES(run_ended_at),run_status=VALUES(run_status),
                        run_message=VALUES(run_message),last_observed_at=VALUES(last_observed_at),stations_updated=VALUES(stations_updated),
                        observations_upserted=VALUES(observations_upserted),timeseries_updated=VALUES(timeseries_updated),
                        series_polled=VALUES(series_polled),response_status=VALUES(response_status),response_payload=VALUES(response_payload),
                        created_at=VALUES(created_at)""",
                    (run_id, _int(row.get("connector_id")), row.get("connector_code"), _parse_ts(row.get("run_started_at")),
                     _parse_ts(row.get("run_ended_at")), row.get("run_status"), row.get("run_message"),
                     _parse_ts(row.get("last_observed_at")), _int(row.get("stations_updated")),
                     _int(row.get("observations_upserted")), _int(row.get("timeseries_updated")), _int(row.get("series_polled")),
                     _int(row.get("response_status")), _json(row.get("response_payload")), created),
                )
            cursor.execute("DELETE FROM ingest_runs WHERE created_at < %s", (_naive_utc(_retention_start(now)),))
            _state_success(cursor, dataset, watermark_at=max_created, source_window_start=_naive_utc(since),
                           source_window_end=_naive_utc(now), source_row_count=len(rows))
        connection.commit()
    return {"source_rows": len(rows)}


def read_ingest_runs(role: str = "writer", lookback_minutes: int = 240) -> List[Dict[str, Any]]:
    cache = _cache_module()
    since = _naive_utc(_utcnow() - timedelta(minutes=lookback_minutes))
    with cache.connect(role) as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT * FROM ingest_runs WHERE created_at >= %s ORDER BY created_at DESC", (since,))
            rows = cursor.fetchall() or []
    result = []
    for row in rows:
        result.append({
            "id": row.get("run_id"), "connector_id": row.get("connector_id"), "connector_code": row.get("connector_code"),
            "run_started_at": _iso(row.get("run_started_at")), "run_ended_at": _iso(row.get("run_ended_at")),
            "run_status": row.get("run_status"), "run_message": row.get("run_message"),
            "last_observed_at": _iso(row.get("last_observed_at")), "stations_updated": row.get("stations_updated"),
            "observations_upserted": row.get("observations_upserted"), "timeseries_updated": row.get("timeseries_updated"),
            "series_polled": row.get("series_polled"), "response_status": row.get("response_status"),
            "response_payload": _decode_json(row.get("response_payload")), "created_at": _iso(row.get("created_at")),
        })
    return result
