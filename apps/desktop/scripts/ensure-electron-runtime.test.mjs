import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import { ensureRuntime, inventory, platformPath } from "./electron-runtime-cache.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const roots = [];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const execAsync = promisify(execFile);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(version = "44.10.1", bytes = randomBytes(1024 * 1024)) {
  const root = mkdtempSync(join(tmpdir(), "pwragent-electron-cache-"));
  roots.push(root);
  const payload = join(root, "payload");
  mkdirSync(join(payload, "Electron.app/Contents/MacOS"), { recursive: true });
  for (const executable of ["Electron.app/Contents/MacOS/Electron", "electron", "electron.exe"]) {
    writeFileSync(join(payload, executable), bytes, { mode: 0o755 });
  }
  writeFileSync(join(payload, "version"), version);
  writeFileSync(join(payload, "electron.d.ts"), "// fixture types\n");
  const zip = join(root, "electron.zip");
  if (process.platform === "win32") {
    execFileSync("tar.exe", ["-caf", zip, "-C", payload, "."]);
  } else {
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: payload });
  }
  return { root, zip, version, bytes };
}

function prepareInstall({ root, zip, version }, name, { platform = "darwin", arch = "arm64", env = {}, denyExternalZipCache = false } = {}) {
  const target = join(root, name);
  const electron = join(target, "node_modules/electron");
  mkdirSync(join(electron, "node_modules/@electron/get"), { recursive: true });
  // Copy the actual entry point so its createRequire resolves our disposable
  // package. No production dependency or user's cache is changed by the test.
  cpSync(join(here, "ensure-electron-runtime.mjs"), join(target, "install.mjs"));
  const helper = join(here, "electron-runtime-cache.mjs");
  try { cpSync(helper, join(target, "electron-runtime-cache.mjs")); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  writeFileSync(join(electron, "package.json"), JSON.stringify({ name: "electron", version }));
  writeFileSync(join(electron, "checksums.json"), JSON.stringify({
    [`electron-v${version}-${platform}-${arch}.zip`]: hash(readFileSync(zip)),
  }));
  writeFileSync(join(electron, "node_modules/@electron/get/index.js"),
    `exports.downloadArtifact = async (options) => {
      require("fs").appendFileSync(${JSON.stringify(join(root, "requests.jsonl"))}, JSON.stringify(options) + "\\n");
      if (${denyExternalZipCache}) {
        const assert = require("node:assert/strict");
        const { dirname, join } = require("node:path");
        assert.equal(require("node:fs").realpathSync(dirname(options.tempDirectory)), require("node:fs").realpathSync(${JSON.stringify(electron)}));
        if (options.cacheRoot === process.env.electron_config_cache) {
          throw Object.assign(new Error("Denied external ZIP cache"), { code: "EPERM" });
        }
        assert.equal(options.cacheRoot, join(options.tempDirectory, "cache"));
      }
      return ${JSON.stringify(zip)};
    };\n`);
  const options = {
    env: { ...process.env, PWRAGENT_HOME: join(root, "home"), npm_config_platform: platform, npm_config_arch: arch, ...env },
    stdio: "pipe",
  };
  return {
    electron,
    binary: join(electron, "dist", platformPath(platform)),
    run: () => execAsync(process.execPath, [join(target, "install.mjs")], options),
    runSync: () => execFileSync(process.execPath, [join(target, "install.mjs")], options),
  };
}

function installAt(setup, name) {
  const install = prepareInstall(setup, name);
  install.runSync();
  return install.binary;
}

it("Windows extraction oracle: unpacks the ZIP even if the PowerShell archive command silently does nothing", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const dist = join(setup.root, "runtime with spaces");
  mkdirSync(dist);
  const script = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const execFileSync = childProcess.execFileSync;
    const host = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    childProcess.execFileSync = (command, args, options) => {
      if (command === "powershell.exe") return Buffer.alloc(0);
      if (command === "tar.exe" && host !== "win32") {
        return execFileSync("unzip", ["-q", args[1], "-d", args[3]], options);
      }
      return execFileSync(command, args, options);
    };
    syncBuiltinESMExports();
    const { extractZip } = await import(${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)});
    extractZip(${JSON.stringify(setup.zip)}, ${JSON.stringify(dist)});
  `;
  await execAsync(process.execPath, ["--input-type=module", "-e", script]);
  expect(readFileSync(join(dist, "electron.exe"))).toEqual(setup.bytes);
  expect(readFileSync(join(dist, "version"), "utf8")).toBe(setup.version);
}, 60_000);

it("runs the production entry point for the native host and reuses the same cache across project layouts", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const host = { platform: process.platform, arch: process.arch };
  const installs = ["pwragent/apps/desktop", "pwrgit/app", "pwrsnap/desktop"].map((name) => prepareInstall(setup, name, host));
  const results = await Promise.allSettled(installs.map((install) => install.run()));
  for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
  for (const install of installs) expect(readFileSync(install.binary)).toEqual(setup.bytes);
  const cache = join(setup.root, "home/cache/electron-runtime/v1");
  const keys = readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name));
  expect(keys).toHaveLength(1);
  const { identity } = JSON.parse(readFileSync(join(cache, keys[0], "runtime.json"), "utf8"));
  expect(identity).toMatchObject({ version: setup.version, ...host });
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(3);
  for (const request of requests) expect(request).toMatchObject({ version: setup.version, ...host });
}, 60_000);

it("uses the common default home independently of PwrSnap application state", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const home = join(setup.root, "isolated-user");
  const state = join(setup.root, "pwrsnap-state");
  const install = prepareInstall(setup, "pwrsnap/apps/desktop", {
    platform: process.platform, arch: process.arch,
    env: { HOME: home, USERPROFILE: home, PWRAGENT_HOME: undefined, PWRSNAP_USER_DATA: state },
  });
  await install.run();
  const cache = join(home, ".pwragent/cache/electron-runtime/v1");
  const identity = { format: 1, version: setup.version, platform: process.platform, arch: process.arch, checksum: hash(readFileSync(setup.zip)) };
  const key = hash(JSON.stringify(identity));
  expect(readdirSync(cache)).toEqual([key]);
  const manifest = JSON.parse(readFileSync(join(cache, key, "runtime.json"), "utf8"));
  // Field order is part of the shared v1 cache identity, not just its values.
  expect(JSON.stringify(manifest.identity)).toBe(JSON.stringify(identity));
  expect(manifest.files).toEqual(await inventory(join(install.electron, "dist")));
  expect(existsSync(state)).toBe(false);
}, 60_000);

it("the native entry point forwards worktree download overrides after all configured defaults", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const externalCache = join(setup.root, "denied-external-zip-cache");
  const install = prepareInstall(setup, "worktree/apps/desktop", {
    platform: process.platform, arch: process.arch, denyExternalZipCache: true,
    env: { electron_config_cache: externalCache, force_no_cache: "true", electron_use_remote_checksums: undefined, npm_config_electron_use_remote_checksums: undefined },
  });
  await install.run();
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(2);
  expect(requests[0].cacheRoot).toBe(externalCache);
  expect(realpathSync(dirname(requests[0].tempDirectory))).toBe(realpathSync(install.electron));
  expect(requests[1].cacheRoot).toBe(join(requests[0].tempDirectory, "cache"));
  expect(requests[1].tempDirectory).toBe(requests[0].tempDirectory);
  for (const request of requests) {
    expect(request).toMatchObject({
      version: setup.version, artifactName: "electron", platform: process.platform, arch: process.arch, force: true,
      checksums: { [`electron-v${setup.version}-${process.platform}-${process.arch}.zip`]: hash(readFileSync(setup.zip)) },
    });
  }
  expect(existsSync(requests[0].tempDirectory)).toBe(false);
  expect(existsSync(externalCache)).toBe(false);
  expect(readFileSync(install.binary)).toEqual(setup.bytes);
}, 60_000);

it("releases the package lock even when staging cleanup throws", async () => {
  const setup = fixture("44.9.3", randomBytes(8192));
  const opts = optionsFor(setup);
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { basename, join } from "node:path";
    import assert from "node:assert/strict";
    import { ensureRuntime } from ${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)};
    const original = fs.rmSync;
    const electronDir = ${JSON.stringify(opts.electronDir)};
    fs.rmSync = (path, options) => {
      if (basename(path).startsWith(".runtime-install-")) {
        throw Object.assign(new Error("Cleanup denied"), { code: "EPERM" });
      }
      return original(path, options);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(ensureRuntime({
        electronDir, version: ${JSON.stringify(setup.version)}, platform: "darwin", arch: "arm64",
        cacheRoot: ${JSON.stringify(opts.cacheRoot)}, download: async () => ${JSON.stringify(setup.zip)}, log: () => {},
      }), /Cleanup denied/);
      assert.equal(fs.existsSync(join(electronDir, ".pwragent-runtime-lock")), false);
    } finally {
      fs.rmSync = original;
      syncBuiltinESMExports();
    }
  `;
  await execAsync(process.execPath, ["--input-type=module", "-e", script]);
}, 60_000);

it.skipIf(process.platform !== "darwin")("APFS oracle: repeated extraction shares blocks with independent writable files", () => {
  const setup = fixture();
  const probe = join(setup.root, "private-size");
  execFileSync("clang", [join(here, "fixtures/apfs-private-size.c"), "-o", probe]);
  const first = installAt(setup, "first");
  const second = installAt(setup, "second");
  const metadata = () => execFileSync(probe, [first, second], { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
  expect(hash(readFileSync(first))).toBe(hash(readFileSync(second)));
  const [a, b] = metadata();
  expect(a.inode).not.toBe(b.inode);
  expect(a.cloneId).not.toBe("0");
  expect(a.cloneId).toBe(b.cloneId);
  expect(a.privateBytes + b.privateBytes).toBe(0);
  const original = hash(readFileSync(first));
  writeFileSync(second, randomBytes(1024 * 1024));
  expect(hash(readFileSync(first))).toBe(original);
  expect(metadata()[1].privateBytes).toBeGreaterThan(0);
}, 30_000);

function optionsFor(setup, electronDir = join(setup.root, "package"), overrides = {}) {
  mkdirSync(electronDir, { recursive: true });
  return {
    electronDir, version: setup.version, platform: "darwin", arch: "arm64",
    cacheRoot: join(setup.root, "cache"), expectedChecksum: hash(readFileSync(setup.zip)),
    download: async () => setup.zip, log: () => {}, ...overrides,
  };
}

it("property: cache entries partition every target dimension and archive identity", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.tuple(fc.constantFrom("darwin", "mas", "linux", "win32"), fc.constantFrom("arm64", "x64")), {
      minLength: 2, maxLength: 8, selector: JSON.stringify,
    }),
    async (targets) => {
      const cacheRoot = mkdtempSync(join(setup.root, "partition-"));
      for (const [platform, arch] of targets) {
        const opts = optionsFor(setup, join(cacheRoot, `package-${platform}-${arch}`), { cacheRoot, platform, arch });
        await ensureRuntime(opts);
        expect(readFileSync(join(opts.electronDir, "dist", platformPath(platform)))).toEqual(setup.bytes);
      }
      const manifests = readdirSync(cacheRoot).filter((name) => /^[a-f0-9]{64}$/.test(name))
        .map((name) => JSON.parse(readFileSync(join(cacheRoot, name, "runtime.json"), "utf8")));
      expect(manifests.map(({ identity }) => [identity.platform, identity.arch]).sort()).toEqual([...targets].sort());
    },
  ), { numRuns: 6 });
}, 60_000);

it("recovers an OS-confirmed dead installer while concurrent successors preserve the new owner", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const install = prepareInstall(setup, "interrupted");
  const ready = join(setup.root, "owner-ready");
  const script = `
    import { ensureRuntime } from ${JSON.stringify(pathToFileURL(join(here, "electron-runtime-cache.mjs")).href)};
    import { writeFileSync } from "node:fs";
    await ensureRuntime({
      electronDir: ${JSON.stringify(install.electron)}, version: "44.10.1", platform: "darwin", arch: "arm64",
      cacheRoot: ${JSON.stringify(join(setup.root, "home/cache/electron-runtime/v1"))},
      download: async () => {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        await new Promise(() => { setInterval(() => {}, 1000); });
      },
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
  const exited = new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(ready) && Date.now() < deadline && child.exitCode === null) await setTimeout(20);
    expect(existsSync(ready)).toBe(true); // Witness that the owner actually holds the lock.
    child.kill("SIGKILL");
    await exited; // Process identity, rather than elapsed time, allows recovery.
    const results = await Promise.allSettled([install.run(), install.run(), install.run()]);
    for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
    expect(readFileSync(install.binary)).toEqual(setup.bytes);
    expect(existsSync(join(install.electron, ".pwragent-runtime-lock"))).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}, 60_000);

it("property: any changed cached payload is rejected and rebuilt from the verified archive", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const mutations = process.platform === "win32" ? ["bytes", "add", "remove"] : ["bytes", "mode", "add", "remove", "link"];
  await fc.assert(fc.asyncProperty(fc.constantFrom(...mutations), fc.uint8Array({ minLength: 1, maxLength: 1024 }), async (kind, data) => {
    const cacheRoot = mkdtempSync(join(setup.root, "tamper-"));
    const a = optionsFor(setup, join(cacheRoot, "a"), { cacheRoot });
    await ensureRuntime(a);
    const key = readdirSync(cacheRoot).find((name) => /^[a-f0-9]{64}$/.test(name));
    const dist = join(cacheRoot, key, "dist");
    const file = join(dist, "Electron.app/Contents/MacOS/Electron");
    if (kind === "bytes") writeFileSync(file, data);
    if (kind === "mode") chmodSync(file, 0o600);
    if (kind === "add") writeFileSync(join(dist, "unexpected"), data);
    if (kind === "remove") rmSync(file);
    if (kind === "link") { rmSync(file); symlinkSync("../../../electron", file); }
    const corrupted = await inventory(dist);
    const b = optionsFor(setup, join(cacheRoot, "b"), { cacheRoot });
    await ensureRuntime(b);
    expect(await inventory(join(b.electronDir, "dist"))).toEqual(await inventory(join(a.electronDir, "dist")));
    expect(await inventory(dist)).toEqual(corrupted); // Preserve corrupt cache for diagnosis.
    expect(lstatSync(join(b.electronDir, "dist/Electron.app/Contents/MacOS/Electron")).isFile()).toBe(true);
  }), { numRuns: 12 });
}, 60_000);

it("revalidates target changes, keeps installed runtimes usable offline, and repairs incomplete installs", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const opts = optionsFor(setup);
  await ensureRuntime(opts);
  const binary = join(opts.electronDir, "dist/electron");
  const inode = lstatSync(binary, { bigint: true }).ino;
  await ensureRuntime({ ...opts, download: () => { throw new Error("offline"); } });
  expect(lstatSync(binary, { bigint: true }).ino).toBe(inode);
  let downloads = 0;
  await ensureRuntime({ ...opts, arch: "x64", download: async () => { downloads++; return setup.zip; } });
  expect(downloads).toBe(1);
  writeFileSync(binary, "incomplete");
  await ensureRuntime({ ...opts, arch: "x64" });
  expect(readFileSync(binary)).toEqual(setup.bytes);
  expect(readFileSync(join(opts.electronDir, "electron.d.ts"), "utf8")).toBe("// fixture types\n");
  rmSync(join(opts.electronDir, "electron.d.ts"));
  await ensureRuntime({ ...opts, arch: "x64" });
  expect(readFileSync(join(opts.electronDir, "electron.d.ts"), "utf8")).toBe("// fixture types\n");
});

// Allow time for three ZIP creations and three extractions on CI.
it("separates versions and archive digests, rejecting unverified artifacts without damaging an install", async () => {
  const first = fixture("44.9.3", randomBytes(8192));
  const second = fixture("44.10.1", randomBytes(8192));
  const third = fixture("44.10.1", randomBytes(8192));
  const opts = optionsFor(first);
  await ensureRuntime(opts);
  const before = await inventory(join(opts.electronDir, "dist"));
  await expect(ensureRuntime({ ...opts, version: second.version, download: async () => second.zip })).rejects.toThrow("checksum mismatch");
  expect(await inventory(join(opts.electronDir, "dist"))).toEqual(before);
  await ensureRuntime(optionsFor(second, opts.electronDir, { cacheRoot: opts.cacheRoot }));
  await ensureRuntime(optionsFor(third, opts.electronDir, { cacheRoot: opts.cacheRoot }));
  expect(readFileSync(join(opts.electronDir, "dist/version"), "utf8")).toBe(second.version);
  expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(third.bytes);
  expect(readdirSync(opts.cacheRoot).filter((name) => /^[a-f0-9]{64}$/.test(name))).toHaveLength(3);
}, 60_000);

it("uses isolated extraction when the cache is unavailable and releases the lock after errors", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const cacheRoot = join(setup.root, "not-a-directory");
  writeFileSync(cacheRoot, "user data");
  const opts = optionsFor(setup, undefined, { cacheRoot });
  await expect(ensureRuntime({ ...opts, download: () => { throw new Error("interrupted"); } })).rejects.toThrow("interrupted");
  expect(existsSync(join(opts.electronDir, ".pwragent-runtime-lock"))).toBe(false);
  await ensureRuntime(opts);
  expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(setup.bytes);
  expect(readFileSync(cacheRoot, "utf8")).toBe("user data");
});

it("property: denied external ZIP-cache writes fall back to owned worktree paths", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  await fc.assert(fc.asyncProperty(fc.constantFrom("EACCES", "EPERM", "EROFS"), async (code) => {
    const electronDir = mkdtempSync(join(setup.root, "restricted-package-"));
    const calls = [];
    const opts = optionsFor(setup, electronDir, {
      download: async (options) => {
        calls.push(options);
        if (calls.length === 1) throw Object.assign(new Error("External ZIP cache is unwritable"), { code });
        return setup.zip;
      },
    });
    await ensureRuntime(opts);
    expect(calls).toHaveLength(2);
    expect(dirname(calls[0].tempDirectory)).toBe(electronDir);
    expect(calls[1].tempDirectory).toBe(calls[0].tempDirectory);
    expect(calls[1].cacheRoot).toBe(join(calls[0].tempDirectory, "cache"));
    expect(existsSync(calls[0].tempDirectory)).toBe(false);
    expect(readFileSync(join(electronDir, "dist/electron"))).toEqual(setup.bytes);
  }), { numRuns: 6 });
}, 60_000);

it("does not retry network failures as cache permission failures", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const calls = [];
  const opts = optionsFor(setup, undefined, {
    download: async (options) => {
      calls.push(options);
      throw Object.assign(new Error("Network failed"), { code: "ECONNRESET" });
    },
  });
  await expect(ensureRuntime(opts)).rejects.toThrow("Network failed");
  expect(calls).toHaveLength(1);
  expect(existsSync(calls[0].tempDirectory)).toBe(false);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("real @electron/get installs with both external caches write-denied", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const require = createRequire(import.meta.url);
  const { downloadArtifact } = createRequire(require.resolve("electron/package.json"))("@electron/get");
  const zipCache = join(setup.root, "external-zip-cache");
  const extractionCache = join(setup.root, "external-extraction-cache");
  for (const path of [zipCache, extractionCache]) { mkdirSync(path); chmodSync(path, 0o555); }
  const denied = [];
  const calls = [];
  const opts = optionsFor(setup, join(setup.root, "worktree/node_modules/electron"), {
    cacheRoot: extractionCache,
    download: async (options) => {
      calls.push(options);
      try {
        return await downloadArtifact({
          version: setup.version, artifactName: "electron", platform: "darwin", arch: "arm64",
          checksums: { [`electron-v${setup.version}-darwin-arm64.zip`]: hash(readFileSync(setup.zip)) },
          cacheRoot: zipCache,
          // Real checksum/cache handling; replace only HTTP with a local ZIP.
          downloader: { download: async (_url, destination) => { copyFileSync(setup.zip, destination); } },
          ...options,
        });
      } catch (error) { denied.push(error.code); throw error; }
    },
  });
  try {
    await ensureRuntime(opts);
    expect(denied).toEqual(["EACCES"]);
    expect(calls).toHaveLength(2);
    expect(dirname(calls[0].tempDirectory)).toBe(opts.electronDir);
    expect(calls[1].cacheRoot).toBe(join(calls[0].tempDirectory, "cache"));
    expect(existsSync(calls[0].tempDirectory)).toBe(false);
    expect(readFileSync(join(opts.electronDir, "dist/electron"))).toEqual(setup.bytes);
    expect(readdirSync(zipCache)).toEqual([]);
    expect(readdirSync(extractionCache)).toEqual([]);
  } finally {
    for (const path of [zipCache, extractionCache]) chmodSync(path, 0o755);
  }
}, 30_000);

it("concurrent processes publish one shared cache and serialize writes to the same package", async () => {
  const setup = fixture();
  const installs = ["one", "two", "three"].map((name) => prepareInstall(setup, name));
  const results = await Promise.allSettled([...installs.map((install) => install.run()), installs[0].run(), installs[0].run()]);
  for (const result of results) expect(result.status, result.reason?.stderr).toBe("fulfilled");
  for (const install of installs) {
    expect(readFileSync(install.binary)).toEqual(setup.bytes);
    expect(existsSync(join(install.electron, ".pwragent-runtime-lock"))).toBe(false);
  }
  const requests = readFileSync(join(setup.root, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  expect(requests).toHaveLength(3);
  expect(requests.every((request) => request.version === setup.version && request.platform === "darwin" && request.arch === "arm64")).toBe(true);
  if (process.platform === "darwin") {
    const probe = join(setup.root, "private-size");
    execFileSync("clang", [join(here, "fixtures/apfs-private-size.c"), "-o", probe]);
    const metadata = execFileSync(probe, installs.map((install) => install.binary), { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
    expect(new Set(metadata.map(({ inode }) => inode)).size).toBe(3);
    expect(new Set(metadata.map(({ cloneId }) => cloneId)).size).toBe(1);
    expect(metadata.reduce((sum, { privateBytes }) => sum + privateBytes, 0)).toBe(0);
  }
}, 60_000);

async function exitedPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", resolveExit);
  });
  return pid;
}

it("property: recovers from transient Windows NTFS lock-contention errors across acquire, recovery, and release", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const deadPid = await exitedPid();
  const require = createRequire(import.meta.url);
  const fcUrl = pathToFileURL(require.resolve("fast-check")).href;
  const cacheModuleUrl = pathToFileURL(join(here, "electron-runtime-cache.mjs")).href;
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import fc from ${JSON.stringify(fcUrl)};
    import { ensureRuntime } from ${JSON.stringify(cacheModuleUrl)};

    const origRename = fs.renameSync;
    const origReaddir = fs.readdirSync;
    const origUnlink = fs.unlinkSync;
    const origRmdir = fs.rmdirSync;
    const lockName = ".pwragent-runtime-lock";
    const root = ${JSON.stringify(setup.root)};
    const zip = ${JSON.stringify(setup.zip)};
    const version = ${JSON.stringify(setup.version)};
    const expectedBytes = fs.readFileSync(join(root, "payload/Electron.app/Contents/MacOS/Electron"));
    const deadToken = ${JSON.stringify(`${deadPid}-00000000-0000-4000-8000-000000000001`)};

    let active = null;
    const makeError = (code, syscall, path) => Object.assign(new Error(\`\${code}: \${syscall} \${path}\`), { code, syscall, path });
    const maybeFail = (op, path) => {
      if (!active) return;
      const queue = active.faults[op];
      if (queue && queue.length > 0) {
        const code = queue.shift();
        active.injected.push([op, code]);
        throw makeError(code, op, path);
      }
    };

    fs.renameSync = (from, to) => {
      if (active && to === active.lock) {
        maybeFail("rename", to);
        // Mirror Windows NTFS: rename cannot replace an existing (even empty) lock directory.
        if (fs.existsSync(to)) throw makeError("EPERM", "rename", to);
      }
      return origRename(from, to);
    };
    fs.readdirSync = (path, ...rest) => {
      if (active && path === active.lock) maybeFail("readdir", path);
      return origReaddir(path, ...rest);
    };
    fs.unlinkSync = (path) => {
      if (active) {
        if (path === join(active.lock, deadToken)) maybeFail("recoveryUnlink", path);
        else if (active.phase === "release" && path.startsWith(active.lock)) maybeFail("releaseUnlink", path);
      }
      return origUnlink(path);
    };
    fs.rmdirSync = (path, ...rest) => {
      if (active && path === active.lock) {
        maybeFail(active.phase === "release" ? "releaseRmdir" : "recoveryRmdir", path);
      }
      return origRmdir(path, ...rest);
    };
    syncBuiltinESMExports();

    let seq = 0;
    async function runScenario({ seedDeadLock, faults }) {
      const electronDir = join(root, \`ntfs-case-\${++seq}\`);
      const cacheRoot = join(root, "ntfs-cache");
      fs.mkdirSync(electronDir, { recursive: true });
      const lock = join(electronDir, lockName);
      if (seedDeadLock) {
        fs.mkdirSync(lock);
        fs.writeFileSync(join(lock, deadToken), "");
      }
      const remaining = Object.fromEntries(Object.entries(faults).map(([k, v]) => [k, [...v]]));
      const expectedCount = Object.values(remaining).reduce((sum, list) => sum + list.length, 0);
      active = { lock, phase: "acquire", faults: remaining, injected: [] };
      let injectedCount = 0;
      try {
        await ensureRuntime({
          electronDir, version, platform: "darwin", arch: "arm64", cacheRoot,
          download: async () => {
            active.phase = "release";
            return zip;
          },
          log: () => {},
        });
        injectedCount = active.injected.length;
      } finally {
        active = null;
      }
      assert.equal(injectedCount, expectedCount, \`Expected all \${expectedCount} faults to fire, got \${injectedCount}\`);
      assert.equal(fs.existsSync(lock), false, "lock directory must be removed after recovery and release");
      const leftover = origReaddir(electronDir).filter((name) => name.startsWith(".runtime-lock-"));
      assert.deepEqual(leftover, [], "no candidate lock directories may remain");
      assert.deepEqual(fs.readFileSync(join(electronDir, "dist/Electron.app/Contents/MacOS/Electron")), expectedBytes);
    }

    try {
      const codes = ["EPERM", "EACCES", "EBUSY"];
      for (const code of codes) {
        // renameSync race when lock does not exist at existsSync(lock) check
        await runScenario({ seedDeadLock: false, faults: { rename: [code, code] } });
        for (const op of ["readdir", "recoveryUnlink", "recoveryRmdir", "releaseUnlink", "releaseRmdir"]) {
          await runScenario({ seedDeadLock: true, faults: { [op]: [code, code] } });
        }
      }

      const codeArb = fc.constantFrom("EPERM", "EACCES", "EBUSY");
      const scheduleArb = fc.record({
        rename: fc.array(codeArb, { maxLength: 1 }),
        readdir: fc.array(codeArb, { maxLength: 1 }),
        recoveryUnlink: fc.array(codeArb, { maxLength: 1 }),
        recoveryRmdir: fc.array(codeArb, { maxLength: 1 }),
        releaseUnlink: fc.array(codeArb, { maxLength: 1 }),
        releaseRmdir: fc.array(codeArb, { maxLength: 1 }),
      }).filter((schedule) => Object.values(schedule).some((list) => list.length > 0));

      await fc.assert(fc.asyncProperty(scheduleArb, async (faults) => {
        await runScenario({ seedDeadLock: true, faults });
      }), { numRuns: 10 });
    } finally {
      fs.renameSync = origRename;
      fs.readdirSync = origReaddir;
      fs.unlinkSync = origUnlink;
      fs.rmdirSync = origRmdir;
      syncBuiltinESMExports();
    }
  `;
  await execAsync(process.execPath, ["--input-type=module", "-e", script]);
}, 60_000);

it("preserves a live owner lock under transient NTFS errors, enforces the deadline, and fails fast on non-transient errors", async () => {
  const setup = fixture("44.10.1", randomBytes(8192));
  const deadPid = await exitedPid();
  const cacheModuleUrl = pathToFileURL(join(here, "electron-runtime-cache.mjs")).href;
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { ensureRuntime } from ${JSON.stringify(cacheModuleUrl)};

    const origRename = fs.renameSync;
    const origReaddir = fs.readdirSync;
    const origUnlink = fs.unlinkSync;
    const origRmdir = fs.rmdirSync;
    const origNow = Date.now;
    const root = ${JSON.stringify(setup.root)};
    const zip = ${JSON.stringify(setup.zip)};
    const version = ${JSON.stringify(setup.version)};
    const deadToken = ${JSON.stringify(`${deadPid}-00000000-0000-4000-8000-000000000002`)};
    const liveToken = \`\${process.pid}-11111111-1111-4111-8111-111111111111\`;
    const makeError = (code, syscall, path) => Object.assign(new Error(\`\${code}: \${syscall} \${path}\`), { code, syscall, path });

    let hook = null;
    fs.renameSync = (from, to) => hook?.rename ? hook.rename(from, to) : origRename(from, to);
    fs.readdirSync = (path, ...rest) => hook?.readdir ? hook.readdir(path, ...rest) : origReaddir(path, ...rest);
    fs.unlinkSync = (path) => hook?.unlink ? hook.unlink(path) : origUnlink(path);
    fs.rmdirSync = (path, ...rest) => hook?.rmdir ? hook.rmdir(path, ...rest) : origRmdir(path, ...rest);
    syncBuiltinESMExports();

    try {
      // 1. Mid-recovery successor takeover + transient errors: never unlink live token or delete nonempty lock.
      {
        const electronDir = join(root, "takeover-case");
        const cacheRoot = join(root, "takeover-cache");
        fs.mkdirSync(electronDir, { recursive: true });
        const lock = join(electronDir, ".pwragent-runtime-lock");
        fs.mkdirSync(lock);
        fs.writeFileSync(join(lock, deadToken), "");

        let takeoverDone = false;
        let liveOwnerActive = false;
        let liveObservations = 0;
        let downloadStarted = false;
        let unlinkFaults = 1;
        const rmdirFaults = ["EPERM", "EBUSY"];
        const readdirFaults = ["EACCES"];

        hook = {
          readdir(path, ...rest) {
            if (path === lock && liveOwnerActive) {
              if (readdirFaults.length > 0) throw makeError(readdirFaults.shift(), "scandir", path);
              liveObservations++;
              const entries = origReaddir(path, ...rest);
              assert.deepEqual(entries, [liveToken], "live owner token must remain intact");
              if (liveObservations >= 3) {
                // Simulated live owner releases its lock cleanly.
                origUnlink(join(lock, liveToken));
                origRmdir(lock);
                liveOwnerActive = false;
                return [];
              }
              return entries;
            }
            return origReaddir(path, ...rest);
          },
          unlink(path) {
            if (path === join(lock, liveToken)) {
              throw new Error("BUG: recovery attempted to unlink a live owner token");
            }
            if (path === join(lock, deadToken)) {
              if (unlinkFaults > 0) {
                unlinkFaults--;
                throw makeError("EBUSY", "unlink", path);
              }
              origUnlink(path);
              if (!takeoverDone) {
                takeoverDone = true;
                // Concurrent successor removes empty lock and installs its own live lock before our rmdirSync runs.
                origRmdir(lock);
                fs.mkdirSync(lock);
                fs.writeFileSync(join(lock, liveToken), "");
                liveOwnerActive = true;
              }
              return;
            }
            return origUnlink(path);
          },
          rmdir(path, ...rest) {
            if (path === lock && liveOwnerActive) {
              assert.equal(downloadStarted, false, "waiter must not enter download while live owner holds lock");
              assert.equal(fs.existsSync(join(lock, liveToken)), true, "live owner token must exist before rmdir");
              if (rmdirFaults.length > 0) throw makeError(rmdirFaults.shift(), "rmdir", path);
              // Delegate to real rmdirSync — OS must reject nonempty live owner lock.
              return origRmdir(path, ...rest);
            }
            return origRmdir(path, ...rest);
          },
        };

        await ensureRuntime({
          electronDir, version, platform: "darwin", arch: "arm64", cacheRoot,
          download: async () => {
            assert.equal(liveOwnerActive, false, "must not acquire lock while live owner is active");
            downloadStarted = true;
            return zip;
          },
          log: () => {},
        });
        hook = null;
        assert.equal(takeoverDone, true);
        assert.equal(liveObservations >= 3, true);
        assert.equal(fs.existsSync(lock), false);
      }

      // 2. Release rmdirSync persistent EPERM when a new owner already took over the lock:
      // must return cleanly without throwing, hanging, or damaging the new owner's lock.
      {
        const electronDir = join(root, "release-takeover-case");
        const cacheRoot = join(root, "release-takeover-cache");
        fs.mkdirSync(electronDir, { recursive: true });
        const lock = join(electronDir, ".pwragent-runtime-lock");
        let inRelease = false;
        let newOwnerInstalled = false;
        let rmdirAttempts = 0;

        hook = {
          unlink(path) {
            origUnlink(path);
            if (inRelease && path.startsWith(lock) && !newOwnerInstalled) {
              newOwnerInstalled = true;
              origRmdir(lock);
              fs.mkdirSync(lock);
              fs.writeFileSync(join(lock, liveToken), "");
            }
          },
          rmdir(path, ...rest) {
            if (inRelease && path === lock) {
              rmdirAttempts++;
              throw makeError("EPERM", "rmdir", path);
            }
            return origRmdir(path, ...rest);
          },
        };

        await ensureRuntime({
          electronDir, version, platform: "darwin", arch: "arm64", cacheRoot,
          download: async () => {
            inRelease = true;
            return zip;
          },
          log: () => {},
        });
        hook = null;
        assert.equal(newOwnerInstalled, true);
        assert.equal(rmdirAttempts > 1, true, "release should retry transient rmdir errors before yielding");
        assert.deepEqual(origReaddir(lock), [liveToken], "new owner lock must remain intact");
        origUnlink(join(lock, liveToken));
        origRmdir(lock);
      }

      // 3. Persistent transient errors respect the lock deadline and clean up candidate directories.
      for (const [faultOp, code, seedDeadLock] of [
        ["rename", "EBUSY", false],
        ["readdir", "EACCES", true],
        ["unlink", "EPERM", true],
        ["rmdir", "EPERM", true],
      ]) {
        const electronDir = join(root, \`deadline-\${faultOp}-\${code}\`);
        const cacheRoot = join(root, "deadline-cache");
        fs.mkdirSync(electronDir, { recursive: true });
        const lock = join(electronDir, ".pwragent-runtime-lock");
        if (seedDeadLock) {
          fs.mkdirSync(lock);
          fs.writeFileSync(join(lock, deadToken), "");
        }
        let clock = origNow();
        let faultCount = 0;
        Date.now = () => clock;
        hook = {
          rename(from, to) {
            if (to === lock) {
              if (faultOp === "rename") {
                faultCount++;
                clock += 65_000;
                throw makeError(code, "rename", to);
              }
              // Mirror Windows NTFS: rename cannot replace an existing (even empty) lock directory.
              if (fs.existsSync(to)) throw makeError("EPERM", "rename", to);
            }
            return origRename(from, to);
          },
          readdir(path, ...rest) {
            if (faultOp === "readdir" && path === lock) {
              faultCount++;
              clock += 65_000;
              throw makeError(code, "scandir", path);
            }
            return origReaddir(path, ...rest);
          },
          unlink(path) {
            if (faultOp === "unlink" && path === join(lock, deadToken)) {
              faultCount++;
              clock += 65_000;
              throw makeError(code, "unlink", path);
            }
            return origUnlink(path);
          },
          rmdir(path, ...rest) {
            if (faultOp === "rmdir" && path === lock) {
              faultCount++;
              clock += 65_000;
              throw makeError(code, "rmdir", path);
            }
            return origRmdir(path, ...rest);
          },
        };
        try {
          await assert.rejects(
            ensureRuntime({
              electronDir, version, platform: "darwin", arch: "arm64", cacheRoot,
              download: async () => zip, log: () => {},
            }),
            /Timed out waiting for Electron installer lock/,
          );
          assert.equal(faultCount, 2, \`expected retries up to deadline for \${faultOp}/\${code}, got \${faultCount}\`);
          assert.deepEqual(origReaddir(electronDir).filter((name) => name.startsWith(".runtime-lock-")), []);
        } finally {
          hook = null;
          Date.now = origNow;
        }
      }

      // 4. Non-transient errors still fail fast on the first attempt without spinning to deadline.
      for (const faultOp of ["readdir", "rmdir"]) {
        const electronDir = join(root, \`fatal-\${faultOp}\`);
        const cacheRoot = join(root, "fatal-cache");
        fs.mkdirSync(electronDir, { recursive: true });
        const lock = join(electronDir, ".pwragent-runtime-lock");
        fs.mkdirSync(lock);
        fs.writeFileSync(join(lock, deadToken), "");
        let calls = 0;
        hook = {
          readdir(path, ...rest) {
            if (faultOp === "readdir" && path === lock) {
              calls++;
              throw makeError("EIO", "scandir", path);
            }
            return origReaddir(path, ...rest);
          },
          rmdir(path, ...rest) {
            if (faultOp === "rmdir" && path === lock) {
              calls++;
              throw makeError("EIO", "rmdir", path);
            }
            return origRmdir(path, ...rest);
          },
        };
        try {
          await assert.rejects(
            ensureRuntime({
              electronDir, version, platform: "darwin", arch: "arm64", cacheRoot,
              download: async () => zip, log: () => {},
            }),
            /EIO/,
          );
          assert.equal(calls, 1, \`non-transient EIO on \${faultOp} must fail immediately\`);
          assert.deepEqual(origReaddir(electronDir).filter((name) => name.startsWith(".runtime-lock-")), []);
        } finally {
          hook = null;
        }
      }
    } finally {
      hook = null;
      Date.now = origNow;
      fs.renameSync = origRename;
      fs.readdirSync = origReaddir;
      fs.unlinkSync = origUnlink;
      fs.rmdirSync = origRmdir;
      syncBuiltinESMExports();
    }
  `;
  await execAsync(process.execPath, ["--input-type=module", "-e", script]);
}, 60_000);
