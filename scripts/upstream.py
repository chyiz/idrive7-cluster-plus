#!/usr/bin/env python3
"""Developer-only upstream provenance & cherry-pick tool for idrive7-cluster-plus.

Tracks verbatim vendored files in apps/cluster_metrics/lib/upstream/ and scripts/,
plus watched upstream files whose BMW platform/firmware fixes we monitor manually.

Commands:
  python3 scripts/upstream.py verify
      Check every vendored file exists and matches its sha256 in upstream.json.

  python3 scripts/upstream.py check [--source <name>] [--local-repo <dir>]
      List upstream commits since lastReviewedCommit touching vendored or watched paths.

  python3 scripts/upstream.py diff <file-or-all> [--to <ref>] [--local-repo <dir>]
  python3 scripts/upstream.py diff --commit <sha> [--source <name>] [--local-repo <dir>]
      Show unified diff between local vendored file(s) and upstream ref, or inspect a commit.

  python3 scripts/upstream.py sync <file-or-all> [--to <ref>] [--local-repo <dir>]
      Fetch upstream file(s), apply declared rewrites, write locally, and update upstream.json.

  python3 scripts/upstream.py cherry-pick <sha> <file> [--local-repo <dir>]
      Apply the single-file diff from one upstream commit onto the local vendored file.

  python3 scripts/upstream.py mark-reviewed <sha> [--source <name>]
      Advance sources.<name>.lastReviewedCommit after reviewing watched commits.
"""
import argparse
import difflib
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, '..'))
MANIFEST_PATH = os.path.join(ROOT, 'upstream.json')
GH_API = 'https://api.github.com'
GH_RAW = 'https://raw.githubusercontent.com'


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    with open(path, 'rb') as f:
        return sha256_bytes(f.read())


def load_manifest():
    if not os.path.isfile(MANIFEST_PATH):
        raise SystemExit('Missing %s' % MANIFEST_PATH)
    with open(MANIFEST_PATH, 'r', encoding='utf-8') as f:
        return json.load(f)


def save_manifest(data):
    with open(MANIFEST_PATH, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(data, f, indent=2)
        f.write('\n')


def apply_rewrites(raw_bytes, entry):
    rewrites = entry.get('rewrites') or []
    if not rewrites:
        return raw_bytes
    text = raw_bytes.decode('utf-8')
    for rw in rewrites:
        src, dst = rw['from'], rw['to']
        if src not in text:
            raise SystemExit('%s: declared rewrite target not found in upstream content: %r' % (
                entry['localPath'], src))
        text = text.replace(src, dst)
    return text.encode('utf-8')


def gh_headers(accept='application/vnd.github+json'):
    headers = {
        'User-Agent': 'idrive7-cluster-plus-upstream-tool',
        'Accept': accept,
    }
    token = os.environ.get('GITHUB_TOKEN') or os.environ.get('GH_TOKEN')
    if token:
        headers['Authorization'] = 'Bearer ' + token
    return headers


def http_get(url, accept='application/vnd.github+json'):
    req = urllib.request.Request(url, headers=gh_headers(accept))
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', errors='replace')[:300]
        raise SystemExit('HTTP %d fetching %s: %s' % (e.code, url, body))
    except urllib.error.URLError as e:
        raise SystemExit('Network error fetching %s: %s' % (url, e.reason))


def git_run(repo_dir, args):
    res = subprocess.run(['git', '-C', repo_dir] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode != 0:
        raise SystemExit('git %s failed: %s' % (' '.join(args), res.stderr.decode('utf-8', errors='replace').strip()))
    return res.stdout


def resolve_ref(source_cfg, ref, local_repo=None):
    target = ref or source_cfg.get('branch') or 'main'
    if local_repo:
        return git_run(local_repo, ['rev-parse', target]).decode('utf-8').strip()
    url = '%s/repos/%s/commits/%s' % (GH_API, source_cfg['repo'], urllib.parse.quote(target, safe=''))
    data = json.loads(http_get(url).decode('utf-8'))
    return data['sha']


def fetch_upstream_file(source_cfg, ref, upstream_path, local_repo=None):
    if local_repo:
        return git_run(local_repo, ['show', '%s:%s' % (ref, upstream_path)])
    url = '%s/%s/%s/%s' % (GH_RAW, source_cfg['repo'], ref, upstream_path)
    return http_get(url, accept='application/octet-stream')


def match_vendored(manifest, selector):
    entries = manifest.get('vendored') or []
    if selector == 'all':
        return entries
    matches = [
        e for e in entries
        if selector in (e['localPath'], e['upstreamPath'], os.path.basename(e['localPath']), os.path.basename(e['upstreamPath']))
    ]
    if not matches:
        known = ', '.join(os.path.basename(e['localPath']) for e in entries)
        raise SystemExit('Unknown vendored target %r. Known: %s' % (selector, known))
    return matches


def cmd_verify(args):
    manifest = load_manifest()
    ok = 0
    errors = []
    for e in manifest.get('vendored') or []:
        abs_path = os.path.join(ROOT, *e['localPath'].split('/'))
        if not os.path.isfile(abs_path):
            errors.append('MISSING: %s' % e['localPath'])
            continue
        actual = sha256_file(abs_path)
        expected = e.get('sha256')
        if actual != expected:
            errors.append('HASH MISMATCH: %s (expected %s, got %s)' % (e['localPath'], expected, actual))
            continue
        ok += 1
    if errors:
        for err in errors:
            print('FAIL:', err, file=sys.stderr)
        raise SystemExit(1)
    print('OK: %d vendored upstream files verified against upstream.json' % ok)


def cmd_check(args):
    manifest = load_manifest()
    sources = manifest.get('sources') or {}
    selected = [args.source] if args.source else list(sources.keys())
    for src_name in selected:
        if src_name not in sources:
            raise SystemExit('Unknown source %r' % src_name)
        sc = sources[src_name]
        base = sc['lastReviewedCommit']
        head = resolve_ref(sc, args.to or sc.get('branch', 'main'), args.local_repo)
        vendored_paths = {e['upstreamPath']: e['localPath'] for e in (manifest.get('vendored') or []) if e['source'] == src_name}
        watched_paths = {e['upstreamPath']: e['localOwner'] for e in (manifest.get('watched') or []) if e['source'] == src_name}
        tracked = set(vendored_paths) | set(watched_paths)
        print('=== %s (%s): %s..%s ===' % (src_name, sc['repo'], base[:10], head[:10]))
        if base == head:
            print('  Up to date (0 new commits).')
            continue

        commits = []
        if args.local_repo:
            out = git_run(args.local_repo, [
                'log', '--reverse', '--name-only', '--pretty=format:__COMMIT__%H\t%ad\t%s', '--date=short',
                '%s..%s' % (base, head), '--'
            ] + sorted(tracked)).decode('utf-8', errors='replace')
            cur = None
            for line in out.splitlines():
                if line.startswith('__COMMIT__'):
                    sha, date, subj = line[10:].split('\t', 2)
                    cur = {'sha': sha, 'date': date, 'subject': subj, 'files': []}
                    commits.append(cur)
                elif line.strip() and cur is not None:
                    cur['files'].append(line.strip())
        else:
            url = '%s/repos/%s/compare/%s...%s' % (GH_API, sc['repo'], urllib.parse.quote(base), urllib.parse.quote(head))
            cmp_data = json.loads(http_get(url).decode('utf-8'))
            for c in cmp_data.get('commits') or []:
                sha = c['sha']
                c_url = '%s/repos/%s/commits/%s' % (GH_API, sc['repo'], sha)
                detail = json.loads(http_get(c_url).decode('utf-8'))
                hit = [f['filename'] for f in (detail.get('files') or []) if f['filename'] in tracked]
                if hit:
                    msg = (c.get('commit', {}).get('message') or '').splitlines()[0]
                    date = ((c.get('commit', {}).get('committer') or {}).get('date') or '')[:10]
                    commits.append({'sha': sha, 'date': date, 'subject': msg, 'files': hit})

        if not commits:
            print('  No commits touch any vendored or watched paths.')
            print('  Tip: python3 scripts/upstream.py mark-reviewed %s --source %s' % (head[:12], src_name))
            continue

        for c in commits:
            v_hits = [p for p in c['files'] if p in vendored_paths]
            w_hits = [p for p in c['files'] if p in watched_paths]
            tags = []
            if v_hits:
                tags.append('VENDORED')
            if w_hits:
                tags.append('WATCHED')
            print('  [%s] %s (%s) %s' % ('+'.join(tags), c['sha'][:10], c['date'], c['subject']))
            for p in v_hits:
                print('      vendored: %s -> %s' % (p, vendored_paths[p]))
            for p in w_hits:
                print('      watched:  %s (local owner: %s)' % (p, watched_paths[p]))


def cmd_diff(args):
    manifest = load_manifest()
    sources = manifest.get('sources') or {}
    if args.commit:
        src_name = args.source or 'idrive7-apps'
        sc = sources[src_name]
        if args.local_repo:
            out = git_run(args.local_repo, ['show', '--stat', '--patch', args.commit]).decode('utf-8', errors='replace')
            sys.stdout.write(out)
        else:
            url = '%s/repos/%s/commits/%s' % (GH_API, sc['repo'], urllib.parse.quote(args.commit))
            patch = http_get(url, accept='application/vnd.github.v3.diff').decode('utf-8', errors='replace')
            sys.stdout.write(patch)
        return

    if not args.target:
        raise SystemExit('Specify a vendored file name (or "all"), or pass --commit <sha>')
    for e in match_vendored(manifest, args.target):
        sc = sources[e['source']]
        ref = resolve_ref(sc, args.to or sc.get('branch', 'main'), args.local_repo)
        raw = fetch_upstream_file(sc, ref, e['upstreamPath'], args.local_repo)
        expected_new = apply_rewrites(raw, e).decode('utf-8', errors='replace').splitlines(True)
        local_abs = os.path.join(ROOT, *e['localPath'].split('/'))
        local_lines = open(local_abs, 'r', encoding='utf-8').readlines() if os.path.isfile(local_abs) else []
        diff = list(difflib.unified_diff(
            local_lines, expected_new,
            fromfile='local/' + e['localPath'],
            tofile='%s@%s:%s' % (e['source'], ref[:10], e['upstreamPath']),
        ))
        if diff:
            sys.stdout.writelines(diff)
        else:
            print('No diff: %s matches %s@%s' % (e['localPath'], e['source'], ref[:10]))


def cmd_sync(args):
    manifest = load_manifest()
    sources = manifest.get('sources') or {}
    entries = match_vendored(manifest, args.target)
    changed = 0
    for e in entries:
        sc = sources[e['source']]
        ref = resolve_ref(sc, args.to or sc.get('branch', 'main'), args.local_repo)
        raw = fetch_upstream_file(sc, ref, e['upstreamPath'], args.local_repo)
        out = apply_rewrites(raw, e)
        local_abs = os.path.join(ROOT, *e['localPath'].split('/'))
        os.makedirs(os.path.dirname(local_abs), exist_ok=True)
        prev = open(local_abs, 'rb').read() if os.path.isfile(local_abs) else b''
        with open(local_abs, 'wb') as f:
            f.write(out)
        e['commit'] = ref
        e['upstreamSha256'] = sha256_bytes(raw)
        e['sha256'] = sha256_bytes(out)
        status = 'UPDATED' if prev != out else 'UNCHANGED'
        if prev != out:
            changed += 1
        print('%s: %s (%s@%s)' % (status, e['localPath'], e['source'], ref[:10]))
    save_manifest(manifest)
    print('Synced %d file(s) (%d changed). Run: npm run build && npm test' % (len(entries), changed))


def cmd_cherry_pick(args):
    manifest = load_manifest()
    sources = manifest.get('sources') or {}
    entries = match_vendored(manifest, args.target)
    if len(entries) != 1:
        raise SystemExit('cherry-pick requires a single target file')
    e = entries[0]
    sc = sources[e['source']]
    sha = resolve_ref(sc, args.commit, args.local_repo)
    if args.local_repo:
        patch_bytes = git_run(args.local_repo, ['show', '--format=', sha, '--', e['upstreamPath']])
    else:
        url = '%s/repos/%s/commits/%s' % (GH_API, sc['repo'], urllib.parse.quote(sha))
        full_patch = http_get(url, accept='application/vnd.github.v3.diff').decode('utf-8', errors='replace')
        # Extract only the diff section for e['upstreamPath']
        sections = full_patch.split('\ndiff --git ')
        picked = []
        for idx, sec in enumerate(sections):
            chunk = sec if idx == 0 else ('diff --git ' + sec)
            if ('a/' + e['upstreamPath'] + ' ') in chunk.splitlines()[0]:
                picked.append(chunk)
        patch_bytes = '\n'.join(picked).encode('utf-8')
    if not patch_bytes.strip():
        raise SystemExit('Commit %s does not touch %s' % (sha[:10], e['upstreamPath']))

    # Rewrite paths in the unified diff to target localPath
    patch_text = patch_bytes.decode('utf-8', errors='replace')
    patch_text = patch_text.replace('a/' + e['upstreamPath'], 'a/' + e['localPath'])
    patch_text = patch_text.replace('b/' + e['upstreamPath'], 'b/' + e['localPath'])
    for rw in (e.get('rewrites') or []):
        patch_text = patch_text.replace(rw['from'], rw['to'])

    with tempfile.NamedTemporaryFile('w', suffix='.patch', delete=False, encoding='utf-8') as tf:
        tf.write(patch_text)
        patch_file = tf.name
    try:
        res = subprocess.run(['git', '-C', ROOT, 'apply', '--3way', patch_file],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if res.returncode != 0:
            raise SystemExit('git apply failed:\n%s' % res.stderr.decode('utf-8', errors='replace'))
    finally:
        try:
            os.remove(patch_file)
        except OSError:
            pass

    local_abs = os.path.join(ROOT, *e['localPath'].split('/'))
    e['sha256'] = sha256_file(local_abs)
    picks = e.setdefault('cherryPicks', [])
    if sha not in picks:
        picks.append(sha)
    save_manifest(manifest)
    print('CHERRY-PICKED %s onto %s. Run: npm run build && npm test' % (sha[:10], e['localPath']))


def cmd_mark_reviewed(args):
    manifest = load_manifest()
    sources = manifest.get('sources') or {}
    src_name = args.source or 'idrive7-apps'
    if src_name not in sources:
        raise SystemExit('Unknown source %r' % src_name)
    sha = resolve_ref(sources[src_name], args.commit, args.local_repo)
    sources[src_name]['lastReviewedCommit'] = sha
    save_manifest(manifest)
    print('Updated %s lastReviewedCommit -> %s' % (src_name, sha))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)

    sub.add_parser('verify', help='Verify local vendored files match upstream.json hashes')

    p_chk = sub.add_parser('check', help='List new upstream commits touching vendored/watched paths')
    p_chk.add_argument('--source', default=None)
    p_chk.add_argument('--to', default=None)
    p_chk.add_argument('--local-repo', default=None)

    p_diff = sub.add_parser('diff', help='Diff local vendored file(s) vs upstream, or show a commit')
    p_diff.add_argument('target', nargs='?', default=None)
    p_diff.add_argument('--commit', default=None)
    p_diff.add_argument('--source', default=None)
    p_diff.add_argument('--to', default=None)
    p_diff.add_argument('--local-repo', default=None)

    p_sync = sub.add_parser('sync', help='Sync one or all vendored files from upstream')
    p_sync.add_argument('target', help='Vendored file name/path or "all"')
    p_sync.add_argument('--to', default=None)
    p_sync.add_argument('--local-repo', default=None)

    p_cp = sub.add_parser('cherry-pick', help='Apply one upstream commit patch to a vendored file')
    p_cp.add_argument('commit', help='Upstream commit SHA')
    p_cp.add_argument('target', help='Vendored file name/path')
    p_cp.add_argument('--local-repo', default=None)

    p_mr = sub.add_parser('mark-reviewed', help='Advance lastReviewedCommit watermark')
    p_mr.add_argument('commit', help='Upstream commit SHA or ref')
    p_mr.add_argument('--source', default='idrive7-apps')
    p_mr.add_argument('--local-repo', default=None)

    args = p.parse_args()
    handlers = {
        'verify': cmd_verify,
        'check': cmd_check,
        'diff': cmd_diff,
        'sync': cmd_sync,
        'cherry-pick': cmd_cherry_pick,
        'mark-reviewed': cmd_mark_reviewed,
    }
    handlers[args.cmd](args)


if __name__ == '__main__':
    main()
