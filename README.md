# jxnode

jxnode runs JavaScript and native Node-API addons on the desktop using Jaxcore JS. It builds on quickjs-napi’s CommonJS loader, libuv event loop, and embedding API. The fork adds the `jxnode` executable, a desktop compatibility preload for Jest, and an optional directory-scoped `jaxcore.file` API for scripts and embedders. See the [original quickjs-napi README](QUICKJS-NAPI-README.md) and [upstream repository](https://github.com/napi-bindings/quickjs-napi).

## Projects using jxnode

- [Jaxcore Neutrino](https://github.com/jaxcore/jaxcore-neutrino) is the first intended consumer.
- Jaxcore Command is planned to use jxnode later.

## Compatibility and test coverage

| Area | Coverage |
|---|---|
| Native addons | Upstream implements all 155 stable Node-API v10 functions and uses Node.js 22.23.4 as its reference. The build example below loads the same compiled addon in both runtimes. See [known differences](doc/compatibility.md). |
| JavaScript packages | The fork exercises Jest 30.4.2 in a single process, including its native resolver, an asynchronous assertion, and failure reporting. See [how to run the fixture](#run-the-jest-compatibility-test). |
| ECMAScript | Jaxcore JS runs Test262 at the engine level. Its December 1, 2026 portable core run passed all 79,881 executions, with 6,314 files skipped and 4,957 excluded. Internationalization has a separate survey. See the [engine results and regression tests](https://github.com/jaxcore/jaxcore-js/blob/main/compatibility/STATUS.md). |
| DOM | [JXDOM](https://github.com/jaxcore/jaxcore-browse/blob/HEAD/native/jxdom/README.md) tests exercise JXQuickDraw, the host that provides a document and rendering. The fixtures include the DOM Level 1 HTML suite from the upstream jsdom project. Standalone jxnode supplies a command-line JavaScript host. See the [DOM test setup](https://github.com/jaxcore/jaxcore-js/blob/main/compatibility/README.md#jsdom-dom-level-1). |

## Node runtime comparison

| Project | JavaScript engine | How it compares to jxnode |
| --- | --- | --- |
| **[Bun](https://github.com/oven-sh/bun)** | JavaScriptCore, Safari’s engine | Implements Node.js built-ins, npm package loading, and Node-API for native `.node` addons. That combination is the closest match to jxnode’s approach. [Runtime](https://bun.com/docs/runtime) · [Node compatibility](https://bun.com/docs/runtime/nodejs-compat) · [Node-API](https://bun.com/docs/runtime/node-api) |
| **[qbun](https://github.com/stencil-hq/dquickts)** | QuickJS (dquickts fork) | Uses libuv for its event loop and implements Node-style child processes and worker threads. Each worker has its own QuickJS runtime and libuv loop. [Child processes](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/child_process.ts) · [Worker threads](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/worker_threads.ts) |
| **[AWS LLRT](https://github.com/awslabs/llrt)** | QuickJS | A lightweight runtime written in Rust for serverless workloads. It implements a subset of Node.js APIs and publishes a compatibility matrix. [LLRT](https://github.com/awslabs/llrt#compatibility-matrix) |
| **[txiki.js](https://github.com/saghul/txiki.js)** | QuickJS-ng | Pairs QuickJS-ng with libuv. Its public API focuses on Web Platform standards and its own `tjs:` modules. [txiki.js](https://github.com/saghul/txiki.js) |
| **[GraalVM Node.js](https://github.com/oracle/graaljs)** | GraalJS | Adapts the Node.js codebase to run on GraalJS. GraalVM offers JVM-based and Native Image distributions. [GraalVM Node.js](https://www.graalvm.org/jdk24/reference-manual/js/NodeJS/index.html) |
| **[Node-ChakraCore](https://github.com/nodejs/node-chakracore)** and **[SpiderNode](https://github.com/mozilla/spidernode)** | ChakraCore and SpiderMonkey | Archived projects that adapted Node.js by implementing parts of V8’s C++ API on another engine. [Node-ChakraCore](https://github.com/nodejs/node-chakracore) · [SpiderNode](https://github.com/mozilla/spidernode) |

To install the CLI once and run the bundled scripts with `jxnode file.mjs`, follow the [step-by-step guide to all five Node.js homepage examples](examples/nodejs-homepage/README.md).

## Build and run on macOS

From this checkout, with Jaxcore JS checked out at `../jaxcore-js`. These are the only Jaxcore repositories needed for the default build:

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

Start by reproducing the package failure and identifying the APIs it uses. Implement that subset, compare it against Node.js 22, and test both the import and the behavior before rerunning the original command. For example, `node:dns` uses libuv for hostname lookup, while `node:zlib` uses native zlib for the one-shot `gzip()` API Vite calls for build-size reporting. [Supported built-ins](doc/host.md#builtin-modules) · [Repository skill](.agents/skills/jxnode-add-builtin/SKILL.md)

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

The macOS Vite 8 production-build experiment uncovered gaps in WebAssembly, event handling, and filesystem compatibility. [WebAssembly and Vite in jxnode](doc/wasm-and-vite.md)

The compatibility runner invokes Vite, Vitest, and the one-worker upstream Vue reactivity suite with the same desktop preload used by the Jest fixture. It also accepts a reference Node.js executable for comparison. These checks run on demand against separately installed checkouts. [Setup and commands](test/compat/tooling.md)
