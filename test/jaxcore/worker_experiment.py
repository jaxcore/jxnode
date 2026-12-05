"""Exercise the one-shot ESM worker over a real thread boundary."""
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[2]
command = [Path(sys.argv[1]).resolve(), *sys.argv[2:]]


def run(entry):
    result = subprocess.run([*command, entry], capture_output=True, text=True,
                            timeout=15)
    if result.returncode:
        raise AssertionError(result.stdout + result.stderr)
    return result.stdout.strip()


assert run(root / 'examples/nodejs-homepage/threads.mjs') == 'Reply from Thread: U09NRSBEQVRB'
assert run(root / 'test/jaxcore/worker_shared_counter.mjs') == '200000'
with tempfile.TemporaryDirectory() as tmp:
    entry = Path(tmp) / 'isolated worker.mjs'
    entry.write_text(r"""
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
if (isMainThread) {
  globalThis.parentOnly = true;
  function start(data, path = import.meta.filename) {
    return new Promise(resolve => {
      const events = [];
      const worker = new Worker(path, {workerData: data});
      worker.on('message', message => events.push(message));
      worker.on('error', error => events.push(error.message));
      worker.on('exit', code => resolve([...events, code]));
    });
  }
  for (const input of [new ArrayBuffer(4), new Int32Array(1), {}, null,
                       Object.create(SharedArrayBuffer.prototype),
                       new SharedArrayBuffer(0, {maxByteLength: 4})]) {
    try { new Worker(import.meta.filename, {workerData: input}); }
    catch (error) { if (error instanceof TypeError) continue; throw error; }
    throw Error('Unsupported workerData was accepted');
  }
  const empty = await start(new SharedArrayBuffer(0));
  if (empty.length !== 2 || empty[0] !== 'empty' || empty[1] !== 0)
    throw Error('Empty shared buffer failed');
  const values = ['', 'nul\0byte', '🎵', '\ud800', 'one', 'two'];
  const replies = await Promise.all(values.map(value => start(value)));
  for (const [i, events] of replies.entries()) {
    if (events.length !== 2 || events[0] !== values[i] || events[1] !== 0)
      throw Error('Bad reply or exit order');
  }
  const failed = await start('throw');
  if (failed.length !== 2 || !failed[0].includes('child failure') || failed[1] !== 1)
    throw Error('Worker failure did not reach parent');
  const missing = await start('x', import.meta.filename + '.missing.mjs');
  if (missing.length !== 2 || missing[1] !== 1) throw Error('Missing entry did not fail');
  const pending = await start('pending');
  if (pending[1] !== 1 || !pending[0].includes('pending promise')) throw Error('Unsettled worker did not fail');
  console.log('isolated-workers-ok');
} else {
  if (globalThis.parentOnly || globalThis.ran) throw Error('Global state leaked between runtimes');
  globalThis.ran = true;
  if (workerData === 'throw') throw Error('child failure');
  if (workerData === 'pending') await new Promise(() => {});
  await Promise.resolve();
  if (workerData instanceof SharedArrayBuffer && workerData.byteLength === 0)
    parentPort.postMessage('empty');
  else
    parentPort.postMessage(workerData);
}
""")
    assert run(entry) == 'isolated-workers-ok'
