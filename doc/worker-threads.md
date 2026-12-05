# Worker threads experiment

The Node.js homepage worker example runs in jxnode by default. From the jxnode repository root:

```sh
jxnode examples/nodejs-homepage/threads.mjs
```

Expected output is `Reply from Thread: U09NRSBEQVRB`, followed by process exit 0. The desktop compatibility preload is optional.

## What the experiment proves

The parent reads the local ESM source and starts a dedicated OS thread with libuv. The thread checks its identity against the parent's, creates its own QuickJS runtime and context, and evaluates the same source with `isMainThread` set to false. Pass a string or a fixed-length `SharedArrayBuffer` directly as `workerData`. For a buffer, each runtime gets its own JavaScript wrapper around the same bytes. Create a typed-array view in each runtime to use `Atomics`. Workers can post one string reply through `parentPort`. Growable buffers, typed-array views as input, and objects containing buffers are unsupported.

Run `jxnode test/jaxcore/worker_shared_counter.mjs` to start two workers on one buffer. Each adds 100,000 to the same counter. After both exit, the parent reads its original view and prints `200000`.

The worker drains its promise jobs, frees its runtime and wakes the parent loop through `uv_async_send()`. The parent joins the thread, delivers a posted message, reports an error if the worker failed, and emits `exit`. Delivery happens at completion. A worker that never finishes will keep the process alive. The worker has a minimal ESM environment and can import `node:worker_threads`; filesystem modules, timers, addons, parent-to-worker messaging, and termination are outside this experiment. [Implementation](../host/worker-experiment.c) · [Isolation and shutdown tests](../test/jaxcore/worker_experiment.py)

## Design note for a fuller implementation

1. **Give each worker an owned host and event loop.** Move the active context, module API, timers, exit state, rejection tracking, and outstanding I/O from process globals into an environment owned by one runtime. Initialize the normal module loader per environment. Audit Node-API initialization, cleanup hooks, and native addon's multi-environment support before enabling addons in workers.
2. **Deliver messages while both sides are running.** Give each port an inbound queue and a loop wakeup. Serialize and copy on the sending thread, reconstruct on the receiving thread, and define queue ownership during close. Evaluate QuickJS's existing worker message pipes and serialization for structured-clone and transfer-list coverage. qbun provides a reference for pairing each QuickJS runtime with its own libuv loop. [qbun worker implementation](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/worker_threads.ts)
3. **Define shutdown before expanding the API.** Track startup, online, exit, and close. Provide an interrupt path for CPU-bound code and wake workers blocked in their loop. Join each thread once, release queues and handles, and propagate errors without taking down sibling workers. Define how `ref()` and `unref()` affect parent exit.

The next milestone is a two-way ping/pong with a live worker timer. Verify that the parent receives the reply before worker exit, that terminating a busy worker completes, and that repeated create/terminate cycles leave the parent loop idle.
