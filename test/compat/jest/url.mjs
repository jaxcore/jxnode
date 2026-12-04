import fs from 'node:fs';
import { constants, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, URLSearchParams, fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
if (URL !== globalThis.URL || URLSearchParams !== globalThis.URLSearchParams ||
    require('url').URL !== URL || constants !== fs.constants ||
    constants !== require('fs/promises').constants || typeof constants.R_OK !== 'number')
  throw new Error('Inconsistent URL or filesystem exports');

const address = new URL('../guide?topic=%E6%97%A5', 'https://example.test/docs/intro');
if (address.href !== 'https://example.test/guide?topic=%E6%97%A5' ||
    address.searchParams.get('topic') !== '日')
  throw new Error('Incorrect URL resolution or decoding');
const params = new URLSearchParams();
params.set('topic', '日');
if (params.toString() !== 'topic=%E6%97%A5') throw new Error('Incorrect URL encoding');

const path = join(tmpdir(), 'jxnode URL # 日.txt');
const url = pathToFileURL(path);
if (!(url instanceof URL) || !url.href.includes('%23') || fileURLToPath(url) !== path)
  throw new Error('File URL did not round trip');
await writeFile(url, 'File URL payload', 'utf8');
if (await readFile(url, 'utf8') !== 'File URL payload' || !fs.statSync(url).isFile())
  throw new Error('Could not access a file by URL');

for (const [value, code] of [
  ['https://example.test/index.html', 'ERR_INVALID_URL_SCHEME'],
  ['file:///C:/tmp/a%2Fb', 'ERR_INVALID_FILE_URL_PATH'],
]) {
  try {
    await readFile(new URL(value));
    throw new Error('Expected invalid file URL');
  } catch (error) {
    if (error.code !== code) throw error;
  }
}
console.log('url-ok');
