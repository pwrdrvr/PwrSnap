import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, expect, test, vi } from "vitest";
import { verifyLinuxRelease, writeLinuxReleaseArtifacts } from "./linux-release-artifacts.mjs";
import { verifyLinuxElf } from "./verify-linux-packages.mjs";

const require = createRequire(import.meta.url);
const { Provider, parseUpdateInfo, resolveFiles } = require("electron-updater/out/providers/Provider.js");
const { DebUpdater, RpmUpdater, PacmanUpdater } = require("electron-updater");

const versions = ["2.3.4", "2.3.4-beta.7"];
const dirs = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "pwrsnap-linux-"));
  dirs.push(dir);
  return dir;
}

test.each(versions)("every published Linux alias and feed matches final bytes for %s", version => {
  const dir = scratch();
  const names = [];
  for (const [arch, cpus] of Object.entries({
    x64: ["amd64", "x86_64", "x64", "x64"],
    arm64: ["arm64", "aarch64", "aarch64", "arm64"]
  })) {
    const assets = ["deb", "rpm", "pacman", "tar.gz"].map((format, i) => {
      const name = `PwrSnap-${version}-linux-${cpus[i]}.${format}`;
      writeFileSync(join(dir, name), name);
      return {name, alias: `PwrSnap-linux-${arch}.${format}`};
    });
    writeLinuxReleaseArtifacts(dir, version, arch);
    const channel = arch === "arm64" ? "latest-linux-arm64.yml" : "latest-linux.yml";
    vi.stubEnv("TEST_UPDATER_ARCH", arch);
    const provider = new Provider({platform: "linux"});
    expect(provider.getDefaultChannelName() + ".yml").toBe(channel);
    const base = new URL("https://example.test/releases/");
    const manifest = parseUpdateInfo(readFileSync(join(dir, channel), "utf8"), channel, base);
    // Intercept after the real native download selector, before any I/O.
    for (const [i, Backend] of [DebUpdater, RpmUpdater, PacmanUpdater].entries()) {
      const selected = Backend.prototype.doDownloadUpdate.call({
        executeDownload: ({ fileInfo }) => fileInfo.url.pathname
      }, {
        updateInfoAndProvider: { info: manifest, provider: {resolveFiles: info => resolveFiles(info, base).reverse()} }
      });
      expect(selected).toBe("/releases/" + assets[i].name);
    }
    expect(manifest.files).toEqual(assets.slice(0, 3).map(({name}) => ({
      url: name, size: name.length, sha512: createHash("sha512").update(name).digest("base64")
    })));
    const sums = `PwrSnap-linux-${arch}-SHA256SUMS`;
    names.push(channel, sums);
    for (const {name, alias} of assets) {
      names.push(name, alias);
      expect(readFileSync(join(dir, alias), "utf8")).toBe(name);
      const hash = createHash("sha256").update(name).digest("hex");
      for (const file of [name, alias]) expect(readFileSync(join(dir, sums), "utf8")).toContain(hash + "  " + file + "\n");
    }
  }
  verifyLinuxRelease(dir, version);
  for (const name of names) {
    const path = join(dir, name);
    const bytes = readFileSync(path);
    writeFileSync(path, "drift");
    expect(() => verifyLinuxRelease(dir, version)).toThrow();
    writeFileSync(path, bytes);
  }
});

test("ELF validation rejects the other CPU and non-ELF executables", () => {
  const path = join(scratch(), "pwrsnap");
  for (const [arch, machine] of [["x64", 62], ["arm64", 183]]) {
    const header = Buffer.alloc(20);
    header.write("7f454c460201", "hex");
    header.writeUInt16LE(machine, 18);
    writeFileSync(path, header);
    verifyLinuxElf(path, arch);
    expect(() => verifyLinuxElf(path, arch === "arm64" ? "x64" : "arm64")).toThrow();
    header[4] = 1;
    writeFileSync(path, header);
    expect(() => verifyLinuxElf(path, arch)).toThrow();
  }
});
