#!/usr/bin/env python3
"""Build wrapper delegating to vendor/mgu-kit (or local MGU_KIT_DIR override)."""
import os
import runpy
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
KIT_DIR = os.path.abspath(os.environ.get('MGU_KIT_DIR') or os.path.join(REPO_ROOT, 'vendor', 'mgu-kit'))
BUILD_PY = os.path.join(KIT_DIR, 'tools', 'build.py')
if not os.path.isfile(BUILD_PY):
    raise SystemExit('mgu-kit not found at %s (run: git submodule update --init --recursive)' % KIT_DIR)
if '--app-root' not in sys.argv:
    sys.argv.insert(1, REPO_ROOT)
    sys.argv.insert(1, '--app-root')
sys.path.insert(0, os.path.dirname(BUILD_PY))
runpy.run_path(BUILD_PY, run_name='__main__')
