---
name: release
description: Prepare, validate, tag, publish, and monitor guarded PwrSnap desktop releases, including remote Winget and Homebrew version checks and distribution follow-up. Use when the user asks to release PwrSnap, select alpha/beta/maintenance-candidate/RC/stable versions, prepare a vX.Y.Z or vX.Y.Z-prerelease tag, update release notes or CHANGELOG.md for a desktop release, verify package.json/tag/changelog alignment, trigger the macOS signed/notarized release workflow, or inspect release workflow status.
---

# Release

Use this skill for PwrSnap desktop releases published by
`.github/workflows/release.yml`.

## Read First

Read these files before changing release metadata:

1. [../../../docs/desktop-release-runbook.md](../../../docs/desktop-release-runbook.md)
2. [../../../.github/workflows/release.yml](../../../.github/workflows/release.yml)
3. [../../../scripts/check-desktop-release-metadata.mjs](../../../scripts/check-desktop-release-metadata.mjs)
4. [../../../docs/package-manager-release-runbook.md](../../../docs/package-manager-release-runbook.md)
5. [../../../docs/windows/winget/README.md](../../../docs/windows/winget/README.md)

## Guardrails

- Release from `main` while it carries the current major/minor train. This
  includes alpha and beta builds, accepted stable releases, and small
  follow-up patch releases before the next major/minor work begins.
- Create a long-lived maintenance branch named `releases/<major>.<minor>`
  only when the user decides to begin the next major/minor train on `main`.
  The branch retains the current train for later patches while `main` moves
  forward. Do not create a release branch merely to promote an accepted beta
  to stable. Do not include the patch component in branch names: use
  `releases/1.0`, not `releases/1.0.x` or `releases/1.0.1`.
- Start from a clean working tree. If tracked files are dirty, stop and ask
  before changing release metadata.
- Fetch tags before planning:

  ```bash
  git fetch origin --tags
  ```

- Treat `apps/desktop/package.json` as the desktop release version source.
  The root `package.json` version is not the desktop app release version.
- Always use a leading-`v` tag such as `v0.0.1-alpha.5`.
- The tag version, `apps/desktop/package.json` version, and
  `CHANGELOG.md` release heading must match.
- Before moving `main` to a new major/minor train, confirm the user has chosen
  to cut the prior train's maintenance branch. Create it from the selected
  current `main` commit, which may intentionally include post-release fixes
  and enhancements. Do not assume an already-published stable tag is the
  correct branch point.
- After that branch cut, patch releases for the prior train must land on its
  maintenance branch. Until the cut, release patches for the active train from
  `main`.
- Do not create or push the tag until the version and changelog are committed
  and present on the intended release branch.
- Before pushing a release tag, verify the `apple-signing` GitHub Environment
  exists on `pwrdrvr/PwrSnap`, requires reviewer approval, is scoped to `v*`
  release tags, and has the Apple signing/notarization secrets required by
  the workflow. Apple signing/notarization secrets must NOT exist as
  repository-level secrets.
- Do not use GitHub generated release notes as the final notes.
- Do not create the GitHub Release by hand before the build succeeds. Let
  the CI publish job create it from the signed/notarized build and matching
  changelog notes.
- Never promote a GitHub Release to Latest as part of this skill. Every release
  task ends with the release still marked Pre-release; the operator promotes it
  manually in GitHub only after their own smoke checks.
- Every release, including alpha/beta/RC, must inspect the **remote** Winget
  manifests and Homebrew cask before editing metadata and again at handoff.
  Follow the package-manager runbook; local `winget show` / `brew info` alone
  do not establish the published version.
- Keep both package channels as current as practical with the newest eligible
  stable release. A newly uploaded GitHub Pre-release is not eligible, even
  with bare stable SemVer. Catch up an older eligible release when authorized;
  otherwise prepare the payload and name the owner/blocker. Never publish an
  alpha/beta/RC to these stable packages or downgrade a channel automatically.
- A bump workflow, open PR, or merged manifest is not proof of client
  availability. Record submission links, accepted source versions, refreshed
  client versions, validation results, and pending review/index/cache delays
  separately. Do not declare the channels current while any of these is unknown.
- Public cross-repository audits/searches use the organization-provided
  `DISTRIBUTION_READ_TOKEN` only on read steps, with
  `GH_TOKEN: ${{ secrets.DISTRIBUTION_READ_TOKEN || github.token }}` so fork PRs
  retain the workflow-token fallback. It is a public-read-only fine-grained PAT,
  not a push/submission/release credential. Leave unrelated operations on their
  existing tokens, and never print/copy the secret or broaden its permissions.
  Follow the runbook's expiration/rotation requirements. HTTP 429 and incomplete
  search results remain blockers after bounded retries, never package absence.
- Do not force-push the default branch or rewrite an existing release tag
  without explicit user approval.
- Keep the MIT license intact: do not swap LICENSE for a different SPDX or
  drift any workspace `package.json` away from `"license": "MIT"`.

## Select SemVer Separately From GitHub Release State

Make two independent decisions before editing metadata:

1. **SemVer version channel** controls the app's baked version, the tag, and
   the changelog heading. They must be the same value, except for the tag's
   leading `v`.
2. **GitHub Release creation state** is always `isPrerelease=true`. The
   workflow's `--prerelease` is mandatory even for a bare stable SemVer tag.
   Never infer this GitHub flag from the SemVer suffix, and never transition it
   to Latest: that is a manual operator action after smoke checks.

Choose the SemVer form by source branch and intent:

| Source branch and intent | Matching package / tag / heading version |
| --- | --- |
| `main` active-train alpha | `N.N.N-alpha.N` |
| `main` active-train beta | `N.N.N-beta.N` |
| `main` accepted stable or follow-up patch before the branch cut | `N.N.P` |
| `releases/N.N` maintenance candidate | `N.N.P-prerelease.N` |
| `releases/N.N` later maintenance release candidate | `N.N.P-rc.N` |
| `releases/N.N` accepted maintenance patch | `N.N.P` |

Keep the same `N.N.P` while advancing a maintenance candidate from
`-prerelease.N` to `-rc.N`; do not consume bare patch versions for candidates.
For example, failed `1.0.0-prerelease.1` and unpromoted `1.0.0-rc.1` do not
justify jumping the first stable release to `1.0.4`. Create or tag bare
`N.N.P` only after the user explicitly says the candidate is accepted after
smoke checks.

The metadata checker compares the release tag with `apps/desktop/package.json`
and the `CHANGELOG.md` heading. Therefore, an alpha commit cannot also receive
a literal beta tag without changing metadata. If “beta” means the same
application source, make a signed metadata-only commit that changes the
package version and changelog heading to `N.N.N-beta.N`, then tag that commit.
If the user instead requires the exact alpha SHA to be tagged as beta, stop and
ask them to choose whether to change checker/workflow semantics before tagging;
the current checker rejects that exact-SHA beta tag.

## Release Branch Preflight

For every release, identify `RELEASE_BRANCH` before editing files:

- Use `main` while it still carries the major/minor train being released. This
  is the normal path for an accepted beta becoming its first stable release and
  for follow-up `N.N.P` releases made before the next major/minor effort.
- Use `releases/<major>.<minor>` only after that train has been explicitly cut
  away from `main`. It is the sole release branch for later maintenance
  candidates and patches on that train.

Cut a maintenance branch as part of starting the next major/minor development
line, not as part of promoting a prerelease. The user chooses the branch point;
normally it is the current `main` tip so small post-release fixes remain
available for the next `N.N.P` patch:

```bash
git fetch origin --tags
git switch main
git pull --ff-only
git switch -c releases/<current-major>.<current-minor>
git push -u origin releases/<current-major>.<current-minor>
```

Then return to `main` and make a separate signed metadata checkpoint that
starts the next major/minor alpha train. Do not cut a `releases/N.N` branch,
or bump `main` to the next train, until the user has explicitly made that
product decision. If `main` is already on the next train, verify the prior
train's maintenance branch exists before preparing a prior-train patch.

## Prepare Release Metadata

1. Run the mandatory **Before every release** inspection in the
   [package-manager runbook](../../../docs/package-manager-release-runbook.md).
   Record GitHub Latest and the highest published stable SemVer, Winget
   `PwrDrvr.PwrSnap` (or confirmed absence), Homebrew
   `pwrdrvr/tap/pwrsnap`, and pending submissions. Select each channel's target
   before determining the next version from the previous tag and user intent:

   ```bash
   node scripts/release/audit-package-channels.mjs .local/package-channels/audit.json
   ```

   The reusable `distribution-audit.yml` performs the same public-read-only
   inspection in release CI before preparation and after publication. Verify
   its report and token-source boolean; metadata sharing alone does not prove
   successful runtime searches. A preflight failure blocks preparation. A
   post-publication failure needs follow-up without republishing the release.

   ```bash
   git tag --sort=-version:refname | head -n 10
   gh release list --limit 10
   ```

2. Update `apps/desktop/package.json` without creating a tag yet:

   ```bash
   pnpm --filter @pwrsnap/desktop version <version> --no-git-tag-version
   ```

   If that command is not available in the current pnpm version, edit only
   `apps/desktop/package.json` and preserve JSON formatting.

3. Add a top `CHANGELOG.md` entry:

   ```md
   ## v0.0.1-alpha.5 - YYYY-MM-DD
   ```

   Write release notes for users/operators, not as commit summaries. Preserve
   the same substance in GitHub release notes.

   Each bullet must use this shape:

   ```md
   - <Feature Area> - <Added|Improved|Fixed> <user-visible behavior and why it matters>.
   ```

   Good examples:

   ```md
   - Composer - Improved complex Markdown pastes with lists, inline code, and nested code blocks.
   - Thread Search - Escape now dismisses search, pairing naturally with Cmd/Ctrl+Shift+F to open it.
   - Thread List Pull Request Info - Merged PR commits no longer show as unpushed work.
   - Minor - Dependency updates and small UI polish.
   ```

   Avoid vague bullets that only summarize the commit mechanic, such as
   "Improved paste handling", "Added Escape-key handling", "Fixed progress
   chips", or "Updated dependencies". A good note answers: what
   feature/surface changed, whether it was Added/Improved/Fixed, and what
   user-visible behavior changed. Roll low-value maintenance-only items into
   `Minor - ...` unless they affect installs, updates, data safety, or a major
   workflow.

4. Run the metadata gate locally before committing:

   ```bash
   RELEASE_TAG=v<version> pnpm release:check
   ```

5. Reuse the release branch's normal CI as the source gate. Inspect the latest
   release-branch `CI` run (push, or a manual branch dispatch on a maintenance
   branch) whose `headSha` equals the fetched release-branch SHA the metadata
   commit sits on. Require `completed` and `success`, and confirm the
   classifier and every selected job passed. A successful scoped run
   qualifies. When product jobs all skip, verify that the classifier selected
   a plan with no product changes. Retain the run URL, SHA and conclusion,
   plus the successful `MCP native transport` run for that same SHA.

   ```bash
   gh run list --repo pwrdrvr/PwrSnap --branch <RELEASE_BRANCH> --workflow ci.yml \
     --json databaseId,headSha,status,conclusion,url --limit 10
   ```

   Wait for pending CI. Stop on failed, cancelled, missing or unexpectedly
   skipped source checks; do not rerun them locally or bypass them. An older
   green run or a PR run does not validate a newer source commit. Do not repeat
   install, lint, typecheck, native builds, unit tests or production builds
   locally merely to cut a release; the tag's release workflow runs its own
   metadata check, typecheck, tests and packaging. Local diagnostic runs need a
   separate reason or an explicit request.

## Commit, Land, And Tag

Commit the version and changelog together. Use a signed commit; this repo's git
config should already sign commits with SSH.

```bash
git add apps/desktop/package.json CHANGELOG.md
git commit -m "chore(release): prepare v<version>"
```

Preferred fast path: the release branch is protected by a ruleset (`non_fast_forward`,
`deletion`, required `Lint`/`Build`/`Test`/`Desktop E2E` checks) with
Repository admin bypass. If the user has Repository admin on `pwrdrvr/PwrSnap`,
push the signed release metadata commit directly. This avoids running PR CI
and then running the same gates again from the release tag.

```bash
git push origin HEAD:<RELEASE_BRANCH>
git fetch origin <RELEASE_BRANCH> --tags
git pull --ff-only
```

Fallback path: if the user does not have admin bypass or the direct push is
rejected, push the release metadata commit to a short-lived topic branch,
open a PR, wait for required checks, then **squash merge** the PR. Do not use
rebase merge for release metadata PRs: GitHub may rewrite the commit SHA,
which makes it too easy to tag the pre-merge commit instead of the actual
release-branch commit.

Remember that a GitHub squash merge creates a GitHub-authored commit on
`RELEASE_BRANCH`, not the original locally signed commit. If the user requires
the release metadata commit on the release branch itself to be locally signed,
use the direct-push path or ask before using the PR fallback.

```bash
git switch -c release/v<version>
git push -u origin release/v<version>
gh pr create --base <RELEASE_BRANCH> --head release/v<version> \
  --title "chore(release): prepare v<version>" \
  --body-file .local/PR-v<version>.md
gh pr checks <pr-number> --watch --interval 10
gh pr merge <pr-number> --squash --delete-branch
git fetch origin <RELEASE_BRANCH> --tags
git switch <RELEASE_BRANCH>
git pull --ff-only
```

Fetch immediately before pushing. If the remote advanced beyond the validated
source SHA, integrate and review the new commits and require their exact-source
CI (step 5) before landing. Never force-push.

On `main`, the classifier gives a changelog and version-only push no product
jobs, so the metadata push needs no CI wait. Do not dispatch a separate full CI
run. The source CI from step 5 is the evidence for this checkpoint, including
when that run was scoped. The tag starts the release workflow, which builds,
tests and signs on its own.

After the direct push or squash merge, fetch again. Verify that the landed
commit is the intended checkpoint, that its direct parent is the CI-validated
source, and that its diff changes only `CHANGELOG.md` and the
`apps/desktop/package.json` version. Rerun the metadata gate on
`RELEASE_BRANCH`, then create exactly one tag on the actual release-branch
commit.

```bash
RELEASE_TAG=v<version> pnpm release:check
```

If signing tags is configured and works locally, prefer a signed annotated tag:

```bash
git tag -s v<version> -m "v<version>"
```

If signed tags are not available and the user approves an unsigned release tag,
create a lightweight tag instead:

```bash
git tag v<version>
```

Do not silently fall back from a failed signed tag to an unsigned tag. Ask the
user which tag form to use. Before pushing, verify the tag points at
`origin/<RELEASE_BRANCH>` or the intended release-branch commit:

```bash
git tag -v v<version>
git merge-base --is-ancestor v<version> origin/<RELEASE_BRANCH>
```

## Publish

Push the tag after the release metadata is already on `RELEASE_BRANCH`:

```bash
git push origin v<version>
```

The tag push triggers `Release Desktop (macOS universal + Apple Silicon + Windows + Linux)`. The workflow must
pass `Check release metadata` in the no-secret `Test and prepare signing input`
job before the environment-gated `Sign, notarize, publish` job can request
approval and access Apple signing secrets.

A normal tag push uses the `v*` deployment policy. A `releases/*` environment
policy only permits a manual `workflow_dispatch` retry whose ref is a
maintenance branch; do not treat that retry allowance as a preflight blocker
for a normal tag-triggered release.

For a manual dispatch retry, verify the tag already exists on GitHub and use
the maintenance branch as the workflow ref:

```bash
git ls-remote --tags origin v<version>
gh workflow run release.yml --ref <RELEASE_BRANCH> -f tag=v<version>
```

## Monitor And Verify

Find the run for the release tag and watch it. If it takes a while to appear,
sleep for 5-10 minutes before deciding it failed to start.

```bash
gh run list --workflow release.yml --limit 10
gh run watch <run-id>
```

The `Sign, notarize, publish` job pauses for `apple-signing` Environment
approval. Treat that pause as expected. Before approving, verify the workflow
run is for the intended tag, the tag points at the intended release-branch
commit, and the version/changelog metadata match the tag.

A delegated monitor that stops at the `apple-signing` approval gate has not
completed the release. Resume monitoring after approval and continue until the
workflow succeeds or fails. Release completion requires the post-publish
release-notes step to run after the assets are uploaded.

On failure, inspect logs yourself:

```bash
gh run view <run-id> --log-failed
```

After success, reuse the release workflow's signing, updater, and publication
checks. Confirm the publication log reports matching asset names, sizes, and
SHA-256 digests and inspect the public release metadata. Routine release
verification requires no local binary downloads. For a specific native smoke
test or diagnostic, use only the needed original Actions artifact and clean up
afterward. See [Verify published assets](../../../docs/desktop-release-runbook.md#verify-published-assets).

Expect signed/notarized universal and Apple Silicon macOS DMG/ZIP pairs,
`PwrSnap.dmg` (universal), `PwrSnap-arm64.dmg`, and one merged `latest-mac.yml`
whose legacy path remains universal. Both ZIPs must have blockmaps.

The workflow automatically replaces electron-builder's generated/empty GitHub
Release body with the matching `CHANGELOG.md` entry after publishing assets.
Verify that the body is present and the release is still marked as a GitHub
Pre-release before calling the release done. Report that state to the operator
for their manual smoke check and later Latest promotion; do not run a GitHub
CLI or API promotion command.

```bash
body_length="$(gh release view v<version> --repo pwrdrvr/PwrSnap --json body --jq '.body | length')"
test "$body_length" -gt 0
is_prerelease="$(gh release view v<version> --repo pwrdrvr/PwrSnap --json isPrerelease --jq '.isPrerelease')"
test "$is_prerelease" = true
```

If the automated notes step did not run or must be repaired manually, extract
the notes with the metadata checker, edit the release, and read the body /
pre-release state back:

```bash
node scripts/check-desktop-release-metadata.mjs \
  --tag v<version> \
  --notes-file .local/release-v<version>-notes.md
gh release edit v<version> --repo pwrdrvr/PwrSnap --notes-file .local/release-v<version>-notes.md
gh release view v<version> --repo pwrdrvr/PwrSnap --json body --jq '.body | length'
gh release view v<version> --repo pwrdrvr/PwrSnap --json isPrerelease --jq '.isPrerelease'
```

## Package Channels And Release Handoff

After asset/notes verification, repeat the remote baseline and perform the
**After publication or manual promotion** steps in the
[package-manager runbook](../../../docs/package-manager-release-runbook.md).
This is required even when the new release must wait for manual promotion:
check existing stable-channel lag and prepare or advance eligible updates. Use
CI-verified release metadata to prepare manifests. Acquire installer bytes only
for a native validation that requires them.
Inspect `distribution-audit-after`'s report; a complete source audit still does
not prove client indexing, installation or upgrade. No audit uses the read token
to submit manifests or prove Homebrew publication.

Use `pwrdrvr/homebrew-tap`'s automatic `bump.yml` publisher; the cask
uses the universal macOS DMG on both Intel and Apple Silicon. Winget uses the
signed Windows x64 NSIS installer and requires first submission if its remote
package directory is absent. Its local `1.0.3` manifests are a historical
starter, not evidence of publication. Do not modify another thread's checkout
to prepare either update.

Keep the newly published release marked Pre-release. Leave a concrete follow-up
for the operator to resume channel updates after manual promotion, including
target version, artifact URLs/digests, payload or submission links, test gaps,
owner, next action and next check time. Report GitHub publication separately
from each channel's state using the runbook's completion record. Pending channel
work must remain owned through acceptance and refreshed-client verification;
it is not complete merely because the GitHub release workflow succeeded.

## Local Fallback

Use the local path only when CI is unavailable or the user explicitly asks for
local signing/notarization. Follow
[../../../docs/desktop-release-runbook.md](../../../docs/desktop-release-runbook.md)
for required Apple and GitHub secrets.

```bash
pnpm --filter @pwrsnap/desktop package:dryrun
pnpm --filter @pwrsnap/desktop package
pnpm --filter @pwrsnap/desktop release
```

## Homebrew automation contract

Routine stable Homebrew updates are published automatically by the vendor tap,
after artifact-backed native validation; do not open or merge per-release bump
PRs. Follow the current package-manager runbook's automatic-publication section.
CI must use the original successful release-build Actions artifacts and verify
published SHA-256/size. No published release-installer download fallback is
allowed. Missing/expired artifacts are named blockers, not permission to fetch
from release URLs or rebuild published bytes. Signed artifact retention is 90
days. Immediate dispatch is optional; the tap's 15-minute schedule remains the
fallback. Verify tap main and a refreshed client before declaring publication.
