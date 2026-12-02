// Playwright config for the desktop E2E suite. Modeled on PwrAgnt's
// shape — single worker, no parallelism (Electron tests share the
// global Electron runtime; parallel launches collide on the
// single-instance lock and on the per-user data dir).
//
// Specs live under `./e2e/`. Each spec launches a fresh Electron
// process via `_electron.launch()` against a tmpdir HOME, so tests
// are independent at the OS level even though Playwright runs them
// serially.

import { defineConfig } from "@playwright/test";

const skipLinuxVisualRegression =
  process.env.PWRSNAP_E2E_SKIP_LINUX_VISUAL_REGRESSION === "1";

// These renderer interaction specs run in full on Linux. Keep platform window,
// clipboard, hotkey, capture and visual checks on their native hosts. New
// specs default to all platforms until their portable coverage is reviewed.
export const portableRendererSpecs = [
  "editor-crop-clip", "editor-crop-hide", "editor-shape-tool", "editor-sticky-tool",
  "library-day-header-overlap", "library-layers-panel", "library-right-rail",
  "library-seeded-thumbnails", "library-select-all-chrome"
];
// Video edits still exercise every native integration scenario. These cases
// exclusively edit still images. Unlisted and newly added specs run everywhere.
export const stillEditorSpecs = [
  "editor", "editor-activity-bar", "editor-border-outline", "editor-crop-clip",
  "editor-crop-drag", "editor-crop-hide", "editor-drag-undo", "editor-file-drop",
  "editor-history-crop-roundtrip", "editor-shape-tool", "editor-source-hide",
  "editor-sticky-tool", "editor-text-outline", "editor-tool-styles",
  "editor-v2-capture-open", "editor-v2-edit-undo-redo",
];
const selection = process.env.PWRSNAP_E2E_SELECTION ?? "full";
const testIgnore = skipLinuxVisualRegression ? ["**/visual-regression.spec.ts"] : [];
const nativeExclusions = selection === "video-edit" ? stillEditorSpecs : selection === "renderer" ? portableRendererSpecs : [];
const filterNative = nativeExclusions.length > 0 && process.platform !== "linux";
if (filterNative) testIgnore.push(...nativeExclusions.map((name) => "**/" + name + ".spec.ts"));
const selectedSpecs: string[] | undefined = selection === "full" || nativeExclusions.length > 0
  ? undefined : JSON.parse(selection);
if (selectedSpecs && (!Array.isArray(selectedSpecs) || !selectedSpecs.length ||
    !selectedSpecs.every((name) => typeof name === "string" && /^[\w-]+\.spec\.ts$/.test(name)))) {
  throw new Error("Invalid CI Playwright selection");
}

export default defineConfig({
  testDir: "./e2e",
  metadata: { ciSelection: selectedSpecs ? "specs" : filterNative ? selection : "full" },
  testIgnore,
  ...(selectedSpecs ? { testMatch: selectedSpecs.map((name) => "**/" + name) } : {}),
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  outputDir: "./test-results",
  reporter: process.env.CI
    ? [
        ["html", { outputFolder: "playwright-report", open: "never" }],
        ["list"],
        ...(process.env.PWRSNAP_CI_TEST_REPORT
          ? [["../../scripts/ci/playwright-ci-reporter.mjs"] as [string]]
          : [])
      ]
    : "list",
  use: {
    screenshot: process.env.CI ? "only-on-failure" : "off",
    trace: "on-first-retry",
    video: process.env.CI ? "retain-on-failure" : "off"
  }
});
