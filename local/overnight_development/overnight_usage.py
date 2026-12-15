"""Deterministic allowance and token accounting. No provider requests."""
from datetime import date, datetime, timedelta
from decimal import Decimal
import json
import math
import time

from overnight_policy import LONDON, WINDOWS, PolicyError, canonical, clean, contains_secret, integer, keys, slug, utc

PHASES = ("design", "implementation", "review", "rework")
RATE_DATE = "2026-12-14"
RATE_SOURCE = "https://developers.openai.com/codex/pricing"
# Approved TEST System Docs e27d6a5, credits per million tokens at Standard speed.
RATES = {"gpt-6.2-sol": ("50", "2.5", "250"), "gpt-6-luna": ("2.5", "0.25", "12.5")}
COUNTERS = {"input": "inputTokens", "cached_input": "cachedInputTokens", "output": "outputTokens",
            "reasoning": "reasoningOutputTokens", "cache_write": "cacheWriteInputTokens"}
BILLABLE = ("input", "cached_input", "output")


def counters(value, *, wire=False):
    if not isinstance(value, dict):
        return None
    result = {}
    for name, field in COUNTERS.items():
        number = value.get(field if wire else name)
        if number is not None and (type(number) is not int or not 0 <= number <= 2**53 - 1):
            return None
        result[name] = number
    if any(result[name] is None for name in BILLABLE):
        return None
    if (result["cached_input"] > result["input"] or
            (result["reasoning"] is not None and result["reasoning"] > result["output"])):
        return None
    return result


def difference(total, previous):
    return {name: total[name] - previous[name] if total[name] is not None and previous[name] is not None else None
            for name in COUNTERS}


class TurnTokens:
    """The first increment anchors this turn even after resume. Later snapshots telescope."""
    def __init__(self):
        self.base = self.total = None
        self.seen = set()
        self.invalid = False

    def observe(self, value):
        usage = value if isinstance(value, dict) else {}
        total = counters(usage.get("total"), wire=True)
        last = counters(usage.get("last"), wire=True)
        if total is None or last is None:
            self.invalid = True
            return
        signature = tuple(total.values())
        if signature in self.seen:
            return
        if len(self.seen) >= 2048:
            self.invalid = True
            return
        self.seen.add(signature)
        preceding = self.total if self.total is not None else difference(total, last)
        step = difference(total, preceding)
        if (any(value is not None and value < 0 for value in preceding.values()) or
                any(value is not None and (value < 0 or value < (last[name] or 0)) for name, value in step.items())):
            self.invalid = True
            return
        if self.base is None:
            self.base = preceding
        self.total = total

    def report(self):
        if self.total is None:
            return None
        delta = difference(self.total, self.base)
        return counters(delta) if not self.invalid else None


def equivalent(tokens, model, speed):
    rates = RATES.get(model)
    if not tokens or not rates or speed != "standard" or tokens.get("cache_write") not in (None, 0):
        return None
    uncached = tokens["input"] - tokens["cached_input"]
    counts = (uncached, tokens["cached_input"], tokens["output"])
    return float(sum(Decimal(rate) * count for count, rate in zip(counts, rates)) / 1_000_000)


def rate_reference():
    return {"version": RATE_DATE, "source": RATE_SOURCE, "basis": "Standard-speed equivalent credits per million tokens",
            "rates": {model: dict(zip(("uncached_input", "cached_input", "output"), map(float, rates)))
                      for model, rates in RATES.items()}}


def public_sample(sample):
    return ({key: value for key, value in sample.items() if key != "_account_key"}
            if sample and sample.get("available") is not False else None)


def allowance_report(rows, policy, *, now):
    """Use contiguous account/bucket/reset segments. A reset or identity gap breaks comparison."""
    result = {"observations": len(rows), "available_observations": 0, "first": None, "latest": None,
              "last_available": None, "windows": {},
              "attribution": "Account-wide observations can include concurrent or unrelated usage, lag and rolling-window effects."}
    current = {}
    for row in rows:
        sample = row["sample"]
        if sample:
            result["available_observations"] += 1
            result["last_available"] = public_sample(sample)
            if result["first"] is None:
                result["first"] = public_sample(sample)
        for name in WINDOWS:
            item = sample.get(name) if sample else None
            key = ((sample["_account_key"], sample["bucket"], item["duration_minutes"], item["reset_epoch"])
                   if item and sample.get("_account_key") and "duration_minutes" in item else None)
            if not item:
                current.pop(name, None)
                state = "not_applicable" if sample and name in sample.get("not_applicable_windows", ()) else "unknown"
                result["windows"][name] = {"state": state}
                continue
            prior = current.get(name)
            remaining = item["remaining"]
            if key is not None and prior and prior[0] == key:
                _, first, peak, count = prior
            else:
                first, peak, count = remaining, 0, 0
            peak = max(peak, 100 - remaining)
            current[name] = (key, first, peak, count + 1)
            result["windows"][name] = {
                "state": "observed", "remaining_percent": remaining, "reset_at": item["reset_at"],
                "comparable_samples": count + 1 if key else 0, "segment_peak_used_percent": peak,
                "segment_consumption_percentage_points": round(first - remaining, 3) if key and count else None,
                "fresh": (0 <= now - sample["observed_epoch"] <= policy.get("max_age_seconds", 0)
                          and now < item["reset_epoch"]),
            }
        result["latest"] = public_sample(sample)
    result["latest_attempt_at"] = utc(rows[-1]["observed"]) if rows else None
    return result


def sample_rows(store, run):
    observations = []
    for row in store.rows("SELECT observed,snapshot FROM usage WHERE run=? ORDER BY id", run):
        data = json.loads(row["snapshot"]) if row["snapshot"] else {}
        observations.append({"observed": row["observed"], "objective": data.get("objective"),
                             "sample": data if "observed_epoch" in data else None})
    return observations


def turn_entries(store, run, *, limit=-1):
    # Pick one diagnostic per admitted ordinal. An interrupted process can leave a reserved ordinal with no row.
    return store.rows("""SELECT occurred,message FROM events WHERE id IN (
        SELECT MAX(id) FROM events WHERE run=? AND kind IN ('codex_timing','usage_turn_admitted')
        AND json_valid(message)
        GROUP BY json_extract(message,'$.task'),json_extract(message,'$.turn_number')
        ) ORDER BY id LIMIT ?""", run, limit)


def turn_measurements(store, run, phase, *, limit=-1):
    entries = []
    for row in turn_entries(store, run, limit=limit):
        item = json.loads(row["message"])
        tokens = item.get("token_counters")
        # App-server delivers cumulative snapshots without a final usage receipt.
        # Even a successful terminal turn can have a response whose usage was omitted.
        entries.append({
            "phase": phase, "objective": item["task"], "turns": 1,
            "at": item.get("admitted_at", row["occurred"]), "elapsed_seconds": item.get("elapsed_ms", 0) / 1000,
            "tokens": tokens, "coverage": "partial" if tokens else "unknown",
            "equivalent_credits": None,
            "requested": {name: item.get(f"requested_{name}") for name in ("model", "effort", "speed")},
            "reported": {"model": item.get("model"), "effort": item.get("effective_effort"),
                         "speed": item.get("reported_speed")},
            "outcome": item.get("terminal_status") or item.get("turn_start") or "unconfirmed",
            "provenance": "app_server_thread_cumulative_delta" if tokens else "telemetry_unavailable",
        })
    return entries


def total_measurements(entries, *, expected_turns=None):
    tokens = {}
    for name in COUNTERS:
        values = [item["tokens"].get(name) for item in entries if item["tokens"] is not None]
        known = [value for value in values if value is not None]
        tokens[name] = sum(known) if known else None
    credits = [item["equivalent_credits"] for item in entries if item["equivalent_credits"] is not None]
    turns = sum(item["turns"] for item in entries)
    complete = bool(entries and (expected_turns is None or turns == expected_turns)
                    and all(item["coverage"] in ("complete", "not_applicable") for item in entries))
    return {
        "coverage": ("complete" if complete else "partial" if any(item["coverage"] in ("partial", "complete")
                                                                for item in entries) else "unknown"),
        "admitted_turns": (turns if entries else None) if expected_turns is None else expected_turns,
        "elapsed_seconds_recorded": round(sum(item["elapsed_seconds"] for item in entries), 3) if entries else None,
        "observed_token_subtotals": tokens,
        "records_with_tokens": sum(item["tokens"] is not None for item in entries),
        "equivalent_credits": round(math.fsum(credits), 6) if complete and len(credits) == len(entries) else None,
    }


def manual_records(store, run):
    return [json.loads(row["message"]) for row in store.rows(
        "SELECT message FROM events WHERE run=? AND kind='usage_operator' ORDER BY id", run)]


def record_operator_usage(store, run_id, value):
    """Operator input is a bounded record of one complete, non-overlapping phase or baseline."""
    run = store.run(run_id)
    keys(value, ("phase", "started_epoch", "finished_epoch", "turns", "outcome", "provenance"),
         ("tokens", "model", "reasoning_effort", "speed", "comparability"))
    phase = value["phase"]
    if phase not in ("design", "review", "rework", "sol_baseline"):
        raise PolicyError("Select a manager phase or a comparable Sol baseline")
    if phase == run["manifest"].get("usage_phase", "implementation"):
        raise PolicyError("Executor work is already tracked for this phase")
    start, stop = value["started_epoch"], value["finished_epoch"]
    if (any(type(n) not in (int, float) or not math.isfinite(n) for n in (start, stop))
            or not 0 < start <= stop <= time.time()):
        raise PolicyError("Enter a valid completed observation interval")
    turns = integer(value["turns"], 0, 100_000, "admitted turns")
    provenance = slug(value["provenance"])
    if contains_secret(provenance):
        raise PolicyError("Supply a screened local provenance label")
    outcome = value["outcome"]
    if outcome not in ("completed", "partial", "failed", "not_applicable"):
        raise PolicyError("Supply the recorded phase outcome")
    fields = ("model", "reasoning_effort", "speed")
    if outcome == "not_applicable":
        if phase != "rework" or turns or start != stop or any(key in value for key in (*fields, "tokens")):
            raise PolicyError("Only unused rework may be explicitly marked not applicable")
        tokens, estimate = None, 0
    else:
        tokens = counters(value.get("tokens"))
        if ("tokens" in value and tokens is None) or any(key not in value or contains_secret(slug(value[key])) for key in fields):
            raise PolicyError("Provide typed counters when available and record exact observed model settings")
        estimate = equivalent(tokens, value["model"], value["speed"])
    comparison = value.get("comparability")
    if phase == "sol_baseline":
        if value.get("model") != "gpt-6.2-sol" or outcome != "completed" or comparison is None:
            raise PolicyError("Use a completed Sol job and record the operator's comparison assessment")
        keys(comparison, ("scope", "complexity", "quality", "review_and_rework_included"))
        if comparison["review_and_rework_included"] is not True:
            raise PolicyError("Provide comparable baseline totals including review and rework")
        for name in ("scope", "complexity", "quality"):
            label = slug(comparison[name])
            if contains_secret(label):
                raise PolicyError("Provide screened comparison labels")
        if stop > run["created"]:
            raise PolicyError("The Sol-only baseline must precede this delegated run")
    elif comparison is not None:
        raise PolicyError("Comparability assessment belongs to the Sol baseline")
    entry = {"phase": phase, "turns": turns, "started_at": utc(start), "at": stop, "elapsed_seconds": stop - start,
             "tokens": tokens, "coverage": ("not_applicable" if outcome == "not_applicable" else
                                            "complete" if tokens and outcome == "completed" else "partial"),
             "outcome": outcome, "provenance": provenance, "equivalent_credits": estimate,
             "reported": {key: value.get(key) for key in fields}}
    if comparison:
        entry["comparability"] = comparison
    with store.tx():
        prior = next((item for item in manual_records(store, run_id) if item["phase"] == phase), None)
        if prior is not None and prior != entry:
            raise PolicyError("A different observation already covers this run phase")
        if prior is None:
            store.event(run_id, "usage_operator", canonical(entry))
    return entry


def usage_report(store, run_id):
    run = store.run(run_id)
    manifest = run["manifest"]
    phase = manifest.get("usage_phase", "implementation")
    tasks = store.rows("SELECT id,status,turns,spec,dispositions FROM tasks WHERE run=? ORDER BY id", run_id)
    turns = turn_measurements(store, run_id, phase)
    manual = manual_records(store, run_id)
    samples = sample_rows(store, run_id)
    now = time.time()
    policy = manifest["usage"]
    phases = {name: total_measurements([item for item in manual if item["phase"] == name]) for name in PHASES}
    expected = sum(row["turns"] for row in tasks)
    phases[phase] = total_measurements(turns, expected_turns=expected)
    phases[phase]["elapsed_seconds_recorded"] = sum(row["duration"] or 0 for row in store.rows(
        "SELECT duration FROM invocations WHERE run=? AND finished IS NOT NULL", run_id)) or None
    for item in manual:
        if item["phase"] in PHASES:
            phases[item["phase"]].update({key: item[key] for key in ("outcome", "provenance", "reported")})
    objectives = {}
    for task in tasks:
        name = task["id"]
        records = [item for item in turns if item["objective"] == name]
        summary = total_measurements(records, expected_turns=task["turns"])
        spec = json.loads(task["spec"])
        dispositions = json.loads(task["dispositions"] or "{}")
        summary.update(outcome=task["status"], acceptance_criteria={
            key: dispositions.get(key, {}).get("status", "outstanding")
            for key in spec.get("completion_criteria", {})},
            requested={"model": run["config"].get("codex_model"), "speed": run["config"].get("codex_speed"),
                       "effort": spec.get("reasoning_effort", manifest.get("reasoning_effort"))},
            reported=records[-1]["reported"] if records else None,
            latest_turns=[{key: record[key] for key in ("at", "requested", "reported", "outcome", "coverage")}
                          for record in records[-4:]],
            allowance=allowance_report([row for row in samples if row.get("objective") == name],
                                       policy, now=now))
        objectives[name] = summary
    baseline = next((item for item in manual if item["phase"] == "sol_baseline"), None)
    comparison = {"status": "insufficient_data"}
    estimates = [value["equivalent_credits"] for value in phases.values()]
    if (baseline and baseline["equivalent_credits"] and all(value is not None for value in estimates)
            and tasks and all(task["status"] == "completed" for task in tasks)):
        credits = math.fsum(estimates)
        comparison = {"status": "operator_reviewed_comparable_baseline", "delegated_equivalent_credits": credits,
                      "reduction_percent": round(100 * (1 - credits / baseline["equivalent_credits"]), 2)}
    if baseline:
        comparison["baseline"] = baseline
    limits = {key: value for key, value in policy.items() if key not in ("operator_reason", "window_plan")}
    if "window_plan" in policy:
        limits["window_plan"] = {key: policy["window_plan"][key] for key in ("plan_type", "absent_window")}
    return {"run": run_id, "status": run["status"], "profile": manifest.get("development_profile", "legacy"),
            "stop_reason": clean(run["stop_reason"], 200) if run["stop_reason"] else None,
            "manager_executor_account_relationship": manifest.get("manager_account", "unknown"),
            "effective_allowance_policy": limits,
            "allowance": allowance_report(samples, policy, now=now), "phases": phases, "objectives": objectives,
            "comparison": comparison, "rate_reference": rate_reference()}


def aggregate_usage(store, period, iso_date, *, run_id=None, by_model=False, tick=lambda: None):
    try:
        day = date.fromisoformat(iso_date)
        if day.isoformat() != iso_date or period not in ("day", "week"):
            raise ValueError()
        start = day if period == "day" else day - timedelta(days=day.weekday())
        end = start + timedelta(days=1 if period == "day" else 7)
    except (ValueError, OverflowError):
        raise PolicyError("Supply a calendar date as YYYY-MM-DD") from None
    lower, upper = (datetime.combine(value, datetime.min.time(), tzinfo=LONDON).timestamp() for value in (start, end))
    if run_id is not None:
        store.run(run_id)
    where = "" if run_id is None else "AND runs.id=?"
    params = () if run_id is None else (run_id,)
    runs = store.rows(f"""SELECT DISTINCT runs.id,runs.manifest FROM runs JOIN events ON events.run=runs.id
        WHERE events.kind IN ('codex_timing','usage_turn_admitted','usage_operator') AND json_valid(events.message) AND
          COALESCE(json_extract(events.message,'$.admitted_at'),json_extract(events.message,'$.at'),events.occurred)>=?
          AND COALESCE(json_extract(events.message,'$.admitted_at'),json_extract(events.message,'$.at'),events.occurred)<?
          {where} ORDER BY runs.id DESC LIMIT ?""", lower, upper, *params, 51 if by_model else -1)
    phases = {phase: [] for phase in PHASES}
    models = {}
    accounted_runs = set()
    truncated = by_model and len(runs) > 50
    for row in runs[:50] if by_model else runs:
        tick()
        phase = json.loads(row["manifest"]).get("usage_phase", "implementation")
        turns = turn_measurements(store, row["id"], phase, limit=1001 if by_model else -1)
        truncated |= by_model and len(turns) > 1000
        entries = (turns[:1000] if by_model else turns) + manual_records(store, row["id"])
        for item in entries:
            if item["phase"] in phases and lower <= item["at"] < upper:
                phases[item["phase"]].append(item)
                accounted_runs.add(row["id"])
                if by_model:
                    reported = item.get("reported", {}).get("model")
                    model = reported if isinstance(reported, str) and not contains_secret(reported) else "unknown"
                    models.setdefault((model, item["phase"]), []).append(item)
    report = {"period": period, "from_london": start.isoformat(), "until_london": end.isoformat(),
            "allocation": "By turn admission or operator phase completion. Only recorded work is included.",
            "included_runs": len(accounted_runs), "phases": {key: total_measurements(items) for key, items in phases.items()},
            "rate_reference": rate_reference()}
    if by_model:
        groups = sorted(models.items())
        report.update(by_model_phase=[{"model": model, "phase": phase, **total_measurements(items)}
                                      for (model, phase), items in groups[:20]],
                      coverage="truncated" if truncated or len(groups)>20 else "recorded_work",
                      model_phase_groups_omitted=max(0,len(groups)-20))
        if truncated:
            # The retained groups are observed subtotals when the bounded ledger is incomplete.
            for row in [*report["phases"].values(),*report["by_model_phase"]]:
                if row["coverage"]=="complete":
                    row.update(coverage="partial", equivalent_credits=None)
    return report
