'use strict';
// Subset of Node.js `assert` used by the vendored Node.js and node-addon-api
// tests: strict comparisons, plus the legacy loose equal / notEqual
// (deepEqual stays strict). Registered as the 'assert' builtin by ./index.js
// and by the node-addon-api preload.

class AssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AssertionError';
    this.code = 'ERR_ASSERTION';
  }
}

function inspect(v, depth = 0) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v === 'symbol' || typeof v === 'function') return String(v);
  if (Object.is(v, -0)) return '-0';
  if (v === null || typeof v !== 'object') return String(v);
  if (depth > 2) return Array.isArray(v) ? '[Array]' : '[Object]';
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (Array.isArray(v)) return `[ ${v.map((x) => inspect(x, depth + 1)).join(', ')} ]`;
  const keys = Reflect.ownKeys(v);
  return `{ ${keys.map((k) => `${String(k)}: ${inspect(v[k], depth + 1)}`).join(', ')} }`;
}

function fail(message) {
  throw message instanceof Error ? message : new AssertionError(message);
}

function ok(value, message) {
  if (!value) fail(message || `The expression evaluated to a falsy value: ${inspect(value)}`);
}

function strictEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    fail(message || `Expected values to be strictly equal:\n  actual:   ${inspect(actual)}\n  expected: ${inspect(expected)}`);
  }
}

function notStrictEqual(actual, expected, message) {
  if (Object.is(actual, expected)) {
    fail(message || `Expected "actual" to be strictly unequal to: ${inspect(expected)}`);
  }
}

function ownKeys(o) {
  return Object.keys(o).concat(
    Object.getOwnPropertySymbols(o).filter((s) => Object.prototype.propertyIsEnumerable.call(o, s)));
}

function isDeepStrictEqual(a, b) {
  return compare(a, b, new WeakMap());
}

function compare(a, b, activePairs) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const tag = Object.prototype.toString.call(a);
  if (tag !== Object.prototype.toString.call(b)) return false;
  let counterparts = activePairs.get(a);
  if (!counterparts) activePairs.set(a, counterparts = new WeakSet());
  if (counterparts.has(b)) return true;
  counterparts.add(b);
  try {
    return compareContents(a, b, tag, (x, y) => compare(x, y, activePairs));
  } finally {
    counterparts.delete(b);
  }
}

function matchUnordered(values, candidates, equal) {
  const remaining = new Set(candidates);
  for (const value of values) {
    let matched = false;
    for (const candidate of remaining) {
      if (!equal(value, candidate)) continue;
      remaining.delete(candidate);
      matched = true;
      break;
    }
    if (!matched) return false;
  }
  return true;
}

const isObject = value => typeof value === 'object' && value !== null;

function compareContents(a, b, tag, equal) {
  if (a instanceof Date) {
    if (a.getTime() !== b.getTime()) return false;
  } else if (a instanceof RegExp) {
    if (String(a) !== String(b) || a.lastIndex !== b.lastIndex) return false;
  } else if (a instanceof Error) {
    if (a.message !== b.message || a.name !== b.name) return false;
    for (const key of ['cause', 'errors']) {
      if (Object.hasOwn(a, key) !== Object.hasOwn(b, key) || !equal(a[key], b[key])) return false;
    }
  } else if (a instanceof Number || a instanceof String || a instanceof Boolean ||
             a instanceof BigInt || a instanceof Symbol) {
    if (!Object.is(a.valueOf(), b.valueOf())) return false;
  } else if (ArrayBuffer.isView(a)) {
    if (a.byteLength !== b.byteLength) return false;
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  } else if (a instanceof ArrayBuffer || tag === '[object SharedArrayBuffer]') {
    if (!equal(new Uint8Array(a), new Uint8Array(b))) return false;
  } else if (a instanceof Map) {
    if (a.size !== b.size) return false;
    const objectEntries = [];
    for (const [key, value] of a) {
      if (isObject(key)) objectEntries.push([key, value]);
      else if (!b.has(key) || !equal(value, b.get(key))) return false;
    }
    if (objectEntries.length && !matchUnordered(objectEntries, [...b].filter(([key]) => isObject(key)),
      ([key, value], [otherKey, otherValue]) =>
      equal(key, otherKey) && equal(value, otherValue))) return false;
  } else if (a instanceof Set) {
    if (a.size !== b.size) return false;
    const objectValues = [];
    for (const value of a) {
      if (isObject(value)) objectValues.push(value);
      else if (!b.has(value)) return false;
    }
    if (objectValues.length && !matchUnordered(objectValues, [...b].filter(isObject), equal)) return false;
  } else if (a instanceof WeakMap || a instanceof WeakSet) {
    return false;
  }
  if (Array.isArray(a) && a.length !== b.length) return false;

  const ka = ownKeys(a);
  const kb = ownKeys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.propertyIsEnumerable.call(b, k)) return false;
    if (!equal(a[k], b[k])) return false;
  }
  return true;
}

function deepStrictEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    fail(message || `Expected values to be strictly deep-equal:\n  actual:   ${inspect(actual)}\n  expected: ${inspect(expected)}`);
  }
}

function notDeepStrictEqual(actual, expected, message) {
  if (isDeepStrictEqual(actual, expected)) {
    fail(message || `Expected "actual" not to be strictly deep-equal to: ${inspect(expected)}`);
  }
}

function checkError(actual, expected, message) {
  if (expected === undefined) return;
  if (expected instanceof RegExp) {
    if (!expected.test(String(actual))) {
      fail(message || `The input did not match the regular expression ${expected}. Input:\n${inspect(String(actual))}`);
    }
    return;
  }
  if (typeof expected === 'function') {
    if (expected.prototype !== undefined && actual instanceof expected) return;
    if (expected === Error || Error.isPrototypeOf(expected)) {
      fail(message || `The error is expected to be an instance of "${expected.name}". Received ${inspect(actual)}`);
    }
    if (expected.call({}, actual) !== true) {
      fail(message || `The ${expected.name ? `"${expected.name}" ` : ''}validation function is expected to return "true". Received ${inspect(actual)}`);
    }
    return;
  }
  if (typeof expected === 'object' && expected !== null) {
    const keys = Object.keys(expected);
    if (expected instanceof Error) keys.push('name', 'message');
    for (const key of keys) {
      const exp = expected[key];
      const act = actual === null || actual === undefined ? undefined : actual[key];
      if (exp instanceof RegExp && typeof act === 'string') {
        if (!exp.test(act)) fail(message || `Expected ${key} to match ${exp}, got ${inspect(act)}`);
      } else if (!isDeepStrictEqual(act, exp)) {
        fail(message || `Expected values to be strictly deep-equal at "${key}":\n  actual:   ${inspect(act)}\n  expected: ${inspect(exp)}`);
      }
    }
    return;
  }
  throw new TypeError(`Invalid expected value: ${inspect(expected)}`);
}

function throws(fn, expected, message) {
  if (typeof fn !== 'function') throw new TypeError('The "fn" argument must be a function');
  if (typeof expected === 'string') {
    message = expected;
    expected = undefined;
  }
  try {
    fn();
  } catch (e) {
    checkError(e, expected, message);
    return;
  }
  fail(message || `Missing expected exception${expected && expected.name ? ` (${expected.name})` : ''}.`);
}

function doesNotThrow(fn, message) {
  try {
    fn();
  } catch (e) {
    fail(typeof message === 'string'
      ? `Got unwanted exception: ${message}\nActual message: "${e && e.message}"`
      : `Got unwanted exception.\nActual message: "${e && e.message}"`);
  }
}

async function rejects(promiseOrFn, expected, message) {
  const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
  try {
    await p;
  } catch (e) {
    checkError(e, expected, message);
    return;
  }
  fail(message || 'Missing expected rejection.');
}

function match(string, regexp, message) {
  if (!regexp.test(string)) {
    fail(message || `The input did not match the regular expression ${regexp}. Input:\n${inspect(string)}`);
  }
}

// Legacy (loose) assert.equal / notEqual: ==, with NaN equal to NaN.
function equal(actual, expected, message) {
  // eslint-disable-next-line eqeqeq
  if (!(actual == expected || (actual !== actual && expected !== expected))) {
    fail(message || `${inspect(actual)} == ${inspect(expected)}`);
  }
}

function notEqual(actual, expected, message) {
  // eslint-disable-next-line eqeqeq
  if (actual == expected || (actual !== actual && expected !== expected)) {
    fail(message || `${inspect(actual)} != ${inspect(expected)}`);
  }
}

function ifError(value) {
  if (value !== null && value !== undefined) {
    if (value instanceof Error) throw value;
    fail(`ifError got unwanted exception: ${inspect(value)}`);
  }
}

function assert(value, message) { ok(value, message); }
Object.assign(assert, {
  AssertionError,
  ok,
  fail,
  strictEqual,
  notStrictEqual,
  equal,
  notEqual,
  deepStrictEqual,
  notDeepStrictEqual,
  deepEqual: deepStrictEqual,
  notDeepEqual: notDeepStrictEqual,
  throws,
  doesNotThrow,
  rejects,
  match,
  ifError,
});
assert.strict = assert;
Object.defineProperty(assert, Symbol.for('jxnode.internal.isDeepStrictEqual'), { value: isDeepStrictEqual });

module.exports = assert;
