# WebAssembly and Vite in jxnode

Vite is a compatibility test for jxnode. A single production build exercises module loading, a WebAssembly dependency, Node.js APIs, and a native bundler. When it fails, we can trace the failure to an API that other packages may also need. Whether jxnode is a practical choice for day-to-day Vite development is still an open question.

## What the build uncovered

Vite 8.3.8 embeds the WebAssembly version of `es-module-lexer`. On macOS, Jaxcore JS executes Vite’s JavaScript, and `jxwasm` supplies the `WebAssembly` API through a signed JavaScriptCore helper. A diagnostic build confirmed that Vite compiled and instantiated the same 11,800-byte module shipped in `es-module-lexer` 2.3.2. Packages can also use the bridge directly. [macOS build instructions](building.md#macos-webassembly)

Getting past the lexer exposed two gaps in Node.js compatibility. Vite’s CLI needed `EventTarget` and `CustomEvent`, which the desktop compatibility preload now supplies. Loading a Vue plugin config then exposed a missing callback form of `fs.unlink`: Vite uses it to remove its temporary bundled config. The fix reuses the filesystem operation behind `fs.promises.unlink`.

## Verified scope

On macOS arm64, the unmodified Vite 8.3.8 CLI completed a production build of the two-module fixture under jxnode with the desktop preload and with Node unavailable on `PATH`. The emitted HTML and JavaScript matched Node 22 byte for byte, and the built counter passed its click check. npm installed the dependencies and Node 22 supplied the reference build. [Fixture and reproduction commands](../test/compat/vite8/README.md)

A separate build of a Vue single-file counter used Vite’s default config loader and the stock Vue plugin. It transformed 28 modules and also matched Node 22’s output byte for byte. Development server startup, hot module replacement, recovery after an edit error, and `vite preview` remain open compatibility checks.

A repeat production build into the populated fixture output directory fails during cleanup. Vite calls `fs.rmSync(path, { recursive: true, force: true })`, which the host does not yet implement. A build into a fresh directory passes the counter interaction check.
