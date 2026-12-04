// Optional desktop adapters backed by the upstream JavaScript implementations.
const modules = require('module');
modules.enableDesktopCompatibility();
modules.registerCommonJSExportDetector(require('cjs-module-lexer').parse);
function register(name, value) { modules.registerBuiltin(name, value); }
register('events', require('events/'));
const {Event, EventTarget} = require('event-target-shim');
if (typeof globalThis.Event === 'undefined') globalThis.Event = Event;
if (typeof globalThis.EventTarget === 'undefined') globalThis.EventTarget = EventTarget;
if (typeof globalThis.CustomEvent === 'undefined') {
  globalThis.CustomEvent = class CustomEvent extends globalThis.Event {
    #detail;
    constructor(type, options = {}) {
      super(type, options);
      this.#detail = options?.detail ?? null;
    }
    get detail() { return this.#detail; }
  };
}
const stream = require('readable-stream/lib/ours/browser.js');
const streamPromises = stream.promises;
// The browser wrapper inherits this property. Node also exposes it to ESM.
Object.defineProperty(stream, 'promises', {value: streamPromises, enumerable: true, configurable: true});
register('stream', stream);
register('stream/promises', streamPromises);
function loadURLClasses() {
  const needsEncoder = typeof globalThis.TextEncoder === 'undefined';
  const needsDecoder = typeof globalThis.TextDecoder === 'undefined';
  // whatwg-url captures these UTF-8 helpers during initialization.
  if (needsEncoder) globalThis.TextEncoder = class {
    encode(text = '') { return Buffer.from(String(text), 'utf8'); }
  };
  if (needsDecoder) globalThis.TextDecoder = class {
    decode(bytes) { return Buffer.from(bytes).toString('utf8'); }
  };
  try {
    const {URL, URLSearchParams} = require('whatwg-url');
    return {URL, URLSearchParams};
  } finally {
    if (needsEncoder) delete globalThis.TextEncoder;
    if (needsDecoder) delete globalThis.TextDecoder;
  }
}
const urlClasses = loadURLClasses();
Object.assign(require('url'), urlClasses);
Object.assign(globalThis, urlClasses);
require('util').inherits = (ctor, superCtor) => {
  Object.defineProperty(ctor, 'super_', {value: superCtor, writable: true, configurable: true});
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
};
// Advertise the host compatibility target to packages that parse Node versions.
process.versions.node = process.version.slice(1);
process.execArgv = process.execArgv || [];

// Serial runner mode. One asynchronous scope per storage instance may be
// outstanding. Reject overlapping scopes until the engine propagates context
// per promise reaction.
class SerialAsyncLocalStorage {
  #active = false;
  #value;
  getStore() { return this.#value; }
  run(value, callback, ...args) {
    if (this.#active) throw new Error('Overlapping AsyncLocalStorage scopes require async context propagation');
    this.#active = true;
    this.#value = value;
    const clear = () => { this.#active = false; this.#value = undefined; };
    try {
      const result = callback(...args);
      if (result && typeof result.then === 'function') return Promise.resolve(result).finally(clear);
      clear();
      return result;
    } catch (error) { clear(); throw error; }
  }
}
register('async_hooks', {AsyncLocalStorage: SerialAsyncLocalStorage});
