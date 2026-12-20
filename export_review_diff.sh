#!/usr/bin/env bash
# Operator-only, local TEST working-tree review export. No promotion or upload.
# Run from the root of the ordinary TEST Ops checkout (or by absolute path).
# No repository arguments selects all eight supported TEST repositories.
# Examples: ./export_review_diff.sh media ops; ./export_review_diff.sh all
set -euo pipefail
SCRIPT_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec python3 - "$SCRIPT_DIR" "$@" <<'PY'
import argparse
import datetime as dt
import difflib
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo

REPOS = {
    'ingest': 'TEST-uk-aq-ingest', 'ops': 'TEST-uk-aq-ops',
    'media': 'TEST-uk-aq-media', 'schema': 'TEST-uk-aq-schema',
    'website': 'TEST-uk-aq.github.io', 'pop-ingest': 'TEST-uk-aq-population-ingest',
    'integrity-factory': 'TEST-uk-aq-integrity-factory',
    'system-docs': 'TEST-uk-aq-system-docs',
}
CODE_EXT = {'.ts','.tsx','.js','.jsx','.mjs','.cjs','.py','.sh','.bash','.sql','.css','.scss','.html','.go','.rs','.rb','.java','.c','.h','.cpp','.swift','.r'}
TEXT_EXT = CODE_EXT | {'.md','.yaml','.yml','.toml','.jsonc','.json'}
DENIED = {'archive','archives','node_modules','vendor','dist','build','coverage','__pycache__',
          'artifacts','logs','log','backups','backup','private','secrets','credentials',
          'cache','caches','reports','reviews','promotion_candidates','.git','.venv','venv',
          '.vscode','.idea','.wrangler','.terraform','_codex_context','fixtures','testdata'}
# Strong indicators remain excluded even in tracked source. Ordinary source
# names such as *_backup.mjs or *_auth.py are not themselves secret evidence.
DENIED_NAME = re.compile(r'(^|[._-])(secret|secrets|credential|credentials|password|passwords|keyring|cookie|cookies|private|dump|trace|transcript)([._-]|$)', re.I)
AMBIGUOUS_NAME = re.compile(r'(^|[._-])(token|tokens|auth|oauth|local|backup|session)([._-]|$)', re.I)
# Preserve exclusions for common local/backup variants of source files.
LOCAL_COPY_NAME = re.compile(r'\.(?:local|backup|bak|old|orig|save|copy)(?:\.|$)', re.I)
# Conservative indicators only. The operator must still review the report locally.
SECRET = re.compile(r'-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{24,}|AIza[A-Za-z0-9_-]{30,})\b|https?://[^\s/:@]+:[^\s/@]+@|(?im:^\s*["\']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|authorization|aws_secret_access_key)["\']?\s*[:=]\s*["\'][^"\'\r\n]{12,}["\'])')
MAX_FILE = 512 * 1024
MAX_TOTAL = 12 * 1024 * 1024
MAX_FILES = 300

class ReviewError(Exception):
    pass

def git(repo, *args, allowed=(0,)):
    env = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1', GIT_TERMINAL_PROMPT='0', GIT_PAGER='cat')
    p = subprocess.run(['git','--no-pager','--literal-pathspecs','-c','core.fsmonitor=false',
                        '-c','core.hooksPath=/dev/null','-c','protocol.allow=never',
                        '-C',str(repo),*args], env=env, stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL, timeout=60)
    if p.returncode not in allowed:
        raise ReviewError('A local Git inspection failed; no complete report produced.')
    return p.stdout

def exclusion_reason(path, *, tracked):
    p = PurePosixPath(path)
    if p.is_absolute() or '..' in p.parts or not p.parts or any(ord(c)<32 or ord(c)==127 for c in path):
        return 'Unsafe path'
    if any(x.lower() in DENIED or x.startswith('.') and x != '.github' for x in p.parts):
        return 'Excluded directory or hidden path'
    if DENIED_NAME.search(p.name) or LOCAL_COPY_NAME.search(p.name) or p.name.lower() in {'package-lock.json','deno.lock','ops_vars.txt','env-vars-master.csv'}:
        return 'Sensitive, local-copy or generated filename'
    source = p.suffix.lower() in CODE_EXT or p.name in {'Dockerfile','Makefile'}
    # Allow ambiguous terms only in Git-tracked source; content checks still
    # inspect both the committed and working versions before exporting.
    if AMBIGUOUS_NAME.search(p.name) and not (tracked and source):
        return 'Ambiguous filename in untracked source or non-code content'
    # Config/data JSON is not source by default, except common package/TS manifests.
    if p.suffix.lower() == '.json' and p.name not in {'package.json','tsconfig.json'} and not p.name.startswith('tsconfig.'):
        return 'JSON data or configuration outside recognised templates'
    if p.suffix.lower() in {'.yaml','.yml','.toml','.jsonc'} and not path.startswith('.github/workflows/'):
        if p.name not in {'wrangler.toml','wrangler.jsonc','pyproject.toml'}:
            return 'Configuration outside recognised templates'
    if p.suffix.lower() not in TEXT_EXT and not source:
        return 'Unsupported file type'
    return None

def select_paths(statuses, requested=None):
    selected, excluded = [], []
    for path, status in sorted(statuses.items()):
        reason = ('Outside requested scope' if requested is not None and path not in requested
                  else exclusion_reason(path, tracked=status != '??'))
        if reason:
            excluded.append((path, status, reason))
        else:
            selected.append((path, status))
    return selected, excluded

def paths_from_status(repo):
    raw = git(repo,'status','--porcelain=v1','-z','--untracked-files=all','--no-renames','--ignore-submodules=all')
    result = {}
    for item in raw.split(b'\0'):
        if not item:
            continue
        s = os.fsdecode(item)
        if len(s)<4 or s[2]!=' ':
            raise ReviewError('Unexpected Git status format.')
        result[s[3:]]=s[:2]
    return result

def identity(repo):
    return git(repo,'rev-parse','--verify','HEAD').decode().strip(), git(repo,'rev-parse','--abbrev-ref','HEAD').decode().strip()

def exact_file(root, rel):
    path = root
    for i, part in enumerate(PurePosixPath(rel).parts):
        path = path / part
        try: mode = path.lstat().st_mode
        except FileNotFoundError: return None
        if stat.S_ISLNK(mode) or (i<len(PurePosixPath(rel).parts)-1 and not stat.S_ISDIR(mode)):
            raise ReviewError('Non-regular or linked path; omitted.')
    if not stat.S_ISREG(mode):
        raise ReviewError('Non-regular or linked path; omitted.')
    if path.stat().st_size > MAX_FILE:
        raise ReviewError('File exceeds size limit; omitted.')
    fd=os.open(path, os.O_RDONLY | getattr(os,'O_NOFOLLOW',0))
    with os.fdopen(fd,'rb') as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            raise ReviewError('Non-regular file; omitted.')
        data=f.read(MAX_FILE+1)
    if len(data)>MAX_FILE: raise ReviewError('File exceeds size limit; omitted.')
    return data

def old_file(repo, revision, path):
    info = git(repo,'ls-tree','-z',revision,'--',path)
    if not info: return None, None
    entries=info.rstrip(b'\0').split(b'\0')
    if len(entries)!=1: raise ReviewError('Unexpected tree entry; omitted.')
    metadata, name=entries[0].split(b'\t',1)
    mode, typ, oid=metadata.decode('ascii').split(' ')
    if os.fsdecode(name)!=path or typ!='blob' or mode not in {'100644','100755'}:
        raise ReviewError('Non-regular committed file; omitted.')
    if int(git(repo,'cat-file','-s',oid))>MAX_FILE: raise ReviewError('Committed file exceeds size limit; omitted.')
    return git(repo,'cat-file','blob',oid), mode

def checked_text(data):
    if data is None: return ''
    if b'\0' in data: raise ReviewError('Binary content; omitted.')
    try: s=data.decode('utf-8')
    except UnicodeDecodeError: raise ReviewError('Non-UTF-8 content; omitted.')
    if SECRET.search(s): raise ReviewError('Possible credential-bearing content; omitted.')
    return s

def emit_diff(old, new, path):
    a=checked_text(old); b=checked_text(new)
    # Raw source bytes, no Git external diff drivers or text conversion.
    if old is None: old_label='/dev/null'
    else: old_label='a/'+path
    if new is None: new_label='/dev/null'
    else: new_label='b/'+path
    parts=[]
    for line in difflib.unified_diff(a.splitlines(keepends=True),b.splitlines(keepends=True),
                                     fromfile=old_label,tofile=new_label,n=3):
        parts.append(line if line.endswith('\n') else line+'\n\\ No newline at end of file\n')
    return ''.join(parts)

def digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else 'absent'

def snapshot(repo, head, selected, archive_day):
    records=[]
    for path, status in selected:
        try:
            if 'U' in status or status in {'AA','DD'}: raise ReviewError('Unmerged file; omitted.')
            old, old_mode=old_file(repo,head,path)
            new=exact_file(repo,path)
            checked_text(old); checked_text(new)
            new_mode=None if new is None else ('100755' if (repo/path).stat().st_mode & stat.S_IXUSR else '100644')
            diff=emit_diff(old,new,path)
            if old is None: archive='New file: no original archive required'
            elif any(part.lower() in {'test','tests','__tests__'} for part in PurePosixPath(path).parts[:-1]) or re.search(r'\.(?:test|spec)\.[^.]+$', PurePosixPath(path).name, re.I):
                archive='Not checked: test source (archive exempt)'
            elif PurePosixPath(path).suffix.lower() not in CODE_EXT and PurePosixPath(path).name not in {'Dockerfile','Makefile'}:
                archive='Not checked: non-code file or template'
            else:
                try:
                    archived=exact_file(repo,f'archive/{archive_day}/{path}')
                    archive=('Archive missing' if archived is None else 'Archive present and matches baseline' if archived==old else 'Archive present but differs from baseline')
                except ReviewError: archive='Archive not verified (linked, non-regular or oversized)'
            records.append((path,status,digest(old),digest(new),old_mode,new_mode,diff,archive))
        except ReviewError as e:
            records.append((path,status,None,None,None,None,'',str(e)))
    return records

def main():
    script_dir=Path(sys.argv[1]); sys.argv.pop(1)
    p=argparse.ArgumentParser(prog='export_review_diff.sh', description='Export reviewed, local TEST Git changes to a private text report. No Git or remote mutation.')
    p.add_argument('repos',nargs='*',metavar='repo',help='Repository names: '+', '.join(REPOS)+'. Use all, or omit names, to select every repository.')
    p.add_argument('--all',action='store_true',help='Select all eight supported TEST repositories (same as all or no repository names).')
    p.add_argument('--path',action='append',default=[],metavar='REPO:PATH',help='Restrict a selected repository to exact changed source paths; repeatable.')
    p.add_argument('--archive-date',default=dt.datetime.now(ZoneInfo('Europe/London')).date().isoformat(),help='Date of the pre-change archive (YYYY-MM-DD).')
    p.add_argument('--output-dir',type=Path,default=Path.home()/'Dropbox/Projects/UK-AQ Website & Network/Resources/TEST diffs',help='Existing directory for the private report.')
    p.add_argument('--list',action='store_true',help='List eligible changed paths only, no file contents.')
    args=p.parse_intermixed_args()
    try: dt.date.fromisoformat(args.archive_date)
    except ValueError: p.error('Invalid archive date.')
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',args.archive_date): p.error('Invalid archive date.')
    if any(name not in REPOS and name != 'all' for name in args.repos): p.error('Unknown repository selector.')
    names=list(REPOS) if args.all or 'all' in args.repos or not args.repos else list(dict.fromkeys(args.repos))
    if script_dir.name != REPOS['ops'] or script_dir.parent.name != 'TEST UK-AQ GH Repos':
        raise ReviewError('Run the script from its installed TEST Ops root; refusing other locations.')
    filters={}
    for value in args.path:
        key,sep,path=value.partition(':')
        if not sep or key not in names or not path: p.error('Each --path must name an eligible exact path in a selected TEST repository.')
        filters.setdefault(key,set()).add(path)
    batches=[]
    for key in names:
        repo=script_dir.parent/REPOS[key]
        if not repo.is_dir() or repo.is_symlink() or repo.resolve()!=repo:
            raise ReviewError(f'{key}: ordinary TEST checkout unavailable.')
        if Path(os.fsdecode(git(repo,'rev-parse','--show-toplevel')).strip()).resolve()!=repo:
            raise ReviewError(f'{key}: checkout root mismatch.')
        # Verify recognised remote identity without printing the remote URL.
        origin=git(repo,'remote','get-url','origin').decode().strip()
        expected='TEST-uk-aq/'+(REPOS[key] if key=='website' else REPOS[key].removeprefix('TEST-'))
        if not re.fullmatch(r'(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)'+re.escape(expected)+r'(?:\.git)?/?',origin,re.I):
            raise ReviewError(f'{key}: origin identity not verified as the expected TEST GitHub repository.')
        head,branch=identity(repo); statuses=paths_from_status(repo)
        selected,excluded=select_paths(statuses, filters.get(key))
        if key in filters and not filters[key].issubset({x for x,_ in selected}):
            raise ReviewError(f'{key}: one or more requested paths are not eligible changed files.')
        print(f'\n{key}: {len(selected)} selected, {len(excluded)} excluded or outside scope')
        for path,status in selected: print(f'  {status} {path}')
        for path,status,reason in excluded: print(f'  EXCLUDED {status} {ascii(path)}: {reason}')
        batches.append((key,repo,head,branch,statuses,selected,excluded))
    if sum(len(b[-2]) for b in batches)>MAX_FILES: raise ReviewError('Too many changed source files; narrow with --path or fewer repositories.')
    if args.list: return
    if not any(b[-2] for b in batches): print('\nNo eligible changes to export.'); return
    print('\nThe report may contain sensitive source; review it locally before uploading. Stop active writers if the export detects changes.')
    lines=['UK AQ local TEST implementation review',dt.datetime.now(ZoneInfo('Europe/London')).isoformat(),f'Archive date: {args.archive_date}',
           'Scope: selected eligible text source only; working tree versus observed HEAD (includes staged and unstaged net changes).',
           'Not an agent attribution report. Review locally before sharing.',
           'Excluded paths and omitted files are not reviewed. Index-only differences are shown in status, not as separate patches.',
           'Archive checks apply to the selected date only; an earlier valid first copy is not disproved by a missing or differing result.']
    total=0
    for key,repo,head,branch,statuses,selected,excluded in batches:
        first=snapshot(repo,head,selected,args.archive_date)
        second=snapshot(repo,head,selected,args.archive_date)
        if first!=second or identity(repo)!=(head,branch) or paths_from_status(repo)!=statuses:
            raise ReviewError(f'{key}: working tree changed during export; stop active writers and rerun.')
        lines += ['',f'===== {key} =====',f'Branch: {branch}',f'HEAD: {head}',f'Eligible selected: {len(selected)}; excluded/outside scope: {len(excluded)}', '===== FILE STATUS =====']
        lines += [f'{s} {path}' for path,s in selected]
        lines += ['===== EXCLUDED PATHS (NO CONTENT READ) =====']
        lines += [f'{status} {ascii(path)}: {reason}' for path,status,reason in excluded] or ['(None)']
        lines += ['===== DIFF AND ARCHIVE CHECK =====']
        for path,status,old,new,om,nm,diff,archive in first:
            lines += ['',f'FILE: {path} [{status}]',f'Archive: {archive}']
            if old is None: lines += ['CONTENT OMITTED; review incomplete for this file.']; continue
            lines += [f'Baseline SHA256: {old}',f'Working SHA256: {new}',f'Mode: {om or "absent"} -> {nm or "absent"}',diff or '(No net text difference from HEAD.)']
            total+=len(diff.encode('utf-8'))
            if total>MAX_TOTAL: raise ReviewError('Report exceeds size limit; narrow selection.')
    for key,repo,head,branch,statuses,selected,excluded in batches:
        if identity(repo)!=(head,branch) or paths_from_status(repo)!=statuses:
            raise ReviewError(f'{key}: repository status changed during multi-repository export; rerun.')
    lines += ['', '===== END OF REVIEW =====','']
    output_dir=args.output_dir.expanduser()
    if not output_dir.is_dir(): raise ReviewError('Output directory does not exist.')
    stamp=dt.datetime.now(ZoneInfo('Europe/London')).strftime('%Y%m%d-%H%M%S')
    fd,name=tempfile.mkstemp(prefix=f'UK-AQ-diff-{stamp}-',suffix='.txt',dir=output_dir)
    try:
        with os.fdopen(fd,'w',encoding='utf-8',newline='') as report: report.write('\n'.join(lines))
    except BaseException:
        Path(name).unlink(missing_ok=True); raise
    print(f'\nPrivate report saved: {name}\nInspect the contents locally before uploading. No repository files were written.')
    if sys.platform == 'darwin':
        try:
            result = subprocess.run(['/usr/bin/open', '-R', str(Path(name).resolve())],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            if result.returncode != 0:
                print('Could not reveal the report in Finder; the saved report is still available.', file=sys.stderr)
        except (OSError, subprocess.TimeoutExpired):
            print('Could not reveal the report in Finder; the saved report is still available.', file=sys.stderr)

try:
    main()
except (ReviewError, OSError, subprocess.TimeoutExpired) as e:
    print('ERROR: '+(str(e) if isinstance(e,ReviewError) else 'Local filesystem or Git operation failed.'),file=sys.stderr)
    sys.exit(1)
PY
