"""Check top-level node:test execution, assertion diagnostics, and loader identity."""
from pathlib import Path
import subprocess
import sys
import tempfile

host = Path(sys.argv[1]).resolve()
example = Path(__file__).resolve().parents[2] / 'examples/nodejs-homepage/tests.mjs'


def check(entry, status, *lines):
    run = subprocess.run([host, entry], capture_output=True, text=True, timeout=10)
    if run.returncode != status or any(line not in run.stdout for line in lines):
        raise AssertionError(f'{entry} exited {run.returncode}\n{run.stdout}{run.stderr}')


check(example, 1, 'ok 1 - that 1 is equal 1', 'not ok 2 - that throws',
      'ERR_ASSERTION', 'tests.mjs:11:', '# pass 1', '# fail 1')
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    bare = root / 'node_modules/test'
    bare.mkdir(parents=True)
    (bare / 'index.js').write_text("module.exports = 'local test package';")
    entry = root / 'runner.mjs'
    entry.write_text("""
import run, {test} from 'node:test';
import assert, {strictEqual} from 'node:assert';
import {createRequire, isBuiltin} from 'node:module';
const require = createRequire(import.meta.url);
strictEqual(test, run);
strictEqual(require('node:test'), run);
strictEqual(require('assert'), assert);
strictEqual(isBuiltin('test'), false);
strictEqual(isBuiltin('node:test'), true);
strictEqual(require('test'), 'local test package');
let completed = false;
await test('async', async () => {
  await new Promise(resolve => setTimeout(resolve, 2));
  completed = true;
});
test('later', () => strictEqual(completed, true));
""")
    check(entry, 0, 'ok 1 - async', 'ok 2 - later', '# pass 2', '# fail 0')
    entry.write_text("""
import test from 'node:test';
test('rejected', async () => { throw Error('rejected promise'); });
test('still runs', () => {});
""")
    check(entry, 1, 'not ok 1 - rejected', 'rejected promise', 'ok 2 - still runs')
    entry.write_text("import test from 'node:test'; test('pending', () => new Promise(() => {}));")
    check(entry, 1, 'not ok 1 - pending', '# pass 0', '# fail 1')
