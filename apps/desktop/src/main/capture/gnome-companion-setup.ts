// Embed the companion with the app. No downloads or shell startup hooks.
import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { screen } from "electron";
import type { GnomePickerAction, GnomePickerStatus } from "@pwrsnap/shared";
import extension from "../../../gnome-shell/extension.js?raw";
import metadata from "../../../gnome-shell/metadata.json?raw";
import loginScript from "./gnome-extension-login.gjs?raw";
import { getMainLogger } from "../log";
import { gnomeWayland, gnomeWindowList } from "./gnome-companion";

const uuid = "pwrsnap@pwrdrvr.com";
const run = promisify(execFile);
let pending: { action: GnomePickerAction; result: Promise<GnomePickerStatus> } | undefined;

async function extensions(...args: string[]): Promise<string[]> {
  const { stdout } = await run("/usr/bin/gnome-extensions", args, { timeout: 5000, maxBuffer: 32768 });
  return stdout.trim().split(/\r?\n/);
}

async function install(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-extension-"));
  try {
    await writeFile(join(dir, "extension.js"), extension);
    await writeFile(join(dir, "metadata.json"), metadata);
    await extensions("pack", "--out-dir", dir, dir);
    await extensions("install", join(dir, uuid + ".shell-extension.zip"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function inspect(): Promise<GnomePickerStatus> {
  if (!(await extensions("list")).includes(uuid)) {
    // GNOME 50 may not discover a locally installed zip until the next
    // login. A second install would fail and must never overwrite it.
    const home = process.env.XDG_DATA_HOME;
    const root = home && isAbsolute(home) ? home : join(homedir(), ".local", "share");
    const dir = join(root, "gnome-shell", "extensions", uuid);
    try {
      if (!(await lstat(dir)).isDirectory()) return "error";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
    // A failed extraction may leave a directory behind. Neither another
    // login nor another install over the existing files can repair that.
    for (const name of ["metadata.json", "extension.js"]) {
      const file = await lstat(join(dir, name));
      if (!file.isFile() || file.size === 0) return "error";
    }
    const login = await run("/usr/bin/gjs", ["-c", loginScript],
      { timeout: 3000, maxBuffer: 32768 }).catch(() => null);
    return login?.stdout.trim() === "enabled" ? "enabled-next-login" : "pending-login";
  }
  if (!(await extensions("list", "--enabled")).includes(uuid)) return "disabled";
  const displays = screen.getAllDisplays();
  if (displays.length !== 1) return "multiple-displays";
  // A stale socket or a globally disabled extension cannot supply a layout.
  return await gnomeWindowList(displays[0]!.id) ? "ready" : "unavailable";
}

async function configure(action: GnomePickerAction): Promise<GnomePickerStatus> {
  if (!gnomeWayland()) return "hidden";
  // The running Shell can differ from the installed binary after an upgrade.
  const { stdout } = await run("/usr/bin/gdbus", [
    "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell",
    "--method", "org.freedesktop.DBus.Properties.Get", "org.gnome.Shell", "ShellVersion"
  ], { timeout: 3000, maxBuffer: 32768 });
  if (!/^\(<'50(?:\.[^']+)?'>,\)$/.test(stdout.trim())) return "unsupported";

  const state = await inspect();
  if (action === "install" && state === "missing") {
    await install();
    const installed = await inspect();
    if (installed === "missing") return "error";
    if (installed !== "disabled") return installed;
    // Some Shell versions discover a local install immediately.
    await extensions("enable", uuid);
  } else if (action === "enable" && state === "disabled") {
    await extensions("enable", uuid);
  } else if (action === "disable" &&
             (state === "ready" || state === "multiple-displays" || state === "unavailable")) {
    await extensions("disable", uuid);
  } else {
    return state;
  }
  const result = await inspect();
  return result === state || (action === "install" && result === "disabled") ? "error" : result;
}

// Join the tail for a status read or a duplicate click. A different
// mutation must recheck the installed state after all earlier work finishes.
export function setupGnomeCompanion(action: GnomePickerAction): Promise<GnomePickerStatus> {
  const previous = pending;
  if (previous && (action === "status" || action === previous.action)) return previous.result;
  const result = (previous ? previous.result.then(() => configure(action)) : configure(action))
    .catch((): GnomePickerStatus => {
      getMainLogger("pwrsnap:gnome-picker").warn("GNOME picker setup failed", { action });
      return "error";
    }).finally(() => {
      if (pending?.result === result) pending = undefined;
    });
  pending = { action, result };
  return result;
}
