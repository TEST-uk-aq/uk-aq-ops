#!/usr/bin/env python3
"""Operator-only TEST billing reconciliation. No cloud or database writes."""
import gzip
import hashlib
import io
import json
import os
import plistlib
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

os.umask(0o077)
REPO = 'TEST-uk-aq/uk-aq-ops'
PROJECT = 'project-53835517-a266-48e3-8d9'
PRIVATE = Path.home() / '.local/share/uk-aq-hosted-billing/TEST'
SOURCES = ('standard', 'detailed')
LIMIT = 96 * 1024 * 1024
STAGE = 'startup'

class Stop(Exception):
    pass

def check(ok, code):
    if not ok:
        raise Stop(code)

def stage(name):
    global STAGE
    STAGE = name
    print(name, flush=True)

def git(*args):
    p = subprocess.run(['git', *args], capture_output=True, text=True)
    check(p.returncode == 0, 'GIT_CHECK_FAILED')
    return p.stdout.strip()

def private_bytes(path, limit, *, repository_dotenv=False):
    import stat
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        # Repository .env is used only to locate the private MySQL reader.
        # Allow group/other read access there, never write or execute access.
        forbidden = 0o033 if repository_dotenv else 0o077
        code = ('REPO_DOTENV_PERMISSIONS' if repository_dotenv
                else 'PRIVATE_BILLING_FILE_PERMISSIONS')
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
              and not info.st_mode & forbidden, code)
        result = stream.read(limit + 1)
    check(len(result) <= limit, 'PRIVATE_FILE_TOO_LARGE')
    return result

def dotenv_fields(path, names, *, repository_dotenv=False):
    values = {}
    # Only retain the explicitly required settings. Never echo file contents.
    for line in private_bytes(path, 8 * 1024 * 1024,
                              repository_dotenv=repository_dotenv).decode().splitlines():
        key, sep, value = line.partition('=')
        key = key.strip().removeprefix('export ').strip()
        if sep and key in names:
            check(key not in values, 'DUPLICATE_SETTING')
            value = value.strip()
            if len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
                value = value[1:-1]
            values[key] = value
    check(set(values) == set(names) and all(values.values()), 'MISSING_SETTING')
    return values

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def unpack(raw, limit=LIMIT):
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as f:
        data = f.read(limit + 1)
    check(len(data) <= limit, 'OBJECT_LIMIT')
    return json.loads(data)

def ts(v):
    if isinstance(v, str):
        v = datetime.fromisoformat(v.replace('Z', '+00:00'))
    if v.tzinfo is not None:
        v = v.astimezone(timezone.utc).replace(tzinfo=None)
    return v

def iso(v):
    return ts(v).isoformat(timespec='microseconds') + 'Z'

def dstr(v):
    return v.isoformat() if isinstance(v, date) else v

def norm(v):
    return dstr(v)

def exact_rows(rows, dims, money):
    result = {}
    for row in rows:
        k = tuple(norm(row[f]) for f in dims)
        v = tuple(int(row[f]) for f in money)
        check(v[0] + v[1] == v[2], 'MONEY_INVARIANT')
        check(k not in result, 'DUPLICATE_FACT')
        result[k] = (*v, iso(row['source_export_time_max']))
    return result

def by_day(rows):
    result = defaultdict(dict)
    for k, v in rows.items():
        result[k[0]][k] = v
    return result

def totals(rows, dims, fields):
    indexes = [dims.index(f) for f in fields]
    out = defaultdict(lambda: [0, 0, 0])
    for k, v in rows.items():
        group = tuple(k[i] for i in indexes)
        for i in range(3):
            out[group][i] += v[i]
    return dict(out)

def compare(a, b):
    return {'missing': len(b.keys() - a.keys()),
            'extra': len(a.keys() - b.keys()),
            'different': sum(a[k] != b[k] for k in a.keys() & b.keys())}

def equal(a, b):
    return a == b

def date_range(first, last):
    a, b = date.fromisoformat(first), date.fromisoformat(last)
    check(a <= b and (b-a).days <= 1500, 'HISTORY_BOUNDARY')
    return [(a + timedelta(days=i)).isoformat() for i in range((b-a).days+1)]

def main():
    stage('Checking TEST repository and configuration')
    remote = git('remote', 'get-url', 'origin').removesuffix('.git')
    check(remote in (f'https://github.com/{REPO}', f'git@github.com:{REPO}',
                     f'ssh://git@github.com/{REPO}'), 'NOT_TEST_REPO')
    root = Path(git('rev-parse', '--show-toplevel')).resolve()
    # Reuse only tracked repository helpers, not any arbitrary local module.
    helpers = ['hosted/gcp_billing', 'local/gcp_billing', 'local/dashboard/server']
    check(not git('status', '--porcelain', '--untracked-files=no', '--', *helpers),
          'UNCOMMITTED_BILLING_CODE')
    sys.path[:0] = [str(root / p) for p in helpers]
    from billing_generation import PROVENANCE, TABLES, pacific_date
    from configuration import load
    from collector import Queries
    from queries import dimensions, MONEY
    from storage import Bucket, json_bytes
    from collect import source_identity
    from snapshot import disclosure, make_snapshot, observed_history
    from uk_aq_dashboard_billing_store import read_configuration, billing_snapshot
    from uk_aq_dashboard_billing_reports import RESOURCE_SERVICE_CATEGORIES

    settings = dotenv_fields(PRIVATE / 'billing.env', {
        'HOSTED_BILLING_SOURCE_CONFIG', 'HOSTED_BILLING_R2_CONFIG',
        'HOSTED_BILLING_R2_STATE_KEY', 'HOSTED_BILLING_R2_STATE_SECRET_ACCESS_KEY',
        'HOSTED_BILLING_R2_SERVING_KEY', 'HOSTED_BILLING_R2_SERVING_SECRET_ACCESS_KEY',
        'HOSTED_BILLING_DISCLOSURE_POLICY', 'HOSTED_BILLING_POLICY_SHA256',
        'HOSTED_BILLING_ENABLED'})
    c = json.loads(settings['HOSTED_BILLING_SOURCE_CONFIG'])
    r2 = json.loads(settings['HOSTED_BILLING_R2_CONFIG'])
    check(settings['HOSTED_BILLING_ENABLED'] == 'false'
          and c['environment'] == r2['environment'] == 'TEST'
          and c['query_project'] == PROJECT
          and c['dataset'] == PROJECT + '.gcp_billing_export'
          and c['location'] == 'europe-west2'
          and r2['endpoint'] == 'https://7e20426335c509cc77483210fa7ead0f.r2.cloudflarestorage.com'
          and r2['state_bucket'] == 'uk-aq-hosted-billing-state-test'
          and r2['serving_bucket'] == 'uk-aq-hosted-billing-serving-test', 'TEST_BOUNDARY')
    check(c['maximum_bytes_billed'] == 1073741824
          and c['maximum_run_bytes'] == 8589934592, 'QUERY_BUDGET_MISMATCH')
    for source in SOURCES:
        check(c['sources'][source]['view'] == f'uk_aq_billing_{source}_pacific_v2', 'VIEW_BOUNDARY')
    raw_policy = settings['HOSTED_BILLING_DISCLOSURE_POLICY'].encode()
    check(sha(raw_policy) == settings['HOSTED_BILLING_POLICY_SHA256'], 'POLICY_DIGEST')
    policy = disclosure(raw_policy)
    approved, labels, vat_enabled = policy
    check(settings['HOSTED_BILLING_R2_STATE_KEY'] != settings['HOSTED_BILLING_R2_SERVING_KEY'], 'BUCKET_ISOLATION')

    # Discover the already-installed TEST collector's explicit credential location.
    plist = Path.home() / 'Library/LaunchAgents/co.uk.ukaq.gcp-billing.test.plist'
    with plist.open('rb') as f:
        args = plistlib.load(f)['ProgramArguments']
    def argument(flag):
        if flag in args:
            return args[args.index(flag)+1]
        return next((x.split('=', 1)[1] for x in args if x.startswith(flag+'=')), None)
    check(argument('--environment') == 'TEST', 'LOCAL_COLLECTOR_ENVIRONMENT')
    runtime_value = argument('--runtime-root')
    config_value = argument('--env-file') or argument('--config')
    check(runtime_value and config_value, 'LOCAL_COLLECTOR_ARGUMENTS')
    runtime, local_config = Path(runtime_value), Path(config_value)
    lc = load(local_config, runtime, 'TEST')
    check(all(lc[k] == c[k] for k in ('environment', 'query_project', 'dataset', 'location', 'billing_account_id')),
          'LOCAL_SOURCE_MISMATCH')
    check(runtime.is_dir() and not runtime.stat().st_mode & 0o077, 'PRIVATE_RUNTIME_REQUIRED')
    credential = runtime / 'credentials/google-application-credentials.json'
    check(credential.is_file() and credential.resolve().is_relative_to(runtime)
          and not credential.stat().st_mode & 0o077, 'GCP_CREDENTIAL_BOUNDARY')
    for source in SOURCES:
        check(all(lc['sources'][source][k] == c['sources'][source][k]
                  for k in ('view', 'raw_table')), 'SOURCE_MISMATCH')
    reader_path = dotenv_fields(
        root / '.env', {'UK_AQ_DASHBOARD_BILLING_READER_CONFIG'},
        repository_dotenv=True)
    os.environ['UK_AQ_ENV_NAME'] = 'TEST'
    os.environ['UK_AQ_DASHBOARD_BILLING_READER_CONFIG'] = reader_path['UK_AQ_DASHBOARD_BILLING_READER_CONFIG']
    reader = read_configuration()
    check(reader.account == c['billing_account_id'] and reader.uk_standard_vat == vat_enabled
          and set(reader.resources.values()) == set(approved), 'READER_POLICY_MISMATCH')

    buckets = {}
    for role in ('state', 'serving'):
        prefix = 'HOSTED_BILLING_R2_' + role.upper()
        buckets[role] = Bucket(r2['endpoint'], r2[role+'_bucket'], {
            'access_key_id': settings[prefix+'_KEY'],
            'secret_access_key': settings[prefix+'_SECRET_ACCESS_KEY']})
    def read_pointer(source):
        raw, _ = buckets['serving'].read(f'v1/current/{source}.json', 65536)
        return raw, json.loads(raw)

    stage('Reading committed TEST R2 facts and snapshots')
    hosted = {}
    for source in SOURCES:
        raw_head, head = read_pointer(source)
        version = head['version']
        check(re.fullmatch(r'[0-9a-f]{32}', version) and head['environment'] == 'TEST'
              and head['source'] == source and head['schema'] == 1
              and all(head[k] == v for k,v in PROVENANCE.items())
              and head['policy'] == sha(raw_policy), 'POINTER_IDENTITY')
        state = head['state']
        check(state['backfill_next_date'] > state['backfill_last_date'] and state['watermark_at']
              and state['last_incremental_success_at'] and not state['last_error_code']
              and head['runs'][0]['status'] == 'success', 'HOSTED_NOT_READY')
        raw_commit, _ = buckets['state'].read(f'v1/{source}/commits/{version}.json.gz', LIMIT, verify=True)
        commit = unpack(raw_commit)
        check(commit['identity'] == source_identity(c, source) and commit['source'] == source
              and commit['version'] == version, 'COMMIT_IDENTITY')
        check(all(state[k] == v for k,v in commit['state'].items()), 'COMMIT_STATE_MISMATCH')
        facts = []
        cutoffs = {}
        for day, entry in commit['days'].items():
            check(entry['count'] == len(entry['rows']) and sha(json_bytes(entry['rows'])) == entry['sha256']
                  and all(row['usage_date'] == day and row['billing_account_id'] == c['billing_account_id']
                          for row in entry['rows']), 'FACT_INTEGRITY')
            cutoffs[day] = entry['cutoff']
            check(ts(entry['cutoff']) <= ts(state['cutoff']), 'DAY_CUTOFF')
            facts.extend(entry['rows'])
        expected_days = set(date_range(state['earliest_usage_date'], state['backfill_last_date']))
        check(expected_days <= set(cutoffs), 'MISSING_BACKFILL_DAYS')
        raw_snap, _ = buckets['serving'].read(f'v1/{source}/snapshots/{version}.json.gz', 16*1024*1024, verify=True)
        check(len(raw_snap) == head['bytes'] and sha(raw_snap) == head['sha256'], 'SNAPSHOT_DIGEST')
        snap = unpack(raw_snap)
        meta = {'environment':'TEST','source':source,**PROVENANCE,'schema':1,'policy':sha(raw_policy),'version':version}
        # Compare the same JSON representation as the collector publishes.
        # In particular, COLUMNS is a tuple before serialization and a list
        # after decoding the stored snapshot.
        expected = json.loads(json_bytes(make_snapshot(facts, source, policy, meta)))
        check(set(snap) == set(expected), f'{source.upper()}_SNAPSHOT_FIELDS')
        for key in sorted(set(expected) - {'rows'}):
            check(snap[key] == expected[key],
                  f'{source.upper()}_SNAPSHOT_METADATA_{key.upper()}')
        check(len(snap['rows']) == head['row_count'] and sorted(map(tuple,snap['rows'])) == sorted(map(tuple,expected['rows'])), 'SNAPSHOT_PROJECTION')
        check(json.loads(json_bytes(observed_history(expected['coverage']))) == head['coverage'], 'POINTER_COVERAGE')

        # Independent projection check: exact per-fact VAT using Decimal, and
        # resource mapping against the approved tuples, including withheld groups.
        projected = defaultdict(lambda: [0,0,0,0])
        for f in facts:
            ids = tuple(sha(f[k].encode()) if f[k] else 'account' for k in ('project_id','service_id','sku_id'))
            resource = None
            if source == 'detailed':
                ident = tuple(f[k] for k in ('project_id','resource_name','resource_global_name'))
                if not ident[0]:
                    resource = 'account-withheld' if any(ident[1:]) else 'account-unassigned'
                elif f['service_id'] in RESOURCE_SERVICE_CATEGORIES:
                    resource = RESOURCE_SERVICE_CATEGORIES[f['service_id']][0]
                elif not any(ident[1:]):
                    resource = 'unassigned'
                else:
                    resource = approved.get(ident,'withheld')
            g, cr = (int(f[k]) for k in MONEY[:2])
            factor = Decimal('1.2') if vat_enabled and f['currency']=='GBP' and f['cost_type']=='regular' else Decimal(1)
            gv, cv = [int((Decimal(n)*factor).quantize(Decimal('1'), rounding=ROUND_HALF_UP)) for n in (g,cr)]
            key = (f['usage_date'],f['invoice_month'],f['currency'],f['cost_type'],*ids,resource)
            for i,n in enumerate((g,cr,gv,cv)):
                projected[key][i] += n
        actual = {tuple(row[:8]):[int(n) for n in row[8:]] for row in snap['rows']}
        check(len(actual)==len(snap['rows']) and actual == dict(projected), 'INDEPENDENT_VAT_OR_RESOURCE_PROJECTION')
        hosted[source] = (raw_head, head, cutoffs, exact_rows(facts, dimensions(source), MONEY))
        print(f'  {source}: {len(cutoffs)} committed dates; {len(facts)} private facts; {len(actual)} serving rows verified.', flush=True)

    stage('Reading consistent TEST MySQL snapshot using dashboard read-only account')
    local = {}
    with billing_snapshot(reader) as (cur, snapshot_at):
        for source in SOURCES:
            dims = dimensions(source)
            cur.execute('SELECT * FROM sync_state WHERE source_kind=%s',(source,))
            state = cur.fetchone()
            check(state and not state['last_error_code'], 'LOCAL_COLLECTION_STATE')
            cur.execute(f"SELECT {','.join(dims+MONEY+['source_export_time_max','refreshed_at'])} FROM {TABLES[source]}")
            rows = cur.fetchall()
            check(all(row['billing_account_id'] == c['billing_account_id'] for row in rows), 'LOCAL_ACCOUNT_MISMATCH')
            cur.execute("SELECT started_at,finished_at,source_window_end,affected_dates FROM sync_runs WHERE source_kind=%s AND status='success' AND mode IN ('backfill','incremental','refresh') ORDER BY finished_at,run_id",(source,))
            evidence = {}
            for run in cur.fetchall():
                days = run['affected_dates']
                if isinstance(days,(bytes,str)):
                    days=json.loads(days)
                for day in days or []:
                    evidence[dstr(day)] = run
            # For non-empty dates, verify that the rows really belong to the
            # recorded last successful refresh; pruned run history is not guessed.
            refreshed = defaultdict(set)
            for row in rows:
                refreshed[dstr(row['usage_date'])].add(ts(row['refreshed_at']))
            cutoffs = {}
            for day, run in evidence.items():
                if run['source_window_end'] and run['finished_at'] and all(
                    ts(run['started_at']) <= t <= ts(run['finished_at']) for t in refreshed[day]):
                    cutoffs[day] = iso(run['source_window_end'])
            local[source]=(exact_rows(rows,dims,MONEY),cutoffs)
            print(f'  {source}: {len(rows)} MySQL facts; {len(cutoffs)} dates with retained cutoff evidence.',flush=True)

    stage('Comparing both copies against authoritative BigQuery at their recorded cutoffs')
    query = Queries(c, runtime, labels={'uk_aq_runtime':'local','uk_aq_mode':'reconciliation'})
    report = {'environment':'TEST','created_at':iso(datetime.now(timezone.utc)),
              'git_revision':git('rev-parse','HEAD'),'sources':{}}
    needs_review = False
    for source in SOURCES:
        dims=dimensions(source)
        raw_head,head,hcut,hrows=hosted[source]
        lrows,lcut=local[source]
        hday,lday=by_day(hrows),by_day(lrows)
        # One bounded query per source. Window labels intentionally duplicate
        # rows only for independent comparison, never for cost summation.
        current_cut=head['state']['cutoff']
        end=pacific_date(ts(current_cut)).isoformat()
        start=min(head['state']['earliest_usage_date'], min(lday,default=head['state']['earliest_usage_date']))
        windows=[{'side':'hosted','day':d,'cutoff':v} for d,v in hcut.items()]
        windows += [{'side':'local','day':d,'cutoff':v} for d,v in lcut.items()]
        windows += [{'side':'current','day':d,'cutoff':current_cut} for d in date_range(start,end)]
        check(len(windows)<=5000,'WINDOW_LIMIT')
        query.verify_view(source)
        view=c['dataset']+'.'+c['sources'][source]['view']
        cols=', '.join('b.'+x for x in dims)
        statement=f'''WITH windows AS (
          SELECT JSON_VALUE(w,'$.side') AS side,
                 CAST(JSON_VALUE(w,'$.day') AS DATE) AS day,
                 CAST(JSON_VALUE(w,'$.cutoff') AS TIMESTAMP) AS cutoff
          FROM UNNEST(JSON_QUERY_ARRAY(@windows)) AS w
        )
        SELECT w.side AS side, {cols},
          SUM(b.gross_cost_micros) AS gross_cost_micros,
          SUM(b.credit_micros) AS credit_micros,
          SUM(b.gross_cost_micros)+SUM(b.credit_micros) AS net_cost_micros,
          MAX(b.export_time) AS source_export_time_max
        FROM `{view}` AS b JOIN windows AS w
          ON b.usage_date=w.day AND b.export_time<=w.cutoff
        WHERE b.billing_account_id=@account
        GROUP BY w.side, {cols}'''
        records=query.query(statement,windows=json.dumps(windows,separators=(',',':')),account=c['billing_account_id'])
        sides={side:exact_rows((r for r in records if r['side']==side),dims,MONEY) for side in ('hosted','local','current')}
        bqh,bql,bqc=(sides[x] for x in ('hosted','local','current'))
        qhd,qld,qcd=map(by_day,(bqh,bql,bqc))
        counts=Counter()
        exceptions=[]
        for day in sorted(set(hcut)|set(lcut)|set(hday)|set(lday)|set(qcd)):
            h=hday.get(day,{}); l=lday.get(day,{})
            flags=[]
            if day in hcut and h != qhd.get(day,{}):
                flags.append('HOSTED_VS_BIGQUERY_MISMATCH')
            if day in hcut and h != qcd.get(day,{}) and day <= end:
                flags.append('HOSTED_CHANGED_AT_GLOBAL_CUTOFF')
            if day not in hcut and qcd.get(day):
                flags.append('HOSTED_UNCOLLECTED_DATE')
            if day in lcut and l != qld.get(day,{}):
                flags.append('LOCAL_VS_BIGQUERY_MISMATCH')
            if h != l:
                if day in hcut and day in lcut and h == qhd.get(day,{}) and l == qld.get(day,{}):
                    counts['different_cutoffs_explained'] += 1
                    flags.append('EXPLAINED_CUTOFF_DIFFERENCE')
                else:
                    flags.append('LOCAL_COMPARISON_UNRESOLVED')
            else:
                counts['hosted_local_exact_match_dates'] += 1
            if day not in lcut:
                counts['local_cutoff_not_retained_dates'] += 1
            for flag in flags:
                counts[flag] += 1
            if flags:
                exceptions.append({'date':day,'flags':flags,'hosted_cutoff':hcut.get(day),
                                   'local_cutoff':lcut.get(day),'hosted_local_difference':compare(h,l)})
        # For a local exact match, absent old run evidence is not a mismatch,
        # but does not establish an independently known local cutoff either.
        blockers=sum(v for k,v in counts.items() if k.isupper() and k!='EXPLAINED_CUTOFF_DIFFERENCE')
        if not equal(hrows,bqh):
            blockers+=1
        # Full tuple equality also proves these independent aggregate grains.
        daily=totals(hrows,dims,('usage_date','currency')) == totals(bqh,dims,('usage_date','currency'))
        invoice=totals(hrows,dims,('invoice_month','currency')) == totals(bqh,dims,('invoice_month','currency'))
        if not daily or not invoice:
            blockers+=1
        needs_review |= bool(blockers)
        report['sources'][source]={'version':head['version'],'hosted_fact_count':len(hrows),'bigquery_hosted_fact_count':len(bqh),
            'local_fact_count':len(lrows),'hosted_cutoff':current_cut,'hosted_exact_tuple_comparison':compare(hrows,bqh),
            'daily_currency_totals_match':daily,'invoice_month_currency_totals_match':invoice,'counts':dict(counts),
            'exceptions':exceptions,'needs_review':bool(blockers)}
        print(f'  {source}: hosted vs BigQuery full tuples: {"MATCH" if hrows==bqh else "MISMATCH"}',flush=True)
        print(f'  Daily/currency totals: {"MATCH" if daily else "MISMATCH"}; invoice/currency totals: {"MATCH" if invoice else "MISMATCH"}',flush=True)
        print(f'  Local exact-match dates: {counts["hosted_local_exact_match_dates"]}; explained cutoff differences: {counts["different_cutoffs_explained"]}',flush=True)
        print(f'  Dates without retained local cutoff: {counts["local_cutoff_not_retained_dates"]}; review flags: {blockers}',flush=True)
        for flag,n in sorted(counts.items()):
            if flag.isupper() and flag!='EXPLAINED_CUTOFF_DIFFERENCE':
                print(f'    {flag}: {n}',flush=True)
        print(f'  Reviewed version: {head["version"]}',flush=True)

    stage('Checking R2 pointers remained unchanged during reconciliation')
    for source in SOURCES:
        new,_=read_pointer(source)
        check(new == hosted[source][0],'HOSTED_POINTER_CHANGED')
    report['query_bytes_reserved']=query.reserved
    report['needs_review']=needs_review
    target=PRIVATE/('reconciliation-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'.json')
    with target.open('x') as f:
        json.dump(report,f,indent=2)
        f.write('\n')
    print(f'BigQuery reserved budget: {query.reserved/1048576:.2f} MiB',flush=True)
    print(f'Private report saved: {target.name}',flush=True)
    print('RESULT: '+('REVIEW REQUIRED' if needs_review else 'MATCH AT REVIEWED CUTOFFS'),flush=True)
    print('No database or cloud writes performed; no reconciliation attestation submitted.',flush=True)
    return 2 if needs_review else 0

if __name__=='__main__':
    try:
        sys.exit(main())
    except Stop as exc:
        sys.exit(f'Stopped at {STAGE}: {exc}')
    except KeyboardInterrupt:
        sys.exit('Stopped by operator.')
    except Exception:
        # Do not emit provider exceptions, configuration details or credentials.
        sys.exit(f'Stopped at {STAGE}: operation failed; no private details displayed.')
