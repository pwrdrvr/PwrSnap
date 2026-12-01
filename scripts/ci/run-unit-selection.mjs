import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { testArguments } from "../check-changed.mjs";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export function unitSelection(files) {
  const selection = testArguments(files);
  // Use Node directly: cmd.exe caps command lines at 8191 characters.
  // A selection too large for CreateProcess gets the full run on either OS.
  if (selection[2] === "related" && selection.join(" ").length < 28000) {
    return { mode: "related", args: selection.slice(2) };
  }
  return { mode: files.length ? "full-fallback" : "full", args: ["run", "--config", "vitest.workspace.ts"] };
}

if (isCliEntrypoint(import.meta.url)) {
  const files = JSON.parse(process.env.PWRSNAP_RELATED_FILES);
  const { args, mode } = unitSelection(files);
  console.log("Unit selection:", mode, "for", files.length, "changed inputs");
  const result = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), ...args,
    "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs"], {
    stdio: "inherit", env: { ...process.env, PWRSNAP_UNIT_SELECTION: mode },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
