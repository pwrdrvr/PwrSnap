# GitHub Actions Labels

Some PR labels intentionally alter workflow behavior. Keep new labels namespaced
with `ci:` when they start, skip, or narrow CI work.

| Label | Workflow | Effect |
|---|---|---|
| `ci:full` | `ci.yml`, `mcp-transport.yml` | Selects the full platform and test matrix on the next PR open, synchronize or reopen event. Both workflows also support a full manual dispatch. |
| `build-preview` | `preview-build.yml` | Builds unsigned macOS DMG and Windows NSIS preview artifacts. This is the existing combined preview path. |
| `ci:check-performance` | `check-performance.yml` | Runs paired TypeScript 6/7 checks, file-inventory comparison and injected-error probes in one GitHub-hosted `macos-26` job. Remove after collecting the comparison. |
| `ci:windows-signing` | `release.yml` | Runs the release workflow's Windows prepare/sign jobs for a same-repository PR, verifies Authenticode, and uploads `windows-signed-installer-pr`. The protected job receives the staged archive without checking out source or installing project dependencies. PR events cannot run `publish-release-assets`. Add the label only for a reviewed signing change, temporarily allow `refs/pull/<number>/merge` in the environment, and remove that rule after validation. |

If another label changes workflow behavior, document it here in the same change.

## Changed-file scope

The separate `linux-packaging.yml` workflow runs for packaging changes,
on manual dispatch and on release. It builds and verifies native x64 and
arm64 packages and tests installed startup on GitHub-hosted Ubuntu runners.

Both classifiers diff the checked-out PR merge against its verified base parent.
On main they compare the push's before and after commits. Git reports renames
as deletions and additions. Missing history, forced pushes, release branches
and manual dispatches select full coverage. On verified main pushes, edits to
the existing changelog and version-only edits to the desktop manifest are
ignored when selecting product jobs. Other edits to the desktop manifest and
unrecognized changes to either file select the full matrix. Release tags use
the separate release workflow, which runs its own build and test jobs.

| Change | Validation |
|---|---|
| Docs, agent skills, test fixture READMEs | Instruction-size checks. The bundled `pwrsnap-sizzle-reels` skill, shipped changelog on PRs, and distribution runbooks and manifests used by tests also select the app checks. Removing a local target linked from a release README selects unit coverage. |
| Unit tests only | Renderer suites run on Linux. Main, preload and shared suites keep Windows coverage. Edits confined to the three reviewed Electron runtime-cache test suites run the named files on Linux and Windows. Other script suites retain full discovery and native E2E. |
| Ordinary app TypeScript or renderer CSS on a PR | Vitest import-related tests plus source-reading guards. Deletes, unfamiliar inputs and oversized selections run the full workspace. Main runs full units for product changes. |
| Renderer-only PR or main push | Linux lint, build, units and full E2E. For reviewed view-state calculations, Linux covers the change. Other renderer sources select native E2E. macOS and Windows retain platform-specific checks, including clipboard, keyboard shortcuts and macOS visual regression. Portable editor/library specs run on Linux. |
| Video timeline and shared segment math | Linux runs all E2E. macOS and Windows omit the listed still-image editor scenarios and retain recording, capture, permissions, clipboard, export and visual checks wherever supported. Changes to the preview frame step select native video checks. Mixing video-edit and other renderer runtime sources selects full E2E. Shared code keeps Windows build and units. |
| Edits to individual E2E specs | Each host runs the changed specs alongside the smoke spec, so edits to platform guards take effect in the same PR. Linux omits its disabled visual golden suite. Changes to the smoke spec, fixtures or config select the full suite. |
| Known macOS or Windows helper sources only | E2E on the owning platform. Unknown helpers and shared runtime changes select all platforms. |
| Native transport | The Rust format, Clippy and lifecycle matrix runs for crate/build configuration and unknown top-level changes. |

The required Desktop E2E check compares each platform's job result with the
classifier's selection and verifies Linux lint/build/test, Windows lint/build/unit,
and the selected dependency producers. Missing
selected jobs fail. The retry report expects the same selected slices.

## Dependency caches

`ci.yml` uses configure-nodejs completed pnpm trees: `install-deps` populates
Linux, and `windows-install-deps` populates Windows when both Windows jobs are
selected. A sole Windows consumer populates or restores its own tree using the
same action and key. Consumers of a dedicated producer require an
exact restore and disable pnpm's implicit dependency verification. A missing or
incompatible tree fails instead of installing. Each producer runs the normal
frozen install, including Electron setup and lifecycle scripts. Native helpers
under `apps/desktop/build/native` are outside the archive and are built by the
Windows consumers (and by macOS's normal install/build steps).

The action hashes lock bytes, workspace manifests/config, Node major, runner
OS/architecture and image family, then validates the restored Node ABI. The CI
policy also names the immutable action revision and lists the global pnpm hook,
Node guard and lifecycle source files in `PWRSNAP_DEPENDENCY_CACHE_INPUTS`.
Update that list when install scripts gain new inputs. Producer and consumer
checkouts use the same workflow commit and repository layout. Keep
`packageImportMethod: auto` portable; never share a live `node_modules` tree
between jobs or checkouts.

macOS jobs use standard GitHub-hosted `macos-26` Apple Silicon runners,
with a fresh VM per job. The isolated Apple caption helper compile uses
`xcode-27` with stable Xcode 27.2. Preview and release preparation verify its
commit, SHA-256 and Mach-O slices before packaging. macOS E2E, previews and
opt-in compiler benchmarks run for fork PRs too. Fork and same-repository PRs
use the same test scope. Their configure-nodejs steps and release preparation use default
Actions-backed pnpm-store and Electron-download caching, frozen-install on
every run, and do not use completed-tree mode or a persistent local store.
Signing consumes only a verified artifact in an isolated workspace and does
not install dependencies. Its private signing material and keychains are
cleaned in an `always()` step. The `apple-signing` environment retains its
approval gate and tag policy.

Windows preview/release and Linux release jobs retain default store caching and
normal lifecycle installation; their runner images and packaging environments
differ from CI's completed-tree producers. The privileged Dependabot metadata job retains its
uncached `--ignore-scripts` install and never reads or writes these trees.

CI caches the host Rust relay separately from the install tree. Main pushes
save the binary after a successful build and version probe. PRs restore an
exact key for the tracked Rust inputs, root and desktop native build commands,
build scripts, compiler, Cargo, runner
OS, architecture and image version. A hit verifies the binary checksum and
runs the Cargo license check. A miss or damaged binary takes the source build
path. Swift and C++ helpers still build on the host. Signing and release
workflows build their own artifacts.

## Public distribution-source audit

`distribution-audit.yml` audits authoritative Winget/Homebrew sources and existing
identities/submissions on relevant PRs, manual dispatch, and as a reusable release
preflight/follow-up. Its helper/tests need Node and `gh`, with no dependency install.
It has `contents: read`; the public-read step alone uses
`GH_TOKEN: ${{ secrets.DISTRIBUTION_READ_TOKEN || github.token }}`. Checkout and
artifact upload retain the default token. The organization-provided fine-grained
PAT is public-read-only with no additional permissions, explicitly shared with
PwrSnap/PwrGit/PwrAgent; it cannot submit/push/merge or publish a release.

Fork PRs without the secret fall back to `github.token`. User authentication
addresses the prior HTTP 429 context, not a missing public-access grant, and is
still subject to code-search/secondary limits. The helper retries at most three
times, honors server delays within its budget, and rejects incomplete/truncated
searches instead of declaring absence. Every run preserves a JSON snapshot or
blocker and logs only the credential source boolean, never the value.

Harold/the organization secret maintainer owns expiry tracking and rotation under
the same secret name without widening permissions or changing the selected-repo
list. After rotation, run the audit in each recipient repo. See the
[package-manager runbook](../../docs/package-manager-release-runbook.md#organization-provided-public-read-credential)
for metadata-only sharing checks and runtime verification. A post-publication
audit failure needs an owned retry; it does not mean GitHub publication failed.

## Windows installer name

The release publishes two Windows installer assets that are the same bytes:
`PwrSnap-<version>-windows-x64-setup.exe`, which `latest.yml` names and
electron-updater downloads, and `PwrSnap.Setup.exe`, a stable alias so
`releases/latest/download/PwrSnap.Setup.exe` keeps working across versions. The
versioned asset is never renamed away.

`windows-sign` cuts the alias with
`apps/desktop/scripts/windows-release-artifacts.mjs`, after the Authenticode
verification step and never before it: the alias is a byte-for-byte copy and
would otherwise inherit an unsigned intermediate. The script checks each
installer against its `SHA256SUMS` entry before copying and the copy against
the original after, and refuses an architecture it has no agreed alias for
rather than pointing a stable URL at the wrong installer. The alias stays out
of `PwrSnap-windows-SHA256SUMS`; the release runbook says why.

The name has no space on purpose. GitHub Releases replaces spaces in an
uploaded asset's filename with periods — on `gh`, the REST API and the web UI
alike — and a later rename cannot restore one, so `PwrSnap Setup.exe` would
publish as `PwrSnap.Setup.exe` regardless. Naming the build output that way
keeps it spelled the same as the published asset. A future Windows ARM build
takes `PwrSnap.Setup.Arm.exe`. This does not match the macOS aliases
(`PwrSnap.dmg`, `PwrSnap-arm64.dmg`), which are already published URLs that
must keep working; each platform keeps its own spelling deliberately.

It replaces `PwrSnap-windows-x64-setup.exe` (#463), which named an architecture
no download button mentions and never resolved at `releases/latest/download`:
it shipped from v1.1.0-alpha.6 onward while v1.0.3 held the Latest marker, and
neither pwrsnap.com nor docs.pwrsnap.com ever linked it.

## CI test retries

The unit and desktop E2E jobs run their full selection first. Each selection
has a budget of 20 initially failed tests; a subsequent step retries only those
tests, once, in the same job. Collection, setup, hook, infrastructure and
incomplete-run failures cannot be cleared by a retry. Vitest's file and name
filters are checked before execution; Playwright uses its generated failed IDs.

`ci-flake-report-<attempt>/flake-report.json` consolidates the initial failures
and retry outcomes. Windows unit lane 2 is the native clipboard smoke test;
lane 1 is the planned unit selection. Missing and incomplete slices are explicit
and fail the report job. A partial job rerun has a new attempt number, so its
report also identifies slices missing from that attempt. Failing unit jobs and
E2E first-attempt failures retain detailed diagnostics.
Clean E2E jobs upload their compact slice. Each E2E slice records its initial
discovery mode and spec files. Unit slices distinguish full discovery, related
tests and fallback to full discovery, with the selected files for related and
clipboard smoke runs. Size-limit fallbacks retain the reason and the changed input count.
An entirely cancelled workflow cannot guarantee a consolidated artifact.
