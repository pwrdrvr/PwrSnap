# Local Docker repro of the GHA Desktop E2E job

A harness for poking at e2e flakes locally without waiting on
GHA. Builds a Linux container that mirrors the `Desktop E2E`
job with a Bookworm-based Node image, the pinned Rust toolchain,
xvfb, and Electron runtime libraries. It runs `xvfb-run --auto-servernum pnpm run
test:desktop-e2e`.

## Quick start

```bash
# Full suite, current worktree.
./scripts/e2e/run-docker.sh

# Filter to one spec, stress-test 20 iterations (great for
# flake-hunting).
./scripts/e2e/run-docker.sh --test 'source-app filters' --iterations 20

# Reproduce a specific PR's failure without switching worktree.
./scripts/e2e/run-docker.sh --ref origin/fix/foo --iterations 30

# Drop into a shell in the container.
./scripts/e2e/run-docker.sh --shell
```

See `./scripts/e2e/run-docker.sh --help` for the full option list.

The default image tag depends on `Dockerfile.e2e` and `rust-toolchain.toml`,
so edits to either file automatically trigger an image build. If you use
`--image` to specify a tag, pass `--build` to refresh that tag.

You can also invoke the same harness through pnpm from the repository root:

```bash
pnpm test:desktop-e2e:docker
pnpm test:desktop-e2e:docker --test 'source-app filters' --iterations 30
```

## What this runs

This mirrors the Linux GitHub Actions `Desktop E2E` job, not the complete
macOS-local E2E surface. The job runs the root `test:desktop-e2e` script under
`xvfb-run` in a Linux container, so specs that are explicitly macOS-only are
reported as skipped.

At the time this harness was added, a healthy full Linux run reports 38 tests:
23 passed and 15 skipped. The skipped tests are intentional:

- 5 clipboard copy tests that exercise macOS pasteboard behavior
- 4 float-over visibility tests that depend on macOS windowing behavior
- 1 library focus/scroll restoration test marked macOS-only
- 1 region capture test that is macOS-only and opt-in
- 1 menu-bar region selector test marked macOS-only
- 3 tray sizing tests that depend on macOS tray/popover behavior

Use this harness for GHA/Linux/xvfb parity and flake reproduction. Use native
macOS E2Es when validating pasteboard, tray, menu-bar, screen-capture, or other
AppKit-facing behavior.

## Windows launcher and UTF-8 logs

Run the suite on Windows through the repository-owned launcher:

```powershell
pnpm run test:desktop-e2e:windows

# Optional durable log (relative paths resolve from the repository root).
.\scripts\e2e\run-windows.ps1 -LogPath C:\PwrLab\logs\pwrsnap-e2e.log
```

Do not pipe `pnpm.cmd` through `ForEach-Object`, `Tee-Object`, or another
Windows PowerShell 5.1 pipeline to capture the log. Node and Playwright emit
UTF-8, while Windows PowerShell 5.1 can decode native stdout with the active
legacy console code page. UTF-8 bytes for `✓` and `›` then become mojibake such
as `Γ£ô` and `ΓÇ║` before `Tee-Object` ever writes the file.

`run-windows.ps1` sets the console and native-pipeline encodings to UTF-8, then
keeps Playwright output out of the PowerShell object pipeline. Its Node helper
decodes stdout/stderr explicitly as UTF-8, mirrors it live, and writes
`-LogPath` as BOM-free UTF-8. It also sets `CI=1` and disables ANSI color for
this redirected Windows path only; the Playwright `list` reporter and its
Unicode status/separator glyphs remain unchanged.

PowerShell 7 defaults text output to BOM-free UTF-8 and is less likely to show
the original corruption, but use the same launcher under both PowerShell 5.1
and 7 so console output, logs, reporter selection, and exit-code propagation
stay identical. External VM/lab wrappers should invoke this script directly
and let `-LogPath` perform the tee instead of adding an outer pipeline.

## Layout

- `Dockerfile.e2e` — Linux image with Node, Rust, xvfb, and Electron
  runtime libraries (which GHA's ubuntu-latest pulls in via bundled Chrome).
- `run-docker.sh` — wrapper. Handles the bind-mount + named-volume
  + xvfb-run dance, source staging (rsync to a known-mountable
  path), git-ref checkout, iteration loops.
- `README.md` — you are here.

## Why the wrapper rsyncs through a stage dir

Docker engines vary on what host paths they expose to containers:

- Docker Desktop usually mounts `$HOME` automatically.
- Colima mounts only what `~/.colima/<profile>/colima.yaml` lists
  under `mounts:`. With non-default configs, `$HOME` is unavailable.
- Lima/orbstack/nerdctl all have their own quirks.

The wrapper sidesteps the question by rsyncing source to a
`--stage` dir before running. On Colima, point that at something
the VM can see:

```bash
export PWRSNAP_E2E_STAGE=/Volumes/Dev/pwrsnap-e2e-stage
./scripts/e2e/run-docker.sh ...
```

On Docker Desktop the default `/tmp/pwrsnap-e2e-stage` Just
Works.

## Why anonymous volumes for `node_modules`

The script binds source at `/work` and declares anonymous volumes
for every workspace's `node_modules`:

```
-v /work/node_modules
-v /work/apps/desktop/node_modules
-v /work/packages/shared/node_modules
```

Without these, the bind would expose the host's macOS-arm64
node_modules to the Linux container, whose platform-specific
packages (Electron itself, sharp's native slice) do not run there.
The anonymous
volumes are empty on first start; `pnpm install` (which the
wrapper always runs) populates them with Linux-native binaries
that stay invisible to the host.

The named `pwrsnap-pnpm-store` volume persists pnpm's content-
addressable store across container runs so subsequent installs
hit the local CAS instead of npmjs.org.

## Faithfulness caveat — Apple Silicon vs GHA

GHA's `ubuntu-latest` runners are `x86-64` Linux. This harness on
an Apple Silicon host runs `linux/arm64` natively. The
Chromium/GTK code paths under xvfb differ between architectures
— most visibly, arm64 + xvfb hits a `_NET_WM_WINDOW_TYPE_PANEL`
atom-cache complaint and a flood of `g_object_ref/unref:
assertion 'G_IS_OBJECT (object)' failed` errors when PwrSnap
creates `type: "panel"` BrowserWindows (focus-sink, region
selectors). The GHA x86 builds don't show those.

Native Docker is the default because it is much faster and usually enough for
flake hunting. If you need a more faithful x86 reproduction:

```bash
# Requires Docker buildx + qemu installed (Docker Desktop ships
# them; Colima users need `colima start --arch x86_64` or qemu).
./scripts/e2e/run-docker.sh --platform linux/amd64 --build ...
```

Expect 5-10× slower runs, but better signal for x86-specific
flakes.

For most purposes the arm64 native run surfaces enough timing-
sensitive flakes (the bulk of E2E breakage). Just keep in mind
that "renderer crashes with GLib errors" is an arm64-emulation
artifact, not a GHA bug.

The native run is also the right place to regenerate the Linux
visual-regression goldens: they render the same on both
architectures, so it needs no `--platform` (see CONTRIBUTING.md
§"Visual-regression goldens").

## When NOT to use this

- For fast unit tests: just `pnpm test` locally.
- For confirming a fix on real hardware: open a PR and watch CI.
  CI is the source of truth.
- For investigating non-flake failures: the host's `pnpm
  --filter @pwrsnap/desktop test:e2e` is faster (no Docker
  startup, native arm64 binaries, no xvfb) and surfaces the
  same logic bugs.

The harness shines when you need to:

- Reproduce a flake at a higher rate than CI (`--iterations 30`)
- Test against a specific git ref without switching worktree
  (`--ref origin/foo`)
- Confirm an xvfb-specific issue isn't host-display dependent
- Surface a Linux-specific behavior that doesn't happen on Mac
