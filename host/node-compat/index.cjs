// Optional desktop adapters backed by the upstream JavaScript implementations.
const modules = require('module');
modules.enableDesktopCompatibility();
function register(name, value) { modules.registerBuiltin(name, value); }
register('events', require('events/'));
register('stream', require('readable-stream/lib/ours/browser.js'));
const crypto = {};
register('crypto', crypto);
const {sha1, md5} = require('@noble/hashes/legacy');
const {sha256} = require('@noble/hashes/sha256');
Object.assign(crypto, {
  createHash(algorithm) {
    const factory = {sha1, sha256, md5}[algorithm.toLowerCase()];
    if (!factory) throw new Error('Unsupported hash algorithm: ' + algorithm);
    const hash = factory.create();
    return {
      update(data, encoding) {
        hash.update(typeof data === 'string' ? Buffer.from(data, encoding) : data);
        return this;
      },
      digest(encoding) {
        const result = Buffer.from(hash.digest());
        return encoding ? result.toString(encoding) : result;
      },
    };
  },
});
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
