#!/usr/bin/env python3
"""Independent bounded product/refresher. No HTTP listener or upstream writes."""
from __future__ import annotations
import argparse
import concurrent.futures
import signal
import threading
import time
from collections import Counter
from datetime import datetime, timezone, timedelta
import uk_aq_dashboard_cache as cache
import uk_aq_dashboard_rolling_cache as rolling
import uk_aq_dashboard_r2_billing as r2_billing
from uk_aq_dashboard_direct_r2_patch import install
from uk_aq_dashboard_history_generation import resolve_history_generation

_STOP = threading.Event()
_EGRESS_DATASETS = {
    "egress_minute": (rolling.EGRESS_MINUTE_DATASET, rolling.EGRESS_MINUTE_SECONDS, rolling.sync_service_egress_minute),
    "egress_recent": (rolling.EGRESS_RECENT_DATASET, rolling.EGRESS_RECENT_SECONDS, rolling.sync_service_egress_recent),
}
_INDEPENDENT_INTERVALS = {
    "r2_account": cache.R2_ACCOUNT_SECONDS,
    "egress_history": rolling.EGRESS_HISTORY_SECONDS,
    **{name: interval for name, (_, interval, _) in _EGRESS_DATASETS.items()},
}


def _history_interval(state):
    if state.get("hydration_complete"):
        if state.get("last_success_at") or state.get("last_error_code"):
            return rolling.EGRESS_HISTORY_SECONDS
        return rolling.EGRESS_HYDRATION_SECONDS
    if state.get("last_error_code"):
        return rolling.EGRESS_HYDRATION_RETRY_SECONDS
    return rolling.EGRESS_HYDRATION_SECONDS


def _read_attempt(dataset):
    try:
        return rolling._state(dataset).get("last_attempt_at")
    except Exception:
        return None


def _resume_due(attempt, interval):
    if attempt is None:
        return 0.0
    elapsed = (cache.utcnow() - attempt).total_seconds()
    return time.monotonic() + max(0, interval - max(0, elapsed))


def _refresh_r2_account(core, manual):
    try:
        usage, error = core._fetch_r2_account_metrics(datetime.now(timezone.utc))
    except Exception:
        usage, error = None, "collection_failed"

    status = "failed"
    billing = "unknown"
    completed_at = cache.utcnow()
    # Marks accepted during the Cloudflare fetch are satisfied by this attempt.
    # Queue later clicks after the snapshot and its acknowledgement are committed.
    with cache.r2_refresh_coordination():
        try:
            if error or not isinstance(usage, dict):
                raise RuntimeError("R2 account collection unavailable")
            completed_at = rolling.store_r2_usage(usage)
            status = "success"
            billing = "unavailable" if r2_billing.operations_error(usage) else "verified"
        except Exception:
            try:
                completed_at = rolling.record_sync_failure("r2_usage_hourly")
            except Exception:
                completed_at = cache.utcnow()
                print("dashboard_cache_refresh product=r2_account state_write_failed=1", flush=True)
    trigger = "manual" if manual else "scheduled"
    print(f"{cache.iso(cache.utcnow())} dashboard_cache_refresh product=r2_account trigger={trigger} status={status} billing={billing}", flush=True)
    return cache.R2_ACCOUNT_SECONDS, status == "success", completed_at


def _refresh_egress(core, name):
    counts = Counter()
    status = "failed"
    rows = None
    detail = ""
    if name == "egress_history":
        state = {}
        delay = rolling.EGRESS_HISTORY_SECONDS
        try:
            state = cache.read_egress_history_state()
            updated_state = dict(state)
            rows, changed, start, end = rolling.sync_service_egress_history(core, updated_state, counts)
            completed_at = cache.iso(cache.utcnow())
            updated_state.update(last_attempt_at=completed_at, last_error_code=None)
            if state.get("hydration_complete"):
                updated_state["last_success_at"] = completed_at
            cache.write_egress_history_state(updated_state)
            delay = _history_interval(updated_state)
            detail = f" from_day={start} to_day={end} changed_days={changed} hydration_complete={int(updated_state['hydration_complete'])}"
            status = "success"
        except Exception:
            state.update(last_attempt_at=cache.iso(cache.utcnow()), last_error_code="refresh_failed")
            delay = _history_interval(state)
            try:
                cache.write_egress_history_state(state)
            except Exception:
                detail = " state_write_failed=1"
    else:
        dataset, delay, sync = _EGRESS_DATASETS[name]
        try:
            rows = sync(core, counts)
            status = "success"
        except Exception:
            try:
                rolling.record_sync_failure(dataset)
            except Exception:
                detail = " state_write_failed=1"
    requests = ",".join(f"{view}:{count}" for view, count in sorted(counts.items())) or "none"
    row_count = f" rows={rows}" if rows is not None else ""
    print(f"{cache.iso(cache.utcnow())} dashboard_cache_refresh product={name} status={status}{row_count} source_requests={requests}{detail}", flush=True)
    return delay, status == "success", None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="Refresh products and due datasets once (real upstream/MySQL operations)")
    args = parser.parse_args()
    cache._WRITER = True
    if not cache.enabled(): raise SystemExit("Dashboard MySQL cache must be enabled")
    cache.configuration("writer")
    core = install()
    import os
    key = os.getenv("SB_SECRET_KEY") or ""
    base = core._ensure_allowed_base_url(os.getenv("SUPABASE_URL", "").rstrip("/") + "/rest/v1")
    if not key: raise SystemExit("Missing dashboard upstream service credential")
    directory = cache.request_dir()
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    import fcntl
    lock_file = (directory / "refresher.lock").open("a")
    try: fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: raise SystemExit("Dashboard cache refresher already running")
    for sig in (signal.SIGTERM, signal.SIGINT): signal.signal(sig, lambda *_: _STOP.set())
    next_due = {name: 0.0 for name in cache.PRODUCT_SECONDS}
    last_r2_attempt = _read_attempt("r2_usage_hourly")
    next_due["r2_account"] = _resume_due(last_r2_attempt, cache.R2_ACCOUNT_SECONDS)
    for name, (dataset, interval, _) in _EGRESS_DATASETS.items():
        next_due[name] = _resume_due(_read_attempt(dataset), interval)
    try:
        history_state = cache.read_egress_history_state()
    except (ValueError, OSError):
        history_state = {}
    next_due["egress_history"] = _resume_due(
        rolling._parse_ts(history_state.get("last_attempt_at")), _history_interval(history_state),
    )
    active = {}; seen_markers = {}; generation = None; completed = set(); failed = set(); pending_refresh = set()
    pending_daily_day = None

    def resolve_storage_requests(requests, status, error=None):
        completed_at = cache.iso(cache.utcnow())
        for request in requests:
            state = dict(request)
            state["status"] = status
            state["completed_at"] = completed_at
            if error:
                state["error"] = error
            cache.write_storage_coverage_request(state)

    def refresh(product, expected, requested_daily_day=None, storage_requests=None):
        storage_requests = storage_requests or []
        try:
            if product != "daily_task_runs":
                actual = core._ensure_history_generation()["version"]
                if actual != expected: raise RuntimeError("generation_changed")

            if product == "daily_task_runs":
                try:
                    rolling.sync_daily_task_runs(core, force_day=requested_daily_day)
                except Exception:
                    rolling.record_sync_failure("daily_task_runs")
                    raise
                print("dashboard_cache_refresh product=daily_task_runs generation=none status=success", flush=True)
                return cache.PRODUCT_SECONDS[product], True, None
            elif product == "dashboard":
                try:
                    rolling.sync_ingest_runs(core, base_url=base, service_role_key=key)
                except Exception:
                    rolling.record_sync_failure("ingest_runs")
                    raise
            elif product == "metric_context":
                try:
                    rolling.sync_size_metrics(core, ingest_base=base, ingest_key=key)
                except Exception:
                    rolling.record_sync_failure("db_size_metrics_hourly")
                    rolling.record_sync_failure("schema_size_metrics_hourly")
                    raise

            payload = cache.build_product(core, product, base, key)
            resolution = resolve_history_generation(force=True)
            if resolution["version"] != expected: raise RuntimeError("generation_changed")
            expires = cache.utcnow() + timedelta(seconds=cache.PRODUCT_SECONDS[product])
            if product == "storage_coverage":
                expires = core._next_storage_coverage_refresh(datetime.now(timezone.utc)).replace(tzinfo=None)
            payload["r2_history_read_version"] = resolution
            cache.publish(product, expected, payload, expires)
            if product == "storage_coverage":
                resolve_storage_requests(storage_requests, "success")
            print(f"dashboard_cache_refresh product={product} generation={expected} status=success", flush=True)
            return max(1, (expires - cache.utcnow()).total_seconds()), True, None
        except Exception:
            if product == "storage_coverage":
                resolve_storage_requests(storage_requests, "failed", "storage_coverage_refresh_failed")
            if product != "daily_task_runs":
                try: cache.record_failure(product, expected)
                except Exception: pass
            print(f"dashboard_cache_refresh product={product} generation={expected} status=failed", flush=True)
            return max(60, min(300, cache.PRODUCT_SECONDS[product])), False, None

    selected = None
    authority_check = None
    authority_checked = False
    with lock_file, core.dashboard_egress_uploads(), concurrent.futures.ThreadPoolExecutor(max_workers=len(next_due) + 1) as executor:
        while not _STOP.is_set():
            now = time.monotonic()
            if authority_check is not None and authority_check.done():
                try:
                    selected = authority_check.result()["version"]
                except Exception:
                    selected = None
                authority_check = None
                authority_checked = True
            if authority_check is None:
                authority_check = executor.submit(core._ensure_history_generation)
            if selected and selected != generation:
                generation = selected
                for name in cache.PRODUCT_SECONDS:
                    if name != "daily_task_runs": next_due[name] = 0
            for name, (future, started_generation) in list(active.items()):
                if future.done():
                    try:
                        delay, success, attempted_at = future.result()
                    except Exception:
                        delay, success, attempted_at = _INDEPENDENT_INTERVALS.get(name, 60), False, cache.utcnow()
                        print(f"dashboard_cache_refresh product={name} status=failed reason=unexpected_worker_exit", flush=True)
                    if name == "r2_account":
                        last_r2_attempt = attempted_at
                    next_due[name] = now + delay
                    if success: failed.discard(name)
                    else: failed.add(name)
                    if name not in _INDEPENDENT_INTERVALS and (
                        (name != "daily_task_runs" and started_generation != selected) or name in pending_refresh
                    ):
                        next_due[name] = 0
                        pending_refresh.discard(name)
                    del active[name]; completed.add(name)
            for name in _INDEPENDENT_INTERVALS:
                if name in active or (args.once and name in completed):
                    continue
                manual = False
                if name == "r2_account":
                    requested_at = cache.r2_manual_request_at()
                    manual = requested_at is not None and (last_r2_attempt is None or requested_at > last_r2_attempt)
                if now < next_due[name] and not manual:
                    if args.once:
                        completed.add(name)
                    continue
                if name == "r2_account":
                    future = executor.submit(_refresh_r2_account, core, manual)
                else:
                    future = executor.submit(_refresh_egress, core, name)
                active[name] = (future, None)
            for name in cache.PRODUCT_SECONDS:
                marker = directory / f"refresh-{name}"
                stamp = marker.stat().st_mtime_ns if name != "r2_metrics" and marker.exists() else 0
                if stamp != seen_markers.get(name, 0):
                    if name == "daily_task_runs":
                        requested = cache.requested_daily_task_refresh_day()
                        if requested is not None:
                            pending_daily_day = requested
                    if name in active: pending_refresh.add(name)
                    else: next_due[name] = 0
                    seen_markers[name] = stamp
                if name in active or now < next_due[name] or (args.once and name in completed): continue
                if name != "daily_task_runs" and not selected: continue
                target = "none" if name == "daily_task_runs" else selected
                requested_day = pending_daily_day if name == "daily_task_runs" else None
                storage_requests = []
                if name == "storage_coverage":
                    for request in cache.pending_storage_coverage_requests():
                        if request.get("generation") != target:
                            resolve_storage_requests([request], "failed", "history_generation_changed")
                            continue
                        request["status"] = "running"
                        request["rebuild_started_at"] = cache.iso(cache.utcnow())
                        cache.write_storage_coverage_request(request)
                        storage_requests.append(request)
                if name == "daily_task_runs":
                    pending_daily_day = None
                active[name] = (executor.submit(refresh, name, target, requested_day, storage_requests), target)
            if args.once and len(completed) == len(next_due): break
            if args.once and authority_checked and not selected and not active:
                raise SystemExit("History authority unavailable")
            _STOP.wait(2)
    if args.once and failed: raise SystemExit(1)


if __name__ == "__main__":
    main()
