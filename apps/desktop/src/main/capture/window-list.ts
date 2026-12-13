// Window enumeration for macOS, Windows and native X11.
//
// The helper enumerates on-screen windows (across every app) with
// their bounds in global virtual coords + their app's bundle id. We
// use it for two things:
//
//   1. Snap-to-window in the region selector (⇧ hover) — main pre-
//      fetches the list when the selector is shown and ships it to
//      the renderer so hit-testing happens locally with no IPC
//      round-trip per mouse move.
//   2. Source-app metadata at capture time — the capture handler
//      finds the window that owns the captured rect's center and
//      backfills `captures.source_app_bundle_id` + `source_app_name`.
//
// The macOS and Windows helpers are compiled at install time by
// `apps/desktop/scripts/build-native.mjs`:
//   - macOS: a Swift binary `window-list` (full surface — list,
//     --activate-pid, --capture-window, --extract-app-icon).
//   - Windows: a C++ binary `window-list.exe`
//     (native/window-list-win/main.cpp) that implements LIST plus
//     --extract-app-icon. Window capture and activate-pid remain macOS-only.
//
// X11 runs the embedded x11-window-list.gjs with the host's GJS, GTK
// and Wnck bindings. It supports enumeration only.
//
// In dev the native CLI lives at `<desktopRoot>/build/native/window-list[.exe]`; in
// a packaged build it's shipped under `Contents/Resources/
// PwrSnapWindowList` (macOS) / `resources\PwrSnapWindowList.exe`
// (Windows) via the `extraResources` entry in `electron-builder.yml`.
// Resolver below tries production path first, falls back to dev path.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { app, screen } from "electron";
import { linuxSessionType } from "./linux-session";
import x11WindowList from "./x11-window-list.gjs?raw";
import { getMainLogger } from "../log";
import {
  isValidLinuxPathIdentifier,
  isValidSimpleBundleIdentifier,
  isValidWindowsExeIdentifier
} from "../app-icons/app-icon-paths";
import { extractLinuxAppIconToFile } from "../app-icons/linux-app-icons";
import {
  extractWindowsAppIconToFile,
  type NativeWindowsIconExtractor
} from "../app-icons/windows-app-icons";

const execFileAsync = promisify(execFile);
const log = getMainLogger("pwrsnap:window-list");

export type WindowBounds = { x: number; y: number; width: number; height: number };

export type WindowInfo = {
  windowId: number;
  /** Main-only identity and frame inset within Mutter's window buffer. */
  gnome?: { sequence: number; left: number; top: number };
  pid: number;
  bundleId: string | null;
  appName: string | null;
  title: string | null;
  bounds: WindowBounds;
  layer: number;
  alpha: number;
  /** True when this entry is the frontmost-in-z-order window owned by
   *  its pid. Helper-side flag — the first hit per pid in the front-
   *  to-back walk. Used to demote auxiliary panels (toolbars,
   *  popovers) that share the pid of the user-visible main window. */
  isFrontmostInApp: boolean;
};

let cachedHelperPath: string | null = null;

/**
 * Platform-specific helper file names.
 *   - production resource: `PwrSnapWindowList` on macOS,
 *     `PwrSnapWindowList.exe` on Windows.
 *   - dev / build-native output: `window-list` on macOS,
 *     `window-list.exe` on Windows.
 */
const PRODUCTION_HELPER_NAME =
  process.platform === "win32" ? "PwrSnapWindowList.exe" : "PwrSnapWindowList";
const DEV_HELPER_NAME =
  process.platform === "win32" ? "window-list.exe" : "window-list";

/**
 * True when the resolved helper supports the remaining macOS-only
 * subcommands (--capture-window / --activate-pid). App-icon extraction has
 * its own cross-platform capability check below.
 */
function helperSupportsMacSubcommands(): boolean {
  return process.platform === "darwin";
}

/** App-icon extraction is available across all three desktop platforms:
 *  NSWorkspace on macOS, MSIX/PE/parent-app + IShellItemImageFactory on
 *  Windows, and pure-Node XDG `.desktop` / hicolor / pixmaps on Linux. */
export function helperSupportsAppIconExtraction(): boolean {
  return (
    process.platform === "darwin" ||
    process.platform === "win32" ||
    process.platform === "linux"
  );
}

function isValidAppIconIdentifier(identifier: string): boolean {
  if (process.platform === "win32") {
    // QueryFullProcessImageNameW returns a drive-absolute executable path.
    // Reject UNC/device paths and traversal before passing renderer-originated
    // protocol input to the shell helper or filesystem fallbacks.
    return isValidWindowsExeIdentifier(identifier);
  }
  if (process.platform === "linux") {
    return (
      isValidSimpleBundleIdentifier(identifier) ||
      isValidLinuxPathIdentifier(identifier)
    );
  }
  return isValidSimpleBundleIdentifier(identifier);
}

/** Resolve the window-list helper binary's path (production
 *  Resources/ or dev build/native/). Exported for sibling one-shot
 *  subcommand wrappers (cursor-sample.ts) so the lookup + cache stay
 *  in one place. Null on unsupported platforms / unbuilt dev helper —
 *  callers degrade gracefully. */
export function resolveWindowListHelperPath(): string | null {
  return resolveHelperPath();
}

function resolveHelperPath(): string | null {
  if (cachedHelperPath !== null) return cachedHelperPath;
  // macOS (Swift) + Windows (C++) both ship a window-list helper; other
  // platforms have none.
  if (process.platform !== "darwin" && process.platform !== "win32") {
    return null;
  }

  // Production: shipped under Contents/Resources/ (macOS) or
  // resources\ (Windows) via extraResources.
  const productionPath = join(process.resourcesPath, PRODUCTION_HELPER_NAME);
  if (existsSync(productionPath)) {
    cachedHelperPath = productionPath;
    return productionPath;
  }
  // Dev: built into apps/desktop/build/native/.
  // __dirname at runtime (after electron-vite build) is
  // apps/desktop/out/main; the native build dir is two levels up.
  const devPath = join(__dirname, "..", "..", "build", "native", DEV_HELPER_NAME);
  if (existsSync(devPath)) {
    cachedHelperPath = devPath;
    return devPath;
  }
  // Last-ditch: when running tests directly via Playwright we may
  // be in apps/desktop already (cwd-based).
  const cwdPath = join(app.getAppPath(), "build", "native", DEV_HELPER_NAME);
  if (existsSync(cwdPath)) {
    cachedHelperPath = cwdPath;
    return cwdPath;
  }
  return null;
}

let warned = false;

/**
 * Capture the named window's actual content to a PNG. Goes through
 * the Swift helper which uses `SCScreenshotManager.captureImage`
 * with an `SCContentFilter(desktopIndependentWindow:)` — that asks
 * WindowServer for the window's backing buffer regardless of
 * occlusion. Different from `screencapture -l <id>`, which captures
 * the SCREEN RECT around the window (including overlapping
 * windows in front).
 *
 * Returns the destination path on success or null on failure (the
 * helper exits non-zero — the caller is expected to fall back to
 * a rect capture). Requires macOS 14+ at runtime.
 */
export async function captureWindowImage(
  windowId: number,
  outputPath: string
): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
  const helper = resolveHelperPath();
  if (helper === null || !helperSupportsMacSubcommands()) {
    // Windows helper is list-only; the caller falls back to a rect
    // capture, which is the same degraded path as a missing helper.
    return { ok: false, message: "native helper not available" };
  }
  if (!Number.isInteger(windowId) || windowId <= 0) {
    return { ok: false, message: `invalid windowId: ${windowId}` };
  }
  try {
    await execFileAsync(
      helper,
      ["--capture-window", String(windowId), outputPath],
      { timeout: 12_000, maxBuffer: 1024 }
    );
    return { ok: true, path: outputPath };
  } catch (cause) {
    const stderr = (cause as { stderr?: Buffer | string }).stderr;
    const stderrStr =
      typeof stderr === "string" ? stderr : stderr?.toString() ?? "";
    log.warn("captureWindowImage helper failed", {
      windowId,
      message: stderrStr || (cause instanceof Error ? cause.message : String(cause))
    });
    return {
      ok: false,
      message: stderrStr || (cause instanceof Error ? cause.message : String(cause))
    };
  }
}

export type ExtractAppIconResult =
  | {
      ok: true;
      appPath: string;
      /** Actual file path written when the icon format is non-PNG (e.g. Linux `.svg`). */
      outputPath?: string;
      /** Additional source paths (`.desktop`, `AppxManifest.xml`, executable)
       *  whose mtime also invalidates the cached icon. */
      watchedPaths?: string[];
    }
  | { ok: false; message: string };

/**
 * Resolve a platform app identifier and write its icon to disk.
 *   - macOS: CFBundleIdentifier resolved through NSWorkspace (Swift helper).
 *   - Windows: drive-absolute `.exe` path resolved via MSIX `AppxManifest.xml`
 *     MRT logos, helper-binary parent-app `.ico`/GUI `.exe` fallback, native
 *     `IShellItemImageFactory`, and bounded PE `.rsrc` extraction.
 *   - Linux: desktop id / WM_CLASS / POSIX executable path resolved via
 *     XDG `.desktop`, `hicolor` / `pixmaps`, and app-directory icon assets.
 *
 * Returns the resolved source path (plus any secondary watched paths) so the
 * cache can invalidate when the installed app or desktop metadata updates.
 *
 * Callers should treat all failures uniformly — emit no icon and let
 * the renderer fall back to procedural initials.
 */
export async function extractAppIcon(
  identifier: string,
  outputPath: string,
  size: number
): Promise<ExtractAppIconResult> {
  if (!helperSupportsAppIconExtraction()) {
    return { ok: false, message: "app icon extraction not supported on this platform" };
  }
  if (!isValidAppIconIdentifier(identifier)) {
    return { ok: false, message: "invalid app icon identifier" };
  }
  if (process.platform === "linux") {
    return await extractLinuxAppIconToFile(identifier, outputPath, size);
  }

  const helper = resolveHelperPath();
  const runNativeHelper: NativeWindowsIconExtractor = async (
    targetIdentifier,
    targetOutputPath,
    targetSize
  ) => {
    if (helper === null) {
      return { ok: false, message: "native helper not available" };
    }
    try {
      const { stdout } = await execFileAsync(
        helper,
        ["--extract-app-icon", targetIdentifier, targetOutputPath, String(targetSize)],
        { timeout: 5_000, maxBuffer: 4 * 1024 }
      );
      const appPath = stdout.toString().trim();
      if (appPath.length === 0) {
        return { ok: false, message: "helper returned empty app path" };
      }
      return { ok: true, appPath };
    } catch (cause) {
      const stderr = (cause as { stderr?: Buffer | string }).stderr;
      const stderrStr =
        typeof stderr === "string" ? stderr : stderr?.toString() ?? "";
      return {
        ok: false,
        message: stderrStr || (cause instanceof Error ? cause.message : String(cause))
      };
    }
  };

  if (process.platform === "win32") {
    return await extractWindowsAppIconToFile(identifier, outputPath, size, {
      ...(helper !== null ? { extractWithNativeHelper: runNativeHelper } : {})
    });
  }

  return await runNativeHelper(identifier, outputPath, size);
}

/**
 * Activate (bring to front) the running application identified by
 * `pid`. Used by the region selector to restore the previously-
 * frontmost app after a cancel or commit, without resorting to
 * `app.hide()` (which has the side effect of unhiding ALL our
 * windows on the next show — popping the library on top of the
 * user's actual workspace).
 *
 * Best-effort. If the pid is no longer running or activation is
 * refused by the OS, the helper exits 0 quietly. The caller path
 * has nothing useful to do with the failure either way.
 */
export async function activateApp(pid: number): Promise<void> {
  // The Windows C++ helper has no --activate-pid subcommand. Restoring
  // the previously-frontmost app there would need SetForegroundWindow,
  // which the OS heavily restricts for background processes — a no-op is
  // the safe choice and matches the "best-effort, silent on failure"
  // contract. (After the selector hides, Windows naturally returns
  // focus to the previously-active window in the common case.)
  if (!helperSupportsMacSubcommands()) return;
  const helper = resolveHelperPath();
  if (helper === null) return;
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    await execFileAsync(helper, ["--activate-pid", String(pid)], {
      timeout: 1_500,
      maxBuffer: 1024
    });
  } catch (cause) {
    log.warn("activateApp helper failed", {
      pid,
      message: cause instanceof Error ? cause.message : String(cause)
    });
  }
}

/**
 * Snapshot of the on-screen window list plus the system's reported
 * frontmost-app pid (from NSWorkspace.shared.frontmostApplication on
 * macOS; from GetForegroundWindow's owner on Windows). The pid is
 * `null` when no app is reported as frontmost (brief transition
 * states) or when the helper reports only stacking order (X11).
 *
 * Callers cross-check `windows[0].pid` against `frontmostPid`; a
 * mismatch indicates CGWindowList's z-order disagrees with the
 * system's frontmost-app concept — see the warning in
 * `region-selector.ts/prepareWindowListPayload`.
 */
export type WindowListSnapshot = {
  cursor?: { x: number; y: number };
  windows: WindowInfo[];
  frontmostPid: number | null;
  frontmostBundleId: string | null;
};

// Wnck reads the stack asynchronously. Keep a value snapshot (including
// identity) so a hotplug cannot publish coordinates for a different root.
// Display enumeration order is immaterial to the helper's geometry check.
function x11Layout(): string {
  return JSON.stringify(screen.getAllDisplays().map(({ id, bounds, scaleFactor, rotation }) => ({
    id, bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, scaleFactor, rotation
  })).sort((a, b) => a.id - b.id));
}

/**
 * Enumerate the live on-screen windows + the system's frontmost-app
 * pid. Returns an empty snapshot when the helper isn't available
 * (Wayland, or a host without the relevant helper). Native X11 uses
 * the desktop's GJS bindings when present. macOS and Windows use
 * the Swift and C++ helpers respectively. All three
 * emit the same JSON envelope parsed by `parseHelperOutput`. Logs once
 * at warn level so we notice in dev but don't spam the log on every
 * call.
 *
 * Latency: ~30-50ms cold per call. Caller should cache for the
 * duration of a single user interaction (e.g. one ⌘⇧P session).
 */
export async function listWindowsSnapshot(): Promise<WindowListSnapshot> {
  // Never use XWayland's partial stack. It cannot know whether another
  // app's native Wayland window is in front of a candidate.
  const x11 = linuxSessionType() === "x11" && Boolean(process.env.DISPLAY);
  const helper = x11 ? "/usr/bin/gjs" : resolveHelperPath();
  if (helper === null) {
    if (!warned) {
      log.warn("native window-list helper not found — features dependent on it will degrade", {
        platform: process.platform
      });
      warned = true;
    }
    return { windows: [], frontmostPid: null, frontmostBundleId: null };
  }
  const startedAt = performance.now();
  const loopStart = performance.eventLoopUtilization();
  const diagnostics = (): Record<string, number> => {
    const loop = performance.eventLoopUtilization(loopStart);
    return {
      durationMs: Math.round(performance.now() - startedAt),
      timeoutMs: 2_000,
      mainLoopActiveMs: Math.round(loop.active),
      mainLoopIdleMs: Math.round(loop.idle)
    };
  };
  try {
    const layout = x11 ? x11Layout() : null;
    const args = layout === null ? [] : ["-c", x11WindowList, layout];
    const { stdout } = await execFileAsync(helper, args, {
      ...(x11 ? { env: { ...process.env, GDK_BACKEND: "x11", GDK_SCALE: "1" } } : {}),
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024
    });
    if (layout !== null && layout !== x11Layout()) {
      log.warn("Discarding X11 window list after display change");
      return { windows: [], frontmostPid: null, frontmostBundleId: null };
    }
    const snapshot = parseHelperOutput(stdout);
    log.debug("window-list helper completed", {
      ...diagnostics(),
      stdoutBytes: Buffer.byteLength(stdout),
      windowCount: snapshot.windows.length
    });
    return snapshot;
  } catch (cause) {
    const error = cause as {
      code?: string | number;
      signal?: string;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    } | null;
    log.warn("window-list helper failed", {
      ...diagnostics(),
      code: error?.code ?? null,
      signal: error?.signal ?? null,
      killed: error?.killed === true,
      // Output can contain window titles and paths; log sizes, never contents.
      stdoutBytes: typeof error?.stdout === "string" ? Buffer.byteLength(error.stdout) : 0,
      stderrBytes: typeof error?.stderr === "string" ? Buffer.byteLength(error.stderr) : 0
    });
    return { windows: [], frontmostPid: null, frontmostBundleId: null };
  }
}

/**
 * Parse the Swift helper's stdout into a `WindowListSnapshot`. Pure;
 * exported for unit testing. Three shapes survive:
 *
 *   1. Envelope (current): `{ windows: [...], frontmostPid: <int|null>,
 *      frontmostBundleId: <string|null> }`. The post-2026-05-25 shape.
 *   2. Bare array (legacy): `[<WindowInfo>, ...]`. Pre-envelope
 *      helpers (and any in-flight ad-hoc Swift CLI tests) emit this.
 *      Parsed for backwards compatibility — frontmost fields come
 *      back as null because the data simply isn't there.
 *   3. Anything else (malformed JSON, non-array non-object,
 *      missing `windows` field): treated as an empty snapshot. The
 *      caller will then have no candidates to hit-test against,
 *      which downgrades gracefully — the user sees the selector
 *      with no snap highlights, and the failure is logged upstream.
 *
 * Returns `frontmostPid` only when it parses to a JS number, and
 * `frontmostBundleId` only when it parses to a JS string. Anything
 * else (`null`, missing, wrong type) collapses to `null` so the
 * downstream warning in `region-selector.ts/prepareWindowListPayload`
 * is gated correctly.
 */
export function parseHelperOutput(stdout: string): WindowListSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { windows: [], frontmostPid: null, frontmostBundleId: null };
  }
  if (Array.isArray(parsed)) {
    return {
      windows: parsed as WindowInfo[],
      frontmostPid: null,
      frontmostBundleId: null
    };
  }
  if (parsed !== null && typeof parsed === "object" && "windows" in parsed) {
    const envelope = parsed as {
      windows: WindowInfo[];
      frontmostPid?: number | null;
      frontmostBundleId?: string | null;
    };
    return {
      windows: Array.isArray(envelope.windows) ? envelope.windows : [],
      frontmostPid: typeof envelope.frontmostPid === "number" ? envelope.frontmostPid : null,
      frontmostBundleId:
        typeof envelope.frontmostBundleId === "string" ? envelope.frontmostBundleId : null
    };
  }
  return { windows: [], frontmostPid: null, frontmostBundleId: null };
}

/**
 * Backwards-compat thin wrapper around `listWindowsSnapshot()` that
 * drops the frontmost-app info. Kept so the headless `capture:region`
 * source-app backfill in `capture-handlers.ts` doesn't need to care
 * about the envelope — it just wants the bounds list.
 */
export async function listWindows(): Promise<WindowInfo[]> {
  const snapshot = await listWindowsSnapshot();
  return snapshot.windows;
}

/**
 * Find the topmost window that contains the given point.
 * `windows` is expected to be the result of `listWindows()` — the
 * helper returns windows in z-order (frontmost first), so a
 * straightforward linear scan finds the topmost owner.
 */
export function findWindowAt(
  windows: readonly WindowInfo[],
  x: number,
  y: number
): WindowInfo | null {
  for (const w of windows) {
    const { bounds: b } = w;
    if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) {
      return w;
    }
  }
  return null;
}

/**
 * Process IDs belonging to PwrSnap itself (main process + every
 * renderer process spawned by Electron).
 *
 * NOTE: pid-based exclusion is too coarse on macOS — CGWindow's
 * `kCGWindowOwnerPID` is the app's main process pid for ALL its
 * NSWindows, including DevTools and any helper / inspector / modal.
 * Filtering everything with our pid means the user can't snap to
 * DevTools (which they'd legitimately want to capture for bug
 * reports). Use `selfWindowBoundsList()` instead — it yields the
 * bounds of just our user-facing BrowserWindows so we can match by
 * bounds, leaving DevTools and other auxiliary windows snappable.
 */
export function selfPidSet(): Set<number> {
  return new Set<number>([process.pid]);
}

/**
 * Bounds of every user-facing BrowserWindow PwrSnap owns. Used as
 * the canonical "these specific windows are ours" filter — anything
 * with the same pid but DIFFERENT bounds is something we don't
 * directly control (DevTools, system modals attached to our app)
 * and is fair game as a snap target.
 *
 * We compare bounds with a small tolerance (±2 px) because
 * CGWindowList sometimes returns sub-pixel rounded values and
 * `BrowserWindow.getBounds()` returns CSS-rounded ones.
 */
export function selfWindowBoundsList(): { x: number; y: number; width: number; height: number }[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as typeof import("electron");
    return electron.BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed() && w.isVisible())
      .map((w) => w.getBounds());
  } catch {
    return [];
  }
}

/** True when bounds `a` matches `b` within ±tol pixels on every edge. */
export function boundsApproxEqual(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  tol = 2
): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}
