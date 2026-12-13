#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nodeVersionSatisfies, readPinnedNodeVersion } from "../../../scripts/check-node-version.mjs";
import { runCli as checkLinuxSandbox } from "../../../scripts/linux-sandbox.mjs";
import { ensureWindowsDevFfmpeg } from "./dev-ffmpeg.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const desktopRoot = resolve(__dirname, "..");
const WINDOWS_UTF8_CHILD_ARG = "--pwrsnap-windows-utf8-child";
const LINUX_PASSWORD_STORE_RESTART_ENV = "PWRSNAP_LINUX_PASSWORD_STORE_DEV_RESTART_CODE";
const LINUX_PASSWORD_STORE_RESTART_CODE = 75;

export const ELECTRON_DEV_ENV_KEYS = [
  "ELECTRON_EXEC_PATH",
  "ELECTRON_RENDERER_URL",
  "ELECTRON_RUN_AS_NODE",
  "NODE_PATH",
  "PNPM_SCRIPT_SRC_DIR",
  LINUX_PASSWORD_STORE_RESTART_ENV
];

export function sanitizeDevEnv(input = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) env[key] = value;
  }

  const removed = [];
  for (const key of ELECTRON_DEV_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      delete env[key];
      removed.push(key);
    }
  }

  return { env, removed };
}

export function normalizeNodeVersion(version) {
  return version.trim().replace(/^v/, "");
}

/** The same `^<.nvmrc>` rule `pnpm install`'s preinstall applies. */
export function checkNodeVersion(actualVersion, nvmrcContents) {
  return {
    actual: normalizeNodeVersion(actualVersion),
    expected: normalizeNodeVersion(nvmrcContents),
    ok: nodeVersionSatisfies(actualVersion, nvmrcContents)
  };
}

function run(command, args, env) {
  const result = spawnSync(command, args, {
    cwd: desktopRoot,
    env,
    stdio: "inherit"
  });
  if (result.error !== undefined) {
    console.error(`[dev] failed to run ${command}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

export function windowsUtf8DevBridge(
  argv,
  platform = process.platform,
  nodePath = process.execPath
) {
  if (platform !== "win32" || argv[0] === WINDOWS_UTF8_CHILD_ARG) return null;
  return {
    command: "powershell.exe",
    args: [
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      resolve(__dirname, "dev-windows.ps1"),
      nodePath,
      ...argv
    ]
  };
}

const TERMINAL_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const PROCESS_GROUP_EXIT_POLL_MS = 250;

function exitCodeForSignal(signal) {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    case "SIGHUP":
      return 129;
    default:
      return 1;
  }
}

function processSnapshot(pid, spawnSyncImpl = spawnSync) {
  if (pid === undefined) return undefined;

  const result = spawnSyncImpl(
    "ps",
    ["-p", String(pid), "-o", "pid=,ppid=,pgid=,sess=,tpgid=,tty=,stat=,command="],
    { encoding: "utf8" }
  );
  if (result.error !== undefined) {
    return { pid, error: result.error.message };
  }
  if (result.status !== 0) {
    return { pid, error: `ps exited ${result.status}` };
  }

  const line = result.stdout.trim();
  if (line.length === 0) return { pid, error: "process not found" };

  const [pidText, ppidText, pgidText, sessionText, terminalProcessGroupText, tty, stat, ...command] =
    line.split(/\s+/);
  return {
    pid: Number(pidText),
    ppid: Number(ppidText),
    pgid: Number(pgidText),
    sessionId: Number(sessionText),
    terminalProcessGroupId: Number(terminalProcessGroupText),
    tty,
    stat,
    command: command.join(" ")
  };
}

export function devSignalContext(processTarget = process, child, options = {}) {
  const snapshot = options.processSnapshot ?? processSnapshot;
  const currentPid = processTarget.pid;
  const parentPid = processTarget.ppid;
  return {
    wrapper: snapshot(currentPid),
    parent: snapshot(parentPid),
    child: snapshot(child?.pid),
    platform: options.platform ?? process.platform,
    terminal: processTarget.env?.TERM,
    terminalProgram: processTarget.env?.TERM_PROGRAM
  };
}

function signalChild(child, signal, platform = process.platform, killProcess = process.kill) {
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }

  if (platform !== "win32") {
    try {
      killProcess(-child.pid, signal);
      return;
    } catch (error) {
      if (error?.code !== "ESRCH") {
        throw error;
      }
    }
  }

  child.kill(signal);
}

function processGroupExists(pid, platform = process.platform, killProcess = process.kill) {
  if (pid === undefined || platform === "win32") return false;

  try {
    killProcess(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") return true;
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

export function runLongLived(command, args, env, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnImpl = options.spawn ?? spawn;
  const processTarget = options.process ?? process;
  const killProcess = options.killProcess ?? process.kill;
  const logger = options.logger ?? console;
  const signalContext = options.signalContext ?? devSignalContext;
  const groupExists = options.processGroupExists ?? processGroupExists;
  const processGroupExitPollMs = options.processGroupExitPollMs ?? PROCESS_GROUP_EXIT_POLL_MS;
  const setTimeoutImpl = options.setTimeout ?? setTimeout;
  let child;
  try {
    child = spawnImpl(command, args, {
      cwd: desktopRoot,
      detached: platform !== "win32",
      env,
      stdio: "inherit"
    });
  } catch (error) {
    console.error(`[dev] failed to run ${command}: ${error.message}`);
    return Promise.resolve(1);
  }

  return new Promise((resolve) => {
    let settled = false;
    let shutdownSignal = null;
    let forced = false;
    let waitingForProcessGroupExit = false;
    const signalHandlers = new Map();

    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) {
        processTarget.off(signal, handler);
      }
    };

    const resolveOnce = (status) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(status);
    };

    const waitForProcessGroupExit = () => {
      if (child.pid === undefined || platform === "win32") {
        resolveOnce(forced ? 137 : 0);
        return;
      }

      waitingForProcessGroupExit = true;

      const poll = () => {
        if (settled) return;

        let exists;
        try {
          exists = groupExists(child.pid, platform, killProcess);
        } catch (error) {
          logger.warn("[dev] failed while waiting for dev process group to exit", {
            message: error instanceof Error ? error.message : String(error),
            context: signalContext(processTarget, child, { platform })
          });
          resolveOnce(forced ? 137 : 0);
          return;
        }

        if (!exists) {
          resolveOnce(forced ? 137 : 0);
          return;
        }

        setTimeoutImpl(poll, processGroupExitPollMs);
      };

      poll();
    };

    child.on("error", (error) => {
      console.error(`[dev] failed to run ${command}: ${error.message}`);
      resolveOnce(1);
    });

    child.on("close", (status, signal) => {
      if (shutdownSignal !== null) {
        waitForProcessGroupExit();
        return;
      }
      if (typeof status === "number") {
        resolveOnce(status);
        return;
      }
      if (signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP") {
        resolveOnce(exitCodeForSignal(signal));
        return;
      }
      resolveOnce(1);
    });

    if (child.pid === undefined) {
      setImmediate(() => resolveOnce(1));
      return;
    }

    for (const signal of TERMINAL_SHUTDOWN_SIGNALS) {
      const handler = () => {
        if (forced) return;
        if (shutdownSignal !== null) {
          forced = true;
          logger.warn("[dev] repeated shutdown signal received; forcing dev child down", {
            signal,
            previousSignal: shutdownSignal,
            context: signalContext(processTarget, child, { platform })
          });
          signalChild(child, "SIGKILL", platform, killProcess);
          if (waitingForProcessGroupExit) {
            waitForProcessGroupExit();
          }
          return;
        }

        shutdownSignal = signal;
        logger.warn("[dev] shutdown signal received; forwarding to dev child", {
          signal,
          context: signalContext(processTarget, child, { platform })
        });
        signalChild(child, signal, platform, killProcess);
      };
      signalHandlers.set(signal, handler);
      processTarget.on(signal, handler);
    }
  });
}

export function electronExecutableRelativePath(platform = process.platform) {
  switch (platform) {
    case "mas":
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "freebsd":
    case "openbsd":
    case "linux":
      return "electron";
    case "win32":
      return "electron.exe";
    default:
      return null;
  }
}

export function electronInstallState(
  electronRoot = resolve(desktopRoot, "node_modules/electron"),
  platform = process.platform
) {
  const installScript = resolve(electronRoot, "install.js");
  if (!existsSync(installScript)) {
    return { ok: false, reason: "electron package is missing" };
  }

  const expectedPath = electronExecutableRelativePath(platform);
  if (expectedPath === null) {
    return { ok: false, reason: `Electron is not available on ${platform}` };
  }

  const pathFile = resolve(electronRoot, "path.txt");
  let relativePath = "";
  try {
    relativePath = readFileSync(pathFile, "utf8");
  } catch {
    return { ok: false, reason: "electron path.txt is missing" };
  }
  if (relativePath !== expectedPath) {
    return { ok: false, reason: "electron path.txt points at the wrong executable" };
  }

  if (!existsSync(resolve(electronRoot, "dist/version"))) {
    return { ok: false, reason: "electron dist/version is missing" };
  }
  if (!existsSync(resolve(electronRoot, "dist", relativePath))) {
    return { ok: false, reason: "electron executable is missing" };
  }

  return { ok: true, reason: "ok" };
}

export function ensureElectronInstalled(
  env,
  electronRoot = resolve(desktopRoot, "node_modules/electron"),
  node = process.execPath,
  platform = process.platform,
  runtimeInstaller = resolve(__dirname, "ensure-electron-runtime.mjs")
) {
  const before = electronInstallState(electronRoot, platform);
  if (before.ok) return 0;
  if (!existsSync(resolve(electronRoot, "install.js"))) {
    console.error("[dev] Electron package is missing; run `pnpm install`.");
    return 1;
  }

  console.warn(`[dev] repairing Electron install: ${before.reason}`);
  const status = run(node, [runtimeInstaller], env);
  if (status !== 0) return status;

  const after = electronInstallState(electronRoot, platform);
  if (!after.ok) {
    console.error(`[dev] Electron install is still incomplete: ${after.reason}`);
    console.error("[dev] Run `pnpm install` from the repo root, then retry `pnpm dev`.");
    return 1;
  }
  return 0;
}

// FFmpeg is optional for app startup, even though recording/export needs it.
export function configureDevFfmpeg(env, provision = ensureWindowsDevFfmpeg, logger = console) {
  try {
    const ffmpeg = provision(env);
    if (ffmpeg !== null) {
      env.PWRSNAP_FFMPEG_PATH = ffmpeg.path;
      logger.log(`[dev] using controlled Windows FFmpeg (${ffmpeg.source}): ${ffmpeg.path}`);
    }
  } catch (cause) {
    logger.warn(`[dev] ${cause instanceof Error ? cause.message : String(cause)}`);
    logger.warn(
      "[dev] Continuing app startup without provisioned FFmpeg. Recording and media export may be unavailable. Fix the FFmpeg setup above and restart to retry."
    );
  }
}

// GNOME resolves the shortcut portal caller by its desktop file. Dev has
// no installer. Publish a hidden, per-user entry only while supervising
// Electron, including across its keyring restart. Never replace an entry.
async function devPortalIdentity(env) {
  if (env.PWRSNAP_E2E === "1") return;
  const { linuxSessionType } = await import("../src/main/capture/linux-session.ts");
  if (linuxSessionType(env, "linux") !== "wayland") return;
  const data = env.XDG_DATA_HOME || (env.HOME && resolve(env.HOME, ".local/share"));
  if (!data || !isAbsolute(data)) return;
  const dir = resolve(data, "applications");
  const file = resolve(dir, "com.pwrdrvr.pwrsnap.dev.desktop");
  // Desktop Exec has its own escaping and field codes. Only emit simple
  // absolute paths, quoted for spaces. No shell or user arguments.
  const args = [process.execPath, __filename];
  if (args.some((path) => /[\r\n"\\$`%]/.test(path))) return;
  const entry = [
    "[Desktop Entry]", "Type=Application", "Name=PwrSnap (Development)",
    "NoDisplay=true", 'Exec="' + args.join('" "') + '"', ""
  ].join("\n");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, entry, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") console.warn("[dev] Could not register shortcut identity", error.code);
    return;
  }
  return () => {
    try {
      if (readFileSync(file, "utf8") === entry) unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("[dev] Could not retire shortcut identity", error.code);
    }
  };
}

export async function runElectronViteDev(command, args, env, options = {}) {
  const platform = options.platform ?? process.platform;
  const runDev = options.run ?? runLongLived;
  if (platform !== "linux") return runDev(command, args, env);

  const retireIdentity = await devPortalIdentity(env);
  try {
    // electron-vite forwards its Electron child's exit status. Restart the
    // whole pair once so the replacement renderer receives a live Vite URL.
    const status = await runDev(command, args, {
      ...env,
      [LINUX_PASSWORD_STORE_RESTART_ENV]: String(LINUX_PASSWORD_STORE_RESTART_CODE)
    });
    if (status !== LINUX_PASSWORD_STORE_RESTART_CODE) return status;
    return await runDev(command, args, env);
  } finally {
    retireIdentity?.();
  }
}

export async function main(argv = process.argv.slice(2), inputEnv = process.env) {
  const nodeCheck = checkNodeVersion(process.version, readPinnedNodeVersion());
  if (!nodeCheck.ok) {
    console.error(
      `[dev] Node ${process.version} does not satisfy ^${nodeCheck.expected} from .nvmrc.`
    );
    console.error("[dev] Run `nvm use` from the repo root, then retry `pnpm dev`.");
    return 1;
  }

  const { env, removed } = sanitizeDevEnv(inputEnv);
  if (removed.length > 0) {
    console.warn(`[dev] scrubbed inherited launch env: ${removed.join(", ")}`);
  }

  configureDevFfmpeg(env);

  const electronStatus = ensureElectronInstalled(env);
  if (electronStatus !== 0) return electronStatus;

  // Check after install repair, which may replace the sandbox helper.
  checkLinuxSandbox(["--warn"]);

  const node = process.execPath;

  // Run electron-vite's JS entry directly with node rather than the
  // node_modules/.bin shim. The `.bin/electron-vite` entry is a platform-
  // specific wrapper — a `.cmd` on Windows — which spawnSync can't execute
  // without a shell (ENOENT). The JS bin is cross-platform and is exactly
  // what that shim invokes (`node …/bin/electron-vite.js`).
  const electronViteJs = resolve(
    desktopRoot,
    "node_modules/electron-vite/bin/electron-vite.js"
  );
  if (!existsSync(electronViteJs)) {
    console.error("[dev] electron-vite is missing; run `pnpm install`.");
    return 1;
  }

  return runElectronViteDev(node, [electronViteJs, "dev", ...argv], env);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  const argv = process.argv.slice(2);
  const bridge = windowsUtf8DevBridge(argv);
  if (bridge !== null) {
    process.exitCode = run(bridge.command, bridge.args, process.env);
  } else {
    const mainArgs = argv[0] === WINDOWS_UTF8_CHILD_ARG ? argv.slice(1) : argv;
    process.exitCode = await main(mainArgs);
  }
}
