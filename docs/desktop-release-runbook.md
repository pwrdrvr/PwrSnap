# Desktop Release Runbook

> MIT-licensed (see [LICENSE](../LICENSE)). Copyright © 2026 PwrDrvr LLC.
>
> Origin: the 2026-05-04 release-infrastructure plan (pruned 2026-09-03;
> recover with `git log --diff-filter=D -- docs/plans/`). This runbook is the
> living successor and supersedes it.

This runbook covers cutting v0.x and v1.x desktop releases. macOS ships as a
pair of Apple Silicon-only and universal Apple Silicon + Intel builds outside the Mac App Store; Windows ships
as an Azure Artifact Signed x64 NSIS installer. Linux ships [native packages and portable
archives](linux.md) on both AMD64 and ARM64.

All CI-published GitHub Releases are created as **Pre-release** entries by
default, even when the version string has no prerelease suffix. Promotion to
Latest is a separate operator action after the build, assets, updater metadata,
and smoke checks are validated.

Every release, including prereleases, must run the remote Winget and Homebrew
baseline in the [package-manager release runbook](package-manager-release-runbook.md)
before changing metadata and again at handoff. Advance eligible stable updates
within the authorized scope, and record submission links, accepted source and
refreshed client versions, delays, blockers and a named follow-up owner. The new
GitHub Pre-release waits for manual promotion; package channels may still need
to catch up to an earlier promoted stable release.

Release CI invokes `distribution-audit.yml` before preparation and after
publication. Only its public Winget/Homebrew/source searches use organization
secret `DISTRIBUTION_READ_TOKEN` with the workflow-token fallback. Publication
and signing credentials remain separate. The
[package-manager runbook](package-manager-release-runbook.md#organization-provided-public-read-credential)
describes public-read-only scope, bounded rate-limit retries, fork behavior and
organization-owned expiry/rotation. An incomplete or throttled audit is a
blocker, not package absence; a post-publication blocker does not undo publication.

---

## One-time setup

These steps need to happen exactly once. They are tracked in the v0.0.1
release infrastructure plan.

1. **Apple Developer Program enrollment** for PwrDrvr LLC.
   - Already done. Team ID: **`T44CNHC4UH`**. Team Name: `PwrDrvr LLC`.
   - **Same team / cert / API key as PwrAgnt** — the Developer ID Application
     certificate signs anything under `PwrDrvr LLC (T44CNHC4UH)`, and the
     App Store Connect API key (Developer access level) can notarize any app
     under the team. Only the bundle id differs (`com.pwrdrvr.pwrsnap` vs
     `com.pwrdrvr.pwragent`), and that lives in `electron-builder.yml`.
2. **Developer ID Application certificate**.
   - Generated in Apple Developer portal → Certificates.
   - Imported into the dev Mac's Keychain.
   - Verify with:
     ```bash
     security find-identity -v -p codesigning
     # expect exactly: "Developer ID Application: PwrDrvr LLC (T44CNHC4UH)"
     ```
   - Exported as a password-protected `.p12` and stored in 1Password.
3. **App Store Connect API key** for notarization.
   - Created in App Store Connect → Users and Access → Integrations → Keys
     with the **Developer** role (least privilege that can notarize).
   - Downloaded the `.p8` file (one-time).
   - Stored in 1Password alongside the Key ID and Issuer ID.
4. **GitHub `apple-signing` Environment**.
   - Create the `apple-signing` environment in `pwrdrvr/PwrSnap`.
   - Add required reviewers and limit approval to **`huntharo`**.
   - Limit the environment to protected release refs/tags (deployment
     branches and tags policy → "Selected" → `v*`) so approval can only
     release a real version tag.
   - Store the Apple signing/notarization secrets on this environment, NOT
     as repository secrets:
     - `CSC_LINK` — `.p12` base64-encoded
     - `CSC_KEY_PASSWORD` — the `.p12` password
     - `APPLE_API_KEY_BASE64` — `.p8` base64-encoded
     - `APPLE_API_KEY_ID` — the Key ID
     - `APPLE_API_ISSUER` — the Issuer ID
     - `FFMPEG_BUILDS_APP_PRIVATE_KEY` — the full PEM private key for the
       read-only FFmpeg build GitHub App
   - Store the non-secret FFmpeg GitHub App Client ID as an environment
     variable:
     - `FFMPEG_BUILDS_APP_CLIENT_ID`
   - The FFmpeg GitHub App must be installed on
     `pwrdrvr/pwrsnap-ffmpeg-builds` with read-only Contents
     permission. The signing job uses the one-hour installation token only
     to download independently pinned immutable raw FFmpeg dependency assets
     (`ffmpeg-8.1.1-macos-universal.tar.gz`). See
     [the FFmpeg dependency contract](ffmpeg-build-reference.md).
     Prepare jobs validate the complete reviewed pin contract in
     `scripts/ffmpeg/release-pin.json` before signing approval.
   To migrate the existing repo-level secrets into the environment, run
   from your workstation (the `--env apple-signing` flag is what scopes the
   secret to the environment):

   ```bash
   base64 -i ~/Desktop/PwrDrvr-certs/PwrDrvr_DevID_Application.p12 \
     | tr -d '\n' \
     | gh secret set CSC_LINK --repo pwrdrvr/PwrSnap --env apple-signing

   base64 -i ~/Desktop/PwrDrvr-certs/AuthKey_6P2U2WMN9U.p8 \
     | tr -d '\n' \
     | gh secret set APPLE_API_KEY_BASE64 --repo pwrdrvr/PwrSnap --env apple-signing

   gh secret set CSC_KEY_PASSWORD --repo pwrdrvr/PwrSnap --env apple-signing
   gh secret set APPLE_API_KEY_ID  --repo pwrdrvr/PwrSnap --env apple-signing
   gh secret set APPLE_API_ISSUER  --repo pwrdrvr/PwrSnap --env apple-signing
   ```

   Then delete the repo-level copies so the prepare job (which runs without
   environment gating) cannot reach them:

   ```bash
   for s in CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY_BASE64 \
            APPLE_API_KEY_ID APPLE_API_ISSUER; do
     gh secret delete "$s" --repo pwrdrvr/PwrSnap
   done
   ```

5. **GitHub `windows-signing` Environment**.
   - Mirror PwrAgent's protected environment and Azure Artifact Signing values.
   - Variables: `WIN_AZURE_SIGN_PUBLISHER_NAME`,
     `WIN_AZURE_SIGN_ENDPOINT`, `WIN_AZURE_SIGN_ACCOUNT`,
     `WIN_AZURE_SIGN_PROFILE`, and `FFMPEG_BUILDS_APP_CLIENT_ID`.
   - Secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
     `AZURE_CLIENT_SECRET`, and `FFMPEG_BUILDS_APP_PRIVATE_KEY`.
   - Do not add Azure credentials at repository scope. The protected job is the
     only job that receives them, and it performs no checkout or dependency
     installation. Full setup and failure behavior are in
     [desktop-windows-signing.md](desktop-windows-signing.md).
6. **GitHub repository secrets**.
   - Do **not** keep Apple signing/notarization material as repository secrets
     after the `apple-signing` environment secrets are configured.
   - Optional `RELEASES_PAT` belongs at repository scope because the final
     publication job is intentionally outside both signing environments. It
     must be fine-grained to `Contents: Read & Write` on `pwrdrvr/PwrSnap`.
     The workflow falls back to `GITHUB_TOKEN` when it is absent.
   - Non-release CI secrets (e.g. live smoke-test service keys) may remain at
     the repo level if their workflows require them.

`APPLE_TEAM_ID` is hardcoded in `.github/workflows/release.yml` to `T44CNHC4UH`
since it is not a secret.

---

## Release trains and maintenance branches

`main` carries the active major/minor train. It remains the release branch for
that train's alpha, beta, first stable, and follow-up patch releases until the
team decides to begin the next major/minor effort.

At that point, cut `releases/<major>.<minor>` from the chosen current `main`
commit, then bump `main` to the next train. Name the branch without a patch
component, for example `releases/1.0` or `releases/1.1`. The chosen branch
point commonly includes small post-release fixes and enhancements, so do not
assume the previous stable tag is the right point.

```bash
git fetch origin --tags
git switch main
git pull --ff-only
git switch -c releases/1.1
git push -u origin releases/1.1
```

Create a maintenance branch only for that transition. Do not create one merely
to promote an accepted beta to its first stable release. Once cut,
`releases/1.1` is the only branch for `v1.1.x` maintenance candidates and
patches; `main` carries the next major/minor train.

CI runs for pushes to `main` and `releases/**`, and pull requests targeting a
maintenance branch use the same CI workflow. Backport release-workflow fixes to
supported maintenance branches so older trains retain the ability to ship.

Desktop Settings let operators pick a **channel** (Stable or Beta) and a
**track** (Latest or Prerelease). Tag suffixes map onto those four slots:

| Settings slot | Tag | GitHub flag |
|---|---|---|
| Stable · Latest | `v1.0.5` | Latest |
| Stable · Prerelease | `v1.0.6-prerelease.1` | Pre-release |
| Beta · Latest | `v1.1.0-beta.3` | Pre-release |
| Beta · Prerelease | `v1.1.0-alpha.7` | Pre-release |

Use `-prerelease.N` for Stable RCs. Use `-alpha.N` / `-beta.N` on `main`.
Every `main` tag with a prerelease suffix must stay a GitHub Pre-release so
it cannot steal `/releases/latest` from the Stable train. Promote a smoked
alpha by bumping `apps/desktop/package.json` and the CHANGELOG heading to
the beta version, then tagging that commit. Do not retag the alpha SHA.

Beta · Prerelease is the most adventurous slot, so it also offers any Stable
candidate that outranks Stable Latest. That covers a `-prerelease.N` or
`-rc.N` maintenance candidate, and a bare `vX.Y.Z` still staged as a GitHub
Pre-release. Selection is by semver precedence, so a newer alpha or beta still
wins. A candidate at or below Stable Latest stays out. Semver sorts `rc` after
`prerelease`, and both after `alpha` and `beta`. A `v1.2.0-alpha.N` tag
therefore sorts below an existing `v1.2.0-prerelease.N`.

Moving a slot BACKWARD is supported. If a build ends up ahead of the slot the
user selected — someone on a 1.1 alpha who picks Stable · Latest, or a tester
stepping off Beta — the resolved release is older than what they are running,
and the app offers the move back as a **switch**, not an update. It is only
ever offered on a user-initiated check (the Settings "Check for Updates"
button or the app menu item), never on the startup or hourly poll, so a
deliberately-installed newer build does not nag. Changing the channel in
Settings does not itself fire a check; tell testers to press Check for
Updates after switching.

---

## Main executable UUID and symbols

The macOS `afterPack` hook personalizes `Contents/MacOS/PwrSnap` before
electron-builder signs the app. Stock Electron launchers share a build UUID
across apps; macOS can use that UUID to associate network restrictions with
an app ([Apple TN3178](https://developer.apple.com/documentation/technotes/tn3178-checking-for-and-resolving-build-uuid-problems),
[TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)).

`scripts/macos-executable-uuid.mjs` derives each slice's UUID from the app ID,
app version, pinned Electron version, CPU type and CPU subtype. Repeated hooks
and universal merging produce the same per-architecture UUID as a thin build.
Missing identity metadata or malformed Mach-O input fails packaging. Only the
staged launcher changes: bundle IDs, Developer ID identity, entitlements,
frameworks and helper executables retain their existing behavior.

The UUID is covered by the code signature. Never apply this patch to an
installed or already signed release; all mutation must precede final signing
and notarization. The existing signing pass seals the new UUID. This does not
prove that macOS preserves or repairs existing privacy grants across an upgrade;
that requires a signed upgrade test with the prior release.

Launcher symbolication now requires a matching personalized UUID in each
architecture of the launcher's dSYM. Upstream Electron launcher dSYMs will no
longer match automatically. If archiving or uploading those symbols, keep the
original-to-personalized UUID mapping and align the dSYM UUIDs before use;
verify both with `xcrun dwarfdump --uuid`. The executable patcher intentionally
accepts only `MH_EXECUTE`, so it is not a dSYM patching tool. Electron Framework
UUIDs are unchanged and its upstream symbols continue to match. This release
pipeline does not currently transform or upload launcher dSYMs.

After packaging, inspect every slice with
`xcrun dwarfdump --uuid PwrSnap.app/Contents/MacOS/PwrSnap` and verify the sealed
bundle with `codesign --verify --deep --strict PwrSnap.app`.

## Cutting a release (CI path — preferred)

First complete the package-channel baseline above, then follow the
[release skill](../.agents/skills/release/SKILL.md) for branch selection,
changelog, signed metadata commit and tagging. Do not let a version command
create a tag before the metadata is reviewed and landed:

```bash
pnpm --filter @pwrsnap/desktop version <version> --no-git-tag-version
# Add matching CHANGELOG.md notes, validate, commit and land on RELEASE_BRANCH.
RELEASE_TAG=v<version> pnpm release:check
# Create a signed tag on the intended landed commit as described in the skill.
git push origin v<version>
```

The source gate is the release branch's normal `CI` run, plus `MCP native
transport`, for the exact SHA under the metadata commit. Both must be complete
and successful, and a successful scoped run qualifies. Do not repeat those
checks locally, wait for CI on the metadata push, or dispatch a separate full
run. On `main`, the classifier gives a changelog and version-only push no product
jobs. Before tagging, verify that the landed commit's direct parent is that
validated source and its diff changes only the changelog and desktop version.
The tag's release workflow then runs its own metadata check, typecheck, tests,
packaging and the guarded signing jobs.

The macOS preparation, signing and preview jobs use standard GitHub-hosted
`macos-26` Apple Silicon runners, with a fresh VM per job. Icon Composer needs
the macOS 26 host frameworks and a stable installed Xcode with actool 26+;
the selector checks this without changing the global toolchain. Preparation
and previews use Actions-backed pnpm-store and Electron-download caching.
Windows and Linux jobs continue on their hosted images.

Signing never reuses checkout contents. It expands the verified artifact into
a fresh `release-signing` directory and puts decoded certificates, App Store
Connect keys and temporary keychains inside a private job directory. An
`always()` cleanup restores the original keychain search list and removes that
job's signing material, including when the Node process was interrupted. The
workspace is removed after artifact upload. The `apple-signing` environment
approval and tag restrictions still gate credentials. Label-gated preview jobs
also support fork PRs and receive no signing secrets.

The release workflow separates preparation, signing, and publication:

1. **`prepare`** installs dependencies without signing secrets, checks release
   metadata, typechecks, tests, and creates the macOS signing input artifact.
2. **`sign`** runs inside `apple-signing`, verifies the prepared input, injects
   the pinned macOS FFmpeg artifact, signs/notarizes/packages with
   `--sign-stage-only --no-publish`, and uploads the macOS payload. It does not
   check out source or install dependencies.
3. **`linux-build`** calls `linux-packaging.yml` at the resolved release commit
   on GitHub-hosted Ubuntu 24.04 x64 and arm64. Both jobs validate all four
   packages, install the DEB and launch it under Xvfb as a regular user.
   The same workflow runs on packaging PRs and by manual dispatch without
   signing credentials. For a local build use `pnpm --filter @pwrsnap/desktop
   package:linux` with Rust, rpm, rpm2cpio, cpio, libarchive-tools (bsdtar),
   desktop-file-utils and gzip installed. Run `node apps/desktop/scripts/verify-linux-packages.mjs
   apps/desktop/release-stage/dist VERSION` with the desktop version.
4. **`windows-prepare`** builds a hoisted, self-contained Windows stage without
   signing credentials. It archives the stage and records its SHA-256.
5. **`windows-sign`** runs inside `windows-signing`, verifies the archive,
   injects the pinned Windows FFmpeg artifact, installs `TrustedSigning`, and
   packages via `--sign-stage-only --release --require-signing`. It verifies
   Authenticode on both the app executable and the installer, then copies the
   verified installer to the stable `PwrSnap.Setup.exe` alias. It does not
   check out source or install dependencies. See
   [desktop-windows-signing.md](desktop-windows-signing.md).
6. **`publish-release-assets`** depends on successful Linux, macOS, and Windows
   jobs. Manual retries of tags that predate Linux packaging skip the Linux
   job and publish only the macOS and Windows assets. Only this job creates
   the GitHub Pre-release, with changelog notes,
   macOS DMG/ZIP/updater metadata, the stable `PwrSnap.dmg` alias, the signed
   Windows installer/updater metadata, the stable `PwrSnap.Setup.exe` alias,
   all 20 Linux assets and checksums. Before drafting, recompute each Linux
   digest and verify the complete inventory and both native updater feeds.

### Verify published assets

The publication job compares every asset's name, size, and SHA-256 from the
GitHub Release metadata with the files supplied by the signing jobs. It also
compares the published notes with the tagged changelog. For routine handoff,
confirm those checks passed in the publication log, reuse the platform jobs'
signing, notarization and updater checks, and inspect GitHub Release metadata.
These checks require no local binary downloads when the run has the verified
metadata snapshot and platform checks below. The Windows signing job checks
`latest.yml` against the signed installer before uploading it.

Set `tag` to the exact release tag and `run_id` to the successful run that
published it. Confirm the run head matches the signed tag and the publication
job succeeded. Compare the current inventory with the snapshot that CI saved
after it verified the artifact bytes:

```bash
tag='vX.Y.Z'
run_id='<publishing-run-id>'
gh release view "$tag" --repo pwrdrvr/PwrSnap --json body,isDraft,isPrerelease,url
(
  set -e
  evidence="$(mktemp -d)"
  trap 'rm -- "$evidence/verified-release-metadata.json" "$evidence/current.json" 2>/dev/null || true; rmdir -- "$evidence"' EXIT
  gh run download "$run_id" --repo pwrdrvr/PwrSnap \
    --name verified-release-metadata --dir "$evidence"
  gh api "repos/pwrdrvr/PwrSnap/releases/tags/$tag" > "$evidence/current.json"
  node scripts/release/verify-published-assets.mjs --compare-metadata "$tag" \
    "$evidence/verified-release-metadata.json" "$evidence/current.json"
)
```

An inventory mismatch blocks verification. If the snapshot is missing or
expired, compare the assets needed for the handoff directly with the original
Actions artifacts. Hash the versioned files and compare their sizes and SHA-256
digests with current release metadata. A release without the Windows updater
CI check needs an explicit feed check using its original `windows-installer`
artifact. From a checkout with dependencies installed, run:

```bash
windows_artifact_dir='<temporary windows-installer artifact directory>'
node apps/desktop/scripts/windows-release-artifacts.mjs --verify-updater \
  "$windows_artifact_dir" "${tag#v}"
```

For a specific native smoke test or diagnostic, get only the required platform
artifact from the successful Actions run that published the exact tag. Use a
temporary directory on the test machine, compare the chosen file's size and
SHA-256 with the release metadata, and remove the temporary files after the
check. Use the same cleanup for legacy artifact verification. If the required
CI evidence and original files are unavailable, report which check is blocked.
Public release downloads increment the download counters.

### Stable asset aliases

Both stable-name aliases exist so a download link never has to name a version:

| Alias | Stable URL |
| --- | --- |
| `PwrSnap.dmg` | `https://github.com/pwrdrvr/PwrSnap/releases/latest/download/PwrSnap.dmg` |
| `PwrSnap.Setup.exe` | `https://github.com/pwrdrvr/PwrSnap/releases/latest/download/PwrSnap.Setup.exe` |

Each is a byte-identical copy of its versioned artifact, made inside the
platform's protected signing job after signing, so the macOS notarization and
the Windows Authenticode signature carry over without re-signing. Neither alias
is an updater target: `latest-mac.yml`, `latest.yml`, and the `.blockmap` files
keep naming the versioned artifacts, because electron-updater resolves updates
and delta downloads through them. `publish-release-assets` fails if either
alias is missing from the downloaded artifacts.

`PwrSnap.Setup.exe` is deliberately **absent** from
`PwrSnap-windows-SHA256SUMS`. It is the same bytes under a second name, so a
second line states no new fact, and a manifest listing one build twice reads
like two builds — nothing in the format marks one entry as an alias. The bytes
are still covered: hash what you downloaded and find that digest beside the
versioned name, which also tells you which build you got.

```bash
shasum -a 256 PwrSnap.Setup.exe
grep -- -setup.exe PwrSnap-windows-SHA256SUMS
```

`apps/desktop/scripts/windows-release-artifacts.mjs` cuts the alias, checking
each installer against its `SHA256SUMS` entry before copying and the copy
against the original after, and refusing an architecture it has no agreed alias
for rather than pointing a stable URL at the wrong installer. A future Windows
ARM build takes `PwrSnap.Setup.Arm.exe`.

The name has no space on purpose. GitHub Releases replaces spaces in an
uploaded asset's filename with periods — on `gh`, the REST API and the web UI
alike — and a later rename cannot restore one, so `PwrSnap Setup.exe` would
publish as `PwrSnap.Setup.exe` regardless. Naming the build output that way
keeps it spelled the same as the published asset. This does not match the macOS
aliases (`PwrSnap.dmg`, `PwrSnap-arm64.dmg`), which are already published URLs
that must keep working; each platform keeps its own spelling deliberately.

`releases/latest/download/` resolves only for the release marked Latest, and
every release is published as a Pre-release, so the stable aliases start working
at promotion and not before. After promoting the first release that carries
`PwrSnap.Setup.exe`, point README.md's Windows download chip at that URL
instead of the releases page, and drop the guard against it in
`apps/desktop/scripts/windows-release-config.test.mjs`.

No signing job publishes directly. A macOS or Windows signing failure, an
unapproved environment, or a Linux build failure leaves no partial GitHub
Release behind.

After GitHub asset/notes verification, perform the package-manager runbook's
post-publication steps and leave its completion record. `release.yml` does not
submit Winget or merge Homebrew updates. Homebrew's separate tap workflow opens
bump PRs; its success is not publication. Repeat channel follow-up after the
operator manually promotes the release, retaining ownership through submission
acceptance and refreshed-client verification.

For a non-publishing Windows signing smoke check, apply `ci:windows-signing` to
a same-repository PR after reviewing its head SHA. Temporarily allow that exact
PR merge ref (`refs/pull/<number>/merge`) in the `windows-signing` environment,
approve the protected job, and remove the rule after the
`windows-signed-installer-pr` artifact passes Authenticode and launch
validation. This is the same `release.yml` Windows prepare/sign path used by
tags; `publish-release-assets` is disabled for PR events, so it never creates a
tag or GitHub Release.

Do not approve either signing environment unless the tag, commit, and release
metadata are intended. Approval exposes that environment's credentials to its
bounded packaging step.

---

## Cutting a release (local path — fallback)

Useful when CI is down or for the very first signed/notarized verification.

```bash
# 1. Source release-time env (do NOT commit this file):
cat > .envrc.release <<'EOF'
export CSC_NAME="Developer ID Application: PwrDrvr LLC (T44CNHC4UH)"
export APPLE_API_KEY=$HOME/Secrets/AuthKey_XXXXXXXXXX.p8
export APPLE_API_KEY_ID=XXXXXXXXXX
export APPLE_API_ISSUER=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
export APPLE_TEAM_ID=T44CNHC4UH
export GH_TOKEN=ghp_xxx_fine_grained_PAT_with_Contents_Read_Write_on_pwrdrvr_PwrSnap
EOF
source .envrc.release

# 2. Run the orchestrator. Three modes:
pnpm --filter @pwrsnap/desktop package:dryrun  # ad-hoc signed, no publish
pnpm --filter @pwrsnap/desktop package         # signed + notarized, no publish
pnpm --filter @pwrsnap/desktop release         # signed + notarized + publish
```

All three need an Xcode 26 or newer selected (`xcode-select -p`, or export
`DEVELOPER_DIR`): electron-builder compiles `build/icon.icon` with `actool` and
refuses older versions. CI selects one with
`.github/actions/select-xcode-for-actool`; see AGENTS.md "macOS app icon".

Verify the produced `.app`:

```bash
APP=apps/desktop/release-stage/dist/mac-universal/PwrSnap.app

# Identity must be PwrDrvr LLC
codesign -dv --verbose=4 "$APP"

# Universal: the main executable and helpers carry both Apple Silicon and
# Intel slices. better-sqlite3 ships one thin prebuild per arch instead, and
# loads whichever matches the running CPU: expect `arm64` and `x86_64`.
lipo -archs "$APP/Contents/MacOS/PwrSnap"
lipo -archs "$APP/Contents/Resources/PwrSnapWindowList"
lipo -archs "$APP/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node"
lipo -archs "$APP/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-x64.node"

# Gatekeeper-approved (Notarized Developer ID)
spctl -a -vv "$APP"

# Stapled — proves first-launch works offline
stapler validate "$APP"

# All four helpers must NOT contain the string "Electron"
ls "$APP/Contents/Frameworks/" | grep -i electron && echo "FAIL: leaked Electron Helper" || echo "OK"

# Fuses (ASAR integrity must be enabled)
npx --yes @electron/fuses read --app "$APP"

# User-viewable release documents must ship outside app.asar
test -f "$APP/Contents/Resources/THIRD_PARTY_LICENSES"
test -f "$APP/Contents/Resources/CHANGELOG.md"
test -f "$APP/Contents/Resources/LICENSE"
```

After launch, spot-check the document surfaces:

- Help → Changelog opens the bundled changelog.
- Help → View License opens the bundled LICENSE.
- Help → Third-Party Notices opens the bundled notices.
- Settings → About can open both release notes and third-party notices.

After a local publish, make the GitHub Release body match the changelog entry
and verify the release is still a GitHub Pre-release:

```bash
node scripts/check-desktop-release-metadata.mjs \
  --tag v<version> \
  --notes-file .local/release-v<version>-notes.md
gh release edit v<version> --repo pwrdrvr/PwrSnap --notes-file .local/release-v<version>-notes.md
gh release view v<version> --repo pwrdrvr/PwrSnap --json body --jq '.body | length'
gh release view v<version> --repo pwrdrvr/PwrSnap --json isPrerelease --jq '.isPrerelease'
```

---

## Auto-update on Phase 1

The v0.x / v1.x binary does NOT bake a `GH_TOKEN`. During Phase 1 (solo
dogfooding, just the developer running the binary on their own Mac with access
to the private `pwrdrvr/PwrSnap` repo) the token is read from
`process.env.GH_TOKEN` at runtime. The cleanest one-liner is to launch via
Terminal:

```bash
GH_TOKEN=ghp_fine_grained_PAT open /Applications/PwrSnap.app
```

Or persist it in `~/.zshrc` (or equivalent) so opening from Spotlight / dock
Just Works. A LaunchAgent plist is also possible but is overkill at Phase 1.

The "Check for updates" button (Settings → About once Phase 3 lands) invokes
`autoUpdater.checkForUpdates()` — useful for verifying the feed is reachable
without waiting for the auto-check on next launch.

A future Phase 8 distribution channel migration (public/separate releases repo)
removes the token requirement entirely.

---

## What to do if notarization fails

Apple's notarytool returns a submission ID even when notarization fails.
Fetch the JSON log:

```bash
xcrun notarytool log <submission-id> \
  --key "$APPLE_API_KEY" \
  --key-id "$APPLE_API_KEY_ID" \
  --issuer "$APPLE_API_ISSUER"
```

Most-common Electron failures:

| Symptom | Cause | Fix |
|---|---|---|
| "The binary is not signed with a valid Developer ID certificate." | Wrong cert in Keychain or `CSC_LINK` wrong | Re-import `.p12` from 1Password; verify `security find-identity -v -p codesigning` |
| `SecKeychainUnlock: The user name or passphrase you entered is not correct` from `set-key-partition-list` | electron-builder 26.15.x/26.16.0 passes the `.p12` import password to its separately generated keychain on macOS 26 | Keep PwrSnap's `release.mjs` keychain preload and remove `CSC_LINK` / `CSC_KEY_PASSWORD` before electron-builder runs; it signs through the preloaded `CSC_NAME` identity instead. |
| "The signature does not include a secure timestamp." | `--timestamp` flag missing on inner sign | electron-builder ≥ 26 handles this automatically; upgrade builder |
| "The executable does not have the hardened runtime enabled." | Missing `mac.hardenedRuntime: true` | Confirm in `electron-builder.yml` |
| "The entitlement com.apple.security.cs.allow-jit ... is missing on a helper bundle." | `entitlementsInherit` not pointing at the same plist | Confirm `mac.entitlements` and `mac.entitlementsInherit` both reference `build/entitlements.mac.plist` |
| "library validation failed" loading sharp's libvips at runtime | Missing `disable-library-validation` entitlement | PwrSnap requires it because sharp dlopens `libvips-cpp.42.x.dylib` (pre-signed by sharp's maintainer, not our team). Confirm `build/entitlements.mac.plist` includes `com.apple.security.cs.disable-library-validation`. **Note:** `better-sqlite3` alone does NOT need this — PwrAgnt ships it without the entitlement because electron-builder re-signs the `.node` file with our Developer ID during packaging. |
| Hangs on "Waiting for notarization status..." for >30 min | Apple infrastructure congestion | Wait or re-submit; both submissions count against the same successful staple |

---

## Cert custody, rotation, and never-do list

- **Never** rotate the Developer ID Application certificate without coordinating
  a re-install ritual. Squirrel.Mac validates that the new binary's Team ID
  matches the running app's. If you ship a binary signed under a different
  Team ID, every existing user must re-install through a Gatekeeper warning.
  Apple permits multiple Developer ID certs simultaneously — use overlap to
  rotate without forcing re-install.
- **Never** revoke a Developer ID cert unless it is confirmed leaked.
  Revocation invalidates every shipped binary signed with it (existing
  installs stop launching after their staple expires).
- **Never** commit `.p12`, `.p8`, `.envrc.release`, or any `AuthKey_*.p8` to
  the repo. The `.gitignore` blocks these by default.
- The same cert and API key are used for PwrSnap and PwrAgnt. Rotation/revocation
  affects both apps.

---

## References

- Architecture and direction: [docs/architecture.md](architecture.md)
- Windows signing: [docs/desktop-windows-signing.md](desktop-windows-signing.md)
- Windows operator guide: [docs/windows/README.md](windows/README.md)

## Paired macOS artifacts and updater compatibility

The macOS prepare/sign lane runs sequentially for `universal` and `arm64`, using
`release-stage/` and `release-stage-arm64/`. Each stage records its architecture
and version in `release-target.json`; the sign phase rejects a mismatch. Shared
Swift build outputs stay universal; only the ARM64 stage's copies are thinned.
SQLite is prepared for its target, and ARM64 staging prunes foreign Sharp
packages. All unpacked Mach-O payloads are checked after packaging.

The ARM64 FFmpeg is extracted from the same hash-verified controlled universal
artifact before signing. `ffmpeg-macos-arm64-slice.json` records its input and
output digests; the original manifest and LGPL source offer remain attached.
This does not change FFmpeg's source, configure profile, or license contract.

Both apps keep the same bundle identity and signing team, and each is signed
and notarized independently. `macos-release-artifacts.mjs` validates both
versioned DMGs, ZIPs, ZIP blockmaps, and metadata hashes/sizes before assembling
one `latest-mac.yml`. Its `files` array contains universal then ARM64; its legacy
`path` and `sha512` remain universal. Never upload either intermediate manifest
separately. The pinned updater recognizes `arm64` in ZIP filenames, including
when the running universal app is translated by Rosetta. Intel receives the
universal ZIP. Existing train/channel selection and universal-only releases
remain supported; equal-version installs are not forced to migrate.

`PwrSnap.dmg` remains universal. The new stable alias is `PwrSnap-arm64.dmg`;
versioned names are `PwrSnap-<version>-arm64.dmg` and
`PwrSnap-<version>-arm64-mac.zip`. Stable aliases become website targets only
after the containing release is explicitly promoted to Latest. Both aliases,
both versioned pairs, the merged feed, blockmaps, source offers, and
`macos-artifact-sizes.json` are uploaded to a draft after every platform gate; the workflow exposes the
prerelease only after all uploads succeed.
Do not publish ARM64 alone: the local release script requires `--no-publish`
for that target to prevent replacing the shared feed.

For local packaging validation, prepare each target with `--prepare-only`
(and `--arch=arm64` for ARM64), inject the verified controlled FFmpeg and source
metadata into both stages, then use `--sign-stage-only --dryrun --with-zip`
with the corresponding architecture. These ad-hoc builds test packaging only;
they do not demonstrate notarization or successful production updates.

Before the first paired release is promoted, verify signed upgrades from an
existing universal app on Intel, native Apple Silicon, and Rosetta; ARM64 to
ARM64; and an explicit channel switch back to a universal-only version.
Verify cached ZIP/differential-download fallback, persistent settings/captures,
Sharp, sqlite, capture helpers, FFmpeg, Quick Look, and Gatekeeper. Use the
PwrSuiteLab workflow for headed macOS tests. Record actual DMG/ZIP bytes and
installed size separately; do not advertise half-size downloads based on CPU
count. Rollback can use a new higher-version universal-only release, preserving
the shared feed and existing universal alias.
