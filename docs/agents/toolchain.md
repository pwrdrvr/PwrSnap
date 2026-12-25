# Agent rules for local workloads and toolchain setup

The root [AGENTS.md](../../AGENTS.md) summarizes these rules and says when to
read this guide.

## CPU reservations for local workloads

Use PwrAgent CPU Reservations for substantial local workloads such as test
suites, lint/typecheck passes, builds, and benchmarks, or when the operator
explicitly requests a reservation. Routine work such as Git inspection,
small checks, and normal dev launches can start directly.

### Budget tiers

Discover this machine's CPU pool with `resource_checkout_discover` and read
`sharing.capacity`:

- **Focused work (`4` CPUs, i.e. `min(4, capacity)`):** single-project or
  single-file Vitest runs (`pnpm test --project shared --maxWorkers=4`,
  `pnpm test <file> --maxWorkers=4`), focused lint (`OXLINT_THREADS=4 pnpm lint:syntax`,
  `OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:typed`), `GOMAXPROCS=4 pnpm typecheck`,
  `pnpm check:renderer-bytecode`, and single-crate Rust checks/tests
  (`pnpm test:mcp` or `cargo check`/`cargo test` on `crates/pwrsnap-mcp`).
  Do not inflate a sequential chain of focused commands into a heavy-work
  checkout; keep the grant at `4` CPUs.
- **Heavy workspace work (`min(8, max(1, capacity - 2))` CPUs — `8` on an
  18-core host, never `16 of 18`):** `pnpm build`, `pnpm build:native`, full
  multi-project `pnpm test`, full `pnpm lint`, `pnpm test:desktop-e2e`, and
  cold Rust release builds. Capping heavy work at `8` CPUs avoids starving
  concurrent threads, linkers, and the OS on a shared workstation.
- **Timed benchmarks (full `sharing.capacity`, exclusive/uncontested):**
  reserve the full discovered `sharing.capacity` only when running isolated
  timed benchmarks (such as `pnpm check:benchmark`) that require an otherwise
  idle host, and never cap the measured process.
- **Local fallback (`4` CPUs, capped to host logical CPUs):** when
  `resource_checkout_*` tools are unavailable or no active grant matches
  outside CI, keep local worker/thread caps at `4` CPUs and run expensive
  commands sequentially.

### Parallelism flags and environment variables

Match command parallelism to the granted CPU budget:

- **Vitest / Node / bundlers:** pass `--maxWorkers=<N>` (or set
  `VITEST_MAX_WORKERS=<N>`), plus `ROLLDOWN_WORKER_THREADS=<N>` and
  `UV_THREADPOOL_SIZE=<min(4, N)>`.
- **Oxlint and native TypeScript 7 (`tsgo`):** set `OXLINT_THREADS=<N>` for
  `pnpm lint:syntax`. For `pnpm lint:typed`, split the budget between
  `OXLINT_THREADS` and `GOMAXPROCS` (e.g. `OXLINT_THREADS=2 GOMAXPROCS=2` on
  a 4-CPU grant, minimum `1` each on a 1-CPU host). For `pnpm typecheck`,
  set `GOMAXPROCS=<N>` (and `--checkers <N>` when overriding).
- **Cargo and Rust (`crates/pwrsnap-mcp`):** set `CARGO_BUILD_JOBS=<N>`,
  `RUST_TEST_THREADS=<N>`, `RAYON_NUM_THREADS=<N>`, and
  `TOKIO_WORKER_THREADS=<N>`. Use `RUSTC_WRAPPER=sccache` when `sccache` is
  available. Leave `codegen-units` and `RUSTFLAGS` untouched so compilation
  caches and release profiles stay deterministic.

### Automatic local budget enforcement (outside CI)

PwrAgent publishes active local machine-CPU grants under
`<pwragentRoot>/runtime/machine-cpu-budgets/*.json` (where `<pwragentRoot>`
is `PWRAGENT_HOME` or `~/.pwragent`). Repository entrypoints (`pnpm test`,
`pnpm test:watch`, direct `vitest --config vitest.workspace.ts`,
`pnpm lint:syntax`, `pnpm lint:typed`, `pnpm typecheck`, `pnpm build`,
`pnpm build:native`, `pnpm test:mcp`, and `pnpm check:renderer-bytecode`)
read this budget through `scripts/local-cpu-budget.mjs` automatically:

1. Skips capping whenever `CI` is truthy (`CI` set and not `"0"`/`"false"`).
2. Resolves in order: `PWRAGENT_CPU_BUDGET` → active grant matching
   `PWRAGENT_THREAD_ID` (and optional `PWRAGENT_BACKEND`), or deepest
   matching directory when `PWRAGENT_THREAD_ID` is unset (rejecting sibling
   prefix matches and never inheriting another thread's grant when
   `PWRAGENT_THREAD_ID` is set) → `4`-CPU local fallback capped to host
   logical CPUs.
3. Preserves explicit CLI flags (`--maxWorkers`, `--threads`, `--checkers`,
   `--singleThreaded`) and caller-provided environment variables.

Still pass explicit flags and env caps when invoking raw `cargo`, `vitest`,
`oxlint`, or external tools outside these entrypoints.

### Checkout steps

1. Discover this machine's CPU pool with `resource_checkout_discover`. Cap the
   job's parallel worker count at the budget tier above (bounded by
   `sharing.capacity`), request that worker count as explicit `units`, and
   give a realistic `expectedDurationMs` (the pool uses `backfill` queuing,
   so honest short estimates start sooner). Hold one checkout per resource at
   a time — release first before requesting a larger grant.
2. In Code Mode, use `resource_checkout_acquire` and start the job once it
   returns a grant. Keep the grant until the process exits, including when
   the command launcher returns a running session. Pass the returned
   `releaseAction` to `resource_checkout_action` in a `finally` block.
3. Outside Code Mode, call `resource_checkout_action` with `kind: request`
   and an `idempotencyKey`. If queued, call `resource_checkout_wait` with the
   same resource ID and key plus a continuation, then end the turn (never
   sleep, loop, or poll `resource_checkout_status`). Start the job once
   granted, extend before `deadlineAt` if needed, and release the grant when
   it exits (even on failure).

## Dependencies and tooling

- Node version pinned in `.nvmrc` (currently `v24.24.0`, Node 24 LTS matching
  Electron 44's Node 24 major). Every GitHub Actions job asks for `^24.24.0`, the same range,
  so a runner uses the 24.x already in its tool cache. Move `.nvmrc` and the
  workflow pins together.
- Package manager: `pnpm@12.13.0` (set in root `package.json`'s
  `packageManager` field).
- Electron + electron-vite versions pinned in `apps/desktop/package.json`,
  matching PwrAgnt for tool consistency.

## Node / native module ABI hygiene

PwrAgent puts the Node version pinned in `.nvmrc` on `PATH` when a thread
starts. From the repo root, compare `node --version` with `.nvmrc` and run
`node scripts/check-node-version.mjs` once at thread start. The script also
checks the active executable's location on macOS and Linux outside CI when
the nvm directory exists. A Node executable outside that directory can fail
the check even when its version matches. If the version matches and the
script passes, run `node` and `pnpm` directly for the rest of the thread.

On macOS or Linux, if the versions differ or the script rejects the
executable's location, prepend the pinned Node bin directory to `PATH`.
Use the configured `NVM_DIR` when it is nonempty, or `$HOME/.nvm` by default.
For example, from the repo root:

```bash
PATH="${NVM_DIR:-$HOME/.nvm}/versions/node/$(cat .nvmrc)/bin:$PATH" pnpm install
```

For several commands in the same shell, export that `PATH` once from the
repo root before changing directories. If the nvm directory is reached
through a symlink, set `NVM_DIR` to its physical path (`pwd -P` in that
directory) before retrying so it matches Node's resolved executable path.

If the versions differ on Windows, select the installed Node directory in
the current PowerShell session. If the pinned Node is missing, nvm-windows
requires the explicit version from `.nvmrc` to install it. The `nvm use`
command changes a shared junction and can require elevation. Corepack and
pnpm use `.cmd` shims:

```powershell
$nodeVersion = (Get-Content -LiteralPath .nvmrc -Raw).Trim().TrimStart('v')
nvm install $nodeVersion # Only if the pinned Node is missing
$nodeDir = Join-Path $env:NVM_HOME "v$nodeVersion"
$env:Path = "$nodeDir;$env:Path"
corepack.cmd enable
pnpm.cmd install
```

The [dev script](../../apps/desktop/scripts/dev.mjs) exits before launching
Electron when `process.version` fails the `^<.nvmrc>` check. Homebrew Node 26
can also break jsdom tests that access `localStorage`. Using the wrong Node
version can cause ABI mismatches in native modules built for a specific
Node ABI.

The root [preinstall script](../../scripts/check-node-version.mjs) applies
the same caret range, which accepts the pinned version and later versions
of the same major. The range lets CI use a compatible cached Node release.
Do not bypass the preinstall check.

PwrSnap's native addons (better-sqlite3 and sharp) are N-API, so one prebuilt
binary loads in system Node and in Electron alike, and there is no
`NODE_MODULE_VERSION` to rebuild for. `pnpm rebuild:electron-native` now only
builds the platform helpers (`build-native.mjs`, the same as `build:native`).
The name is kept because tooling outside this repo, including the PwrSuiteLab
PwrSnap workload, runs it.

## Linux sandbox setup

Install and desktop dev/preview warn when Electron's setuid helper is not
root-owned with mode 4755. The warning is advisory: user namespaces may allow
launch without it. For the fatal SUID sandbox error, use
`pnpm fix:linux-sandbox`; it resolves this checkout's Electron helper and uses
sudo only for chown/chmod. Do not run the app as root or disable its sandbox.
Run `pnpm check:linux-sandbox` from the repository root for a read-only advisory
check. Both commands
safely no-op on non-Linux platforms. The helper may need repair after
reinstallation or Electron replacement. This fixes permissions,
not renderer/window visibility or host mount/security policy.

Keep a separate `pnpm install` per checkout/worktree. Root `node_modules` alone
cannot supply a fresh workspace's package-local dependency links. Sharing
package node_modules can resolve workspace imports into the donor checkout,
and installs/native staging then mutate shared dependencies. A symlink to the
same repaired helper inherits its permissions but is not a complete setup fix.
