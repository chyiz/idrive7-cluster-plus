#!/usr/bin/env python3
"""MGU Store & local build wrapper for Cluster+ (idrive7-cluster-plus).

Keeps the upstream toolchain as a clean git submodule (`vendor/cauliflowermossgrape-idrive7-apps`)
and npm devDependencies (`package-lock.json`) while allowing MGU Store to build directly from
source on the head unit (where GitHub tarballs/trees omit git submodules and node_modules/).

Behavior:
  - Local / CI checkout (submodule & node_modules present): invokes kit/tools/build.py directly
    with zero network access.
  - MGU Store on-unit build (no .git, submodule empty / node_modules absent): reads pinned
    hashes from vendor/deps.lock.json, downloads only the minimal required vendor files (~1 MB
    gzipped from raw.githubusercontent.com) and npm tarballs (~35 KB from registry.npmjs.org)
    through MGU Store's https_proxy, verifies every SHA-256 / SHA-512 hash, and runs build.py
    so fit_to_unit() trims the SOME/IP manifest for the target head unit.
  - Maintainer lockfile refresh:
      python3 scripts/mgu_build.py --update-lock
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import gzip
import hashlib
import http.client
import io
import json
import os
import posixpath
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import threading
import time
import urllib.parse

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, '..'))
LOCK_FILE = os.path.join(ROOT, 'vendor', 'deps.lock.json')
DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com'

VENDOR_BASE_DIRS = (
    'kit/runtime',
    'kit/platform',
    'kit/tools/oapgen',
)
VENDOR_BASE_FILES = (
    'kit/tools/build.py',
    'kit/tools/pack_data.py',
    'kit/tools/localize.py',
    'kit/tools/locale-revisions.json',
    'kit/tools/make_icon.js',
)
VENDOR_SKIP_FILES = {
    'kit/runtime/fonts/gear_barlow.json',
    'kit/runtime/fonts/OFL-Barlow.txt',
}

MAX_WORKERS = 4
MAX_RETRIES = 3
CONNECT_TIMEOUT = 30
MAX_REDIRECTS = 5


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_sri(data, integrity, label):
    """Verify npm Subresource Integrity string (e.g. 'sha512-<base64>')."""
    if not isinstance(integrity, str) or '-' not in integrity:
        raise RuntimeError('%s: invalid integrity field %r' % (label, integrity))
    algo, expected_b64 = integrity.split('-', 1)
    if algo not in ('sha512', 'sha384', 'sha256'):
        raise RuntimeError('%s: unsupported integrity algorithm %r' % (label, algo))
    actual_b64 = base64.b64encode(getattr(hashlib, algo)(data).digest()).decode('ascii')
    if actual_b64 != expected_b64:
        raise RuntimeError('%s: %s integrity mismatch (expected %s, got %s)' % (label, algo, expected_b64, actual_b64))


def safe_relpath(rel):
    """Ensure a relative path stays strictly inside its target directory."""
    if not isinstance(rel, str) or not rel or rel.startswith('/') or '\\' in rel:
        raise RuntimeError('unsafe relative path: %r' % (rel,))
    norm = posixpath.normpath(rel)
    if norm in ('.', '..') or norm.startswith('../') or norm.startswith('/'):
        raise RuntimeError('unsafe relative path: %r' % (rel,))
    return norm


def parse_gitmodules_vendor(root):
    gm_path = os.path.join(root, '.gitmodules')
    if not os.path.isfile(gm_path):
        raise SystemExit('Missing %s' % gm_path)
    text = open(gm_path, encoding='utf-8').read()
    cur_path = None
    cur_url = None
    entries = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line.startswith('[submodule '):
            if cur_path and cur_url:
                entries.append((cur_path, cur_url))
            cur_path, cur_url = None, None
        elif '=' in line:
            k, v = [p.strip() for p in line.split('=', 1)]
            if k == 'path':
                cur_path = v
            elif k == 'url':
                cur_url = v
    if cur_path and cur_url:
        entries.append((cur_path, cur_url))
    for sub_path, sub_url in entries:
        if sub_path.startswith('vendor/'):
            m = re.search(r'github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?$', sub_url)
            if not m:
                raise SystemExit('Unsupported submodule URL for %s: %s' % (sub_path, sub_url))
            return sub_path, m.group(1)
    raise SystemExit('No vendor/* submodule found in %s' % gm_path)


def discover_app_deps(root, app_ids=None):
    """Read vendorFiles and npmFiles declared across apps/*/app.json."""
    apps_dir = os.path.join(root, 'apps')
    vendor_files = set()
    npm_files = {}  # pkg_name -> set(rel_inside_pkg)
    if not os.path.isdir(apps_dir):
        return vendor_files, npm_files
    ids = list(app_ids) if app_ids else sorted(os.listdir(apps_dir))
    for app_id in ids:
        spec_path = os.path.join(apps_dir, app_id, 'app.json')
        if not os.path.isfile(spec_path):
            continue
        spec = json.load(open(spec_path, encoding='utf-8'))
        for rel in (spec.get('vendorFiles') or {}).values():
            vendor_files.add(safe_relpath(rel))
        for rel_mod in (spec.get('npmFiles') or {}).values():
            norm = safe_relpath(rel_mod)
            parts = norm.split('/')
            if parts[0].startswith('@') and len(parts) >= 3:
                pkg = parts[0] + '/' + parts[1]
                inner = '/'.join(parts[2:])
            elif len(parts) >= 2:
                pkg = parts[0]
                inner = '/'.join(parts[1:])
            else:
                raise SystemExit('Invalid npmFiles path %r in %s' % (rel_mod, spec_path))
            npm_files.setdefault(pkg, set()).add(inner)
    return vendor_files, npm_files


def collect_vendor_file_list(vendor_dir, extra_vendor_files):
    files = set()
    for base_rel in VENDOR_BASE_DIRS:
        base_abs = os.path.join(vendor_dir, *base_rel.split('/'))
        if not os.path.isdir(base_abs):
            raise SystemExit('Missing required vendor directory: %s' % base_abs)
        for dp, dns, fns in os.walk(base_abs):
            rel_dp = os.path.relpath(dp, vendor_dir).replace(os.sep, '/')
            if rel_dp == 'kit/runtime' and 'locales' in dns:
                dns.remove('locales')
            dns.sort()
            for fn in sorted(fns):
                if fn.startswith('.') or fn.endswith('.pyc'):
                    continue
                rel = (rel_dp + '/' + fn) if rel_dp != '.' else fn
                if rel in VENDOR_SKIP_FILES:
                    continue
                files.add(rel)
    for rel in VENDOR_BASE_FILES:
        abs_p = os.path.join(vendor_dir, *rel.split('/'))
        if not os.path.isfile(abs_p):
            raise SystemExit('Missing required vendor file: %s' % abs_p)
        files.add(rel)
    for rel in extra_vendor_files:
        abs_p = os.path.join(vendor_dir, *rel.split('/'))
        if not os.path.isfile(abs_p):
            raise SystemExit('Missing vendorFiles entry %s (%s)' % (rel, abs_p))
        files.add(rel)
    return sorted(files)


def update_lock(root):
    """Regenerate vendor/deps.lock.json from the local submodule & package-lock.json."""
    sub_path, sub_repo = parse_gitmodules_vendor(root)
    vendor_dir = os.path.join(root, *sub_path.split('/'))
    if not os.path.isfile(os.path.join(vendor_dir, 'kit', 'tools', 'build.py')):
        raise SystemExit('Vendor submodule is not checked out at %s' % vendor_dir)
    commit = subprocess.check_output(
        ['git', '-C', vendor_dir, 'rev-parse', 'HEAD'], encoding='utf-8'
    ).strip()
    if not re.match(r'^[0-9a-f]{40}$', commit):
        raise SystemExit('Unexpected submodule HEAD commit: %r' % (commit,))

    extra_vendor, npm_needed = discover_app_deps(root)
    vendor_rels = collect_vendor_file_list(vendor_dir, extra_vendor)
    vendor_hashes = {rel: sha256_file(os.path.join(vendor_dir, *rel.split('/'))) for rel in vendor_rels}

    pkg_lock_path = os.path.join(root, 'package-lock.json')
    pkg_lock = json.load(open(pkg_lock_path, encoding='utf-8')) if os.path.isfile(pkg_lock_path) else {}
    lock_pkgs = pkg_lock.get('packages') or {}

    npm_lock = {}
    for pkg_name in sorted(npm_needed):
        entry = lock_pkgs.get('node_modules/' + pkg_name)
        if not entry:
            raise SystemExit('package-lock.json has no entry for node_modules/%s' % pkg_name)
        tarball = entry.get('resolved')
        integrity = entry.get('integrity')
        version = entry.get('version')
        if not tarball or not integrity or not version:
            raise SystemExit('package-lock.json entry for %s lacks version/resolved/integrity' % pkg_name)
        file_hashes = {}
        for inner in sorted(npm_needed[pkg_name]):
            fp = os.path.join(root, 'node_modules', *pkg_name.split('/'), *inner.split('/'))
            if not os.path.isfile(fp):
                raise SystemExit('Missing %s (run npm ci first)' % fp)
            file_hashes[inner] = sha256_file(fp)
        npm_lock[pkg_name] = {
            'version': version,
            'tarball': tarball,
            'integrity': integrity,
            'files': file_hashes,
        }

    doc = {
        'schema': 1,
        'vendor': {
            'path': sub_path,
            'repo': sub_repo,
            'commit': commit,
            'files': vendor_hashes,
        },
        'npm': npm_lock,
    }
    lock_path = os.path.join(root, 'vendor', 'deps.lock.json')
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    with open(lock_path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(doc, f, indent=2)
        f.write('\n')
    print('Updated %s: %s@%s (%d vendor files, %d npm package(s))' % (
        os.path.relpath(lock_path, root), sub_repo, commit[:10], len(vendor_hashes), len(npm_lock)))


class KeepAliveFetcher:
    """Thread-safe HTTP/HTTPS fetcher honoring http_proxy/https_proxy (including Basic auth)
    and SSL_CERT_FILE / MGU Store's sitecustomize.py, reusing persistent TLS tunnels per thread."""

    def __init__(self):
        self._tls = threading.local()
        self._lock = threading.Lock()
        self._all_conns = set()
        cafile = os.environ.get('SSL_CERT_FILE')
        self._ssl_ctx = ssl.create_default_context(
            cafile=cafile if cafile and os.path.isfile(cafile) else None
        )

    def _proxy_for(self, scheme):
        if scheme == 'https':
            raw = os.environ.get('https_proxy') or os.environ.get('HTTPS_PROXY')
        else:
            raw = os.environ.get('http_proxy') or os.environ.get('HTTP_PROXY')
        if not raw:
            return None
        p = urllib.parse.urlsplit(raw)
        if not p.hostname:
            return None
        auth = None
        if p.username is not None or p.password is not None:
            user = urllib.parse.unquote(p.username or '')
            pwd = urllib.parse.unquote(p.password or '')
            tok = base64.b64encode(('%s:%s' % (user, pwd)).encode('utf-8')).decode('ascii')
            auth = 'Basic ' + tok
        return (p.hostname, p.port or (443 if p.scheme == 'https' else 80), auth)

    def _pool(self):
        pool = getattr(self._tls, 'conns', None)
        if pool is None:
            pool = {}
            self._tls.conns = pool
        return pool

    def _drop_conn(self, key):
        pool = self._pool()
        c = pool.pop(key, None)
        if c is not None:
            with self._lock:
                self._all_conns.discard(c)
            try:
                c.close()
            except Exception:
                pass

    def _get_conn(self, scheme, host, port):
        proxy = self._proxy_for(scheme)
        key = (scheme, host, port, proxy)
        pool = self._pool()
        conn = pool.get(key)
        if conn is not None:
            return conn, key, proxy
        if scheme == 'https':
            if proxy:
                phost, pport, pauth = proxy
                conn = http.client.HTTPSConnection(phost, pport, timeout=CONNECT_TIMEOUT, context=self._ssl_ctx)
                hdrs = {'Proxy-Authorization': pauth} if pauth else {}
                conn.set_tunnel(host, port, headers=hdrs)
            else:
                conn = http.client.HTTPSConnection(host, port, timeout=CONNECT_TIMEOUT, context=self._ssl_ctx)
        elif scheme == 'http':
            if proxy:
                phost, pport, _ = proxy
                conn = http.client.HTTPConnection(phost, pport, timeout=CONNECT_TIMEOUT)
            else:
                conn = http.client.HTTPConnection(host, port, timeout=CONNECT_TIMEOUT)
        else:
            raise RuntimeError('Unsupported URL scheme: %s' % scheme)
        pool[key] = conn
        with self._lock:
            self._all_conns.add(conn)
        return conn, key, proxy

    def get(self, url, redirects=0):
        if redirects > MAX_REDIRECTS:
            raise RuntimeError('Too many redirects for %s' % url)
        u = urllib.parse.urlsplit(url)
        scheme = u.scheme.lower()
        host = u.hostname
        port = u.port or (443 if scheme == 'https' else 80)
        path = u.path or '/'
        if u.query:
            path += '?' + u.query

        last_err = None
        for attempt in range(MAX_RETRIES):
            conn, key, proxy = self._get_conn(scheme, host, port)
            try:
                req_target = url if (scheme == 'http' and proxy) else path
                headers = {
                    'User-Agent': 'idrive7-cluster-plus-build/1',
                    'Accept-Encoding': 'gzip',
                    'Connection': 'keep-alive',
                }
                if scheme == 'http' and proxy and proxy[2]:
                    headers['Proxy-Authorization'] = proxy[2]
                    headers['Connection'] = 'close'
                conn.request('GET', req_target, headers=headers)
                resp = conn.getresponse()
                body = resp.read()
                status = resp.status
                enc = (resp.getheader('Content-Encoding') or '').lower()
                loc = resp.getheader('Location')
                if (resp.getheader('Connection') or '').lower() == 'close' or (scheme == 'http' and proxy):
                    self._drop_conn(key)
                if status in (301, 302, 303, 307, 308) and loc:
                    next_url = urllib.parse.urljoin(url, loc)
                    return self.get(next_url, redirects + 1)
                if status != 200:
                    raise RuntimeError('HTTP %d for %s' % (status, url))
                if enc == 'gzip':
                    body = gzip.decompress(body)
                return body
            except Exception as e:
                self._drop_conn(key)
                last_err = e
                if attempt + 1 < MAX_RETRIES:
                    time.sleep(0.5 * (attempt + 1))
        raise RuntimeError('Failed to fetch %s: %s' % (url, last_err))

    def close(self):
        with self._lock:
            conns = list(self._all_conns)
            self._all_conns.clear()
        for c in conns:
            try:
                c.close()
            except Exception:
                pass
        pool = self._pool()
        pool.clear()


def missing_deps(root, lock, app_ids):
    """Return (missing_vendor_rels, missing_npm_pkgs) relative to root."""
    vendor_cfg = lock.get('vendor') or {}
    vendor_rel_root = safe_relpath(vendor_cfg.get('path', 'vendor/cauliflowermossgrape-idrive7-apps'))
    vendor_dir = os.path.join(root, *vendor_rel_root.split('/'))

    # If the submodule's build.py AND every declared vendorFile already exist locally, skip vendor fetch.
    extra_vendor, npm_needed = discover_app_deps(root, app_ids)
    have_build_py = os.path.isfile(os.path.join(vendor_dir, 'kit', 'tools', 'build.py'))
    have_all_vendor_files = have_build_py and all(
        os.path.isfile(os.path.join(vendor_dir, *rel.split('/'))) for rel in extra_vendor
    )
    if have_all_vendor_files:
        miss_vendor = []
    else:
        locked_files = vendor_cfg.get('files') or {}
        miss_vendor = [
            rel for rel in sorted(locked_files)
            if not os.path.isfile(os.path.join(vendor_dir, *safe_relpath(rel).split('/')))
        ]

    miss_npm = []
    npm_cfg = lock.get('npm') or {}
    for pkg_name in sorted(npm_needed):
        inners = npm_needed[pkg_name]
        if all(os.path.isfile(os.path.join(root, 'node_modules', *pkg_name.split('/'), *inner.split('/')))
               for inner in inners):
            continue
        if pkg_name not in npm_cfg:
            raise SystemExit('Missing node_modules/%s and no entry in vendor/deps.lock.json' % pkg_name)
        miss_npm.append(pkg_name)

    return miss_vendor, miss_npm


def fetch_missing_deps(root, lock, miss_vendor, miss_npm):
    vendor_cfg = lock['vendor']
    vendor_rel_root = safe_relpath(vendor_cfg['path'])
    vendor_dir = os.path.join(root, *vendor_rel_root.split('/'))
    repo = vendor_cfg['repo']
    commit = vendor_cfg['commit']
    raw_base = (os.environ.get('MGU_DEPS_RAW_BASE') or DEFAULT_RAW_BASE).rstrip('/')
    npm_base_override = os.environ.get('MGU_DEPS_NPM_BASE')

    fetcher = KeepAliveFetcher()
    total_bytes = 0

    if miss_vendor:
        print('mgu_build: fetching %d pinned vendor files from %s@%s' % (len(miss_vendor), repo, commit[:10]))
        locked_files = vendor_cfg['files']
        abort = threading.Event()

        def fetch_one(rel):
            if abort.is_set():
                return 0
            rel = safe_relpath(rel)
            expected = locked_files[rel]
            url = '%s/%s/%s/%s' % (raw_base, repo, commit, urllib.parse.quote(rel, safe='/'))
            try:
                data = fetcher.get(url)
                actual = sha256_bytes(data)
                if actual != expected:
                    raise RuntimeError('%s: sha256 mismatch (expected %s, got %s)' % (rel, expected, actual))
            except Exception:
                abort.set()
                raise
            dst = os.path.join(vendor_dir, *rel.split('/'))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, 'wb') as f:
                f.write(data)
            return len(data)

        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futs = {pool.submit(fetch_one, rel): rel for rel in miss_vendor}
            try:
                for fut in as_completed(futs):
                    total_bytes += fut.result()
            except Exception:
                abort.set()
                for f in futs:
                    f.cancel()
                fetcher.close()
                raise

    if miss_npm:
        npm_cfg = lock['npm']
        for pkg_name in miss_npm:
            info = npm_cfg[pkg_name]
            url = info['tarball']
            if npm_base_override:
                url = npm_base_override.rstrip('/') + '/' + posixpath.basename(urllib.parse.urlsplit(url).path)
            print('mgu_build: fetching npm package %s@%s' % (pkg_name, info['version']))
            tgz_bytes = fetcher.get(url)
            total_bytes += len(tgz_bytes)
            verify_sri(tgz_bytes, info['integrity'], pkg_name)
            want_files = {safe_relpath(k): v for k, v in (info.get('files') or {}).items()}
            found = set()
            with tarfile.open(fileobj=io.BytesIO(tgz_bytes), mode='r:gz') as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    mname = member.name.lstrip('./')
                    # npm tarballs nest files under package/
                    if '/' in mname:
                        inner = mname.split('/', 1)[1]
                    else:
                        inner = mname
                    inner = posixpath.normpath(inner)
                    if inner in want_files:
                        ef = tf.extractfile(member)
                        data = ef.read() if ef else b''
                        actual = sha256_bytes(data)
                        if actual != want_files[inner]:
                            raise RuntimeError('%s/%s: sha256 mismatch (expected %s, got %s)' % (
                                pkg_name, inner, want_files[inner], actual))
                        dst = os.path.join(root, 'node_modules', *pkg_name.split('/'), *inner.split('/'))
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, 'wb') as f:
                            f.write(data)
                        found.add(inner)
            missing_in_tar = set(want_files) - found
            if missing_in_tar:
                raise RuntimeError('%s tarball missing expected files: %s' % (pkg_name, ', '.join(sorted(missing_in_tar))))

    fetcher.close()
    print('mgu_build: verified dependencies (%.1f KiB)' % (total_bytes / 1024.0))


def _resolve_built_app_ids(root, app_ids):
    if app_ids:
        return list(app_ids)
    apps_dir = os.path.join(root, 'apps')
    if not os.path.isdir(apps_dir):
        return []
    out = []
    for name in sorted(os.listdir(apps_dir)):
        if os.path.isfile(os.path.join(apps_dir, name, 'app.json')):
            out.append(name)
    return out


def _gz_header_free(path):
    """Gzip stream with mtime=0 matching kit/tools/build.py gz_header_free."""
    return gzip.GzipFile(path, 'wb', mtime=0)


def inject_spanish_rhmi_bundles(root, app_ids):
    """Unpack apps/<id>/lib/ into source/javascript/lib/ (removing auto-packed lib.pack),
    write translated es_ES.json and es_MX.json RHMI string tables using the exact same
    StringId keys as en_GB.json, and repack dist/<id>@<ver>.tgz (plus .mgu unless MGU_OUT)."""
    dist_dir = os.path.join(root, 'dist')
    if not os.path.isdir(dist_dir):
        return
    for app_id in _resolve_built_app_ids(root, app_ids):
        stage = os.path.join(dist_dir, app_id)
        src_dir = os.path.join(stage, 'source')
        app_json_path = os.path.join(root, 'apps', app_id, 'app.json')
        locales_es_path = os.path.join(root, 'apps', app_id, 'locales', 'es.json')
        if not os.path.isdir(stage) or not os.path.isfile(app_json_path):
            continue
        with open(app_json_path, 'r', encoding='utf-8') as f:
            spec = json.load(f)
        ver = spec.get('version')
        if not ver:
            continue

        updated_any = False

        # Copy apps/<id>/lib/ verbatim into source/javascript/lib/ (vendor build.py packs subdirs into *.pack)
        src_lib = os.path.join(root, 'apps', app_id, 'lib')
        dst_lib = os.path.join(src_dir, 'javascript', 'lib')
        lib_pack = os.path.join(src_dir, 'javascript', 'lib.pack')
        if os.path.isfile(lib_pack):
            os.remove(lib_pack)
            updated_any = True
        if os.path.isdir(src_lib):
            if os.path.isdir(dst_lib):
                shutil.rmtree(dst_lib)
            shutil.copytree(src_lib, dst_lib)
            updated_any = True

        # Ship minified locales/*.json directly for lazy on-demand loading (drop locales.pack)
        src_locales = os.path.join(root, 'apps', app_id, 'locales')
        dst_locales = os.path.join(src_dir, 'javascript', 'locales')
        locales_pack = os.path.join(src_dir, 'javascript', 'locales.pack')
        if os.path.isfile(locales_pack):
            os.remove(locales_pack)
            updated_any = True
        if os.path.isdir(src_locales):
            if os.path.isdir(dst_locales):
                shutil.rmtree(dst_locales)
            os.makedirs(dst_locales, exist_ok=True)
            for fn in sorted(os.listdir(src_locales)):
                if not fn.endswith('.json'):
                    continue
                with open(os.path.join(src_locales, fn), 'r', encoding='utf-8') as f:
                    obj = json.load(f)
                with open(os.path.join(dst_locales, fn), 'w', encoding='utf-8', newline='\n') as f:
                    json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
            updated_any = True

        es_cat = {}
        if os.path.isfile(locales_es_path):
            with open(locales_es_path, 'r', encoding='utf-8') as f:
                es_cat = json.load(f)
        rhmi_map = es_cat.get('rhmi') or {}
        if isinstance(rhmi_map, dict) and rhmi_map:
            for bundle_dir in ('rhmiData', 'rhmiDataStartWidget'):
                pkg_texts_dir = os.path.join(src_dir, bundle_dir, 'variantGroups', 'Common', 'texts')
                inst_strings_dir = os.path.join(stage, bundle_dir, 'strings')
                en_path = os.path.join(pkg_texts_dir, 'en_GB.json')
                if not os.path.isfile(en_path):
                    en_path = os.path.join(inst_strings_dir, 'en_GB.json')
                if not os.path.isfile(en_path):
                    continue

                with open(en_path, 'r', encoding='utf-8') as f:
                    en_tbl = json.load(f)
                if len(en_tbl) > 1024:
                    raise RuntimeError('%s %s exceeds 1024 RHMI StringId limit (%d)' % (app_id, bundle_dir, len(en_tbl)))

                es_tbl = {}
                for sid, text in en_tbl.items():
                    es_tbl[sid] = rhmi_map.get(text, text) if text else text
                if len(es_tbl) > 1024:
                    raise RuntimeError('%s %s Spanish bundle exceeds 1024 StringId limit (%d)' % (app_id, bundle_dir, len(es_tbl)))

                for out_dir in (pkg_texts_dir, inst_strings_dir):
                    if not os.path.isdir(out_dir):
                        continue
                    for lang_code in ('es_ES', 'es_MX'):
                        out_file = os.path.join(out_dir, lang_code + '.json')
                        with open(out_file, 'w', encoding='utf-8', newline='\n') as f:
                            json.dump(es_tbl, f, ensure_ascii=False)
                    updated_any = True

        if not updated_any:
            continue

        tgz_path = os.path.join(dist_dir, '%s@%s.tgz' % (app_id, ver))
        if os.path.isfile(tgz_path) and os.path.isdir(src_dir):
            tmp_tgz = tgz_path + '.tmp'
            with _gz_header_free(tmp_tgz) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
                tf.add(src_dir, arcname='package')
            os.replace(tmp_tgz, tgz_path)

        mgu_path = os.path.join(dist_dir, '%s@%s.mgu' % (app_id, ver))
        if os.path.isfile(mgu_path) and not os.environ.get('MGU_OUT'):
            tmp_mgu = mgu_path + '.tmp'
            with _gz_header_free(tmp_mgu) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
                for entry in ('meta.json', 'source', 'rhmiData', 'rhmiDataStartWidget', 'oapgen'):
                    ep = os.path.join(stage, entry)
                    if os.path.exists(ep):
                        tf.add(ep, arcname=entry)
            os.replace(tmp_mgu, mgu_path)


def main():
    parser = argparse.ArgumentParser(description=__doc__, add_help=True)
    parser.add_argument('--update-lock', action='store_true',
                        help='Regenerate vendor/deps.lock.json from the local submodule and package-lock.json')
    parser.add_argument('--fetch-deps', action='store_true',
                        help='Allow fetching locked deps into the working directory even inside a .git checkout')
    parser.add_argument('--app-root', default=None, help='Root directory of the app repository')
    args, forwarded = parser.parse_known_args()

    root = os.path.abspath(args.app_root) if args.app_root else ROOT

    if args.update_lock:
        update_lock(root)
        return

    lock_path = os.path.join(root, 'vendor', 'deps.lock.json')
    if not os.path.isfile(lock_path):
        raise SystemExit('Missing %s' % lock_path)
    lock = json.load(open(lock_path, encoding='utf-8'))
    vendor_rel_root = safe_relpath((lock.get('vendor') or {}).get('path', 'vendor/cauliflowermossgrape-idrive7-apps'))
    build_py = os.path.join(root, *vendor_rel_root.split('/'), 'kit', 'tools', 'build.py')

    # Extract positional app IDs (non-flag args, skipping --language value) to resolve deps accurately
    app_ids = []
    skip_next = False
    for tok in forwarded:
        if skip_next:
            skip_next = False
            continue
        if tok in ('--language',):
            skip_next = True
            continue
        if not tok.startswith('-'):
            app_ids.append(tok)

    miss_vendor, miss_npm = missing_deps(root, lock, app_ids or None)
    if miss_vendor or miss_npm:
        if os.path.exists(os.path.join(root, '.git')) and not args.fetch_deps:
            raise SystemExit(
                'Missing local build dependencies (vendor=%d, npm=%d) inside a git checkout.\n'
                'Run: git submodule update --init --recursive && npm ci\n'
                '(or re-run with --fetch-deps to bootstrap locked files from GitHub/npm)' % (
                    len(miss_vendor), len(miss_npm))
            )
        fetch_missing_deps(root, lock, miss_vendor, miss_npm)

    if not os.path.isfile(build_py):
        raise SystemExit('Build script not found after dependency bootstrap: %s' % build_py)

    cmd = [sys.executable, build_py, '--app-root', root] + forwarded
    res = subprocess.run(cmd, cwd=root)
    if res.returncode != 0:
        raise SystemExit(res.returncode)

    inject_spanish_rhmi_bundles(root, app_ids)

    # Under MGU Store (MGU_OUT set), drop the redundant staging tree & .mgu archive so peak disk
    # usage stays compact inside the updater's RAM scratch budget while dist/<id>@<ver>.tgz remains.
    if os.environ.get('MGU_OUT'):
        dist_dir = os.path.join(root, 'dist')
        for app_id in app_ids:
            shutil.rmtree(os.path.join(dist_dir, app_id), ignore_errors=True)
            if os.path.isdir(dist_dir):
                for fn in os.listdir(dist_dir):
                    if fn.startswith(app_id + '@') and fn.endswith('.mgu'):
                        try:
                            os.remove(os.path.join(dist_dir, fn))
                        except OSError:
                            pass


if __name__ == '__main__':
    main()
