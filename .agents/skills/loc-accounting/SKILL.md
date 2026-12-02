---
name: loc-accounting
description: Count and compare PwrSnap lines of code from Git-tracked snapshots, with product, test, documentation, generated, and vendored breakdowns. Use for LOC reports, historical comparisons, or comparing cloc with loccount.
---

# PwrSnap LOC accounting

Produce a reproducible, read-only snapshot. Use `cloc` code lines for
comparability with other Pwr repositories unless the user specifies a different
metric. Treat LOC and the test-to-product ratio as size measures. Assess feature
completeness, test coverage, quality, and effort separately when requested.

## Pin and select the input

- Resolve the repository root with `git rev-parse --show-toplevel`. Run Git
  commands that select or verify snapshot files with `git -C "$repo_root"`
  so the file paths are relative to the repository root. Record that root,
  the full and short commit IDs, and tool versions.
  State whether you verified a requested remote tip. A local `origin/main`
  records the last fetched tip. Keep any checkout or ref changes within the
  user's authorization.
- Use the requested commit's tracked files. Verify that the index and tracked
  contents match it before counting a checkout. For a dirty checkout or a
  historical commit, run both commands below with the pinned `commit` and an
  absolute `scratch` directory. Compare the archive's extracted paths against
  the tree inventory and account for archive attributes, missing paths, and
  LFS pointers. Skip symlinks such as `.claude/skills` and
  `CLAUDE.md` aliases to avoid counting their targets twice. Account for
  gitlinks separately and say whether submodule contents were included.

  ```sh
  repo_root=$(git rev-parse --show-toplevel) &&
    git -C "$repo_root" archive --format=tar --output="$scratch/snapshot.tar" "$commit" &&
    git -C "$repo_root" ls-tree -r -z "$commit" > "$scratch/tracked-tree"
  ```

- Exclude lockfiles, including `pnpm-lock.yaml` and `crates/pwrsnap-mcp/Cargo.lock`,
  and the generated `THIRD_PARTY_LICENSES` report. Check historical snapshots
  for other lockfile names. Keep documentation, design, and other tracked
  generated or third-party text in the report by default. Apply requested
  exclusions before counting and identify substantial excluded material.
- PwrSnap's Git LFS rules cover Playwright WebP goldens under
  `apps/desktop/e2e/*.spec.ts-snapshots/`. Record them as binary test artifacts
  outside the LOC count, including when the snapshot contains only pointers.

## Count once and reconcile

Use `cloc` from PATH. Build one list of selected regular files relative to
the snapshot root. The list is line-delimited, so detect filenames containing
newlines and use a safe alternative or report the limitation. Pick a single
character absent from every selected path and from `cloc --show-lang` language
names. From the snapshot root, use an empty config file to avoid local options
affecting the count. Keep the config, input list, and reports in scratch space.

```sh
cloc --config "$empty_config" --list-file="$file_list" --by-file --csv \
  --csv-delimiter="$delimiter" --report-file="$report" --ignored="$ignored"
```

`cloc` can emit unquoted filenames containing commas or quotes. Split data
rows on the chosen literal delimiter and verify their fields. Use `cloc`'s
default duplicate handling. Derive language and exclusive category totals
from the same by-file run and reconcile blank, comment, and code totals to
its `SUM` row. Check the exit status, diagnostics, and ignored-file reasons.
Verify that each selected file was counted or has an explained omission.
With a custom delimiter, `cloc` 2.10 can insert a comma after the first
character of an ignored filename. Match those entries against the omitted
input paths before attributing a reason.
Summarize timeouts, duplicate files, binaries, and unknown formats without
dumping per-file output. If `cloc` is unavailable, report the blocker or
label the alternative metric explicitly.

## Classify PwrSnap paths

Check the layout at the pinned commit and inspect large or ambiguous entries.
Apply the following order so each counted file contributes to one bucket.

1. **Generated or vendored text.** Identify confirmed generated outputs and
   vendored copies. Keep maintained ports such as the adapted Rust Windows
   relay transport with product code.
2. **Documentation and agent guidance.** Include `docs/`, Markdown wherever
   it appears, and other prose such as licenses. Count skill metadata and
   executable helpers with repository tooling.
3. **Desktop E2E.** Include `apps/desktop/e2e/`,
   `apps/desktop/playwright.config.ts`, and E2E harnesses and fixtures under
   `scripts/e2e/`. State how test fixtures were counted.
4. **Other tests and test support.** Include `*.test.*`, `*.spec.*`,
   `__tests__/`, `tests/`, and `apps/desktop/src/test-setup/`. Include
   `vitest.workspace.ts`, `apps/desktop/scripts/ci-retry-fixtures/`, and
   other test-only fixtures and runners. Split integration from unit tests
   when requested.
5. **Design references.** Include the `design/` handoff artboards, JSX, and
   CSS. Renderer code and CSS ship from the desktop source tree.
6. **Product source.** Break out `apps/desktop/src/main/`, `src/preload/`, and
   `src/renderer/` under the desktop app, `apps/desktop/native/`,
   `packages/shared/src/`, `packages/pwrsnap/bin/`, and
   `crates/pwrsnap-mcp/src/`. Include the maintained SQL in
   `apps/desktop/src/main/persistence/migrations/` in desktop main. When
   reporting schema evolution, count versioned files and distinguish
   `0001_init.sql` from later migrations. Version IDs can have gaps.
7. **Repository tooling and other tracked text.** Account for `.github/`,
   `scripts/`, `apps/desktop/scripts/`, `apps/desktop/perf-bench/`, skill
   tooling, and build and package configuration here. Identify any residual
   material that affects the comparison.

## Optional loccount comparison

If requested or useful, compare `loccount` on the same selected paths. Check
PATH or `~/.local/bin/loccount` and record `-V`. Use `--no-duplicates` to
approximate `cloc`'s default duplicate handling, `-j` for JSON output, and
`-k` when passing explicit paths inside a recognized Git checkout. Check
argument limits before passing a large list. Splitting into separate runs
loses global deduplication. If a large explicit-path run is impractical,
copy the selected files into a temporary directory with their relative paths
intact and run `loccount --no-duplicates -j .` from there. Record the input
method and any differences in the effective selection.

Even with identical paths, `loccount` can skip hidden paths, README files,
symlinks, and generated files, and its language identification differs.
Capture scanner errors and warnings even on a successful exit. It has no
comment or blank totals, and logical LOC support varies by language. Label
any partial logical LOC result with the languages it covers.

## Report and compare

Lead with the commit, total code lines, product, other tests and E2E subtotals,
and the test-to-product ratio. State which test buckets the ratio includes.
Report file and code counts by language and category, the comment total,
and exclusions or limitations. For historical or cross-repository comparisons,
use matching metrics, duplicate handling, and scope. Explain any remaining
differences and keep previous counts tied to their commits.
