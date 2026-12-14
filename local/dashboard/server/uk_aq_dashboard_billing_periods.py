"""Pacific usage and invoice calendar windows for local billing reports."""

from dataclasses import dataclass
from datetime import date, timedelta
import re

from uk_aq_dashboard_billing_store import BillingError

DAY = timedelta(days=1)
ROLLING = {"last7": 7, "last30": 30, "last90": 90}
PRESETS = {"current", "previous", "all", "custom", *ROLLING}


def invalid(message="Check the Billing report filters."):
    return BillingError(400, "BILLING_FILTER_INVALID", message)


def month_start(day):
    return day.replace(day=1)


def shift_month(day, months):
    year, month = divmod(day.year * 12 + day.month - 1 + months, 12)
    return date(year, month + 1, 1)


def invoice_month(day):
    return f"{day.year:04d}{day.month:02d}"


def parse_bound(value, basis):
    pattern = r"[0-9]{4}-[0-9]{2}" if basis == "invoice" else r"[0-9]{4}-[0-9]{2}-[0-9]{2}"
    if not re.fullmatch(pattern, value or ""):
        raise invalid("Enter both dates for the selected date basis.")
    try:
        return date.fromisoformat(value + "-01" if basis == "invoice" else value)
    except ValueError:
        raise invalid("Enter valid calendar dates.") from None


@dataclass(frozen=True)
class Window:
    start: date
    stop: date

    def count(self, basis):
        if basis == "invoice":
            return (self.stop.year - self.start.year) * 12 + self.stop.month - self.start.month
        return (self.stop - self.start).days

    def parameters(self, basis):
        if basis == "invoice":
            return invoice_month(self.start), invoice_month(self.stop)
        return self.start, self.stop


def custom_window(params, basis, today, prefix=""):
    start = parse_bound(params.get(prefix + "start"), basis)
    end = parse_bound(params.get(prefix + "end"), basis)
    last = month_start(today) if basis == "invoice" else today
    if end > last or start > end or start.year < 1900:
        raise invalid("Enter an ordered historical range within the available calendar.")
    stop = shift_month(end, 1) if basis == "invoice" else end + DAY
    return Window(start, stop)


def selected_window(params, basis, today, bounds):
    preset = params.get("preset", "current")
    current_month = month_start(today)
    if preset == "current":
        return Window(current_month, shift_month(current_month, 1) if basis == "invoice" else today + DAY)
    if preset == "previous":
        return Window(shift_month(current_month, -1), current_month)
    if preset == "custom":
        return custom_window(params, basis, today)
    if preset == "all":
        if not bounds[0]:
            return Window(current_month, current_month)
        stop = shift_month(bounds[1], 1) if basis == "invoice" else bounds[1] + DAY
        return Window(bounds[0], stop)
    if preset in ROLLING and basis == "usage":
        return Window(today - ROLLING[preset] * DAY, today)
    raise invalid("Invoice reports use whole calendar invoice months.")


def comparison_windows(params, basis, selected, today):
    mode = params.get("compare", "none")
    if mode == "none":
        return None, None
    if mode == "custom":
        baseline = custom_window(params, basis, today, "baseline_")
    else:
        baseline = None

    if basis == "invoice":
        if baseline is None:
            baseline = Window(shift_month(selected.start, -selected.count(basis)), selected.start)
        return (selected, baseline), None

    completed = Window(min(selected.start, today), min(selected.stop, today))
    note = "The partial current Pacific day is excluded from the comparison." if completed != selected else None
    # Calendar comparisons also apply when a custom range is exactly a month.
    current_month = month_start(today)
    calendar = completed.start.day == 1 and completed.stop == shift_month(completed.start, 1)
    if baseline is None and completed.start == current_month and completed.stop == today:
        prior = shift_month(current_month, -1)
        desired_stop = prior + completed.count(basis) * DAY
        baseline = Window(prior, min(desired_stop, current_month))
        if desired_stop > current_month:
            note = " ".join(filter(None, (note, "The baseline is clipped to the shorter preceding month.")))
    elif baseline is None and calendar:
        baseline = Window(shift_month(completed.start, -1), completed.start)
    elif baseline is None:
        baseline = Window(completed.start - completed.count(basis) * DAY, completed.start)

    if baseline.stop > today:
        baseline = Window(min(baseline.start, today), today)
        note = "The partial current Pacific day is excluded from both comparison windows."
    return (completed, baseline), note


def bucket_calendar(window, basis, requested, preset):
    effective = requested
    if basis == "invoice":
        effective = "monthly"
    elif requested == "auto":
        effective = "monthly" if preset == "all" or window.count(basis) > 92 else "daily"
    if effective == "daily" and window.count(basis) > 120:
        effective = "weekly"
    if effective == "weekly" and window.count(basis) > 830:
        effective = "monthly"

    if effective == "monthly":
        current = month_start(window.start)
    elif effective == "weekly":
        current = window.start - window.start.weekday() * DAY
    else:
        current = window.start
    buckets = []
    while window.start < window.stop and current < window.stop:
        if len(buckets) >= 480:
            raise BillingError(422, "BILLING_CHART_LIMIT", "The chart exceeds 480 months. Select a shorter date range.")
        buckets.append(current.isoformat())
        current = shift_month(current, 1) if effective == "monthly" else current + DAY * (7 if effective == "weekly" else 1)
    return effective, buckets
