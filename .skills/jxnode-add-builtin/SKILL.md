---
name: jxnode-add-builtin
description: Trace how jxnode loads Node.js modules and npm packages, diagnose missing host APIs, and add or extend a Node.js built-in in this repository.
---

# Understand and extend the jxnode host

## Follow a script through the runtime

The CLI creates a Jaxcore JS (QuickJS) context, installs native operations, evaluates the embedded host JavaScript, and drives the libuv event loop and pending JavaScript jobs. Start in [host/main.c](../../host/main.c) for startup, asynchronous callbacks and native module loading. For a module-resolution problem, trace the requested specifier through the loaders and built-in registry in [host/bootstrap.js](../../host/bootstrap.js). Node-API support lets the runtime load compiled addons. JavaScript packages use the host’s built-ins as well as code resolved from disk. [Host and module reference](../../doc/host.md)

The plain CLI includes the built-ins used by the five homepage examples. With `-r jxnode-node-compat`, the [desktop preload](../../host/node-compat/index.cjs) enables the [platform adapters](../../host/platform.js) and registers additional package-backed implementations. Check which implementation a failing caller actually receives before changing either layer.

## Add a missing built-in or method

1. Reproduce the specific package operation with the installed package version and original preload options. Compare the same operation with the repository’s Node.js 22 reference. Record the first failing import, export or method call. A package installed from npm normally belongs in `node_modules`. A specifier such as `node:dns/promises` belongs to the host.
2. Find a neighboring implementation. For example, DNS lookup connects a callback and promise facade to libuv. For a new module, follow the built-in registry’s naming conventions and verify the public listing in `module.builtinModules`. Most modules allow bare and `node:` spellings. Prefix-only modules such as `node:test` must leave the bare package name available. For an existing module, extend its exports and check the CommonJS and ES module forms the caller uses.
3. Reuse an existing host operation where possible. When a new native backend is needed, wire it into the host executable in [CMakeLists.txt](../../CMakeLists.txt). For asynchronous work, retain the callback and inputs through completion, invoke JavaScript on the host thread via its callback dispatcher, and release resources on both success and error. Check whether a preload replaces the export or a build option controls its backend.
4. Rebuild the executable after editing embedded JavaScript or native code. Add a focused regression under [test/jaxcore](../../test/jaxcore/) and register it with CTest. Compare observable behavior with Node, including results, errors and callback or promise completion. From the checkout, an existing ESM regression can be run with:

   ```sh
   cmake --build build-command --target jxnode --parallel
   ctest --test-dir build-command --output-on-failure -R '^js_esm$'
   ```

5. Run the new test and retry the original package operation. Use the [Jest verifier](../../test/compat/jest/verify.py) or [Vite fixture](../../test/compat/vite8/README.md) when the change affects those paths. Update the [built-in coverage table](../../doc/host.md#builtin-modules) with the implemented subset, preload requirements and any platform dependency.
