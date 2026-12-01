import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { testArguments } from "../check-changed.mjs";

const files = JSON.parse(process.env.PWRSNAP_RELATED_FILES);
let args = ["run", "--config", "vitest.workspace.ts"];
if (files.length) {
  const selection = testArguments(files);
  // Use Node directly: cmd.exe caps command lines at 8191 characters.
  // A selection too large for CreateProcess gets the full run on either OS.
  if (selection[2] === "related" && selection.join(" ").length < 28000) args = selection.slice(2);
}
console.log("Unit selection:", args[0], "for", files.length, "changed inputs");
const result = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), ...args,
  "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs"], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
