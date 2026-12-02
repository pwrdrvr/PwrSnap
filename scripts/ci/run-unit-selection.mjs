import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { testArguments } from "../check-changed.mjs";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export function unitSelection(files, scope = { changedInputs: files.length }) {
  const fullArgs = ["run", "--config", "vitest.workspace.ts"];
  if (!files.length) return { ...scope, mode: scope.reason ? "full-fallback" : "full", args: fullArgs };
  if (scope.exactSuites) return { ...scope, mode: "suites", args: [...fullArgs, ...files] };
  const selection = testArguments(files);
  if (selection[2] !== "related") return { ...scope, mode: "full-fallback", reason: "unsupported-input", args: fullArgs };
  // Use Node directly to bypass cmd.exe's 8191-character limit. Leave room
  // for the executable path and reporter options under the CreateProcess limit.
  if (selection.join(" ").length >= 28000) return { ...scope, mode: "full-fallback", reason: "command-length-limit", args: fullArgs };
  return { ...scope, mode: "related", args: selection.slice(2) };
}

if (isCliEntrypoint(import.meta.url)) {
  const files = JSON.parse(process.env.PWRSNAP_RELATED_FILES);
  const scope = process.env.PWRSNAP_UNIT_SCOPE ? JSON.parse(process.env.PWRSNAP_UNIT_SCOPE) : undefined;
  const { args, mode, ...details } = unitSelection(files, scope);
  console.log("Unit selection:", mode, details);
  const result = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), ...args,
    "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs"], {
    stdio: "inherit", env: { ...process.env, PWRSNAP_UNIT_SELECTION: mode, PWRSNAP_UNIT_SCOPE: JSON.stringify(details) },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
