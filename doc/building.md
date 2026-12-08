# Building JXNode

The [macOS quickstart](../README.md#build-and-run-on-macos) builds the
standalone JXNode executable and runs the unmodified Node.js homepage server.
The verified configuration is macOS on Apple silicon with the
[`jxscript-v0.0.1` source checkout](https://github.com/jaxcore/jxscript/tree/jxscript-v0.0.1).
Linux, Windows, and Intel macOS are outside this clean-checkout verification.

## Prerequisites

| Requirement | Used for |
| --- | --- |
| JXScript source | Place the tested checkout at `../jxscript` or set `QJSNAPI_QUICKJS_DIR` to an absolute path. |
| Git and CMake 3.24 or later | Configure the project and fetch dependencies. CMake presets require 3.25 or later and use Ninja. |
| Xcode Command Line Tools | Build on macOS with Apple Clang and the macOS SDK. The CLI uses the SDK’s zlib. |
| Network access at configure time | Fetch libuv v1.51.0 and llhttp v9.4.3. For an offline build, point `FETCHCONTENT_SOURCE_DIR_LIBUV` and `FETCHCONTENT_SOURCE_DIR_LLHTTP` to local copies of those versions. |
| Node.js 22.23.4 and Python 3 | Optional for development tests. The default CLI and homepage server don’t need them. |
| C++17 compiler | Used by the C++ addon suites and the optional macOS WebAssembly bridge. |

### macOS WebAssembly

The quickstart configures `JXNODE_WASM=OFF` to build with JXNode and JXScript
alone. To enable WebAssembly on macOS, place a compatible `jxwasm` checkout
alongside them and configure with `-DJXNODE_WASM=ON`. Use
`-DJXNODE_WASM_DIR=/path/to/jxwasm` to select another checkout. The build
needs the macOS C++ and Objective-C++ toolchain. Keep the installed
`jxwasm-helper` beside the `jxnode` executable.
[Verified Vite configuration](wasm-and-vite.md)

## Development build and tests

From the JXNode root with the matching JXScript checkout:

```sh
cmake -S . -B build-command -DCMAKE_BUILD_TYPE=Release \
  -DQJSNAPI_QUICKJS_DIR="$PWD/../jxscript"
cmake --build build-command --parallel
ctest --test-dir build-command --output-on-failure
```

With reference Node.js on PATH, these commands load the same test addon and
print `world`:

```sh
node -e "console.log(require('./build-command/addons/hello.node').hello())"
./build-command/jxnode -e "console.log(require('./build-command/addons/hello.node').hello())"
```

Set `QJSNAPI_NODE` to the reference Node.js executable if it is outside PATH.
The existing presets include `unix-debug`, `unix-release`, `unix-asan`, and
`unix-tsan`. Pass the same JXScript source option when configuring a preset.
The inherited Windows Zig presets require a sibling `quickjs-build` checkout
for the toolchain file.

## Options

| Option | Effect |
| --- | --- |
| `QJSNAPI_QUICKJS_DIR` | JXScript source directory used for the build and installed engine headers. |
| `QJSNAPI_BUILD_TESTS` | ON by default. Set OFF to build and install without test addons or CTest fixtures. |
| `QJSNAPI_NODE_ADDON_API_TESTS` | ON by default when building tests. Includes the C++ addon suite. |
| `QJSNAPI_BUILD_SHARED` | ON by default. Builds the shared Node-API library as well as the static libraries. |
| `QJSNAPI_INSTALL_HOST` | ON by default. Installs the CLI and homepage examples. |
| `JXNODE_WASM` | Optional macOS WebAssembly bridge. |
| `JXNODE_JAXCORE_FILE` | OFF by default. Requires a separate Jaxcore Libraries checkout. |
| `QJSNAPI_SANITIZE`, `QJSNAPI_TSAN` | Optional sanitizer builds. ASan/UBSan and TSan are mutually exclusive. |

## Installing

After configuring as in the quickstart, build all configured targets before
installing to a user-owned prefix:

```sh
cmake --build build-homepage --parallel
cmake --install build-homepage --prefix "$HOME/.local"
```

The CLI is installed at `$HOME/.local/bin/jxnode`. The same prefix contains
the native headers and libraries, CMake embedding metadata, and the homepage
examples under `share/jxnode/examples/nodejs-homepage/`.
[Run the installed examples](../examples/nodejs-homepage/README.md) · [Embedding and linking](embedding.md)

## Release packages

The **JXNode macOS arm64 release package** workflow builds with the pinned
JXScript 0.0.1 commit and uploads the ZIP and SHA-256 checksum as a workflow
artifact. Run it manually from Actions or push a matching version tag such
as `jxnode-v0.0.1`. A run on a matching tag publishes the GitHub release with
the ZIP and checksum after the package passes its smoke tests. To publish
from an existing tag, open **Actions → JXNode macOS arm64 release package →
Run workflow**, select `master`, and enter the tag in **Existing JXNode tag
to build and publish**. The job checks out that tag for the build. Leave
the field blank to build and upload artifacts for inspection.
The inherited quickjs-napi CI matrix remains available for manual use and
still needs to be adapted to the JXScript source tree.
