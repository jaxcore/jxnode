"""Run the homepage pipeline unmodified and check file stream lifecycle and errors."""
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import zlib

host = Path(sys.argv[1]).resolve()
args = [host, *sys.argv[2:]]
example = Path(__file__).resolve().parents[2] / 'examples/nodejs-homepage/streams.mjs'

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for data in [(example.parent / 'package.json').read_bytes(), b'',
                 random.Random(42).randbytes(2 * 1024 * 1024 + 19)]:
        (root / 'package.json').write_bytes(data)
        subprocess.run([*args, example], cwd=root, check=True, timeout=20)
        compressed = (root / 'package.json.gz').read_bytes()
        decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
        assert decoder.decompress(compressed) == data and decoder.eof and not decoder.unused_data

    fixture = root / 'errors.mjs'
    fixture.write_text("""
import {createReadStream, createWriteStream} from 'node:fs';
import {Readable, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
import {createRequire} from 'node:module';
import assert from 'node:assert';
const require = createRequire(import.meta.url);
assert.strictEqual(require('fs').createWriteStream, createWriteStream);
assert.strictEqual(require('stream/promises').pipeline, pipeline);
assert.strictEqual(require('zlib').createGzip, createGzip);
const discard = () => new Writable({write(chunk, enc, cb) { cb(); }});
await assert.rejects(pipeline(createReadStream('missing'), createGzip(), discard()),
  error => error.code === 'ENOENT');
await assert.rejects(pipeline(createReadStream('package.json'), createGzip(), createWriteStream('absent/out')),
  error => error.code === 'ENOENT');
let chunks = 0;
const sink = new Writable({ highWaterMark: 1, write(chunk, enc, cb) {
  assert.ok(Buffer.isBuffer(chunk) && chunk.length <= 8192);
  chunks++;
  setTimeout(cb, 0);
}});
await pipeline(createReadStream('package.json', {highWaterMark: 8192}), sink);
assert.ok(chunks > 1);
await pipeline(Readable.from([Buffer.alloc(330001, 65)]), createWriteStream('large-write'));
""")
    subprocess.run([*args, fixture], cwd=root, check=True, timeout=20)
    assert (root / 'large-write').read_bytes() == b'A' * 330001
