"""Verify the homepage script and compare its otherwise unprinted digest."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile

host = Path(sys.argv[1]).resolve()
examples = Path(__file__).resolve().parents[2] / 'examples/nodejs-homepage'
script = examples / 'crypto.mjs'


def run(entry, cwd):
    return subprocess.run([host, entry], cwd=cwd, check=True, capture_output=True,
                          text=True, timeout=10).stdout.strip()


assert run(script, examples) == ''
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    probe = root / 'observe.mjs'
    probe.write_text(script.read_text() + '\nconsole.log(fileHash);\n')
    for content in [(examples / 'package.json').read_bytes(), b'',
                    b'\xef\xbb\xbf' + bytes(range(256)) * 1300]:
        (root / 'package.json').write_bytes(content)
        assert run(probe, root) == hashlib.sha1(content).hexdigest()

    probe.write_text("""
import assert from 'node:assert';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const require = createRequire(import.meta.url);
assert.strictEqual(require('fs/promises').readFile, readFile);
assert.strictEqual(require('crypto').createHash, createHash);
const hash = createHash('sha1');
hash.write(Buffer.from([97]));
assert.strictEqual(hash.read(), null);
hash.setEncoding('hex');
hash.end(Buffer.from([98,99]));
assert.strictEqual(hash.read(), 'a9993e364706816aba3e25717850c26c9cd0d89d');
assert.strictEqual(hash.read(), null);
const binary = createHash('sha1').end('abc').read();
assert.strictEqual(Buffer.isBuffer(binary), true);
assert.strictEqual(binary.length, 20);
await assert.rejects(readFile('absent.wav'), error => error.code === 'ENOENT');
console.log('ok');
""")
    assert run(probe, root) == 'ok'
