"""Verify the gzip subset through both JavaScript module entry points."""
import base64
import gzip
from pathlib import Path
import subprocess
import sys
import tempfile


source = r"""
import { gzip } from 'node:zlib';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
if (require('zlib').gzip !== gzip) throw Error('Wrong CommonJS export');
const compress = promisify(gzip);
const source = Uint8Array.of(0, 253, 254, 255, 0);
const pending = compress(new DataView(source.buffer, 1, 3), { level: 0 });
source.fill(17);
let synchronous = true;
const text = new Promise((resolve, reject) => {
  gzip('Jaxcore ✓', (error, output) => {
    if (error) return reject(error);
    if (synchronous || !Buffer.isBuffer(output)) throw Error('Invalid gzip callback');
    resolve(output);
  });
});
synchronous = false;
try {
  gzip('', { level: 10 }, () => {});
  throw Error('Expected invalid level rejection');
} catch (error) {
  if (error.code !== 'ERR_OUT_OF_RANGE') throw error;
}
const outputs = await Promise.all([text, pending, compress(new ArrayBuffer(0)),
                                  compress('abc'.repeat(90_000))]);
for (const output of outputs) console.log(output.toString('base64'));
"""

with tempfile.TemporaryDirectory() as temp:
    entry = Path(temp) / 'gzip.mjs'
    entry.write_text(source, encoding='utf8')
    host = Path(sys.argv[1]).resolve()
    result = subprocess.run([host, entry], capture_output=True, text=True, timeout=15)
    if result.returncode:
        raise SystemExit(result.stdout + result.stderr)
    actual = [gzip.decompress(base64.b64decode(line)) for line in result.stdout.splitlines()]
    expected = ['Jaxcore ✓'.encode(), bytes([253, 254, 255]), b'', b'abc' * 90_000]
    if actual != expected:
        raise SystemExit('gzip round trip failed')
    print('gzip-ok')
