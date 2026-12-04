"""Run the Vite and Vue compatibility probes under jxnode or reference Node.js."""

import argparse
import json
import os
from pathlib import Path
import shutil
import shlex
import signal
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
PRELOAD = Path(__file__).resolve().parent / 'jest/node_modules/jxnode-node-compat'


def installed_version(project, package):
    manifest = project / 'node_modules' / package / 'package.json'
    return json.loads(manifest.read_text(encoding='utf8'))['version']


def stage_vite_with_js_lexer(project, temp):
    """Replace Vite 7's bundled lexer region in a disposable copy."""
    modules = project / 'node_modules'
    staged = temp / 'node_modules'
    staged.mkdir()
    for package in modules.iterdir():
        if package.name != 'vite':
            (staged / package.name).symlink_to(package, target_is_directory=package.is_dir())
    vite = staged / 'vite'
    shutil.copytree(modules / 'vite', vite, symlinks=True)
    lexer = installed_version(project, 'es-module-lexer')
    chunk = vite / 'dist/node/chunks/config.js'
    source = chunk.read_text(encoding='utf8')
    marker = f'//#region ../../node_modules/.pnpm/es-module-lexer@{lexer}/node_modules/es-module-lexer/dist/lexer.js\n'
    if source.count(marker) != 1:
        raise ValueError(f'expected one bundled lexer region matching installed es-module-lexer {lexer}')
    start = source.index(marker)
    end = source.index('//#endregion', start)
    if 'WebAssembly.compile(' not in source[start:end]:
        raise ValueError('expected a WebAssembly-backed lexer in the Vite bundle')
    replacement = 'import { parse } from "es-module-lexer/js";\nconst init = Promise.resolve();\n'
    chunk.write_text(source[:start] + replacement + source[end:], encoding='utf8')
    return vite / 'bin/vite.js', lexer


def wait_for_run(child, timeout):
    """Peak RSS for this command, in bytes, on hosts reporting wait4 usage."""
    if not hasattr(os, 'wait4') or not (sys.platform == 'darwin' or sys.platform.startswith('linux')):
        child.wait(timeout=timeout)
        return None
    deadline = time.monotonic() + timeout
    while True:
        pid, status, usage = os.wait4(child.pid, os.WNOHANG)
        if pid:
            child.returncode = os.waitstatus_to_exitcode(status)
            return usage.ru_maxrss if sys.platform == 'darwin' else usage.ru_maxrss * 1024
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(child.args, timeout)
        time.sleep(min(remaining, 0.02))


def run_probe(label, project, command, timeout):
    print(f'\n## {label}\n{project}\n{shlex.join(map(str, command))}', flush=True)
    env = {**os.environ, 'CI': 'true', 'NO_COLOR': '1'}
    env.pop('NODE_OPTIONS', None)
    started = time.monotonic()
    timed_out = False
    with tempfile.TemporaryFile() as output:
        with subprocess.Popen(command, cwd=project, env=env, stdout=output,
                              stderr=subprocess.STDOUT, start_new_session=os.name == 'posix') as child:
            try:
                peak = wait_for_run(child, timeout)
                status = child.returncode
            except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
                try:
                    if os.name == 'posix':
                        os.killpg(child.pid, signal.SIGKILL)
                    else:
                        child.kill()
                except ProcessLookupError:
                    pass
                child.wait()
                if isinstance(error, KeyboardInterrupt):
                    raise
                status, peak, timed_out = 124, None, True
        elapsed = time.monotonic() - started
        output.seek(0)
        log = output.read().decode('utf8', errors='replace')
    if log:
        print(log.rstrip())
    result = f'Exit {status}, wall time {elapsed:.2f} s'
    if peak is not None:
        result += f', peak RSS {peak / 2**20:.1f} MiB'
    if timed_out:
        result += f' (timed out after {timeout} s)'
    print(result, flush=True)
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--vite-project', type=Path, help='Vite/Vitest project with installed dependencies')
    parser.add_argument('--vite-js-lexer', action='store_true',
                        help='try an additional Vite 7 build using es-module-lexer/js')
    parser.add_argument('--vite-esnext', action='store_true',
                        help='also try the JS lexer build with unminified ESNext output')
    parser.add_argument('--vue-checkout', type=Path, help='Vue Core checkout with installed dependencies')
    runtimes = parser.add_mutually_exclusive_group()
    runtimes.add_argument('--jxnode', type=Path, default=ROOT / 'build-command/jxnode',
                          help='jxnode executable (default: build-command/jxnode)')
    runtimes.add_argument('--node', type=Path, help='reference Node.js executable, run without the preload')
    parser.add_argument('--timeout', type=int, default=120, help='timeout per command in seconds')
    args = parser.parse_args()
    if not (args.vite_project or args.vue_checkout):
        parser.error('supply --vite-project, --vue-checkout, or both')
    if args.vite_js_lexer and not args.vite_project:
        parser.error('--vite-js-lexer requires --vite-project')
    if args.vite_esnext and not args.vite_js_lexer:
        parser.error('--vite-esnext requires --vite-js-lexer')
    if args.timeout <= 0:
        parser.error('--timeout must be positive')

    executable = (args.node or args.jxnode).resolve()
    if not executable.is_file() or not os.access(executable, os.X_OK):
        parser.error(f'cannot execute {executable}')
    if not args.node and not (PRELOAD / 'package.json').is_file():
        parser.error('install the desktop preload with npm ci --install-links --ignore-scripts in test/compat/jest')
    runtime = [executable] if args.node else [executable, '-r', PRELOAD]

    with tempfile.TemporaryDirectory(prefix='jxnode-tooling-') as temp:
        probes = []
        try:
            if args.vite_project:
                project = args.vite_project.resolve()
                vite = installed_version(project, 'vite')
                vitest = installed_version(project, 'vitest')
                probes.extend([
                    (f'Vite {vite} build', project, ['node_modules/vite/bin/vite.js', 'build', '--outDir', str(Path(temp) / 'dist')]),
                    (f'Vitest {vitest} run', project, ['node_modules/vitest/vitest.mjs', 'run']),
                ])
                if args.vite_js_lexer:
                    entry, lexer = stage_vite_with_js_lexer(project, Path(temp))
                    probes.append((f'Vite {vite} build with es-module-lexer/js {lexer}', project,
                                   [entry, 'build', '--outDir', str(Path(temp) / 'dist-js-lexer')]))
                    if args.vite_esnext:
                        probes.append((f'Vite {vite} build with JS lexer and unminified ESNext output', project,
                                       [entry, 'build', '--target', 'esnext', '--minify', 'false',
                                        '--outDir', str(Path(temp) / 'dist-js-lexer-esnext')]))
            if args.vue_checkout:
                vue = args.vue_checkout.resolve()
                vite = installed_version(vue, 'vite')
                vitest = installed_version(vue, 'vitest')
                probes.append((f'Vue reactivity, one worker (Vitest {vitest}, Vite {vite})', vue,
                               ['node_modules/vitest/vitest.mjs', 'run', '--project', 'unit',
                                '--maxWorkers', '1', 'packages/reactivity']))
        except (OSError, KeyError, ValueError) as error:
            parser.error(f'could not read installed tool versions: {error}')

        results = [run_probe(label, project, runtime + command, args.timeout)
                   for label, project, command in probes]
    return 1 if any(results) else 0


if __name__ == '__main__':
    raise SystemExit(main())
