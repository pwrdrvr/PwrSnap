// Embed the companion with the app. No downloads or shell startup hooks.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { dialog } from "electron";
import extension from "../../../gnome-shell/extension.js?raw";
import metadata from "../../../gnome-shell/metadata.json?raw";
import { hasGnomeCompanion } from "./gnome-companion";

const uuid = "pwrsnap@pwrdrvr.com";
let open = false;

async function extensions(...args: string[]): Promise<void> {
  await promisify(execFile)("/usr/bin/gnome-extensions", args, { timeout: 5000, maxBuffer: 32768 });
}

export async function setupGnomeCompanion(): Promise<void> {
  if (open) return;
  open = true;
  try {
    // The running Shell can differ from the installed binary after an upgrade.
    const { stdout } = await promisify(execFile)("/usr/bin/gdbus", [
      "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell",
      "--method", "org.freedesktop.DBus.Properties.Get", "org.gnome.Shell", "ShellVersion"
    ], { timeout: 3000, maxBuffer: 32768 });
    if (!/^\(<'50(?:\.[^']+)?'>,\)$/.test(stdout.trim())) {
      await dialog.showMessageBox({
        message: "The PwrSnap window picker extension supports GNOME 50.",
        detail: "Capture Window will keep using the system picker."
      });
      return;
    }
    const active = await hasGnomeCompanion();
    const { response } = await dialog.showMessageBox({
      message: active ? "PwrSnap Window Picker is enabled" : "Enable window snapping on GNOME?",
      detail: "On one display, Quick Capture and Capture Window can use PwrSnap’s picker. " +
        "The extension shares window positions, app identities and pointer location with local programs running as you. " +
        "It shares no images or window titles. You can disable it in GNOME Extensions.",
      buttons: active ? ["Done", "Disable Extension"] : ["Cancel", "Enable Extension"],
      defaultId: 0, cancelId: 0
    });
    if (response !== 1) return;
    if (active) {
      await extensions("disable", uuid);
      return;
    }
    // Enable a previously installed copy first. Never overwrite another
    // installation or edit GNOME's entire enabled-extension list.
    try {
      await extensions("enable", uuid);
    } catch {
      const dir = await mkdtemp(join(tmpdir(), "pwrsnap-extension-"));
      try {
        await writeFile(join(dir, "extension.js"), extension);
        await writeFile(join(dir, "metadata.json"), metadata);
        await extensions("pack", "--out-dir", dir, dir);
        await extensions("install", join(dir, uuid + ".shell-extension.zip"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      // A running Shell can defer discovery until the next login.
      await extensions("enable", uuid).catch(() => undefined);
    }
    const ready = await hasGnomeCompanion();
    await dialog.showMessageBox({
      message: ready ? "PwrSnap Window Picker is ready" : "Finish enabling PwrSnap Window Picker",
      detail: ready ? "Try Quick Capture over a window." :
        "Sign out of GNOME and back in, then enable PwrSnap Window Picker in Extensions. The system picker stays available until then."
    });
  } catch {
    await dialog.showMessageBox({
      type: "warning", message: "Couldn’t configure PwrSnap Window Picker",
      detail: "Check GNOME Extensions and the gnome-extensions command. Capture Window still works with the system picker."
    });
  } finally {
    open = false;
  }
}
