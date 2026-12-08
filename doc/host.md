# The `jxnode` executable

`jxnode` is a small Node.js-like runtime built on the library. It runs
CommonJS and ES module scripts, loads `.node` addons with `require`, and provides the subset
of Node.js that addon packages and their tests need. It is also the reference
embedder of the library ([embedding.md](embedding.md)).

Sources: `host/main.c` (command line, event loop, natives),
`host/bootstrap.js` (module loader, `process`, builtin modules; embedded in
the executable at build time by `cmake/embed.cmake`) and `host/spawn.c`
(child processes).

- [Command line](#command-line)
- [Modules](#modules)
- [Globals](#globals)
- [Builtin modules](#builtin-modules)
- [Event loop](#event-loop)
- [Errors and exit](#errors-and-exit)
- [Not supported](#not-supported)

## Command line

```sh
jxnode [options] script.js [args...]
jxnode [options] -e <code> [args...]
jxnode [options] --lite-http-server [--port 3000] [directory]
```

| Option | Effect |
|---|---|
| `-e`, `--eval <code>` | run `code` instead of a script; `process.argv` is `[execPath, args...]` |
| `--lite-http-server` | serve local static files on `127.0.0.1`. Arguments after this flag belong to the server. [Usage and limits](../README.md#serve-a-static-website-locally) |
| `-r`, `--require <module>` | load the module before the script; repeatable |
| `--force-node-api-uncaught-exceptions-policy[=true\|false]` | report exceptions from thread-safe function callbacks of Node-API < 10 addons as uncaught instead of a `DEP0168` warning (see [async.md](node-api/async.md#exceptions-in-call_js_cb)) |
| `--no-force-node-api-uncaught-exceptions-policy` | the default |
| `--expose-gc` | accepted and ignored: `gc()` is always defined |

- `NODE_OPTIONS` is read first, with the same options separated by spaces.
  Options only Node.js knows are **ignored** there, because the variable is
  shared with Node.js (a test that sets `NODE_OPTIONS=--max-old-space-size=…`
  for its children still works).
- On the command line an unknown option exits with code **9**, as in Node.js.
- Without a script, `-e`, or a built-in command, the usage is printed and the exit code is 2.

Examples:

```sh
jxnode app.js --verbose
jxnode -e "console.log(require('./build/Release/addon.node').hello())"
jxnode -r ./setup.js test.js
NODE_OPTIONS="--require ./setup.js" jxnode test.js
```

## Modules

CommonJS entry scripts have `require`, `module`, `exports`, `__filename`
and `__dirname`. The executable loads `.mjs` entry scripts and `.js` entry
scripts in a package with `"type": "module"` as ES modules.

The ES module loader supports static imports, dynamic `import()`, relative
paths with explicit filenames, file URLs, and package exports with the
`import` condition. `import.meta.url` is a file URL. Both loaders resolve
package-local `#` aliases from the nearest `package.json` `imports` map,
with exact keys, wildcard keys, and conditional targets. The active loader
selects `import` or `require` along with `node`, `node-addons`, and
`default`. Maps that offer `module-sync` can supply a `default` branch
for jxnode.
Available Node built-ins expose their default export and enumerable named
exports. Imported CommonJS modules expose a default export. The
`jxnode-node-compat` preload also uses `cjs-module-lexer` to discover named
exports and re-exports before running CommonJS code. Named imports capture
the values at evaluation time.

`require(id)` resolves like Node.js for what addon packages use:

1. builtin modules (`require('buffer')`, ...);
2. relative (`./`, `../`) and absolute paths, trying the exact name, then
   the extensions `.js`, `.json`, `.node`;
3. directories: `package.json` `"main"`, then `index.js`, `index.json`,
   `index.node`;
4. `node_modules` directories, from the requiring module's directory up to the
   root.

| Extension | Loaded as |
|---|---|
| `.js`, `.cjs` | CommonJS wrapper when loaded by `require` |
| `.json` | parsed JSON |
| `.node` | Node-API addon through [`qjsnapi_load_addon`](embedding.md#qjsnapi_load_addon) |

Modules are cached by resolved path (`require.cache`); deleting a cache entry
and requiring the addon again runs its initializer again with a new env, like
`process.dlopen`.

`module.registerBuiltin(name, exports)` is a jxnode extension that lets
a script provide a builtin module (the test harnesses use it to provide
`assert`).

## Globals

| Global | Notes |
|---|---|
| `process` | `argv`, `env` (the real environment, passed to children), `platform`, `execPath`, `version` (`v22.23.4`, the Node.js release whose Node-API behaviour is reproduced), `release.name` (`quickjs-napi`), `versions.quickjs`, `versions.napi`, `exitCode`, `exit()`, `cwd()`, `nextTick()`, `on`/`once`/`off`/`addListener`/`removeListener`/`listeners`/`emit` for `exit`, `beforeExit`, `uncaughtException` and `unhandledRejection` |
| `global` | `globalThis` |
| `gc()` | runs the QuickJS GC twice (cycles are collected after weak entries are dropped) and clears the kept objects |
| `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`, `setImmediate`, `clearImmediate`, `queueMicrotask` | timers return objects with `ref()`, `unref()`, `hasRef()` |
| `Buffer` | the library's minimal Buffer ([node-specific.md](node-api/node-specific.md#buffers)) |
| `console` | `log` from quickjs-libc, plus `error`, `warn`, `info` |
| `print`, `scriptArgs` | quickjs-libc helpers |

`process.versions.node` is deliberately **not** set, so that packages do not
take jxnode for Node.js itself.

## Builtin modules

Minimal subsets, providing what addon packages and the test suites use:

| Module | Provides |
|---|---|
| `module` | `builtinModules`, `createRequire`, `registerBuiltin` |
| `assert` | The host assertion subset includes `strictEqual`, `deepStrictEqual`, `throws`, and `rejects`. Available to scripts by default. |
| `node:test` | Direct script execution of top-level `test(name, fn)`. Runs synchronous and promise-returning functions in registration order, prints TAP results, and sets exit code 1 on failure. The bare `test` package name remains available to applications. The CLI test discovery flag, subtests, hooks, and callback-style tests are outside this subset. |
| `timers` | the timer functions |
| `timers/promises` | `setTimeout`, `setImmediate` returning promises |
| `buffer` | `Buffer`, `kMaxLength` |
| `util` | `format`, `formatWithOptions`, and a diagnostic `inspect` subset covering depth, colors, hidden fields, and circular references. Also provides `isDeepStrictEqual`, `parseEnv`, ANSI `styleText`, `promisify`, `stripVTControlCharacters`, and type checks such as `types.isArrayBuffer`. The UTF-8 `TextDecoder` is available here and globally, with streaming, fatal-error, and BOM handling. |
| `url` | `pathToFileURL` and `fileURLToPath`. The desktop preload also supplies the WHATWG `URL` and `URLSearchParams` classes through `whatwg-url`, both as module exports and as globals. |
| `fs` | The default host provides path-based `createReadStream()` and `createWriteStream()` with backpressure, asynchronous libuv I/O and automatic descriptor cleanup. They support sequential reads and truncating writes. The desktop filesystem adapter includes callback-based `open()` and `close()` through libuv, plus `openSync()`, `readSync()`, and `closeSync()` for numeric file descriptors. Path-based operations include `readFileSync()`, `statSync()`, and `statfsSync()` with numeric or BigInt fields. `readSync()` accepts typed arrays and `DataView` and supports both a file position and the descriptor’s current cursor. |
| `fs/promises` | The default host provides asynchronous, read-only `readFile(path[, encoding])` using libuv. It returns a Buffer by default and preserves binary data, including a BOM. The desktop filesystem adapter exposes promise-based operations, accepts file URL objects, and shares `constants` with `fs`. `rename()`, `unlink()`, and `rm()` use asynchronous libuv operations. `rm()` supports recursive removal, `force`, and retry options. A trailing separator on a symlink does not cause `rm()` to remove the target directory. |
| `os` | The desktop adapter provides `arch()`, `hostname()`, `type()`, `platform()`, `endianness()`, `tmpdir()`, `homedir()`, and `EOL`. |
| `querystring` | Legacy query parsing and serialization, including repeated keys, custom separators, and percent escaping. |
| `stream`, `stream/promises` | The default host embeds readable-stream 4.7.0 and loads it on demand. It supplies Readable, Writable and Transform streams and the promise-based `pipeline()` and `finished()` helpers. |
| `dns`, `dns/promises` | Asynchronous hostname lookup via the operating system, callback and promise APIs, address-family selection, and result ordering. DNS record queries such as `resolve4()` require a separate resolver implementation. |
| `crypto` | Synchronous and callback-based `randomBytes()` and synchronous `getRandomValues()` use libuv’s operating system random source. `getRandomValues()` fills an integer typed-array view in place, up to 65,536 bytes. The default host also supplies incremental `createHash()` and one-shot `hash()` for SHA-1, SHA-256, and MD5 using the embedded @noble/hashes 1.8.0 algorithms. Hash objects support `update()` / `digest()` and direct `setEncoding()`, `write()`, `end()`, and `read()` calls. Full Transform stream plumbing is outside this subset. |
| `zlib` | Asynchronous, one-shot `gzip(input[, { level }], callback)` in hosts built with zlib. Accepts strings, buffers, typed-array views, and ArrayBuffers. The streaming `createGzip([options])` transform uses one gzip member across chunks, accepts the compression level and releases its compressor on destruction. |
| `http` | `STATUS_CODES` and asynchronous, buffered `get(url[, options][, callback])` for absolute HTTP URLs in hosts built with libcurl. Supports request headers and response status, headers, and body. The built-in HTTP/1 listener supports `createServer(handler)`, `listen(port[, ip][, callback])`, `address()` and `close([callback])`. Handlers receive GET/HEAD method, URL and headers and can complete a single buffered response with `writeHead(status, headers)` and `end(data)`. HTTP/1.1 connections are persistent by default. HTTP/1.0 clients can opt in with `Connection: keep-alive`. Either side can request `Connection: close`. Idle persistent sockets expire after five seconds, and pipelined requests are served in order. Request bodies and streamed response writes are outside this subset. |
| `https` | Buffered `get()` for absolute HTTPS URLs when libcurl supports TLS. Uses libcurl’s certificate trust configuration and verifies certificates and hostnames. The `createServer()` export reports `ERR_NOT_IMPLEMENTED` until server support is available. |
| `http2` | Import compatibility for the desktop preload. `connect()`, `createServer()`, and `createSecureServer()` report `ERR_NOT_IMPLEMENTED`. |
| `tls` | `checkServerIdentity()` for certificate names containing ASCII DNS patterns or IP addresses. The `connect()` export reports `ERR_NOT_IMPLEMENTED` until the host provides TLS sockets. |
| `vm` | `runInNewContext(code)`: evaluates in a new realm of the same runtime |
| `child_process` | `spawnSync`, `spawn`, `exec`, `execFile`, and `execSync` (below) |
| `events` | a minimal `EventEmitter` |
| `worker_threads` | With desktop compatibility enabled, `MessageChannel` and `MessagePort` support same-thread asynchronous delivery, cloning of serializable values, and port lifecycle methods. The CLI includes one-shot local ESM workers with string or fixed-length `SharedArrayBuffer` input and one string reply. See the [worker experiment and design note](worker-threads.md). |

### `child_process`

The child process APIs use libuv's `uv_spawn` (`host/spawn.c`). `spawn` and
`spawnSync` start executables directly.

- `spawnSync(file, args, options)` runs the child on a private libuv loop
  until it exits and its pipes are drained. Options: `env`, `cwd`, `stdio`
  (`'pipe'`, `'inherit'`, `'ignore'`), `input`, `encoding`, `timeout` (the
  child is killed with `killSignal`, `SIGTERM` by default, and `error.code` is
  `ETIMEDOUT`). The result has `pid`, `status`, `signal`, `stdout`, `stderr`,
  `output` and `error` (`ENOENT` when the program does not exist).
- `spawn(file, args, options)` runs the child on the main loop and returns a
  `ChildProcess`-like emitter: `stdout`/`stderr` streams with `data` events
  and `setEncoding`, then `exit` and `close` events, `kill(signal)`, and an
  `error` event when it cannot start. An asynchronous child's stdin is never a
  pipe: it reads end-of-file.
- `exec(command, options, callback)` runs a command in a shell. `execFile`
  runs an executable with an argument list and can opt into shell execution.
  Both return a child and deliver buffered `stdout` and `stderr` to the
  callback. With `util.promisify`, the promise resolves to `{ stdout, stderr }`
  and exposes the child as `.child`.
- `execSync(command, options)` runs a shell command and returns its stdout,
  as a `Buffer` by default. On failure it throws with exit status and captured
  output when available. The buffered helpers accept `encoding`, `cwd`, `env`,
  `timeout`, `killSignal`, and `maxBuffer`.

Every child of the test suites is the same executable (`process.execPath`), so
the tests that spawn processes run on every platform.

## Event loop

The executable runs the host's libuv loop (`uv_run`) until nothing referenced
is left, then emits `beforeExit` (whose listeners may schedule more work, in
which case the loop runs again), then `exit`.

```mermaid
flowchart LR
    T["timers phase<br/>g_timer: due JS timers,<br/>one at a time"] --> P["poll (I/O)<br/>async work completions,<br/>thread-safe functions,<br/>child processes"]
    P --> C["check phase<br/>g_check: immediates queued before it started<br/>library: queued finalizers"]
    C --> T
    CB["after every callback:<br/>checkpoint"] -.-> T
    CB -.-> P
    CB -.-> C
```

| Handle | Purpose |
|---|---|
| `g_timer` (`uv_timer_t`) | armed by `bootstrap.js` for the earliest JavaScript timer; referenced only while a referenced timer exists |
| `g_check` (`uv_check_t`, unreferenced) | runs the immediates queued before the check phase began, one at a time |
| `g_idle` (`uv_idle_t`) | active while immediates are queued (referenced only for referenced ones), so the poll phase does not block |
| library handles | queued finalizers, async work, thread-safe functions ([architecture.md](architecture.md#the-event-loop)) |

After **every** callback (a timer, an immediate, an I/O event, a Node-API
callback from the loop) a **checkpoint** runs: the promise jobs and
`process.nextTick` callbacks, then the unhandled rejections, repeated until
both are empty. The same function is installed as the library's checkpoint
(`qjsnapi_host_set_checkpoint`), so Node-API callbacks behave like Node.js
macrotasks.

## Errors and exit

- An exception that no frame catches (thrown by a timer, a microtask, a
  Node-API finalizer or callback) goes to `process.on('uncaughtException')`
  listeners; without listeners the error is printed and the process exits
  with code **1**.
- An unhandled promise rejection goes to `process.on('unhandledRejection')`;
  without listeners it is treated as an uncaught exception (Node.js default
  `--unhandled-rejections=throw`).
- At the normal end of the script, `beforeExit` and `exit` are emitted and the
  host is **destroyed**: cleanup hooks, then finalizers
  ([architecture.md](architecture.md#teardown)). The exit code is
  `process.exitCode` (0 by default).
- `process.exit(code)` and fatal exceptions end the process **immediately**,
  like Node.js: `exit` is emitted, the thread pool is shut down, and no
  cleanup hook or finalizer runs, nor is in-flight work waited for.
- `napi_fatal_error` prints `FATAL ERROR: <location> <message>` and aborts
  (`_exit(134)` on Windows).
- On Windows, stdout and stderr are in binary mode: `\n` is written as is,
  as Node.js does, so a parent reading the pipe sees the same bytes on every
  platform.

## Not supported

- ES modules (`import`, `.mjs`), `package.json` `"exports"` maps and
  conditional exports;
- Worker creation, full `async_hooks` context propagation, and `domain`;
- most of the Node.js standard library (`fs`, `net`, `http`, `crypto`, ...):
  only the modules listed above exist.
