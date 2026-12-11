// The float-over's screen-edge dock: a snap whose enrichment is still
// running when its toast's countdown ends tucks to tabs on the screen
// edge. The same window draws the toast and the dock, so every rule here
// is about which shape is on screen, when, and whether it may be
// captured:
//
//   - a shape change parks the window until the renderer has drawn the
//     new shape (otherwise the old one flashes at the new size);
//   - the dock is excluded from screen capture, and hidden outright for
//     a recording and for the chrome hide before a snapshot;
//   - a capture session that ends without a toast brings the dock back,
//     unless it handed the screen to a recording.

import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const STATE_CHANNEL = "events:float-over:state";
const RESIZE_CHANNEL = "float-over:resize";
const REQUEST_CHANNEL = "float-over:request-state";
const DRAG_CHANNEL = "float-over:dock-drag";
const ROOM_CHANNEL = "events:float-over:dock-room";

const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

const mocks = vi.hoisted(() => {
  const windows: Array<ReturnType<typeof createWindow>> = [];
  const ipcHandlers = new Map<string, (event: { sender: unknown }, payload?: unknown) => void>();
  const cursor = { x: 1400, y: 400 };
  // The narrowest window the fake window server will make. Windows under
  // Electron 44 will not go below 32 DIP; everything else takes any width.
  const minWindowWidth = { value: 0 };

  function createWindow(id: number) {
    let destroyed = false;
    let closedListener: (() => void) | null = null;
    let bounds = { x: 0, y: 0, width: 392, height: 200 };
    const webContents = {
      invalidate: vi.fn(),
      isDestroyed: vi.fn(() => destroyed),
      on: vi.fn(),
      send: vi.fn(),
      sendInputEvent: vi.fn(),
      zoomFactor: 1
    };
    return {
      id,
      destroy: vi.fn(() => {
        if (destroyed) return;
        destroyed = true;
        closedListener?.();
      }),
      getBounds: vi.fn(() => ({ ...bounds })),
      getContentSize: vi.fn(() => [bounds.width, bounds.height] as [number, number]),
      getSize: vi.fn(() => [bounds.width, bounds.height] as [number, number]),
      hide: vi.fn(),
      isAlwaysOnTop: vi.fn(() => true),
      isDestroyed: vi.fn(() => destroyed),
      moveTop: vi.fn(),
      on: vi.fn((event: string, listener: () => void) => {
        if (event === "closed") closedListener = listener;
      }),
      setAlwaysOnTop: vi.fn(),
      setBounds: vi.fn((next: typeof bounds) => {
        bounds = { ...next, width: Math.max(next.width, minWindowWidth.value) };
      }),
      setContentProtection: vi.fn(),
      setHasShadow: vi.fn(),
      setContentSize: vi.fn((width: number, height: number) => {
        bounds = { ...bounds, width, height };
      }),
      setIgnoreMouseEvents: vi.fn(),
      setOpacity: vi.fn(),
      setPosition: vi.fn((x: number, y: number) => {
        bounds = { ...bounds, x, y };
      }),
      showInactive: vi.fn(),
      webContents
    };
  }

  return {
    createFloatOverWindow: vi.fn(() => {
      const window = createWindow(windows.length + 1);
      windows.push(window);
      return window;
    }),
    cursor,
    ipcHandlers,
    ipcMain: {
      on: vi.fn((channel: string, handler: (event: { sender: unknown }) => void) => {
        ipcHandlers.set(channel, handler);
      }),
      removeAllListeners: vi.fn((channel: string) => {
        ipcHandlers.delete(channel);
      })
    },
    menuTemplates: [] as unknown[],
    minWindowWidth,
    placementIsOurs: { value: true },
    windows
  };
});

vi.mock("electron", () => {
  const display = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
  return {
    app: { on: vi.fn(), removeListener: vi.fn() },
    BrowserWindow: Object.assign(vi.fn(), {
      getAllWindows: vi.fn(() => []),
      getFocusedWindow: vi.fn(() => null)
    }),
    globalShortcut: { isRegistered: vi.fn(() => false), register: vi.fn(() => true), unregister: vi.fn() },
    ipcMain: mocks.ipcMain,
    Menu: {
      buildFromTemplate: vi.fn((template: unknown[]) => {
        mocks.menuTemplates.push(template);
        return { popup: vi.fn() };
      })
    },
    screen: {
      getAllDisplays: vi.fn(() => [display]),
      getCursorScreenPoint: vi.fn(() => ({ ...mocks.cursor })),
      getDisplayNearestPoint: vi.fn(() => display)
    }
  };
});

vi.mock("../window", () => ({
  createFloatOverWindow: mocks.createFloatOverWindow
}));

vi.mock("../linux-window-placement", () => ({
  windowPlacementIsOurs: () => mocks.placementIsOurs.value
}));

vi.mock("../command-bus", () => ({
  bus: {
    dispatch: vi.fn(async (_name: string, request: { id?: string }) => ({
      ok: true,
      value: { id: request.id, kind: "image" }
    }))
  }
}));

vi.mock("../log", () => ({
  getMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() })
}));

import {
  disposeFloatOver,
  ensureFloatOverTopmost,
  floatOverCapabilities,
  floatOverDockBounds,
  floatOverDockRoom,
  floatOverDockWindowBounds,
  getFloatOverState,
  releaseFloatOverDock,
  setFloatOverRecentSidebarVisible,
  setFloatOverState,
  tuckFloatOver
} from "../float-over";
import { setRecordingState } from "../recording/recording-state";

type MockWindow = (typeof mocks.windows)[number];

function win(): MockWindow {
  const window = mocks.windows.at(-1);
  if (window === undefined) throw new Error("no float-over window");
  return window;
}

/** Logical visibility: every park ignores the mouse, every restore takes
 *  it back — on every platform's hide model. */
function onScreen(window: MockWindow): boolean {
  return window.setIgnoreMouseEvents.mock.calls.at(-1)?.[0] === false;
}

function stateSends(window: MockWindow): unknown[] {
  return window.webContents.send.mock.calls
    .filter(([channel]) => channel === STATE_CHANNEL)
    .map(([, payload]) => payload);
}

function postLayout(payload: {
  width: number;
  height: number;
  mode?: "toast" | "dock";
  stackTop?: number;
  stackHeight?: number;
}): void {
  const handler = mocks.ipcHandlers.get(RESIZE_CHANNEL);
  if (handler === undefined) throw new Error("resize channel is not wired");
  handler({ sender: win().webContents }, payload);
}

function drag(phase: "start" | "move" | "end"): void {
  const handler = mocks.ipcHandlers.get(DRAG_CHANNEL);
  if (handler === undefined) throw new Error("dock drag channel is not wired");
  handler({ sender: win().webContents }, { phase });
}

type SolidRect = { x: number; y: number; width: number; height: number };

function passThrough(
  through: boolean,
  sender: unknown = win().webContents,
  solid?: readonly SolidRect[]
): void {
  const handler = mocks.ipcHandlers.get("float-over:pass-through");
  if (handler === undefined) throw new Error("pass-through channel is not wired");
  handler({ sender }, solid === undefined ? { through } : { through, solid });
}

/** A toast on screen, whose renderer has drawn it. */
function showToast(captureId = "cap_1"): MockWindow {
  setFloatOverState({ kind: "show-loaded", captureId });
  const window = win();
  mocks.ipcHandlers.get(REQUEST_CHANNEL)?.({ sender: window.webContents });
  postLayout({ width: 392, height: 480, mode: "toast" });
  return window;
}

/** The toast tucked, and the renderer has drawn the tabs. */
function showDock(): MockWindow {
  showToast();
  expect(tuckFloatOver()).toEqual({ docked: true });
  postLayout({ width: 18, height: 174, mode: "dock" });
  return win();
}

const originalPlatform = process.platform;

describe("float-over dock", () => {
  beforeAll(() => {
    // Content protection is a darwin/win32 call; pin the host so the
    // assertions below hold on the Linux CI lane too.
    Object.defineProperty(process, "platform", { value: "darwin" });
  });

  afterAll(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    disposeFloatOver();
    setRecordingState({ phase: "idle" });
    setFloatOverRecentSidebarVisible(true);
    mocks.windows.length = 0;
    mocks.menuTemplates.length = 0;
    mocks.placementIsOurs.value = true;
    mocks.minWindowWidth.value = 0;
    mocks.cursor.x = 1400;
    mocks.cursor.y = 400;
  });

  afterEach(() => {
    disposeFloatOver();
    setRecordingState({ phase: "idle" });
    setFloatOverRecentSidebarVisible(true);
    vi.useRealTimers();
  });

  describe("floatOverDockBounds", () => {
    it("sits flush with the right edge of the work area, never past it", () => {
      expect(floatOverDockBounds(WORK_AREA, { side: "right", topFraction: 0.3 }, 18, 174)).toEqual(
        { x: 1422, y: 288, width: 18, height: 174 }
      );
    });

    it("keeps its right edge when the hover widens it", () => {
      const rest = floatOverDockBounds(WORK_AREA, { side: "right", topFraction: 0.3 }, 18, 174);
      const out = floatOverDockBounds(WORK_AREA, { side: "right", topFraction: 0.3 }, 84, 174);
      expect(rest.x + rest.width).toBe(out.x + out.width);
    });

    it("mirrors to the left edge", () => {
      expect(
        floatOverDockBounds(WORK_AREA, { side: "left", topFraction: 0.3 }, 84, 174).x
      ).toBe(WORK_AREA.x);
    });

    it("clamps the top so the whole stack stays inside the work area", () => {
      expect(
        floatOverDockBounds(WORK_AREA, { side: "right", topFraction: 0.99 }, 18, 174).y
      ).toBe(WORK_AREA.y + WORK_AREA.height - 174);
      expect(
        floatOverDockBounds(WORK_AREA, { side: "right", topFraction: -1 }, 18, 174).y
      ).toBe(WORK_AREA.y);
    });
  });

  // The peek beside the tabs makes the dock's window taller and wider than
  // the stack. The rule: opening or closing it never moves the tabs. The
  // renderer keeps the card inside the room main reports, and main lays
  // the window around the stack.
  describe("floatOverDockWindowBounds (the peek's window)", () => {
    const placementArb = fc.record({
      side: fc.constantFrom("left" as const, "right" as const),
      topFraction: fc.double({ min: -0.2, max: 1.2, noNaN: true })
    });
    it("puts the stack exactly where the stack alone would be", () => {
      fc.assert(
        fc.property(
          placementArb,
          fc.integer({ min: 1, max: 6 }),
          fc.integer({ min: 18, max: 420 }),
          fc.nat({ max: 600 }),
          fc.nat({ max: 600 }),
          (placement, tabs, width, wantAbove, wantBelow) => {
            const stackHeight = tabs * 54 + (tabs - 1) * 6;
            const room = floatOverDockRoom(WORK_AREA, placement, stackHeight);
            // What the renderer does: never reach past the room.
            const above = Math.min(wantAbove, room.above);
            const below = Math.min(wantBelow, room.below);
            const window = floatOverDockWindowBounds(WORK_AREA, placement, width, above + stackHeight + below, {
              top: above,
              height: stackHeight
            });
            const alone = floatOverDockBounds(WORK_AREA, placement, width, stackHeight);
            expect(window.y + above).toBe(alone.y);
            expect(window.x).toBe(alone.x);
            expect(window.y).toBeGreaterThanOrEqual(WORK_AREA.y);
            expect(window.y + window.height).toBeLessThanOrEqual(WORK_AREA.y + WORK_AREA.height);
            // The room is what the work area leaves around that stack.
            expect(room.above).toBe(alone.y - WORK_AREA.y);
            expect(room.below).toBe(WORK_AREA.y + WORK_AREA.height - alone.y - stackHeight);
          }
        ),
        { numRuns: 500 }
      );
    });

    it("with no stack offset is the plain dock bounds", () => {
      const placement = { side: "right" as const, topFraction: 0.3 };
      expect(floatOverDockWindowBounds(WORK_AREA, placement, 84, 174, null)).toEqual(
        floatOverDockBounds(WORK_AREA, placement, 84, 174)
      );
    });
  });

  it("grows the window around the stack for the peek, and the tabs stay put", () => {
    const window = showToast();
    tuckFloatOver();
    postLayout({ width: 84, height: 174, mode: "dock" });
    const rest = window.getBounds();
    // Main told the renderer the room around the stack.
    const room = window.webContents.send.mock.calls.filter((c: unknown[]) => c[0] === ROOM_CHANNEL).at(-1)?.[1];
    expect(room).toEqual({ above: rest.y - WORK_AREA.y, below: WORK_AREA.y + WORK_AREA.height - rest.y - 174 });

    postLayout({ width: 408, height: 300, mode: "dock", stackTop: 60, stackHeight: 174 });
    const peek = window.getBounds();
    expect(peek.y + 60).toBe(rest.y);
    expect(peek.x + peek.width).toBe(rest.x + rest.width);
    expect(peek.height).toBe(300);

    // Closing the card puts the window back on the stack (shielded behind
    // opacity=0 on macOS until the renderer acknowledges the frame barrier).
    postLayout({ width: 84, height: 174, mode: "dock" });
    vi.advanceTimersByTime(250);
    expect(window.getBounds()).toEqual(rest);
  });

  it("a drag that starts with the peek's window still open moves the stack, not the window top", () => {
    const window = showToast();
    tuckFloatOver();
    postLayout({ width: 84, height: 174, mode: "dock" });
    const rest = window.getBounds();
    postLayout({ width: 408, height: 300, mode: "dock", stackTop: 60, stackHeight: 174 });
    mocks.cursor.x = 1400;
    mocks.cursor.y = rest.y + 20;
    drag("start");
    mocks.cursor.y += 100;
    drag("move");
    drag("end");
    // The card closes at the press; the stack lands 100px lower.
    postLayout({ width: 84, height: 174, mode: "dock" });
    vi.advanceTimersByTime(250);
    expect(window.getBounds().y).toBe(rest.y + 100);

    // Put the session-lifetime placement back for any later test.
    mocks.cursor.y = rest.y + 120;
    drag("start");
    mocks.cursor.y = rest.y + 20;
    drag("move");
    drag("end");
    expect(window.getBounds().y).toBe(rest.y);
  });

  it("parks the toast on a tuck and shows the dock only once the tabs are drawn", () => {
    const window = showToast();
    expect(onScreen(window)).toBe(true);

    expect(tuckFloatOver()).toEqual({ docked: true });
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
    expect(onScreen(window)).toBe(false);
    expect(stateSends(window).at(-1)).toEqual({ kind: "tucked", side: "right" });

    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(window.setBounds).toHaveBeenLastCalledWith(
      { x: 1422, y: 288, width: 18, height: 174 },
      false
    );
    expect(onScreen(window)).toBe(true);
  });

  it("sits flush with the edge at the width the window server gave it", () => {
    // Electron 44 on Windows will not make a window narrower than 32 DIP.
    // The renderer pins the tab to the window's edge, so the window's edge
    // has to be the screen's, whatever width it ended up with.
    mocks.minWindowWidth.value = 32;
    const window = showDock();
    expect(window.getBounds()).toEqual({
      x: WORK_AREA.x + WORK_AREA.width - 32,
      y: 288,
      width: 32,
      height: 174
    });
    expect(onScreen(window)).toBe(true);
  });

  it("drops a layout drawn for the shape the window has already left", () => {
    const window = showToast();
    tuckFloatOver();
    window.setContentSize.mockClear();

    postLayout({ width: 392, height: 480, mode: "toast" });
    expect(window.setContentSize).not.toHaveBeenCalled();
    expect(onScreen(window)).toBe(false);
  });

  it("keeps a dock-shaped idle window parked until its toast layout arrives", () => {
    const window = showDock();
    setFloatOverState({ kind: "cancel", chromeHide: true });
    setFloatOverState({ kind: "show-idle" });
    expect(onScreen(window)).toBe(false);

    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(false);
    postLayout({ width: 392, height: 200, mode: "toast" });
    expect(onScreen(window)).toBe(true);
    expect(getFloatOverState()).toEqual({ kind: "idle" });
  });

  it("does not let a foreign or retired renderer complete the shape handshake", () => {
    const first = showDock();
    disposeFloatOver();
    const window = showDock();
    setFloatOverState({ kind: "show-loaded", captureId: "next" });
    window.setContentSize.mockClear();
    const resize = mocks.ipcHandlers.get(RESIZE_CHANNEL)!;

    for (const sender of [{}, first.webContents]) {
      resize({ sender }, { width: 392, height: 480, mode: "toast" });
      expect(onScreen(window)).toBe(false);
      expect(window.setContentSize).not.toHaveBeenCalled();
    }
    postLayout({ width: 392, height: 480, mode: "toast" });
    expect(onScreen(window)).toBe(true);
  });

  it("does not let Windows topmost recovery show a pending toast in the dock's shape", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const window = showDock();
      setFloatOverState({ kind: "show-loaded", captureId: "next" });
      window.showInactive.mockClear();
      ensureFloatOverTopmost();
      vi.advanceTimersByTime(2_000);
      expect(window.showInactive).not.toHaveBeenCalled();
      expect(onScreen(window)).toBe(false);

      postLayout({ width: 392, height: 480, mode: "toast" });
      expect(window.showInactive).toHaveBeenCalled();
      expect(onScreen(window)).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", { value: "darwin" });
    }
  });

  it("bounds Windows topmost retries and cancels them on dismissal or disposal", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const window = showToast();
      window.isAlwaysOnTop.mockReturnValue(false);
      window.setAlwaysOnTop.mockClear();
      ensureFloatOverTopmost();
      vi.advanceTimersByTime(10_000);
      expect(window.setAlwaysOnTop).toHaveBeenCalledTimes(41);
      expect(vi.getTimerCount()).toBe(0);

      ensureFloatOverTopmost();
      setFloatOverState({ kind: "dismiss" });
      window.showInactive.mockClear();
      vi.advanceTimersByTime(10_000);
      expect(window.showInactive).not.toHaveBeenCalled();

      setFloatOverState({ kind: "show-loaded", captureId: "another" });
      ensureFloatOverTopmost();
      disposeFloatOver();
      disposeFloatOver();
      window.showInactive.mockClear();
      vi.advanceTimersByTime(10_000);
      expect(window.showInactive).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: "darwin" });
    }
  });

  it("does not restore a dismissed toast when its deferred layout arrives", () => {
    const window = showDock();
    setFloatOverState({ kind: "show-loaded", captureId: "next" });
    setFloatOverState({ kind: "dismiss" });
    postLayout({ width: 392, height: 480, mode: "toast" });
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(false);
    expect(getFloatOverState()).toEqual({ kind: "hidden" });
    releaseFloatOverDock();
    expect(onScreen(window)).toBe(false);
  });

  it("lets a new capture supersede an unacknowledged tuck", () => {
    const window = showToast();
    tuckFloatOver();
    setFloatOverState({ kind: "show-loaded", captureId: "new_capture" });
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(true);
    expect(window.getContentSize()).toEqual([392, 480]);
    expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "new_capture" });
  });

  it("drops a pending dock layout throughout recording and restores only after a fresh layout", () => {
    const window = showToast();
    tuckFloatOver();
    setRecordingState({ phase: "preflight", sessionId: "rec_pending", displayId: 1,
      rect: { x: 0, y: 0, w: 800, h: 600 } });
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(false);
    setRecordingState({ phase: "idle" });
    expect(onScreen(window)).toBe(false);
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(true);
  });

  // Other apps' screenshots and recordings may show the dock: the user
  // has to be able to capture it to show someone. PwrSnap's own captures
  // still park it first (the chrome hide), and a recording parks it for
  // the whole take.
  it("never hides the dock or the toast from other apps' screen captures", () => {
    const window = showDock();
    setFloatOverState({ kind: "show-loaded", captureId: "cap_2" });
    tuckFloatOver();
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(window.setContentProtection).not.toHaveBeenCalledWith(true);
  });

  it("lets clicks fall through the see-through parts of an on-screen window", () => {
    const window = showToast();
    window.setIgnoreMouseEvents.mockClear();

    passThrough(true);
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    passThrough(true);
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledTimes(1);
    passThrough(false);
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    // Another webContents cannot switch it.
    passThrough(true, {});
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledTimes(2);
  });

  // macOS hands a window that ignores the mouse only the moves AppKit
  // chooses to forward, and a non-key panel (or a pointer driven by a
  // remote-control app) may get none. The renderer is then never told the
  // pointer came back over the toast, so every button on it lets clicks
  // fall through to the app behind. Main must not depend on those moves:
  // while the window is click-through it watches the cursor itself.
  describe("click-through never outlives the see-through spot", () => {
    // The toast is drawn in the top 400px; the 80px strip below the rail
    // is see-through.
    const TOAST: SolidRect = { x: 0, y: 0, width: 392, height: 400 };

    function cursorAt(window: MockWindow, x: number, y: number): void {
      const bounds = window.getBounds();
      mocks.cursor.x = bounds.x + x;
      mocks.cursor.y = bounds.y + y;
    }

    it("takes clicks back when the cursor returns over a drawn part, with no forwarded move", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });

      // Still over the see-through strip: stays click-through.
      vi.advanceTimersByTime(500);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });

      // The pointer moves up onto the copy cards. The renderer hears
      // nothing, so nothing arrives on the channel.
      cursorAt(window, 300, 300);
      vi.advanceTimersByTime(200);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
      // ...and the renderer is told, so its next report is not deduped away.
      expect(window.webContents.send).toHaveBeenCalledWith("events:float-over:pass-through-reset");
    });

    it("takes clicks back once the cursor leaves the window", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);

      cursorAt(window, -50, 200);
      vi.advanceTimersByTime(200);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    });

    // Regression: the dock's tabs and peek card popped back open after
    // they had fully closed. Leaving the window across a see-through spot
    // hides the exit from the page: Chromium keeps the last point it saw
    // as the mouse position. Then the window shrinks, the content (pinned
    // to the screen edge) slides under that stale point, Chromium re-hits
    // it after the layout change, and a tab is "hovered" by nobody. Main
    // is the only one that sees the cursor leave, so it must tell the page.
    it("tells the page the mouse left when the cursor leaves through a see-through spot", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);
      vi.advanceTimersByTime(200);
      expect(window.webContents.sendInputEvent).not.toHaveBeenCalled();

      cursorAt(window, -50, 200);
      vi.advanceTimersByTime(200);
      expect(window.webContents.sendInputEvent).toHaveBeenCalledTimes(1);
      expect(window.webContents.sendInputEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "mouseLeave" })
      );
    });

    it("does not tell the page the mouse left when it only came back over a drawn part", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);
      cursorAt(window, 300, 300);
      vi.advanceTimersByTime(200);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
      expect(window.webContents.sendInputEvent).not.toHaveBeenCalled();
    });

    it("uses page zoom to place the drawn parts", () => {
      const window = showToast();
      window.webContents.zoomFactor = 0.5;
      cursorAt(window, 150, 250);
      // At zoom 0.5 the 400 CSS px toast covers 200 DIP, so y=250 is
      // see-through.
      passThrough(true, window.webContents, [TOAST]);
      vi.advanceTimersByTime(500);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
      cursorAt(window, 150, 150);
      vi.advanceTimersByTime(200);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    });

    it("hit-tests the layout the renderer reported last, not the first", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);
      // The toast grows (a new layout epoch) while the pointer rests on
      // the strip; the renderer re-reports with the taller drawn part.
      passThrough(true, window.webContents, [{ x: 0, y: 0, width: 392, height: 470 }]);
      vi.advanceTimersByTime(200);
      // y=440 is now drawn, so clicks come back.
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    });

    it("stops watching once the window parks", () => {
      const window = showToast();
      cursorAt(window, 200, 440);
      passThrough(true, window.webContents, [TOAST]);
      setFloatOverState({ kind: "dismiss" });
      window.setIgnoreMouseEvents.mockClear();

      cursorAt(window, 300, 300);
      vi.advanceTimersByTime(1000);
      // Parked windows ignore the mouse outright; the watch must not
      // hand clicks back to an invisible window.
      expect(window.setIgnoreMouseEvents).not.toHaveBeenCalled();
    });
  });

  it("never un-parks a parked window's mouse, and a show takes clicks again", () => {
    const window = showToast();
    passThrough(true);
    setFloatOverState({ kind: "dismiss" });
    window.setIgnoreMouseEvents.mockClear();

    // Parked: the window ignores the mouse outright, and stays so.
    passThrough(false);
    passThrough(true);
    expect(window.setIgnoreMouseEvents).not.toHaveBeenCalled();

    // The next show resets to taking clicks, so the first report after
    // it is honored even though it matches the last one.
    showToast("cap_2");
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    passThrough(true);
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  });

  it("keeps the mouse where Electron cannot forward moves (Linux)", () => {
    const window = showToast();
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      window.setIgnoreMouseEvents.mockClear();
      passThrough(true);
      expect(window.setIgnoreMouseEvents).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: "darwin" });
    }
  });

  it("draws no native shadow around the dock, and gives the toast its shadow back", () => {
    const window = showDock();
    expect(window.setHasShadow).toHaveBeenLastCalledWith(false);

    setFloatOverState({ kind: "show-loaded", captureId: "cap_2" });
    postLayout({ width: 392, height: 480, mode: "toast" });
    expect(window.setHasShadow).toHaveBeenLastCalledWith(true);
  });

  it("opens a snap from the dock without flashing the dock's shape in the corner", () => {
    const window = showDock();

    setFloatOverState({ kind: "show-loaded", captureId: "cap_2" });
    expect(onScreen(window)).toBe(false);

    postLayout({ width: 472, height: 480, mode: "toast" });
    expect(window.setContentSize).toHaveBeenLastCalledWith(472, 480, false);
    expect(onScreen(window)).toBe(true);
  });

  it("hides the dock for the chrome hide before a snapshot, without bringing it back", () => {
    const window = showDock();

    setFloatOverState({ kind: "cancel", chromeHide: true });
    expect(getFloatOverState()).toEqual({ kind: "hidden" });
    expect(onScreen(window)).toBe(false);
    expect(stateSends(window).at(-1)).toEqual({ kind: "cancel", chromeHide: true });
  });

  it("a chrome hide never brings the dock back, even from hidden", () => {
    // A second full-screen capture lands between the first one's hide
    // and its toast: the float-over is hidden with snaps waiting.
    showDock();
    setFloatOverState({ kind: "cancel", chromeHide: true });
    setFloatOverState({ kind: "cancel", chromeHide: true });
    expect(getFloatOverState()).toEqual({ kind: "hidden" });
  });

  it("brings the dock back after a chrome-hidden capture that opened no toast", () => {
    // capture:fullScreen hid the dock, then the grab failed.
    showDock();
    setFloatOverState({ kind: "cancel", chromeHide: true });
    releaseFloatOverDock();
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
  });

  it("leaves a toast alone when a capture that opened one releases the dock", () => {
    showDock();
    setFloatOverState({ kind: "cancel", chromeHide: true });
    setFloatOverState({ kind: "show-loaded", captureId: "cap_2" });
    releaseFloatOverDock();
    expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "cap_2" });
  });

  it("brings the dock back when a capture session ends without a toast", () => {
    const window = showDock();
    setFloatOverState({ kind: "show-idle" });

    // The user pressed Esc in the selector.
    setFloatOverState({ kind: "cancel" });
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
    expect(stateSends(window).at(-1)).toEqual({ kind: "tucked", side: "right" });
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(true);
  });

  it("holds the dock for a recording, and brings it back when the take ends", () => {
    const window = showDock();
    setFloatOverState({ kind: "show-idle" });

    setFloatOverState({ kind: "cancel", holdDock: true });
    expect(getFloatOverState()).toEqual({ kind: "hidden" });

    setRecordingState({
      phase: "preflight",
      sessionId: "rec_1",
      rect: { x: 0, y: 0, w: 800, h: 600 },
      displayId: 1
    });
    releaseFloatOverDock();
    expect(getFloatOverState()).toEqual({ kind: "hidden" });

    setRecordingState({ phase: "idle" });
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(onScreen(window)).toBe(true);
  });

  it("brings a held dock back when the take never started", () => {
    showDock();
    setFloatOverState({ kind: "show-idle" });
    setFloatOverState({ kind: "cancel", holdDock: true });

    releaseFloatOverDock();
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
  });

  it("parks a showing dock when a recording starts", () => {
    const window = showDock();

    setRecordingState({
      phase: "preflight",
      sessionId: "rec_2",
      rect: { x: 0, y: 0, w: 800, h: 600 },
      displayId: 1
    });
    expect(getFloatOverState()).toEqual({ kind: "hidden" });
    expect(onScreen(window)).toBe(false);
  });

  describe("the recent-capture sidebar setting", () => {
    // `recording.showRecentCaptureSidebar` decides whether the dock is SEEN,
    // never what is on it. The renderer owns the list (and its AI status
    // glyphs), so hiding parks the window the way a recording does and
    // never sends the `dismiss` that makes the renderer forget the list.
    const sentKinds = (window: MockWindow): string[] =>
      stateSends(window).map((event) => (event as { kind: string }).kind);

    it("parks the dock a tuck asks for while the sidebar is hidden", () => {
      const window = showToast();
      setFloatOverRecentSidebarVisible(false);

      expect(tuckFloatOver()).toEqual({ docked: true });
      postLayout({ width: 18, height: 174, mode: "dock" });

      expect(getFloatOverState()).toEqual({ kind: "hidden" });
      expect(onScreen(window)).toBe(false);
      // The renderer still holds the list: told it tucked, never dismissed.
      expect(sentKinds(window).at(-1)).toBe("tucked");
      expect(sentKinds(window)).not.toContain("dismiss");
    });

    it("hides a dock that is showing, and brings the same dock back", () => {
      const window = showDock();
      expect(onScreen(window)).toBe(true);

      setFloatOverRecentSidebarVisible(false);
      expect(getFloatOverState()).toEqual({ kind: "hidden" });
      expect(onScreen(window)).toBe(false);
      expect(sentKinds(window)).not.toContain("dismiss");

      setFloatOverRecentSidebarVisible(true);
      expect(getFloatOverState()).toEqual({ kind: "tucked" });
      // Parked until the renderer redraws the tabs, then shown.
      expect(onScreen(window)).toBe(false);
      postLayout({ width: 18, height: 174, mode: "dock" });
      expect(onScreen(window)).toBe(true);
    });

    it("never touches a toast that is on screen", () => {
      const window = showToast();
      setFloatOverRecentSidebarVisible(false);
      expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "cap_1" });
      expect(onScreen(window)).toBe(true);
      setFloatOverRecentSidebarVisible(true);
      expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "cap_1" });
      expect(onScreen(window)).toBe(true);
    });

    it("keeps a hidden dock hidden through a capture session and a recording", () => {
      const window = showDock();
      setFloatOverRecentSidebarVisible(false);

      setFloatOverState({ kind: "show-idle" });
      setFloatOverState({ kind: "cancel" });
      expect(getFloatOverState()).toEqual({ kind: "hidden" });

      setRecordingState({
        phase: "preflight",
        sessionId: "rec_3",
        rect: { x: 0, y: 0, w: 800, h: 600 },
        displayId: 1
      });
      setRecordingState({ phase: "idle" });
      releaseFloatOverDock();
      postLayout({ width: 18, height: 174, mode: "dock" });
      expect(onScreen(window)).toBe(false);

      // Turning it back on after all that still finds the dock.
      setFloatOverRecentSidebarVisible(true);
      expect(getFloatOverState()).toEqual({ kind: "tucked" });
    });

    it("does not bring the dock back over a recording", () => {
      const window = showDock();
      setFloatOverRecentSidebarVisible(false);
      setRecordingState({
        phase: "preflight",
        sessionId: "rec_4",
        rect: { x: 0, y: 0, w: 800, h: 600 },
        displayId: 1
      });
      setFloatOverRecentSidebarVisible(true);
      expect(getFloatOverState()).toEqual({ kind: "hidden" });
      expect(onScreen(window)).toBe(false);

      setRecordingState({ phase: "idle" });
      expect(getFloatOverState()).toEqual({ kind: "tucked" });
    });

    it("has nothing to bring back once the dock was dismissed", () => {
      showDock();
      setFloatOverRecentSidebarVisible(false);
      setFloatOverState({ kind: "dismiss" });
      setFloatOverRecentSidebarVisible(true);
      expect(getFloatOverState()).toEqual({ kind: "hidden" });
    });
  });

  it("a mark-only tuck never collapses the toast that is showing", () => {
    const window = showToast();

    expect(tuckFloatOver({ markOnly: true })).toEqual({ docked: true });
    expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "cap_1" });
    expect(onScreen(window)).toBe(true);

    // ...but the session's end now knows snaps are waiting.
    setFloatOverState({ kind: "cancel", chromeHide: true });
    setFloatOverState({ kind: "show-idle" });
    setFloatOverState({ kind: "cancel" });
    expect(getFloatOverState()).toEqual({ kind: "tucked" });
  });

  it("forgets the dock on dismiss", () => {
    showDock();
    setFloatOverState({ kind: "dismiss" });
    setFloatOverState({ kind: "show-idle" });
    setFloatOverState({ kind: "cancel" });
    expect(getFloatOverState()).toEqual({ kind: "hidden" });
  });

  it("does not dock where PwrSnap cannot place its windows", () => {
    showToast();
    mocks.placementIsOurs.value = false;
    expect(floatOverCapabilities()).toEqual({ dock: false });
    expect(tuckFloatOver()).toEqual({ docked: false });
    expect(getFloatOverState()).toEqual({ kind: "loaded", captureId: "cap_1" });
  });

  it("moves along the edge while dragged, and flips sides past the middle", () => {
    const window = showDock();
    const startBounds = window.getBounds();
    mocks.cursor.x = startBounds.x + 9;
    mocks.cursor.y = startBounds.y + 20;
    drag("start");

    mocks.cursor.y += 100;
    drag("move");
    expect(window.getBounds().y).toBe(startBounds.y + 100);
    expect(window.getBounds().x).toBe(1422);

    mocks.cursor.x = 200;
    drag("move");
    expect(window.getBounds().x).toBe(WORK_AREA.x);
    expect(stateSends(window).at(-1)).toEqual({ kind: "tucked", side: "left" });

    // A drag message from anywhere but the float-over is ignored.
    const other = mocks.ipcHandlers.get(DRAG_CHANNEL)!;
    mocks.cursor.x = 1400;
    other({ sender: {} }, { phase: "move" });
    expect(window.getBounds().x).toBe(WORK_AREA.x);

    drag("end");
    // Put the session-lifetime placement back for any later suite.
    mocks.cursor.x = 1400;
    drag("start");
    drag("move");
    drag("end");
  });
});
