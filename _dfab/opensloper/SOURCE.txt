# OpenSloper browser engine

`worker.js` and `engine_lib.wasm.gz` are the OpenSloper Design browser worker and WebAssembly module from the 0.10 web release. The WebAssembly file is stored with gzip compression for DFAB’s single-file build. DFAB runs the engine in a local worker and passes the selected design and measurements through its JSON-RPC API.

The engine and worker’s OpenSloper code use GPLv3 or later. The license text is included here. Build instructions and source are available in the [OpenSloper 0.10.0 web engine directory](https://github.com/opensloper/opensloper/tree/v0.10.0/web/engine) and [browser worker source](https://github.com/opensloper/opensloper/blob/v0.10.0/web/src/engine/worker.ts).

`editor-assets.zip` contains the public OpenSloper Design 0.10 web editor assets from `opensloper.com/design`. The [matching editor source](https://github.com/opensloper/opensloper/tree/v0.10.0/web) is GPLv3 or later under the included license. The adjacent `dfab-bridge.mjs` is the source of the DFAB editor adapter. It applies the selected profile and sends saves to browser storage, a local file, or the connected Drive file.
