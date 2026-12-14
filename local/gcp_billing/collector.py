#!/usr/bin/env python3
"""MacBook Pro TEST/LIVE billing collector. No schema apply or cloud mutation path."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import sys
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from billing_generation import DATE_BASIS, GENERATION, PROVENANCE, pacific_date
from configuration import SafeError, identity, load, require
from publication import Publication, atomic, fsync_dir
from queries import (MONEY, TABLES, aggregate_sql, dimensions,
                     expected_view_schema, view_ddl, view_sql_tokens)
from reports import daily_archive, scalar, summaries


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def encode(value):
    return json.dumps(value, default=scalar, sort_keys=True, separators=(',', ':'))


class Queries:
    def __init__(self, config, runtime=None, *, labels=None, job_metrics=None):
        from google.cloud import bigquery
        import google.auth
        self.bq = bigquery
        self.config = config
        credentials_file = (
            runtime / 'credentials/google-application-credentials.json' if runtime is not None
            else Path(os.environ['GOOGLE_APPLICATION_CREDENTIALS'])
        )
        credentials, _ = google.auth.load_credentials_from_file(
            str(credentials_file), scopes=['https://www.googleapis.com/auth/bigquery'])
        self.labels = {'uk_aq_environment': config['environment'].lower(),
                       'uk_aq_collector': 'gcp_billing', **(labels or {})}
        self.job_metrics = job_metrics
        self.query_options = {'timeout': 30, 'retry': None} if job_metrics is not None else {}
        self.client = bigquery.Client(project=config['query_project'], credentials=credentials,
                                      location=config['location'])
        self.reserved = 0

    def query(self, sql, **values):
        params = []
        for key, value in values.items():
            kind = ('TIMESTAMP' if isinstance(value, datetime) else
                    'DATE' if isinstance(value, date) else 'STRING')
            # Naive datetimes in this subsystem always mean UTC, including SQL state.
            if kind == 'TIMESTAMP':
                value = value.replace(tzinfo=timezone.utc)
            params.append(self.bq.ScalarQueryParameter(key, kind, value))
        dry = self.client.query(sql, job_config=self.bq.QueryJobConfig(
            dry_run=True, use_query_cache=False, query_parameters=params), job_retry=None, **self.query_options)
        estimate = dry.total_bytes_processed
        require(estimate is not None, 'QUERY_ESTIMATE_UNAVAILABLE')
        # BigQuery rounds billing to MB, with a minimum 10 MB per referenced table.
        reserve = max(10 * 1024**2, ((estimate + 1024**2 - 1) // 1024**2) * 1024**2)
        remaining = self.config['maximum_run_bytes'] - self.reserved
        limit = min(self.config['maximum_bytes_billed'], remaining)
        require(reserve <= limit, 'QUERY_BUDGET_EXCEEDED')
        self.reserved += reserve
        job = None
        job_id = uuid.uuid4().hex if self.job_metrics is not None else None
        job_options = {**self.query_options, 'job_id': job_id} if job_id else self.query_options
        failed = True
        try:
            job = self.client.query(sql, job_config=self.bq.QueryJobConfig(
                maximum_bytes_billed=reserve, query_parameters=params, labels=self.labels),
                job_retry=None, **job_options)
            result_options = {'retry': None} if self.job_metrics is not None else {}
            rows = [dict(row.items()) for row in job.result(timeout=300, **result_options)]
            failed = False
        except Exception:
            # Cancellation is best effort; retain the reservation even if final billing is unknown.
            if job is not None:
                try:
                    job.cancel(**self.query_options)
                except Exception:
                    pass
            raise
        finally:
            if self.job_metrics is not None:
                self.job_metrics(job, job_id, reserve, failed)
        self.reserved += max(0, (job.total_bytes_billed or 0) - reserve)
        return rows

    def verify_view(self, source):
        cfg = self.config['sources'][source]
        table = self.client.get_table(self.config['dataset'] + '.' + cfg['view'], **self.query_options)
        require(table.table_type == 'VIEW', 'VIEW_TYPE_MISMATCH')
        require(table.location.casefold() == self.config['location'].casefold(), 'VIEW_LOCATION')
        actual_fields = [(f.name.casefold(), 'INTEGER' if f.field_type.upper() == 'INT64'
                          else f.field_type.upper()) for f in table.schema]
        require(actual_fields == expected_view_schema(source), 'VIEW_COLUMNS_MISMATCH')
        expected = view_ddl(self.config, source).split(' AS\n', 1)[1]
        try:
            # Token identity retains the original raw table, ordered columns,
            # aliases, casts, calculations and predicates without a SQL job.
            same_definition = (view_sql_tokens(table.view_query or '') ==
                               view_sql_tokens(expected))
        except ValueError:
            same_definition = False
        require(same_definition, 'VIEW_DEFINITION_MISMATCH')


def connect(c, runtime):
    import pymysql
    password_path = runtime / 'credentials/mysql-password'
    # Only the terminal newline belongs to the credential-file format.
    password = password_path.read_text().removesuffix('\n')
    require(bool(password), 'MYSQL_PASSWORD_REQUIRED')
    return pymysql.connect(sql_mode='STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION',
                           unix_socket=c['mysql_socket'], user=c['mysql_user'], password=password,
                           database=c['mysql_database'], charset='utf8mb4', autocommit=True,
                           cursorclass=pymysql.cursors.DictCursor,
                           init_command="SET time_zone = '+00:00'", connect_timeout=10,
                           read_timeout=60, write_timeout=60)


def sql(db, statement, args=()):
    with db.cursor() as cur:
        cur.execute(statement, args)
        return cur.fetchall()


def safe_credentials(runtime):
    for relative in ('credentials/google-application-credentials.json', 'credentials/mysql-password'):
        p = runtime / relative
        require(p.is_file() and p.resolve().is_relative_to(runtime), 'CREDENTIAL_BOUNDARY')
        require(p.stat().st_mode & 0o077 == 0, 'CREDENTIAL_PERMISSIONS')


def verify_database_generation(db, c):
    states = {row['source_kind']: row for row in sql(db, 'SELECT * FROM sync_state')}
    for source, table in TABLES.items():
        state = states.get(source)
        if state is None:
            require(not sql(db, f'SELECT 1 FROM {table} LIMIT 1') and
                    not sql(db, 'SELECT 1 FROM sync_runs WHERE source_kind=%s LIMIT 1', (source,)),
                    'UNBOUND_BILLING_DATA')
            continue
        require(state['identity_hash'] == identity(c, source) and state.get('usage_date_basis') == DATE_BASIS and
                state.get('billing_generation') == GENERATION and
                state.get('billing_account_id') == c['billing_account_id'], 'STATE_IDENTITY_MISMATCH')
    return states


def acquire_state(db, c, source):
    sql(db, """INSERT INTO sync_state
        (source_kind,identity_hash,earliest_usage_date,usage_date_basis,billing_generation,billing_account_id)
        VALUES (%s,%s,%s,%s,%s,%s) ON DUPLICATE KEY UPDATE source_kind=source_kind""",
        (source, identity(c, source), c['earliest_usage_date'], DATE_BASIS, GENERATION, c['billing_account_id']))
    return sql(db, 'SELECT * FROM sync_state WHERE source_kind=%s', (source,))[0]


def day_rows(queries, c, source, day, cutoff):
    view = c['dataset'] + '.' + c['sources'][source]['view']
    rows = queries.query(aggregate_sql(view, source), day=day, cutoff=cutoff,
                         account=c['billing_account_id'])
    now = utcnow()
    for row in rows:
        for key in MONEY:
            value = row[key]
            require(type(value) is int and -(2**63) <= value < 2**63, 'MONEY_OVERFLOW')
        require(row['net_cost_micros'] == row['gross_cost_micros'] + row['credit_micros'],
                'MONEY_INVARIANT')
        require(row['billing_account_id'] == c['billing_account_id'] and
                row['usage_date'] == day, 'FACT_BOUNDARY')
        # PyMySQL stores UTC DATETIME without tzinfo.
        row['source_export_time_max'] = row['source_export_time_max'].replace(tzinfo=None)
        row['refreshed_at'] = now
        logical_key = [row[k] for k in dimensions(source)]
        row['dimension_hash'] = hashlib.sha256(
            json.dumps(logical_key, default=scalar, ensure_ascii=False,
                       separators=(',', ':')).encode('utf-8')).digest()
    rows.sort(key=lambda r: r['dimension_hash'])
    require(len({r['dimension_hash'] for r in rows}) == len(rows), 'DIMENSION_HASH_COLLISION')
    return rows


def replace_day(db, source, day, rows):
    table = TABLES[source]
    sql(db, f'DELETE FROM {table} WHERE usage_date=%s', (day,))
    if rows:
        keys = dimensions(source) + MONEY + ['source_export_time_max', 'refreshed_at', 'dimension_hash']
        statement = f"INSERT INTO {table} ({','.join(keys)}) VALUES ({','.join(['%s'] * len(keys))})"
        with db.cursor() as cur:
            cur.executemany(statement, [[r[k] for k in keys] for r in rows])


def select_window(db, queries, c, source, mode, state, args):
    view = c['dataset'] + '.' + c['sources'][source]['view']
    cutoff = utcnow() - timedelta(seconds=c['settling_seconds'])
    prior = state['watermark_at']
    cap = c['maximum_days_per_batch']
    if mode == 'backfill':
        require(prior is None, 'BACKFILL_ALREADY_COMPLETE_USE_REFRESH')
        if state['backfill_cutoff'] is None:
            meta = queries.query(f'''SELECT MIN(usage_date) AS first_day,
                MAX(usage_date) AS last_day, MAX(export_time) AS newest,
                COUNTIF(billing_account_id IS NULL OR billing_account_id != @account) AS wrong_account
                FROM `{view}` WHERE export_time <= @cutoff''',
                account=c['billing_account_id'], cutoff=cutoff)[0]
            require(meta['wrong_account'] == 0, 'SOURCE_ACCOUNT_MISMATCH')
            require(meta['first_day'] is not None, 'EMPTY_SOURCE')
            require(meta['last_day'] <= pacific_date(cutoff), 'SOURCE_HISTORY_MISMATCH')
            if source == 'standard':
                require(meta['first_day'] <= date.fromisoformat(c['earliest_usage_date']),
                        'STANDARD_HISTORY_MISMATCH')
            sql(db, '''UPDATE sync_state SET earliest_usage_date=%s, backfill_cutoff=%s,
                backfill_next_date=%s, backfill_last_date=%s, newest_export_time=%s
                WHERE source_kind=%s''', (meta['first_day'], cutoff, meta['first_day'],
                                         meta['last_day'], meta['newest'], source))
            state = sql(db, 'SELECT * FROM sync_state WHERE source_kind=%s', (source,))[0]
        cutoff = state['backfill_cutoff']
        start = state['backfill_next_date']
        last = min(state['backfill_last_date'], start + timedelta(days=cap - 1))
        days = [start + timedelta(days=i) for i in range((last - start).days + 1)]
        final = last == state['backfill_last_date']
        # Google can populate historical exports long after their export_time.
        # The local snapshot cutoff is not an upstream export-time watermark:
        # using it would skip subsequently delivered older-dated exports.
        # Start incremental discovery from the newest export_time observed at
        # the backfill snapshot, with the normal configured overlap.
        newest = state['newest_export_time']
        require(newest is not None, 'EXPORT_TIME_MISSING')
        return days, cutoff, None, newest if final else None, newest, last + timedelta(days=1)
    require(prior is not None, 'BACKFILL_REQUIRED')
    if mode == 'refresh':
        require(args.start and args.end, 'REFRESH_DATES_REQUIRED')
        require(state['earliest_usage_date'] <= args.start <= args.end <= pacific_date(cutoff),
                'REFRESH_DATE_BOUNDARY')
        require((args.end - args.start).days < cap, 'REFRESH_TOO_LARGE')
        days = [args.start + timedelta(days=i) for i in range((args.end - args.start).days + 1)]
        return days, cutoff, None, prior, state['newest_export_time'], None
    start = prior - timedelta(seconds=c['overlap_seconds'])
    changed = queries.query(f'''SELECT usage_date, MAX(export_time) AS newest
        FROM `{view}` WHERE export_time >= @start AND export_time <= @cutoff
          AND billing_account_id = @account GROUP BY usage_date ORDER BY usage_date''',
        start=start, cutoff=cutoff, account=c['billing_account_id'])
    require(all(r['usage_date'] <= pacific_date(cutoff)
                for r in changed), 'SOURCE_HISTORY_MISMATCH')
    # Do not truncate this list: doing so could advance past an unprocessed correction.
    # Bound with query budgets instead; if exceeded, the complete unit is retried.
    observed = [r['newest'].replace(tzinfo=None) for r in changed]
    if state['newest_export_time'] is not None:
        observed.append(state['newest_export_time'])
    newest = max(observed) if observed else None
    watermark = max(prior, newest) if newest is not None else prior
    return [r['usage_date'] for r in changed], cutoff, start, watermark, newest, None


def collect(db, queries, c, runtime, source, args):
    state = acquire_state(db, c, source)
    run_id = uuid.uuid4().hex
    started = utcnow()
    sql(db, 'UPDATE sync_state SET last_attempt_at=%s WHERE source_kind=%s', (started, source))
    # Prune before every attempt, including repeated failures, after journal
    # recovery has resolved the previous decision. Never prune billing facts.
    sql(db, '''DELETE FROM sync_runs WHERE source_kind=%s AND run_id NOT IN
        (SELECT run_id FROM (SELECT run_id FROM sync_runs WHERE source_kind=%s
         ORDER BY started_at DESC LIMIT %s) AS keep_runs)''',
        (source, source, c['run_history_limit'] - 1))
    # Start evidence survives a killed process and never claims a successful run.
    sql(db, '''INSERT INTO sync_runs (run_id,source_kind,mode,started_at,status,
        prior_watermark,source_window_end) VALUES (%s,%s,%s,%s,'running',%s,%s)''',
        (run_id, source, args.command, started, state['watermark_at'], started))
    pub = Publication(runtime, Path(c['archive_root']), run_id)
    initial_bytes = queries.reserved
    try:
        queries.verify_view(source)
        days, cutoff, start, watermark, newest, next_day = select_window(
            db, queries, c, source, args.command, state, args)
        sql(db, '''UPDATE sync_runs SET source_window_start=%s,source_window_end=%s,
            affected_dates=%s WHERE run_id=%s''', (start, cutoff, encode(days), run_id))
        sql(db, 'UPDATE sync_state SET newest_export_time=%s WHERE source_kind=%s', (newest, source))
        records = [(day, day_rows(queries, c, source, day, cutoff)) for day in days]
        total = sum(len(rows) for _, rows in records)
        db.begin()
        files = []
        for day, rows in records:
            replace_day(db, source, day, rows)
            base = Path('daily') if source == 'standard' else Path('detailed/daily')
            relative = base / day.strftime('%Y/%m') / (day.isoformat() + '.csv.gz')
            files.append(pub.stage(relative, daily_archive(source, rows)))
        for name, data in summaries(db, source, cutoff, environment=c['environment']):
            files.append(pub.stage(Path('reports') / source / name, data))
        state = sql(db, 'SELECT * FROM sync_state WHERE source_kind=%s', (source,))[0]
        earliest = min(state['earliest_usage_date'], min(days, default=state['earliest_usage_date']))
        evidence = dict(run_id=run_id, environment=c['environment'], source_kind=source,
                        source_view=c['dataset'] + '.' + c['sources'][source]['view'],
                        billing_account_id=c['billing_account_id'], identity_hash=identity(c, source),
                        started_at=scalar(started), cutoff=scalar(cutoff),
                        prior_watermark=scalar(state['watermark_at']), resulting_watermark=scalar(watermark),
                        affected_dates=[d.isoformat() for d in days], rows_written=total, files=files,
                        query_bytes_reserved=queries.reserved - initial_bytes, **PROVENANCE,
                        earliest_available_usage_date=scalar(earliest),
                        backfill_last_usage_date=scalar(state['backfill_last_date']),
                        history_backfill_complete=watermark is not None)
        pub.evidence(Path('_sync') / started.strftime('%Y/%m') / (run_id + '.json'), evidence)
        pub.publish()
        finished = utcnow()
        sql(db, '''UPDATE sync_state SET last_success_at=%s, watermark_at=%s,
            newest_export_time=%s, earliest_usage_date=%s, last_error_code=NULL,
            backfill_next_date=COALESCE(%s,backfill_next_date) WHERE source_kind=%s''',
            (finished, watermark, newest, earliest, next_day, source))
        sql(db, '''UPDATE sync_runs SET status='success', finished_at=%s,
            resulting_watermark=%s,source_window_start=%s,source_window_end=%s,
            affected_dates=%s,rows_written=%s,files_written=%s,query_bytes_reserved=%s WHERE run_id=%s''',
            (finished, watermark, start, cutoff, encode(days), total, len(files) + 1,
             queries.reserved - initial_bytes, run_id))
        db.commit()
    except Exception as exc:
        # commit() can fail after the server committed: reconnect and consult its
        # durable decision before touching archive files or reporting failure.
        try:
            db.rollback()
            db.ping(reconnect=True)
            require(sql(db, "SELECT GET_LOCK(%s,0) AS acquired",
                             ('uk_aq_gcp_billing_' + c['environment'].lower() + '_collector',))[0]
                    ['acquired'] == 1, 'DATABASE_RECOVERY_LOCK_REQUIRED')
        except Exception:
            raise SafeError('DATABASE_RECOVERY_REQUIRED') from None
        committed = sql(db, 'SELECT status FROM sync_runs WHERE run_id=%s', (run_id,))[0]['status'] == 'success'
        Publication.recover(runtime, Path(c['archive_root']), db)
        if not committed:
            code = str(exc) if isinstance(exc, SafeError) else 'COLLECTION_FAILED'
            sql(db, '''UPDATE sync_runs SET status='failed', finished_at=%s,
                error_code=%s,query_bytes_reserved=%s WHERE run_id=%s''',
                (utcnow(), code, queries.reserved - initial_bytes, run_id))
            sql(db, 'UPDATE sync_state SET last_error_code=%s WHERE source_kind=%s', (code, source))
            raise SafeError(code) from None
    # All required files and prepared evidence exist at SQL commit. This final
    # success annotation/cleanup is recoverable; keep the journal if it fails.
    try:
        Publication.recover(runtime, Path(c['archive_root']), db)
    except Exception:
        raise SafeError('COMMITTED_PUBLICATION_FINALIZATION_PENDING') from None
    print(encode({'source': source, 'status': 'success', 'run_id': run_id,
                  'days': len(days), 'rows': total, 'watermark': watermark}), flush=True)


def reset_derived(db, c, root, runtime, args):
    """Clear the offline, account-bound derived copy using the existing locks."""
    require(args.confirm_account == c['billing_account_id'] and
            args.confirm_archive == root, 'RESET_DESTINATION_CONFIRMATION_REQUIRED')
    session = sql(db, 'SELECT DATABASE() AS db_name, CURRENT_USER() AS identity')[0]
    require(session == {'db_name': c['mysql_database'], 'identity': c['mysql_user'] + '@localhost'},
            'MYSQL_BOUNDARY')
    require(not (runtime / 'publication.json').exists() and
            not sql(db, "SELECT 1 FROM sync_runs WHERE status='running' LIMIT 1"),
            'SETTLE_PUBLICATION_BEFORE_RESET')
    states = sql(db, 'SELECT source_kind, identity_hash FROM sync_state')
    for table in TABLES.values():
        require(not sql(db, f'SELECT 1 FROM {table} WHERE BINARY billing_account_id <> %s LIMIT 1',
                        (c['billing_account_id'],)), 'FACT_ACCOUNT_MISMATCH')
    if root.exists():
        require(root.is_dir() and root.resolve() == root, 'ARCHIVE_BOUNDARY')
        clear_archive(root, c, states)
    db.begin()
    try:
        for table in (*TABLES.values(), 'sync_runs', 'sync_state'):
            sql(db, f'DELETE FROM {table}')
        db.commit()
    except Exception:
        db.rollback()
        raise
    print(encode({'status': 'reset', 'environment': c['environment']}))


def clear_archive(root, c, states):
    # Inventory the whole archive before removing anything. Unknown entries need
    # operator review. Do not follow directory symlinks or remove the root.
    binding = root / 'archive-identity.json'
    files, directories = [], []
    dir_pattern = re.compile(r'(?:detailed|(?:detailed/)?daily(?:/[0-9]{4}(?:/[0-9]{2})?)?|'
                             r'_sync(?:/[0-9]{4}(?:/[0-9]{2})?)?|reports(?:/standard|/detailed)?)')
    file_pattern = re.compile(
        r'(?:(?:detailed/)?daily/[0-9]{4}/[0-9]{2}/[0-9]{4}-[0-9]{2}-[0-9]{2}\.csv\.gz|'
        r'_sync/[0-9]{4}/[0-9]{2}/[0-9a-f]{32}\.json|'
        r'reports/(?:standard|detailed)/(?:daily|monthly-usage|monthly-invoice|services|skus)\.md|'
        r'reports/detailed/cloud-run-resources\.md)'
    )

    def unreadable(_error):
        raise SafeError('ARCHIVE_INVENTORY_UNAVAILABLE')

    for directory, children, names in os.walk(root, onerror=unreadable, followlinks=False):
        for name in children + names:
            path = Path(directory) / name
            require(not path.is_symlink(), 'UNEXPECTED_ARCHIVE_ENTRY')
            relative = path.relative_to(root).as_posix()
            if name in children:
                require(dir_pattern.fullmatch(relative) is not None, 'UNEXPECTED_ARCHIVE_ENTRY')
                directories.append(path)
            else:
                require(path.is_file() and path.stat().st_nlink == 1 and
                        (path == binding or file_pattern.fullmatch(relative) is not None),
                        'UNEXPECTED_ARCHIVE_ENTRY')
                if path != binding:
                    files.append(path)
    if binding.exists():
        marker = json.loads(binding.read_text())
        sources = marker.get('sources', {})
        require(marker.get('environment') == c['environment'] and set(sources) == set(TABLES) and
                bool(states) and all(sources[row['source_kind']] == row['identity_hash'] for row in states),
                'ARCHIVE_IDENTITY_MISMATCH')
    else:
        require(not files and not directories, 'NONEMPTY_UNBOUND_ARCHIVE')
    for path in files:
        path.unlink()
    for path in reversed(directories):
        path.rmdir()
    binding.unlink(missing_ok=True)
    fsync_dir(root)


def mark_reconciled(db, c, root, states, args):
    require(args.confirm_account == c['billing_account_id'] and args.reviewed_run and
            len(args.reviewed_run) == len(TABLES), 'RECONCILIATION_CONFIRMATION_REQUIRED')
    reviewed = set(args.reviewed_run)
    for source in TABLES:
        state = states.get(source)
        require(state and state['watermark_at'] is not None and not state['last_error_code'] and
                state['backfill_cutoff'] is not None and state['backfill_next_date'] is not None and
                state['backfill_last_date'] is not None and state['backfill_next_date'] > state['backfill_last_date'] and
                sql(db, f'SELECT 1 FROM {TABLES[source]} LIMIT 1'),
                'INCOMPLETE_BILLING_HISTORY')
        runs = sql(db, """SELECT run_id, mode, status, started_at FROM sync_runs WHERE source_kind=%s
                          ORDER BY started_at DESC, run_id DESC LIMIT 1""", (source,))
        require(runs and runs[0]['mode'] == 'incremental' and runs[0]['status'] == 'success' and
                runs[0]['run_id'] in reviewed, 'REVIEW_LATEST_INCREMENTAL_RUNS')
        run = runs[0]
        manifest = json.loads((root / '_sync' / run['started_at'].strftime('%Y/%m') /
                               (run['run_id'] + '.json')).read_text())
        require(all(manifest.get(key) == value for key, value in PROVENANCE.items()) and
                manifest.get('run_id') == run['run_id'] and manifest.get('status') == 'success' and
                manifest.get('identity_hash') == state['identity_hash'],
                'RECONCILIATION_MANIFEST_MISMATCH')
        reviewed.remove(run['run_id'])
    sql(db, 'UPDATE sync_state SET reconciled_at=%s', (utcnow(),))
    print(encode({'status': 'reconciled', 'environment': c['environment'], **PROVENANCE}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--environment', required=True, choices=['TEST', 'LIVE'])
    config_input = parser.add_mutually_exclusive_group(required=True)
    config_input.add_argument('--config', type=Path, help='Existing private config.json (TEST compatibility)')
    config_input.add_argument('--env-file', type=Path, help='Private per-environment .env settings')
    parser.add_argument('--runtime-root', required=True, type=Path)
    parser.add_argument('--source', choices=['standard', 'detailed', 'all'], default='standard')
    parser.add_argument('command', choices=['validate', 'render-views', 'backfill', 'incremental', 'refresh',
                                            'reset-derived', 'mark-reconciled'])
    parser.add_argument('--start', type=date.fromisoformat)
    parser.add_argument('--end', type=date.fromisoformat)
    parser.add_argument('--confirm-account')
    parser.add_argument('--confirm-archive', type=Path)
    parser.add_argument('--reviewed-run', action='append')
    args = parser.parse_args()
    c = load(args.env_file or args.config, args.runtime_root, args.environment)
    sources = list(c['sources']) if args.source == 'all' else [args.source]
    if args.command == 'validate':
        print(args.environment + ' configuration structurally valid; no credentials or services accessed')
        return 0
    if args.command == 'render-views':
        for source in sources:
            print(view_ddl(c, source))
        return 0
    runtime = args.runtime_root
    require(runtime.is_dir() and runtime.stat().st_mode & 0o077 == 0, 'PRIVATE_RUNTIME_REQUIRED')
    safe_credentials(runtime)
    os.umask(0o077)
    with (runtime / 'collector.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SafeError('COLLECTOR_ALREADY_RUNNING') from None
        db = connect(c, runtime)
        try:
            got = sql(db, "SELECT GET_LOCK(%s,0) AS acquired",
                             ('uk_aq_gcp_billing_' + c['environment'].lower() + '_collector',))[0]
            require(got['acquired'] == 1, 'DATABASE_COLLECTOR_ALREADY_RUNNING')
            root = Path(c['archive_root'])
            if args.command == 'reset-derived':
                reset_derived(db, c, root, runtime, args)
                return 0
            states = verify_database_generation(db, c)
            root.mkdir(parents=True, exist_ok=True)
            binding = {'environment': c['environment'], **PROVENANCE,
                       'sources': {s: identity(c, s) for s in c['sources']}}
            binding_file = root / 'archive-identity.json'
            if binding_file.exists():
                require(json.loads(binding_file.read_text()) == binding, 'ARCHIVE_IDENTITY_MISMATCH')
            else:
                require(not any(root.iterdir()), 'NONEMPTY_UNBOUND_ARCHIVE')
                require(not states and not (runtime / 'publication.json').exists(), 'ARCHIVE_IDENTITY_REQUIRED')
                atomic(binding_file, (encode(binding) + '\n').encode())
            Publication.recover(runtime, root, db)
            # An interrupted attempt with no committed decision is safe to retry.
            sql(db, "UPDATE sync_runs SET status='failed',finished_at=%s,error_code='INTERRUPTED' WHERE status='running'",
                (utcnow(),))
            sql(db, '''UPDATE sync_state s SET last_error_code='INTERRUPTED'
                WHERE EXISTS (SELECT 1 FROM sync_runs r WHERE r.source_kind=s.source_kind
                AND r.started_at=s.last_attempt_at AND r.error_code='INTERRUPTED')''')
            if args.command == 'mark-reconciled':
                mark_reconciled(db, c, root, states, args)
                return 0
            queries = Queries(c, runtime)
            failures = []
            for source in sources:
                try:
                    collect(db, queries, c, runtime, source, args)
                except SafeError as exc:
                    print(encode({'source': source, 'status': 'failed', 'code': str(exc)}), file=sys.stderr)
                    failures.append(str(exc))
                    # A pending journal must be resolved before another source can publish.
                    if (runtime / 'publication.json').exists():
                        break
            return int(bool(failures))
        finally:
            db.close()  # advisory lock released by MySQL, including process death


if __name__ == '__main__':
    try:
        sys.exit(main())
    except SafeError as error:
        print(encode({'status': 'stopped', 'code': str(error)}), file=sys.stderr)
        sys.exit(1)
    except Exception:
        # No raw SDK/SQL/auth exception strings in launchd or Dropbox evidence.
        print('{"status":"stopped","code":"CONFIGURATION_OR_RUNTIME_FAILURE"}', file=sys.stderr)
        sys.exit(1)
