#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "./lib/cli-entrypoint.mjs";
import { buildBudgetThreadEnv, resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

export function runVitest(args = process.argv.slice(2), options = {}) {
  const vitestEntry = resolve(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  const watchMode = args[0] === "--watch-mode";
  const vitestArgs = watchMode
    ? ["--config", "vitest.workspace.ts", ...args.slice(1)]
    : ["run", "--config", "vitest.workspace.ts", ...args];

  const baseEnv = options.env ?? process.env;
  const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot, env: baseEnv });
  const env = localBudget
    ? { ...baseEnv, ...buildBudgetThreadEnv(localBudget.units, baseEnv) }
    : baseEnv;

  const run = options.spawnSync ?? spawnSync;
  const result = run(options.node ?? process.execPath, [vitestEntry, ...vitestArgs], {
    cwd: repositoryRoot,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.signal && !options.spawnSync) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}

if (isCliEntrypoint(import.meta.url)) {
  process.exit(runVitest(process.argv.slice(2)));
}
