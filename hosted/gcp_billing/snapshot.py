"""Reduce canonical billing facts to the reviewed browser reporting grain."""
from datetime import date, timedelta
import hashlib
import json
import re

from configuration import require
from uk_aq_dashboard_billing_reports import DIMENSIONS, RESOURCE_SERVICE_CATEGORIES
from uk_aq_dashboard_billing_store import distinct_fields

RESOURCE_FIELDS = ('project_id', 'resource_name', 'resource_global_name')
COLUMNS = ('usage_date', 'invoice_month', 'currency', 'cost_type',
           'project', 'service', 'sku', 'resource', 'gross', 'credit', 'vat_gross', 'vat_credit')


def disclosure(raw):
    require(0 < len(raw) <= 48 * 1024, 'POLICY_INVALID')
    data = json.loads(raw, object_pairs_hook=distinct_fields)
    require(set(data) == {'revision', 'resource_identities', 'uk_standard_vat', 'labels'}
            and type(data['revision']) is int and 1 <= data['revision'] <= 10**9
            and type(data['uk_standard_vat']) is bool, 'POLICY_INVALID')
    entries = data['resource_identities']
    require(isinstance(entries, list) and len(entries) <= 128, 'POLICY_INVALID')
    approved = {}
    for entry in entries:
        require(set(entry) == set(RESOURCE_FIELDS), 'POLICY_INVALID')
        identity = tuple(entry[name] for name in RESOURCE_FIELDS)
        project, short, global_name = identity
        require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}', project)
                and re.fullmatch(r'[A-Za-z0-9_./:@-]{1,512}', short)
                and re.fullmatch(r'//[A-Za-z0-9_./:@-]{1,510}', global_name)
                and identity not in approved, 'POLICY_INVALID')
        approved[identity] = hashlib.sha256(json.dumps(identity, separators=(',', ':')).encode()).hexdigest()
    labels = data['labels']
    require(isinstance(labels, dict) and set(labels) <= set(DIMENSIONS), 'POLICY_INVALID')
    for items in labels.values():
        require(isinstance(items, dict) and all(isinstance(v, str) and v.isprintable()
                and 0 < len(v) <= 180 for v in items.values()), 'POLICY_INVALID')
    return approved, labels, data['uk_standard_vat']


def rounded_vat(value):
    # 120/100 = 6/5. Round signed components independently to whole micros.
    return (1 if value >= 0 else -1) * ((abs(value) * 6 + 2) // 5)


def add(target, key, values):
    total = target.setdefault(key, [0] * len(values))
    for i, value in enumerate(values):
        total[i] += value


def make_snapshot(facts, source, policy, meta):
    approved, reviewed_labels, vat_enabled = policy
    labels = {name: {} for name in (*DIMENSIONS, 'resource')}
    coverage = {}
    monthly = {}
    rows = {}
    for fact in facts:
        day, month, currency, cost_type = (fact[k] for k in COLUMNS[:4])
        require(re.fullmatch(r'\d{4}(0[1-9]|1[0-2])', month)
                and re.fullmatch(r'[A-Z]{3}', currency)
                and re.fullmatch(r'(regular|tax|adjustment|rounding_error)', cost_type),
                'REPORT_DIMENSION_INVALID')
        dimensions = []
        for group, (column, _) in DIMENSIONS.items():
            identifier = fact[column]
            if identifier:
                pattern = r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}' if group == 'project' else r'[A-F0-9]{4}(?:-[A-F0-9]{4}){2}'
                require(re.fullmatch(pattern, identifier), 'REPORT_DIMENSION_INVALID')
                key = hashlib.sha256(identifier.encode()).hexdigest()
                # Only provider catalogue IDs, project IDs and separately reviewed labels.
                reviewed = reviewed_labels.get(group, {}).get(identifier)
                labels[group][key] = f'{reviewed} · {identifier}' if reviewed and reviewed != identifier else identifier
            else:
                key = 'account'
            dimensions.append(key)
        resource = None
        if source == 'detailed':
            identity = tuple(fact[k] for k in RESOURCE_FIELDS)
            project, short, global_name = identity
            category = RESOURCE_SERVICE_CATEGORIES.get(fact['service_id'])
            if not project:
                resource = 'account-withheld' if short or global_name else 'account-unassigned'
            elif category:
                resource = category[0]
            elif not (short or global_name):
                resource = 'unassigned'
            elif identity in approved:
                resource = approved[identity]
                labels['resource'][resource] = f'{short} · {project} · {global_name}'
            else:
                resource = 'withheld'

        gross, credit = (fact[k] for k in ('gross_cost_micros', 'credit_micros'))
        vat = vat_enabled and currency == 'GBP' and cost_type == 'regular'
        amounts = (gross, credit, rounded_vat(gross) if vat else gross, rounded_vat(credit) if vat else credit)
        add(rows, (day, month, currency, cost_type, *dimensions, resource), amounts)
        coverage.setdefault(currency, [set(), set()])
        coverage[currency][0].add(day)
        coverage[currency][1].add(month)
        add(monthly, ('invoice', month, currency), amounts[:2])
        if cost_type not in ('tax', 'rounding_error'):
            add(monthly, ('usage', day[:7].replace('-', ''), currency), amounts)
    return {
        **meta, 'columns': COLUMNS, 'uk_standard_vat': vat_enabled, 'labels': labels,
        'coverage': {currency: [sorted(days), sorted(months)] for currency, (days, months) in coverage.items()},
        'months': [[*key, *map(str, amounts)] for key, amounts in sorted(monthly.items())],
        'rows': [[*key, *map(str, amounts)] for key, amounts in rows.items()],
    }

def observed_history(coverage):
    days = sorted({date.fromisoformat(day) for dates, _ in coverage.values() for day in dates})
    if not days:
        return None
    step = timedelta(days=1)
    gaps = [[before + step, after - step] for before, after in zip(days, days[1:]) if after - before > step]
    first, last = days[0], days[-1]
    return {
        'start': first, 'end': last, 'first_observed': first, 'last_observed': last,
        'observed': len(days), 'requested': (last - first).days + 1,
        'missing': gaps if len(gaps) <= 512 else [], 'missing_detail_in_reports': len(gaps) > 512,
    }
