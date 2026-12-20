import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { checkoutKey, hostKey } from "./mcp-host-cache.mjs";

it("invalidates the exact cache identity when any build input changes", () => {
  const context = { tree: "source", compiler: "rustc", cargo: "cargo", image: "image", os: "os", arch: "arch" };
  for (const field of Object.keys(context)) {
    expect(hostKey({ ...context, [field]: context[field] + "2" })).not.toBe(hostKey(context));
    expect(() => hostKey({ ...context, [field]: "" })).toThrow();
  }
});

it("accepts the sealed host executable and refuses missing, stale or corrupted cache contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-cached-host-"));
  const subdir = join(dir, "apps/desktop/build/mcp");
  const name = process.platform === "win32" ? "pwrsnap-mcp.exe" : "pwrsnap-mcp";
  const run = (mode) => spawnSync(process.execPath, [resolve("scripts/ci/mcp-host-cache.mjs"), mode], { cwd: dir, encoding: "utf8" });
  try {
    mkdirSync(subdir, { recursive: true });
    expect(run("verify").status).not.toBe(0);
    copyFileSync(resolve("apps/desktop/build/mcp", name), join(subdir, name));
    expect(run("seal").stdout).toMatch(/pwrsnap-mcp .*transport/);
    expect(run("verify").status).toBe(0);
    const original = readFileSync(join(subdir, name));
    for (const offset of [0, Math.floor(original.length / 2), original.length - 1]) {
      const bytes = Buffer.from(original);
      bytes[offset] ^= 1;
      writeFileSync(join(subdir, name), bytes);
      expect(run("verify").stderr).toContain("Invalid cached helper checksum");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("invalidates the production key when a native entry point or toolchain input changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-relay-input-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  const cargoHome = join(dir, "isolated cargo");
  const bin = join(cargoHome, "bin");
  const cargo = join(bin, process.platform === "win32" ? "cargo.exe" : "cargo");
  const env = { PATH: join(dir, "empty path"), CARGO_HOME: cargoHome,
    ImageVersion: "fixture", RUNNER_OS: "fixture", RUNNER_ARCH: "fixture" };
  // Model a toolchain installed only under CARGO_HOME. Both probes must use
  // the resolver's environment, and the checkout's tracked inputs are real.
  function runRust(command, args, options) {
    expect(options.cwd).toBe(dir);
    if (options.env.PATH.split(delimiter)[0] === bin) {
      if (command === cargo && ["--version", "-V"].includes(args[0])) return { status: 0, stdout: "cargo fixture" };
      if (command === "rustc" && args[0] === "-vV") return { status: 0, stdout: "rustc fixture" };
    }
    return { error: Object.assign(new Error("fixture tool missing"), { code: "ENOENT" }) };
  }
  const key = () => checkoutKey(dir, env, runRust);
  function commit() {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture");
  }
  try {
    git("init", "-q");
    mkdirSync(join(dir, "apps/desktop"), { recursive: true });
    mkdirSync(join(dir, "crates"));
    writeFileSync(join(dir, "crates/Cargo.toml"), "[workspace]");
    const manifests = ["package.json", "apps/desktop/package.json"];
    for (const file of manifests) copyFileSync(resolve(file), join(dir, file));
    commit();
    let previous = key();
    const release = JSON.parse(readFileSync(join(dir, "apps/desktop/package.json"), "utf8"));
    release.version += "-fixture";
    writeFileSync(join(dir, "apps/desktop/package.json"), JSON.stringify(release));
    commit();
    expect(key()).toBe(previous);
    for (const file of manifests) {
      const manifest = JSON.parse(readFileSync(join(dir, file), "utf8"));
      manifest.scripts["build:native"] += " --fixture";
      writeFileSync(join(dir, file), JSON.stringify(manifest));
      commit();
      const next = key();
      expect(next, file).not.toBe(previous);
      previous = next;
    }
    const setup = ".github/actions/setup-rust";
    mkdirSync(join(dir, setup), { recursive: true });
    for (const [file, contents] of [
      ["rust-toolchain.toml", '[toolchain]\nchannel = "1.100.1"\n'],
      [`${setup}/action.yml`, "name: fixture Rust setup\n"],
    ]) {
      writeFileSync(join(dir, file), contents);
      commit();
      const next = key();
      expect(next, file).not.toBe(previous);
      previous = next;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
