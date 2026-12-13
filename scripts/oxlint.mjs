import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasCliFlag, resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

export const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export function oxlintBin() {
  const require = createRequire(import.meta.url);
  const packageFile = require.resolve("oxlint/package.json");
  const { bin } = JSON.parse(readFileSync(packageFile, "utf8"));
  return resolve(dirname(packageFile), bin.oxlint);
}

export function runOxlint(config, paths, options = {}) {
  const baseEnv = options.env ?? process.env;
  const extraArgs = options.extraArgs ?? [];
  const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot, env: baseEnv });
  const explicitThreadsFlag = hasCliFlag(extraArgs, ["--threads"]);
  const threads = explicitThreadsFlag
    ? undefined
    : (baseEnv.OXLINT_THREADS
      || (options.defaultThreads !== undefined ? String(options.defaultThreads) : undefined)
      || (localBudget ? String(localBudget.units) : undefined));
  const run = options.spawnSync ?? spawnSync;
  const result = run(options.node ?? process.execPath, [
    oxlintBin(),
    "--config",
    config,
    ...(threads ? ["--threads", threads] : []),
    ...extraArgs,
    ...paths,
  ], { cwd: repositoryRoot, env: baseEnv, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
