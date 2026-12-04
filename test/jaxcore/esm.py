"""Exercise the executable's ES module entry points and loader."""
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import sys
import tempfile


with tempfile.TemporaryDirectory(prefix='jxnode esm ') as temp:
    root = Path(temp)
    files = {
        'package.json': json.dumps({'type': 'module', 'imports': {
            '#condition': {'require': './legacy.cjs', 'import': './value.js'},
            '#module-sync-enabled': {'module-sync': './sync.js', 'default': './default.js'},
            '#external': 'dual',
            '#builtin': 'url',
            '#files/*': './lib/*.js',
            '#files/nested/*.js': './specific/*.js',
            '#files/exact': './encoded%20name.js',
            '#files/blocked': None,
            '#fallback': ['../outside.js', None, './value.js'],
            '#escape': './%2e%2e/outside.js',
            '#no-extension': './value',
        }}),
        'value.js': 'export const value = 42;\n',
        'sync.js': 'export default true;\n',
        'default.js': 'export default false;\n',
        'lib/item.js': "export default 'pattern';\n",
        'specific/chosen.js': "export default 'specific';\n",
        'encoded name.js': "export default 'exact';\n",
        'legacy.cjs': 'module.exports = { legacy: 1 };\n',
        'sub/imports.mjs': """import sync from '#module-sync-enabled';
import { value } from '#condition';
import { value as external } from '#external';
import { pathToFileURL } from '#builtin';
import fallback from '#files/item';
import specific from '#files/nested/chosen.js';
import exact from '#files/exact';
const dynamic = await import('#fallback');
if (sync || value !== 42 || dynamic.value !== value || external !== 'import' ||
    typeof pathToFileURL !== 'function' || fallback !== 'pattern' ||
    specific !== 'specific' || exact !== 'exact') throw Error('Package import mismatch');
for (const [specifier, code] of [
  ['#files/blocked', 'ERR_PACKAGE_IMPORT_NOT_DEFINED'],
  ['#escape', 'ERR_INVALID_PACKAGE_TARGET'],
  ['#no-extension', 'MODULE_NOT_FOUND'],
]) {
  try {
    await import(specifier);
    throw Error('Expected failure for ' + specifier);
  } catch (error) {
    if (error.code !== code && !(code === 'MODULE_NOT_FOUND' && error.code === 'ERR_MODULE_NOT_FOUND'))
      throw error;
  }
}
console.log('package-imports-ok');
""",
        'sub/imports.cjs': """if (require('#condition').legacy !== 1 || require('#external') !== 'require')
  throw Error('CommonJS import conditions did not match');
if (!require.resolve('#condition').endsWith('legacy.cjs')) throw Error('require.resolve mismatch');
console.log('commonjs-imports-ok');
""",
        'sub/scope/package.json': '{}',
        'sub/scope/probe.mjs': "try { await import('#condition'); } catch (error) { console.log(error.code); }\n",
        'node_modules/unscoped/probe.mjs': "try { await import('#condition'); } catch (error) { console.log(error.code); }\n",
        'main.js': """#!/usr/bin/env node
import { value } from './value.js';
import legacy from './legacy.cjs';
import pathTools, { pathToFileURL } from 'node:url';
import { value as selected } from 'dual';
import moduleTools from 'node:module';
const require = moduleTools.createRequire(import.meta.url);
const url = pathToFileURL(require.resolve('./value.js')).href;
const dynamic = await import(url);
await new Promise(resolve => setTimeout(resolve, 1));
if (value !== 42 || dynamic.value !== value || legacy.legacy !== 1 ||
    selected !== 'import' || require('dual') !== 'require' ||
    !pathTools.fileURLToPath(url).endsWith('value.js') ||
    !import.meta.url.includes('jxnode%20esm%20')) throw new Error('ES module mismatch');
console.log('esm-ok');
""",
        'standalone.mjs': "import { value } from './value.js'; console.log(value);\n",
        'exec-style.mjs': r"""import { exec, execFile, execSync } from 'node:child_process';
import { promisify, styleText } from 'node:util';

function check(actual, expected) {
  if (actual !== expected) throw new Error(`${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
}
const windows = process.platform === 'win32';
const command = windows ? 'echo one&&echo two' : 'printf one; printf two';
const expected = windows ? 'one\r\ntwo\r\n' : 'onetwo';
const running = promisify(exec)(command);
check(typeof running.child.pid, 'number');
check((await running).stdout, expected);
check(execSync(command, { encoding: 'utf8' }), expected);
check(execSync(command).toString(), expected);
const script = ['-e', 'console.log("café"); console.error("diagnostic");'];
const { stdout, stderr } = await promisify(execFile)(process.execPath, script, { encoding: 'buffer' });
check(Buffer.isBuffer(stdout), true);
check(stdout.toString(), 'café\n');
check(stderr.toString(), 'diagnostic\n');
let error;
try {
  await promisify(execFile)(process.execPath, ['-e', 'console.log("out"); process.exit(5);']);
} catch (failure) { error = failure; }
check(error?.code, 5);
check(error?.stdout, 'out\n');
error = undefined;
try {
  await promisify(execFile)(process.execPath, script, { maxBuffer: 2 });
} catch (failure) { error = failure; }
check(error?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
error = undefined;
try { execSync(windows ? 'exit /b 7' : 'exit 7'); } catch (failure) { error = failure; }
check(error?.status, 7);

const colors = { validateStream: false };
check(styleText(['bold', 'red'], 'a\x1b[39mb', colors), '\x1b[1m\x1b[31ma\x1b[31mb\x1b[39m\x1b[22m');
check(styleText('none', 'plain', colors), 'plain');
check(styleText('grey', 'x', colors), '\x1b[90mx\x1b[39m');
process.env.FORCE_COLOR = '0';
check(styleText('red', 'plain'), 'plain');
process.env.FORCE_COLOR = '1';
check(styleText('red', 'color'), '\x1b[31mcolor\x1b[39m');
error = undefined;
try { styleText('missing-style', 'test', colors); } catch (failure) { error = failure; }
check(error?.code, 'ERR_INVALID_ARG_VALUE');
console.log('exec-style-ok');
""",
        'format.mjs': r"""import { format, formatWithOptions, inspect } from 'node:util';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (format !== require('util').format) throw new Error('Inconsistent util exports');
const cycle = { name: 'sample' };
cycle.self = cycle;
const hidden = Object.defineProperty({}, 'secret', { get() { throw new Error('Unexpected getter execution'); } });
const custom = { [inspect.custom]() { return 'custom'; } };
const cases = [
  [format(), ''],
  [format('%%'), '%%'],
  [format('%s %d %%', 'ok', 4), 'ok 4 %'],
  [format('%s %d %%', 'ok'), 'ok %d %'],
  [format('%i %f %d %c %q', '0xff', '2.5px', 12n, 'color:red', 'extra'), '255 2.5 12n  %q extra'],
  [format('%s', { a: { b: 1 } }), '{ a: [Object] }'],
  [format('%d %d', -0, Symbol('x')), '-0 NaN'],
  [format('%j %j', cycle, { a: 1 }), '[Circular] {"a":1}'],
  [format('%o', hidden), '{ [secret]: [Getter] }'],
  [format('%O', custom), 'custom'],
  [format('%o', [1]), '[ 1, [length]: 1 ]'],
  [formatWithOptions({ depth: 0 }, { nested: { a: 1 } }, 'tail'), '{ nested: [Object] } tail'],
  [formatWithOptions({ colors: true }, '%O', 9), '\x1b[33m9\x1b[39m'],
  [inspect(cycle), "<ref *1> { name: 'sample', self: [Circular *1] }"],
];
for (const [actual, expected] of cases)
  if (actual !== expected) throw new Error(JSON.stringify({ actual, expected }));
console.log('format-ok');
""",
        'tls.mjs': """import tls, { checkServerIdentity } from 'node:tls';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('tls') !== tls || tls.checkServerIdentity !== checkServerIdentity)
  throw Error('Inconsistent TLS exports');
for (const [host, cert, matches] of [
  ['A.EXAMPLE.TEST.', {subjectaltname: 'DNS:*.example.test'}, true],
  ['a.b.example.test', {subjectaltname: 'DNS:*.example.test'}, false],
  ['a.test', {subjectaltname: 'DNS:*.test'}, false],
  ['a.example.test', {subjectaltname: 'DNS:other.example.test', subject: {CN: 'a.example.test'}}, false],
  ['a.example.test', {subject: {CN: 'a.example.test'}}, true],
  ['2001:0db8:0:0::1', {subjectaltname: 'IP Address:2001:db8::1'}, true],
  ['127.0.0.1', {subjectaltname: 'DNS:127.0.0.1'}, false],
  ['a.example.test', {subjectaltname: 'URI:"https://another.test/, DNS:a.example.test"'}, false],
]) {
  const result = checkServerIdentity(host, cert);
  if (matches ? result !== undefined : result?.code !== 'ERR_TLS_CERT_ALTNAME_INVALID')
    throw Error('Unexpected TLS identity result for ' + host);
}
console.log('tls-ok');
""",
        'querystring.mjs': """import qs, { parse, stringify, escape, unescape } from 'node:querystring';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('querystring') !== qs || qs.decode !== parse || qs.encode !== stringify)
  throw new Error('Expected the same querystring functions through both loaders');
const value = parse('a=1&a=2&empty&full+name=%E6%97%A5&__proto__=safe&broken=%E0%A4%A');
if (Object.getPrototypeOf(value) !== null ||
    value.a.join(',') !== '1,2' || value.empty !== '' || value['full name'] !== '日' ||
    value.__proto__ !== 'safe' || value.broken !== '�%A')
  throw new Error('Unexpected querystring parse result');
if (parse('first:1||second:2', '||', ':', { maxKeys: 1 }).second !== undefined ||
    parse('a+b=x+y', '&', '=', { decodeURIComponent: input => input })['a%20b'] !== 'x%20y')
  throw new Error('Unexpected querystring parse options');
if (stringify({a: [1, 2, null], b: 'a b', c: 9n, d: {}}, '|', ':') !==
      'a:1|a:2|a:|b:a%20b|c:9|d:' || escape('a+b') !== 'a%2Bb' || unescape('%ZZ') !== '%ZZ')
  throw new Error('Unexpected querystring encoding');
console.log('querystring-ok');
""",
        'terminal.mjs': r"""import { stripVTControlCharacters as strip } from 'node:util';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('util').stripVTControlCharacters !== strip) throw Error('Expected the same export');
for (const [input, expected] of [
  ['\x1b[31mred\x1b[0m', 'red'],
  ['\x9b31mwide 試\x9b0m', 'wide 試'],
  ['\x1b]0;title\x07text', 'text'],
  ['\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\', 'link'],
  ['a\x1b[?25lb\x1b(Bc', 'abc'],
  ['literal \t\n and \x07', 'literal \t\n and \x07'],
  ['unclosed ESC: \x1b[', 'unclosed ESC: \x1b['],
]) {
  if (strip(input) !== expected) throw Error('Unexpected stripping for ' + JSON.stringify(input));
}
try {
  strip(17);
  throw Error('Expected a type error');
} catch (error) {
  if (error.code !== 'ERR_INVALID_ARG_TYPE') throw error;
}
console.log('terminal-ok');
""",
        'from-commonjs.cjs': "import('./value.js').then(ns => console.log(ns.value));\n",
        'missing.mjs': "import './does-not-exist.js';\n",
        'random-bytes.mjs': r"""import { getRandomValues, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('crypto').randomBytes !== randomBytes || require('crypto').getRandomValues !== getRandomValues)
  throw Error('Expected the same exports');
const sync = randomBytes(64);
if (!Buffer.isBuffer(sync) || sync.length !== 64 || randomBytes(0).length !== 0)
  throw Error('Unexpected sync output');
let started = false;
const pending = new Promise((resolve, reject) => {
  if (randomBytes(64, (error, bytes) => {
    if (!started) return reject(Error('Callback ran synchronously'));
    if (error) reject(error);
    else resolve(bytes);
  }) !== undefined) throw Error('Unexpected async return');
});
started = true;
const asyncBytes = await pending;
if (!Buffer.isBuffer(asyncBytes) || asyncBytes.length !== 64 || asyncBytes.toString('hex') === sync.toString('hex'))
  throw Error('Unexpected async output');
for (const [size, expected] of [[-1, 'ERR_OUT_OF_RANGE'], ['1', 'ERR_INVALID_ARG_TYPE']]) {
  let code;
  try { randomBytes(size); } catch (error) { code = error.code; }
  if (code !== expected) throw Error(`Unexpected validation result: ${code}`);
}
const sample = new Uint8Array(40).fill(0x5a);
const randomView = new Uint16Array(sample.buffer, 4, 16);
if (getRandomValues(randomView) !== randomView || sample.subarray(4, 36).every(byte => byte === 0x5a) ||
    !sample.subarray(0, 4).every(byte => byte === 0x5a) || !sample.subarray(36).every(byte => byte === 0x5a))
  throw Error('Expected only the requested view to be filled in place');
const empty = new BigUint64Array(0);
if (getRandomValues(empty) !== empty) throw Error('Expected an empty integer array to be accepted');
for (const [value, expected] of [[new Float32Array(1), 'TypeMismatchError'],
    [new DataView(new ArrayBuffer(4)), 'TypeMismatchError'], [new Uint8Array(65537), 'QuotaExceededError']]) {
  let name;
  try { getRandomValues(value); } catch (error) { name = error.name; }
  if (name !== expected) throw Error(`Unexpected getRandomValues validation result: ${name}`);
}
console.log('random-bytes-ok');
""",
        'message-channel.mjs': r"""import { MessageChannel, MessagePort } from 'node:worker_threads';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
if (require('worker_threads').MessageChannel !== MessageChannel) throw Error('Expected the same export');
const { port1, port2 } = new MessageChannel();
if (!(port1 instanceof MessagePort) || port1.hasRef()) throw Error('Expected an idle port');
const data = { value: new Map([['bytes', Uint8Array.of(1, 2)]]), self: null };
data.self = data;
port1.postMessage(data);
data.value.get('bytes')[0] = 7;
const response = new Promise(resolve => { port1.onmessage = event => resolve(event.data); });
let callbackRan = false;
port2.once('message', value => {
  callbackRan = true;
  if (value.self !== value || value.value.get('bytes')[0] !== 1) throw Error('Expected a cloned graph');
  port2.postMessage('response');
  port2.close();
});
if (callbackRan || !port1.hasRef() || !port2.hasRef()) throw Error('Unexpected delivery or ref state');
port1.unref();
if (port1.hasRef()) throw Error('Expected unref to clear the reference');
port1.ref();
const closed = new Promise(resolve => port1.once('close', resolve));
if (await response !== 'response') throw Error('Expected a reply before the port closed');
await closed;
if (port1.hasRef() || port2.hasRef()) throw Error('Expected closed ports to release the loop');
console.log('message-channel-ok');
""",
        'deep-equal.mjs': r"""import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
if (createRequire(import.meta.url)('util').isDeepStrictEqual !== isDeepStrictEqual)
  throw Error('Expected the same CommonJS and ESM exports');
const symbol = Symbol('key');
const left = { [symbol]: 2 }, right = { [symbol]: 2, cycle: null };
left.cycle = left;
right.cycle = right;
const cases = [
  [left, right, true], [left, { cycle: right }, false], [NaN, NaN, true], [0, -0, false],
  [{ a: [1] }, { a: ['1'] }, false], [{}, Object.create(null), false],
  [Array(1), [undefined], false], [new Uint8Array([42]), new Uint8Array([42]), true],
  [new Date(0), new Date(0), true], [new Date(NaN), new Date(NaN), false],
  [new Map([[{ id: 1 }, 'a'], [{ id: 2 }, 'b']]), new Map([[{ id: 2 }, 'b'], [{ id: 1 }, 'a']]), true],
  [new Set([{ n: 1 }, { n: 1 }]), new Set([{ n: 1 }, { n: 2 }]), false],
  [new Error('x', { cause: { n: 1 } }), new Error('x', { cause: { n: 2 } }), false],
];
for (const [index, [a, b, expected]] of cases.entries()) {
  if (isDeepStrictEqual(a, b) !== expected || isDeepStrictEqual(b, a) !== expected)
    throw Error(`Unexpected comparison for case ${index}`);
}
console.log('deep-equal-ok');
""",
        'parse-env.mjs': r"""import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';
if (createRequire(import.meta.url)('util').parseEnv !== parseEnv) throw Error('Expected the same export');
const source = [
  '# ignored', 'Z = old', 'export A = test # ignored', 'EMPTY=', 'Z = new',
  'INVALID', 'HASH = \'a#b\'', 'MULTI = "first\\nsecond', 'third"', 'RAW=\x60a\\nb\x60',
  'JXNODE_PARSE_ONLY=parsed', 'LITERAL=$A', '__proto__=ignored',
].join('\r\n');
const result = parseEnv(source);
const expected = {
  A: 'test', EMPTY: '', HASH: 'a#b', JXNODE_PARSE_ONLY: 'parsed',
  LITERAL: '$A', MULTI: 'first\nsecond\nthird', RAW: 'a\\nb', Z: 'new',
};
if (JSON.stringify(result) !== JSON.stringify(expected) || Object.getPrototypeOf(result) !== Object.prototype)
  throw Error('Unexpected dotenv result');
if (process.env.JXNODE_PARSE_ONLY !== undefined) throw Error('parseEnv changed the environment');
let code;
try { parseEnv(null); } catch (error) { code = error.code; }
if (code !== 'ERR_INVALID_ARG_TYPE') throw Error('Unexpected parseEnv input validation');
console.log('parse-env-ok');
""",
        'text-decoder.mjs': r"""import { TextDecoder as UtilTextDecoder } from 'node:util';
if (TextDecoder !== UtilTextDecoder) throw Error('Expected the same global and util class');
const decoder = new TextDecoder(' UTF8 ');
const data = Buffer.from('\uFEFFcafé 🧪');
const bytes = new Uint8Array(data.length + 2);
bytes.set(data, 1);
const view = new DataView(bytes.buffer, 1, data.length);
if (decoder.encoding !== 'utf-8' || decoder.decode(view) !== 'café 🧪') throw Error('UTF-8 view or BOM handling failed');
if (new TextDecoder('utf-8', { ignoreBOM: true }).decode(data) !== '\uFEFFcafé 🧪') throw Error('BOM was lost');
let text = '';
for (const byte of data) text += decoder.decode(Uint8Array.of(byte), { stream: true });
text += decoder.decode();
if (text !== 'café 🧪' || decoder.decode(data) !== text) throw Error('Streaming decode did not reset');
if (decoder.decode(Uint8Array.of(0xef, 0xbf, 0xbd, 0xe2, 0x82, 0x61, 0xc0, 0xaf)) !== '��a��')
  throw Error('Unexpected handling of malformed UTF-8');
const fatal = new TextDecoder('utf-8', { fatal: true });
if (!fatal.fatal || fatal.decode(Uint8Array.of(0xef, 0xbf, 0xbd)) !== '�') throw Error('Rejected a valid replacement character');
fatal.decode(Uint8Array.of(0xf0), { stream: true });
let code;
try { fatal.decode(); } catch (error) { code = error.code; }
if (code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw Error('Expected a fatal decode error on flush');
console.log('text-decoder-ok');
""",
        'rm.mjs': r"""import { rename, rm, unlink } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
if (createRequire(import.meta.url)('fs').promises.rm !== rm) throw Error('Expected the same rm export');
if (createRequire(import.meta.url)('fs').promises.rename !== rename) throw Error('Expected the same rename export');
if (createRequire(import.meta.url)('fs').promises.unlink !== unlink) throw Error('Expected the same unlink export');
writeFileSync('rename-source.txt', 'source');
writeFileSync('rename-destination.txt', 'old');
const result = await rename(pathToFileURL(`${process.cwd()}/rename-source.txt`), Buffer.from('rename-destination.txt'));
if (result !== undefined || existsSync('rename-source.txt') || readFileSync('rename-destination.txt', 'utf8') !== 'source')
  throw Error('Expected the source file to replace the destination');
let renameFailure;
try { await rename('rename-source.txt', 'rename-next.txt'); } catch (error) { renameFailure = error; }
if (renameFailure?.code !== 'ENOENT' || renameFailure.syscall !== 'rename' ||
    renameFailure.path !== 'rename-source.txt' || renameFailure.dest !== 'rename-next.txt')
  throw Error('Expected a rename error with both paths');
if (await unlink(Buffer.from('rename-destination.txt')) !== undefined || existsSync('rename-destination.txt'))
  throw Error('Expected unlink to remove the file');
let unlinkFailure;
try { await unlink('rename-destination.txt'); } catch (error) { unlinkFailure = error; }
if (unlinkFailure?.code !== 'ENOENT' || unlinkFailure.syscall !== 'unlink' ||
    unlinkFailure.path !== 'rename-destination.txt') throw Error('Expected an unlink error for the absent file');
mkdirSync('rm-tree/sub/empty', { recursive: true });
unlinkFailure = undefined;
try { await unlink('rm-tree'); } catch (error) { unlinkFailure = error; }
if (!unlinkFailure || !existsSync('rm-tree')) throw Error('Expected unlink to leave a directory intact');
writeFileSync('rm-tree/sub/file.txt', 'nested');
let failure;
try { await rm('rm-tree', { force: true }); } catch (error) { failure = error; }
if (failure?.code !== 'ERR_FS_EISDIR') throw Error('Expected a refusal to remove a directory without recursive');
if (await rm(Buffer.from('rm-tree/sub/file.txt')) !== undefined || existsSync('rm-tree/sub/file.txt'))
  throw Error('Expected the file to be removed');
await rm(pathToFileURL(`${process.cwd()}/rm-tree`), { recursive: true });
if (existsSync('rm-tree')) throw Error('Expected the directory tree to be removed');
await rm('rm-tree', { force: true });
failure = undefined;
try { await rm('rm-tree'); } catch (error) { failure = error; }
if (failure?.code !== 'ENOENT') throw Error('Expected a missing path error');
if (existsSync('rm-link-target/keep.txt')) {
  await unlink(pathToFileURL(`${process.cwd()}/unlink-link`));
  if (existsSync('unlink-link') || !existsSync('rm-link-target/keep.txt'))
    throw Error('Expected unlink to remove the symlink and preserve the target');
  await rm('rm-link-tree', { recursive: true });
  if (!existsSync('rm-link-target/keep.txt') || existsSync('rm-link-tree'))
    throw Error('Expected recursive removal to leave the link target alone');
}
console.log('rm-ok');
""",
        'statfs.mjs': r"""import { statfsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
if (createRequire(import.meta.url)('fs').statfsSync !== statfsSync) throw Error('Expected the same statfs export');
const stats = statfsSync('.');
const big = statfsSync(Buffer.from('.'), { bigint: true });
const urlStats = statfsSync(pathToFileURL(process.cwd()));
for (const key of ['type', 'bsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree']) {
  if (typeof stats[key] !== 'number' || typeof big[key] !== 'bigint') throw Error(`Wrong type for ${key}`);
}
if (stats.bsize <= 0 || stats.blocks <= 0 || Number(big.bsize) !== stats.bsize || urlStats.type !== stats.type)
  throw Error('Unexpected filesystem statistics');
let failure;
try { statfsSync('missing-statfs-directory/entry'); } catch (error) { failure = error; }
if (failure?.code !== 'ENOENT' || failure.syscall !== 'statfs' || failure.path !== 'missing-statfs-directory/entry')
  throw Error(`Unexpected statfs error: ${failure?.code}`);
console.log('statfs-ok');
""",
        'descriptor-hostname.mjs': r"""import { close, closeSync, constants, open, openSync, readSync, writeFileSync } from 'node:fs';
import { arch, hostname, type } from 'node:os';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
const require = createRequire(import.meta.url);
if (require('fs').open !== open || require('fs').openSync !== openSync ||
    require('fs').close !== close || require('fs').closeSync !== closeSync ||
    require('fs').readSync !== readSync || require('os').hostname !== hostname ||
    require('os').type !== type || require('os').arch !== arch)
  throw Error('Expected the same CommonJS and ESM exports');
if (!hostname() || hostname() !== process.env.JXNODE_EXPECTED_HOSTNAME)
  throw Error('Expected the operating system hostname');
if (type() !== process.env.JXNODE_EXPECTED_OS_TYPE) throw Error('Expected the operating system type');
if (!process.arch || arch() !== process.arch) throw Error('Expected the runtime architecture');
const filename = 'created-by-open.txt';
const created = openSync(filename, 'wx', '600');
const reopened = openSync(Buffer.from(filename), constants.O_RDONLY);
if (!Number.isInteger(created) || !Number.isInteger(reopened) || created === reopened)
  throw Error('Expected independent file descriptors');
closeSync(created);
closeSync(reopened);
for (const [path, flags, expected] of [[filename, 'wx', 'EEXIST'], ['missing-open.txt', 'r', 'ENOENT']]) {
  let failure;
  try { closeSync(openSync(path, flags)); } catch (error) { failure = error; }
  if (failure?.code !== expected || failure.syscall !== 'open' || failure.path !== path)
    throw Error(`Unexpected open result: ${failure?.code}`);
}
writeFileSync(filename, 'abcdef');
let returned = false;
const pending = new Promise((resolve, reject) => {
  if (open(filename, (error, descriptor) => {
    if (!returned) return reject(Error('The open callback ran synchronously'));
    if (error) reject(error);
    else resolve(descriptor);
  }) !== undefined) throw Error('Expected open to return undefined');
});
returned = true;
const asyncFile = promisify(open);
const [first, second] = await Promise.all([pending, asyncFile(Buffer.from(filename), 'r')]);
if (!Number.isInteger(first) || !Number.isInteger(second) || first === second)
  throw Error('Expected distinct descriptors for concurrent opens');
let closeReturned = false;
const closed = new Promise((resolve, reject) => {
  if (close(first, error => {
    if (!closeReturned) return reject(Error('The close callback ran synchronously'));
    if (error) reject(error);
    else if (error === null) resolve();
    else reject(Error('Expected a null error from close'));
  }) !== undefined) throw Error('Expected close to return undefined');
});
closeReturned = true;
const asyncClose = promisify(close);
await Promise.all([closed, asyncClose(second)]);
let closeFailure;
try { await asyncClose(second); } catch (error) { closeFailure = error; }
if (closeFailure?.code !== 'EBADF' || closeFailure.syscall !== 'close')
  throw Error('Expected an async close error');
let openFailure;
try { await asyncFile('missing-async.txt', 'r', 0o600); } catch (error) { openFailure = error; }
if (openFailure?.code !== 'ENOENT' || openFailure.path !== 'missing-async.txt')
  throw Error('Expected an async open error');
const fd = openSync(filename);
try {
  const bytes = Buffer.alloc(8, '.');
  const view = new DataView(bytes.buffer, bytes.byteOffset + 2, 4);
  if (readSync(fd, view, 1, 2, 3n) !== 2 || bytes.toString() !== '...de...')
    throw Error('Expected a positioned read within the view');
  if (readSync(fd, bytes, { offset: 1, length: 2 }) !== 2 || bytes.toString() !== '.abde...')
    throw Error('Expected the positioned read to preserve the file cursor');
  if (readSync(fd, bytes, 5, 2, null) !== 2 || bytes.toString() !== '.abdecd.')
    throw Error('Expected to read from the current cursor');
  if (readSync(fd, bytes, { position: 6 }) !== 0 || readSync(fd, Buffer.alloc(0)) !== 0)
    throw Error('Expected zero bytes at EOF or for an empty view');
  let code;
  try { readSync(fd, view, 3, 2, 0); } catch (error) { code = error.code; }
  if (code !== 'ERR_OUT_OF_RANGE') throw Error(`Unexpected read validation result: ${code}`);
} finally {
  closeSync(fd);
}
for (const [closedFd, expected] of [[fd, 'EBADF'], [-1, 'ERR_OUT_OF_RANGE'], ['0', 'ERR_INVALID_ARG_TYPE']]) {
  let failure;
  try { closeSync(closedFd); } catch (error) { failure = error; }
  if (failure?.code !== expected || (expected === 'EBADF' && failure.syscall !== 'close'))
    throw Error(`Unexpected close result: ${failure?.code}`);
}
console.log('descriptor-hostname-ok');
""",
        'http2.mjs': r"""import http2, { connect, createServer, createSecureServer } from 'node:http2';
import { createRequire } from 'node:module';
if (createRequire(import.meta.url)('http2') !== http2) throw Error('Expected the same module');
for (const method of [connect, createServer, createSecureServer]) {
  let code;
  try { method(); } catch (error) { code = error.code; }
  if (code !== 'ERR_NOT_IMPLEMENTED') throw Error('Expected the HTTP/2 transport to report its limitation');
}
console.log('http2-import-ok');
""",
        'desktop.cjs': "require('module').enableDesktopCompatibility();\n",
        'desktop.mjs': """import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { cursorTo, clearScreenDown } from 'node:readline';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
if (require('fs').promises.readFile !== readFile) throw new Error('Expected the same fs adapter');
const text = await readFile(fileURLToPath(import.meta.url), 'utf8');
if (!text.includes('Desktop compatibility')) throw new Error('Unexpected file contents');
let output = '';
const stream = { write(value) { output += value; return true; } };
cursorTo(stream, 2, 3);
clearScreenDown(stream);
if (output !== '\\x1b[4;3H\\x1b[0J') throw new Error('Unexpected terminal output');
console.log('Desktop compatibility OK');
""",
        'node_modules/dual/package.json':
            '{"type":"module","exports":{"require":"./index.cjs","import":"./index.js"}}',
        'node_modules/dual/index.js': "export const value = 'import';\n",
        'node_modules/dual/index.cjs': "module.exports = 'require';\n",
    }
    for relative, text in files.items():
        file = root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding='utf8')
    if os.name != 'nt':
        (root / 'rm-link-target').mkdir()
        (root / 'rm-link-target/keep.txt').write_text('keep', encoding='utf8')
        (root / 'rm-link-tree').mkdir()
        (root / 'rm-link-tree/link').symlink_to('../rm-link-target', target_is_directory=True)
        (root / 'unlink-link').symlink_to('rm-link-target', target_is_directory=True)

    host = Path(sys.argv[1]).resolve()
    for entry, code, expected in [
        ('main.js', 0, 'esm-ok'),
        ('standalone.mjs', 0, '42'),
        ('format.mjs', 0, 'format-ok'),
        ('exec-style.mjs', 0, 'exec-style-ok'),
        ('random-bytes.mjs', 0, 'random-bytes-ok'),
        ('message-channel.mjs', 0, 'message-channel-ok'),
        ('deep-equal.mjs', 0, 'deep-equal-ok'),
        ('parse-env.mjs', 0, 'parse-env-ok'),
        ('text-decoder.mjs', 0, 'text-decoder-ok'),
        ('statfs.mjs', 0, 'statfs-ok'),
        ('rm.mjs', 0, 'rm-ok'),
        ('descriptor-hostname.mjs', 0, 'descriptor-hostname-ok'),
        ('http2.mjs', 0, 'http2-import-ok'),
        ('tls.mjs', 0, 'tls-ok'),
        ('querystring.mjs', 0, 'querystring-ok'),
        ('terminal.mjs', 0, 'terminal-ok'),
        ('from-commonjs.cjs', 0, '42'),
        ('missing.mjs', 1, 'does-not-exist.js'),
        ('sub/imports.mjs', 0, 'package-imports-ok'),
        ('sub/imports.cjs', 0, 'commonjs-imports-ok'),
        ('sub/scope/probe.mjs', 0, 'ERR_PACKAGE_IMPORT_NOT_DEFINED'),
        ('node_modules/unscoped/probe.mjs', 0, 'ERR_PACKAGE_IMPORT_NOT_DEFINED'),
        ('desktop.mjs', 0, 'Desktop compatibility OK'),
    ]:
        desktop = entry in ('desktop.mjs', 'message-channel.mjs', 'descriptor-hostname.mjs', 'http2.mjs',
                            'statfs.mjs', 'rm.mjs')
        options = ['-r', './desktop.cjs'] if desktop else []
        kwargs = {}
        if entry == 'descriptor-hostname.mjs':
            os_type = 'Windows_NT' if os.name == 'nt' else platform.system()
            kwargs = {'env': {**os.environ, 'JXNODE_EXPECTED_HOSTNAME': socket.gethostname(),
                              'JXNODE_EXPECTED_OS_TYPE': os_type}}
        run = subprocess.run([host, *options, entry], cwd=root, capture_output=True,
                             text=True, timeout=10, **kwargs)
        if run.returncode != code or expected not in run.stdout + run.stderr:
            raise SystemExit(f'{entry}: exit {run.returncode}\n{run.stdout}{run.stderr}')
