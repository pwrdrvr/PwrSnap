import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { hostKey } from "./mcp-host-cache.mjs";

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
