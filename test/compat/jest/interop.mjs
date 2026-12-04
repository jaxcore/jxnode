import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
try {
  await import('./interop/missing.mjs');
  throw new Error('Expected a missing named export');
} catch (error) {
  if (!(error instanceof SyntaxError)) throw error;
}
if (globalThis.interopEvaluations !== undefined)
  throw new Error('CommonJS ran while ESM was still linking');

const named = await import('./interop/reexport.cjs');
const common = require('./interop/leaf.cjs');
if (named.parse('code') !== 'parsed code' || named.default !== common ||
    named.notAssigned !== undefined || globalThis.interopEvaluations !== 1)
  throw new Error('Unexpected CommonJS export values or evaluation count');
if ('notAnExport' in named) throw new Error('A comment was interpreted as an export');

common.parse = () => 'updated';
if (named.parse('code') !== 'parsed code' || named.default.parse() !== 'updated')
  throw new Error('Expected a named snapshot and a shared CommonJS default');
console.log('interop-ok');
