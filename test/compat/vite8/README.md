# Stock Vite 8 host baseline

The target is for jxnode to run Vite 8.3.8's production build using its embedded WASM lexer. This two-module app uses the default build pipeline with a relative asset base. The lockfile also pins es-module-lexer 2.3.2 for an independent parser check and a byte-for-byte reference for the embedded WASM.

## Reference run

Run from this directory with Node 22 and npm on the path.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node lexer.cjs
node node_modules/vite/bin/vite.js build --base=./
node verify.mjs
node -r ./trace.cjs node_modules/vite/bin/vite.js build --base=./
node verify.mjs
```

On macOS arm64, Node 22.23.2 passed after a clean lockfile install. The standalone lexer returned imports `./dep.js` and `./lazy.js` and exports `value` and `later`. The separate diagnostic build observed Vite compile the exact 11,800-byte lexer and instantiate that module. Both builds emitted `assets/index-pLwDxNGx.js`. The verifier loads the bundle referenced by the emitted HTML and checks that its click handler changes the button from **Count 0** to **Count 1** using a minimal DOM fixture.

## Integrated macOS host

With the sibling `jxwasm` checkout, the macOS build packages `jxnode` and its signed `jxwasm-helper` together in `bin/`. The installed host passes the standalone lexer check. With the locked desktop compatibility preload, it also passes the stock production build. The emitted HTML and JavaScript matched Node 22 byte-for-byte, and the built button passed the interaction check.


Prepare the desktop compatibility preload as described in [the tooling checks](../tooling.md). From this directory:

```sh
outdir=$(mktemp -d)
runtime=../../../build-command/jxnode
preload="$PWD/../jest/node_modules/jxnode-node-compat"
"$runtime" -r "$preload" lexer.cjs
"$runtime" -r "$preload" node_modules/vite/bin/vite.js build --base=./ --outDir "$outdir"
```

## Before integration

| Runtime on December 3, 2026 | Standalone lexer | First production-build failure |
|---|---|---|
| Pre-integration jxnode, plain | WebAssembly undefined | Missing `node:perf_hooks` |
| Pre-integration jxnode, desktop preload | WebAssembly undefined | WebAssembly undefined during bundled lexer initialization |
| Temporary macOS WASM prototype, plain | Passed | Missing `node:perf_hooks` |
| Temporary macOS WASM prototype, desktop preload | Passed | Missing `EventTarget` in Vite's CLI |

Both jxnode binaries reported `process.version` as `v22.23.4`. To compare the plain launch, omit `-r "$preload"`. For a WASM-enabled build, add `-r "$PWD/trace.cjs"` after the desktop preload in a separate diagnostic run. The prototype logged both successful lexer compilation and instantiation before reaching the missing `EventTarget`. For a successful host build, verify its emitted entry with the reference Node runtime:

```sh
node verify.mjs "$outdir/index.html"
```
