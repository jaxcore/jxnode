"""Verify Jest's in-band paths and the desktop package adapters under Jaxcore JS."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

fixture = Path(__file__).resolve().parent
host = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else fixture.parents[2] / 'build-command' / 'jxnode'
cli = fixture / 'node_modules/jest/bin/jest.js'
with tempfile.TemporaryDirectory() as temp:
    env = {**os.environ, 'PATH': temp, 'TMPDIR': temp, 'CI': 'true', 'NO_COLOR': '1'}
    env.pop('NODE_OPTIONS', None)
    for script in ('pipeline', 'interop', 'url', 'hash'):
        probe = subprocess.run([host, '-r', 'jxnode-node-compat', fixture / (script + '.mjs')],
                               cwd=fixture, env=env, text=True, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, timeout=15)
        print(probe.stdout, end='')
        if probe.returncode or script + '-ok' not in probe.stdout:
            raise SystemExit(f'Unexpected {script} result (exit {probe.returncode})')
    command = [host, '-r', 'jxnode-node-compat', cli, '--runInBand', '--no-cache', '--no-color']
    for options, status, expected in [
        (['--testNamePattern=adds two numbers'], 0, ['1 passed', '1 skipped']),
        ([], 1, ['1 failed, 1 passed, 2 total', 'Expected: 14', 'Received: 13', 'arithmetic.test.js:']),
    ]:
        run = subprocess.run(command + options, cwd=fixture, env=env, text=True,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        print(run.stdout, end='')
        if run.returncode != status or any(token not in run.stdout for token in expected):
            raise SystemExit(f'Unexpected Jest result (exit {run.returncode}, expected {status})')
