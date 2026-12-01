import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
export const buildInputs = [
  "crates", ".cargo", "Cargo.lock", "Cargo.toml", "rust-toolchain", "rust-toolchain.toml",
  ".gitattributes", ".github/workflows/ci.yml", ".github/actions/build-ci-native",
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

if (isCliEntrypoint(import.meta.url)) {
  const dir = "apps/desktop/build/mcp";
  const binary = join(dir, process.platform === "win32" ? "pwrsnap-mcp.exe" : "pwrsnap-mcp");
  const checksum = join(dir, "host.sha256");
  const command = process.argv[2];
  if (command === "key") {
    const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
    // A host without an image identity can still compile from source.
    if (!process.env.ImageVersion) {
      console.log("Runner image version unavailable, building the Rust helper locally.");
      process.exit(0);
    }
    const tracked = run("git", ["ls-tree", "-r", "HEAD", "--", ...buildInputs]);
    const tree = JSON.stringify([tracked, nativeEntryPoints("package.json"), nativeEntryPoints("apps/desktop/package.json")]);
    const key = hostKey({ tree,
      compiler: run("rustc", ["-vV"]), cargo: run("cargo", ["-V"]), image: process.env.ImageVersion,
      os: process.env.RUNNER_OS, arch: process.env.RUNNER_ARCH });
    appendFileSync(process.env.GITHUB_OUTPUT, "key=" + key + "\n");
  } else if (command === "seal" || command === "verify") {
    const digest = hash(readFileSync(binary));
    if (command === "verify" && readFileSync(checksum, "utf8") !== digest) throw new Error("Invalid cached helper checksum");
    execFileSync(binary, ["--version"], { stdio: "inherit" });
    if (command === "seal") writeFileSync(checksum, digest);
  } else throw new Error("Expected key, seal or verify");
}
