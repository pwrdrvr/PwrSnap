# Agent rules: Node, pnpm and Linux sandbox setup

This file holds rules that used to live in the root
[AGENTS.md](../../AGENTS.md), moved here verbatim so the root file stays
under Codex's 32 KiB project-doc cap. The root keeps a one-line summary of
each section below and says when to read this file. The rules here bind
exactly as they did there. A reference to a section that is not in this file
("see Workflow above", a heading quoted in a code comment) means the root
AGENTS.md or one of the other files in `docs/agents/`.

## Dependencies and tooling

- Node version pinned in `.nvmrc` (currently `v24.22.0`, the Node inside
  Electron 44). Every GitHub Actions job asks for `^24.22.0`, the same range,
  so a runner uses the 24.x already in its tool cache. Move `.nvmrc` and the
  workflow pins together.
- Package manager: `pnpm@12.13.0` (set in root `package.json`'s
  `packageManager` field).
- Electron + electron-vite versions pinned in `apps/desktop/package.json`,
  matching PwrAgnt for tool consistency.

## Node / native module ABI hygiene

PwrAgent puts the Node version pinned in `.nvmrc` on `PATH` when a thread
starts. From the repo root, compare `node --version` with `.nvmrc` once at
thread start. If they match, run `node` and `pnpm` directly for the rest of
the thread.

If the versions differ on macOS or Linux, prepend the installed nvm bin
directory to `PATH` for the command. For example, from the repo root:

```bash
PATH="$HOME/.nvm/versions/node/$(cat .nvmrc)/bin:$PATH" pnpm install
```

For several commands in the same shell, export that `PATH` once from the
repo root before changing directories.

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
of the same major. On local POSIX machines with `~/.nvm`, preinstall also
checks that the active Node binary comes from nvm. Do not bypass this check.
The range lets CI use a compatible cached Node release.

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
