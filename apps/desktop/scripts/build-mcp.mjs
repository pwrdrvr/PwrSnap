#!/usr/bin/env node
// Native stdio transport. Packaged macOS helpers are universal; developer/test
// builds may request --host. Fail rather than ship a missing/stale executable.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCliEntrypoint } from "../../../scripts/lib/cli-entrypoint.mjs";
import { resolveRustEnvironment } from "../../../scripts/lib/rust-environment.mjs";
import { buildBudgetThreadEnv, resolveLocalCpuBudget } from "../../../scripts/local-cpu-budget.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const manifest = join(root, "crates/pwrsnap-mcp/Cargo.toml");
const output = join(root, "apps/desktop/build/mcp");

export function resolveMcpBuildEnv(baseEnv = process.env, cwd = root) {
  const localBudget = resolveLocalCpuBudget({ cwd, env: baseEnv });
  if (!localBudget) return baseEnv;
  return { ...baseEnv, ...buildBudgetThreadEnv(localBudget.units, baseEnv) };
}

if (isCliEntrypoint(import.meta.url)) {
  const rust = resolveRustEnvironment({ cwd: root });
  if (!rust) throw new Error("Cargo is unavailable. Install Rust or add its toolchain to PATH, then run pnpm build:native.");
  const buildEnv = resolveMcpBuildEnv(rust.env, root);
  function run(command, args) {
    const resolved = command === "cargo" ? rust.cargo : command === "rustup" ? rust.rustup ?? command : command;
    const result = spawnSync(resolved, args, { cwd: root, stdio: "inherit", env: buildEnv });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
  }
  mkdirSync(output, { recursive: true });
  const targets =
    process.platform === "darwin" && !process.argv.includes("--host")
      ? ["aarch64-apple-darwin", "x86_64-apple-darwin"]
      : [];
  if (targets.length) {
    run("rustup", ["target", "add", ...targets]);
    for (const target of targets)
      run("cargo", [
        "build",
        "--locked",
        "--release",
        "--manifest-path",
        manifest,
        "--target",
        target
      ]);
    run("lipo", [
      "-create",
      ...targets.map((target) =>
        join(root, "crates/pwrsnap-mcp/target", target, "release/pwrsnap-mcp")
      ),
      "-output",
      join(output, "pwrsnap-mcp")
    ]);
  } else {
    run("cargo", ["build", "--locked", "--release", "--manifest-path", manifest]);
    const name = process.platform === "win32" ? "pwrsnap-mcp.exe" : "pwrsnap-mcp";
    copyFileSync(resolve(root, "crates/pwrsnap-mcp/target/release", name), join(output, name));
  }

  run(process.execPath, [join(root, "scripts/check-mcp-rust-licenses.mjs"), "--verify-cargo"]);
}
