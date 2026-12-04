# Reproduce the Vite and Vue checks

These commands run the tooling CLIs directly. The runner prints the command, installed Vite and Vitest versions, exit status, and elapsed time. On macOS and Linux it also reports peak RSS for the runtime process. That measurement covers worker threads in the same process. Separate child processes can have their own memory use.

## Prepare jxnode

From the jxnode checkout, with Jaxcore JS at `../jaxcore-js`:

```sh
cmake -S . -B build-command -DCMAKE_BUILD_TYPE=Release
cmake --build build-command --target jxnode --parallel
(cd test/compat/jest && npm ci --install-links --ignore-scripts)
python3 test/compat/jest/verify.py
```

The fixture installs the desktop preload from the jxnode checkout and pins its npm dependencies in the lockfile. The Vite and Vue probes use this preload directly. The native HTTP and gzip modules use libcurl and zlib for the build target when CMake finds them. [Build prerequisites](../../doc/building.md#prerequisites)

## Vite and Vitest from Vue Counter

Install the fixture’s locked dependencies with `npm ci` in its directory. The Vue Counter project uses the sibling Jaxcore Build CLI checkout as a local development dependency. The versions used for the compatibility checks are Vite 7.3.8 and Vitest 3.2.7. [Vue Counter project](https://github.com/jaxcore/jaxcore-interface/tree/HEAD/examples/web-examples/counter-vuejs)

```sh
python3 test/compat/run_tooling.py \
  --vite-project ../jaxcore-interface/examples/web-examples/counter-vuejs
```

This runs both `vite build` and `vitest run` directly and writes build output to a temporary directory.

Add `--vite-js-lexer` to run a second Vite 7 build in the same probe. The runner copies Vite into the temporary directory and swaps its bundled WebAssembly lexer for the matching installed `es-module-lexer/js` entry point. The switch uses Vite 7’s bundle layout and checks that the bundled version matches the installed lexer before editing the copy. [ES Module Lexer JavaScript build](https://github.com/guybedford/es-module-lexer#csp-asmjs-build)

Use `--vite-js-lexer --vite-esnext` to also test unminified ESNext output. This adds `--target esnext --minify false` to the extra build, bypassing esbuild for the Vue Counter HTML fixture. The plain Vite build of this fixture produces `index.html`. Its Jaxcore Interface application bundle is built separately by Jaxcore Build.

## One-worker upstream Vue reactivity suite

Use Vue Core revision `7de9e41b61b2d890fd4be408068da75cbeb05709` with dependencies installed from its lockfile using the pnpm version in its package manifest. That checkout has Vitest 4.1.11 and Vite 8.3.8. [Vue Core revision](https://github.com/vuejs/core/commit/7de9e41b61b2d890fd4be408068da75cbeb05709)

```sh
git clone https://github.com/vuejs/core.git ../vue-core
git -C ../vue-core checkout --detach 7de9e41b61b2d890fd4be408068da75cbeb05709
(cd ../vue-core && pnpm install --frozen-lockfile)
python3 test/compat/run_tooling.py --vue-checkout ../vue-core
python3 test/compat/run_tooling.py --vue-checkout ../vue-core --node /absolute/path/to/node
```

Both commands select the `unit` project, one worker, and `packages/reactivity`. Use Node.js 22.23.4 for the reference run. The runner clears `NODE_OPTIONS` for both runtimes and applies the desktop preload to jxnode. Compare memory and elapsed time after both runtimes complete the suite with the same test counts. A startup failure reports compatibility progress only.

You can supply both checkout arguments in one call. The runner tries every selected command and exits nonzero if any fails. Use `--jxnode` to select another build and `--timeout` to change the per-command timeout.
