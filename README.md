# jxnode

jxnode is a desktop JavaScript runtime with partial Node.js compatibility. The `jxnode` executable runs ES modules and CommonJS packages using [QuickJS](https://github.com/bellard/quickjs) as an alternative to Node.js’s V8 engine. It uses [Jaxcore JS](https://github.com/jaxcore/jaxcore-js), a fork of [QuickJS-NG](https://github.com/quickjs-ng/quickjs) with extensions for integrating Jaxcore components. The runtime uses libuv for asynchronous I/O and loads native Node-API addons. On macOS it can also run WebAssembly and build a Vite application.

jxnode is an experimental project. Its primary goal is to run entire JavaScript test suites on Jaxcore JS, including the Node.js tools and native addons those suites depend on. A second goal is to explore whether [Jaxcore Neutrino](https://github.com/jaxcore/jaxcore-neutrino) could use jxnode as an alternative to V8 or WebKit when packaging [Jaxcore Interface](https://github.com/jaxcore/jaxcore-interface) applications for the desktop.

## Run the five Node.js homepage examples

Install the CLI once. All five unmodified scripts run with plain `jxnode`, without npm dependencies, a preload, or per-example setup. Run the commands from a writable copy of the bundled examples directory so the hash and gzip scripts can use the included `package.json`.

| Command | What to expect |
| --- | --- |
| `jxnode server.mjs` | Serves `Hello World!` at `http://127.0.0.1:3000/`. Press Ctrl-C to stop it. |
| `jxnode tests.mjs` | Runs two assertions with `node:test`. One deliberately fails, so exit status 1 is expected. |
| `jxnode crypto.mjs` | Computes the SHA-1 digest of `package.json` and exits silently. |
| `jxnode streams.mjs` | Pipes `package.json` through gzip into `package.json.gz`. |
| `jxnode threads.mjs` | Starts a worker on a separate OS thread and prints `Reply from Thread: U09NRSBEQVRB`. |

The examples exercise specific APIs within the built-in modules. For example, the current worker supports a local ES module, string or fixed-length `SharedArrayBuffer` input, and one string reply delivered at worker exit. [Built-in module coverage](doc/host.md#builtin-modules) · [Worker support and planned extensions](doc/worker-threads.md)

## Node.js built-in API coverage

jxnode implements a subset of the Node.js APIs. On macOS, **24 of 58 public Node.js 22.23.4 built-in module names** provide working APIs in the plain CLI, and **34 are absent**. With the desktop preload, **36** provide working APIs, **2** are import-only stubs (`net` and `http2`), and **20** are absent.

Each count is per module or public subpath. A module qualifies when at least one API works. For example, `tls.checkServerIdentity()` is implemented, while `tls.connect()` is a stub.

[See Node API coverage](doc/node-api-coverage.md) for supported methods, desktop preload additions, and missing modules.

## npm package compatibility

Use npm to install dependencies into a project’s `node_modules`, then run the application with `jxnode app.mjs` or `jxnode app.cjs`. For a package CLI, pass its JavaScript entry point to jxnode directly. An npm script or executable with a `node` shebang can otherwise launch Node.js. Compatibility depends on the APIs used by the package and its dependencies. The locked Jest 30.4.2 fixture, for example, runs a serial test and loads its native resolver with the desktop preload. [Jest example](#run-the-jest-compatibility-test)

| Where a package can fail | What to check |
| --- | --- |
| Node.js built-ins | A module can load successfully and still lack a method. For example, Vite reaches `fs.rmSync` only when it needs to clear previous output. Check the method and options your workload uses. [Built-in coverage](doc/host.md#builtin-modules) |
| Module loading | A package’s `exports` map can select different files for `import` and `require`. Some ES modules also rely on named exports from CommonJS dependencies. The desktop preload adds CommonJS export detection. [Module resolution](doc/host.md#modules) |
| Native addons | Look for a Node-API build for your OS and CPU. Addons that call V8 directly or use NAN depend on engine-specific interfaces. [Native compatibility](doc/compatibility.md) |
| Workers and runtime features | A serial command may work while its parallel mode needs long-lived workers or two-way messaging. Packages with Wasm dependencies also need a Wasm-enabled build. [Worker scope](doc/worker-threads.md) · [Wasm setup](doc/building.md#macos-webassembly) |

## WebAssembly and Vite on macOS

With the sibling `jxwasm` checkout present at configure time, the macOS build installs a signed `jxwasm-helper` beside `jxnode`. Jaxcore JS runs the application’s JavaScript and the helper executes WebAssembly. Vite’s bundled `es-module-lexer` exercises this path during a production build. [Wasm build instructions](doc/building.md#macos-webassembly)

On macOS arm64, the stock **Vite 8.3.8** CLI runs under jxnode with the desktop compatibility preload. In a fresh output directory, the two-module counter fixture produced HTML and JavaScript byte-for-byte identical to Node.js 22, and the built counter passed its click test. A Vue single-file counter using the stock Vue plugin also matched the Node.js reference build. [Vite fixture and commands](test/compat/vite8/README.md)

**Current limit:** Rebuilding into a populated output directory fails when Vite calls `fs.rmSync` to clear it. Use a fresh output directory for the verified workflow. The dev server, hot module replacement, and `vite preview` still need verification. [Vite compatibility notes](doc/wasm-and-vite.md)

## Compatibility and test coverage

| Area | Coverage |
|---|---|
| Native addons | Upstream implements all 155 stable Node-API v10 functions and uses Node.js 22.23.4 as its reference. The build example below loads the same compiled addon in both runtimes. See [known differences](doc/compatibility.md). |
| JavaScript packages | The fork exercises Jest 30.4.2 in a single process, including its native resolver, an asynchronous assertion, and failure reporting. See [how to run the fixture](#run-the-jest-compatibility-test). |
| ECMAScript | Jaxcore JS runs Test262 at the engine level. Its December 1, 2026 portable core run passed all 79,881 executions, with 6,314 files skipped and 4,957 excluded. Internationalization has a separate survey. See the [engine results and regression tests](https://github.com/jaxcore/jaxcore-js/blob/main/compatibility/STATUS.md). |
| DOM | [JXDOM](https://github.com/jaxcore/jaxcore-browse/blob/HEAD/native/jxdom/README.md) tests exercise JXQuickDraw, the host that provides a document and rendering. The fixtures include the DOM Level 1 HTML suite from the upstream jsdom project. Standalone jxnode supplies a command-line JavaScript host. See the [DOM test setup](https://github.com/jaxcore/jaxcore-js/blob/main/compatibility/README.md#jsdom-dom-level-1). |

## Build and run on macOS

For a development build, place the matching Jaxcore JS checkout at `../jaxcore-js`. To include WebAssembly, also place `jxwasm` at `../jxwasm` before configuring. The final two commands compare a native addon under Node.js and jxnode.

```sh
cmake -S . -B build-command -DCMAKE_BUILD_TYPE=Release
cmake --build build-command --parallel
ctest --test-dir build-command --output-on-failure
node -e "console.log(require('./build-command/addons/hello.node').hello())"
./build-command/jxnode -e "console.log(require('./build-command/addons/hello.node').hello())"
```

Both commands print `world` using the same compiled addon. Set `QJSNAPI_QUICKJS_DIR` to use a different Jaxcore JS checkout. CMake downloads libuv v1.51.0 unless `FETCHCONTENT_SOURCE_DIR_LIBUV` points to a local copy. The reference tests target Node.js 22.23.4. If another Node version is on PATH, pass `-DQJSNAPI_NODE=/absolute/path/to/node` when configuring.

## Adding Node.js built-ins

quickjs-napi supplies the ABI for compiled Node-API addons. jxnode supplies the JavaScript built-ins those addons and npm packages can import. The host registers built-ins in [`host/bootstrap.js`](host/bootstrap.js) and calls into [`host/main.c`](host/main.c) for operations that need native code.

Start by reproducing the package failure and identifying the APIs it uses. Implement that subset, compare it against Node.js 22, and test both the import and the behavior before rerunning the original command. For example, `node:dns` uses libuv for hostname lookup, while `node:zlib` uses native zlib for the one-shot `gzip()` API Vite calls for build-size reporting. [Supported built-ins](doc/host.md#builtin-modules) · [Repository skill](.skills/jxnode-add-builtin/SKILL.md)

## Use Jaxcore File on desktop

With `jaxcore-libraries` beside this checkout, enable the desktop file API and grant a script a directory:

```sh
cmake -S . -B build-command -DJXNODE_JAXCORE_FILE=ON
cmake --build build-command --target jxnode
mkdir -p app-data
./build-command/jxnode --jaxcore-file-root "$(cd app-data && pwd -P)" -e "jaxcore.file.writeText('hello.txt', 'Hello from Jaxcore')"
```

Use `JXNODE_COMPONENTS_DIR` to select a different Jaxcore Libraries checkout. The build embeds its JavaScript facade and uses the direct QuickJS binding from Jaxcore Libraries. Scripts can use the same promise-based `jaxcore.file` API as desktop interfaces. Each CLI run requires an explicit root to expose the API. The root scopes file operations made through this API only. Run trusted scripts in the CLI, which also supports loading native addons.

An embedding application can link the enabled library, include `jxnode-file.h`, and call `jxnode_install_host_file(ctx, host, jaxcore, root)` with its own namespace and an existing application data directory before running scripts. A negative result leaves a JavaScript exception pending. The original `jxnode_install_file` entry point remains available to embedders that supply a plain QuickJS context.

## Run the Jest compatibility test

Build the host as above. From the repository root:

```sh
cd test/compat/jest
npm ci --install-links --ignore-scripts
python3 verify.py
```

npm installs the locked dependencies. The verifier checks the desktop preload’s stream pipeline, CommonJS named imports, and URL and file APIs before starting the published Jest 30.4.2 CLI directly under Jaxcore JS with an empty executable search path. It checks exit 0 for a passing asynchronous assertion, then exit 1 and the source location for an intentional assertion failure. To see the full Jest report directly from the fixture directory:

```sh
../../../build-command/jxnode -r jxnode-node-compat node_modules/jest/bin/jest.js --runInBand --no-cache
```

The preload supplies desktop Node APIs used by Jest, including streams and hashing. Jest uses its native resolver addon, discovers the fixture, and evaluates the CommonJS test in a separate QuickJS realm. The verified configuration uses the Node test environment, serial execution, plain JavaScript, and a separate cache directory for QuickJS serialization. Async local storage in this prototype supports a single outstanding scope per instance. Parallel workers, overlapping async contexts, ESM suites, source transforms, and coverage are outside the verified configuration.

## Reproduce the Vite and Vue checks

The compatibility runner invokes Vite, Vitest, and the one-worker upstream Vue reactivity suite with the same desktop preload used by the Jest fixture. It also accepts a reference Node.js executable for comparison. These checks run on demand against separately installed checkouts. [Setup and commands](test/compat/tooling.md)

## Projects using jxnode

- [Jaxcore Neutrino](https://github.com/jaxcore/jaxcore-neutrino) is the first intended consumer.
- Jaxcore Command is planned to use jxnode later.

## Node runtime comparison

Like qbun, jxnode pairs a QuickJS fork with libuv to run Node-style programs. It also shares Bun’s goal of loading existing JavaScript packages and their compiled Node-API addons on an engine other than V8. In jxnode, the test suites and desktop tools we want to run guide which Node.js APIs we implement.

| Project | JavaScript engine | How it compares to jxnode |
| --- | --- | --- |
| **[Bun](https://github.com/oven-sh/bun)** | JavaScriptCore, Safari’s engine | Implements Node.js built-ins, npm package loading, and Node-API for native `.node` addons. That combination is the closest match to jxnode’s approach. [Runtime](https://bun.com/docs/runtime) · [Node compatibility](https://bun.com/docs/runtime/nodejs-compat) · [Node-API](https://bun.com/docs/runtime/node-api) |
| **[qbun](https://github.com/stencil-hq/dquickts)** | QuickJS (dquickts fork) | Uses libuv for its event loop and implements Node-style child processes and worker threads. Each worker has its own QuickJS runtime and libuv loop. [Child processes](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/child_process.ts) · [Worker threads](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/worker_threads.ts) |
| **[AWS LLRT](https://github.com/awslabs/llrt)** | QuickJS | A lightweight runtime written in Rust for serverless workloads. It implements a subset of Node.js APIs and publishes a compatibility matrix. [LLRT](https://github.com/awslabs/llrt#compatibility-matrix) |
| **[txiki.js](https://github.com/saghul/txiki.js)** | QuickJS-ng | Pairs QuickJS-ng with libuv. Its public API focuses on Web Platform standards and its own `tjs:` modules. [txiki.js](https://github.com/saghul/txiki.js) |
| **[GraalVM Node.js](https://github.com/oracle/graaljs)** | GraalJS | Adapts the Node.js codebase to run on GraalJS. GraalVM offers JVM-based and Native Image distributions. [GraalVM Node.js](https://www.graalvm.org/jdk24/reference-manual/js/NodeJS/index.html) |
| **[Node-ChakraCore](https://github.com/nodejs/node-chakracore)** and **[SpiderNode](https://github.com/mozilla/spidernode)** | ChakraCore and SpiderMonkey | Archived projects that adapted Node.js by implementing parts of V8’s C++ API on another engine. [Node-ChakraCore](https://github.com/nodejs/node-chakracore) · [SpiderNode](https://github.com/mozilla/spidernode) |

The runtime builds on quickjs-napi’s module loader, Node-API implementation, and embedding API. [Original quickjs-napi README](QUICKJS-NAPI-README.md) · [Upstream repository](https://github.com/napi-bindings/quickjs-napi)

## License

jxnode is licensed under the [Apache License, Version 2.0](LICENSE). Bundled third-party code retains its own license notices, including those for [readable-stream](host/vendor/readable-stream.LICENSE), [@noble/hashes](host/vendor/noble-hashes.LICENSE), and the [Node.js homepage examples](examples/nodejs-homepage/LICENSE).
