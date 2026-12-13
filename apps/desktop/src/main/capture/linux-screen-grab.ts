import { execFile } from "node:child_process";
import { screen, type Display } from "electron";
import { getMainLogger } from "../log";
import { checkGrabMatchesDisplay } from "./grab-geometry";
import { linuxSessionType } from "./linux-session";
import grabScript from "./gnome-screen-grab.gjs?raw";

const log = getMainLogger("pwrsnap:linux-screen-grab");
const signature = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const end = Buffer.from("0000000049454e44ae426082", "hex");

// The helper runs the system encoder, never an external file or URL. Check
// framing as well as dimensions before handing its bytes to the PNG path.
function matchesDisplay(png: Buffer, display: Display): boolean {
  if (png.length < 57 || !png.subarray(0, 16).equals(signature) ||
      !png.subarray(-12).equals(end)) return false;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const { bounds, scaleFactor } = display;
  return width === Math.round(bounds.width * scaleFactor) &&
    height === Math.round(bounds.height * scaleFactor) &&
    checkGrabMatchesDisplay({ grab: { width, height }, bounds }).ok;
}

// Mutter and Electron can use different origins and enumeration orders.
// Translate both layouts to the same top-left origin. Keep ids in the
// snapshot so replacing a monitor during a split capture invalidates it.
function describe(displays: readonly Display[]): string {
  const left = Math.min(...displays.map((d) => d.bounds.x));
  const top = Math.min(...displays.map((d) => d.bounds.y));
  return JSON.stringify(displays.map(({ id, bounds, scaleFactor }) => ({
    id, x: bounds.x - left, y: bounds.y - top,
    width: bounds.width, height: bounds.height, scaleFactor
  })).sort((a, b) => a.id - b.id));
}

/** A single Full Screen request on a multi-display desktop must still
 * let the portal choose. Only All Screens supplies an explicit layout. */
export async function tryGnomeScreenGrab(
  display: Display,
  allScreens?: readonly Display[]
): Promise<Buffer | null> {
  if (linuxSessionType() !== "wayland" ||
      !process.env.XDG_CURRENT_DESKTOP?.toLowerCase().split(":").includes("gnome")) return null;

  const current = screen.getAllDisplays();
  if (allScreens === undefined && current.length !== 1) return null;
  const layout = describe(allScreens ?? [display]);
  if (layout !== describe(current)) throw new Error("Display changed before screen capture");

  const start = performance.now();
  const png = await new Promise<Buffer | null>((resolve) => {
    // No shell, temporary script, per-frame daemon or grandchildren. Never
    // log a child_process error object (it can carry stdout and the script).
    execFile("/usr/bin/gjs", ["-c", grabScript, layout, String(display.id)], {
      encoding: "buffer", timeout: 4000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024
    }, (error, stdout) => {
      if (error) {
        log.warn("Mutter unavailable, using desktop picker", {
          code: error.code, signal: error.signal
        });
        resolve(null);
      } else {
        resolve(stdout);
      }
    });
  });
  if (layout !== describe(screen.getAllDisplays())) {
    throw new Error("Display changed during screen capture");
  }
  if (png === null) return null;
  if (!matchesDisplay(png, display)) {
    log.warn("Unexpected Mutter frame, using desktop picker");
    return null;
  }
  log.info("Captured GNOME display", {
    displayId: display.id, durationMs: Math.round(performance.now() - start), bytes: png.length
  });
  return png;
}
