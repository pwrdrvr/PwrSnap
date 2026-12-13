#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "./lib/cli-entrypoint.mjs";
import { resolveRustEnvironment } from "./lib/rust-environment.mjs";
import { buildBudgetThreadEnv, resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

export const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
export const MCP_MANIFEST_PATH = "crates/pwrsnap-mcp/Cargo.toml";

export function runMcpTests(args = [], options = {}) {
  const baseEnv = options.env ?? process.env;
  const run = options.spawnSync ?? spawnSync;
  const rust = options.rust ?? resolveRustEnvironment({ cwd: repositoryRoot, env: baseEnv });
  if (!rust) {
    throw new Error("Cargo is unavailable. Install Rust or add its toolchain to PATH, then run pnpm test:mcp.");
  }
  const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot, env: rust.env });
  const budgetEnv = localBudget ? buildBudgetThreadEnv(localBudget.units, rust.env) : {};
  const result = run(
    rust.cargo,
    ["test", "--locked", "--manifest-path", join(repositoryRoot, MCP_MANIFEST_PATH), ...args],
    {
      cwd: repositoryRoot,
      env: { ...rust.env, ...budgetEnv },
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (isCliEntrypoint(import.meta.url)) {
  process.exitCode = runMcpTests(process.argv.slice(2));
}
