// quickjs-napi host bootstrap: CommonJS modules and a minimal `process`.
//
// Evaluated once by host/main.c, which passes the native helpers. The
// completion value is a function: (natives) => { runMain, emitExit, ... }.
//
// Module resolution follows Node.js for what addon packages use: relative
// and absolute paths, extensions .js/.json/.node, directories (package.json
// "main", index.*), package exports and imports, and builtin modules.
(function bootstrap(natives) {
  'use strict';

  const isWindows = natives.platform === 'win32';
  const sep = isWindows ? '\\' : '/';

  // ---------------------------------------------------------------- paths
  function isSep(c) { return c === '/' || (isWindows && c === '\\'); }

  function rootOf(p) {
    if (isWindows) {
      const m = /^(?:[a-zA-Z]:)?[\\/]?/.exec(p);
      return m ? m[0] : '';
    }
    return p[0] === '/' ? '/' : '';
  }

  function isAbsolute(p) {
    return isWindows ? /^(?:[a-zA-Z]:)?[\\/]/.test(p) : p[0] === '/';
  }

  function normalize(p) {
    const root = rootOf(p);
    const parts = [];
    for (const seg of p.slice(root.length).split(isWindows ? /[\\/]+/ : /\/+/)) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
        else if (!root) parts.push('..');
        continue;
      }
      parts.push(seg);
    }
    const r = (isWindows ? root.replace(/\//g, '\\') : root) + parts.join(sep);
    return r || '.';
  }

  function join(a, b) { return normalize(a + sep + b); }

  function resolvePath(base, p) {
    return isAbsolute(p) ? normalize(p) : normalize(base + sep + p);
  }

  function dirname(p) {
    let i = p.length - 1;
    while (i > 0 && !isSep(p[i])) i--;
    if (i <= 0) return isSep(p[0]) ? p[0] : '.';
    const root = rootOf(p);
    return i < root.length ? root : p.slice(0, i);
  }

  // -------------------------------------------------------------- modules
  const builtins = Object.create(null);
  const cache = Object.create(null);
  const extensions = ['.js', '.json', '.node'];

  function Module(id, parent) {
    this.id = id;
    this.filename = id;
    this.path = dirname(id);
    this.exports = {};
    this.parent = parent;
    this.children = [];
    this.loaded = false;
    if (parent) parent.children.push(this);
  }

  function tryFile(p) {
    if (p.includes('\0')) return null;
    return natives.stat(p) === 1 ? natives.realpath(p) : null;
  }

  function tryExtensions(p) {
    const exact = tryFile(p);
    if (exact) return exact;
    for (const ext of extensions) {
      const f = tryFile(p + ext);
      if (f) return f;
    }
    return null;
  }

  function tryDirectory(dir) {
    if (natives.stat(dir) !== 2) return null;
    const pkgPath = join(dir, 'package.json');
    if (natives.stat(pkgPath) === 1) {
      let main;
      try {
        main = JSON.parse(natives.readFile(pkgPath)).main;
      } catch (e) {
        e.message = `Error parsing ${pkgPath}: ${e.message}`;
        throw e;
      }
      if (typeof main === 'string' && main) {
        const m = resolvePath(dir, main);
        const f = tryExtensions(m) || tryExtensions(join(m, 'index'));
        if (f) return f;
      }
    }
    return tryExtensions(join(dir, 'index'));
  }

  function notFound(request, parent) {
    const err = new Error(`Cannot find module '${request}'` +
                          (parent ? `\nRequire stack:\n- ${parent.filename}` : ''));
    err.code = 'MODULE_NOT_FOUND';
    return err;
  }

  function resolveTarget(target, condition, resolve = value => typeof value === 'string' ? value : undefined) {
    if (target == null) return target;
    if (Array.isArray(target)) {
      if (!target.length) return null;
      let invalid;
      for (const item of target) {
        try {
          const resolved = resolveTarget(item, condition, resolve);
          if (resolved === null) invalid = null;
          else if (resolved !== undefined) return resolved;
        } catch (error) {
          if (error.code !== 'ERR_INVALID_PACKAGE_TARGET') throw error;
          invalid = error;
        }
      }
      if (invalid) throw invalid;
      return invalid;
    }
    if (typeof target === 'object') {
      for (const key of Object.keys(target)) {
        if (['node', condition, 'default', 'node-addons'].includes(key)) {
          const resolved = resolveTarget(target[key], condition, resolve);
          if (resolved !== undefined) return resolved;
        }
      }
      return undefined;
    }
    return resolve(target);
  }

  function packagePattern(map, subpath) {
    let match;
    for (const key of Object.keys(map)) {
      const star = key.indexOf('*');
      if (star < 0 || star !== key.lastIndexOf('*') || subpath.length < key.length) continue;
      if (match && (star < match.star || (star === match.star && key.length <= match.key.length))) continue;
      const suffix = key.slice(star + 1);
      if (subpath.startsWith(key.slice(0, star)) && subpath.endsWith(suffix)) {
        match = {key, star, value: subpath.slice(star, subpath.length - suffix.length)};
      }
    }
    return match;
  }

  function packageExport(modulesDir, request, condition) {
    const parts = request.split('/');
    const name = parts.splice(0, request.startsWith('@') ? 2 : 1).join('/');
    const root = join(modulesDir, name);
    const manifest = join(root, 'package.json');
    if (natives.stat(manifest) !== 1) return undefined;
    const {exports} = JSON.parse(natives.readFile(manifest));
    if (exports == null) return undefined;
    const subpath = parts.length ? './' + parts.join('/') : '.';
    let target;
    if (typeof exports === 'object' && Object.keys(exports).some(k => k.startsWith('.'))) {
      target = resolveTarget(exports[subpath], condition);
      if (target === undefined) {
        const pattern = packagePattern(exports, subpath);
        if (pattern) {
          const value = resolveTarget(exports[pattern.key], condition);
          target = typeof value === 'string' ? value.replaceAll('*', () => pattern.value) : value;
        }
      }
    } else if (subpath === '.') target = resolveTarget(exports, condition);
    if (typeof target !== 'string') {
      const error = new Error('Package subpath ' + subpath + ' is not exported by ' + name);
      error.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      throw error;
    }
    if (!target.startsWith('./') || target.slice(2).split(/[\\/]/).some(p => ['..', '.', 'node_modules'].includes(p))) {
      const error = new Error('Invalid package export target: ' + target);
      error.code = 'ERR_INVALID_PACKAGE_TARGET';
      throw error;
    }
    return tryFile(join(root, target));
  }

  function packageScope(base) {
    for (let dir = base; ; dir = dirname(dir)) {
      if (/[\\/]node_modules$/.test(dir)) return null;
      const filename = join(dir, 'package.json');
      if (natives.stat(filename) === 1)
        return {path: dir, filename, manifest: JSON.parse(natives.readFile(filename))};
      if (dirname(dir) === dir) return null;
    }
  }

  function packageImport(request, base, parent, condition) {
    if (request === '#' || request.startsWith('#/') || request.endsWith('/'))
      throw Object.assign(new Error('Invalid package import specifier: ' + request),
                          {code: 'ERR_INVALID_MODULE_SPECIFIER'});
    const scope = packageScope(base);
    const imports = scope?.manifest.imports;
    let resolved;
    if (imports && typeof imports === 'object' && !Array.isArray(imports)) {
      const exact = !request.includes('*') && Object.hasOwn(imports, request);
      const pattern = exact ? undefined : packagePattern(imports, request);
      if (exact || pattern) {
        resolved = resolveTarget(imports[exact ? request : pattern.key], condition, target => {
          function invalidTarget() {
            return Object.assign(new Error('Invalid package import target for ' + request + ' in ' + scope.filename),
                                 {code: 'ERR_INVALID_PACKAGE_TARGET'});
          }
          if (typeof target !== 'string' || target === '') throw invalidTarget();
          if (pattern) target = target.replaceAll('*', () => pattern.value);
          if (!target.startsWith('./')) {
            if (/^(?:\/|\.\.\/|[a-z][a-z\d+.-]*:)|\\/i.test(target)) throw invalidTarget();
            if (target.startsWith('#')) throw notFound(target, scope);
            return resolveFilename(target, scope, condition);
          }
          const relative = target.slice(2);
          if (/[\\?#]|%2f|%5c/i.test(relative)) throw invalidTarget();
          let decoded;
          try { decoded = decodeURIComponent(relative); }
          catch { throw invalidTarget(); }
          if (decoded.includes('\0') || decoded.split('/').some(segment =>
            ['', '.', '..', 'node_modules'].includes(segment.toLowerCase())))
            throw invalidTarget();
          return join(scope.path, decoded);
        });
      }
    }
    if (resolved == null)
      throw Object.assign(new Error('Package import ' + request + ' is not defined' +
                                    (scope ? ' in ' + scope.filename : '')),
                          {code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED'});
    if (!isAbsolute(resolved)) return resolved;
    const file = tryFile(resolved);
    if (!file) throw notFound(resolved, parent);
    return file;
  }

  function nodeModulePaths(base) {
    const dirs = [];
    for (let dir = base; ; dir = dirname(dir)) {
      if (!/[\\/]node_modules$/.test(dir)) dirs.push(join(dir, 'node_modules'));
      if (dirname(dir) === dir) return dirs;
    }
  }

  // Prefix-only builtins (such as node:test) leave the bare npm name available.
  function builtinKey(request) {
    if (request in builtins) return request;
    if (request.startsWith('node:')) {
      const bare = request.slice(5);
      if (!bare.startsWith('node:') && bare in builtins) return bare;
    }
  }

  function resolveFilename(request, parent, condition = 'require') {
    if (typeof request !== 'string' || request === '') {
      const err = new TypeError('The "id" argument must be a non-empty string');
      err.code = 'ERR_INVALID_ARG_VALUE';
      throw err;
    }
    const key = builtinKey(request);
    if (key !== undefined) return condition === 'import' && !key.startsWith('node:') ? 'node:' + key : key;
    if (request.startsWith('node:')) throw notFound(request, parent);
    const base = parent ? parent.path : natives.cwd();
    if (request.startsWith('#')) return packageImport(request, base, parent, condition);
    const relative = request === '.' || request === '..' ||
                     (isWindows ? /^\.\.?[\\/]/ : /^\.\.?\//).test(request);
    if (relative || isAbsolute(request)) {
      const p = resolvePath(base, request);
      const f = tryExtensions(p) || tryDirectory(p);
      if (f) return f;
      throw notFound(request, parent);
    }
    for (let dir = base; ; dir = dirname(dir)) {
      if (!/[\\/]node_modules$/.test(dir)) {
        const modulesDir = join(dir, 'node_modules');
        const exported = packageExport(modulesDir, request, condition);
        if (exported !== undefined) {
          if (exported) return exported;
          throw notFound(request, parent);
        }
        const candidate = join(modulesDir, request);
        const f = tryExtensions(candidate) || tryDirectory(candidate);
        if (f) return f;
      }
      if (dirname(dir) === dir) break;
    }
    throw notFound(request, parent);
  }

  function isESModule(filename) {
    if (filename.endsWith('.mjs')) return true;
    if (!filename.endsWith('.js')) return false;
    return packageScope(dirname(filename))?.manifest.type === 'module';
  }

  function resolveESModule(request, from) {
    if (from === 'jx:platform' && ['jx:os', 'jx:std', 'jx:path', 'jx:bjson'].includes(request))
      return request;
    const parent = {path: isAbsolute(from) ? dirname(from) : natives.cwd(), filename: from};
    if (request.startsWith('file:')) request = builtins.url.fileURLToPath(request);
    if (isAbsolute(request) || /^\.\.?[\\/]/.test(request)) {
      const file = tryFile(resolvePath(parent.path, request));
      if (file) return file;
      throw notFound(request, parent);
    }
    return resolveFilename(request, parent, 'import');
  }

  function loadESModuleBridge(filename) {
    if (filename.startsWith('node:')) return builtins[builtinKey(filename)];
    return loadModule(filename, null);
  }

  let detectCommonJSExports;
  function commonJSExportNames(filename) {
    const names = new Set();
    const visited = new Set();
    function scan(path) {
      if (!/\.(?:cjs|js)$/.test(path) || visited.has(path) || isESModule(path)) return;
      visited.add(path);
      const source = natives.readFile(path);
      let result;
      try { result = detectCommonJSExports(source); }
      catch { return; } // The CommonJS evaluator reports syntax errors at execution time.
      for (const name of result.exports) if (name !== 'default' && !name.includes('\0')) names.add(name);
      const parent = {path: dirname(path), filename: path};
      for (const request of result.reexports) {
        let target;
        try { target = resolveFilename(request, parent); }
        catch { continue; } // A conditional re-export may be optional.
        if (target in builtins) {
          for (const name of Object.keys(builtins[target] ?? {}))
            if (name !== 'default' && !name.includes('\0')) names.add(name);
        } else scan(target);
      }
    }
    if (detectCommonJSExports) scan(filename);
    return [...names];
  }

  let mainModule;

  function makeRequire(module) {
    function require(id) {
      return loadModule(id, module);
    }
    require.resolve = (id, options) => {
      if (!options?.paths) return resolveFilename(id, module);
      for (const path of options.paths) {
        try { return resolveFilename(id, {path, filename: module.filename}); }
        catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
      }
      throw notFound(id, module);
    };
    require.resolve.paths = id => {
      if (builtinKey(id) !== undefined) return null;
      if (/^\.\.?[\\/]/.test(id)) return [module.path];
      return nodeModulePaths(module.path);
    };
    require.extensions = Module._extensions;
    require.cache = cache;
    require.main = mainModule;
    return require;
  }

  function compileAndRun(module, source) {
    if (source.startsWith('#!')) source = '//' + source;
    // Same line numbers as the file: the wrapper opens on line 1.
    const wrapper = natives.compile(
      '(function (exports, require, module, __filename, __dirname) { ' +
      source + '\n})', module.filename);
    wrapper.call(module.exports, module.exports, makeRequire(module), module,
                 module.filename, module.path);
  }

  function loadModule(request, parent) {
    const filename = resolveFilename(request, parent);
    if (filename in builtins) return builtins[filename];
    const cached = cache[filename];
    if (cached) return cached.exports;
    const module = new Module(filename, parent);
    cache[filename] = module;
    try {
      const ext = filename.slice(filename.lastIndexOf('.'));
      (Module._extensions[ext] || Module._extensions['.js'])(module, filename);
    } catch (e) {
      delete cache[filename];
      throw e;
    }
    module.loaded = true;
    return module.exports;
  }

  Module.prototype._compile = function (source) { compileAndRun(this, source); };
  Module._extensions = {
    '.js': (module, filename) => module._compile(natives.readFile(filename), filename),
    '.json': (module, filename) => { module.exports = JSON.parse(natives.readFile(filename)); },
    '.node': (module, filename) => { module.exports = natives.loadAddon(filename); },
  };
  Object.assign(Module, {
    Module,
    builtinModules: ['module'],
    isBuiltin: id => typeof id === 'string' && builtinKey(id) !== undefined,
    _nodeModulePaths: nodeModulePaths,
    _resolveFilename: (id, parent) => resolveFilename(id, parent && {path: dirname(parent.filename), filename: parent.filename}),
    createRequire(filename) {
      if (typeof filename !== 'string' || filename.startsWith('file:'))
        filename = builtins.url.fileURLToPath(filename);
      return makeRequire(new Module(resolvePath(natives.cwd(), filename), null));
    },
    // quickjs-napi extension: lets a script provide a builtin module (e.g. a
    // test harness providing 'assert').
    registerBuiltin(name, exports) {
      builtins[name] = exports;
      if (!this.builtinModules.includes(name)) this.builtinModules.push(name);
    },
    registerCommonJSExportDetector(detector) {
      if (typeof detector !== 'function') throw new TypeError('Expected a CommonJS export detector');
      detectCommonJSExports = detector;
    },
  });
  builtins.module = Module;

  // -------------------------------------------------------------- process
  const listeners = Object.create(null);
  let exiting = false;
  function emitExit() {
    if (!exiting) {
      exiting = true;
      process.emit('exit', process.exitCode | 0);
    }
    return process.exitCode | 0;
  }

  const process = {
    argv: natives.argv,
    env: (() => {
      const env = {};
      for (const kv of natives.environ) {
        // "=C:=C:\\dir" entries (Windows drive cwds) have an empty name.
        const i = kv.indexOf('=', 1);
        if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return env;
    })(),
    platform: natives.platform,
    arch: natives.arch,
    execPath: natives.execPath,
    // Same as napi_get_node_version: the Node.js release whose Node-API
    // behaviour is reproduced (process.versions.node is not set, so that
    // packages do not take the host for Node.js itself).
    version: `v${natives.nodeVersion}`,
    release: { name: 'quickjs-napi' },
    versions: { quickjs: natives.quickjsVersion,
                napi: String(natives.napiVersion) },
    exitCode: undefined,
    cwd: () => natives.cwd(),
    nextTick(fn, ...args) {
      checkCallback(fn);
      Promise.resolve().then(() => {
        try {
          fn(...args);
        } catch (e) {
          fatalException(e);
        }
      });
    },
    on(event, fn) {
      (listeners[event] || (listeners[event] = [])).push(fn);
      return process;
    },
    once(event, fn) {
      const wrapped = (...args) => {
        process.removeListener(event, wrapped);
        fn(...args);
      };
      wrapped.listener = fn;
      return process.on(event, wrapped);
    },
    removeListener(event, fn) {
      const list = listeners[event];
      if (list) {
        const i = list.findIndex((l) => l === fn || l.listener === fn);
        if (i >= 0) list.splice(i, 1);
      }
      return process;
    },
    listeners(event) { return (listeners[event] || []).slice(); },
    removeAllListeners(event) {
      if (event === undefined) {
        for (const name of Reflect.ownKeys(listeners)) delete listeners[name];
      } else delete listeners[event];
      return this;
    },
    emit(event, ...args) {
      const list = listeners[event];
      if (!list || list.length === 0) return false;
      for (const fn of list.slice()) fn.apply(process, args);
      return true;
    },
    exit(code) {
      if (code !== undefined) process.exitCode = code;
      emitExit();
      natives.exit(process.exitCode | 0);
    },
  };
  process.addListener = process.on;
  process.off = process.removeListener;

  globalThis.process = process;
  globalThis.global = globalThis;

  // -------------------------------------------------------------- console
  // quickjs-libc only provides console.log.
  function formatArgs(args) {
    return args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
  }
  if (typeof console === 'object') {
    if (!console.error) {
      console.error = (...args) => natives.writeStderr(formatArgs(args) + '\n');
    }
    if (!console.warn) console.warn = console.error;
    if (!console.info) console.info = console.log;
  }

  // ----------------------------------------------------- uncaught errors
  function formatError(err) {
    if (err !== null && typeof err === 'object' && typeof err.stack === 'string') {
      // QuickJS stacks omit the "Name: message" line that V8 prints first.
      return `${String(err)}\n${err.stack}`;
    }
    return `Uncaught ${String(err)}`;
  }

  // Called by the host for an exception no JavaScript frame can catch:
  // a throwing timer or microtask, a Node-API finalizer, the main module.
  function fatalException(err) {
    if (process.listeners('uncaughtException').length > 0) {
      process.emit('uncaughtException', err, 'uncaughtException');
      return;
    }
    natives.writeStderr(formatError(err) + '\n');
    process.exit(1);
  }

  // Node.js default (--unhandled-rejections=throw).
  function unhandledRejection(reason, promise) {
    if (!process.emit('unhandledRejection', reason, promise)) {
      fatalException(reason);
    }
  }

  // --------------------------------------------------------------- timers
  // The lists live here; the host owns one uv_timer_t and one uv_idle_t
  // and runs the callbacks one at a time (runDueTimer, runImmediate), with
  // a microtask checkpoint after each, as Node.js does. rearm() tells the
  // host when the next timer is due and whether something keeps the loop
  // alive, every time the lists or the ref state change.
  const timers = [];
  const immediates = [];
  let nextTimerId = 1;

  function checkCallback(fn) {
    if (typeof fn !== 'function') {
      const e = new TypeError(
        'The "callback" argument must be of type function. Received ' +
        (fn === null ? 'null' : typeof fn));
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
  }

  function rearmTimers() {
    const now = Date.now();
    let wait = -1;
    let refed = false;
    for (const t of timers) {
      const d = Math.max(t._due - now, 0);
      if (wait < 0 || d < wait) wait = d;
      if (t._ref) refed = true;
    }
    natives.armTimer(wait, refed);
  }

  function rearmImmediates() {
    let pending = false;
    let refed = false;
    for (const i of immediates) {
      if (!i._active) continue;
      pending = true;
      if (i._ref) refed = true;
    }
    natives.armImmediate(pending, refed);
  }

  class Timeout {
    constructor(fn, args, ms, repeat) {
      this._id = nextTimerId++;
      this._fn = fn;
      this._args = args;
      this._ms = ms;
      this._repeat = repeat;
      this._due = Date.now() + ms;
      this._active = true;
      this._ref = true;
    }
    ref() { this._ref = true; rearmTimers(); return this; }
    unref() { this._ref = false; rearmTimers(); return this; }
    hasRef() { return this._ref; }
    refresh() {
      this._due = Date.now() + this._ms;
      if (this._active) rearmTimers();
      return this;
    }
    close() { clearTimeout(this); return this; }
    [Symbol.toPrimitive]() { return this._id; }
  }

  class Immediate {
    constructor(fn, args) {
      this._fn = fn;
      this._args = args;
      this._active = true;
      this._ref = true;
    }
    ref() { this._ref = true; rearmImmediates(); return this; }
    unref() { this._ref = false; rearmImmediates(); return this; }
    hasRef() { return this._ref; }
  }

  function delay(ms) {
    ms = Number(ms);
    return ms >= 1 && ms <= 2147483647 ? Math.trunc(ms) : 1;
  }

  function setTimeout(fn, ms, ...args) {
    checkCallback(fn);
    const t = new Timeout(fn, args, delay(ms), false);
    timers.push(t);
    rearmTimers();
    return t;
  }
  function setInterval(fn, ms, ...args) {
    checkCallback(fn);
    const t = new Timeout(fn, args, delay(ms), true);
    timers.push(t);
    rearmTimers();
    return t;
  }
  function clearTimeout(t) {
    const timer = typeof t === 'object' && t !== null ? t :
      timers.find((x) => x._id === Number(t));
    if (timer instanceof Timeout && timer._active) {
      timer._active = false;
      const i = timers.indexOf(timer);
      if (i >= 0) timers.splice(i, 1);
      rearmTimers();
    }
  }
  function setImmediate(fn, ...args) {
    checkCallback(fn);
    const i = new Immediate(fn, args);
    immediates.push(i);
    rearmImmediates();
    return i;
  }
  function clearImmediate(i) {
    if (i instanceof Immediate && i._active) {
      i._active = false;
      rearmImmediates();
    }
  }
  function queueMicrotask(fn) {
    checkCallback(fn);
    Promise.resolve().then(() => {
      try {
        fn();
      } catch (e) {
        fatalException(e);
      }
    });
  }

  function invoke(task) {
    try {
      task._fn(...task._args);
    } catch (e) {
      fatalException(e);
    }
  }

  // Timers phase: runs the earliest due timer and returns true, or returns
  // false when none is due (the host then stops calling).
  function runDueTimer() {
    const now = Date.now();
    let next = null;
    for (const t of timers) {
      if (t._due <= now && (next === null || t._due < next._due)) next = t;
    }
    if (next === null) {
      rearmTimers();
      return false;
    }
    if (next._repeat) {
      next._due = now + next._ms;
    } else {
      next._active = false;
      timers.splice(timers.indexOf(next), 1);
    }
    rearmTimers();
    invoke(next);
    return true;
  }

  // Check phase: the host runs as many immediates as were queued when the
  // phase began (immediateCount); newer ones wait for the next iteration.
  function immediateCount() {
    return immediates.length;
  }
  function runImmediate() {
    while (immediates.length > 0) {
      const i = immediates.shift();
      if (i._active) {
        i._active = false;
        rearmImmediates();
        invoke(i);
        return true;
      }
    }
    rearmImmediates();
    return false;
  }

  Object.assign(globalThis, {
    setTimeout, setInterval, clearTimeout, clearInterval: clearTimeout,
    setImmediate, clearImmediate, queueMicrotask,
  });
  builtins.timers = {
    setTimeout, setInterval, clearTimeout, clearInterval: clearTimeout,
    setImmediate, clearImmediate,
  };
  builtins['timers/promises'] = {
    setTimeout: (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value)),
    setImmediate: (value) => new Promise((resolve) => setImmediate(resolve, value)),
  };
  builtins.module.builtinModules.push('timers', 'timers/promises');

  // --------------------------------------------- buffer, util, url, vm
  // Buffer comes from the library (napi_create_buffer returns its
  // instances); see src/buffer.js for what it provides.
  globalThis.Buffer = natives.Buffer;
  builtins.buffer = {
    Buffer: natives.Buffer,
    kMaxLength: 2 ** 32,
    constants: { MAX_LENGTH: 2 ** 32 },
  };

  const tag = (v) => Object.prototype.toString.call(v).slice(8, -1);
  const TypedArray = Object.getPrototypeOf(Int8Array);
  const customPromisify = Symbol.for('nodejs.util.promisify.custom');
  function promisify(fn) {
    checkCallback(fn);
    if (typeof fn[customPromisify] === 'function') return fn[customPromisify];
    function promisified(...args) {
      return new Promise((resolve, reject) => {
        fn.call(this, ...args, (err, value) => (err ? reject(err) : resolve(value)));
      });
    }
    Object.setPrototypeOf(promisified, Object.getPrototypeOf(fn));
    return Object.defineProperties(promisified, Object.getOwnPropertyDescriptors(fn));
  }
  promisify.custom = customPromisify;
  // CSI, OSC and other terminated control strings, followed by short ESC codes.
  const vtControlSequence = new RegExp([
    String.raw`(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]`,
    String.raw`(?:\x1b\]|\x9d)[^\x07\x18\x1a\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)`,
    String.raw`(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x18\x1a\x1b\x80-\x9f]*(?:\x1b\\|\x9c)`,
    String.raw`\x1b(?:[\x20-\x2f]+[\x30-\x7e]|[78=<>DEHMNOZc])`,
  ].join('|'), 'g');
  function stripVTControlCharacters(str) {
    if (typeof str !== 'string')
      throw Object.assign(new TypeError('The "str" argument must be a string'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    return str.replace(vtControlSequence, '');
  }
  function parseEnv(content) {
    if (typeof content !== 'string') {
      throw Object.assign(new TypeError('The "content" argument must be a string'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const trim = value => value.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
    const source = trim(content.replaceAll('\r', ''));
    const entries = new Map();
    const skipSpace = /[ \t\n]*/y;
    const skipWhitespace = from => {
      if (from >= source.length) return source.length;
      skipSpace.lastIndex = from;
      skipSpace.test(source);
      return skipSpace.lastIndex;
    };
    const endOfLine = from => {
      const end = source.indexOf('\n', from);
      return end < 0 ? source.length : end;
    };
    const assignment = /([^=\n]*)=/y;
    let cursor = 0;
    while (cursor < source.length) {
      assignment.lastIndex = cursor;
      const match = source[cursor] === '#' ? null : assignment.exec(source);
      if (!match) {
        const nextLine = endOfLine(cursor) + 1;
        cursor = source[cursor] === '#' || source[cursor] === '\n' ? nextLine : skipWhitespace(nextLine);
        continue;
      }
      let name = trim(match[1]);
      cursor = assignment.lastIndex;
      if (cursor === source.length || source[cursor] === '\n') {
        entries.set(name, '');
        continue;
      }
      cursor = skipWhitespace(cursor);
      if (!name) continue;
      if (name.startsWith('export ')) name = trim(name.slice(7));
      const quote = source[cursor];
      if (quote === '"' || quote === "'" || quote === '\x60') {
        const end = source.indexOf(quote, cursor + 1);
        const value = end < 0 ? source.slice(cursor, endOfLine(cursor)) : source.slice(cursor + 1, end);
        entries.set(name, quote === '"' && end >= 0 ? value.replaceAll('\\n', '\n') : value);
        cursor = end < 0 ? skipWhitespace(endOfLine(cursor) + 1) : endOfLine(end + 1) + 1;
      } else {
        const end = endOfLine(cursor);
        entries.set(name, trim(source.slice(cursor, end).split('#', 1)[0]));
        cursor = skipWhitespace(end + 1);
      }
    }
    entries.delete('__proto__');
    return Object.fromEntries([...entries.keys()].sort().map(name => [name, entries.get(name)]));
  }
  const utf8Labels = new Set(['utf-8', 'utf8', 'unicode-1-1-utf-8', 'unicode11utf8',
    'unicode20utf8', 'x-unicode20utf8']);
  const decodeUtf8 = natives.Buffer[Symbol.for('jxnode.internal.decodeUtf8')];
  class TextDecoder {
    #fatal;
    #ignoreBOM;
    #bomSeen = false;
    #pending;

    constructor(label = 'utf-8', options) {
      const normalized = String(label).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase();
      if (!utf8Labels.has(normalized)) {
        throw Object.assign(new RangeError(`The "${label}" encoding is not supported`),
          { code: 'ERR_ENCODING_NOT_SUPPORTED' });
      }
      this.#fatal = Boolean(options?.fatal);
      this.#ignoreBOM = Boolean(options?.ignoreBOM);
    }

    get encoding() { return 'utf-8'; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }

    decode(input, options) {
      let bytes;
      if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (input === undefined || input instanceof ArrayBuffer ||
          (typeof SharedArrayBuffer === 'function' && input instanceof SharedArrayBuffer)) {
        bytes = new Uint8Array(input);
      } else {
        throw Object.assign(new TypeError('The "input" argument must be an ArrayBuffer or ArrayBuffer view'),
          { code: 'ERR_INVALID_ARG_TYPE' });
      }
      if (this.#pending) {
        const combined = new Uint8Array(this.#pending.length + bytes.length);
        combined.set(this.#pending);
        combined.set(bytes, this.#pending.length);
        bytes = combined;
      }
      const state = { fatal: this.#fatal, stream: Boolean(options?.stream), pending: undefined };
      this.#pending = undefined;
      try {
        let text = decodeUtf8(bytes, 0, bytes.length, state);
        this.#pending = state.pending;
        if (text.length && !this.#bomSeen) {
          this.#bomSeen = true;
          if (!this.#ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        }
        return text;
      } finally {
        if (!state.stream) this.#bomSeen = false;
      }
    }
  }
  Object.defineProperty(globalThis, 'TextDecoder', { value: TextDecoder, writable: true, configurable: true });

  let hostAssert;
  function getHostAssert() {
    if (!hostAssert) {
      const assertModule = new Module('assert', null);
      compileAndRun(assertModule, natives.assertSource);
      hostAssert = assertModule.exports;
    }
    return hostAssert;
  }
  builtins.util = {
    ...natives.compile(natives.formatSource, 'quickjs-napi:format'),
    promisify,
    parseEnv,
    TextDecoder,
    isDeepStrictEqual(a, b) {
      return getHostAssert()[Symbol.for('jxnode.internal.isDeepStrictEqual')](a, b);
    },
    stripVTControlCharacters,
    types: {
      isArrayBuffer: (v) => v instanceof ArrayBuffer,
      isSharedArrayBuffer: (v) => typeof SharedArrayBuffer === 'function' &&
                                  v instanceof SharedArrayBuffer,
      isAnyArrayBuffer: (v) => v instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer === 'function' && v instanceof SharedArrayBuffer),
      isArrayBufferView: (v) => ArrayBuffer.isView(v),
      isTypedArray: (v) => v instanceof TypedArray,
      isUint8Array: (v) => v instanceof Uint8Array,
      isDataView: (v) => v instanceof DataView,
      isDate: (v) => v instanceof Date,
      isPromise: (v) => v instanceof Promise,
      isRegExp: (v) => v instanceof RegExp,
      isNativeError: (v) => v instanceof Error && tag(v) === 'Error',
    },
  };

  function unescapeQueryComponent(value) {
    const text = `${value}`;
    try {
      return decodeURIComponent(text);
    } catch {
      const bytes = Buffer.alloc(text.length);
      let written = 0;
      for (let i = 0; i < text.length; i++) {
        const hex = text[i] === '%' ? text.slice(i + 1, i + 3) : '';
        if (/^[\da-f]{2}$/i.test(hex)) {
          bytes[written++] = parseInt(hex, 16);
          i += 2;
        } else {
          bytes[written++] = text.charCodeAt(i);
        }
      }
      return bytes.toString('utf8', 0, written);
    }
  }
  function parseQuery(text, sep, eq, options) {
    const result = Object.create(null);
    if (typeof text !== 'string' || !text) return result;
    sep = String(sep || '&') || '&';
    eq = String(eq || '=') || '=';
    const decode = typeof options?.decodeURIComponent === 'function' ?
      options.decodeURIComponent : querystring.unescape;
    const customDecode = decode !== unescapeQueryComponent;
    const maxKeys = typeof options?.maxKeys === 'number' ? options.maxKeys : 1000;
    const limit = Number.isInteger(maxKeys) && maxKeys > 0 ? maxKeys : Infinity;

    function decodeField(field) {
      if (!field) return '';
      const value = field.replaceAll('+', customDecode ? '%20' : ' ');
      if (!customDecode && !value.includes('%')) return value;
      try { return decode(value); }
      catch { return unescapeQueryComponent(value); }
    }

    let start = 0;
    for (let count = 0; start < text.length && count < limit; count++) {
      const separator = text.indexOf(sep, start);
      const end = separator < 0 ? text.length : separator;
      const field = text.slice(start, end);
      start = end + sep.length;
      if (!field) continue;
      const equals = field.indexOf(eq);
      const key = decodeField(equals < 0 ? field : field.slice(0, equals));
      const value = equals < 0 ? '' : decodeField(field.slice(equals + eq.length));
      if (!Object.hasOwn(result, key)) result[key] = value;
      else if (Array.isArray(result[key])) result[key].push(value);
      else result[key] = [result[key], value];
    }
    return result;
  }
  function stringifyQuery(object, sep, eq, options) {
    if (!object || typeof object !== 'object') return '';
    sep = String(sep || '&') || '&';
    eq = String(eq || '=') || '=';
    const encode = typeof options?.encodeURIComponent === 'function' ?
      options.encodeURIComponent : querystring.escape;
    const fields = [];
    for (const key of Object.keys(object)) {
      const items = Array.isArray(object[key]) ? object[key] : [object[key]];
      if (!items.length) continue;
      const prefix = encode(key) + eq;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const primitive = typeof item === 'string' || typeof item === 'boolean' ||
                          typeof item === 'bigint' || Number.isFinite(item);
        fields.push(prefix + (primitive ? encode(String(item)) : ''));
      }
    }
    return fields.join(sep);
  }
  const querystring = {
    parse: parseQuery, decode: parseQuery, stringify: stringifyQuery, encode: stringifyQuery,
    escape: encodeURIComponent, unescape: unescapeQueryComponent,
  };
  builtins.querystring = querystring;
  builtins.module.builtinModules.push('querystring');

  // Encode file paths before URL parsing. The desktop preload supplies the URL class.
  function encodePath(p) {
    let out = '';
    for (const ch of p) {
      const c = ch.codePointAt(0);
      if (c > 0x20 && c < 0x7f && !'"#%<>?`{}'.includes(ch) &&
          (isWindows || ch !== '\\')) {
        out += ch;
        continue;
      }
      for (const byte of natives.Buffer.from(ch, 'utf8')) {
        out += '%' + (byte < 16 ? '0' : '') + byte.toString(16).toUpperCase();
      }
    }
    return out;
  }
  function fileURL(pathname) {
    const href = `file://${pathname}`;
    const URL = builtins.url.URL;
    return URL ? new URL(href) : { href, protocol: 'file:', pathname, toString: () => href };
  }
  builtins.url = {
    pathToFileURL(p) {
      let resolved = resolvePath(natives.cwd(), String(p));
      if (/[\\/]$/.test(String(p)) && !/[\\/]$/.test(resolved)) resolved += sep;
      if (isWindows) resolved = '/' + resolved.replace(/\\/g, '/');
      return fileURL(encodePath(resolved));
    },
    fileURLToPath(u) {
      let href = typeof u === 'string' ? u : u?.href;
      if (typeof href === 'string' && builtins.url.URL) href = new builtins.url.URL(href).href;
      const file = typeof href === 'string' && /^file:\/\/([^/?#]*)([^?#]*)/i.exec(href);
      if (!file) {
        const err = new TypeError('The URL must be of scheme file');
        err.code = 'ERR_INVALID_URL_SCHEME';
        throw err;
      }
      const [, hostname, pathname] = file;
      const local = !hostname || hostname.toLowerCase() === 'localhost';
      if (!local && !isWindows)
        throw Object.assign(new TypeError('Invalid file URL host'), {code: 'ERR_INVALID_FILE_URL_HOST'});
      if (/%2f/i.test(pathname) || (isWindows && /%5c/i.test(pathname)))
        throw Object.assign(new TypeError('File URL contains an encoded path separator'),
                            {code: 'ERR_INVALID_FILE_URL_PATH'});
      const decoded = decodeURIComponent(pathname || '/');
      if (!isWindows) return decoded;
      if (!local) return '\\\\' + hostname + decoded.replace(/\//g, '\\');
      return decoded.replace(/^\/(?=[a-zA-Z]:)/, '').replace(/\//g, '\\');
    },
  };

  // vm: only runInNewContext(code), evaluated in a new realm.
  builtins.vm = {
    runInNewContext: (code) => natives.runInNewContext(String(code)),
  };
  builtins.module.builtinModules.push('buffer', 'util', 'url', 'vm');

  // dns.lookup uses the system resolver through libuv's worker pool.
  let defaultResultOrder = 'verbatim';
  const resultOrders = ['verbatim', 'ipv4first', 'ipv6first'];
  const getDefaultResultOrder = () => defaultResultOrder;
  function checkResultOrder(order) {
    if (!resultOrders.includes(order))
      throw Object.assign(new TypeError('Invalid DNS result order: ' + order),
                          {code: 'ERR_INVALID_ARG_VALUE'});
  }
  function setDefaultResultOrder(order) {
    checkResultOrder(order);
    defaultResultOrder = order;
  }
  function lookupOptions(hostname, options, allowNamedFamily) {
    if (hostname != null && typeof hostname !== 'string')
      throw Object.assign(new TypeError('Expected a hostname string'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    if (hostname?.includes('\0'))
      throw Object.assign(new TypeError('Hostname contains a null byte'),
                          {code: 'ERR_INVALID_ARG_VALUE'});
    if (typeof options === 'number') options = {family: options};
    if (options != null && typeof options !== 'object')
      throw Object.assign(new TypeError('Expected DNS lookup options'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    const {family: selected, hints: selectedHints, all, verbatim, order} = options ?? {};
    if ((all != null && typeof all !== 'boolean') ||
        (verbatim != null && typeof verbatim !== 'boolean'))
      throw Object.assign(new TypeError('DNS all and verbatim options must be booleans'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    const family = allowNamedFamily && selected === 'IPv4' ? 4 :
                   allowNamedFamily && selected === 'IPv6' ? 6 : selected ?? 0;
    if (![0, 4, 6].includes(family))
      throw Object.assign(new TypeError('Invalid address family: ' + selected),
                          {code: 'ERR_INVALID_ARG_VALUE'});
    const hints = selectedHints ?? 0;
    const supportedHints = natives.addrConfig | natives.v4Mapped | natives.allAddresses;
    if (!Number.isInteger(hints) || hints < 0 || hints > supportedHints ||
        (hints & ~supportedHints) !== 0)
      throw Object.assign(new TypeError('Invalid DNS lookup hints: ' + hints),
                          {code: 'ERR_INVALID_ARG_VALUE'});
    const resultOrder = order ?? (verbatim == null ? defaultResultOrder
                                                   : verbatim ? 'verbatim' : 'ipv4first');
    checkResultOrder(resultOrder);
    return {family, hints, all, resultOrder};
  }
  function resolveHost(hostname, {family, hints, all, resultOrder}, callback) {
    function deliver(status, addresses) {
      if (status < 0 || !addresses.length) {
        const name = status < 0 ? natives.errName(status) : 'EAI_NONAME';
        const code = ['EAI_NONAME', 'EAI_NODATA'].includes(name) ? 'ENOTFOUND' : name;
        callback(Object.assign(new Error('getaddrinfo ' + code + ' ' + hostname),
                               {code, errno: status, syscall: 'getaddrinfo', hostname}));
        return;
      }
      if (resultOrder !== 'verbatim') {
        const direction = resultOrder === 'ipv4first' ? 1 : -1;
        addresses.sort((a, b) => direction * (a.family - b.family));
      }
      if (all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }
    if (!hostname) {
      process.nextTick(() => all ? callback(null, []) : callback(null, null, family === 6 ? 6 : 4));
      return;
    }
    const literalFamily = natives.ipFamily(hostname);
    if (literalFamily) {
      process.nextTick(deliver, 0, [{address: hostname, family: literalFamily}]);
      return;
    }
    const status = natives.lookupAddress(hostname, family, hints, deliver);
    if (status < 0) process.nextTick(deliver, status);
  }
  function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    if (typeof callback !== 'function')
      throw Object.assign(new TypeError('Expected a DNS lookup callback'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    resolveHost(hostname, lookupOptions(hostname, options, true), callback);
  }
  const dnsPromises = {
    lookup(hostname, options) {
      const config = lookupOptions(hostname, options, false);
      return new Promise((resolve, reject) => {
        resolveHost(hostname, config, (error, address, family) => {
          if (error) reject(error);
          else resolve(config.all ? address : {address, family});
        });
      });
    },
    getDefaultResultOrder, setDefaultResultOrder,
    ADDRCONFIG: natives.addrConfig, V4MAPPED: natives.v4Mapped, ALL: natives.allAddresses,
  };
  builtins.dns = {...dnsPromises, lookup, promises: dnsPromises};
  builtins['dns/promises'] = dnsPromises;
  builtins.module.builtinModules.push('dns', 'dns/promises');

  function tlsAlternativeNames(names) {
    const entries = [];
    const quotedString = /"(?:[^"\\]|\\.)*"/y;
    let entry = '';
    for (let i = 0; i < names.length; i++) {
      if (names[i] === '"') {
        quotedString.lastIndex = i;
        const quoted = quotedString.exec(names);
        try {
          const end = quotedString.lastIndex;
          if (!quoted || !entry.endsWith(':') ||
              (end < names.length && names.slice(end, end + 2) !== ', ')) throw new Error();
          entry += JSON.parse(quoted[0]);
        } catch {
          throw Object.assign(new Error('Invalid certificate subject alternative name'),
                              {code: 'ERR_TLS_CERT_ALTNAME_FORMAT'});
        }
        i = quotedString.lastIndex - 1;
      } else if (names[i] === ',' && names[i + 1] === ' ') {
        entries.push(entry);
        entry = '';
        i++;
      } else {
        entry += names[i];
      }
    }
    entries.push(entry);
    return entries;
  }
  const dnsLabel = /^[a-z0-9_-]+$/;
  function matchesTLSHostname(hostParts, name) {
    const parts = name.toLowerCase().replace(/\.$/, '').split('.');
    if (parts.length !== hostParts.length ||
        !parts.slice(1).every((part, i) => dnsLabel.test(part) && part === hostParts[i + 1]))
      return false;
    const label = parts[0];
    if (dnsLabel.test(label)) return label === hostParts[0];
    const star = label.indexOf('*');
    if (star < 0 || star !== label.lastIndexOf('*') || parts.length < 3 ||
        label.startsWith('xn--')) return false;
    const prefix = label.slice(0, star);
    const suffix = label.slice(star + 1);
    const hostLabel = hostParts[0];
    return (!prefix || dnsLabel.test(prefix)) && (!suffix || dnsLabel.test(suffix)) &&
      hostLabel.length >= prefix.length + suffix.length &&
      hostLabel.startsWith(prefix) && hostLabel.endsWith(suffix);
  }
  function checkServerIdentity(hostname, cert) {
    const host = String(hostname).replace(/\.$/, '');
    const entries = tlsAlternativeNames(cert.subjectaltname || '');
    const address = natives.canonicalIP(host);
    if (address) {
      if (entries.some(name => name.startsWith('IP Address:') &&
          natives.canonicalIP(name.slice(11)) === address)) return undefined;
    } else {
      const hostParts = host.toLowerCase().split('.');
      if (hostParts.every(part => dnsLabel.test(part)) &&
          !/^(?:\d+|0x[\da-f]+)$/.test(hostParts.at(-1))) {
        const dnsNames = entries.filter(name => name.startsWith('DNS:')).map(name => name.slice(4));
        const cn = cert.subject?.CN;
        const patterns = dnsNames.length ? dnsNames : Array.isArray(cn) ? cn : [cn];
        if (patterns.some(name => typeof name === 'string' && matchesTLSHostname(hostParts, name)))
          return undefined;
      }
    }
    const reason = 'Host does not match the certificate names';
    return Object.assign(new Error(reason + ': ' + host),
                         {code: 'ERR_TLS_CERT_ALTNAME_INVALID', reason, host, cert});
  }
  builtins.tls = {
    checkServerIdentity,
    connect() {
      throw Object.assign(new Error('TLS sockets are unavailable in the jxnode host'),
                          {code: 'ERR_NOT_IMPLEMENTED'});
    },
  };
  builtins.module.builtinModules.push('tls');

  // Load the same readable-stream implementation used by the desktop adapter on first import.
  let embeddedStream;
  function getStream() {
    if (!embeddedStream) {
      const mod = new Module('stream', null);
      compileAndRun(mod, natives.streamSource);
      embeddedStream = mod.exports;
      Object.defineProperty(embeddedStream, 'promises', {
        value: embeddedStream.promises, configurable: true, enumerable: true,
      });
    }
    return embeddedStream;
  }
  for (const name of ['stream', 'stream/promises']) {
    Object.defineProperty(builtins, name, {
      configurable: true, enumerable: true,
      get() { return name === 'stream' ? getStream() : getStream().promises; },
      set(value) { Object.defineProperty(builtins, name, {value, writable: true, enumerable: true, configurable: true}); },
    });
    Module.builtinModules.push(name);
  }

  if (natives.gzip) {
    function gzip(input, options, callback) {
      if (typeof options === 'function') { callback = options; options = undefined; }
      checkCallback(callback);
      if (options != null && typeof options !== 'object')
        throw Object.assign(new TypeError('Expected gzip options'),
                            {code: 'ERR_INVALID_ARG_TYPE'});
      const extras = Object.keys(options ?? {}).filter(key => key !== 'level');
      if (extras.length)
        throw Object.assign(new Error('Unsupported gzip option: ' + extras[0]),
                            {code: 'ERR_NOT_IMPLEMENTED'});
      const level = options?.level ?? -1;
      if (!Number.isInteger(level) || level < -1 || level > 9)
        throw Object.assign(new RangeError('gzip level must be an integer from -1 to 9'),
                            {code: 'ERR_OUT_OF_RANGE'});
      let bytes;
      if (typeof input === 'string') bytes = Buffer.from(input);
      else if (ArrayBuffer.isView(input))
        bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (builtins.util.types.isAnyArrayBuffer(input)) bytes = new Uint8Array(input);
      else
        throw Object.assign(new TypeError('Expected a string, ArrayBuffer, or byte view'),
                            {code: 'ERR_INVALID_ARG_TYPE'});
      function deliver(status, compressed) {
        if (status < 0) {
          const code = natives.errName(status);
          callback(Object.assign(new Error('gzip failed: ' + code), {code, errno: status}));
        } else {
          callback(null, Buffer.from(compressed));
        }
      }
      const status = natives.gzip(bytes.buffer, bytes.byteOffset, bytes.byteLength,
                                  level, deliver);
      if (status < 0) process.nextTick(deliver, status);
    }
    function createGzip(options = {}) {
      const level = options.level ?? -1;
      if (!Number.isInteger(level) || level < -1 || level > 9)
        throw Object.assign(RangeError('Invalid gzip level'), {code: 'ERR_OUT_OF_RANGE'});
      if (Object.keys(options).some(key => key !== 'level'))
        throw Object.assign(Error('Only the gzip level option is supported'), {code: 'ERR_NOT_IMPLEMENTED'});
      const handle = natives.gzipOpen(level);
      function compress(stream, bytes, finish, done) {
        try {
          const chunks = natives.gzipStep(handle, bytes.buffer, bytes.byteOffset, bytes.byteLength, finish);
          for (const chunk of chunks) stream.push(Buffer.from(chunk));
        } catch (error) { done(error); return; }
        done();
      }
      return new builtins.stream.Transform({
        transform(chunk, encoding, done) { compress(this, chunk, false, done); },
        flush(done) { compress(this, Buffer.alloc(0), true, done); },
        destroy(error, done) { natives.gzipClose(handle); done(error); },
      });
    }
    builtins.zlib = {gzip, createGzip};
    builtins.module.builtinModules.push('zlib');
  }

  // ------------------------------------------------------- child_process
  // spawnSync and spawn (no shell: exec/execSync are not provided), on
  // natives.spawnSync / natives.spawn (host/spawn.c). stdio: 'pipe',
  // 'inherit', 'ignore' (a string or an array of three); an asynchronous
  // child's stdin is never a pipe.
  class Emitter {
    constructor() { this._events = Object.create(null); }
    on(event, fn) {
      (this._events[event] || (this._events[event] = [])).push(fn);
      return this;
    }
    once(event, fn) {
      const wrapped = (...args) => {
        this.removeListener(event, wrapped);
        fn.apply(this, args);
      };
      wrapped.listener = fn;
      return this.on(event, wrapped);
    }
    removeListener(event, fn) {
      const l = this._events[event];
      if (l) {
        const i = l.findIndex((f) => f === fn || f.listener === fn);
        if (i >= 0) l.splice(i, 1);
      }
      return this;
    }
    emit(event, ...args) {
      const l = this._events[event];
      if (!l || l.length === 0) {
        if (event === 'error') throw args[0];
        return false;
      }
      for (const fn of l.slice()) fn.apply(this, args);
      return true;
    }
  }
  if (natives.startWorker) {
    // The intrinsic getter checks the internal slot, including for subclasses.
    const isGrowable = typeof SharedArrayBuffer === 'function'
      && Function.call.bind(Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'growable').get);
    class Worker extends Emitter {
      constructor(filename, options = {}) {
        super();
        if (typeof filename !== 'string' || !isAbsolute(filename) || !filename.endsWith('.mjs'))
          throw TypeError('Experimental Worker requires an absolute .mjs path');
        const data = options.workerData;
        if (Object.keys(options).some(k => k !== 'workerData'))
          throw TypeError('Experimental Worker supports only the workerData option');
        if (typeof data !== 'string' && (!isGrowable || isGrowable(data)))
          throw TypeError('Expected a string or fixed-length SharedArrayBuffer for workerData');
        const complete = (error, reply) => {
          if (reply !== undefined) this.emit('message', reply);
          if (error !== null) this.emit('error', new Error(error));
          this.emit('exit', error === null ? 0 : 1);
        };
        let source;
        try { source = natives.readFile(filename); }
        catch (error) { process.nextTick(complete, String(error)); return; }
        natives.startWorker(filename, source, data, complete);
      }
    }
    Module.registerBuiltin('worker_threads', {Worker, isMainThread: true, parentPort: null, workerData: null});
  }

  Emitter.prototype.addListener = Emitter.prototype.on;
  Emitter.prototype.off = Emitter.prototype.removeListener;

  function stdioModes(stdio) {
    if (stdio === undefined) return ['pipe', 'pipe', 'pipe'];
    if (typeof stdio === 'string') return [stdio, stdio, stdio];
    return [0, 1, 2].map((i) => {
      const m = stdio[i];
      return m === undefined || m === null ? 'pipe' : m;
    });
  }

  function envList(env) {
    if (env === undefined || env === null) return undefined;
    return Object.keys(env).filter((k) => env[k] !== undefined)
      .map((k) => `${k}=${env[k]}`);
  }

  function spawnArgs(file, args, options) {
    if (typeof file !== 'string') {
      const e = new TypeError('The "file" argument must be of type string');
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
    if (!Array.isArray(args)) {
      options = args;
      args = [];
    }
    options = options || {};
    return {
      args: args.map(String),
      options,
      native: {
        env: envList(options.env),
        cwd: options.cwd,
        stdio: stdioModes(options.stdio),
        windowsVerbatimArguments: options.windowsVerbatimArguments,
      },
    };
  }

  function spawnError(code, syscall, file, args) {
    const e = new Error(`${syscall} ${file} ${code}`);
    e.code = code;
    e.errno = code;
    e.syscall = `${syscall} ${file}`;
    e.path = file;
    e.spawnargs = args;
    return e;
  }

  function spawnSync(file, args, options) {
    const a = spawnArgs(file, args, options);
    const o = a.options;
    const input = o.input;
    if (input !== undefined) {
      a.native.input = typeof input === 'string'
        ? natives.Buffer.from(input, o.encoding || 'utf8').buffer
        : ArrayBuffer.isView(input)
          ? input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)
          : input;
    }
    if (o.timeout) a.native.timeout = o.timeout;
    if (o.killSignal !== undefined) a.native.killSignal = o.killSignal;
    if (Number.isFinite(o.maxBuffer) && o.maxBuffer >= 0) a.native.maxBuffer = o.maxBuffer;
    const r = natives.spawnSync(file, a.args, a.native);
    const conv = (ab) => {
      if (ab === null) return null;
      const b = natives.Buffer.from(ab);
      return o.encoding && o.encoding !== 'buffer' ? b.toString(o.encoding) : b;
    };
    const stdout = conv(r.stdout);
    const stderr = conv(r.stderr);
    const result = {
      pid: r.pid,
      output: [null, stdout, stderr],
      stdout,
      stderr,
      status: r.status,
      signal: r.signal,
    };
    if (r.error) result.error = spawnError(r.error, 'spawnSync', file, a.args);
    return result;
  }

  class Readable extends Emitter {
    constructor() {
      super();
      this._encoding = null;
    }
    setEncoding(enc) {
      this._encoding = enc;
      return this;
    }
    _push(ab) {
      const b = natives.Buffer.from(ab);
      this.emit('data', this._encoding ? b.toString(this._encoding) : b);
    }
  }

  class ChildProcess extends Emitter {
    constructor() {
      super();
      this.pid = undefined;
      this.exitCode = null;
      this.signalCode = null;
      this.killed = false;
      this.stdin = null;
      this.stdout = null;
      this.stderr = null;
      this._handle = null;
    }
    kill(signal) {
      if (!this._handle) return false;
      const ok = this._handle.kill(signal === undefined ? 'SIGTERM' : signal);
      if (ok) this.killed = true;
      return ok;
    }
  }

  function spawn(file, args, options) {
    const a = spawnArgs(file, args, options);
    const child = new ChildProcess();
    child.spawnfile = file;
    child.spawnargs = [file, ...a.args];
    const modes = a.native.stdio;
    if (modes[1] === 'pipe') child.stdout = new Readable();
    if (modes[2] === 'pipe') child.stderr = new Readable();
    const onEvent = (type, x, y) => {
      if (type === 'stdout') {
        child.stdout._push(x);
      } else if (type === 'stderr') {
        child.stderr._push(x);
      } else if (type === 'exit') {
        child.exitCode = x;
        child.signalCode = y;
        child.emit('exit', x, y);
      } else if (type === 'close') {
        if (child.stdout) child.stdout.emit('end');
        if (child.stderr) child.stderr.emit('end');
        child._handle = null;
        child.emit('close', x, y);
      }
    };
    try {
      child._handle = natives.spawn(file, a.args, a.native, onEvent);
      child.pid = child._handle.pid;
    } catch (e) {
      if (!e.code) throw e;
      const err = spawnError(e.code, 'spawn', file, a.args);
      process.nextTick(() => {
        child.emit('error', err);
        child.emit('close', -2, null);
      });
    }
    return child;
  }

  const execBufferLimit = 1024 * 1024;

  function validateExecString(value, name) {
    if (typeof value !== 'string') {
      throw Object.assign(new TypeError(`The "${name}" argument must be a string`),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (value.includes('\0') || value === '') {
      throw Object.assign(new TypeError(`Invalid "${name}" argument`),
        { code: 'ERR_INVALID_ARG_VALUE' });
    }
  }

  function shellCommand(command, options) {
    const windows = process.platform === 'win32';
    const shell = typeof options.shell === 'string' && options.shell
      ? options.shell : windows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
    validateExecString(shell, 'shell');
    if (windows && /(^|[\\/])cmd(?:\.exe)?$/i.test(shell)) {
      return [shell, ['/d', '/s', '/c', `"${command}"`],
        { ...options, windowsVerbatimArguments: true }];
    }
    return [shell, ['-c', command], options];
  }

  function execLimits(options) {
    const { timeout = 0, maxBuffer = execBufferLimit } = options;
    for (const [name, value] of Object.entries({ timeout, maxBuffer })) {
      const valid = name === 'timeout' ? Number.isSafeInteger(value) : typeof value === 'number';
      if (!valid || !(value >= 0)) {
        throw Object.assign(new RangeError(`Invalid "${name}" option`), { code: 'ERR_OUT_OF_RANGE' });
      }
    }
    return { timeout, maxBuffer };
  }

  function execFile(file, args, options, callback) {
    validateExecString(file, 'file');
    if (!Array.isArray(args)) {
      if (args != null) {
        callback = options ?? callback;
        options = args;
      }
      args = [];
    }
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    return execChild(file, args, options, callback);
  }

  function execChild(file, args, options, callback) {
    if (callback != null && typeof callback !== 'function') {
      throw Object.assign(new TypeError('The "callback" argument must be a function'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    options = options || {};
    const { timeout, maxBuffer } = execLimits(options);
    const encoding = Object.hasOwn(options, 'encoding') ? options.encoding : 'utf8';
    const command = [file, ...args].join(' ');
    const spawnOptions = { ...options, stdio: 'pipe' };
    const child = options.shell ? spawn(...shellCommand(command, spawnOptions))
      : spawn(file, args, spawnOptions);
    let failure;
    let timer;

    function collect(stream, name) {
      const chunks = [];
      let length = 0;
      stream.on('data', chunk => {
        if (failure) return;
        const remaining = maxBuffer - length;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          length += chunk.length;
          return;
        }
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        failure = Object.assign(new RangeError(`${name} maxBuffer length exceeded`),
          { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
        child.kill(options.killSignal);
      });
      return () => {
        const output = natives.Buffer.concat(chunks);
        return encoding && encoding !== 'buffer' ? output.toString(encoding) : output;
      };
    }

    const stdout = collect(child.stdout, 'stdout');
    const stderr = collect(child.stderr, 'stderr');
    child.on('error', error => { failure = error; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (!callback) return;
      const out = stdout();
      const err = stderr();
      if (!failure && (code !== 0 || signal)) {
        failure = Object.assign(new Error(`Command failed: ${command}\n${err}`),
          { code, signal, killed: child.killed });
      }
      if (failure) failure.cmd = command;
      callback(failure || null, out, err);
    });
    if (timeout) {
      timer = setTimeout(() => child.kill(options.killSignal), timeout);
      child.once('exit', () => clearTimeout(timer));
    }
    return child;
  }

  function exec(command, options, callback) {
    validateExecString(command, 'command');
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    return execChild(command, [], { ...options, shell: options?.shell || true }, callback);
  }

  function execSync(command, options = {}) {
    validateExecString(command, 'command');
    options ||= {};
    const result = spawnSync(...shellCommand(command, { ...options, ...execLimits(options) }));
    if (options.stdio === undefined && result.stderr) {
      if (process.stderr) process.stderr.write(result.stderr);
      else natives.writeStderr(result.stderr.toString());
    }
    if (result.error || result.status !== 0) {
      const error = result.error || new Error(`Command failed: ${command}\n${result.stderr ?? ''}`);
      const { error: _error, ...details } = result;
      throw Object.assign(error, details);
    }
    return result.stdout;
  }

  for (const method of [exec, execFile]) {
    method[customPromisify] = (...args) => {
      let child;
      const promise = new Promise((resolve, reject) => {
        child = method(...args, (error, stdout, stderr) => {
          if (error) reject(Object.assign(error, { stdout, stderr }));
          else resolve({ stdout, stderr });
        });
      });
      promise.child = child;
      return promise;
    };
  }

  builtins.child_process = { spawnSync, spawn, exec, execFile, execSync, ChildProcess };
  builtins.events = Emitter;
  Emitter.EventEmitter = Emitter;
  builtins.module.builtinModules.push('child_process', 'events');

  function randomBytes(size, callback) {
    if (typeof size !== 'number') {
      throw Object.assign(new TypeError('The "size" argument must be a number'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (!(size >= 0 && size <= 0x7fffffff)) {
      throw Object.assign(new RangeError('The "size" argument is out of range'),
        { code: 'ERR_OUT_OF_RANGE' });
    }
    if (callback !== undefined) checkCallback(callback);
    const buffer = new ArrayBuffer(Math.trunc(size));
    const randomError = status => {
      const code = natives.errName(status);
      return Object.assign(new Error(`randomBytes ${code}`), { code });
    };
    if (callback === undefined) {
      const status = natives.randomBytes(buffer);
      if (status < 0) throw randomError(status);
      return natives.Buffer.from(buffer);
    }
    const complete = status => {
      if (status < 0) callback(randomError(status));
      else callback(null, natives.Buffer.from(buffer));
    };
    const status = natives.randomBytes(buffer, complete);
    if (status < 0) process.nextTick(complete, status);
  }

  const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
  const typedArrayGetter = key => Object.getOwnPropertyDescriptor(typedArrayPrototype, key).get;
  const arrayType = typedArrayGetter(Symbol.toStringTag);
  const arrayByteLength = typedArrayGetter('byteLength');
  const arrayByteOffset = typedArrayGetter('byteOffset');
  const arrayBuffer = typedArrayGetter('buffer');
  const integerArrays = new Set(['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
    'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array']);

  function randomValuesError(message, name, code) {
    if (typeof globalThis.DOMException === 'function') return new globalThis.DOMException(message, name);
    return Object.assign(new Error(message), { name, code });
  }

  function getRandomValues(array) {
    if (!integerArrays.has(arrayType.call(array))) {
      throw randomValuesError('The data must be an integer typed array', 'TypeMismatchError', 17);
    }
    const length = arrayByteLength.call(array);
    if (length > 65536) {
      throw randomValuesError('The requested length exceeds 65,536 bytes', 'QuotaExceededError', 22);
    }
    if (length) {
      new Uint8Array(arrayBuffer.call(array), arrayByteOffset.call(array), length).set(randomBytes(length));
    }
    return array;
  }

  let hashAlgorithms;
  function createHash(algorithm) {
    if (typeof algorithm !== 'string')
      throw Object.assign(TypeError('Expected a hash algorithm name'), {code: 'ERR_INVALID_ARG_TYPE'});
    hashAlgorithms ??= natives.compile(natives.hashSource, 'jxnode:noble-hashes');
    const key = algorithm.toLowerCase().replace(/^sha-(1|256)$/, 'sha$1');
    if (!Object.hasOwn(hashAlgorithms, key)) throw Error('Unsupported hash algorithm: ' + algorithm);
    const state = hashAlgorithms[key].create();
    let result, outputEncoding, ended = false, consumed = false, digested = false;
    const finalized = () => Object.assign(Error('Digest already called'), {code: 'ERR_CRYPTO_HASH_FINALIZED'});
    function finish() { return result ??= Buffer.from(state.digest()); }
    return {
      update(data, encoding) {
        if (result) throw finalized();
        if (typeof data === 'string') state.update(Buffer.from(data, encoding));
        else if (ArrayBuffer.isView(data)) state.update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        else throw Object.assign(TypeError('Expected a string or ArrayBuffer view'), {code: 'ERR_INVALID_ARG_TYPE'});
        return this;
      },
      digest(encoding) {
        if (digested) throw finalized();
        digested = true;
        return encoding ? finish().toString(encoding) : Buffer.from(finish());
      },
      setEncoding(encoding) {
        if (!Buffer.isEncoding(encoding)) throw TypeError('Unknown encoding: ' + encoding);
        outputEncoding = encoding;
        return this;
      },
      write(data, encoding) {
        if (ended) throw Object.assign(Error('write after end'), {code: 'ERR_STREAM_WRITE_AFTER_END'});
        this.update(data, encoding);
        return true;
      },
      end(data, encoding) {
        if (data !== undefined && data !== null) this.write(data, encoding);
        finish();
        ended = true;
        return this;
      },
      read() {
        if (!ended || consumed) return null;
        consumed = true;
        return outputEncoding ? result.toString(outputEncoding) : Buffer.from(result);
      },
    };
  }
  function hash(algorithm, data, outputEncoding = 'hex') {
    const digest = createHash(algorithm).update(data);
    if (typeof outputEncoding !== 'string') {
      throw Object.assign(new TypeError('The "outputEncoding" argument must be a string'),
        {code: 'ERR_INVALID_ARG_TYPE'});
    }
    const encoding = outputEncoding.toLowerCase();
    if (encoding === 'buffer') return digest.digest();
    if (encoding !== '' && !Buffer.isEncoding(encoding)) {
      throw Object.assign(new TypeError(`Invalid output encoding: ${outputEncoding}`),
        {code: 'ERR_INVALID_ARG_VALUE'});
    }
    return digest.digest(encoding || 'utf8');
  }
  builtins.crypto = { randomBytes, getRandomValues, createHash, hash };
  builtins.module.builtinModules.push('crypto');

  function fileStreamPath(path) {
    if (path && typeof path.href === 'string') path = builtins.url.fileURLToPath(path);
    if (typeof path === 'string' || path instanceof Uint8Array) {
      if (path.includes(typeof path === 'string' ? '\0' : 0))
        throw Object.assign(TypeError('File path contains a null byte'), {code: 'ERR_INVALID_ARG_VALUE'});
      return typeof path === 'string' ? path : path.buffer.slice(path.byteOffset, path.byteOffset + path.byteLength);
    } else throw Object.assign(TypeError('Expected a file path'), {code: 'ERR_INVALID_ARG_TYPE'});
  }
  function fsOperation(path, syscall, start) {
    return new Promise((resolve, reject) => {
      function done(status, bytes) {
        if (status >= 0) { resolve(bytes ?? status); return; }
        const code = natives.errName(status);
        reject(Object.assign(Error(code + ': ' + syscall + ' ' + path), {code, errno: status, path, syscall}));
      }
      const status = start(done);
      if (status < 0) done(status);
    });
  }
  async function readFile(path, options) {
    const filename = fileStreamPath(path);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    if (encoding && !Buffer.isEncoding(encoding)) throw TypeError('Unknown encoding: ' + encoding);
    if (options?.flag !== undefined && options.flag !== 'r')
      throw TypeError('readFile supports the read-only flag');
    const fd = await fsOperation(path, 'open', cb => natives.openFd(filename, 0, 0, cb));
    try {
      const chunks = [];
      let bytes;
      while ((bytes = await fsOperation(path, 'read', cb => natives.readChunk(fd, cb))) !== 0)
        chunks.push(Buffer.from(bytes));
      const buffer = Buffer.concat(chunks);
      return encoding ? buffer.toString(encoding) : buffer;
    } finally {
      await fsOperation(path, 'close', cb => natives.closeFd(fd, cb));
    }
  }
  function fileStream(path, options, writable) {
    const filename = fileStreamPath(path);
    options = typeof options === 'string' ? {encoding: options} : options ?? {};
    const supported = ['highWaterMark', 'encoding', 'mode', 'flags'];
    if (Object.keys(options).some(key => !supported.includes(key)) ||
        (options.flags !== undefined && options.flags !== (writable ? 'w' : 'r')))
      throw Object.assign(Error('Unsupported file stream options'), {code: 'ERR_NOT_IMPLEMENTED'});
    let fd, pending;
    const hooks = {
      highWaterMark: options.highWaterMark ?? 65536,
      construct(done) {
        fsOperation(path, 'open', cb => natives.openFd(filename,
          writable ? natives.writeOpenFlags : 0, options.mode ?? 0o666, cb))
          .then(value => { fd = value; done(); }, done);
      },
      destroy(error, done) {
        // A concurrent destroy must wait for the in-flight operation before recycling its fd.
        const close = () => fd === undefined ? undefined : fsOperation(path, 'close', cb => natives.closeFd(fd, cb));
        Promise.resolve(pending).then(close, close).then(() => done(error), err => done(error || err));
      },
    };
    if (!writable) return new builtins.stream.Readable({
      ...hooks, encoding: options.encoding,
      read(size) {
        pending = fsOperation(path, 'read', cb => natives.readChunk(fd, cb, Math.max(1, Math.min(size, 65536))));
        pending.then(bytes => { if (!this.destroyed) this.push(bytes === 0 ? null : Buffer.from(bytes)); },
          err => this.destroy(err));
      },
    });
    return new builtins.stream.Writable({
      ...hooks, defaultEncoding: options.encoding ?? 'utf8',
      write(bytes, encoding, done) {
        const write = async () => {
          let offset = 0;
          while (offset < bytes.length) {
            const count = await fsOperation(path, 'write', cb => natives.writeChunk(fd, bytes.buffer,
              bytes.byteOffset + offset, Math.min(65536, bytes.length - offset), cb));
            if (!count) throw Error('File write made no progress');
            offset += count;
          }
        };
        pending = write();
        pending.then(() => done(), done);
      },
    });
  }
  Module.registerBuiltin('fs', {
    createReadStream: (path, options) => fileStream(path, options, false),
    createWriteStream: (path, options) => fileStream(path, options, true),
    get promises() { return builtins['fs/promises']; },
  });
  Module.registerBuiltin('fs/promises', {readFile});

  if (natives.httpGet || natives.httpListen) {
    const STATUS_CODES = {
      100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
      200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
      204: 'No Content', 205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status',
      208: 'Already Reported', 226: 'IM Used',
      300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other',
      304: 'Not Modified', 305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
      400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden',
      404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable',
      407: 'Proxy Authentication Required', 408: 'Request Timeout', 409: 'Conflict',
      410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Payload Too Large',
      414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable',
      417: 'Expectation Failed', 418: "I'm a Teapot", 421: 'Misdirected Request',
      422: 'Unprocessable Entity', 423: 'Locked', 424: 'Failed Dependency', 425: 'Too Early',
      426: 'Upgrade Required', 428: 'Precondition Required', 429: 'Too Many Requests',
      431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons',
      500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
      503: 'Service Unavailable', 504: 'Gateway Timeout', 505: 'HTTP Version Not Supported',
      506: 'Variant Also Negotiates', 507: 'Insufficient Storage', 508: 'Loop Detected',
      509: 'Bandwidth Limit Exceeded', 510: 'Not Extended', 511: 'Network Authentication Required',
    };
    function unavailableServer() {
      throw Object.assign(new Error('Server support unavailable in this build'), {code: 'ERR_NOT_IMPLEMENTED'});
    }
    function createServer(listener) {
      if (!natives.httpListen) return unavailableServer();
      const server = new Emitter();
      let handle = null, address = null;
      if (listener !== undefined) { checkCallback(listener); server.on('request', listener); }
      function request(raw, send) {
        const lines = Buffer.from(raw).toString('latin1').split('\r\n');
        const [method, url, protocol] = lines.shift().split(' ');
        const headers = Object.create(null);
        for (const line of lines) {
          if (!line) break;
          const colon = line.indexOf(':');
          const name = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim();
          headers[name] = headers[name] === undefined ? value : headers[name] + ', ' + value;
        }
        const fields = Object.create(null);
        let committedStatus;
        const response = {
          statusCode: 200, headersSent: false, writableEnded: false,
          writeHead(status, headers = {}) {
            if (this.headersSent) throw Error('Response headers already written');
            if (!Number.isInteger(status) || status < 200 || status > 999) throw RangeError('Invalid HTTP status');
            for (const [key, value] of Object.entries(headers)) {
              if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(key)) throw TypeError('Invalid HTTP header name');
              const text = String(value);
              if (/[^\t\x20-\x7e\x80-\xff]/.test(text)) throw TypeError('Invalid HTTP header value');
              const name = key.toLowerCase();
              if (name === 'transfer-encoding') throw Error('Transfer-Encoding is unsupported');
              fields[name] = text;
            }
            committedStatus = this.statusCode = status;
            this.headersSent = true;
            return this;
          },
          end(data = '') {
            if (this.writableEnded) return this;
            if (!this.headersSent) this.writeHead(this.statusCode);
            const body = Buffer.from(data);
            const noContent = committedStatus === 204 || committedStatus === 304;
            if (noContent) delete fields['content-length'];
            else if (method !== 'HEAD' || fields['content-length'] === undefined)
              fields['content-length'] = String(body.length);
            fields.connection = 'close';
            let head = 'HTTP/1.1 ' + committedStatus + ' ' + (STATUS_CODES[committedStatus] || 'unknown') + '\r\n';
            for (const [key, value] of Object.entries(fields)) head += key + ': ' + value + '\r\n';
            const prefix = Buffer.from(head + '\r\n', 'latin1');
            const bytes = method === 'HEAD' || noContent ? prefix : Buffer.concat([prefix, body]);
            this.writableEnded = true;
            send(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
            return this;
          },
        };
        server.emit('request', {method, url, headers, httpVersion: protocol.slice(5)}, response);
      }
      server.listen = (port, host = '::', callback) => {
        if (handle) throw Error('Server already listening');
        if (typeof host === 'function') { callback = host; host = '::'; }
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw RangeError('Invalid port');
        if (callback !== undefined) checkCallback(callback);
        const result = natives.httpListen(port, host, request, () => {
          handle = null;
          server.emit('close');
        });
        if (typeof result === 'number') {
          const code = natives.errName(result);
          process.nextTick(() => server.emit('error', Object.assign(Error('listen ' + code), {code})));
        } else {
          handle = result;
          address = {address: host, family: host.includes(':') ? 'IPv6' : 'IPv4', port: handle.port};
          if (callback) server.once('listening', callback);
          process.nextTick(() => { if (address) server.emit('listening'); });
        }
        return server;
      };
      server.address = () => address && {...address};
      server.close = callback => {
        if (!handle) {
          if (callback) process.nextTick(callback, Object.assign(Error('Server is not running'), {code: 'ERR_SERVER_NOT_RUNNING'}));
          return server;
        }
        if (callback) server.once('close', callback);
        address = null;
        handle.close();
        return server;
      };
      return server;
    }
    function get(secure, input, options, callback) {
      if (typeof options === 'function') { callback = options; options = undefined; }
      if (callback !== undefined) checkCallback(callback);
      const url = typeof input === 'string' ? input : input?.href;
      const scheme = secure ? 'https:' : 'http:';
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || /[\0\r\n]/.test(url))
        throw Object.assign(new TypeError('Expected an absolute ' + scheme.slice(0, -1).toUpperCase() + ' URL'),
                            {code: 'ERR_INVALID_URL'});
      if (!url.toLowerCase().startsWith(scheme))
        throw Object.assign(new TypeError('Expected protocol ' + scheme), {code: 'ERR_INVALID_PROTOCOL'});
      if (options?.method && String(options.method).toUpperCase() !== 'GET')
        throw Object.assign(new Error('Only the GET method is supported'), {code: 'ERR_NOT_IMPLEMENTED'});
      const headers = [];
      for (const [name, value] of Object.entries(options?.headers ?? {})) {
        if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name))
          throw Object.assign(new TypeError('Invalid HTTP header name: ' + name),
                              {code: 'ERR_INVALID_HTTP_TOKEN'});
        for (const field of Array.isArray(value) ? value : [value]) {
          const text = String(field);
          if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(text))
            throw Object.assign(new TypeError('Invalid HTTP header value for ' + name),
                                {code: 'ERR_INVALID_CHAR'});
          headers.push(text === '' ? name + ';' : name + ': ' + text);
        }
      }
      const request = new Emitter();
      request.end = () => request;
      if (callback) request.once('response', callback);
      function completed(message, status, headerBytes, bodyBytes) {
        if (message !== null) {
          request.emit('error', Object.assign(new Error(message), {code: status}));
          request.emit('close');
          return;
        }
        const blocks = Buffer.from(headerBytes).toString('latin1').split('\r\n\r\n');
        const lines = (blocks.findLast(block => block.startsWith('HTTP/')) ?? '').split('\r\n');
        const statusLine = /^HTTP\/(\S+)\s+\d+(?:\s+(.*))?$/.exec(lines.shift());
        const response = Object.assign(new Emitter(), {
          statusCode: status,
          statusMessage: statusLine?.[2] ?? '',
          httpVersion: statusLine?.[1],
          headers: Object.create(null),
          rawHeaders: [],
        });
        for (const line of lines) {
          const colon = line.indexOf(':');
          if (colon < 1) continue;
          const field = line.slice(0, colon);
          const value = line.slice(colon + 1).trim();
          const name = field.toLowerCase();
          response.rawHeaders.push(field, value);
          if (name === 'set-cookie') (response.headers[name] ??= []).push(value);
          else if (name in response.headers) response.headers[name] += ', ' + value;
          else response.headers[name] = value;
        }
        let encoding;
        response.setEncoding = value => { encoding = value; return response; };
        response.resume = () => response;
        request.emit('response', response);
        const body = Buffer.from(bodyBytes);
        if (body.length) response.emit('data', encoding ? body.toString(encoding) : body);
        response.emit('end');
        response.emit('close');
        request.emit('close');
      }
      const status = natives.httpGet(url, headers, secure, completed);
      if (status < 0) process.nextTick(completed, 'Could not queue HTTP request', natives.errName(status));
      return request;
    }
    builtins.http = {STATUS_CODES, createServer};
    if (natives.httpGet) builtins.http.get = get.bind(undefined, false);
    builtins.module.builtinModules.push('http');
    if (natives.httpTLS) {
      builtins.https = {get: get.bind(undefined, true), createServer: unavailableServer};
      builtins.module.builtinModules.push('https');
    }
  }

  Module.registerBuiltin('assert', getHostAssert());

  // Direct script execution: serialize top-level tests and observe returned promises.
  let testTail = Promise.resolve();
  const pendingTests = new Map();
  let testCount = 0, passedTests = 0, failedTests = 0;
  function reportTestFailure(number, name, reason) {
    failedTests++;
    process.exitCode = 1;
    console.log('not ok ' + number + ' - ' + name);
    const detail = reason instanceof Error
      ? String(reason) + (reason.code ? ' [' + reason.code + ']' : '') + '\n' + (reason.stack || '')
      : String(reason);
    for (const line of detail.split(/\r?\n/)) console.log('# ' + line);
  }
  function test(name, fn) {
    if (typeof name === 'function' && fn === undefined) {
      fn = name;
      name = fn.name || '<anonymous>';
    }
    if (typeof name !== 'string') throw TypeError('Expected a test name');
    checkCallback(fn);
    const label = name.replace(/[\r\n]/g, ' ').replace(/#/g, '\\#');
    const number = ++testCount;
    if (number === 1) {
      console.log('TAP version 13');
      process.once('exit', () => {
        for (const [id, title] of pendingTests)
          reportTestFailure(id, title, 'Test did not complete before process exit');
        console.log('1..' + testCount);
        console.log('# tests ' + testCount);
        console.log('# pass ' + passedTests);
        console.log('# fail ' + failedTests);
      });
    }
    pendingTests.set(number, label);
    testTail = testTail.then(async () => {
      try {
        await fn();
        passedTests++;
        console.log('ok ' + number + ' - ' + label);
      } catch (error) {
        reportTestFailure(number, label, error);
      } finally {
        pendingTests.delete(number);
      }
    });
    return testTail;
  }
  test.test = test;
  Module.registerBuiltin('node:test', test);

  let desktopInstalled = false;
  Module.enableDesktopCompatibility = () => {
    if (desktopInstalled) return;
    natives.platformInstaller()(builtins, natives, process);
    desktopInstalled = true;
  };

  // -r / --require (command line, NODE_OPTIONS): loaded before the main
  // module, relative to the current directory.
  function runPreloads() {
    const req = makeRequire(new Module(resolvePath(natives.cwd(), '[preload]'), null));
    for (const p of natives.preloads) req(p.startsWith('.') ? resolvePath(natives.cwd(), p) : p);
  }

  function runMain(path) {
    runPreloads();
    const real = tryFile(resolvePath(natives.cwd(), path));
    if (!real) throw notFound(path, null);
    if (isESModule(real)) return import(real);
    mainModule = new Module(real, null);
    mainModule.id = '.';
    cache[real] = mainModule;
    compileAndRun(mainModule, natives.readFile(real));
    mainModule.loaded = true;
  }

  // -e / --eval: the code runs as a module of the current directory, with
  // process.argv = [execPath, args...] (no script).
  function runEval(code) {
    runPreloads();
    const filename = resolvePath(natives.cwd(), '[eval]');
    mainModule = new Module(filename, null);
    mainModule.id = '[eval]';
    compileAndRun(mainModule, code);
    mainModule.loaded = true;
  }

  function emitBeforeExit() {
    process.emit('beforeExit', process.exitCode | 0);
  }

  return {
    runMain, runEval, emitExit, emitBeforeExit, runDueTimer, immediateCount,
    runImmediate, fatalException, unhandledRejection, resolveESModule, isESModule,
    loadESModuleBridge, commonJSExportNames, moduleURL: path => builtins.url.pathToFileURL(path).href,
  };
})
