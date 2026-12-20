import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";
import { resolveRustEnvironment } from "../lib/rust-environment.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
export const buildInputs = [
  "crates", ".cargo", "Cargo.lock", "Cargo.toml", "rust-toolchain", "rust-toolchain.toml",
  ".gitattributes", ".github/workflows/ci.yml", ".github/actions/build-ci-native",
  ".github/actions/setup-rust",
  "apps/desktop/scripts/build-mcp.mjs", "apps/desktop/scripts/build-native.mjs",
  "scripts/lib/rust-environment.mjs", "scripts/ci/mcp-host-cache.mjs",
];

export function hostKey({ tree, compiler, cargo, image, os, arch }) {
  if (![tree, compiler, cargo, image, os, arch].every(Boolean)) throw new Error("Missing Rust cache identity");
  return "pwrsnap-host-mcp-v1-" + hash(JSON.stringify([tree, compiler, cargo, image, os, arch]));
}

function nativeEntryPoints(file) {
  const { scripts, packageManager } = JSON.parse(readFileSync(file, "utf8"));
  return [packageManager, scripts["prebuild:native"], scripts["build:native"], scripts["postbuild:native"]];
}

export function checkoutKey(cwd, env, runRust = spawnSync) {
  const rust = resolveRustEnvironment({ cwd, env, run: runRust });
  if (!rust) throw new Error("Cargo is unavailable for the native build");
  const version = (tool, args) => {
    const result = runRust(tool, args, { cwd, env: rust.env, encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(tool + " version probe failed: " + result.stderr);
    return result.stdout.trim();
  };
  const tracked = execFileSync("git", ["ls-tree", "-r", "HEAD", "--", ...buildInputs], { cwd, encoding: "utf8" }).trim();
  const entryPoints = ["package.json", "apps/desktop/package.json"].map((file) => nativeEntryPoints(join(cwd, file)));
  return hostKey({ tree: JSON.stringify([tracked, ...entryPoints]),
    compiler: version("rustc", ["-vV"]), cargo: version(rust.cargo, ["-V"]),
    image: env.ImageVersion, os: env.RUNNER_OS, arch: env.RUNNER_ARCH });
}

if (isCliEntrypoint(import.meta.url)) {
  const dir = "apps/desktop/build/mcp";
  const binary = join(dir, process.platform === "win32" ? "pwrsnap-mcp.exe" : "pwrsnap-mcp");
  const checksum = join(dir, "host.sha256");
  const command = process.argv[2];
  if (command === "key") {
    // A host without an image identity can still compile from source.
    if (!process.env.ImageVersion) {
      console.log("Runner image version unavailable, building the Rust helper locally.");
      process.exit(0);
    }
    const key = checkoutKey(process.cwd(), process.env);
    appendFileSync(process.env.GITHUB_OUTPUT, "key=" + key + "\n");
  } else if (command === "seal" || command === "verify") {
    const digest = hash(readFileSync(binary));
    if (command === "verify" && readFileSync(checksum, "utf8") !== digest) throw new Error("Invalid cached helper checksum");
    execFileSync(binary, ["--version"], { stdio: "inherit" });
    if (command === "seal") writeFileSync(checksum, digest);
  } else throw new Error("Expected key, seal or verify");
}
