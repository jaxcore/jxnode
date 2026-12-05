# Worker threads experiment

The Node.js homepage worker example runs in jxnode by default. From the jxnode repository root:

```sh
jxnode examples/nodejs-homepage/threads.mjs
```

Expected output is `Reply from Thread: U09NRSBEQVRB`, followed by process exit 0. The desktop compatibility preload is optional.

## What the experiment proves

The parent reads the local ESM source and starts a dedicated OS thread with libuv. The thread checks its identity against the parent's, creates its own QuickJS runtime and context, and evaluates the same source with `isMainThread` set to false. Pass a string or a fixed-length `SharedArrayBuffer` directly as `workerData`. For a buffer, each runtime gets its own JavaScript wrapper around the same bytes. Create a typed-array view in each runtime to use `Atomics`. Workers can post one string reply through `parentPort`. Growable buffers, typed-array views as input, and objects containing buffers are unsupported.

Run `jxnode test/jaxcore/worker_shared_counter.mjs` to start two workers on one buffer. Each adds 100,000 to the same counter. After both exit, the parent reads its original view and prints `200000`.

Erik Arvidsson’s [Multithreaded JavaScript](https://blog.arv.tools/archives/2026/11/02/18.35.20/) inspired this experiment with shared memory in jxnode workers.

The worker drains its promise jobs, frees its runtime and wakes the parent loop through `uv_async_send()`. The parent joins the thread, delivers a posted message, reports an error if the worker failed, and emits `exit`. Delivery happens at completion. A worker that never finishes will keep the process alive. The worker has a minimal ESM environment and can import `node:worker_threads`; filesystem modules, timers, addons, parent-to-worker messaging, and termination are outside this experiment. [Implementation](../host/worker-experiment.c) · [Isolation and shutdown tests](../test/jaxcore/worker_experiment.py)

## Image filtering on Apple M1 Max

The Sobel benchmark applies the same edge filter to a grayscale image on the main thread or with 2, 4, or 8 fresh workers. Each worker reads from the same source image and writes its own stripe of output rows into the shared buffer. At 1280 × 720, four workers processed the image 3.51× faster than the main thread and eight workers reached 6.27×. For the 64 × 36 thumbnail, the main thread finished fastest. [Benchmark source](../bench/worker-image.mjs)

| Image size | Main thread | 2 workers | 4 workers | 8 workers |
| --- | ---: | ---: | ---: | ---: |
| 64 × 36 | 0.50 ms | 1.73 ms | 1.84 ms | 2.09 ms |
| 320 × 180 | 13.10 ms | 8.36 ms | 5.23 ms | 3.82 ms |
| 1280 × 720 | 212.10 ms | 114.89 ms | 60.38 ms | 33.85 ms |

Each cell is the median of 10 timed runs after one warm-up per configuration, with the starting configuration rotated each round. Worker timings include startup through exit. Image decoding, buffer setup, and output checks happen outside the timed interval. Every run matched the single-thread reference byte for byte.

To repeat the 720p measurement from the repository root, set `image` to a JPEG path (the recorded run used `violin-studio.jpg`). The benchmark prints all 10 timings per configuration in milliseconds.

```sh
image=/path/to/image.jpg
workdir=$(mktemp -d)
ffmpeg -loglevel error -i "$image" -vf scale=1280:720 -frames:v 1 -f rawvideo -pix_fmt gray "$workdir/image.gray"
./build-command/jxnode bench/worker-image.mjs "$workdir/image.gray" 1280 720
```

## Design note for a fuller implementation

1. **Give each worker an owned host and event loop.** Move the active context, module API, timers, exit state, rejection tracking, and outstanding I/O from process globals into an environment owned by one runtime. Initialize the normal module loader per environment. Audit Node-API initialization, cleanup hooks, and native addon's multi-environment support before enabling addons in workers.
2. **Deliver messages while both sides are running.** Give each port an inbound queue and a loop wakeup. Serialize and copy on the sending thread, reconstruct on the receiving thread, and define queue ownership during close. Evaluate QuickJS's existing worker message pipes and serialization for structured-clone and transfer-list coverage. qbun provides a reference for pairing each QuickJS runtime with its own libuv loop. [qbun worker implementation](https://github.com/stencil-hq/dquickts/blob/6a051e88d97c0c9fdeb8c204b97d14d641ccf557/node/lib/node/worker_threads.ts)
3. **Define shutdown before expanding the API.** Track startup, online, exit, and close. Provide an interrupt path for CPU-bound code and wake workers blocked in their loop. Join each thread once, release queues and handles, and propagate errors without taking down sibling workers. Define how `ref()` and `unref()` affect parent exit.

The next milestone is a two-way ping/pong with a live worker timer. Verify that the parent receives the reply before worker exit, that terminating a busy worker completes, and that repeated create/terminate cycles leave the parent loop idle.
