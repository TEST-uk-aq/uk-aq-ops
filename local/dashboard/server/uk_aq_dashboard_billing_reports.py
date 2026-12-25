"""Server-side aggregation, disclosure and pagination for the local Billing page."""

from datetime import date
from decimal import Decimal
import re

from uk_aq_dashboard_billing_periods import (
    DAY, bucket_calendar, comparison_windows, invalid, invoice_month,
    month_start, selected_window, shift_month, Window,
)
from uk_aq_dashboard_billing_store import (
    BillingError, MONEY, RESOURCE_FIELDS, TABLES, collection_state, next_schedule, recent_runs,
)

from billing_generation import PROVENANCE, pacific_date

PAGE_SIZE = 25
CSV_MAX_ROWS = 10_000
CSV_DAILY_MAX_DAYS = 31
OPTION_LIMIT = 500
CHART_GROUPS = 8
UK_STANDARD_VAT_PERCENT = 20
OPERATIONAL_COSTS = "cost_type NOT IN ('tax', 'rounding_error')"
DIMENSIONS = {
    "project": ("project_id", "project_name"),
    "service": ("service_id", "service_description"),
    "sku": ("sku_id", "sku_description"),
}
# Stable service IDs verified against the Standard and Detailed billing summaries.
RESOURCE_SERVICE_CATEGORIES = {
    "EE82-7A5E-871C": ("secret-manager", "Secret Manager"),
    "24E6-581D-38E5": ("bigquery", "BigQuery"),
    "A1E8-BE35-7EBC": ("cloud-pubsub", "Cloud Pub/Sub"),
    "5490-F7B7-8DF6": ("cloud-logging", "Cloud Logging"),
}
RESOURCE_SERVICE_LABELS = dict(RESOURCE_SERVICE_CATEGORIES.values())
SPECIAL_LABELS = {
    **RESOURCE_SERVICE_LABELS,
    "unassigned": "Unassigned resource",
    "withheld": "Withheld resources",
    "account": "Account-level charges",
    "account-unassigned": "Account-level charges · unassigned resource",
    "account-withheld": "Account-level charges · withheld resource",
    "total": "Total",
    "other": "Other groups",
}
CHART_SPECIALS = ("unassigned", "withheld", "account", "account-unassigned", "account-withheld",
                  *RESOURCE_SERVICE_LABELS)
CHART_SPECIAL_SQL = ", ".join(f"'{key}'" for key in CHART_SPECIALS)
CHART_MAX_CELLS = 480 * (CHART_GROUPS + len(CHART_SPECIALS) + 1)


def fetch(cur, sql, args=()):
    cur.execute(sql, args)
    return cur.fetchall()


def money(row):
    return {key: None if row[key] is None else str(int(row[key])) for key in MONEY}


def sums(calculated_vat=False):
    if not calculated_vat:
        return ", ".join(f"SUM({column}) AS {column}" for column in MONEY)
    factor = Decimal(1) + Decimal(UK_STANDARD_VAT_PERCENT) / 100
    # Round signed components per source fact to integer micros, then sum them.
    # This keeps net = gross + credits and gives the same amounts at every reporting grain.
    gross, credit = (f"CASE WHEN cost_type = 'regular' "
                     f"THEN ROUND(CAST({column} AS DECIMAL(30, 0)) * {factor:f}, 0) ELSE {column} END"
                     for column in MONEY[:2])
    return (f"SUM({gross}) AS gross_cost_micros, SUM({credit}) AS credit_micros, "
            f"SUM(({gross}) + ({credit})) AS net_cost_micros")


def vat_metadata(reader, basis, currency, requested):
    available = basis == "usage" and currency == "GBP" and reader.uk_standard_vat
    if basis == "invoice":
        mode = "invoice_export"
    elif requested == "exclude":
        mode = "excluded"
    elif available:
        mode = "calculated_uk_standard"
    else:
        mode = "unavailable"
    return {"requested": requested, "mode": mode, "available": available,
            "rate_percent": UK_STANDARD_VAT_PERCENT if mode == "calculated_uk_standard" else None}


def basis_column(basis):
    return "invoice_month" if basis == "invoice" else "usage_date"


def date_condition(basis):
    column = basis_column(basis)
    return f"{column} >= %s AND {column} < %s"


def display_period(window, basis, today):
    count = window.count(basis)
    end = (shift_month(window.stop, -1) if basis == "invoice" else window.stop - DAY) if count else None
    render = invoice_month if basis == "invoice" else date.isoformat
    return {"start": render(window.start), "end": render(end) if end else None, "requested": count,
            "partial_today": basis == "usage" and window.start <= today < window.stop}


def coverage(cur, source, reader, window, basis, currency, today):
    column = basis_column(basis)
    filters = f"billing_account_id = %s AND {date_condition(basis)}"
    args = (reader.account, *window.parameters(basis))
    if currency:
        filters += " AND currency = %s"
        args += (currency,)
    unit = "MONTH" if basis == "invoice" else "DAY"
    value = f"CAST(CONCAT({column}, '01') AS DATE)" if basis == "invoice" else column
    rows = fetch(cur, f"""WITH observed_dates AS (
        SELECT DISTINCT {value} AS observed FROM {TABLES[source]} WHERE {filters}
    ), date_sequence AS (
        SELECT observed, LEAD(observed) OVER (ORDER BY observed) AS next_observed FROM observed_dates
    ), bounds AS (
        SELECT MIN(observed) AS first_observed, MAX(observed) AS last_observed, COUNT(*) AS observed
        FROM observed_dates
    )
    SELECT bounds.*, DATE_ADD(date_sequence.observed, INTERVAL 1 {unit}) AS gap_start,
           DATE_SUB(date_sequence.next_observed, INTERVAL 1 {unit}) AS gap_end
    FROM bounds LEFT JOIN date_sequence
      ON date_sequence.next_observed > DATE_ADD(date_sequence.observed, INTERVAL 1 {unit})
    ORDER BY gap_start LIMIT 2049""", args)
    if len(rows) > 2048:
        raise BillingError(422, "BILLING_COVERAGE_LIMIT", "Too many coverage gaps. Select a shorter range.")
    first, last, count = (rows[0][key] for key in ("first_observed", "last_observed", "observed"))
    gaps = [(row["gap_start"], row["gap_end"]) for row in rows if row["gap_start"]]
    render = invoice_month if basis == "invoice" else date.isoformat
    last_requested = shift_month(window.stop, -1) if basis == "invoice" else window.stop - DAY
    if not first:
        if window.start < window.stop:
            gaps.append((window.start, last_requested))
    else:
        if window.start < first:
            previous = shift_month(first, -1) if basis == "invoice" else first - DAY
            gaps.insert(0, (window.start, previous))
        following = shift_month(last, 1) if basis == "invoice" else last + DAY
        if following < window.stop:
            gaps.append((following, last_requested))
    return {**display_period(window, basis, today), "observed": count,
            "first_observed": render(first) if first else None, "last_observed": render(last) if last else None,
            "missing": [[render(start), render(end)] for start, end in gaps]}


def history_bounds(cur, source, reader, basis, currency=None):
    column = basis_column(basis)
    filters = "billing_account_id = %s"
    args = (reader.account,)
    if currency:
        filters += " AND currency = %s"
        args += (currency,)
    rows = fetch(cur, f"SELECT MIN({column}) AS first_day, MAX({column}) AS last_day FROM {TABLES[source]} "
                      f"WHERE {filters}", args)
    first, last = rows[0]["first_day"], rows[0]["last_day"]
    if basis == "invoice" and first:
        return tuple(date(int(value[:4]), int(value[4:]), 1) for value in (first, last))
    return first, last


def dimension_key(group):
    column = DIMENSIONS[group][0]
    return f"COALESCE(SHA2(BINARY NULLIF({column}, ''), 256), 'account')"


def group_projection(group, reader):
    if group in DIMENSIONS:
        column, label = DIMENSIONS[group]
        display = (f"CASE WHEN NULLIF({column}, '') IS NULL THEN 'Account-level charges' "
                   f"WHEN NULLIF({label}, '') IS NULL OR {label} = {column} THEN LEFT({column}, 255) "
                   f"ELSE CONCAT(LEFT({label}, 180), ' · ', LEFT({column}, 255)) END")
        return dimension_key(group), display, ()
    if group == "total":
        return "'total'", "''", ()
    condition = " AND ".join(f"BINARY {column} = BINARY %s" for column in RESOURCE_FIELDS)
    identity_branches = " ".join(f"WHEN {condition} THEN %s" for _ in reader.resources)
    service_branches = " ".join("WHEN BINARY service_id = BINARY %s THEN %s"
                                for _ in RESOURCE_SERVICE_CATEGORIES)
    unassigned = "NULLIF(resource_name, '') IS NULL AND NULLIF(resource_global_name, '') IS NULL"
    account = "NULLIF(project_id, '') IS NULL"
    key = (f"CASE WHEN {account} AND {unassigned} THEN 'account-unassigned' "
           f"WHEN {account} THEN 'account-withheld' {service_branches} "
           f"WHEN {unassigned} THEN 'unassigned' {identity_branches} ELSE 'withheld' END")
    service_args = tuple(value for service_id, (category, _) in RESOURCE_SERVICE_CATEGORIES.items()
                         for value in (service_id, category))
    identity_args = tuple(value for key, identity in reader.resources.items() for value in (*identity, key))
    return key, "''", service_args + identity_args


def label_for(group, row, reader):
    key = row["group_key"]
    if key in SPECIAL_LABELS:
        return SPECIAL_LABELS[key]
    if group == "resource":
        # The paired identity is only obtained from the private dashboard allowlist.
        project, name, global_name = reader.resources[key]
        return f"{name} · {project} · {global_name}"
    return row["label"] or "Unnamed"


def filters_for(reader, params, currency):
    filters = ["billing_account_id = %s", "currency = %s"]
    args = [reader.account, currency]
    for group, (column, _) in DIMENSIONS.items():
        if group not in params:
            continue
        key = params[group]
        if key == "account" and group == "project":
            filters.append(f"NULLIF({column}, '') IS NULL")
        elif re.fullmatch(r"[0-9a-f]{64}", key):
            filters.append(f"{dimension_key(group)} = %s")
            args.append(key)
        else:
            raise invalid()
    if "resource" in params:
        key = params["resource"]
        if key not in reader.resources:
            raise invalid("This resource is outside the reviewed Billing display scope.")
        for column, value in zip(RESOURCE_FIELDS, reader.resources[key]):
            filters.append(f"BINARY {column} = BINARY %s")
            args.append(value)
    return " AND ".join(filters), tuple(args)


def choice_rows(cur, group, reader, source, currency, selected=None):
    key, label, project_args = group_projection(group, reader)
    condition = "billing_account_id = %s" + (" AND currency = %s" if currency else "")
    args = (reader.account, currency) if currency else (reader.account,)
    if group == "resource":
        having = "HAVING CHAR_LENGTH(group_key) = 64"
    else:
        having = ""
    query = f"""SELECT {key} AS group_key, MIN({label}) AS label FROM {TABLES[source]}
                WHERE {condition} GROUP BY group_key {having}"""
    rows = fetch(cur, query + " ORDER BY label, group_key LIMIT %s", (*project_args, *args, OPTION_LIMIT + 1))
    limited = len(rows) > OPTION_LIMIT
    rows = rows[:OPTION_LIMIT]
    if selected and all(row["group_key"] != selected for row in rows):
        # Keep an active selection reachable even when it sorts beyond the selector limit.
        matched = fetch(cur, f"SELECT * FROM ({query}) AS choices WHERE group_key = %s LIMIT 1",
                        (*project_args, *args, selected))
        rows.extend(matched)
    items = [{"key": row["group_key"], "label": label_for(group, row, reader)} for row in rows]
    if group == "resource":
        items.sort(key=lambda item: (item["label"], item["key"]))
    return {"limited": limited, "items": items}


def validate_dimension_filters(cur, reader, params):
    for group in DIMENSIONS:
        value = params.get(group)
        if value is None:
            continue
        condition = f"billing_account_id = %s AND {dimension_key(group)} = %s"
        exists = " OR ".join(
            f"EXISTS (SELECT 1 FROM {table} WHERE {condition})" for table in TABLES.values()
        )
        found = fetch(cur, f"SELECT ({exists}) AS known", (reader.account, value) * len(TABLES))[0]
        if not found["known"]:
            raise invalid("A selected Billing filter is no longer available.")


def currencies_for(cur, reader, source):
    rows = fetch(cur, f"""SELECT currency, MAX(preferred) AS preferred FROM (
        SELECT DISTINCT currency, 1 AS preferred FROM {TABLES[source]} WHERE billing_account_id = %s
        UNION ALL
        SELECT DISTINCT currency, 0 AS preferred FROM {TABLES["standard" if source == "detailed" else "detailed"]}
        WHERE billing_account_id = %s
    ) AS available GROUP BY currency ORDER BY currency LIMIT 65""", (reader.account, reader.account))
    if len(rows) > 64 or any(not re.fullmatch(r"[A-Z]{3}", row["currency"]) for row in rows):
        raise BillingError(503, "BILLING_CURRENCY_DATA", "Local billing currencies failed validation.")
    currencies = [row["currency"] for row in rows]
    preferred = [row["currency"] for row in rows if row["preferred"]]
    choices = preferred or currencies
    return currencies, "GBP" if "GBP" in choices else next(iter(choices), None)


def grouped_sql(group, reader, table, basis, window, where, args, period, calculated_vat):
    key, label, key_args = group_projection(group, reader)
    sql = f"""SELECT {period} AS period_id, {key} AS group_key, MIN({label}) AS label, {sums(calculated_vat)}
              FROM {table} WHERE {date_condition(basis)} AND {where} GROUP BY group_key"""
    return sql, (*key_args, *window.parameters(basis), *args)


def breakdown(cur, reader, source, group, basis, selected, compare, where, args, params, export, calculated_vat):
    windows = [selected, *compare] if compare else [selected]
    components = [grouped_sql(group, reader, TABLES[source], basis, window, where, args, idx, calculated_vat)
                  for idx, window in enumerate(windows)]
    union = " UNION ALL ".join(sql for sql, _ in components)
    sql_args = tuple(arg for _, values in components for arg in values)
    comparison_money = ("net_cost_micros",)
    columns = [f"SUM(CASE WHEN period_id = 0 THEN {key} END) AS {key}" for key in MONEY]
    if compare:
        columns += [f"SUM(CASE WHEN period_id = {idx} THEN {key} END) AS {prefix}_{key}"
                    for idx, prefix in ((1, "matched"), (2, "baseline")) for key in comparison_money]
    rollup = f"""WITH grouped AS ({union}), breakdown AS (
        SELECT group_key, COALESCE(MIN(CASE WHEN period_id = 0 THEN label END), MIN(label)) AS label,
               {', '.join(columns)} FROM grouped GROUP BY group_key
    )"""
    sort = params.get("sort", "net_cost_micros")
    direction = params.get("direction", "desc").upper()
    order = f"({sort} IS NULL), {sort} {direction}, group_key ASC"
    if sort == "label" and group == "resource":
        # Sort by the same category or reviewed tuple label used for display.
        clauses = [f"WHEN '{name}' THEN %s" for name in CHART_SPECIALS]
        labels = [SPECIAL_LABELS[name] for name in CHART_SPECIALS]
        for key, identity in reader.resources.items():
            clauses.append("WHEN %s THEN %s")
            project, name, global_name = identity
            labels.extend((key, f"{name} · {project} · {global_name}"))
        order = f"CASE group_key {' '.join(clauses)} ELSE '' END {direction}, group_key ASC"
        order_args = tuple(labels)
    else:
        order_args = ()
    count = fetch(cur, rollup + " SELECT COUNT(*) AS n FROM breakdown", sql_args)[0]["n"]
    if export and count > CSV_MAX_ROWS:
        raise BillingError(422, "BILLING_CSV_LIMIT", "The CSV exceeds 10,000 rows. Narrow the report and export again.")
    offset = 0 if export else min(int(params.get("page", "1")) - 1, max(0, (count - 1) // PAGE_SIZE)) * PAGE_SIZE
    rows = fetch(cur, rollup + f" SELECT * FROM breakdown ORDER BY {order} LIMIT %s OFFSET %s",
                 (*sql_args, *order_args, CSV_MAX_ROWS if export else PAGE_SIZE, offset))
    for row in rows:
        row["label"] = label_for(group, row, reader)
        for column in ("matched_net_cost_micros", "baseline_net_cost_micros"):
            if column in row and row[column] is not None:
                row[column] = str(int(row[column]))
        row.update(money(row))
    return {"rows": rows, "total": count, "page": 1 + offset // PAGE_SIZE, "page_size": PAGE_SIZE}


def daily_breakdown(cur, reader, source, group, basis, window, where, args, breakdown_rows, calculated_vat):
    """CSV rows for every group by usage date, without chart buckets or its Other aggregate."""
    if basis != "usage" or window.count(basis) > CSV_DAILY_MAX_DAYS:
        return []
    key, _, key_args = group_projection(group, reader)
    rows = fetch(cur, f"""SELECT usage_date, {key} AS group_key, {sums(calculated_vat)}
        FROM {TABLES[source]} WHERE {date_condition(basis)} AND {where}
        GROUP BY usage_date, group_key LIMIT %s""",
                 (*key_args, *window.parameters(basis), *args, CSV_MAX_ROWS + 1))
    if len(rows) > CSV_MAX_ROWS:
        raise BillingError(422, "BILLING_CSV_LIMIT", "The CSV exceeds 10,000 rows. Narrow the report and export again.")
    # Reuse the breakdown labels so each daily row matches the row it adds up to.
    labels = {row["group_key"]: row["label"] for row in breakdown_rows}
    daily = [{"usage_date": row["usage_date"].isoformat(), "group_key": row["group_key"],
              "label": labels[row["group_key"]], **money(row)} for row in rows]
    return sorted(daily, key=lambda row: (row["usage_date"], row["label"], row["group_key"]))


def chart(cur, reader, source, group, basis, window, granularity, where, args, measure, calculated_vat):
    key, label, key_args = group_projection(group, reader)
    bucket = {
        "daily": "usage_date",
        "weekly": "DATE_SUB(usage_date, INTERVAL WEEKDAY(usage_date) DAY)",
        "monthly": "DATE_SUB(usage_date, INTERVAL (DAYOFMONTH(usage_date) - 1) DAY)",
    }[granularity]
    if basis == "invoice":
        bucket = "CAST(CONCAT(invoice_month, '01') AS DATE)"
    rows = fetch(cur, f"""WITH cells AS (
        SELECT {bucket} AS bucket, {key} AS group_key, MIN({label}) AS label, {sums(calculated_vat)}
        FROM {TABLES[source]} WHERE {date_condition(basis)} AND {where} GROUP BY bucket, group_key
    ), top_groups AS (
        SELECT group_key FROM cells WHERE group_key NOT IN ({CHART_SPECIAL_SQL})
        GROUP BY group_key ORDER BY SUM(ABS({measure})) DESC, group_key ASC LIMIT %s
    ), chart_cells AS (
        SELECT cells.*, CASE WHEN top_groups.group_key IS NOT NULL
             OR cells.group_key IN ({CHART_SPECIAL_SQL})
             THEN cells.group_key ELSE 'other' END AS chart_key
        FROM cells LEFT JOIN top_groups USING (group_key)
    )
    SELECT bucket, chart_key AS group_key, MIN(label) OVER (PARTITION BY chart_key) AS display_label,
           {', '.join(MONEY)}
    FROM (
        SELECT bucket, chart_key, MIN(label) AS label, {sums()} FROM chart_cells GROUP BY bucket, chart_key
    ) AS plotted ORDER BY bucket, chart_key LIMIT %s""",
                 (*key_args, *window.parameters(basis), *args, CHART_GROUPS, CHART_MAX_CELLS + 1))
    if len(rows) > CHART_MAX_CELLS:
        raise BillingError(422, "BILLING_CHART_LIMIT", "The chart exceeds capacity. Narrow the report.")
    groups = {row["group_key"]: label_for(group, {**row, "label": row["display_label"]}, reader) for row in rows}
    # Retain observed zero buckets, but omit category series with no gross, credit or net amounts.
    nonzero_groups = {row["group_key"] for row in rows if any(row[column] for column in MONEY)}
    ordered = sorted(groups.keys() - SPECIAL_LABELS.keys()) + [
        key for key in SPECIAL_LABELS if key in groups
        and (key not in RESOURCE_SERVICE_LABELS or key in nonzero_groups)
    ]
    return {"series": [{"key": key, "label": groups[key]} for key in ordered],
            "cells": [{"bucket": row["bucket"], "group_key": row["group_key"], **money(row)} for row in rows]}


def totals(cur, source, basis, window, where, args, calculated_vat):
    row = fetch(cur, f"SELECT {sums(calculated_vat)} FROM {TABLES[source]} WHERE {date_condition(basis)} AND {where}",
                (*window.parameters(basis), *args))[0]
    return money(row)


def cost_types(cur, source, basis, window, where, args, calculated_vat):
    rows = fetch(cur, f"""SELECT cost_type, {sums(calculated_vat)} FROM {TABLES[source]}
        WHERE {date_condition(basis)} AND {where} GROUP BY cost_type ORDER BY cost_type LIMIT 65""",
                 (*window.parameters(basis), *args))
    if len(rows) > 64:
        raise BillingError(422, "BILLING_COST_TYPE_LIMIT", "Too many cost types. Select a narrower range.")
    return [{"cost_type": row["cost_type"], **money(row)} for row in rows]


def report(cur, reader, params, now, export=False):
    group, basis = params.get("group", "resource"), params.get("basis", "usage")
    source = "detailed" if group == "resource" or "resource" in params else "standard"
    measure = params.get("measure", "net_cost_micros")
    currencies, default_currency = currencies_for(cur, reader, source)
    currency = params.get("currency")
    if currency and currency not in currencies:
        raise invalid("The selected currency is unavailable.")
    currency = currency or default_currency
    today = now.date() if basis == "invoice" else pacific_date(now)
    where, args = filters_for(reader, params, currency)
    operational_where = f"{where} AND {OPERATIONAL_COSTS}"
    report_where = where if basis == "invoice" else operational_where
    vat = vat_metadata(reader, basis, currency, params.get("vat", "include"))
    calculated_vat = vat["mode"] == "calculated_uk_standard"
    validate_dimension_filters(cur, reader, params)
    bounds = history_bounds(cur, source, reader, basis, currency)
    window = selected_window(params, basis, today, bounds)
    comparison, note = comparison_windows(params, basis, window, today)
    if window.count(basis) > (1200 if basis == "invoice" else 50_000):
        raise BillingError(422, "BILLING_WINDOW_LIMIT", "The report window is too long. Select a shorter range.")
    selected_coverage = coverage(cur, source, reader, window, basis, currency, today)
    meta = {**PROVENANCE, "as_of": now, "source": source, "basis": basis, "group": group, "currency": currency,
            "units": "micros", "coverage": selected_coverage, "measure": measure, "vat": vat,
            "resource_scope": "reviewed_resource" if "resource" in params else "all_resources"}
    table = breakdown(cur, reader, source, group, basis, window, comparison, report_where, args, params, export, calculated_vat)
    comparison_payload = None
    if comparison:
        comparison_payload = {"note": note}
        for name, part in zip(("selected", "baseline"), comparison):
            comparison_payload[name] = {
                "coverage": coverage(cur, source, reader, part, basis, currency, today),
                "totals": totals(cur, source, basis, part, report_where, args, calculated_vat),
            }
    selected_totals = totals(cur, source, basis, window, report_where, args, calculated_vat)
    types = cost_types(cur, source, basis, window, report_where, args, calculated_vat)
    if export:
        daily = daily_breakdown(cur, reader, source, group, basis, window, report_where, args,
                                table["rows"], calculated_vat)
        return {**meta, "table": table, "comparison": comparison_payload, "totals": selected_totals,
                "cost_types": types, "daily": daily}

    current = month_start(today)
    current_stop = shift_month(current, 1) if basis == "invoice" else today + DAY
    month_totals = {}
    month_where = "billing_account_id = %s AND currency = %s"
    if basis == "usage":
        month_where += f" AND {OPERATIONAL_COSTS}"
    for name, part in (("current", Window(current, current_stop)), ("previous", Window(shift_month(current, -1), current))):
        month_totals[name] = {"period": display_period(part, basis, today),
                              **totals(cur, "standard", basis, part,
                                       month_where, (reader.account, currency), calculated_vat)}
    granularity, buckets = bucket_calendar(window, basis, params.get("granularity", "auto"),
                                            params.get("preset", "current"))
    options = {value: choice_rows(cur, value, reader, source, currency, params.get(value)) for value in DIMENSIONS}
    options["resource"] = choice_rows(cur, "resource", reader, "detailed", currency, params.get("resource"))
    return {**meta, "currencies": currencies, "table": table, "totals": selected_totals, "comparison": comparison_payload,
            "cost_types": types,
            "account_months": month_totals, "collection": collection_state(cur, source, now),
            "options": options, "chart": {"granularity": granularity, "buckets": buckets,
                                          **chart(cur, reader, source, group, basis, window,
                                                  granularity, operational_where, args, measure, calculated_vat)}}


def collection(cur, reader, now):
    sources = {}
    for source in TABLES:
        bounds = history_bounds(cur, source, reader, "usage")
        history = (coverage(cur, source, reader, Window(bounds[0], bounds[1] + DAY), "usage", None, pacific_date(now))
                   if bounds[0] else None)
        sources[source] = {**collection_state(cur, source, now), "history": history,
                           "runs": recent_runs(cur, source)}
    return {**PROVENANCE, "as_of": now, "next_expected": next_schedule(now), "sources": sources}
