# ZPLC for the Wildcat simulator

The Worker ships the Structured Text compiler and WebAssembly runtime from
[ZPLC 2.0.1](https://github.com/eduardojvieira/ZPLC/tree/b247238e3268c487fd42b1ac9d563a7236ba71b1)
under the [MIT license](LICENSE). These artifacts are checked in so ordinary
development, tests and deployment need only the Worker's npm dependencies.

- `compiler.js` bundles `compileToBinary` and `parse` from `packages/zplc-compiler`
  as an ES module. The compiler produces the program image and debug map.
  The debugger uses the parser to resolve enum labels and constants. `compiler.d.ts` describes
  the subset of the upstream API used here and is maintained by hand.
- `runtime.wasm` is built with upstream's `tools/wasm-core/build.ts`. It runs
  the program image in 4 MiB of fixed linear memory. Its only imports are the
  host clock, logging and three persistence functions. It has no socket access.
- `runtime.json` records the upstream commit, version, toolchain and SHA-256 hashes of both artifacts.
  Its `debug` section comes from a small wasm32 layout probe built against
  the same headers. It records the breakpoint and force limits, the offset
  of the last run's instruction charge and how many bytes of execution state
  precede the VM's code pointer. Interrupted scans save that prefix alongside
  the process images. Program pointers always come from the current loader.

## Refresh both artifacts

From `worker/`, run `npm ci` and then `npm run build:zplc`. The
[build script](../../scripts/build-zplc.mjs) verifies the pinned source archive's
SHA-256 before extracting it with `tar`. Rebuilding also requires Bun, Clang
with the wasm32 target and `wasm-ld` on PATH. This build used Bun 1.5.0,
Apple Clang 21.0.0, LLD 21.1.8 and esbuild 0.28.2. Other toolchains may
produce different bytes.

To try a trusted local fork, run `npm run build:zplc -- /path/to/ZPLC`.
The build runs the checkout's own script and records its Git revision and
tracked changes. For a permanent upgrade or fork, update the URL, commit and
archive digest in the build script, refresh the source link above and rebuild
from the pin. Check the license and declarations, then run `npm run check`
and `npm test` before committing the compiler, runtime and manifest together.

The [Worker adapter](../../src/zplc.ts) uses the single-task core API,
the four process memory regions and the system registers in `zplc_isa.h`.
Check those interfaces and the [debug map reader](../../src/debug.ts) when
changing the upstream revision. The manifest records `compilerSha256` for
the full bundle and `compilerCoreSha256` for a build exporting only
`compileToBinary`. The latter and the Wasm hash identify the scenario version.
Changing either resets ZPLC checkpoints on next load. Adding the parser
export for monitoring preserves existing Structured Text checkpoints.
