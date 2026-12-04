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
  if (natives.watchStdin) register('jxnode:stdin', {watchReadable: natives.watchStdin});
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
  function systemError(errno, syscall) {
    const code = natives.errName(errno);
    return Object.assign(new Error(`${code}: ${syscall}`), { code, errno, syscall });
  }
  register('os', {
    arch: () => natives.arch,
    endianness: () => new Uint8Array(Uint16Array.of(1).buffer)[0] ? 'LE' : 'BE',
    EOL: process.platform === 'win32' ? '\r\n' : '\n',
    platform: () => process.platform,
    tmpdir: () => process.env.TMPDIR || process.env.TEMP || process.env.TMP || '/tmp',
    homedir: () => process.env.HOME || process.env.USERPROFILE,
    hostname() {
      const result = natives.hostname();
      if (typeof result === 'number') throw systemError(result, 'gethostname');
      return result;
    },
    type() {
      if (typeof natives.osType === 'number') throw systemError(natives.osType, 'uname');
      return natives.osType;
    },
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
  register('readline', {
    cursorTo(stream, x, y, callback) {
      if (typeof y === 'function') { callback = y; y = undefined; }
      return stream.write(y === undefined ? `\x1b[${x + 1}G` :
                          `\x1b[${y + 1};${x + 1}H`, callback);
    },
    clearScreenDown: (stream, callback) => stream.write('\x1b[0J', callback),
    createInterface: unavailable('readline.createInterface'),
  });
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
  const portConstructor = Symbol();
  class MessagePort extends builtins.events {
    #peer;
    #queue = [];
    #started = false;
    #closed = false;
    #peerEnded = false;
    #delivery;
    #keepAlive;
    #onmessage = null;

    constructor(token) {
      super();
      if (token !== portConstructor) {
        throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
      }
    }

    static pair() {
      const port1 = new MessagePort(portConstructor);
      const port2 = new MessagePort(portConstructor);
      port1.#peer = port2;
      port2.#peer = port1;
      return { port1, port2 };
    }

    get onmessage() { return this.#onmessage; }
    set onmessage(handler) {
      const hadHandler = this.#hasMessageHandler();
      this.#onmessage = typeof handler === 'function' ? handler : null;
      this.#updateMessageHandler(hadHandler);
    }

    on(event, listener) {
      const hadHandler = this.#hasMessageHandler();
      super.on(event, listener);
      if (event === 'message') this.#updateMessageHandler(hadHandler);
      return this;
    }
    addListener(event, listener) { return this.on(event, listener); }
    removeListener(event, listener) {
      const hadHandler = this.#hasMessageHandler();
      super.removeListener(event, listener);
      if (event === 'message') this.#updateMessageHandler(hadHandler);
      return this;
    }
    off(event, listener) { return this.removeListener(event, listener); }
    removeAllListeners(event) {
      const hadHandler = this.#hasMessageHandler();
      if (event === undefined) this._events = Object.create(null);
      else delete this._events[event];
      this.#updateMessageHandler(hadHandler);
      return this;
    }

    #hasMessageHandler() { return Boolean(this.#onmessage || this._events.message?.length); }
    #updateMessageHandler(hadHandler) {
      const hasHandler = this.#hasMessageHandler();
      if (hasHandler && !hadHandler) {
        this.ref();
        this.start();
      } else if (!hasHandler && hadHandler) {
        this.unref();
      }
    }

    start() {
      this.#started = true;
      this.#schedule();
    }
    postMessage(value, transferList = []) {
      if (!this.#peer) return;
      if (!Array.isArray(transferList)) throw new TypeError('Expected a transfer list array');
      if (transferList.length) throw new TypeError('MessagePort transfers are unavailable in jxnode');
      let clone;
      try {
        const bytes = binary.write(value, binary.WRITE_OBJ_REFERENCE);
        clone = binary.read(bytes, 0, bytes.byteLength, binary.READ_OBJ_REFERENCE);
      } catch (error) {
        const failure = new Error(error.message);
        failure.name = 'DataCloneError';
        throw failure;
      }
      this.#peer.#queue.push(clone);
      this.#peer.#schedule();
    }
    #schedule() {
      if (this.#closed || this.#delivery) return;
      if (!this.#peerEnded && (!this.#started || !this.#queue.length)) return;
      this.#delivery = setImmediate(() => {
        this.#delivery = undefined;
        if (!this.#started || !this.#queue.length) {
          this.#close();
          return;
        }
        const value = this.#queue.shift();
        this.#onmessage?.({ data: value, target: this });
        this.emit('message', value);
        this.#schedule();
      });
      if (!this.hasRef() && !this.#peerEnded) this.#delivery.unref();
    }
    hasRef() { return this.#keepAlive !== undefined; }
    ref() {
      // A referenced port keeps the host alive while it waits for a peer.
      if (!this.#closed && !this.#keepAlive) this.#keepAlive = setInterval(() => {}, 0x7fffffff);
      this.#delivery?.ref();
      return this;
    }
    unref() {
      clearInterval(this.#keepAlive);
      this.#keepAlive = undefined;
      if (!this.#peerEnded) this.#delivery?.unref();
      return this;
    }
    close(callback) {
      if (callback) this.once('close', callback);
      if (this.#closed) return;
      const peer = this.#peer;
      this.#close();
      if (peer) {
        peer.#peer = undefined;
        peer.#peerEnded = true;
        peer.#delivery?.ref();
        peer.#schedule();
      }
    }
    #close() {
      this.#closed = true;
      this.#peer = undefined;
      this.#queue.length = 0;
      this.unref();
      clearImmediate(this.#delivery);
      this.#delivery = undefined;
      setImmediate(() => this.emit('close'));
    }
  }
  class MessageChannel {
    constructor() { Object.assign(this, MessagePort.pair()); }
  }
  register('worker_threads', {
    isMainThread: true, threadId: 0, parentPort: null, workerData: null,
    MessageChannel, MessagePort, Worker: builtins.worker_threads?.Worker ?? unavailable('Worker'),
  });
  register('net', {connect: unavailable('net.connect'), createConnection: unavailable('net.createConnection')});
  // Vite imports its HTTPS development proxy even for production builds.
  register('http2', {
    connect: unavailable('http2.connect'),
    createServer: unavailable('http2.createServer'),
    createSecureServer: unavailable('http2.createSecureServer'),
  });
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
  function filePath(value) {
    const URL = builtins.url.URL;
    if (URL ? value instanceof URL : value && typeof value.href === 'string')
      value = builtins.url.fileURLToPath(value);
    if (typeof value === 'string' && value.includes('\0'))
      throw Object.assign(new TypeError('File path contains a null byte'), {code: 'ERR_INVALID_ARG_VALUE'});
    return value;
  }
  const writeFlags = os.O_CREAT | os.O_TRUNC;
  const appendFlags = os.O_CREAT | os.O_APPEND;
  const openFlags = new Map([
    ['r', os.O_RDONLY], ['r+', os.O_RDWR],
    ['rs', os.O_RDONLY | natives.syncOpenFlag], ['sr', os.O_RDONLY | natives.syncOpenFlag],
    ['rs+', os.O_RDWR | natives.syncOpenFlag], ['sr+', os.O_RDWR | natives.syncOpenFlag],
    ['w', os.O_WRONLY | writeFlags], ['w+', os.O_RDWR | writeFlags],
    ['wx', os.O_WRONLY | writeFlags | os.O_EXCL], ['xw', os.O_WRONLY | writeFlags | os.O_EXCL],
    ['wx+', os.O_RDWR | writeFlags | os.O_EXCL], ['xw+', os.O_RDWR | writeFlags | os.O_EXCL],
    ['a', os.O_WRONLY | appendFlags], ['a+', os.O_RDWR | appendFlags],
    ['ax', os.O_WRONLY | appendFlags | os.O_EXCL], ['xa', os.O_WRONLY | appendFlags | os.O_EXCL],
    ['ax+', os.O_RDWR | appendFlags | os.O_EXCL], ['xa+', os.O_RDWR | appendFlags | os.O_EXCL],
    ['as', os.O_WRONLY | appendFlags | natives.syncOpenFlag], ['sa', os.O_WRONLY | appendFlags | natives.syncOpenFlag],
    ['as+', os.O_RDWR | appendFlags | natives.syncOpenFlag], ['sa+', os.O_RDWR | appendFlags | natives.syncOpenFlag],
  ]);
  function validateInteger(value, name, min, max) {
    if (typeof value !== 'number') {
      throw Object.assign(new TypeError(`The "${name}" argument must be a number`),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (!Number.isInteger(value) || value < min || value > max) {
      throw Object.assign(new RangeError(`The "${name}" argument is out of range`),
        { code: 'ERR_OUT_OF_RANGE' });
    }
  }
  function nativePath(p) {
    if (p instanceof Uint8Array) {
      if (p.includes(0)) throw Object.assign(new TypeError('File path contains a null byte'),
        { code: 'ERR_INVALID_ARG_VALUE' });
      return p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength);
    }
    if (typeof p !== 'string') {
      throw Object.assign(new TypeError('The "path" argument must be a string, Buffer, or file URL'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    return p;
  }
  function openArguments(p, flags, mode) {
    p = filePath(p);
    const filename = nativePath(p);
    flags ??= 'r';
    const bits = typeof flags === 'string' ? openFlags.get(flags) : flags;
    if (typeof bits !== 'number') {
      throw Object.assign(new TypeError('Invalid file open flags'), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    if ((bits | 0) !== bits) {
      throw Object.assign(new RangeError('File open flags are out of range'), { code: 'ERR_OUT_OF_RANGE' });
    }
    mode ??= 0o666;
    const permissions = typeof mode === 'string' && /^[0-7]+$/.test(mode) ? parseInt(mode, 8) : mode;
    if (typeof permissions !== 'number') {
      throw Object.assign(new TypeError('Invalid file mode'),
        { code: typeof mode === 'string' ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE' });
    }
    if (!Number.isInteger(permissions) || permissions < 0 || permissions > 0xffffffff) {
      throw Object.assign(new RangeError('File mode is out of range'), { code: 'ERR_OUT_OF_RANGE' });
    }
    return { filename, bits, permissions, path: p };
  }
  function openError(status, path) {
    return Object.assign(systemError(status, 'open'), { path: String(path) });
  }
  class StatFs {}

  const fs = {
    createReadStream: builtins.fs.createReadStream,
    createWriteStream: builtins.fs.createWriteStream,
    openSync(p, flags, mode) {
      const { filename, bits, permissions, path } = openArguments(p, flags, mode);
      const fd = natives.openFd(filename, bits, permissions);
      if (fd < 0) throw openError(fd, path);
      return fd;
    },
    open(p, flags, mode, callback) {
      if (arguments.length < 3) {
        callback = flags;
        flags = undefined;
      } else if (typeof mode === 'function') {
        callback = mode;
        mode = undefined;
      }
      const { filename, bits, permissions, path } = openArguments(p, flags, mode);
      if (typeof callback !== 'function') {
        throw Object.assign(new TypeError('The "callback" argument must be a function'),
          { code: 'ERR_INVALID_ARG_TYPE' });
      }
      const complete = fd => {
        if (fd < 0) callback(openError(fd, path));
        else callback(null, fd);
      };
      const status = natives.openFd(filename, bits, permissions, complete);
      if (status < 0) process.nextTick(complete, status);
    },
    close(fd, callback = error => { if (error) throw error; }) {
      if (typeof callback !== 'function') {
        throw Object.assign(new TypeError('The "callback" argument must be a function'),
          { code: 'ERR_INVALID_ARG_TYPE' });
      }
      validateInteger(fd, 'fd', 0, 0x7fffffff);
      const complete = status => callback(status < 0 ? systemError(status, 'close') : null);
      const status = natives.closeFd(fd, complete);
      if (status < 0) process.nextTick(complete, status);
    },
    closeSync(fd) {
      validateInteger(fd, 'fd', 0, 0x7fffffff);
      const status = natives.closeFd(fd);
      if (status < 0) throw systemError(status, 'close');
    },
    readSync(fd, buffer, offset, length, position) {
      if (!ArrayBuffer.isView(buffer)) {
        throw Object.assign(new TypeError('The "buffer" argument must be an ArrayBuffer view'),
          { code: 'ERR_INVALID_ARG_TYPE' });
      }
      if (arguments.length <= 3 || typeof offset === 'object') {
        const options = offset ?? {};
        if (typeof options !== 'object' || Array.isArray(options)) {
          throw Object.assign(new TypeError('The "options" argument must be an object'),
            { code: 'ERR_INVALID_ARG_TYPE' });
        }
        ({ offset = 0, length = buffer.byteLength - offset, position = null } = options);
      }
      if (offset === undefined) offset = 0;
      validateInteger(offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
      if (length === 0) return 0;
      validateInteger(offset, 'offset', 0, buffer.byteLength);
      validateInteger(length, 'length', 0, Math.min(buffer.byteLength - offset, 0x7fffffff));
      validateInteger(fd, 'fd', 0, 0x7fffffff);
      position ??= -1;
      if (typeof position === 'bigint') {
        if (position < -1n || position > 0x7fffffffffffffffn) {
          throw Object.assign(new RangeError('The "position" argument is out of range'),
            { code: 'ERR_OUT_OF_RANGE' });
        }
      } else {
        validateInteger(position, 'position', -1, Number.MAX_SAFE_INTEGER);
      }
      const count = natives.readFd(fd, buffer.buffer, buffer.byteOffset + offset, length, position);
      if (count < 0) throw systemError(count, 'read');
      return count;
    },
    mkdirSync(p, options = {}) {
      p = filePath(p);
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
      p = filePath(p);
      const [entries, err] = os.readdir(p);
      if (err) throw fileError(err, p);
      const names = entries.filter(name => name !== '.' && name !== '..').sort();
      if (!options?.withFileTypes) return names;
      return names.map(name => Object.assign(fs.lstatSync(path.join(p, name)), {name, parentPath: p}));
    },
    writeFileSync(p, data, options) {
      p = filePath(p);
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
    accessSync: (p, mode = 0) => natives.access(filePath(p), mode),
    statSync: (p, opts) => stat(os.stat, filePath(p), opts),
    statfsSync(p, options) {
      p = filePath(p);
      const stats = natives.statfs(nativePath(p), options?.bigint === true);
      if (typeof stats === 'number') {
        throw Object.assign(systemError(stats, 'statfs'), { path: String(p) });
      }
      return Object.setPrototypeOf(stats, StatFs.prototype);
    },
    lstatSync: (p, opts) => stat(os.lstat || os.stat, filePath(p), opts),
    realpathSync(p) {
      p = filePath(p);
      const [value, err] = os.realpath(p);
      if (err) throw fileError(err, p);
      return value;
    },
    existsSync(p) {
      try { return natives.stat(filePath(p)) !== 0; }
      catch { return false; }
    },
    readFileSync(p, options) {
      p = filePath(p);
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
  const fileOperations = ['access', 'stat', 'lstat', 'realpath', 'readFile', 'mkdir', 'readdir', 'writeFile'];
  const promises = {};
  for (const key of fileOperations) {
    fs[key] = (...args) => {
      const cb = args.pop();
      process.nextTick(() => {
        let value;
        try { value = fs[key + 'Sync'](...args); }
        catch (e) { cb(e); return; }
        cb(null, value);
      });
    };
    promises[key] = (...args) => new Promise((resolve, reject) =>
      fs[key](...args, (err, value) => err ? reject(err) : resolve(value)));
  }
  promises.rename = (oldPath, newPath) => new Promise((resolve, reject) => {
    const source = filePath(oldPath);
    const destination = filePath(newPath);
    const from = nativePath(source);
    const to = nativePath(destination);
    const paths = { path: String(source), dest: String(destination) };
    const complete = status => {
      if (status < 0) reject(Object.assign(systemError(status, 'rename'), paths));
      else resolve();
    };
    const status = natives.rename(from, to, complete);
    if (status < 0) complete(status);
  });

  const pathOperations = ['lstat', 'scandir', 'unlink', 'rmdir'];
  const rmRetryCodes = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);
  const slash = Buffer.from('/');
  const isPathSeparator = byte => byte === 47 || (process.platform === 'win32' && byte === 92);

  function startPathOperation(p, operation, callback) {
    const pathname = nativePath(p);
    const complete = (status, result) => {
      if (status < 0) {
        const path = typeof pathname === 'string' ? pathname : Buffer.from(pathname).toString();
        callback(Object.assign(systemError(status, operation), { path }));
      } else callback(null, result);
    };
    const status = natives.pathOperation(pathname, pathOperations.indexOf(operation), complete);
    if (status < 0) process.nextTick(complete, status);
  }

  function pathOperation(p, operation) {
    return new Promise((resolve, reject) =>
      startPathOperation(p, operation, (error, result) => error ? reject(error) : resolve(result)));
  }

  fs.unlink = function unlink(p, callback) {
    if (typeof callback !== 'function')
      throw Object.assign(new TypeError('Expected a callback function'), {code: 'ERR_INVALID_ARG_TYPE'});
    startPathOperation(filePath(p), 'unlink', error => callback(error));
  };
  promises.unlink = async function unlink(p) {
    return pathOperation(filePath(p), 'unlink');
  };

  async function removeEntry(bytes, recursive, ignoreMissing, directoryRequired = false) {
    let isDirectory;
    try {
      isDirectory = await pathOperation(bytes, 'lstat');
    } catch (error) {
      if (error.code === 'ENOENT' && ignoreMissing) return;
      throw error;
    }
    if (directoryRequired && !isDirectory) {
      throw Object.assign(new Error('ENOTDIR: lstat'), { code: 'ENOTDIR', syscall: 'lstat', path: bytes.toString() });
    }
    if (isDirectory && !recursive) {
      throw Object.assign(new Error('Path is a directory'), { code: 'ERR_FS_EISDIR', syscall: 'rm', path: bytes.toString() });
    }
    try {
      if (!isDirectory) {
        await pathOperation(bytes, 'unlink');
        return;
      }
      const prefix = isPathSeparator(bytes[bytes.length - 1]) ? bytes : Buffer.concat([bytes, slash]);
      for (const name of await pathOperation(bytes, 'scandir')) {
        await removeEntry(Buffer.concat([prefix, Buffer.from(name)]), true, true);
      }
      await pathOperation(bytes, 'rmdir');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  promises.rm = async function rm(p, options = {}) {
    let bytes = Buffer.from(nativePath(filePath(p)));
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw Object.assign(new TypeError('The "options" argument must be an object'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const { recursive = false, force = false, maxRetries = 0, retryDelay = 100 } = options;
    if (typeof recursive !== 'boolean' || typeof force !== 'boolean') {
      throw Object.assign(new TypeError('The "recursive" and "force" options must be booleans'),
        { code: 'ERR_INVALID_ARG_TYPE' });
    }
    validateInteger(maxRetries, 'maxRetries', 0, Number.MAX_SAFE_INTEGER);
    validateInteger(retryDelay, 'retryDelay', 0, Number.MAX_SAFE_INTEGER);

    // Inspect the final path component without a trailing separator so lstat
    // cannot interpret a symlink to a directory as the directory itself.
    let end = bytes.length;
    const rootLength = process.platform === 'win32' && bytes[1] === 58 ? 3 : 1;
    while (end > rootLength && isPathSeparator(bytes[end - 1])) end--;
    const directoryRequired = end < bytes.length;
    bytes = bytes.subarray(0, end);
    for (let retry = 0; ; retry++) {
      try {
        return await removeEntry(bytes, recursive, force || retry > 0, directoryRequired);
      } catch (error) {
        if (!recursive || retry >= maxRetries || !rmRetryCodes.has(error.code)) throw error;
        const delay = Math.min(0x7fffffff, (retry + 1) * retryDelay);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  };
  fs.constants = {F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_SYNC: natives.syncOpenFlag};
  for (const key of Object.keys(os)) {
    if (/^(O_|S_I)/.test(key)) fs.constants[key] = os[key];
  }
  promises.constants = fs.constants;
  register('constants', fs.constants);
  fs.promises = promises;
  register('fs', fs);
  register('fs/promises', promises);
}
