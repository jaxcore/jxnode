import { createHash, hash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
if (require('crypto').hash !== hash) throw new Error('Expected the same hash export');

const padded = Buffer.from('xabcx');
const view = new DataView(padded.buffer, padded.byteOffset + 1, 3);
const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
if (hash('sha256', 'abc') !== expected || hash('SHA-256', view) !== expected)
  throw new Error('Unexpected SHA-256 result');
const binary = hash('sha256', view, 'BUFFER');
if (!Buffer.isBuffer(binary) || binary.toString('hex') !== expected ||
    hash('sha256', view, 'base64url') !== binary.toString('base64url'))
  throw new Error('Unexpected digest encoding');
if (hash('sha1', 'abc') !== 'a9993e364706816aba3e25717850c26c9cd0d89d' ||
    hash('md5', 'abc') !== '900150983cd24fb0d6963f7d28e17f72' ||
    createHash('sha256').update(view).digest('hex') !== expected)
  throw new Error('Unexpected result from another hash path');
for (const [args, expectedCode] of [
  [[1, 'abc'], 'ERR_INVALID_ARG_TYPE'],
  [['sha256', new ArrayBuffer(2)], 'ERR_INVALID_ARG_TYPE'],
  [['sha256', 'abc', 'unknown'], 'ERR_INVALID_ARG_VALUE'],
]) {
  let code;
  try { hash(...args); } catch (error) { code = error.code; }
  if (code !== expectedCode) throw new Error(`Unexpected validation result: ${code}`);
}
console.log('hash-ok');
