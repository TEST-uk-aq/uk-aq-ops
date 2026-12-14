"""Independent BigQuery collection and private R2 publication."""
import argparse
from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import re
import sys
from time import monotonic
from urllib.parse import urlsplit
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / path) for path in ('local/gcp_billing', 'local/dashboard/server')]

from billing_generation import PROVENANCE, pacific_date
from collector import Queries, day_rows, utcnow
from configuration import SafeError, require
from reports import scalar
from snapshot import disclosure, make_snapshot, observed_history
from storage import Bucket, FACT_LIMIT, HEAD_LIMIT, SNAPSHOT_LIMIT, digest, json_bytes, unzip, zipped

SOURCES = ('standard', 'detailed')
VERSION = re.compile(r'[0-9a-f]{32}')
FRESHNESS_HOURS = 48
COLLECTION_SECONDS = 105 * 60


class HostedQueries(Queries):
    def __init__(self, config, deadline, **kwargs):
        super().__init__(config, **kwargs)
        self.deadline = deadline

    def query(self, sql, **values):
        require(monotonic() < self.deadline, 'COLLECTION_TIME_LIMIT')
        return super().query(sql, **values)


class DispatchParser(argparse.ArgumentParser):
    def error(self, message):
        raise SafeError('DISPATCH_INVALID')


def instant(value):
    return datetime.fromisoformat(value.removesuffix('Z')) if value else None


def configure():
    environment = os.environ.get('UK_AQ_ENV_NAME')
    require(environment in ('TEST', 'LIVE'), 'ENVIRONMENT_INVALID')
    c = json.loads(os.environ['HOSTED_BILLING_SOURCE_CONFIG'])
    store = json.loads(os.environ['HOSTED_BILLING_R2_CONFIG'])
    require(c.get('environment') == environment, 'SOURCE_ENVIRONMENT_MISMATCH')
    require(store.get('environment') == environment, 'R2_ENVIRONMENT_MISMATCH')
    require(re.fullmatch(r'[a-z][a-z0-9-]{4,61}[a-z0-9]', c['query_project'])
            and re.fullmatch(r'[a-z][a-z0-9-]{4,61}[a-z0-9]\.[A-Za-z0-9_]+', c['dataset'])
            and re.fullmatch(r'[A-Za-z0-9-]+', c['location']), 'SOURCE_CONFIG_INVALID')
    account = c['billing_account_id']
    require(re.fullmatch(r'[A-Z0-9]{6}(?:-[A-Z0-9]{6}){2}', account), 'ACCOUNT_REQUIRED')
    require(set(c['sources']) == set(SOURCES), 'SOURCE_KINDS')
    for source, cfg in c['sources'].items():
        prefix = 'gcp_billing_export_' + ('resource_' if source == 'detailed' else '') + 'v1_'
        require(cfg['raw_table'] == prefix + account.replace('-', '_')
                and cfg['view'] == f'uk_aq_billing_{source}_pacific_v2', 'SOURCE_IDENTITY')
        require(date.fromisoformat(cfg['earliest_usage_date']).year >= 2000, 'HISTORY_BOUNDARY')
    for key, low, high in (
        ('overlap_seconds', 3600, 604800), ('settling_seconds', 60, 86400),
        ('maximum_bytes_billed', 1, 10**12), ('maximum_run_bytes', 1, 10**13),
        ('maximum_days_per_batch', 1, 31),
    ):
        require(type(c[key]) is int and low <= c[key] <= high, 'INVALID_LIMIT')
    require(c['maximum_run_bytes'] >= c['maximum_bytes_billed'], 'INVALID_BUDGET')
    raw_policy = os.environ['HOSTED_BILLING_DISCLOSURE_POLICY'].encode()
    c['policy_digest'] = digest(raw_policy)
    policy = disclosure(raw_policy)
    endpoint = urlsplit(store['endpoint'])
    require(endpoint.scheme == 'https' and endpoint.netloc and endpoint.path in ('', '/')
            and not (endpoint.username or endpoint.query or endpoint.fragment), 'R2_ENDPOINT_INVALID')
    names = [store[f'{role}_bucket'] for role in ('state', 'serving')]
    require(names[0] != names[1] and all(re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', n)
                                       for n in names), 'R2_ISOLATION_REQUIRED')
    credentials = [
        {
            'access_key_id': os.environ.get(f'HOSTED_BILLING_R2_{role}_KEY', ''),
            'secret_access_key': os.environ.get(f'HOSTED_BILLING_R2_{role}_SECRET_ACCESS_KEY', ''),
        }
        for role in ('STATE', 'SERVING')
    ]
    require(all(all(value and value == value.strip() for value in keys.values())
                and not keys['access_key_id'].startswith('{') for keys in credentials),
            'R2_CREDENTIALS_INVALID')
    require(credentials[0]['access_key_id'] != credentials[1]['access_key_id'], 'R2_ISOLATION_REQUIRED')
    buckets = [Bucket(store['endpoint'], name, keys) for name, keys in zip(names, credentials)]
    return c, policy, *buckets


def source_identity(c, source):
    binding = {key: c[key] for key in ('environment', 'query_project', 'dataset', 'location', 'billing_account_id')}
    return digest(json_bytes({**c['sources'][source], **binding, **PROVENANCE}))


def plan(queries, c, source, state, args):
    view = c['dataset'] + '.' + c['sources'][source]['view']
    cutoff = utcnow() - timedelta(seconds=c['settling_seconds'])
    prior = instant(state.get('watermark_at'))
    require(not state or cutoff >= instant(state['cutoff']), 'CUTOFF_REGRESSION')
    maximum = c['maximum_days_per_batch']
    account = c['billing_account_id']
    mode = args.mode
    if mode == 'backfill':
        require(prior is None, 'BACKFILL_ALREADY_COMPLETE')
        if not state:
            meta = queries.query(f'''SELECT MIN(usage_date) AS first_day,
                MAX(usage_date) AS last_day, MAX(export_time) AS newest,
                COUNTIF(billing_account_id IS NULL OR billing_account_id != @account) AS wrong_account
                FROM `{view}` WHERE export_time <= @cutoff''', account=account, cutoff=cutoff)[0]
            require(meta['wrong_account'] == 0, 'SOURCE_ACCOUNT_MISMATCH')
            first, last, newest = (meta[key] for key in ('first_day', 'last_day', 'newest'))
            require(first and newest and first <= date.fromisoformat(c['sources'][source]['earliest_usage_date'])
                    and last <= pacific_date(cutoff), 'SOURCE_HISTORY_MISMATCH')
            state.update(earliest_usage_date=first.isoformat(), backfill_cutoff=scalar(cutoff),
                         backfill_next_date=first.isoformat(), backfill_last_date=last.isoformat(),
                         newest_export_time=newest.replace(tzinfo=None))
        cutoff = instant(state['backfill_cutoff'])
        start, last = (date.fromisoformat(state[key]) for key in ('backfill_next_date', 'backfill_last_date'))
        stop = min(last + timedelta(days=1), start + timedelta(days=maximum))
        state['backfill_next_date'] = stop.isoformat()
        if stop > last:
            state['watermark_at'] = state['newest_export_time']
        return cutoff, [start + timedelta(days=i) for i in range((stop - start).days)]

    require(prior is not None, 'BACKFILL_REQUIRED')
    if mode in ('reconcile', 'republish'):
        return instant(state['cutoff']), []
    if mode == 'refresh':
        start, end = args.start, args.end
        require(start and end and date.fromisoformat(state['earliest_usage_date']) <= start <= end
                <= pacific_date(cutoff) and (end - start).days < maximum, 'REFRESH_BOUNDARY')
        return cutoff, [start + timedelta(days=i) for i in range((end - start).days + 1)]

    start = prior - timedelta(seconds=c['overlap_seconds'])
    changed = queries.query(f'''SELECT usage_date, MAX(export_time) AS newest,
        COUNTIF(billing_account_id IS NULL OR billing_account_id != @account) AS wrong_account
        FROM `{view}` WHERE export_time >= @start AND export_time <= @cutoff
        GROUP BY usage_date ORDER BY usage_date''',
        start=start, cutoff=cutoff, account=account)
    require(all(r['wrong_account'] == 0 for r in changed), 'SOURCE_ACCOUNT_MISMATCH')
    require(all(r['usage_date'] <= pacific_date(cutoff) for r in changed), 'SOURCE_HISTORY_MISMATCH')
    watermark = max([prior, *(r['newest'].replace(tzinfo=None) for r in changed)])
    state.update(watermark_at=watermark, newest_export_time=watermark)
    if changed:
        state['earliest_usage_date'] = min(state['earliest_usage_date'], changed[0]['usage_date'].isoformat())
    return cutoff, [r['usage_date'] for r in changed]


def load_commit(store, head, source, identity):
    version = head['version']
    require(VERSION.fullmatch(version), 'STATE_VERSION')
    raw, _ = store.read(f'v1/{source}/commits/{version}.json.gz', FACT_LIMIT, verify=True)
    commit = unzip(raw, FACT_LIMIT)
    require(commit['identity'] == identity and commit['version'] == version
            and commit['source'] == source, 'STATE_SOURCE_MISMATCH')
    for day, entry in commit['days'].items():
        rows = entry['rows']
        require(digest(json_bytes(rows)) == entry['sha256']
                and len(rows) == entry['count'] and all(row['usage_date'] == day for row in rows), 'STATE_DAY_HASH')
    return commit


def metrics(jobs, log):
    for name in ('processed', 'billed'):
        values = [job[name] for job in jobs]
        log[f'query_bytes_{name}'] = str(sum(value for value in values if value is not None))
        log[f'query_{name}_missing'] = sum(value is None for value in values)
    log['query_cache_hits'] = sum(job['cache_hit'] is True for job in jobs)
    log['query_cache_missing'] = sum(job['cache_hit'] is None for job in jobs)
    log['query_jobs'] = len(jobs)
    log['query_bytes_reserved'] = str(sum(job['reserved'] for job in jobs))


def collect(c, policy, store, serving, source, args, budget, deadline):
    run_id = uuid4().hex
    started = utcnow()
    head_key = f'v1/current/{source}.json'
    raw, etag = serving.read(head_key, HEAD_LIMIT, missing=True)
    old = json.loads(raw) if raw else {}
    identity = source_identity(c, source)
    meta = {'environment': c['environment'], 'source': source, **PROVENANCE, 'schema': 1}
    if old:
        require(all(old[key] == value for key, value in meta.items()), 'MANIFEST_SOURCE_MISMATCH')
    log = {'mode': args.mode, 'started_at': started, 'rows_written': '0', 'files_written': '0'}
    jobs = []
    state = {}
    queries = None
    committed = False

    def record(job, job_id, reserved, failed):
        jobs.append({
            'job_id': job.job_id if job is not None else job_id, 'reserved': reserved, 'failed': failed,
            'processed': job.total_bytes_processed if job is not None else None,
            'billed': job.total_bytes_billed if job is not None else None,
            'cache_hit': job.cache_hit if job is not None else None,
        })

    def evidence():
        store.write(f'v1/{source}/attempts/{run_id}.json', json_bytes({
            **meta, 'run_id': run_id, 'identity': identity, **log, 'status': 'staged', 'jobs': jobs,
        }))

    try:
        if old.get('version'):
            commit = load_commit(store, old, source, identity)
            state, facts = commit['state'], commit['days']
        else:
            facts = {}
        log['prior_watermark'] = state.get('watermark_at')
        if args.mode in ('reconcile', 'republish'):
            require(old.get('version') and args.reviewed_version == old['version'], 'REVIEW_VERSION_MISMATCH')
            if args.mode == 'reconcile':
                require(state.get('last_incremental_success_at'), 'INCREMENTAL_REQUIRED')
        else:
            queries = HostedQueries(c, deadline, labels={'uk_aq_runtime': 'hosted', 'uk_aq_source': source,
                                          'uk_aq_mode': args.mode, 'uk_aq_run': run_id}, job_metrics=record)
            queries.reserved = budget[0]
            store.write(f'v1/{source}/starts/{run_id}.json', json_bytes({
                **meta, 'run_id': run_id, 'identity': identity, **log,
            }))
            queries.verify_view(source)
        cutoff, days = plan(queries, c, source, state, args)
        log['affected_days'] = len(days)
        written = 0
        for day in days:
            rows = day_rows(queries, c, source, day, cutoff)
            for row in rows:
                del row['dimension_hash']
            rows = json.loads(json_bytes(rows))
            facts[day.isoformat()] = {'rows': rows, 'count': len(rows), 'sha256': digest(json_bytes(rows)),
                                    'cutoff': cutoff}
            written += len(rows)
        state['cutoff'] = cutoff
        require(facts, 'EMPTY_HISTORY')
        if args.mode == 'reconcile':
            state['reconciled_at'] = utcnow()
        if args.mode == 'incremental':
            state['last_incremental_success_at'] = utcnow()

        descriptor = {**meta, 'policy': c['policy_digest'], 'version': run_id}
        candidate = make_snapshot((row for entry in facts.values() for row in entry['rows']),
                                  source, policy, descriptor)
        history = observed_history(candidate['coverage'])
        require(history and len(candidate['rows']) <= 1_000_000, 'OBJECT_LIMIT')
        private = json_bytes({'version': run_id, 'source': source, 'identity': identity,
                              'state': state, 'days': facts})
        snapshot = json_bytes(candidate)
        require(len(private) <= FACT_LIMIT and len(snapshot) <= FACT_LIMIT, 'OBJECT_LIMIT')
        private_zip, snapshot_zip = zipped(private), zipped(snapshot)
        require(len(private_zip) <= FACT_LIMIT and len(snapshot_zip) <= SNAPSHOT_LIMIT, 'OBJECT_LIMIT')
        private_sha, snapshot_sha = digest(private_zip), digest(snapshot_zip)
        store.write(f'v1/{source}/commits/{run_id}.json.gz', private_zip, sha=private_sha)
        serving.write(f'v1/{source}/snapshots/{run_id}.json.gz', snapshot_zip, sha=snapshot_sha)
        finished = utcnow()
        log.update(status='success', finished_at=finished, resulting_watermark=state.get('watermark_at'),
                   rows_written=str(written), files_written='2', error_code=None)
        metrics(jobs, log)
        public_state = {**state, 'last_success_at': finished, 'last_attempt_at': started,
                        'last_error_code': None, 'freshness_hours': FRESHNESS_HOURS,
                        'first_day': history['start'], 'last_day': history['end']}
        head = {**descriptor, 'sha256': snapshot_sha,
                'bytes': len(snapshot_zip), 'row_count': len(candidate['rows']),
                'state': public_state, 'coverage': history, 'runs': [log, *old.get('runs', [])[:19]]}
        encoded = json_bytes(head)
        require(len(encoded) <= HEAD_LIMIT, 'MANIFEST_LIMIT')
        # Private evidence is staged before the CAS. Only the pointer denotes success.
        evidence()
        serving.write(head_key, encoded, previous=etag)
        committed = True
    except Exception as exc:
        code = str(exc) if isinstance(exc, SafeError) else 'COLLECTION_ERROR'
        log.update(status='failed', finished_at=utcnow(), error_code=code,
                   resulting_watermark=log.get('prior_watermark'))
        metrics(jobs, log)
        try:
            # Separate immutable failure evidence even if staging had already recorded a candidate.
            store.write(f'v1/{source}/failures/{run_id}.json',
                        json_bytes({**meta, 'run_id': run_id, 'identity': identity, **log, 'jobs': jobs}))
            failure = {**meta, **old, 'failure_id': run_id, 'runs': [log, *old.get('runs', [])[:19]]}
            failure['state'] = {**old.get('state', {}), 'last_error_code': code, 'last_attempt_at': started}
            encoded = json_bytes(failure)
            require(len(encoded) <= HEAD_LIMIT, 'MANIFEST_LIMIT')
            serving.write(head_key, encoded, previous=etag)
        except Exception:
            print(f'{source}: attempt status could not be committed', file=sys.stderr)
        print(f'{source}: {code}', file=sys.stderr)
    finally:
        if queries is not None:
            budget[0] = max(queries.reserved, budget[0] + sum(
                max(job['reserved'], job['billed'] or 0) for job in jobs))
    return committed


def main():
    parser = DispatchParser()
    parser.add_argument('--mode', required=True, choices=('backfill', 'incremental', 'refresh', 'reconcile', 'republish'))
    parser.add_argument('--source', required=True, choices=(*SOURCES, 'both'))
    parser.add_argument('--start', type=date.fromisoformat)
    parser.add_argument('--end', type=date.fromisoformat)
    parser.add_argument('--reviewed-version')
    args = parser.parse_args()
    require((args.mode == 'refresh') == bool(args.start and args.end)
            and bool(args.start) == bool(args.end), 'REFRESH_BOUNDARY')
    reviewed = args.mode in ('reconcile', 'republish')
    require((not reviewed and not args.reviewed_version) or
            (reviewed and args.source != 'both' and VERSION.fullmatch(args.reviewed_version or '')),
            'REVIEW_VERSION_REQUIRED')
    require(args.mode == 'incremental' or args.source != 'both', 'SELECT_SINGLE_SOURCE')
    config, policy, state, serving = configure()
    budget = [0]
    results = []
    deadline = monotonic() + COLLECTION_SECONDS
    for source in (SOURCES if args.source == 'both' else (args.source,)):
        try:
            results.append(collect(config, policy, state, serving, source, args, budget, deadline))
        except Exception:
            print(f'{source}: collection state unavailable', file=sys.stderr)
            results.append(False)
    return 0 if all(results) else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit('Hosted Billing configuration or dispatch is invalid.')
