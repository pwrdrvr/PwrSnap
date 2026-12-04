// Model-based and property tests for multi-monitor tray interactions:
// right-click native menu placement, Settings… display targeting, left-click
// popover anchoring, resize stability when `tray.getBounds()` drifts, and
// clamping inside arbitrary work areas.
//
// The Electron fake models the real macOS AppKit / Electron 44 mechanics from
// `tray_icon_cocoa.mm` and `electron_api_menu_mac.mm`:
//   • `tray.getBounds()` reads `[status_item_view_ window].frame`, which stays
//     on the active Space's menu bar display even when the user clicks a
//     secondary display's replicated menu bar icon.
//   • `tray.popUpContextMenu(menu)` calls `[[statusItem_ button] performClick:]`,
//     so on macOS it always opens on the active menu bar display rather than
//     the clicked secondary display.
//   • `menu.popup({ window, x, y, callback })` requires `window` to be visible
//     so `[window screen]` is non-nil, and places the menu at `window.origin +
//     (x, y)` on that window's display.

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS } from "@pwrsnap/shared";

type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };
type MockDisplay = {
  id: number;
  bounds: Rect;
  workArea: Rect;
};

type FakeWindowRecord = {
  id: number;
  options: Record<string, unknown>;
  bounds: Rect;
  visible: boolean;
  destroyed: boolean;
  focused: boolean;
  opacity: number;
  ignoreMouseEvents: boolean;
  contentProtection: boolean;
  excludedFromShownWindowsMenu: boolean;
  visibleOnAllWorkspaces: boolean;
  alwaysOnTop: boolean;
  minSize: [number, number];
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
  webContents: {
    id: number;
    zoomFactor: number;
    isDevToolsOpened: () => boolean;
    isDestroyed: () => boolean;
    send: ReturnType<typeof vi.fn>;
    setVisualZoomLevelLimits: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  };
  on: (event: string, cb: (...args: unknown[]) => void) => void;
  once: (event: string, cb: (...args: unknown[]) => void) => void;
  isVisible: () => boolean;
  isDestroyed: () => boolean;
  isFocused: () => boolean;
  getBounds: () => Rect;
  getContentSize: () => [number, number];
  getSize: () => [number, number];
  setBounds: (rect: Partial<Rect>) => void;
  setPosition: (x: number, y: number) => void;
  setContentSize: (w: number, h: number) => void;
  setMinimumSize: (w: number, h: number) => void;
  setOpacity: (value: number) => void;
  setVibrancy: (value: string) => void;
  setIgnoreMouseEvents: (ignore: boolean) => void;
  setContentProtection: (enable: boolean) => void;
  setAlwaysOnTop: (flag: boolean, level?: string) => void;
  setVisibleOnAllWorkspaces: (visible: boolean, opts?: unknown) => void;
  setMenuBarVisibility: (visible: boolean) => void;
  setWindowButtonVisibility: (visible: boolean) => void;
  loadURL: ReturnType<typeof vi.fn>;
  loadFile: ReturnType<typeof vi.fn>;
  showInactive: () => void;
  show: () => void;
  focus: () => void;
  hide: () => void;
  destroy: () => void;
};

type MenuPopupEvent = {
  via: "tray.popUpContextMenu" | "menu.popup";
  displayId: number | null;
  point: Point | null;
  anchorWindow: FakeWindowRecord | null;
  anchorVisibleAtPopup: boolean;
  template: Array<{ label?: string; click?: () => void }>;
  close: () => void;
  closed: boolean;
  callbackInvokedCount: number;
};

const env = vi.hoisted(() => ({
  displays: [] as MockDisplay[],
  activeMenuBarDisplayIndex: 0,
  trayBoundsDegenerate: false,
  deferClosePopupCallbacks: false,
  cursor: { x: 0, y: 0 } as Point,
  windows: [] as FakeWindowRecord[],
  trayHandlers: new Map<string, Array<(...args: unknown[]) => void>>(),
  ipcHandlers: new Map<string, Array<(event: unknown, payload: unknown) => void>>(),
  popupEvents: [] as MenuPopupEvent[],
  dispatches: [] as Array<{ command: string; payload: unknown; options: unknown }>
}));

function displayContainingPoint(displays: MockDisplay[], p: Point): MockDisplay {
  const inside = displays.find(
    (d) =>
      p.x >= d.bounds.x &&
      p.x < d.bounds.x + d.bounds.width &&
      p.y >= d.bounds.y &&
      p.y < d.bounds.y + d.bounds.height
  );
  if (inside !== undefined) return inside;
  let best = displays[0]!;
  let bestDist = Infinity;
  for (const d of displays) {
    const cx = Math.min(Math.max(p.x, d.bounds.x), d.bounds.x + d.bounds.width);
    const cy = Math.min(Math.max(p.y, d.bounds.y), d.bounds.y + d.bounds.height);
    const dist = Math.hypot(p.x - cx, p.y - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

function displayMatchingRect(displays: MockDisplay[], r: Rect): MockDisplay {
  let best = displays[0]!;
  let bestArea = -1;
  for (const d of displays) {
    const ix = Math.max(0, Math.min(r.x + r.width, d.bounds.x + d.bounds.width) - Math.max(r.x, d.bounds.x));
    const iy = Math.max(0, Math.min(r.y + r.height, d.bounds.y + d.bounds.height) - Math.max(r.y, d.bounds.y));
    const area = ix * iy;
    if (area > bestArea) {
      bestArea = area;
      best = d;
    }
  }
  if (bestArea > 0) return best;
  return displayContainingPoint(displays, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
}

function trayIconRectForDisplay(display: MockDisplay, xFraction = 0.85): Rect {
  const iconW = 24;
  const menuBarH = Math.max(24, display.workArea.y - display.bounds.y);
  const maxX = display.bounds.x + Math.max(0, display.bounds.width - iconW - 8);
  const minX = display.bounds.x + 8;
  const x = Math.round(minX + Math.max(0, maxX - minX) * xFraction);
  return { x, y: display.bounds.y, width: iconW, height: menuBarH };
}

function createFakeWindow(options: Record<string, unknown> = {}): FakeWindowRecord {
  const width = Number(options.width ?? 440);
  const height = Number(options.height ?? 440);
  const x = Number(options.x ?? 0);
  const y = Number(options.y ?? 0);
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const record: FakeWindowRecord = {
    id: env.windows.length + 1,
    options,
    bounds: { x, y, width, height },
    visible: Boolean(options.show ?? false),
    destroyed: false,
    focused: false,
    opacity: 1,
    ignoreMouseEvents: false,
    contentProtection: false,
    excludedFromShownWindowsMenu: false,
    visibleOnAllWorkspaces: false,
    alwaysOnTop: Boolean(options.alwaysOnTop ?? false),
    minSize: [width, height],
    handlers,
    webContents: {
      id: 100 + env.windows.length,
      zoomFactor: 1,
      isDevToolsOpened: () => false,
      isDestroyed: () => record.destroyed,
      send: vi.fn(),
      setVisualZoomLevelLimits: vi.fn(),
      on: vi.fn(),
      once: vi.fn()
    },
    on: (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb);
      handlers.set(event, list);
    },
    once: (event, cb) => {
      record.on(event, cb);
    },
    isVisible: () => !record.destroyed && record.visible,
    isDestroyed: () => record.destroyed,
    isFocused: () => !record.destroyed && record.focused,
    getBounds: () => ({ ...record.bounds }),
    getContentSize: () => [record.bounds.width, record.bounds.height],
    getSize: () => [record.bounds.width, record.bounds.height],
    setBounds: (rect) => {
      record.bounds = {
        x: rect.x ?? record.bounds.x,
        y: rect.y ?? record.bounds.y,
        width: Math.max(record.minSize[0], rect.width ?? record.bounds.width),
        height: Math.max(record.minSize[1], rect.height ?? record.bounds.height)
      };
    },
    setPosition: (nx, ny) => {
      record.bounds = { ...record.bounds, x: nx, y: ny };
    },
    setContentSize: (w, h) => {
      record.bounds = {
        ...record.bounds,
        width: Math.max(record.minSize[0], w),
        height: Math.max(record.minSize[1], h)
      };
    },
    setMinimumSize: (w, h) => {
      record.minSize = [w, h];
    },
    setOpacity: (value) => {
      record.opacity = value;
    },
    setVibrancy: () => undefined,
    setIgnoreMouseEvents: (ignore) => {
      record.ignoreMouseEvents = ignore;
    },
    setContentProtection: (enable) => {
      record.contentProtection = enable;
    },
    setAlwaysOnTop: (flag) => {
      record.alwaysOnTop = flag;
    },
    setVisibleOnAllWorkspaces: (visible) => {
      record.visibleOnAllWorkspaces = visible;
    },
    setMenuBarVisibility: () => undefined,
    setWindowButtonVisibility: () => undefined,
    loadURL: vi.fn().mockResolvedValue(undefined),
    loadFile: vi.fn().mockResolvedValue(undefined),
    showInactive: () => {
      record.visible = true;
    },
    show: () => {
      record.visible = true;
    },
    focus: () => {
      if (record.options.focusable !== false) {
        record.focused = true;
      }
    },
    hide: () => {
      record.visible = false;
      record.focused = false;
    },
    destroy: () => {
      if (record.destroyed) return;
      record.destroyed = true;
      record.visible = false;
      record.focused = false;
      for (const cb of handlers.get("closed") ?? []) cb();
    }
  };
  env.windows.push(record);
  return record;
}

vi.mock("electron", () => {
  class BrowserWindow {
    static getAllWindows = () => env.windows.filter((w) => !w.destroyed);
    static getFocusedWindow = () => env.windows.find((w) => !w.destroyed && w.focused) ?? null;
    static fromId = (id: number) => env.windows.find((w) => w.id === id) ?? null;
    constructor(options: Record<string, unknown> = {}) {
      return createFakeWindow(options) as unknown as BrowserWindow;
    }
  }

  return {
    app: {
      getAppPath: () => "/fake/app",
      isPackaged: false,
      quit: vi.fn()
    },
    BrowserWindow,
    ipcMain: {
      on: vi.fn((channel: string, cb: (event: unknown, payload: unknown) => void) => {
        const list = env.ipcHandlers.get(channel) ?? [];
        list.push(cb);
        env.ipcHandlers.set(channel, list);
      }),
      removeAllListeners: vi.fn((channel?: string) => {
        if (channel !== undefined) env.ipcHandlers.delete(channel);
        else env.ipcHandlers.clear();
      })
    },
    Menu: {
      buildFromTemplate: vi.fn((template: Array<{ label?: string; click?: () => void }>) => {
        let activePopup: MenuPopupEvent | null = null;
        return {
          template,
          popup: vi.fn((opts?: { window?: FakeWindowRecord; x?: number; y?: number; callback?: () => void }) => {
            const win = opts?.window ?? null;
            const visible = win !== null && !win.destroyed && win.visible;
            // Per electron_api_menu_mac.mm, `[view window].screen` is nil when the
            // anchor window is ordered out (`!visible`), so screen clamping breaks.
            const point =
              win !== null
                ? {
                    x: win.bounds.x + (typeof opts?.x === "number" ? opts.x : 0),
                    y: win.bounds.y + (typeof opts?.y === "number" ? opts.y : 0)
                  }
                : null;
            const displayId =
              visible && win !== null ? displayMatchingRect(env.displays, win.bounds).id : null;
            const event: MenuPopupEvent = {
              via: "menu.popup",
              displayId,
              point,
              anchorWindow: win,
              anchorVisibleAtPopup: visible,
              template,
              closed: false,
              callbackInvokedCount: 0,
              close: () => {
                if (event.closed) return;
                event.closed = true;
                event.callbackInvokedCount += 1;
                opts?.callback?.();
              }
            };
            activePopup = event;
            env.popupEvents.push(event);
          }),
          closePopup: vi.fn(() => {
            if (!env.deferClosePopupCallbacks) {
              activePopup?.close();
            }
          })
        };
      })
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({
        isEmpty: () => false,
        setTemplateImage: vi.fn()
      }))
    },
    screen: {
      getAllDisplays: () => env.displays,
      getPrimaryDisplay: () => env.displays[0]!,
      getDisplayMatching: (rect: Rect) => displayMatchingRect(env.displays, rect),
      getDisplayNearestPoint: (point: Point) => displayContainingPoint(env.displays, point),
      getCursorScreenPoint: () => ({ ...env.cursor })
    },
    Tray: vi.fn(function TrayMock() {
      return {
        on: (event: string, cb: (...args: unknown[]) => void) => {
          const list = env.trayHandlers.get(event) ?? [];
          list.push(cb);
          env.trayHandlers.set(event, list);
        },
        setToolTip: vi.fn(),
        setTitle: vi.fn(),
        setImage: vi.fn(),
        setIgnoreDoubleClickEvents: vi.fn(),
        getBounds: vi.fn(() => {
          if (env.trayBoundsDegenerate) {
            return { x: 0, y: 0, width: 0, height: 0 };
          }
          const activeDisplay = env.displays[env.activeMenuBarDisplayIndex] ?? env.displays[0]!;
          return trayIconRectForDisplay(activeDisplay);
        }),
        popUpContextMenu: vi.fn((menu?: { template?: Array<{ label?: string; click?: () => void }> }) => {
          // Real macOS Electron 44 (`tray_icon_cocoa.mm`):
          // `PopUpContextMenu` ignores `position` and calls
          // `[[statusItem_ button] performClick:self]`, opening the menu on the
          // active Space's menu bar display — NOT the clicked secondary display.
          const activeDisplay = env.displays[env.activeMenuBarDisplayIndex] ?? env.displays[0]!;
          const rect = trayIconRectForDisplay(activeDisplay);
          const event: MenuPopupEvent = {
            via: "tray.popUpContextMenu",
            displayId: activeDisplay.id,
            point: { x: rect.x, y: rect.y + rect.height },
            anchorWindow: null,
            anchorVisibleAtPopup: false,
            template: menu?.template ?? [],
            closed: false,
            callbackInvokedCount: 0,
            close: () => {
              event.closed = true;
            }
          };
          env.popupEvents.push(event);
        }),
        destroy: vi.fn()
      };
    })
  };
});

vi.mock("../development-dock-icon", () => ({
  installDevelopmentDockIcon: vi.fn(),
  showDockWithDevelopmentIcon: vi.fn()
}));

vi.mock("../settings/startup-appearance", () => ({
  getStartupAppearanceArgs: () => [],
  getStartupBackgroundColor: () => "#000000",
  STARTUP_BG_DARK: "#000000",
  STARTUP_BG_LIGHT: "#ffffff"
}));

vi.mock("../log", () => ({
  getMainLogger: () => ({
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}));

vi.mock("../recording/recording-state", () => ({
  getRecordingState: vi.fn(() => ({ phase: "idle" })),
  subscribeToRecordingState: vi.fn()
}));

vi.mock("../recording/recording-controller", () => ({
  canRecordingControllerConfirmDiscard: vi.fn(() => false),
  requestRecordingDiscardConfirmation: vi.fn(() => false)
}));

vi.mock("../command-bus", () => ({
  bus: {
    dispatch: vi.fn(async (command: string, payload: unknown, options: unknown) => {
      env.dispatches.push({ command, payload, options });
      return { ok: true, value: undefined };
    })
  }
}));

import { disposeTray, hideTrayPopoverIfVisible, installTray } from "../tray";
import { positionTrayWindow } from "../window";

const realPlatform = process.platform;
const realResourcesPath = process.resourcesPath;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

function setResourcesPath(value: string | undefined): void {
  Object.defineProperty(process, "resourcesPath", { value, configurable: true });
}

function resetHarness(displays: MockDisplay[], activeIndex = 0): void {
  disposeTray();
  env.displays = displays;
  env.activeMenuBarDisplayIndex = activeIndex;
  env.trayBoundsDegenerate = false;
  env.deferClosePopupCallbacks = false;
  env.cursor = { x: displays[0]!.bounds.x + 100, y: displays[0]!.bounds.y + 12 };
  env.windows.length = 0;
  env.trayHandlers.clear();
  env.ipcHandlers.clear();
  env.popupEvents.length = 0;
  env.dispatches.length = 0;
}

function isPointInsideRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

function getTrayPopoverWindow(): FakeWindowRecord {
  // The prewarmed tray popover is always the first BrowserWindow created by `installTray()`.
  const win = env.windows[0];
  if (win === undefined) throw new Error("expected prewarmed tray popover window");
  return win;
}

function emitTrayClick(
  displayIndex: number,
  eventBoundsMode: "clicked-display" | "active-display" | "empty",
  xFraction = 0.85
): void {
  const clickedDisplay = env.displays[displayIndex]!;
  const clickedRect = trayIconRectForDisplay(clickedDisplay, xFraction);
  env.cursor = {
    x: Math.round(clickedRect.x + clickedRect.width / 2),
    y: Math.round(clickedRect.y + Math.min(12, clickedRect.height / 2))
  };
  const activeRect = trayIconRectForDisplay(env.displays[env.activeMenuBarDisplayIndex]!);
  const boundsArg =
    eventBoundsMode === "clicked-display"
      ? clickedRect
      : eventBoundsMode === "active-display"
        ? activeRect
        : { x: 0, y: 0, width: 0, height: 0 };
  for (const cb of env.trayHandlers.get("click") ?? []) {
    cb({}, boundsArg, { x: env.cursor.x, y: env.cursor.y });
  }
}

function emitTrayRightClick(
  displayIndex: number,
  eventBoundsMode: "clicked-display" | "active-display" | "empty",
  xFraction = 0.85
): void {
  const clickedDisplay = env.displays[displayIndex]!;
  const clickedRect = trayIconRectForDisplay(clickedDisplay, xFraction);
  env.cursor = {
    x: Math.round(clickedRect.x + clickedRect.width / 2),
    y: Math.round(clickedRect.y + Math.min(12, clickedRect.height / 2))
  };
  const activeRect = trayIconRectForDisplay(env.displays[env.activeMenuBarDisplayIndex]!);
  const boundsArg =
    eventBoundsMode === "clicked-display"
      ? clickedRect
      : eventBoundsMode === "active-display"
        ? activeRect
        : { x: 0, y: 0, width: 0, height: 0 };
  for (const cb of env.trayHandlers.get("right-click") ?? []) {
    cb({}, boundsArg);
  }
}

function emitTrayResize(height: number, width?: number): void {
  const popover = getTrayPopoverWindow();
  for (const cb of env.ipcHandlers.get("tray:resize") ?? []) {
    cb({ sender: popover.webContents }, width === undefined ? { height } : { width, height });
  }
}

const LEFT_RIGHT_DISPLAYS: MockDisplay[] = [
  {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 25, width: 1920, height: 1055 }
  },
  {
    id: 2,
    bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1920, y: 25, width: 1920, height: 1055 }
  }
];

  /** Generate 2–3 non-overlapping displays with arbitrary origins (including negative X/Y and auto-hiding menu bars). */
const multiDisplayArb = fc
  .record({
    primaryW: fc.integer({ min: 640, max: 2560 }),
    primaryH: fc.integer({ min: 480, max: 1440 }),
    primaryMenuBar: fc.constantFrom(0, 25, 38),
    secondarySide: fc.constantFrom<"right" | "left" | "above" | "below">("right", "left", "above", "below"),
    secondaryW: fc.integer({ min: 480, max: 2560 }),
    secondaryH: fc.integer({ min: 400, max: 1440 }),
    secondaryMenuBar: fc.constantFrom(0, 25, 38),
    secondaryOffset: fc.integer({ min: -400, max: 400 }),
    includeThird: fc.boolean(),
    thirdW: fc.integer({ min: 640, max: 1920 }),
    thirdH: fc.integer({ min: 480, max: 1080 }),
    thirdMenuBar: fc.constantFrom(0, 25, 38)
  })
  .map((cfg): MockDisplay[] => {
    const primary: MockDisplay = {
      id: 1,
      bounds: { x: 0, y: 0, width: cfg.primaryW, height: cfg.primaryH },
      workArea: {
        x: 0,
        y: cfg.primaryMenuBar,
        width: cfg.primaryW,
        height: cfg.primaryH - cfg.primaryMenuBar
      }
    };
    let sx = cfg.primaryW;
    let sy = cfg.secondaryOffset;
    if (cfg.secondarySide === "left") {
      sx = -cfg.secondaryW;
      sy = cfg.secondaryOffset;
    } else if (cfg.secondarySide === "above") {
      sx = cfg.secondaryOffset;
      sy = -cfg.secondaryH;
    } else if (cfg.secondarySide === "below") {
      sx = cfg.secondaryOffset;
      sy = cfg.primaryH;
    }
    const secondary: MockDisplay = {
      id: 2,
      bounds: { x: sx, y: sy, width: cfg.secondaryW, height: cfg.secondaryH },
      workArea: {
        x: sx,
        y: sy + cfg.secondaryMenuBar,
        width: cfg.secondaryW,
        height: cfg.secondaryH - cfg.secondaryMenuBar
      }
    };
    if (!cfg.includeThird) return [primary, secondary];
    const thirdX = Math.max(primary.bounds.x + primary.bounds.width, secondary.bounds.x + secondary.bounds.width);
    const third: MockDisplay = {
      id: 3,
      bounds: { x: thirdX, y: -120, width: cfg.thirdW, height: cfg.thirdH },
      workArea: {
        x: thirdX,
        y: -120 + cfg.thirdMenuBar,
        width: cfg.thirdW,
        height: cfg.thirdH - cfg.thirdMenuBar
      }
    };
    return [primary, secondary, third];
  });

beforeEach(() => {
  setPlatform("darwin");
  setResourcesPath("/fake/resources");
  resetHarness(LEFT_RIGHT_DISPLAYS, 0);
});

afterEach(() => {
  disposeTray();
  setPlatform(realPlatform);
  setResourcesPath(realResourcesPath);
});

describe("tray multi-monitor right-click & popover placement (model-based bug hunt)", () => {
  test("property: positionTrayWindow always keeps the popover inside workArea bounds (never negative/above menu bar)", () => {
    fc.assert(
      fc.property(
        multiDisplayArb,
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 200, max: 600 }),
        fc.integer({ min: 200, max: 1100 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.constantFrom<NodeJS.Platform>("darwin", "win32"),
        (displays, displayIdx, winW, winH, xFrac, platform) => {
          setPlatform(platform);
          env.displays = displays;
          const display = displays[displayIdx]!;
          const wa = display.workArea;
          const trayRect = trayIconRectForDisplay(display, xFrac);
          const win = createFakeWindow({ width: winW, height: winH });
          win.setMinimumSize(0, 0);

          positionTrayWindow(win as unknown as Electron.BrowserWindow, trayRect);
          const placed = win.getBounds();

          // Leading edge must never invade an adjacent monitor or the menu bar.
          expect(placed.x).toBeGreaterThanOrEqual(wa.x);
          expect(placed.y).toBeGreaterThanOrEqual(wa.y);
          // Whenever the window fits inside workArea, its trailing edge stays inside too.
          if (winW <= wa.width) {
            expect(placed.x + winW).toBeLessThanOrEqual(wa.x + wa.width);
          }
          if (winH <= wa.height) {
            expect(placed.y + winH).toBeLessThanOrEqual(wa.y + wa.height);
          }
          expect(Number.isInteger(placed.x)).toBe(true);
          expect(Number.isInteger(placed.y)).toBe(true);
        }
      ),
      { numRuns: 200 }
    );
  });

  test("model: random multi-monitor tray right-click, left-click, resize, and menu-close sequences", () => {
    type Action =
      | {
          kind: "right-click";
          displayIndex: number;
          eventBoundsMode: "clicked-display" | "active-display" | "empty";
          xFraction: number;
          openSettings: boolean;
        }
      | {
          kind: "left-click";
          displayIndex: number;
          eventBoundsMode: "clicked-display" | "active-display" | "empty";
          xFraction: number;
        }
      | { kind: "resize"; height: number; width: number }
      | { kind: "shift-active-menubar"; displayIndex: number; degenerate: boolean }
      | { kind: "close-menu"; indexFromEnd: number }
      | { kind: "destroy-anchor" }
      | { kind: "hide-popover" };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("right-click" as const),
        displayIndex: fc.integer({ min: 0, max: 2 }),
        eventBoundsMode: fc.constantFrom("clicked-display", "active-display", "empty"),
        xFraction: fc.double({ min: 0, max: 1, noNaN: true }),
        openSettings: fc.boolean()
      }),
      fc.record({
        kind: fc.constant("left-click" as const),
        displayIndex: fc.integer({ min: 0, max: 2 }),
        eventBoundsMode: fc.constantFrom("clicked-display", "active-display", "empty"),
        xFraction: fc.double({ min: 0, max: 1, noNaN: true })
      }),
      fc.record({
        kind: fc.constant("resize" as const),
        height: fc.integer({ min: 200, max: 1040 }),
        width: fc.constantFrom(360, 440)
      }),
      fc.record({
        kind: fc.constant("shift-active-menubar" as const),
        displayIndex: fc.integer({ min: 0, max: 2 }),
        degenerate: fc.boolean()
      }),
      fc.record({
        kind: fc.constant("close-menu" as const),
        indexFromEnd: fc.integer({ min: 0, max: 3 })
      }),
      fc.record({
        kind: fc.constant("destroy-anchor" as const)
      }),
      fc.record({
        kind: fc.constant("hide-popover" as const)
      })
    );

    const assertPopoverOnDisplay = (displays: MockDisplay[], display: MockDisplay, placed: Rect): void => {
      // Origin must ALWAYS lie inside the target display's workArea (never
      // leaking into the menu bar or onto an adjacent monitor).
      expect(placed.x).toBeGreaterThanOrEqual(display.workArea.x);
      expect(placed.y).toBeGreaterThanOrEqual(display.workArea.y);
      expect(placed.x).toBeLessThan(display.workArea.x + display.workArea.width);
      expect(placed.y).toBeLessThan(display.workArea.y + display.workArea.height);
      expect(displayContainingPoint(displays, { x: placed.x, y: placed.y }).id).toBe(display.id);
      if (placed.width <= display.workArea.width && placed.height <= display.workArea.height) {
        expect(placed.x + placed.width).toBeLessThanOrEqual(display.workArea.x + display.workArea.width);
        expect(placed.y + placed.height).toBeLessThanOrEqual(display.workArea.y + display.workArea.height);
        expect(displayMatchingRect(displays, placed).id).toBe(display.id);
      }
    };

    fc.assert(
      fc.property(
        multiDisplayArb,
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        fc.array(actionArb, { minLength: 1, maxLength: 24 }),
        (displays, rawInitialActiveIndex, deferClosePopupCallbacks, actions) => {
          const initialActiveIndex = rawInitialActiveIndex % displays.length;
          setPlatform("darwin");
          resetHarness(displays, initialActiveIndex);
          env.deferClosePopupCallbacks = deferClosePopupCallbacks;
          installTray();

          let popoverOpenDisplayId: number | null = null;
          let activeMenu: MenuPopupEvent | null = null;

          try {
            for (const action of actions) {
              if (action.kind === "shift-active-menubar") {
                env.activeMenuBarDisplayIndex = action.displayIndex % displays.length;
                env.trayBoundsDegenerate = action.degenerate;
                continue;
              }

              if (action.kind === "destroy-anchor") {
                const anchor = activeMenu?.anchorWindow ?? null;
                if (anchor !== null && !anchor.isDestroyed()) {
                  anchor.destroy();
                }
                activeMenu = null;
                continue;
              }

              if (action.kind === "hide-popover") {
                hideTrayPopoverIfVisible();
                popoverOpenDisplayId = null;
                expect(getTrayPopoverWindow().isVisible()).toBe(false);
                continue;
              }

              if (action.kind === "close-menu") {
                const openMenus = env.popupEvents.filter((e) => !e.closed);
                if (openMenus.length === 0) continue;
                const idx = Math.max(0, openMenus.length - 1 - action.indexFromEnd);
                const target = openMenus[idx]!;
                target.close();
                if (target === activeMenu) {
                  activeMenu = null;
                }
                if (
                  activeMenu !== null &&
                  !activeMenu.closed &&
                  activeMenu.anchorWindow !== null &&
                  !activeMenu.anchorWindow.isDestroyed()
                ) {
                  // A stale deferred close callback from a superseded menu must
                  // NEVER hide the anchor window underneath a newer live menu.
                  expect(activeMenu.anchorWindow.isVisible()).toBe(true);
                } else if (target.anchorWindow !== null && !target.anchorWindow.isDestroyed()) {
                  expect(target.anchorWindow.isVisible()).toBe(false);
                }
                continue;
              }

              if (action.kind === "right-click") {
                const displayIndex = action.displayIndex % displays.length;
                const clickedDisplay = displays[displayIndex]!;
                const beforeCount = env.popupEvents.length;
                emitTrayRightClick(displayIndex, action.eventBoundsMode, action.xFraction);
                popoverOpenDisplayId = null;

                // Right-click always dismisses the tray popover first.
                expect(getTrayPopoverWindow().isVisible()).toBe(false);
                expect(env.popupEvents.length).toBe(beforeCount + 1);

                const popup = env.popupEvents.at(-1)!;
                activeMenu = popup;

                // Broken Promise #1: macOS right-click menu MUST open on the clicked
                // display, inside its workArea, with a visible anchor window (never via
                // tray.popUpContextMenu which drops onto the active Space's menu bar).
                expect(popup.via).toBe("menu.popup");
                expect(popup.displayId).toBe(clickedDisplay.id);
                expect(popup.point).not.toBeNull();
                expect(isPointInsideRect(popup.point!, clickedDisplay.workArea)).toBe(true);
                expect(popup.anchorWindow).not.toBeNull();
                expect(popup.anchorVisibleAtPopup).toBe(true);
                expect(popup.anchorWindow!.options.focusable).toBe(false);
                expect(popup.anchorWindow!.ignoreMouseEvents).toBe(true);
                expect(popup.anchorWindow!.contentProtection).toBe(true);
                expect(popup.anchorWindow!.excludedFromShownWindowsMenu).toBe(true);
                expect(popup.anchorWindow!.visibleOnAllWorkspaces).toBe(true);

                // Broken Promise #2: Settings… opened from this right-click menu
                // must target the clicked display.
                if (action.openSettings) {
                  const settingsItem = popup.template.find((item) => item.label === "Settings…");
                  expect(settingsItem?.click).toBeDefined();
                  const beforeDispatches = env.dispatches.length;
                  settingsItem!.click!();
                  expect(env.dispatches.length).toBe(beforeDispatches + 1);
                  const call = env.dispatches.at(-1)!;
                  expect(call.command).toBe("settings:open");
                  const sourceBounds = (call.options as { sourceBounds?: Rect } | undefined)?.sourceBounds;
                  expect(sourceBounds).toBeDefined();
                  expect(displayMatchingRect(displays, sourceBounds!).id).toBe(clickedDisplay.id);
                }
                continue;
              }

              if (action.kind === "left-click") {
                const displayIndex = action.displayIndex % displays.length;
                const clickedDisplay = displays[displayIndex]!;
                emitTrayClick(displayIndex, action.eventBoundsMode, action.xFraction);

                // Left-clicking the tray icon closes any lingering context menu
                // anchor so the popover and right-click menu never coexist.
                const priorMenu = activeMenu;
                activeMenu = null;
                if (priorMenu !== null && priorMenu.anchorWindow !== null) {
                  expect(priorMenu.anchorWindow.isVisible()).toBe(false);
                }

                if (popoverOpenDisplayId === clickedDisplay.id) {
                  // Clicking the tray icon on the SAME display toggles closed.
                  popoverOpenDisplayId = null;
                  expect(getTrayPopoverWindow().isVisible()).toBe(false);
                } else {
                  // Opening from hidden or clicking on ANOTHER display places the
                  // popover on the clicked display.
                  popoverOpenDisplayId = clickedDisplay.id;
                  const popover = getTrayPopoverWindow();
                  expect(popover.isVisible()).toBe(true);
                  assertPopoverOnDisplay(displays, clickedDisplay, popover.getBounds());
                  expect(popover.webContents.send).toHaveBeenLastCalledWith(
                    EVENT_CHANNELS.trayWorkAreaChanged,
                    {
                      widthDip: clickedDisplay.workArea.width,
                      heightDip: clickedDisplay.workArea.height
                    }
                  );
                }
                continue;
              }

              if (action.kind === "resize") {
                emitTrayResize(action.height, action.width);
                if (popoverOpenDisplayId !== null) {
                  const display = displays.find((d) => d.id === popoverOpenDisplayId)!;
                  // Broken Promise #3: resize while open must keep the popover
                  // anchored on the display it opened on, never teleporting to
                  // `tray.getBounds()`'s display or spilling off workArea's top/left.
                  assertPopoverOnDisplay(displays, display, getTrayPopoverWindow().getBounds());
                }
              }
            }
          } finally {
            disposeTray();
            // After disposal, every anchor window created must be destroyed and
            // firing any lingering menu close callback must not throw.
            for (const popup of env.popupEvents) {
              if (popup.anchorWindow !== null) {
                expect(popup.anchorWindow.isDestroyed()).toBe(true);
              }
              expect(() => popup.close()).not.toThrow();
            }
          }
        }
      ),
      { numRuns: 150 }
    );
  });

  test("regression: right-clicking the tray on the right monitor opens the context menu and Settings on the right monitor", () => {
    setPlatform("darwin");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    // Active menu bar is on the left monitor (id 1); user right-clicks the right monitor (id 2).
    emitTrayRightClick(1, "active-display", 0.9);

    expect(env.popupEvents).toHaveLength(1);
    const popup = env.popupEvents[0]!;
    expect(popup.via).toBe("menu.popup");
    expect(popup.displayId).toBe(2);
    expect(isPointInsideRect(popup.point!, LEFT_RIGHT_DISPLAYS[1]!.workArea)).toBe(true);

    const settingsItem = popup.template.find((item) => item.label === "Settings…");
    settingsItem?.click?.();
    const call = env.dispatches.at(-1)!;
    const sourceBounds = (call.options as { sourceBounds?: Rect }).sourceBounds!;
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, sourceBounds).id).toBe(2);
  });

  test("regression: rapid right-clicks across monitors do not let an older deferred menu close hide the newer anchor", () => {
    setPlatform("darwin");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    env.deferClosePopupCallbacks = true;
    installTray();

    // Open menu #1 on right monitor, then right-click left monitor while menu #1's
    // close callback is still deferred (not fired synchronously by closePopup).
    emitTrayRightClick(1, "clicked-display", 0.85);
    const first = env.popupEvents[0]!;
    emitTrayRightClick(0, "clicked-display", 0.85);
    const second = env.popupEvents[1]!;

    expect(first.closed).toBe(false);
    expect(first.callbackInvokedCount).toBe(0);
    expect(second.displayId).toBe(1);
    expect(second.anchorWindow!.isVisible()).toBe(true);

    // Late deferred close from menu #1 actually runs its callback, yet must
    // NOT hide the shared anchor window underneath menu #2.
    first.close();
    expect(first.callbackInvokedCount).toBe(1);
    expect(second.anchorWindow!.isVisible()).toBe(true);

    // Closing menu #2 hides the anchor cleanly.
    second.close();
    expect(second.callbackInvokedCount).toBe(1);
    expect(second.anchorWindow!.isVisible()).toBe(false);
  });

  test("regression: tray:resize keeps the popover on the right monitor even after tray.getBounds() shifts back to the left", () => {
    setPlatform("darwin");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    emitTrayClick(1, "clicked-display", 0.85);
    expect(displayContainingPoint(LEFT_RIGHT_DISPLAYS, getTrayPopoverWindow().getBounds()).id).toBe(2);

    // Simulate active Space / menu bar shifting back to the left monitor while popover is open.
    env.activeMenuBarDisplayIndex = 0;
    emitTrayResize(620, 440);

    const placed = getTrayPopoverWindow().getBounds();
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, placed).id).toBe(2);
    expect(placed.x).toBeGreaterThanOrEqual(LEFT_RIGHT_DISPLAYS[1]!.workArea.x);
    expect(placed.y).toBeGreaterThanOrEqual(LEFT_RIGHT_DISPLAYS[1]!.workArea.y);
  });

  test("regression: positionTrayWindow never places a tall popover above workArea.y (shrunk counterexample)", () => {
    setPlatform("darwin");
    const compact: MockDisplay = {
      id: 1,
      bounds: { x: 0, y: 0, width: 640, height: 480 },
      workArea: { x: 0, y: 0, width: 640, height: 480 }
    };
    env.displays = [compact];
    const win = createFakeWindow({ width: 200, height: 477 });
    win.setMinimumSize(0, 0);

    positionTrayWindow(win as unknown as Electron.BrowserWindow, { x: 8, y: 0, width: 24, height: 24 });
    const placed = win.getBounds();
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed.y + 477).toBeLessThanOrEqual(480);
  });

  test("regression: macOS VoiceOver click with empty eventBounds does not jump to an unrelated cursor display", () => {
    setPlatform("darwin");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    // Pointer is sitting in the middle of the right monitor (NOT in the menu bar),
    // while VoiceOver fires a synthetic click with empty bounds on the left monitor's status item.
    env.cursor = { x: 2600, y: 540 };
    for (const cb of env.trayHandlers.get("click") ?? []) {
      cb({}, { x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0 });
    }

    const placed = getTrayPopoverWindow().getBounds();
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, placed).id).toBe(1);
  });

  test("regression: macOS keyboard/accessibility activation with non-empty eventBounds does not jump to an out-of-menubar cursor", () => {
    setPlatform("darwin");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    // Pointer rests in the middle of the right monitor (outside its menu bar),
    // while Ctrl+F8 / VoiceOver activates the left monitor's status item with its real bounds.
    env.cursor = { x: 2600, y: 540 };
    const leftTrayRect = trayIconRectForDisplay(LEFT_RIGHT_DISPLAYS[0]!, 0.85);
    for (const cb of env.trayHandlers.get("click") ?? []) {
      cb({}, leftTrayRect, { x: 0, y: 0 });
    }

    const placed = getTrayPopoverWindow().getBounds();
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, placed).id).toBe(1);
  });

  test("regression: Windows keyboard activation (Win+B / Shift+F10) with non-empty eventBounds stays on the taskbar display despite cursor on another monitor", () => {
    setPlatform("win32");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    // Pointer rests on the right monitor (even near its top edge), while keyboard
    // activation fires on the left monitor's taskbar tray icon with real Shell_NotifyIconGetRect bounds.
    env.cursor = { x: 2600, y: 12 };
    const leftTaskbarTrayRect = { x: 1780, y: 1044, width: 24, height: 36 };
    for (const cb of env.trayHandlers.get("click") ?? []) {
      cb({}, leftTaskbarTrayRect, { x: 0, y: 0 });
    }
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, getTrayPopoverWindow().getBounds()).id).toBe(1);

    for (const cb of env.trayHandlers.get("right-click") ?? []) {
      cb({}, leftTaskbarTrayRect);
    }
    const popup = env.popupEvents.at(-1)!;
    const settingsItem = popup.template.find((item) => item.label === "Settings…");
    settingsItem?.click?.();
    const call = env.dispatches.at(-1)!;
    const sourceBounds = (call.options as { sourceBounds?: Rect }).sourceBounds!;
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, sourceBounds).id).toBe(1);
  });

  test("Windows right-click keeps native tray.popUpContextMenu while targeting Settings to the clicked monitor", () => {
    setPlatform("win32");
    resetHarness(LEFT_RIGHT_DISPLAYS, 0);
    installTray();

    emitTrayRightClick(1, "clicked-display", 0.9);

    expect(env.popupEvents).toHaveLength(1);
    const popup = env.popupEvents[0]!;
    expect(popup.via).toBe("tray.popUpContextMenu");
    expect(popup.anchorWindow).toBeNull();

    const settingsItem = popup.template.find((item) => item.label === "Settings…");
    settingsItem?.click?.();
    const call = env.dispatches.at(-1)!;
    const sourceBounds = (call.options as { sourceBounds?: Rect }).sourceBounds!;
    expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, sourceBounds).id).toBe(2);
  });

  test("regression: switching the open tray popover to another display cancels a pending blur-dismiss", () => {
    vi.useFakeTimers();
    try {
      setPlatform("darwin");
      resetHarness(LEFT_RIGHT_DISPLAYS, 0);
      installTray();

      // Open on left monitor.
      emitTrayClick(0, "clicked-display", 0.85);
      const popover = getTrayPopoverWindow();
      expect(popover.isVisible()).toBe(true);

      // Moving to click the right monitor's tray icon blurs the popover first.
      popover.focused = false;
      for (const cb of popover.handlers.get("blur") ?? []) cb();

      // Click on right monitor before the 120ms blur debounce expires, and
      // simulate AppKit's async key-window notification not having landed yet.
      emitTrayClick(1, "clicked-display", 0.85);
      popover.focused = false;

      vi.advanceTimersByTime(200);

      // The stale blur timer from Display 1 must NOT dismiss the popover on Display 2.
      expect(popover.isVisible()).toBe(true);
      expect(displayMatchingRect(LEFT_RIGHT_DISPLAYS, popover.getBounds()).id).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
