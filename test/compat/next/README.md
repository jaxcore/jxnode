# Next.js production server fixture

The Pages Router page renders the value supplied in the query string through
getServerSideProps. Build once with Node.js, then exercise the same build with
each runtime. Run these commands from this directory with an unused local port
(default 3197, override with PORT).

```sh
npm ci --ignore-scripts --no-audit --no-fund
NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next build
node verify.mjs
node verify.mjs ../../../build-command/jxnode
```

For the desktop run, first install the [compatibility preload](../tooling.md).

```sh
node verify.mjs ../../../build-command/jxnode -r "$PWD/../jest/node_modules/jxnode-node-compat"
```

The Node-based verifier launches the stock Next.js production CLI under the
selected runtime and checks the server-rendered HTML for two concurrent requests.

| Runtime on macOS arm64 | Observed with Next.js 16.5.0 |
| --- | --- |
| Node 24.19.0 | Production build passed. Both responses rendered their own values. |
| jxnode (reports v22.23.4) | Exited loading the bare CommonJS module path in dist/server/require-hook.js. |
| jxnode with desktop preload | Exited at os.availableParallelism() in dist/server/config-shared.js. The preloaded os module has no such function. |

Setting CIRCLE_NODE_TOTAL=2 for a diagnostic preloaded launch skips the CPU
count lookup. Startup then fails importing node:inspector from
dist/server/node-environment-extensions/console-dim.external.js.
