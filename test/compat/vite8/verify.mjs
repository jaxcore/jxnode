// Exercise the application code from the built HTML entry with a minimal button.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const htmlURL = new URL(process.argv[2] ?? './dist/index.html', import.meta.url);
const html = await readFile(htmlURL, 'utf8');
const [, path] = html.match(/<script\b[^>]*\bsrc="([^"]+)"/);
const button = {
  addEventListener(type, fn) { assert.equal(type, 'click'); this.click = fn; }
};
globalThis.document = {
  createElement: () => ({ relList: { supports: () => true } }),
  querySelector(selector) { assert.equal(selector, '#count'); return button; }
};
await import(new URL(path, htmlURL));
assert.equal(button.textContent, 'Count 0');
button.click();
assert.equal(button.textContent, 'Count 1');
console.log('Built app: Count 0 → Count 1');
