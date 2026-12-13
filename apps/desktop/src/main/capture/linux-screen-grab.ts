import { execFile } from "node:child_process";
import { screen, type Display } from "electron";
import { getMainLogger } from "../log";
import { checkGrabMatchesDisplay } from "./grab-geometry";
import type { WindowInfo } from "./window-list";
import { linuxSessionType } from "./linux-session";
import grabScript from "./gnome-screen-grab.gjs?raw";

const log = getMainLogger("pwrsnap:linux-screen-grab");
const signature = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const end = Buffer.from("0000000049454e44ae426082", "hex");

// The helper runs the system encoder, never an external file or URL. Check
// framing as well as dimensions before handing its bytes to the PNG path.
function matchesPng(png: Buffer, width: number, height: number): boolean {
  if (png.length < 57 || !png.subarray(0, 16).equals(signature) ||
      !png.subarray(-12).equals(end)) return false;
  return png.readUInt32BE(16) === width && png.readUInt32BE(20) === height;
}

function matchesDisplay(png: Buffer, display: Display): boolean {
  const width = Math.round(display.bounds.width * display.scaleFactor);
  const height = Math.round(display.bounds.height * display.scaleFactor);
  return matchesPng(png, width, height) &&
    checkGrabMatchesDisplay({ grab: { width, height }, bounds: display.bounds }).ok;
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
  const png = await runGrab([layout, String(display.id)]);
  if (layout !== describe(screen.getAllDisplays())) {
    throw new Error("Display changed during screen capture");
  }
  if (png === null) return null;
  if (!matchesDisplay(png, display)) {
    log.warn("Unexpected Mutter frame");
    return null;
  }
  log.info("Captured GNOME display", {
    displayId: display.id, durationMs: Math.round(performance.now() - start), bytes: png.length
  });
  return png;
}

function runGrab(args: string[]): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve) => {
    // No shell, temporary script, per-frame daemon or grandchildren. Never
    // log a child_process error object (it can carry stdout and the script).
    execFile("/usr/bin/gjs", ["-c", grabScript, ...args], {
      encoding: "buffer", timeout: 4000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024
    }, (error, stdout) => {
      if (error) {
        log.warn("Mutter unavailable", {
          code: error.code, signal: error.signal
        });
        resolve(null);
      } else {
        resolve(stdout);
      }
    });
  });
}

// Mutter allocates a window stream at the next integral buffer scale,
// including on fractional-scale desktops. Monitor streams differ.
export function gnomeWindowCrop(target: WindowInfo, display: Pick<Display, "scaleFactor" | "bounds">) {
  if (!target.gnome || target.pid <= 0 || !Number.isSafeInteger(target.windowId) || target.windowId <= 0) return null;
  const { scaleFactor, bounds } = display;
  const scale = Math.ceil(scaleFactor);
  const left = target.gnome.left * scale;
  const top = target.gnome.top * scale;
  const width = target.bounds.width * scale;
  const height = target.bounds.height * scale;
  const canvasWidth = bounds.width * scale;
  const canvasHeight = bounds.height * scale;
  if (left < 0 || top < 0 || width <= 0 || height <= 0 ||
      left + width > canvasWidth || top + height > canvasHeight) return null;
  return { left, top, width, height, canvasWidth, canvasHeight, scaleFactor, scale };
}

export async function grabGnomeWindow(target: WindowInfo, displayId: number) {
  const displays = screen.getAllDisplays();
  const display = displays[0];
  if (displays.length !== 1 || display?.id !== displayId) return null;
  const crop = gnomeWindowCrop(target, display);
  if (!crop) return null;
  const png = await runGrab(["window", String(target.windowId), JSON.stringify(crop)]);
  if (!png || !matchesPng(png, crop.width, crop.height) ||
      describe(displays) !== describe(screen.getAllDisplays())) return null;
  return { png, scaleFactor: crop.scale };
}
