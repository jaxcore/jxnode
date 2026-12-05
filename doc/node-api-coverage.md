# Node.js built-in API coverage

The macOS jxnode CLI and its optional `jxnode-node-compat` desktop preload expose different portions of the Node.js standard library. The tables describe JavaScript APIs available to scripts and npm packages. Compiled addons use a separate interface. [Native Node-API compatibility](compatibility.md)

| macOS runtime | Modules with working APIs | Import-only stubs | Absent | Reference total |
| --- | ---: | ---: | ---: | ---: |
| Plain jxnode | 24 | 0 | 34 | 58 |
| jxnode with desktop preload | 36 | 2 | 20 | 58 |

The reference is Node.js 22.23.4 on macOS. Its `module.builtinModules` list contains 54 names after excluding underscore-prefixed internals. Four additional prefix-only names pass `module.isBuiltin()`: `node:sea`, `node:sqlite`, `node:test`, and `node:test/reporters`. Each public subpath counts once, and equivalent bare and `node:` spellings share one entry. The jxnode-specific `jxnode:stdin` falls outside this reference. Counts reflect the local build with libcurl and zlib. A listing under “working APIs” means at least one operation is implemented. The rows below describe its scope.

## Plain jxnode

| Module | Implemented APIs and limits |
| --- | --- |
| `assert`, `node:test` | Equality and deep-equality assertions, exception and rejection checks. Top-level synchronous and promise-returning tests run in registration order and produce TAP output. |
| `buffer` | A subset of Node’s `Buffer` API, plus `kMaxLength` and buffer constants. |
| `fs`, `fs/promises` | Path-based `createReadStream()` and `createWriteStream()` for sequential file I/O, and promise-based `readFile()`. |
| `stream`, `stream/promises` | Readable, Writable, Duplex, Transform and PassThrough streams, plus callback and promise forms of `pipeline()` and `finished()`. |
| `crypto` | `randomBytes()`, `getRandomValues()`, `createHash()` and `hash()`. Supported digests are SHA-1, SHA-256 and MD5. |
| `zlib` | Callback-based `gzip()` and streaming `createGzip()`. |
| `http`, `https` | Buffered HTTP and HTTPS `get()` with libcurl. The HTTP server accepts GET/HEAD and supports `listen()`, `address()`, `close()`, `writeHead()` and buffered `end()`. HTTPS server creation is a stub. |
| `dns`, `dns/promises` | System hostname `lookup()` in callback and promise forms, address-family selection and default result ordering. Record queries such as `resolve4()` remain unimplemented. |
| `tls` | Certificate hostname checks via `checkServerIdentity()`. The `connect()` entry point is a stub. |
| `child_process` | `spawn()`, `spawnSync()`, `exec()`, `execFile()` and `execSync()`. An asynchronous child reads EOF on stdin. |
| `worker_threads` | `Worker`, `isMainThread`, `workerData` and `parentPort`. One local ES module runs on a separate OS thread with string or fixed-length `SharedArrayBuffer` input and one string reply delivered at exit. [Worker scope](worker-threads.md) |
| `events` | A basic `EventEmitter`. |
| `timers`, `timers/promises` | Timeouts, intervals, immediates and their cancellation functions. The promise subpath provides `setTimeout()` and `setImmediate()`. |
| `module` | `createRequire()`, `isBuiltin()` and `builtinModules`, alongside the CommonJS loader. |
| `url`, `querystring` | File URL conversion with `pathToFileURL()` and `fileURLToPath()`. Query-string parsing, formatting, escaping and unescaping. |
| `util` | Formatting and inspection, `promisify()`, `parseEnv()`, `TextDecoder`, `isDeepStrictEqual()`, ANSI helpers and selected type checks. |
| `vm` | `runInNewContext()`. |

The plain CLI also provides globals including `process`, `console`, `Buffer`, timers and `queueMicrotask()`. The preload adds the importable `process` and `console` modules. [Host API reference](host.md)

## Desktop preload additions

These rows describe what changes when the installed desktop compatibility package is loaded with `-r jxnode-node-compat`. [Preload setup](../README.md#run-the-jest-compatibility-test)

| Module | Added APIs and limits |
| --- | --- |
| `fs`, `fs/promises` | File open, close and read operations, metadata, directory creation and listing, file writes and callback `unlink()`. The promise API also provides `rename()`, `unlink()` and recursive `rm()`. Synchronous `fs.rmSync()` remains missing. |
| `path`, `path/posix`, `path/win32`, `os`, `constants` | Path manipulation, OS and CPU information, home and temporary directories, and selected filesystem constants. |
| `process`, `console`, `perf_hooks`, `tty`, `readline` | Importable process and console modules, performance timing and marks, `isatty()`, and terminal cursor helpers. `readline.createInterface()` is a stub. |
| `url`, `events`, `util` | WHATWG `URL` and `URLSearchParams`, a fuller `EventEmitter`, `events.once()`, `util.inherits()` and `util.deprecate()`. |
| `vm`, `v8` | VM context creation and execution, `compileFunction()`, and `serialize()` / `deserialize()` in QuickJS’s serialization format. |
| `async_hooks`, `worker_threads` | `AsyncLocalStorage` supports one outstanding scope per instance. `MessageChannel` and `MessagePort` provide same-thread messaging. |
| `net`, `http2` | Import-only stubs. Socket connection and HTTP/2 client and server entry points throw `ERR_NOT_IMPLEMENTED`. |

## Public module names still absent with the preload

`assert/strict`, `cluster`, `dgram`, `diagnostics_channel`, `domain`, `inspector`, `inspector/promises`, `node:sea`, `node:sqlite`, `node:test/reporters`, `punycode`, `readline/promises`, `repl`, `stream/consumers`, `stream/web`, `string_decoder`, `sys`, `trace_events`, `util/types`, `wasi`.

Some functionality exists under another entry point. For example, `require('util').types` provides selected predicates even though the separate `util/types` module is absent.
