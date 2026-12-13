import { afterEach, describe, expect, it, vi } from "vitest";
import { linuxSessionType } from "../src/main/capture/linux-session.ts";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkNodeVersion,
  configureDevFfmpeg,
  devSignalContext,
  ELECTRON_DEV_ENV_KEYS,
  ensureElectronInstalled,
  electronInstallState,
  runElectronViteDev,
  runLongLived,
  sanitizeDevEnv,
  windowsUtf8DevBridge
} from "./dev.mjs";

describe("Linux dev keyring restart", () => {
  it("restarts the supervised pair once with the same arguments and consumes the restart signal", async () => {
    const run = vi.fn().mockResolvedValue(75);
    const args = ["electron-vite.js", "dev", "--", "capture.pwrsnap"];
    const env = { PATH: "/usr/bin" };
    await expect(runElectronViteDev("node", args, env, { platform: "linux", run })).resolves.toBe(75);
    expect(run.mock.calls).toEqual([
      ["node", args, { ...env, PWRSNAP_LINUX_PASSWORD_STORE_DEV_RESTART_CODE: "75" }],
      ["node", args, env]
    ]);
  });

  it.each([
    ["linux", 0],
    ["linux", 1],
    ["darwin", 75],
    ["win32", 75]
  ])("runs once on %s with exit status %d", async (platform, status) => {
    const run = vi.fn().mockResolvedValue(status);
    await expect(runElectronViteDev("node", [], {}, { platform, run })).resolves.toBe(status);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

const tempDirs = [];

function tempElectronRoot() {
  const root = mkdtempSync(join(tmpdir(), "pwrsnap-electron-"));
  tempDirs.push(root);
  mkdirSync(join(root, "dist", "Electron.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(root, "install.js"), "");
  writeFileSync(join(root, "path.txt"), "Electron.app/Contents/MacOS/Electron");
  writeFileSync(join(root, "dist", "version"), "41.5.0");
  writeFileSync(join(root, "dist", "Electron.app", "Contents", "MacOS", "Electron"), "");
  return root;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeProcess() {
  const listeners = new Map();
  return {
    pid: 1001,
    ppid: 1000,
    env: {
      TERM: "xterm-256color",
      TERM_PROGRAM: "Ghostty"
    },
    on(signal, handler) {
      listeners.set(signal, [...(listeners.get(signal) ?? []), handler]);
    },
    off(signal, handler) {
      listeners.set(
        signal,
        (listeners.get(signal) ?? []).filter((candidate) => candidate !== handler)
      );
    },
    emit(signal) {
      for (const handler of listeners.get(signal) ?? []) {
        handler();
      }
    },
    listenerCount(signal) {
      return listeners.get(signal)?.length ?? 0;
    }
  };
}

function createFakeLogger() {
  return {
    warnCalls: [],
    warn(message, details) {
      this.warnCalls.push([message, details]);
    }
  };
}

function createFakeChild(pid = 12345) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killCalls = [];
  child.kill = (signal) => {
    child.killCalls.push(signal);
    return true;
  };
  return child;
}

function fakeSignalContext() {
  return {
    wrapper: { pid: 1001, command: "node ./scripts/dev.mjs" },
    parent: { pid: 1000, command: "pnpm --filter @pwrsnap/desktop dev" },
    child: { pid: 4242, command: "node electron-vite dev" },
    terminal: "xterm-256color",
    terminalProgram: "Ghostty"
  };
}

function createFakeChildWithoutPid() {
  const child = createFakeChild();
  child.pid = undefined;
  return child;
}

describe("dev launch environment", () => {
  it("continues startup when FFmpeg provisioning fails and preserves the actionable warning", () => {
    const env = { PATH: "C:\\Windows" };
    const logger = { warn: vi.fn(), log: vi.fn() };
    expect(() => configureDevFfmpeg(env, () => {
      throw new Error("Authenticate with gh auth login --hostname github.com");
    }, logger)).not.toThrow();
    expect(env).toEqual({ PATH: "C:\\Windows" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("gh auth login"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Continuing app startup"));
    expect(logger.log).not.toHaveBeenCalled();
  });

  it("still passes the provisioned FFmpeg path to the dev app", () => {
    const env = {};
    const path = String.raw`C:\Users\dev\.pwrsnap\dev\bin\PwrSnapFFmpeg.exe`;
    const logger = { warn: vi.fn(), log: vi.fn() };
    configureDevFfmpeg(env, () => ({ path, source: "cache" }), logger);
    expect(env.PWRSNAP_FFMPEG_PATH).toBe(path);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("uses an ASCII-only UTF-8 PowerShell bridge for Windows development", () => {
    const bridgeBytes = readFileSync(join(import.meta.dirname, "dev-windows.ps1"));
    const bridge = bridgeBytes.toString("utf8");

    // Windows PowerShell 5.1 treats a BOM-free script as the active ANSI code
    // page, so the bridge itself must remain ASCII-only. Electron writes UTF-8
    // to its inherited console; setting the console code page before launch
    // prevents characters such as em dashes and multiplication signs from
    // being decoded as OEM-437 mojibake.
    expect(bridgeBytes.every((byte) => byte <= 0x7f)).toBe(true);
    expect(bridge).toContain("New-Object System.Text.UTF8Encoding($false)");
    expect(bridge).toContain("[Console]::OutputEncoding = $utf8NoBom");
    expect(bridge).toContain("$OutputEncoding = $utf8NoBom");
    expect(bridge).toContain("[Console]::OutputEncoding = $previousOutputEncoding");
  });

  it("routes only the outer Windows dev process through the UTF-8 bridge", () => {
    const nodePath = String.raw`C:\nvm4w\nodejs\node.exe`;
    const bridge = windowsUtf8DevBridge(["--host", "127.0.0.1"], "win32", nodePath);

    expect(bridge).toEqual({
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(import.meta.dirname, "dev-windows.ps1"),
        nodePath,
        "--host",
        "127.0.0.1"
      ]
    });
    expect(
      windowsUtf8DevBridge(["--pwrsnap-windows-utf8-child"], "win32", nodePath)
    ).toBeNull();
    expect(windowsUtf8DevBridge([], "darwin", process.execPath)).toBeNull();
  });

  it("scrubs inherited Electron and module-resolution variables", () => {
    const inherited = {
      ELECTRON_EXEC_PATH: "/other/repo/Electron",
      ELECTRON_RENDERER_URL: "http://localhost:5173",
      NODE_PATH: "/other/repo/node_modules",
      PWRSNAP_LINUX_PASSWORD_STORE_DEV_RESTART_CODE: "75",
      PATH: "/usr/bin",
      PWRSNAP_DATA_ROOT: "/tmp/pwrsnap"
    };

    const { env, removed } = sanitizeDevEnv(inherited);

    for (const key of ELECTRON_DEV_ENV_KEYS) {
      expect(env).not.toHaveProperty(key);
    }
    expect(removed).toEqual([
      "ELECTRON_EXEC_PATH", "ELECTRON_RENDERER_URL", "NODE_PATH", "PWRSNAP_LINUX_PASSWORD_STORE_DEV_RESTART_CODE"
    ]);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PWRSNAP_DATA_ROOT).toBe("/tmp/pwrsnap");
  });

  it("accepts any Node satisfying ^<.nvmrc>, the range GitHub Actions installs", () => {
    expect(checkNodeVersion("v24.21.0", "v24.21.0\n")).toMatchObject({ ok: true });
    expect(checkNodeVersion("v24.22.3", "v24.21.0\n")).toMatchObject({ ok: true });
    expect(checkNodeVersion("v24.20.0", "v24.21.0\n")).toMatchObject({
      actual: "24.20.0",
      expected: "24.21.0",
      ok: false
    });
    expect(checkNodeVersion("v25.0.0", "v24.21.0\n")).toMatchObject({ ok: false });
  });

  it("accepts a complete Electron package install", () => {
    expect(electronInstallState(tempElectronRoot(), "darwin")).toEqual({
      ok: true,
      reason: "ok"
    });
  });

  it("detects the partial Electron install that makes electron-vite fail", () => {
    const root = tempElectronRoot();
    rmSync(join(root, "path.txt"));

    expect(electronInstallState(root, "darwin")).toEqual({
      ok: false,
      reason: "electron path.txt is missing"
    });
  });

  it("detects a missing Electron executable payload", () => {
    const root = tempElectronRoot();
    rmSync(join(root, "dist", "Electron.app"), { recursive: true, force: true });

    expect(electronInstallState(root, "darwin")).toEqual({
      ok: false,
      reason: "electron executable is missing"
    });
  });

  it("repairs a partial Electron install with the runtime installer and rechecks health", () => {
    const root = tempElectronRoot();
    rmSync(join(root, "path.txt"));
    const installer = join(root, "ensure-electron-runtime.mjs");
    writeFileSync(
      installer,
      `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const __dirname = import.meta.dirname;
mkdirSync(join(__dirname, "dist", "Electron.app", "Contents", "MacOS"), { recursive: true });
writeFileSync(join(__dirname, "path.txt"), "Electron.app/Contents/MacOS/Electron");
writeFileSync(join(__dirname, "dist", "version"), "41.5.0");
writeFileSync(join(__dirname, "dist", "Electron.app", "Contents", "MacOS", "Electron"), "");
`
    );

    expect(ensureElectronInstalled({}, root, process.execPath, "darwin", installer)).toBe(0);
    expect(electronInstallState(root, "darwin")).toEqual({
      ok: true,
      reason: "ok"
    });
  });

  it("keeps healthy installs usable without invoking a missing installer", () => {
    const root = tempElectronRoot();
    expect(ensureElectronInstalled({}, root, process.execPath, "darwin", join(root, "absent.mjs"))).toBe(0);
  });

  it("reports a missing package without invoking the runtime installer", () => {
    const root = tempElectronRoot();
    rmSync(join(root, "install.js"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(ensureElectronInstalled({}, root, process.execPath, "darwin", join(root, "absent.mjs"))).toBe(1);
      expect(error).toHaveBeenCalledExactlyOnceWith("[dev] Electron package is missing; run `pnpm install`.");
    } finally {
      error.mockRestore();
    }
  });

  it.each([0, 29])("preserves repair failure reporting when the installer exits %s", (status) => {
    const root = tempElectronRoot();
    rmSync(join(root, "path.txt"));
    const installer = join(root, "ensure-electron-runtime.mjs");
    writeFileSync(installer, `process.exitCode = ${status};`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(ensureElectronInstalled({}, root, process.execPath, "darwin", installer)).toBe(status || 1);
      if (status === 0) {
        expect(error.mock.calls).toEqual([
          ["[dev] Electron install is still incomplete: electron path.txt is missing"],
          ["[dev] Run `pnpm install` from the repo root, then retry `pnpm dev`."]
        ]);
      } else {
        expect(error).not.toHaveBeenCalled();
      }
    } finally {
      error.mockRestore();
    }
  });

  it("runs the long-lived dev child in a POSIX process group and forwards Ctrl+C", async () => {
    const fakeProcess = createFakeProcess();
    const logger = createFakeLogger();
    const child = createFakeChild(4242);
    const killCalls = [];
    let spawnOptions;
    const promise = runLongLived("node", ["electron-vite", "dev"], { PATH: "/usr/bin" }, {
      killProcess: (pid, signal) => {
        killCalls.push([pid, signal]);
        return true;
      },
      platform: "darwin",
      process: fakeProcess,
      processGroupExists: () => false,
      logger,
      signalContext: fakeSignalContext,
      spawn: (_command, _args, options) => {
        spawnOptions = options;
        return child;
      }
    });

    expect(spawnOptions.detached).toBe(true);
    expect(fakeProcess.listenerCount("SIGINT")).toBe(1);
    expect(fakeProcess.listenerCount("SIGTERM")).toBe(1);
    expect(fakeProcess.listenerCount("SIGHUP")).toBe(1);

    fakeProcess.emit("SIGINT");
    child.emit("close", null, null);

    await expect(promise).resolves.toBe(0);
    expect(logger.warnCalls).toEqual([
      [
        "[dev] shutdown signal received; forwarding to dev child",
        { signal: "SIGINT", context: fakeSignalContext() }
      ]
    ]);
    expect(killCalls).toEqual([[-4242, "SIGINT"]]);
    expect(child.killCalls).toEqual([]);
    expect(fakeProcess.listenerCount("SIGINT")).toBe(0);
    expect(fakeProcess.listenerCount("SIGTERM")).toBe(0);
    expect(fakeProcess.listenerCount("SIGHUP")).toBe(0);
  });

  it("forwards terminal hangup to the detached POSIX process group", async () => {
    const fakeProcess = createFakeProcess();
    const logger = createFakeLogger();
    const child = createFakeChild(4343);
    const killCalls = [];
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      killProcess: (pid, signal) => {
        killCalls.push([pid, signal]);
        return true;
      },
      platform: "darwin",
      process: fakeProcess,
      processGroupExists: () => false,
      logger,
      signalContext: fakeSignalContext,
      spawn: () => child
    });

    fakeProcess.emit("SIGHUP");
    child.emit("close", null, null);

    await expect(promise).resolves.toBe(0);
    expect(killCalls).toEqual([[-4343, "SIGHUP"]]);
  });

  it("falls back to child.kill on Windows", async () => {
    const fakeProcess = createFakeProcess();
    const logger = createFakeLogger();
    const child = createFakeChild(5151);
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      platform: "win32",
      process: fakeProcess,
      logger,
      signalContext: fakeSignalContext,
      spawn: () => child
    });

    fakeProcess.emit("SIGTERM");
    child.emit("close", null, null);

    await expect(promise).resolves.toBe(0);
    expect(child.killCalls).toEqual(["SIGTERM"]);
  });

  it("preserves nonzero status when the child exits by signal independently", async () => {
    const fakeProcess = createFakeProcess();
    const child = createFakeChild(6161);
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      platform: "darwin",
      process: fakeProcess,
      spawn: () => child
    });

    child.emit("close", null, "SIGTERM");

    await expect(promise).resolves.toBe(143);
  });

  it("preserves nonzero status when the child exits by hangup independently", async () => {
    const fakeProcess = createFakeProcess();
    const child = createFakeChild(6162);
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      platform: "darwin",
      process: fakeProcess,
      spawn: () => child
    });

    child.emit("close", null, "SIGHUP");

    await expect(promise).resolves.toBe(129);
  });

  it("handles spawn errors before a child PID is assigned", async () => {
    const fakeProcess = createFakeProcess();
    const child = createFakeChildWithoutPid();
    const promise = runLongLived("missing", [], {}, {
      platform: "darwin",
      process: fakeProcess,
      spawn: () => child
    });

    child.emit("error", new Error("spawn missing ENOENT"));

    await expect(promise).resolves.toBe(1);
    expect(fakeProcess.listenerCount("SIGINT")).toBe(0);
    expect(fakeProcess.listenerCount("SIGTERM")).toBe(0);
    expect(fakeProcess.listenerCount("SIGHUP")).toBe(0);
  });

  it("forces the long-lived dev child down on a repeated terminal signal", async () => {
    const fakeProcess = createFakeProcess();
    const logger = createFakeLogger();
    const child = createFakeChild(6262);
    const killCalls = [];
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      killProcess: (pid, signal) => {
        killCalls.push([pid, signal]);
        return true;
      },
      platform: "darwin",
      process: fakeProcess,
      processGroupExists: () => false,
      logger,
      signalContext: fakeSignalContext,
      spawn: () => child
    });

    fakeProcess.emit("SIGINT");
    fakeProcess.emit("SIGINT");
    child.emit("close", null, "SIGKILL");

    await expect(promise).resolves.toBe(137);
    expect(logger.warnCalls).toEqual([
      [
        "[dev] shutdown signal received; forwarding to dev child",
        { signal: "SIGINT", context: fakeSignalContext() }
      ],
      [
        "[dev] repeated shutdown signal received; forcing dev child down",
        {
          signal: "SIGINT",
          previousSignal: "SIGINT",
          context: fakeSignalContext()
        }
      ]
    ]);
    expect(killCalls).toEqual([
      [-6262, "SIGINT"],
      [-6262, "SIGKILL"]
    ]);
  });

  it("keeps supervising after electron-vite exits but the Electron process group remains", async () => {
    vi.useFakeTimers();
    const fakeProcess = createFakeProcess();
    const logger = createFakeLogger();
    const child = createFakeChild(7272);
    const killCalls = [];
    let groupExists = true;
    let settled = false;
    const promise = runLongLived("node", ["electron-vite", "dev"], {}, {
      killProcess: (pid, signal) => {
        killCalls.push([pid, signal]);
        return true;
      },
      platform: "darwin",
      process: fakeProcess,
      processGroupExists: () => groupExists,
      processGroupExitPollMs: 10,
      logger,
      signalContext: fakeSignalContext,
      spawn: () => child
    }).then((status) => {
      settled = true;
      return status;
    });

    fakeProcess.emit("SIGINT");
    child.emit("close", 0, null);
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(fakeProcess.listenerCount("SIGINT")).toBe(1);
    expect(fakeProcess.listenerCount("SIGTERM")).toBe(1);
    expect(fakeProcess.listenerCount("SIGHUP")).toBe(1);

    fakeProcess.emit("SIGINT");
    groupExists = false;
    await vi.advanceTimersByTimeAsync(10);

    await expect(promise).resolves.toBe(137);
    expect(killCalls).toEqual([
      [-7272, "SIGINT"],
      [-7272, "SIGKILL"]
    ]);
    expect(fakeProcess.listenerCount("SIGINT")).toBe(0);
    expect(fakeProcess.listenerCount("SIGTERM")).toBe(0);
    expect(fakeProcess.listenerCount("SIGHUP")).toBe(0);
  });

  it("describes wrapper, parent, child, and terminal context for signal diagnostics", () => {
    const processTarget = createFakeProcess();
    const child = createFakeChild(4242);
    const snapshots = new Map([
      [1001, { pid: 1001, command: "node ./scripts/dev.mjs" }],
      [1000, { pid: 1000, command: "pnpm dev" }],
      [4242, { pid: 4242, command: "node electron-vite dev" }]
    ]);

    expect(
      devSignalContext(processTarget, child, {
        platform: "darwin",
        processSnapshot: (pid) => snapshots.get(pid)
      })
    ).toEqual({
      wrapper: { pid: 1001, command: "node ./scripts/dev.mjs" },
      parent: { pid: 1000, command: "pnpm dev" },
      child: { pid: 4242, command: "node electron-vite dev" },
      platform: "darwin",
      terminal: "xterm-256color",
      terminalProgram: "Ghostty"
    });
  });
});

describe.runIf(process.platform === "linux")("Wayland shortcut portal identity", () => {
  it.each([
    { WAYLAND_DISPLAY: "wayland-1" },
    { XDG_SESSION_TYPE: " WayLAND " },
    { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "wayland-0" },
    { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
    { WAYLAND_DISPLAY: " " },
    { XDG_SESSION_TYPE: "wayland", PWRSNAP_E2E: "1" }
  ])("matches the application's session verdict for %j outside E2E", async (session) => {
    const env = { ...session, XDG_DATA_HOME: tempElectronRoot() };
    const file = join(env.XDG_DATA_HOME, "applications", "com.pwrdrvr.pwrsnap.dev.desktop");
    const expected = linuxSessionType(env, "linux") === "wayland" && env.PWRSNAP_E2E !== "1";
    await runElectronViteDev("node", [], env, { platform: "linux", run: async () => {
      expect(existsSync(file)).toBe(expected);
      return 0;
    } });
    expect(existsSync(file)).toBe(false);
  });

  it.each([0, 75])("matches the Electron identity through exit %i and removes only its own entry", async (status) => {
    const data = tempElectronRoot();
    const env = { XDG_DATA_HOME: data, XDG_SESSION_TYPE: "wayland" };
    const { desktopName } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
    expect(desktopName).toBe("com.pwrdrvr.pwrsnap.dev.desktop");
    const file = join(data, "applications", desktopName);
    const run = vi.fn(async () => {
      await Promise.resolve();
      const text = readFileSync(file, "utf8");
      expect(text).toContain("Name=PwrSnap");
      expect(text).toContain("NoDisplay=true");
      expect(text).toContain("Exec=");
      return status;
    });
    await runElectronViteDev("node", [], env, { platform: "linux", run });
    expect(run).toHaveBeenCalledTimes(status === 75 ? 2 : 1);
    expect(() => readFileSync(file)).toThrow(/ENOENT/);
    writeFileSync(file, "existing entry");
    await runElectronViteDev("node", [], env, { platform: "linux", run: async () => 0 });
    expect(readFileSync(file, "utf8")).toBe("existing entry");
  });
});
