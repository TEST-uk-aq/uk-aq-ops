"""Authenticated local-only entry points for the Billing page."""

import csv
from datetime import datetime
from http import HTTPStatus
import io
import json
import re
from threading import BoundedSemaphore
from urllib.parse import parse_qsl

from uk_aq_dashboard_accounts_auth import AccountsAccessError, authorize_accounts_request
from uk_aq_dashboard_billing_periods import PRESETS, invalid
from uk_aq_dashboard_billing_reports import CSV_MAX_ROWS, collection, report
from uk_aq_dashboard_billing_store import BillingError, MONEY, billing_snapshot, read_configuration

ROUTES = {"/api/billing/report", "/api/billing/collection", "/api/billing/export.csv"}
CHOICES = {
    "basis": {"usage", "invoice"},
    "vat": {"include", "exclude"},
    "preset": PRESETS,
    "group": {"resource", "project", "service", "sku", "total"},
    "measure": set(MONEY),
    "granularity": {"auto", "daily", "weekly", "monthly"},
    "compare": {"none", "previous", "custom"},
    "sort": {"label", *MONEY},
    "direction": {"asc", "desc"},
}
PATTERNS = {
    "page": r"[1-9][0-9]{0,5}",
    "currency": r"[A-Z]{3}",
    **{key: r"[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?"
       for key in ("start", "end", "baseline_start", "baseline_end")},
    **{key: r"[0-9a-f]{64}" for key in ("service", "sku", "resource")},
    "project": r"(?:[0-9a-f]{64}|account)",
}
MAX_JSON = 2 * 1024 * 1024
MAX_CSV = 12 * 1024 * 1024
REQUEST_SLOTS = BoundedSemaphore(3)


def report_parameters(query):
    try:
        pairs = parse_qsl(query, keep_blank_values=True, strict_parsing=True, max_num_fields=20)
    except ValueError:
        raise invalid() from None
    params = dict(pairs)
    if len(query) > 2048 or len(pairs) != len(params):
        raise invalid()
    for key, value in pairs:
        if key in CHOICES:
            valid = value in CHOICES[key]
        else:
            pattern = PATTERNS.get(key)
            valid = pattern is not None and re.fullmatch(pattern, value)
        if not valid:
            raise invalid()
    return params


def serialise(value):
    if isinstance(value, datetime) and not value.tzinfo:
        return value.isoformat() + "Z"
    return value.isoformat()


def send(handler, status, payload, content_type):
    try:
        handler.send_response(status)
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Type", content_type)
        handler.send_header("X-Content-Type-Options", "nosniff")
        if content_type.startswith("text/csv"):
            handler.send_header("Content-Disposition", 'attachment; filename="uk-aq-billing.csv"')
        if status == HTTPStatus.METHOD_NOT_ALLOWED:
            handler.send_header("Allow", "GET")
        handler.send_header("Content-Length", str(len(payload)))
        handler.end_headers()
        if handler.command != "HEAD":
            handler.wfile.write(payload)
    except OSError as exc:
        if not handler._is_client_disconnect_error(exc):
            raise


def send_json(handler, status, data):
    payload = json.dumps(data, default=serialise, separators=(",", ":")).encode()
    if len(payload) > MAX_JSON:
        raise BillingError(422, "BILLING_RESPONSE_LIMIT", "The report exceeds the response size limit. Narrow the date range.")
    send(handler, status, payload, "application/json; charset=utf-8")


def csv_text(value):
    if isinstance(value, str) and (
        value.startswith(("\t", "\r", "\n")) or value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠"))
    ):
        return "'" + value
    return value


def csv_report(result):
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    meta = result["coverage"]
    comparison = result["comparison"]
    selected, baseline = ((comparison[key]["coverage"] for key in ("selected", "baseline"))
                          if comparison else ({}, {}))
    vat = result["vat"]
    writer.writerow([
        "cost_basis", "vat_requested", "calculated_vat_rate_percent",
        "date_basis", "usage_date_basis", "billing_generation", "source", "group_by", "currency", "units", "start_inclusive", "end_inclusive",
        "snapshot_read_started_at_utc", "account_periods_with_facts", "requested_periods",
        "partial_current_pacific_day", "resource_scope", "record_type", "group", *MONEY,
        "comparison_start_inclusive", "comparison_end_inclusive", "baseline_start_inclusive",
        "baseline_end_inclusive", "matched_net_cost_micros", "baseline_net_cost_micros", "usage_date",
    ])
    fixed = [vat["mode"], vat["requested"], vat["rate_percent"], result["basis"], result["usage_date_basis"], result["billing_generation"], result["source"], result["group"], result["currency"], result["units"],
             meta["start"], meta["end"], result["as_of"].isoformat(), meta["observed"], meta["requested"],
             meta["partial_today"], result["resource_scope"]]
    comparison_bounds = (selected.get("start"), selected.get("end"), baseline.get("start"), baseline.get("end"))
    rows = result["table"]["rows"]
    summary = {"label": "Selected period", **result["totals"]}
    if comparison:
        for name in ("selected", "baseline"):
            key = "matched" if name == "selected" else name
            summary[f"{key}_net_cost_micros"] = comparison[name]["totals"]["net_cost_micros"]
    types = [{**row, "label": row["cost_type"]} for row in result["cost_types"]]
    groups = (("summary", [summary]), ("breakdown", rows), ("cost_type", types), ("daily", result["daily"]))
    if sum(len(entries) for _, entries in groups) > CSV_MAX_ROWS:
        raise BillingError(422, "BILLING_CSV_LIMIT", "The CSV exceeds 10,000 rows. Narrow the report and export again.")
    for kind, entries in groups:
        for row in entries:
            writer.writerow([*fixed, kind, csv_text(row["label"]), *(row[key] for key in MONEY),
                             *comparison_bounds, row.get("matched_net_cost_micros"), row.get("baseline_net_cost_micros"),
                             row.get("usage_date")])
    payload = stream.getvalue().encode("utf-8")
    if len(payload) > MAX_CSV:
        raise BillingError(422, "BILLING_CSV_SIZE", "The CSV exceeds 12 MiB. Narrow the report and export again.")
    return payload


def serve_billing_request(handler, parsed):
    try:
        authorize_accounts_request(handler, exclusive_audience=True)
        if parsed.path not in ROUTES:
            raise BillingError(404, "BILLING_ROUTE_UNKNOWN", "Billing route unavailable.")
        if handler.command != "GET":
            raise BillingError(405, "BILLING_READ_ONLY", "Billing supports GET requests.")
        is_collection = parsed.path == "/api/billing/collection"
        export = parsed.path == "/api/billing/export.csv"
        params = report_parameters(parsed.query)
        if is_collection and params:
            raise invalid()
        if not REQUEST_SLOTS.acquire(blocking=False):
            raise BillingError(503, "BILLING_BUSY", "Billing is busy. Reload this report shortly.")
        try:
            reader = read_configuration()
            with billing_snapshot(reader) as (cur, now):
                if is_collection:
                    result = collection(cur, reader, now)
                else:
                    result = report(cur, reader, params, now, export=export)
        finally:
            REQUEST_SLOTS.release()
        if export:
            send(handler, 200, csv_report(result), "text/csv; charset=utf-8")
        else:
            send_json(handler, 200, result)
    except AccountsAccessError as exc:
        unconfigured = exc.status == HTTPStatus.SERVICE_UNAVAILABLE
        send_json(handler, exc.status, {
            "code": "BILLING_AUTH_NOT_CONFIGURED" if unconfigured else "UNAUTHORIZED",
            "error": "Local Billing Access trust is unavailable." if unconfigured else "Billing authentication required.",
        })
    except BillingError as exc:
        send_json(handler, exc.status, {"code": exc.code, "error": str(exc)})
    except Exception as exc:
        if not handler._is_client_disconnect_error(exc):
            send_json(handler, 503, {"code": "BILLING_READ_UNAVAILABLE",
                                     "error": "Local billing data is unavailable. Check the reader and MySQL service."})
