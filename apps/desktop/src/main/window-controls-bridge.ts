// Back the caption buttons the renderer paints on Linux.
//
// macOS insets its traffic lights into our title bar and Windows fills the
// `titleBarOverlay` strip it reserves at the right edge, so on both of those
// the OS owns minimize / maximize / close. A frameless Linux window has
// neither API: without this bridge the window has no buttons at all, and no
// way to be minimized, maximized or closed from inside the app. The renderer
// owns the pixels (`WindowControls.tsx`); everything that touches the window
// itself stays here.
//
// Off the command bus, alongside `app-menu-bridge.ts` and for the same reason:
// this is chrome plumbing for a title bar we paint ourselves, not a
// `<domain>:<verb>` command with a Result envelope and a capability check.

import { BrowserWindow, ipcMain } from "electron";
import {
  EVENT_CHANNELS,
  isWindowChromeStage,
  WINDOW_CONTROL_CHANNEL,
  WINDOW_FRAME_STATE_CHANNEL,
  type WindowChromeStage,
  type WindowFrameState
} from "@pwrsnap/shared";

/** The slice of BrowserWindow that can answer what the button should draw. */
export type ReadableWindow = Pick<BrowserWindow, "isDestroyed" | "isMaximized">;

/** The slice a control action needs. */
export type ControllableWindow = Pick<
  BrowserWindow,
  | "isDestroyed"
  | "isMaximized"
  | "isMinimizable"
  | "isMaximizable"
  | "minimize"
  | "maximize"
  | "unmaximize"
  | "close"
>;

/** The slice that reports its own maximize changes. */
export type ObservableWindow = Pick<BrowserWindow, "on" | "isDestroyed" | "isMaximized"> & {
  webContents: Pick<Electron.WebContents, "isDestroyed" | "send" | "getURL" | "on">;
};

export function windowFrameState(window: ReadableWindow): WindowFrameState | null {
  return window.isDestroyed() ? null : { maximized: window.isMaximized() };
}

/**
 * Parse the app renderer stage from a WebContents URL, or `null` when the URL
 * is not one of PwrSnap's window-chrome renderer documents.
 *
 * Non-chrome surfaces without a `#stage=` hash (`camera.html`, `data:` bake or
 * focus-sink URLs, `about:blank`, empty URLs) must NEVER default to `"library"`
 * — doing so would let non-chrome windows invoke window-control IPC or receive
 * frame-state pushes on every `did-finish-load`.
 */
export function windowChromeStageForUrl(rawUrl: string): WindowChromeStage | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const isAppDocument =
    parsed.protocol === "file:"
      ? parsed.pathname.endsWith("/index.html")
      : (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (parsed.pathname === "/" || parsed.pathname.endsWith("/index.html"));
  if (!isAppDocument) return null;

  const hash = parsed.hash.replace(/^#/, "");
  const stage = new URLSearchParams(hash).get("stage") ?? "library";
  return isWindowChromeStage(stage) ? (stage as WindowChromeStage) : null;
}

/**
 * Run one control action.
 *
 * It answers nothing: the button redraws from the window's own `maximize` /
 * `unmaximize` events (`trackWindowFrameState`), which is the only account
 * that stays honest when the window manager declines a `maximize()` or
 * maximizes from somewhere else entirely.
 *
 * `minimize` is guarded by `isMinimizable()` and `maximize` by
 * `isMaximizable()`. `unmaximize()` is still permitted when `isMaximized()` is
 * true so a non-maximizable window that was maximized externally by the WM can
 * always recover.
 *
 * An unrecognized action is ignored rather than trusted. This arrives over
 * IPC, and `close()` is not something to reach by falling through a switch.
 */
export function applyWindowControl(window: ControllableWindow, action: unknown): void {
  if (window.isDestroyed()) return;
  switch (action) {
    case "minimize":
      if (window.isMinimizable()) window.minimize();
      return;
    case "toggle-maximize":
      if (window.isMaximized()) window.unmaximize();
      else if (window.isMaximizable()) window.maximize();
      return;
    case "close":
      window.close();
      return;
    default:
      return;
  }
}

/** Tracks BrowserWindows already wired by `trackWindowFrameState` so duplicate
 *  calls stay O(1) idempotent instead of multiplying IPC sends k×. */
const trackedFrameWindows = new WeakSet<object>();

/**
 * Push this window's maximize changes to its own renderer.
 *
 * The window manager maximizes windows without going through our buttons — a
 * double-click on the drag region, Super+Up, a tiling keybind — so the glyph
 * and the hairline follow the window, not the last click. Sent to the one
 * window's `webContents`, never broadcast: two windows can disagree.
 *
 * Also re-syncs on `did-finish-load` for chrome windows (covering initial load
 * races and reloads such as recovery from `RendererErrorBoundary`), while
 * staying silent for non-chrome documents (`data:` bake pool, `camera.html`,
 * popovers). Idempotent per `BrowserWindow` via `WeakSet`.
 */
export function trackWindowFrameState(window: ObservableWindow): void {
  if (trackedFrameWindows.has(window)) return;
  trackedFrameWindows.add(window);

  const push = (): void => {
    // Both halves: a window can outlive its webContents (renderer crash, or a
    // `maximize` that lands mid-teardown), and `send` on a destroyed
    // webContents throws — from inside an Electron event handler, where there
    // is no caller to catch it.
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(EVENT_CHANNELS.windowFrameState, {
      maximized: window.isMaximized()
    } satisfies WindowFrameState);
  };
  window.on("maximize", push);
  window.on("unmaximize", push);
  window.webContents.on("did-finish-load", () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    if (windowChromeStageForUrl(window.webContents.getURL()) === null) return;
    push();
  });
}

/**
 * The window a request is allowed to act on, or `null`.
 *
 * Every renderer in the process can reach these channels, and only the chrome
 * window stages paint a title bar with caption buttons. The rest — the tray
 * popover, the float-over toast, the region selector, the recording HUD and
 * frame, `camera.html`, and `data:` helpers — must never be minimized or closed
 * this way: destroying the HUD mid-take is exactly the class of intrusion
 * AGENTS.md forbids, and it would take one bug in one of those renderers.
 *
 * The stage rides in the renderer URL's hash (`rendererTarget()` in window.ts
 * writes `#stage=<name>`); no hash on `index.html` is the Library.
 * `isWindowChromeStage` is shared with App.tsx so the two cannot disagree
 * about what a window is.
 */
export function controllableWindowFor(sender: Electron.WebContents): BrowserWindow | null {
  const window = BrowserWindow.fromWebContents(sender);
  if (window === null) return null;
  return windowChromeStageForUrl(sender.getURL()) !== null ? window : null;
}

let wired = false;

/** Register once; every window's renderer shares these two channels. */
export function wireWindowControlsBridge(): void {
  if (wired) return;
  wired = true;

  ipcMain.handle(WINDOW_CONTROL_CHANNEL, (event, action: unknown) => {
    const window = controllableWindowFor(event.sender);
    if (window !== null) applyWindowControl(window, action);
  });

  ipcMain.handle(WINDOW_FRAME_STATE_CHANNEL, (event) => {
    const window = controllableWindowFor(event.sender);
    if (window === null) return null;
    return windowFrameState(window);
  });
}
