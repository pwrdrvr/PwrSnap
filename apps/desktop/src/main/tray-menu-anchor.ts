// Multi-monitor tray anchor resolution and macOS right-click context menu host.
//
// Why this module exists:
//
// In Electron 44 (`shell/browser/ui/tray_icon_cocoa.mm`), `tray.popUpContextMenu`
// ignores `position`, posts to the UI loop, and calls
// `[[statusItem_ button] performClick:self]`. On macOS with multiple displays
// ("Displays have separate Spaces"), each display shows a replicated menu bar,
// while `[statusItem_ button].window` stays on the active Space's menu bar.
// Right-clicking PwrSnap's tray icon on an inactive secondary display (e.g., the
// right monitor when the left monitor is active) therefore drops the context
// menu on the LEFT monitor instead of the clicked display.
//
// In the same multi-monitor scenario, `tray.getBounds()` reads
// `[status_item_view_ window].frame` (the active Space's menu bar), and a
// right-click forwarded from a menu bar replica can also carry `event.window`
// on the active display — while `screen.getCursorScreenPoint()` always reports
// the physical pointer on the display the user actually clicked.
//
// Fix:
//   1. `resolveTrayInteractionAnchor` reconciles Electron's click/right-click
//      `bounds`, `tray.getBounds()`, and `screen.getCursorScreenPoint()` so
//      left-click popover anchoring, resize repositioning, macOS right-click
//      menu placement, and `Settings…` (`sourceBounds`) all target the display
//      the user actually clicked.
//   2. `TrayContextMenuAnchor` pops the macOS tray right-click menu via
//      `menu.popup({ window, x: 0, y: 0, callback })` anchored to a 1×1
//      transparent, click-through, non-activating, content-protected NSPanel
//      positioned inside the clicked display's `workArea`. Because the anchor
//      panel is ordered in on the target display, `[view window].screen` in
//      Electron's `MenuMac::PopupOnUI` resolves to the clicked display (never
//      `nil` and never the left monitor), and AppKit's `constrainFrameRect`
//      never slides it away.

import { BrowserWindow, type Display, type Menu, type Point, type Rectangle } from "electron";
import type { ShortcutPlatform } from "@pwrsnap/shared";
import { linuxSquareCorners } from "./linux-window-corners";

/** Generous upper bound for a macOS menu bar (standard 25pt, notched 37–38pt,
 *  or auto-hidden menu bar temporarily revealed at the top edge). */
const MACOS_MENUBAR_STRIP_MAX_DIP = 48;

export type TrayScreenLookup = {
  getDisplayMatching: (rect: Rectangle) => Display;
  getDisplayNearestPoint?: (point: Point) => Display;
  getPrimaryDisplay: () => Display;
};

export type ResolvedTrayAnchor = {
  display: Display;
  displayId: number | null;
  trayBounds: Rectangle;
};

function isUsableRect(rect: Rectangle | undefined): rect is Rectangle {
  return (
    rect !== undefined &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function isFinitePoint(point: Point | undefined): point is Point {
  return point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y);
}

function displayIdOf(display: Display | undefined): number | null {
  if (display === undefined) return null;
  return typeof display.id === "number" && Number.isFinite(display.id) ? display.id : null;
}

function isCursorInMacMenuBarStrip(cursor: Point, display: Display): boolean {
  const bounds = display.bounds ?? display.workArea;
  const wa = display.workArea;
  const stripBottom = Math.max(wa.y, bounds.y + MACOS_MENUBAR_STRIP_MAX_DIP);
  return (
    cursor.x >= bounds.x &&
    cursor.x <= bounds.x + bounds.width &&
    cursor.y >= bounds.y &&
    cursor.y <= stripBottom
  );
}

function synthesizeTrayBoundsForCursor(
  cursor: Point,
  display: Display,
  platform: ShortcutPlatform
): Rectangle {
  const bounds = display.bounds ?? display.workArea;
  const wa = display.workArea;
  const clampedX = Math.round(
    Math.min(Math.max(cursor.x, wa.x), wa.x + Math.max(0, wa.width - 1))
  );
  if (platform === "darwin") {
    const menuBarHeight = Math.max(0, wa.y - bounds.y);
    if (menuBarHeight > 0) {
      return {
        x: clampedX,
        y: bounds.y,
        width: 1,
        height: menuBarHeight
      };
    }
    // Auto-hiding menu bar (`wa.y === bounds.y`): anchor just below the
    // pointer while staying inside `workArea`.
    const clampedY = Math.round(
      Math.min(Math.max(cursor.y, wa.y), wa.y + Math.max(0, wa.height - 1))
    );
    return { x: clampedX, y: clampedY, width: 1, height: 1 };
  }
  const clampedY = Math.round(
    Math.min(Math.max(cursor.y, wa.y), wa.y + Math.max(0, wa.height - 1))
  );
  return { x: clampedX, y: clampedY, width: 1, height: 1 };
}

/**
 * Resolve the display and tray rectangle for a `click` or `right-click` on the
 * tray icon, reconciling `eventBounds`, `tray.getBounds()`, and the live cursor.
 */
export function resolveTrayInteractionAnchor(options: {
  eventBounds?: Rectangle | undefined;
  liveTrayBounds?: Rectangle | undefined;
  cursor?: Point | undefined;
  platform: ShortcutPlatform;
  screen: TrayScreenLookup;
}): ResolvedTrayAnchor {
  const { eventBounds, liveTrayBounds, cursor, platform, screen } = options;
  const eventRect = isUsableRect(eventBounds) ? eventBounds : undefined;
  const liveRect = isUsableRect(liveTrayBounds) ? liveTrayBounds : undefined;

  const cursorDisplay =
    isFinitePoint(cursor) && typeof screen.getDisplayNearestPoint === "function"
      ? screen.getDisplayNearestPoint(cursor)
      : undefined;
  const cursorDisplayId = displayIdOf(cursorDisplay);

  const eventDisplay = eventRect !== undefined ? screen.getDisplayMatching(eventRect) : undefined;
  const eventDisplayId = displayIdOf(eventDisplay);
  if (
    eventRect !== undefined &&
    eventDisplay !== undefined &&
    (cursorDisplayId === null || eventDisplayId === null || eventDisplayId === cursorDisplayId)
  ) {
    return { display: eventDisplay, displayId: eventDisplayId, trayBounds: eventRect };
  }

  const liveDisplay = liveRect !== undefined ? screen.getDisplayMatching(liveRect) : undefined;
  const liveDisplayId = displayIdOf(liveDisplay);
  if (
    liveRect !== undefined &&
    liveDisplay !== undefined &&
    (cursorDisplayId === null || liveDisplayId === null || liveDisplayId === cursorDisplayId)
  ) {
    return { display: liveDisplay, displayId: liveDisplayId, trayBounds: liveRect };
  }

  // Reconcile when reported tray rect(s) disagree with the cursor's display
  // (or when neither rect is usable, e.g. Electron #36031 `{0, 0, 0, 0}`).
  //
  // On macOS, a real pointer click on a secondary monitor's replicated menu bar
  // can still report `event.window` / `tray.getBounds()` on the active Space's
  // monitor, and the pointer is always inside `cursorDisplay`'s menu bar strip.
  // Keyboard or accessibility activation (`Ctrl+F8` / VoiceOver on macOS,
  // `Win+B` / `Shift+F10` on Windows) can fire with valid tray bounds while the
  // cursor rests anywhere on another monitor — so only override a usable tray
  // rect when the pointer is actually in a macOS menu bar strip on another
  // display (or when neither `eventBounds` nor `liveTrayBounds` is usable).
  if (cursorDisplay !== undefined && isFinitePoint(cursor)) {
    const noUsableTrayRect = eventRect === undefined && liveRect === undefined;
    const cursorInMacMenuBar =
      platform === "darwin" && isCursorInMacMenuBarStrip(cursor, cursorDisplay);
    if (noUsableTrayRect || cursorInMacMenuBar) {
      return {
        display: cursorDisplay,
        displayId: cursorDisplayId,
        trayBounds: synthesizeTrayBoundsForCursor(cursor, cursorDisplay, platform)
      };
    }
  }

  if (eventRect !== undefined && eventDisplay !== undefined) {
    return { display: eventDisplay, displayId: eventDisplayId, trayBounds: eventRect };
  }
  if (liveRect !== undefined && liveDisplay !== undefined) {
    return { display: liveDisplay, displayId: liveDisplayId, trayBounds: liveRect };
  }

  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  return {
    display: primary,
    displayId: displayIdOf(primary),
    trayBounds: { x: wa.x, y: wa.y, width: 1, height: 1 }
  };
}

/**
 * Compute the 1×1 anchor frame inside `workArea` directly below `trayBounds`.
 * Staying strictly inside `workArea` ensures AppKit's `constrainFrameRect` does
 * not move the window on `showInactive()` and `[window screen]` matches the
 * clicked display.
 */
export function trayContextMenuAnchorBounds(
  trayBounds: Rectangle,
  workArea: Rectangle
): Rectangle {
  const maxX = workArea.x + Math.max(0, workArea.width - 1);
  const maxY = workArea.y + Math.max(0, workArea.height - 1);
  const x = Math.round(Math.min(Math.max(trayBounds.x, workArea.x), maxX));
  const y = Math.round(Math.min(Math.max(trayBounds.y + trayBounds.height, workArea.y), maxY));
  return { x, y, width: 1, height: 1 };
}

/**
 * Hosts macOS tray right-click menus via `menu.popup` on a 1×1 transparent,
 * non-activating, click-through, content-protected NSPanel placed on the
 * clicked display.
 *
 * A generation counter guards `callback` so a stale close notification from a
 * superseded menu can never hide the anchor window under a newer open menu.
 */
export class TrayContextMenuAnchor {
  private anchorWindow: BrowserWindow | null = null;
  private activeMenu: Menu | null = null;
  private sessionGeneration = 0;

  private ensureWindow(bounds: Rectangle): BrowserWindow {
    if (this.anchorWindow !== null && !this.anchorWindow.isDestroyed()) {
      return this.anchorWindow;
    }
    const window = new BrowserWindow({
      ...linuxSquareCorners(),
      type: "panel",
      x: bounds.x,
      y: bounds.y,
      width: 1,
      height: 1,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      hasShadow: false,
      roundedCorners: false,
      backgroundColor: "#00000000",
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });
    window.setMinimumSize(0, 0);
    window.excludedFromShownWindowsMenu = true;
    window.setIgnoreMouseEvents(true);
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    window.setMenuBarVisibility(false);
    // Keep the anchor panel invisible to ScreenCaptureKit and screenshots
    // even if the user right-clicks the tray icon during an active take.
    window.setContentProtection(true);
    void window.loadURL("data:text/html,");
    window.on("closed", () => {
      if (this.anchorWindow === window) {
        this.anchorWindow = null;
      }
    });
    this.anchorWindow = window;
    return window;
  }

  popup(menu: Menu, trayBounds: Rectangle, workArea: Rectangle): void {
    const anchorBounds = trayContextMenuAnchorBounds(trayBounds, workArea);
    const previousMenu = this.activeMenu;
    const previousWindow = this.anchorWindow;

    // Advance the generation BEFORE closing any prior menu so its close
    // callback (whether synchronous or deferred) cannot hide the anchor window
    // out from under this new popup.
    this.sessionGeneration += 1;
    const generation = this.sessionGeneration;
    this.activeMenu = menu;

    if (previousMenu !== null && previousWindow !== null && !previousWindow.isDestroyed()) {
      previousMenu.closePopup(previousWindow);
    }

    const window = this.ensureWindow(anchorBounds);
    window.setMinimumSize(0, 0);
    window.setBounds(anchorBounds, false);
    window.showInactive();

    try {
      menu.popup({
        window,
        x: 0,
        y: 0,
        callback: () => {
          if (this.sessionGeneration !== generation) return;
          this.activeMenu = null;
          if (this.anchorWindow === window && !window.isDestroyed()) {
            window.hide();
          }
        }
      });
    } catch (error) {
      if (this.sessionGeneration === generation) {
        this.activeMenu = null;
        if (!window.isDestroyed()) window.hide();
      }
      throw error;
    }
  }

  closeIfOpen(): void {
    this.sessionGeneration += 1;
    const menu = this.activeMenu;
    const window = this.anchorWindow;
    this.activeMenu = null;
    if (menu !== null && window !== null && !window.isDestroyed()) {
      menu.closePopup(window);
    }
    if (window !== null && !window.isDestroyed() && window.isVisible()) {
      window.hide();
    }
  }

  dispose(): void {
    this.sessionGeneration += 1;
    const menu = this.activeMenu;
    const window = this.anchorWindow;
    this.activeMenu = null;
    this.anchorWindow = null;
    if (menu !== null && window !== null && !window.isDestroyed()) {
      menu.closePopup(window);
    }
    if (window !== null && !window.isDestroyed()) {
      window.destroy();
    }
  }
}
