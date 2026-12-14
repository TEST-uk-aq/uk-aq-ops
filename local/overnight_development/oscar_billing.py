"""Operator-approved billing reports over the canonical local read-only snapshot."""
import argparse
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from importlib.util import find_spec
import json
from pathlib import Path
import re
import sys
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator

from oscar_mcp_output import REDACTED, prose
from overnight_evidence import (
    BILLING_MONEY, BILLING_TABLES, BILLING_WINDOW, billing_dates, billing_filters, billing_metadata,
    EvidenceError, PROVENANCE, billing_reader_config, billing_snapshot, digest, distinct_fields,
    encode, fields, load_binding, pacific_date, private_bytes,
)
from overnight_policy import outside_sync, redact


MAX_DAYS = 31
MAX_ROWS = 25
MAX_OFFSET = 25_000
MAX_BYTES = 18_000
TIMEOUT = 14
METHODS = ("billing_status", "billing_daily", "billing_resources", "billing_usage", "billing_compare")
SOURCE = Literal["standard", "detailed"]
IDENTIFIER = r"[A-Za-z0-9][A-Za-z0-9_.-]{0,254}"
RESOURCE = (rf"(?:{IDENTIFIER}|(?://[a-z][a-z0-9.-]*\.googleapis\.com/)?"
            rf"(?:projects|namespaces|folders|organizations|buckets)/(?:{IDENTIFIER})(?:/(?:{IDENTIFIER}))*)")
CURRENCY = r"[A-Z]{3}"
ISO_DAY = r"[0-9]{4}-[0-9]{2}-[0-9]{2}"
CURSOR = r"[1-9][0-9]{0,4}\.[a-f0-9]{64}"
RESOURCE_COLUMNS = ("resource_name", "resource_global_name")
RESOURCE_IDENTITY = ("project_id", *RESOURCE_COLUMNS)
LABEL_COLUMNS = {"service_id": "service_description", "sku_id": "sku_description"}
GROUPS = {
    "total": (), "project": ("project_id",), "service": ("service_id",),
    "sku": ("service_id", "sku_id"), "resource": RESOURCE_IDENTITY,
}
LIMITATIONS = (
    "Local committed billing copy. Google Cloud Billing export remains authoritative.",
    "Usage dates are Pacific charge dates. Invoice months are separate billing dimensions.",
    "Account-level facts indicate observed dates only. A missing date or selected resource is not evidence of zero.",
    "Costs are provisional and may change after late exports or corrections. Standard and Detailed overlap.",
)


def exact_text(pattern, limit):
    def validate(value):
        if not re.fullmatch(pattern, value):
            raise ValueError("Invalid selector")
        return value
    return Annotated[str, StringConstraints(pattern=f"^{pattern}$", max_length=limit), AfterValidator(validate)]


Identifier = exact_text(IDENTIFIER, 255)
Resource = exact_text(RESOURCE, 512)
Currency = exact_text(CURRENCY, 3)
Cursor = exact_text(CURSOR, 70)
UsageDate = exact_text(ISO_DAY, 10)


class BillingArguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class EnvironmentSelection(BillingArguments):
    environment: Literal["TEST", "LIVE"]


class Window(BillingArguments):
    start: UsageDate
    end: UsageDate

    def dates(self):
        return date.fromisoformat(self.start), date.fromisoformat(self.end)

    @model_validator(mode="after")
    def bounded(self):
        start, end = self.dates()
        if not 1 <= (end - start).days <= MAX_DAYS:
            raise ValueError("Use a half-open Pacific charge-date window of 1 to 31 days")
        return self


class Selectors(BillingArguments):
    project: Identifier | None = None
    service: Identifier | None = None
    sku: Identifier | None = None


class Page(BillingArguments):
    limit: Annotated[int, Field(ge=1, le=MAX_ROWS)] = 15
    cursor: Cursor | None = None


class Daily(EnvironmentSelection, Window, Selectors, Page):
    pass


class Resources(Daily):
    resource_name: Resource | None = None
    resource_global_name: Resource | None = None


class Usage(EnvironmentSelection, Window, Selectors):
    source: SOURCE
    resource_name: Resource | None = None
    resource_global_name: Resource | None = None

    @model_validator(mode="after")
    def source_selectors(self):
        if self.source == "standard" and (self.resource_name or self.resource_global_name):
            raise ValueError("Resource selectors require Detailed billing")
        return self


class Compare(EnvironmentSelection, Selectors, Page):
    source: SOURCE
    baseline: Window
    comparison: Window
    group_by: Literal["total", "project", "service", "sku", "resource"]
    currency: Currency
    resource_name: Resource | None = None
    resource_global_name: Resource | None = None

    @model_validator(mode="after")
    def completed(self):
        today = pacific_date(datetime.now(timezone.utc))
        if self.baseline.dates()[1] > today or self.comparison.dates()[1] > today:
            raise ValueError("Both usage windows must be completed in Pacific Time")
        if self.source == "standard" and (self.group_by == "resource" or self.resource_name or self.resource_global_name):
            raise ValueError("Resource grouping and selectors require Detailed billing")
        return self


ARGUMENTS = dict(zip(METHODS, (EnvironmentSelection, Daily, Resources, Usage, Compare), strict=True))


class BillingError(ValueError):
    """A fixed caller-safe diagnostic."""


BILLING_REJECTIONS = frozenset((
    "Billing requires reconciled Pacific history for both sources.",
    "Billing continuation is invalid or stale. Begin a new report.",
    "Billing report unavailable for this approval.",
    "Billing response exceeds the page budget. Narrow the report.",
    "Billing response failed disclosure screening.",
    "Billing resource selector is outside the local approval or ambiguous.",
    "Billing window exceeds the locally approved limit.",
    "Local billing read unavailable. Review the private reader and approval.",
    "The local billing approval changed. Reconnect after operator review.",
))


def private_location(path):
    if path != outside_sync(path) or any((parent / ".git").exists() for parent in path.parents):
        raise ValueError("Billing files must be outside checkout and synced storage")


def reviewed_resources(entries):
    if type(entries) is not list:
        raise ValueError()
    identities = set()
    for entry in entries:
        fields(entry, RESOURCE_IDENTITY)
        project, name, global_name = (entry[key] for key in RESOURCE_IDENTITY)
        if not all(type(value) is str and len(value) <= limit and re.fullmatch(pattern, value)
                   and redact(value) == value
                   for value, pattern, limit in ((project, IDENTIFIER, 255), (name, RESOURCE, 512),
                                                  (global_name, RESOURCE, 512))):
            raise ValueError()
        if not global_name.startswith("//"):
            raise ValueError()
        identities.add((project, name, global_name))
    if len(identities) != len(entries):
        raise ValueError()
    return frozenset(identities)


@dataclass(frozen=True)
class BillingApproval:
    path: Path
    digest: str
    environment: str
    reports: frozenset
    scope: dict | None
    resource_identities: frozenset = frozenset()

    @classmethod
    def load(cls, path, environment):
        path = Path(path)
        private_location(path)
        raw = private_bytes(path, 32_768)
        data = json.loads(raw, object_pairs_hook=distinct_fields)
        fields(data, ("enabled", "environment"), ("reports", "scope", "resource_identities"))
        if type(data["enabled"]) is not bool or data["environment"] != environment:
            raise ValueError()
        if not data["enabled"]:
            return cls(path, digest(raw), environment, frozenset(), None)
        reports, scope = data["reports"], data["scope"]
        if type(reports) is not list or not reports or any(report not in METHODS for report in reports):
            raise ValueError()
        if len(set(reports)) != len(reports):
            raise ValueError()
        fields(scope, ("profile", "profile_sha256", "credential_sha256", "account"),
               ("max_rows", "max_window_days"))
        if not all(re.fullmatch(r"[a-f0-9]{64}", scope[key]) for key in ("profile_sha256", "credential_sha256")):
            raise ValueError()
        if not re.fullmatch(r"[A-Z0-9]{6}(?:-[A-Z0-9]{6}){2}", scope["account"]):
            raise ValueError()
        for key, maximum in (("max_rows", MAX_ROWS), ("max_window_days", MAX_DAYS)):
            if key in scope and (type(scope[key]) is not int or not 1 <= scope[key] <= maximum):
                raise ValueError()
        resources = reviewed_resources(data.get("resource_identities", []))
        return cls(path, digest(raw), environment, frozenset(reports), scope, resources)

    def reader(self):
        profile, credential = load_binding({**self.scope, "provider": "local_mysql"}, check_path=private_location)
        billing_reader_config(profile)
        database = "uk_aq_gcp_billing_" + self.environment.lower()
        if (profile["database"] != database or profile["user"] != database + "_reader" or
                profile["account"] != self.scope["account"] or len(credential.decode().removesuffix("\n")) < 12):
            raise ValueError()
        return profile, credential

    def check(self):
        if self.reports:
            if find_spec("pymysql") is None:
                raise ValueError()
            _, credential = self.reader()
            return digest(credential.decode().removesuffix("\n").encode())


def collection(cur, source, profile, freshness):
    state, metadata = billing_metadata(cur, source, profile["account"], freshness)
    if state is None:
        status = "no_collection_state"
    elif metadata["source_current"]:
        status = "current"
    elif not state["last_success_at"]:
        status = "no_success_recorded"
    else:
        status = "stale_or_failed"
    return {
        "collection_status": status,
        **metadata,
        "has_local_facts": metadata["first_day"] is not None,
        **({key: state[key] for key in (
            "last_attempt_at", "last_success_at", "watermark_at", "newest_export_time",
            "earliest_usage_date", "backfill_last_date", "reconciled_at",
        )} if state else {}),
        "last_attempt_has_error": bool(state["last_error_code"]) if state else None,
    }


def coverage(cur, source, account, window, metadata):
    start, end = window.dates()
    requested = {start + timedelta(days=i) for i in range((end - start).days)}
    observed = billing_dates(cur, source, account, start, end)
    completed = end <= pacific_date(datetime.now(timezone.utc))
    return {
        "start": start, "end": end, "days": len(requested), "scope": "billing_account",
        "observed_usage_dates": sorted(observed), "dates_without_facts": sorted(requested - observed),
        "completed_pacific_window": completed,
        "history_comparison_ready": completed and requested == observed and metadata["source_current"],
    }


def dimensions_sql(dimensions, *, detailed):
    # Hash TEXT resource dimensions for exact stable grouping independent of MySQL's TEXT sort prefix.
    resource_keys = {column: f"SHA2({column}, 256)" for column in RESOURCE_COLUMNS}
    names = [f"MIN(LEFT({column}, 513)) AS {column}" if column in resource_keys else column
             for column in dimensions]
    if not detailed:
        names.extend(f"MIN(LEFT({LABEL_COLUMNS[column]}, 161)) AS {LABEL_COLUMNS[column]}"
                     for column in dimensions if column in LABEL_COLUMNS)
    return [*names, "currency"], [*(resource_keys.get(column, column) for column in dimensions), "currency"]


def resource_selection(params, identities):
    name = getattr(params, "resource_name", None)
    global_name = getattr(params, "resource_global_name", None)
    if name is None and global_name is None:
        return None
    matches = [(project, short, path) for project, short, path in identities
               if (params.project in (None, project) and name in (None, short)
                   and global_name in (None, path))]
    if len(matches) != 1:
        raise BillingError("Billing resource selector is outside the local approval or ambiguous.")
    return matches[0]


def report_filters(profile, params, identity):
    selectors = params.model_dump(exclude_none=True, exclude=set(RESOURCE_COLUMNS))
    filters, args = billing_filters(profile, selectors)
    if identity:
        # Scope a short or global selector to the whole reviewed identity, including exact bytes.
        filters += "".join(f" AND BINARY {column} = BINARY %s" for column in RESOURCE_IDENTITY)
        args.extend(identity)
    return filters, args


def dimension_values(row, dimensions, *, detailed=False, identities=frozenset(), selected=None):
    values = {}
    disclose_dimensions = True
    if "resource_name" in dimensions:
        identity = tuple(row[key] for key in RESOURCE_IDENTITY)
        if identity[1:] == (None, None):
            values["resource_attribution"] = "unassigned"
        elif identity in identities:
            values["resource_attribution"] = "assigned"
        else:
            values["resource_attribution"] = "withheld"
            disclose_dimensions = False
    elif detailed and selected is None and dimensions != ("currency",):
        # A rolled-up group can include withheld resources. Its source labels and identifiers
        # cannot be safely related to one approved identity without changing the grouping.
        disclose_dimensions = False

    for column in dimensions:
        value = row[column]
        if not disclose_dimensions and column not in ("usage_date", "invoice_month", "currency"):
            values[column] = None
            continue
        if isinstance(value, str):
            pattern = (RESOURCE if column in RESOURCE_COLUMNS else CURRENCY if column == "currency"
                       else r"[0-9]{6}" if column == "invoice_month" else IDENTIFIER)
            limit = 512 if column in RESOURCE_COLUMNS else 255
            if len(value) > limit or not re.fullmatch(pattern, value) or redact(value) != value:
                value = REDACTED
        values[column] = value
        if not detailed and column in LABEL_COLUMNS:
            label = row[LABEL_COLUMNS[column]]
            values[LABEL_COLUMNS[column]] = prose(label) if len(label) <= 160 else REDACTED
    if not disclose_dimensions:
        values["dimensions_withheld"] = True
    return values


def daily_rows(cur, source, profile, params, offset, limit, identities, selected):
    table = BILLING_TABLES[source]
    dimensions = ("usage_date", "invoice_month", "project_id", "service_id", "sku_id")
    if source == "detailed":
        dimensions += RESOURCE_COLUMNS
    select, group = dimensions_sql(dimensions, detailed=source == "detailed")
    totals = [f"SUM({name}) AS {name}" for name in BILLING_MONEY]
    filters, args = report_filters(profile, params, selected)
    cur.execute(f"""SELECT {', '.join([*select, *totals])} FROM {table}
                    WHERE {BILLING_WINDOW} AND {filters}
                    GROUP BY {', '.join(group)} ORDER BY {', '.join(group)}
                    LIMIT %s OFFSET %s""", (*params.dates(), *args, limit + 1, offset))
    return [{**dimension_values(row, (*dimensions, "currency"), detailed=source == "detailed", identities=identities),
             **{key: int(row[key]) for key in BILLING_MONEY}}
            for row in cur.fetchall()]


def period_totals(row, prefix):
    if row[f"{prefix}_gross_cost_micros"] is None:
        return None
    return {name: int(row[f"{prefix}_{name}"]) for name in BILLING_MONEY}


def rounded(value):
    return format(value, ".6f")


def compare_values(row, windows):
    baseline = period_totals(row, "baseline")
    comparison = period_totals(row, "comparison")
    result = {"baseline": baseline, "comparison": comparison, "change_micros": None, "change_percent": None}
    if baseline is not None and comparison is not None:
        result["change_micros"] = {key: comparison[key] - baseline[key] for key in BILLING_MONEY}
        result["change_percent"] = {
            key: rounded(Decimal(result["change_micros"][key]) * 100 / abs(baseline[key])) if baseline[key] else None
            for key in BILLING_MONEY
        }
    if windows["baseline"]["days"] != windows["comparison"]["days"]:
        rates = {}
        for period, totals in (("baseline", baseline), ("comparison", comparison)):
            window = windows[period]
            rates[period] = (
                {key: rounded(Decimal(totals[key]) / window["days"]) for key in BILLING_MONEY}
                if totals is not None and not window["dates_without_facts"] else None
            )
        result["micros_per_requested_day"] = rates
    return result


def comparison_rows(cur, source, profile, params, windows, offset, limit, identities, selected):
    table = BILLING_TABLES[source]
    dimensions = GROUPS[params.group_by]
    select, group = dimensions_sql(dimensions, detailed=source == "detailed")
    totals = [f"SUM(CASE WHEN {BILLING_WINDOW} THEN {name} END) AS {period}_{name}"
              for period in ("baseline", "comparison") for name in BILLING_MONEY]
    baseline, comparison = params.baseline.dates(), params.comparison.dates()
    case_args = baseline * len(BILLING_MONEY) + comparison * len(BILLING_MONEY)
    filters, args = report_filters(profile, params, selected)
    cur.execute(f"""SELECT {', '.join([*select, *totals])} FROM {table}
                    WHERE (({BILLING_WINDOW}) OR ({BILLING_WINDOW})) AND {filters} AND currency = %s
                    GROUP BY {', '.join(group)} ORDER BY {', '.join(group)}
                    LIMIT %s OFFSET %s""", (*case_args, *baseline, *comparison, *args, params.currency,
                                           limit + 1, offset))
    return [{**dimension_values(row, (*dimensions, "currency"), detailed=source == "detailed",
                                 identities=identities, selected=selected), **compare_values(row, windows)}
            for row in cur.fetchall()]


def page_offset(cursor, snapshot):
    if not cursor:
        return 0
    offset, fingerprint = cursor.split(".")
    if not 1 <= int(offset) < MAX_OFFSET or fingerprint != snapshot:
        raise BillingError("Billing continuation is invalid or stale. Begin a new report.")
    return int(offset)


def report_page(result, rows, offset, limit, snapshot):
    count = min(len(rows), limit, MAX_OFFSET - offset)
    while True:
        following = offset + count
        more = count < len(rows)
        result.update(rows=rows[:count], more=more,
                      next_cursor=f"{following}.{snapshot}" if more and following < MAX_OFFSET else None,
                      page_limited_by=("offset_cap" if more and following == MAX_OFFSET else
                                       "response_bytes" if count < min(len(rows), limit) else None))
        if len(encode(result)) <= MAX_BYTES:
            return result
        if count <= 1:
            raise BillingError("Billing response exceeds the page budget. Narrow the report.")
        count -= 1


def read_report(method, params, approval):
    compare = method == "billing_compare"
    windows = {"baseline": params.baseline, "comparison": params.comparison} if compare else {"period": params}
    if method != "billing_status":
        maximum = approval.scope.get("max_window_days", 14)
        if any((end - start).days > maximum for start, end in (window.dates() for window in windows.values())):
            raise BillingError("Billing window exceeds the locally approved limit.")
    selected = resource_selection(params, approval.resource_identities)
    profile, credential = approval.reader()
    result_meta = {"environment": approval.environment, **PROVENANCE}
    with billing_snapshot(profile, credential, seconds=10) as (cur, freshness):
        if method == "billing_status":
            result = {**result_meta,
                      "sources": {source: collection(cur, source, profile, freshness) for source in BILLING_TABLES},
                      "limitations": LIMITATIONS}
        elif method == "billing_usage":
            result = {**result_meta, "status": "unsupported", "source": params.source,
                      "start": params.start, "end": params.end,
                      "reason": "The local billing facts store cost micros without billed usage quantities or units.",
                      "unavailable_quantities": ["cpu", "memory", "network_transfer"]}
        else:
            result = cost_report(cur, method, params, windows, approval, profile, freshness, selected, result_meta)
    secret = encode(credential.decode().removesuffix("\n"))[1:-1]
    if len(secret) < 12 or secret in encode(result):
        raise BillingError("Billing response failed disclosure screening.")
    return result


def cost_report(cur, method, params, windows, approval, profile, freshness, selected, result_meta):
    compare = method == "billing_compare"
    source = params.source if compare else "detailed" if method == "billing_resources" else "standard"
    metadata = collection(cur, source, profile, freshness)
    periods = {name: coverage(cur, source, profile["account"], window, metadata) for name, window in windows.items()}
    result = {**result_meta, "source": source, "amount_unit": "integer micros of row currency", "collection": metadata,
              "coverage": periods, "limitations": list(LIMITATIONS)}
    if source == "detailed":
        result["limitations"].append(
            "Withheld identities retain their original amounts and groups. Identical display fields can represent different groups."
        )
    if compare:
        result["group_by"] = params.group_by
        result["currency"] = params.currency
        result["limitations"].append(
            "Changes compare observed charges. A missing side stays null and window differences establish no causal savings."
        )
        if max(params.baseline.start, params.comparison.start) < min(params.baseline.end, params.comparison.end):
            result["limitations"].append("The requested usage windows overlap.")
    else:
        result["limitations"].append("Sum invoice months by usage date when a daily total across invoice periods is needed.")
    snapshot = digest(encode([result_meta, approval.digest, method, params.model_dump(exclude={"cursor"}), metadata, periods]))
    offset = page_offset(params.cursor, snapshot)
    limit = min(params.limit, approval.scope.get("max_rows", 100))
    identities = approval.resource_identities
    rows = (comparison_rows(cur, source, profile, params, periods, offset, limit, identities, selected) if compare else
            daily_rows(cur, source, profile, params, offset, limit, identities, selected))
    return report_page(result, rows, offset, limit, snapshot)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approval", required=True)
    parser.add_argument("--approval-sha256", required=True)
    parser.add_argument("--environment", required=True, choices=("TEST", "LIVE"))
    options = parser.parse_args()
    try:
        approval = BillingApproval.load(options.approval, options.environment)
        if approval.digest != options.approval_sha256:
            raise BillingError("The local billing approval changed. Reconnect after operator review.")
        request = json.loads(sys.stdin.buffer.read(32_769))
        method = request["method"]
        if method not in approval.reports:
            raise BillingError("Billing report unavailable for this approval.")
        params = ARGUMENTS[method].model_validate(request["params"])
        if params.environment != approval.environment:
            raise BillingError("Billing report unavailable for this approval.")
        result = {"ok": True, "result": read_report(method, params, approval)}
    except BillingError as exc:
        result = {"ok": False, "error": str(exc)}
    except EvidenceError as exc:
        error = str(exc) + "."
        result = {"ok": False, "error": error if error in BILLING_REJECTIONS else
                  "Local billing read unavailable. Review the private reader and approval."}
    except Exception:
        # Driver and validation diagnostics can include SQL, credentials or local paths.
        result = {"ok": False, "error": "Local billing read unavailable. Review the private reader and approval."}
    sys.stdout.buffer.write(encode(result) + b"\n")


if __name__ == "__main__":
    main()
