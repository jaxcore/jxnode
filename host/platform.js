import * as os from 'jx:os';
import * as binary from 'jx:bjson';
import * as std from 'jx:std';
import {createPath} from 'jx:path';

export function install(builtins, natives, process) {
  const path = createPath(process);
  const register = builtins.module.registerBuiltin.bind(builtins.module);
  function outputStream(fd, stream) {
    return {
      fd, bufferSize: 0, isTTY: os.isatty(fd),
      write(data, encoding, callback) {
        if (typeof encoding === 'function') callback = encoding;
        if (ArrayBuffer.isView(data)) stream.write(data.buffer, data.byteOffset, data.byteLength);
        else stream.puts(String(data));
        stream.flush();
        if (callback) process.nextTick(callback);
        return true;
      },
    };
  }
  process.stdout = outputStream(1, std.out);
  process.stderr = outputStream(2, std.err);
  class Console {
    constructor(stdout, stderr = stdout) {
      this._stdout = stdout;
      this._stderr = stderr;
    }
    log(...args) { this._stdout.write(args.map(String).join(' ') + '\n'); }
    info(...args) { this.log(...args); }
    error(...args) { this._stderr.write(args.map(String).join(' ') + '\n'); }
    warn(...args) { this.error(...args); }
  }
  register('console', Object.assign(console, {Console}));
  register('os', {
    endianness: () => new Uint8Array(Uint16Array.of(1).buffer)[0] ? 'LE' : 'BE',
    EOL: process.platform === 'win32' ? '\r\n' : '\n',
    platform: () => process.platform,
    tmpdir: () => process.env.TMPDIR || process.env.TEMP || process.env.TMP || '/tmp',
    homedir: () => process.env.HOME || process.env.USERPROFILE,
  });
  builtins.util.deprecate = (fn, message) => {
    let warned = false;
    return function (...args) {
      if (!warned && !process.noDeprecation) { warned = true; console.warn(message); }
      return fn.apply(this, args);
    };
  };
  let marks = [];
  performance.mark = (name) => {
    const entry = {name, startTime: performance.now(), duration: 0, entryType: 'mark'};
    marks.push(entry);
    return entry;
  };
  performance.clearMarks = name => { marks = name === undefined ? [] : marks.filter(entry => entry.name !== name); };
  performance.getEntriesByName = name => marks.filter(entry => entry.name === name);
  register('perf_hooks', {performance});
  // Some packages import optional backends eagerly (e.g. Watchman's socket).
  function unavailable(feature) {
    return function () {
      const error = new Error(feature + ' is unavailable in the Jaxcore JS host');
      error.code = 'ERR_NOT_IMPLEMENTED';
      throw error;
    };
  }
  // These bytes are specific to Jaxcore JS. A separate cache directory
  // keeps engine-specific serialized data apart from Node's V8 caches.
  register('v8', {
    serialize: value => Buffer.from(binary.write(value, binary.WRITE_OBJ_REFERENCE)),
    deserialize: bytes => binary.read(bytes.buffer, bytes.byteOffset, bytes.byteLength, binary.READ_OBJ_REFERENCE),
  });
  // QuickJS supplies frame locations and function names. Source map
  // formatters also query optional V8 frame metadata.
  function installCallSites() {
    const previous = Error.prepareStackTrace;
    try {
      Error.prepareStackTrace = (_, frames) => frames;
      const frame = new Error().stack[0];
      const proto = Object.getPrototypeOf(frame);
      Object.assign(proto, {
        toString() {
          if (this.isNative()) return (this.getFunctionName() || '<anonymous>') + ' (native)';
          const location = this.getFileName() + ':' + this.getLineNumber() + ':' + this.getColumnNumber();
          return this.getFunctionName() ? this.getFunctionName() + ' (' + location + ')' : location;
        },
        getScriptNameOrSourceURL: proto.getFileName,
        isEval() { return this.getFileName() === '<eval>'; },
        getEvalOrigin() { return undefined; },
        isConstructor() { return false; },
        isToplevel() { return true; },
        getTypeName() { return null; },
        getMethodName() { return null; },
      });
    } finally { Error.prepareStackTrace = previous; }
  }
  installCallSites();
  const contexts = new WeakMap();
  Object.assign(builtins.vm, {
    createContext(sandbox = {}) {
      if (contexts.has(sandbox)) return sandbox;
      const evaluate = natives.realmEvaluator();
      evaluate('(' + installCallSites.toString() + ')()', 'jx:call-sites');
      const global = evaluate('globalThis', 'evalmachine.<anonymous>');
      Object.setPrototypeOf(global, sandbox);
      contexts.set(sandbox, evaluate);
      return sandbox;
    },
    isContext: sandbox => contexts.has(sandbox),
    runInContext(code, sandbox, options = {}) {
      const evaluate = contexts.get(sandbox);
      if (!evaluate) throw new TypeError('Expected a contextified sandbox');
      return evaluate(code, options.filename || 'evalmachine.<anonymous>');
    },
    compileFunction(code, params = [], options = {}) {
      const evaluate = options.parsingContext ? contexts.get(options.parsingContext) : natives.compile;
      if (!evaluate) throw new TypeError('Expected a contextified sandbox');
      return evaluate('(function (' + params.join(',') + ') {' + code + '\n})', options.filename || '');
    },
  });
  register('worker_threads', {isMainThread: true, threadId: 0, parentPort: null, workerData: null, Worker: unavailable('Worker')});
  register('net', {connect: unavailable('net.connect'), createConnection: unavailable('net.createConnection')});
  register('tty', {isatty: os.isatty});
  register('process', process);
  register('path', path);
  register('path/posix', path.posix);
  register('path/win32', path.win32);
  function stat(fn, filename, options) {
    const [result, errno] = fn(filename);
    if (errno) {
      if (options?.throwIfNoEntry === false && Math.abs(errno) === 2) return undefined;
      throw fileError(errno, filename);
    }
    for (const [method, mask] of Object.entries({
      isFile: os.S_IFREG, isDirectory: os.S_IFDIR, isSymbolicLink: os.S_IFLNK,
      isSocket: os.S_IFSOCK, isFIFO: os.S_IFIFO, isBlockDevice: os.S_IFBLK,
      isCharacterDevice: os.S_IFCHR,
    })) result[method] = () => (result.mode & os.S_IFMT) === mask;
    for (const name of ['mtime', 'ctime', 'atime']) {
      result[name + 'Ms'] = result[name];
      result[name] = new Date(result[name]);
    }
    return result;
  }
  function fileError(errno, filename) {
    const err = new Error(std.strerror(Math.abs(errno)) + ': ' + filename);
    err.code = natives.errName(-Math.abs(errno));
    err.path = filename;
    return err;
  }
  const fs = {
    mkdirSync(p, options = {}) {
      const mode = typeof options === 'number' ? options : (options.mode ?? 0o777);
      const err = os.mkdir(p, mode);
      if (!err) return options.recursive ? p : undefined;
      if (options.recursive) {
        if (natives.stat(p) === 2) return undefined;
        const parent = path.dirname(p);
        if (parent !== p && Math.abs(err) === 2) {
          const first = fs.mkdirSync(parent, options);
          const created = fs.mkdirSync(p, options);
          return first || created;
        }
      }
      throw fileError(err, p);
    },
    readdirSync(p, options) {
      const [entries, err] = os.readdir(p);
      if (err) throw fileError(err, p);
      const names = entries.filter(name => name !== '.' && name !== '..').sort();
      if (!options?.withFileTypes) return names;
      return names.map(name => Object.assign(fs.lstatSync(path.join(p, name)), {name, parentPath: p}));
    },
    writeFileSync(p, data, options) {
      const encoding = typeof options === 'string' ? options : options?.encoding;
      const bytes = Buffer.from(data, encoding);
      const file = std.open(p, 'wb');
      if (!file) throw new Error('Cannot open for writing: ' + p);
      try {
        if (file.write(bytes.buffer, bytes.byteOffset, bytes.byteLength) !== bytes.byteLength) {
          throw new Error('Short write: ' + p);
        }
      } finally { file.close(); }
    },
    accessSync: (p, mode = 0) => natives.access(p, mode),
    statSync: (p, opts) => stat(os.stat, p, opts),
    lstatSync: (p, opts) => stat(os.lstat || os.stat, p, opts),
    realpathSync(p) {
      const [value, err] = os.realpath(p);
      if (err) throw fileError(err, p);
      return value;
    },
    existsSync: p => natives.stat(p) !== 0,
    readFileSync(p, options) {
      const bytes = std.loadFile(p, {binary: true});
      if (bytes === null) {
        fs.statSync(p);
        throw new Error('Cannot read ' + p);
      }
      const buf = Buffer.from(bytes);
      const encoding = typeof options === 'string' ? options : options?.encoding;
      return encoding ? buf.toString(encoding) : buf;
    },
  };
  fs.realpathSync.native = fs.realpathSync;
  for (const key of ['access', 'stat', 'lstat', 'realpath', 'readFile', 'mkdir', 'readdir', 'writeFile']) {
    fs[key] = (...args) => {
      const cb = args.pop();
      process.nextTick(() => {
        let value;
        try { value = fs[key + 'Sync'](...args); }
        catch (e) { cb(e); return; }
        cb(null, value);
      });
    };
  }
  fs.constants = {F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1};
  for (const key of Object.keys(os)) {
    if (/^(O_|S_I)/.test(key)) fs.constants[key] = os[key];
  }
  register('constants', fs.constants);
  register('fs', fs);
}
