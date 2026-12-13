#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "../../../scripts/lib/cli-entrypoint.mjs";
import { buildBudgetThreadEnv, resolveLocalCpuBudget } from "../../../scripts/local-cpu-budget.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const desktopRoot = resolve(dirname(scriptPath), "..");
const repositoryRoot = resolve(desktopRoot, "../..");
const cliPath = resolve(desktopRoot, "node_modules/electron-vite/bin/electron-vite.js");

export function buildDesktop(args = [], options = {}) {
  const run = options.spawnSync ?? spawnSync;
  const baseEnv = options.env ?? process.env;
  const budgetLookupEnv =
    options.env && !("PWRAGENT_HOME" in options.env) && process.env.PWRAGENT_HOME
      ? { ...baseEnv, PWRAGENT_HOME: process.env.PWRAGENT_HOME }
      : baseEnv;
  const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot, env: budgetLookupEnv });
  const budgetEnv = localBudget ? buildBudgetThreadEnv(localBudget.units, baseEnv) : {};
  const result = run(
    options.node ?? process.execPath,
    [cliPath, "build", ...args],
    {
      cwd: desktopRoot,
      env: { ...baseEnv, ...budgetEnv },
      stdio: "inherit",
    },
  );
  if (result.error) {
    console.error(`Desktop build failed: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

if (isCliEntrypoint(import.meta.url)) {
  process.exitCode = buildDesktop(process.argv.slice(2));
}
