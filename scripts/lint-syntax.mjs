#!/usr/bin/env node
import { isCliEntrypoint } from "./lib/cli-entrypoint.mjs";
import { runOxlint } from "./oxlint.mjs";

export const SYNTAX_LINT_PATHS = [
  "apps",
  "packages",
  "scripts",
  "vitest.workspace.ts",
  ".pnpmfile.cjs",
  ".pnpmfile-global.cjs",
];

if (isCliEntrypoint(import.meta.url)) {
  process.exitCode = runOxlint(".oxlintrc.json", SYNTAX_LINT_PATHS, {
    extraArgs: process.argv.slice(2),
  });
}
