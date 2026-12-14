"""Shared charge-date calendar and read-side gate for the committed billing copy."""
from datetime import timezone
from zoneinfo import ZoneInfo

DATE_BASIS = "America/Los_Angeles"
GENERATION = "pacific-v2-micros-csv-gzip"
PROVENANCE = {"usage_date_basis": DATE_BASIS, "billing_generation": GENERATION}
PACIFIC = ZoneInfo(DATE_BASIS)
TABLES = {"standard": "daily_costs", "detailed": "resource_daily_costs"}


def pacific_date(instant):
    # Collector and MySQL DATETIME values are naive UTC.
    return (instant if instant.tzinfo else instant.replace(tzinfo=timezone.utc)).astimezone(PACIFIC).date()


def billing_ready(cur, account):
    cur.execute("SELECT * FROM sync_state")
    ready = {row["source_kind"] for row in cur.fetchall()
             if all(row.get(key) == value for key, value in PROVENANCE.items())
             and row.get("billing_account_id") == account and row.get("reconciled_at")
             and row["watermark_at"] and row["last_success_at"] and row["backfill_cutoff"]
             and row["backfill_next_date"] and row["backfill_last_date"]
             and row["backfill_next_date"] > row["backfill_last_date"]}
    if ready != set(TABLES):
        return False
    for table in TABLES.values():
        cur.execute(f"SELECT DISTINCT billing_account_id FROM {table} LIMIT 2")
        if {row["billing_account_id"] for row in cur.fetchall()} != {account}:
            return False
    return True
