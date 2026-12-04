# Node.js homepage examples

These five ES modules are copied from the English Node.js homepage. The included package.json supplies the input for the hash and gzip examples. [Pinned upstream source](https://github.com/nodejs/nodejs.org/blob/19b8d5fd0e565740846e906f3eb5fd75ed421ecd/apps/site/pages/en/index.mdx) · [Upstream MIT license](LICENSE)

## Build and run all five on macOS

These instructions require a source checkout containing this directory and the matching Jaxcore JS checkout at `../jaxcore-js`. Install a C compiler and macOS SDK with zlib (Xcode Command Line Tools), CMake 3.24 or newer, and Git. CMake downloads pinned libuv and llhttp sources on first configure. Node.js, npm, and the desktop preload are optional for these examples.

1. From the jxnode repository root, build and install the CLI. This installs the examples under the same prefix.

   ```sh
   cmake -S . -B build-homepage -DCMAKE_BUILD_TYPE=Release -DQJSNAPI_BUILD_TESTS=OFF -DJXNODE_WASM=OFF -DCMAKE_INSTALL_PREFIX="$HOME/.local"
   cmake --build build-homepage --parallel
   cmake --install build-homepage
   export PATH="$HOME/.local/bin:$PATH"
   ```

   If needed, add the PATH line to your shell profile for future terminals.

2. Copy the installed examples to a writable directory so the gzip script can create its output alongside its input.

   ```sh
   demo=$(mktemp -d)
   cp -R "$HOME/.local/share/jxnode/examples/nodejs-homepage/." "$demo/"
   cd "$demo"
   ```

3. Run each script from that directory.

   | Command | Expected result |
   | --- | --- |
   | `jxnode server.mjs` | In another terminal, `curl -i http://127.0.0.1:3000/` returns HTTP 200 and `Hello World!`. Stop the server with Ctrl-C. |
   | `jxnode tests.mjs` | One assertion passes and one deliberately fails. `echo $?` reports 1. |
   | `jxnode crypto.mjs` | Reads package.json, computes its SHA-1 digest and exits silently with status 0. |
   | `jxnode streams.mjs` | Creates package.json.gz. Verify it with `gzip -dc package.json.gz \| cmp - package.json`. |
   | `jxnode threads.mjs` | Prints `Reply from Thread: U09NRSBEQVRB` and exits with status 0. |

The worker example uses one local ESM worker, string input and one string reply. See the [worker design note](../../doc/worker-threads.md) for the implementation scope.
