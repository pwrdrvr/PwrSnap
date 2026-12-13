#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "./lib/cli-entrypoint.mjs";
import { hasCliFlag, resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

export const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
export const WORKSPACE_TYPECHECK_PROJECTS = [
  "packages/shared/tsconfig.json",
  "apps/desktop/tsconfig.json",
];

export function runTypecheck(argv = process.argv.slice(2), options = {}) {
  const args = [...argv];
  const packageScope = args[0] === "--package";
  if (packageScope) args.shift();

  const baseEnv = options.env ?? process.env;
  const cwd = options.cwd ?? (packageScope ? process.cwd() : repositoryRoot);
  const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot, env: baseEnv });
  const env = localBudget
    ? { ...baseEnv, GOMAXPROCS: baseEnv.GOMAXPROCS || String(localBudget.units) }
    : baseEnv;

  const compiler = resolve(repositoryRoot, "node_modules/typescript-native/bin/tsc");
  const explicitConcurrencyOrInfo = hasCliFlag(args, [
    "--checkers",
    "--singleThreaded",
    "--help",
    "-h",
    "--version",
    "-v",
  ]);
  const checkerArgs = localBudget && !explicitConcurrencyOrInfo
    ? ["--checkers", String(localBudget.units)]
    : [];
  const projects = packageScope ? ["tsconfig.json"] : WORKSPACE_TYPECHECK_PROJECTS;
  const run = options.spawnSync ?? spawnSync;

  for (const config of projects) {
    const result = run(
      options.node ?? process.execPath,
      [compiler, "--noEmit", "-p", config, ...checkerArgs, ...args],
      { cwd, env, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (isCliEntrypoint(import.meta.url)) {
  process.exitCode = runTypecheck(process.argv.slice(2));
}
