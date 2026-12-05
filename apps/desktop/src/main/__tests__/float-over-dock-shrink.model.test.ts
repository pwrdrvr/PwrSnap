// Model test: macOS WindowServer synchronization when the screen-edge dock
// shrinks along an axis whose origin moves (right-edge 84→18 collapse,
// right-edge 408→84 peek close, bottom-edge peek vertical shrink).
//
// Strict fake WindowServer oracle:
//   - `setOpacity(v)` stages `pendingOpacity = v` in the browser process's
//     unflushed CATransaction.
//   - `committedOpacity` latches `pendingOpacity` ONLY once a frame / vsync
//     boundary passes (a renderer rAF sync or a timer tick), NEVER in the
//     same synchronous turn as `setOpacity`.
//   - On darwin, calling `setBounds(next)` that shrinks while moving the
//     window origin (`(next.x !== prev.x && next.width < prev.width) ||
//     (next.y !== prev.y && next.height < prev.height)`) while
//     `committedOpacity > 0` lets Chromium's GPU CAContext commit the
//     smaller right-pinned surface at the old window origin, flashing the
//     collapsed sliver at `workArea.right - 84` (or `-342` for peek close).
//
// Invariants checked across random operation sequences:
//   I1 (No flash): every origin-moving dock shrink on darwin runs with
//      `committedOpacity === 0` (already latched by WindowServer).
//   I2 (No stranded invisible dock): once frame acks or fallback timers
//      drain while tucked and unparked, opacity is 1 and bounds match the
//      latest dock layout.
//   I3 (No un-park): a stale ack or timeout never calls `setOpacity(1)` or
//      `setBounds` after the window has been parked or switched to toast.
//   I4 (Platform safety): win32 and linux never call `setOpacity` on a
//      visible dock resize (setOpacity breaks transparent windows on win32).

import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const RESIZE_CHANNEL = "float-over:resize";
const REQUEST_CHANNEL = "float-over:request-state";
const DRAG_CHANNEL = "float-over:dock-drag";
const RESIZE_ACK_CHANNEL = "float-over:dock-resize-ack";
const RESIZE_SYNC_EVENT = "events:float-over:dock-resize-sync";

const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

type SyncRequest = { readonly token: number; readonly frames: number };

const mocks = vi.hoisted(() => {
  const windows: Array<ReturnType<typeof createWindow>> = [];
  const ipcHandlers = new Map<string, (event: { sender: unknown }, payload?: unknown) => void>();
  const cursor = { x: 1400, y: 400 };
  const flashViolations: Array<{
    from: { x: number; y: number; width: number; height: number };
    to: { x: number; y: number; width: number; height: number };
    pendingOpacity: number;
    committedOpacity: number;
  }> = [];

  function createWindow(id: number) {
    let destroyed = false;
    let closedListener: (() => void) | null = null;
    let didStartLoadingListener: (() => void) | null = null;
    let bounds = { x: 0, y: 0, width: 392, height: 200 };
    let pendingOpacity = 1;
    let committedOpacity = 1;
    let shown = false;
    const syncQueue: SyncRequest[] = [];

    const webContents = {
      invalidate: vi.fn(),
      isDestroyed: vi.fn(() => destroyed),
      on: vi.fn((event: string, listener: () => void) => {
        if (event === "did-start-loading") didStartLoadingListener = listener;
      }),
      send: vi.fn((channel: string, payload?: unknown) => {
        if (channel === RESIZE_SYNC_EVENT && typeof payload === "object" && payload !== null) {
          const { token, frames } = payload as { token?: unknown; frames?: unknown };
          if (typeof token === "number" && typeof frames === "number") {
            syncQueue.push({ token, frames });
          }
        }
      }),
      sendInputEvent: vi.fn(),
      zoomFactor: 1
    };

    return {
      id,
      syncQueue,
      getPendingOpacity: () => pendingOpacity,
      getCommittedOpacity: () => committedOpacity,
      flushWindowServer: () => {
        committedOpacity = pendingOpacity;
      },
      triggerReload: () => {
        didStartLoadingListener?.();
      },
      destroy: vi.fn(() => {
        if (destroyed) return;
        destroyed = true;
        closedListener?.();
      }),
      getBounds: vi.fn(() => ({ ...bounds })),
      getContentSize: vi.fn(() => [bounds.width, bounds.height] as [number, number]),
      getSize: vi.fn(() => [bounds.width, bounds.height] as [number, number]),
      hide: vi.fn(() => {
        shown = false;
      }),
      isAlwaysOnTop: vi.fn(() => true),
      isDestroyed: vi.fn(() => destroyed),
      moveTop: vi.fn(),
      on: vi.fn((event: string, listener: () => void) => {
        if (event === "closed") closedListener = listener;
      }),
      setAlwaysOnTop: vi.fn(),
      setBounds: vi.fn((next: typeof bounds) => {
        const prev = { ...bounds };
        const originShrink =
          (next.x !== prev.x && next.width < prev.width) ||
          (next.y !== prev.y && next.height < prev.height);
        // Only visible on-screen windows can flash on macOS WindowServer.
        if (process.platform === "darwin" && shown && originShrink && committedOpacity > 0) {
          flashViolations.push({
            from: prev,
            to: { ...next },
            pendingOpacity,
            committedOpacity
          });
        }
        bounds = { ...next };
      }),
      setContentProtection: vi.fn(),
      setHasShadow: vi.fn(),
      setContentSize: vi.fn((width: number, height: number) => {
        bounds = { ...bounds, width, height };
      }),
      setIgnoreMouseEvents: vi.fn(),
      setOpacity: vi.fn((value: number) => {
        pendingOpacity = value;
      }),
      setPosition: vi.fn((x: number, y: number) => {
        bounds = { ...bounds, x, y };
      }),
      showInactive: vi.fn(() => {
        shown = true;
        committedOpacity = pendingOpacity;
      }),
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
    flashViolations,
    ipcHandlers,
    ipcMain: {
      on: vi.fn((channel: string, handler: (event: { sender: unknown }, payload?: unknown) => void) => {
        ipcHandlers.set(channel, handler);
      }),
      removeAllListeners: vi.fn((channel: string) => {
        ipcHandlers.delete(channel);
      })
    },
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
    globalShortcut: {
      isRegistered: vi.fn(() => false),
      register: vi.fn(() => true),
      unregister: vi.fn()
    },
    ipcMain: mocks.ipcMain,
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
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
  windowPlacementIsOurs: () => true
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
  dockResizeNeedsOpacityShield,
  floatOverDockWindowBounds,
  getFloatOverState,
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

function postLayout(payload: {
  width: number;
  height: number;
  mode: "toast" | "dock";
  stackTop?: number;
  stackHeight?: number;
}): void {
  const handler = mocks.ipcHandlers.get(RESIZE_CHANNEL);
  if (handler === undefined) throw new Error("resize channel is not wired");
  handler({ sender: win().webContents }, payload);
}

function sendAck(token: number, sender: unknown = win().webContents): void {
  const handler = mocks.ipcHandlers.get(RESIZE_ACK_CHANNEL);
  if (handler === undefined) return;
  handler({ sender }, { token });
}

function drag(phase: "start" | "move" | "end"): void {
  const handler = mocks.ipcHandlers.get(DRAG_CHANNEL);
  if (handler === undefined) throw new Error("dock drag channel is not wired");
  handler({ sender: win().webContents }, { phase });
}

function showDockOnRight(): MockWindow {
  setFloatOverState({ kind: "show-loaded", captureId: "cap_1" });
  const window = win();
  mocks.ipcHandlers.get(REQUEST_CHANNEL)?.({ sender: window.webContents });
  postLayout({ width: 392, height: 480, mode: "toast" });
  window.flushWindowServer();
  expect(tuckFloatOver()).toEqual({ docked: true });
  // Ensure right side in case a prior test left it on the left.
  setFloatOverState({ kind: "tucked", side: "right" });
  window.flushWindowServer();
  postLayout({ width: 18, height: 174, mode: "dock" });
  window.flushWindowServer();
  return window;
}

function drainDockShield(window: MockWindow): void {
  for (let i = 0; i < 6; i += 1) {
    window.flushWindowServer();
    const next = window.syncQueue.shift();
    if (next !== undefined) {
      sendAck(next.token);
      window.flushWindowServer();
    } else {
      vi.advanceTimersByTime(150);
      window.flushWindowServer();
    }
  }
}

const originalPlatform = process.platform;

describe("float-over dock shrink opacity shield (model)", () => {
  beforeAll(() => {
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
    mocks.flashViolations.length = 0;
    mocks.cursor.x = 1400;
    mocks.cursor.y = 400;
  });

  afterEach(() => {
    disposeFloatOver();
    setRecordingState({ phase: "idle" });
    setFloatOverRecentSidebarVisible(true);
    vi.useRealTimers();
  });

  it("regression: right-edge 84→18 collapse commits opacity=0 to WindowServer before setBounds", () => {
    const window = showDockOnRight();
    // Hover widens 18 → 84.
    postLayout({ width: 84, height: 174, mode: "dock" });
    window.flushWindowServer();
    expect(window.getBounds()).toEqual({ x: 1356, y: 288, width: 84, height: 174 });

    // Collapse 84 → 18: must hide first, never setBounds while committedOpacity > 0.
    postLayout({ width: 18, height: 174, mode: "dock" });
    expect(mocks.flashViolations).toEqual([]);
    expect(window.getPendingOpacity()).toBe(0);

    // Pre-resize frame barrier commits alpha=0 to WindowServer, then runs setBounds.
    const pre = window.syncQueue.shift();
    expect(pre).toBeDefined();
    expect(pre!.frames).toBeGreaterThanOrEqual(1);
    window.flushWindowServer();
    sendAck(pre!.token);
    expect(mocks.flashViolations).toEqual([]);
    expect(window.getBounds()).toEqual({ x: 1422, y: 288, width: 18, height: 174 });
    // Still hidden until the renderer paints the 18px viewport.
    expect(window.getPendingOpacity()).toBe(0);

    // Post-resize frame barrier restores opacity=1.
    const post = window.syncQueue.shift();
    expect(post).toBeDefined();
    expect(post!.frames).toBeGreaterThanOrEqual(2);
    window.flushWindowServer();
    sendAck(post!.token);
    expect(window.getPendingOpacity()).toBe(1);
    expect(mocks.flashViolations).toEqual([]);
  });

  it("regression: right-edge 408→84 peek close commits opacity=0 before setBounds", () => {
    const window = showDockOnRight();
    postLayout({ width: 84, height: 174, mode: "dock" });
    window.flushWindowServer();
    postLayout({ width: 408, height: 300, mode: "dock", stackTop: 60, stackHeight: 174 });
    window.flushWindowServer();
    expect(window.getBounds().width).toBe(408);

    postLayout({ width: 84, height: 174, mode: "dock" });
    expect(mocks.flashViolations).toEqual([]);
    drainDockShield(window);
    expect(mocks.flashViolations).toEqual([]);
    expect(window.getBounds()).toEqual({ x: 1356, y: 288, width: 84, height: 174 });
    expect(window.getPendingOpacity()).toBe(1);
  });

  it("never flashes, strands opacity=0, or un-parks across random resize/ack/park sequences", () => {
    type DockLayoutPreset =
      | { kind: "sliver" }
      | { kind: "hover" }
      | { kind: "peek-flat" }
      | { kind: "peek-raised" };
    type Op =
      | { kind: "layout"; preset: DockLayoutPreset }
      | { kind: "ack-next" }
      | { kind: "ack-stale" }
      | { kind: "ack-foreign" }
      | { kind: "timeout" }
      | { kind: "flip-side"; side: "left" | "right" }
      | { kind: "drag-cycle" }
      | { kind: "park-and-restore"; via: "recording" | "sidebar" | "toast" }
      | { kind: "reload" };

    const layoutPresetArb: fc.Arbitrary<DockLayoutPreset> = fc.constantFrom(
      { kind: "sliver" },
      { kind: "hover" },
      { kind: "peek-flat" },
      { kind: "peek-raised" }
    );
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      { weight: 5, arbitrary: layoutPresetArb.map((preset): Op => ({ kind: "layout", preset })) },
      { weight: 4, arbitrary: fc.constant<Op>({ kind: "ack-next" }) },
      { weight: 1, arbitrary: fc.constant<Op>({ kind: "ack-stale" }) },
      { weight: 1, arbitrary: fc.constant<Op>({ kind: "ack-foreign" }) },
      { weight: 2, arbitrary: fc.constant<Op>({ kind: "timeout" }) },
      { weight: 1, arbitrary: fc.constantFrom<"left" | "right">("left", "right").map((side): Op => ({ kind: "flip-side", side })) },
      { weight: 1, arbitrary: fc.constant<Op>({ kind: "drag-cycle" }) },
      { weight: 2, arbitrary: fc.constantFrom<"recording" | "sidebar" | "toast">("recording", "sidebar", "toast").map((via): Op => ({ kind: "park-and-restore", via })) },
      { weight: 1, arbitrary: fc.constant<Op>({ kind: "reload" }) }
    );

    const payloadFor = (preset: DockLayoutPreset) => {
      switch (preset.kind) {
        case "sliver":
          return { width: 18, height: 174, mode: "dock" as const };
        case "hover":
          return { width: 84, height: 174, mode: "dock" as const };
        case "peek-flat":
          return { width: 408, height: 262, mode: "dock" as const, stackTop: 0, stackHeight: 174 };
        case "peek-raised":
          return { width: 408, height: 300, mode: "dock" as const, stackTop: 60, stackHeight: 174 };
      }
    };

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
        disposeFloatOver();
        setRecordingState({ phase: "idle" });
        setFloatOverRecentSidebarVisible(true);
        mocks.windows.length = 0;
        mocks.flashViolations.length = 0;

        const window = showDockOnRight();
        let side: "left" | "right" = "right";
        let latestPreset: DockLayoutPreset | null = { kind: "sliver" };
        let lastToken = 0;

        for (const op of ops) {
          switch (op.kind) {
            case "layout": {
              latestPreset = op.preset;
              postLayout(payloadFor(op.preset));
              break;
            }
            case "ack-next": {
              window.flushWindowServer();
              const req = window.syncQueue.shift();
              if (req !== undefined) {
                lastToken = req.token;
                sendAck(req.token);
              }
              break;
            }
            case "ack-stale": {
              window.flushWindowServer();
              sendAck(lastToken > 0 ? lastToken - 1 : 999_999);
              break;
            }
            case "ack-foreign": {
              window.flushWindowServer();
              const req = window.syncQueue[0];
              if (req !== undefined) sendAck(req.token, {});
              break;
            }
            case "timeout": {
              window.flushWindowServer();
              vi.advanceTimersByTime(150);
              break;
            }
            case "flip-side": {
              side = op.side;
              setFloatOverState({ kind: "tucked", side });
              latestPreset = { kind: "sliver" };
              postLayout(payloadFor(latestPreset));
              break;
            }
            case "drag-cycle": {
              drag("start");
              drag("end");
              break;
            }
            case "park-and-restore": {
              // Capture any outstanding sync token to try firing it while parked.
              const orphan = window.syncQueue.shift();
              window.setOpacity.mockClear();
              window.setBounds.mockClear();
              if (op.via === "recording") {
                setRecordingState({
                  phase: "preflight",
                  sessionId: "rec_m",
                  displayId: 1,
                  rect: { x: 0, y: 0, w: 800, h: 600 }
                });
              } else if (op.via === "sidebar") {
                setFloatOverRecentSidebarVisible(false);
              } else {
                setFloatOverState({ kind: "show-loaded", captureId: "cap_m" });
              }
              window.flushWindowServer();
              const opacityCallsAfterPark = window.setOpacity.mock.calls.length;
              const boundsCallsAfterPark = window.setBounds.mock.calls.length;
              // I3: stale ack and timeout must NEVER un-park or move a parked window.
              if (orphan !== undefined) sendAck(orphan.token);
              vi.advanceTimersByTime(200);
              expect(window.setOpacity.mock.calls.length).toBe(opacityCallsAfterPark);
              expect(window.setBounds.mock.calls.length).toBe(boundsCallsAfterPark);
              expect(window.getPendingOpacity()).toBe(0);

              // Restore back to dock.
              if (op.via === "recording") {
                setRecordingState({ phase: "idle" });
              } else if (op.via === "sidebar") {
                setFloatOverRecentSidebarVisible(true);
              } else {
                postLayout({ width: 392, height: 480, mode: "toast" });
                window.flushWindowServer();
                tuckFloatOver();
              }
              window.flushWindowServer();
              latestPreset = { kind: "sliver" };
              postLayout(payloadFor(latestPreset));
              window.flushWindowServer();
              break;
            }
            case "reload": {
              window.triggerReload();
              window.flushWindowServer();
              // A reloading document drops its prior pending resize; main
              // must immediately restore visibility rather than stranding
              // the window at opacity=0.
              expect(window.getPendingOpacity()).toBe(1);
              latestPreset = null;
              break;
            }
          }
          // I1: Zero WindowServer flashes at any point in the sequence.
          expect(mocks.flashViolations).toEqual([]);
        }

        // I2: After draining pending barriers, the tucked dock is visible and
        // matches the latest requested geometry.
        drainDockShield(window);
        expect(mocks.flashViolations).toEqual([]);
        expect(getFloatOverState()).toEqual({ kind: "tucked" });
        expect(window.getPendingOpacity()).toBe(1);
        if (latestPreset !== null) {
          const p = payloadFor(latestPreset);
          const stack =
            p.stackTop !== undefined && p.stackHeight !== undefined && (p.stackTop !== 0 || p.stackHeight !== p.height)
              ? { top: p.stackTop, height: p.stackHeight }
              : null;
          expect(window.getBounds()).toEqual(
            floatOverDockWindowBounds(WORK_AREA, { side, topFraction: 0.3 }, p.width, p.height, stack)
          );
        }
      }),
      { numRuns: 150 }
    );
  });

  it("never calls setOpacity during visible dock resizes on Windows or Linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      Object.defineProperty(process, "platform", { value: platform });
      try {
        disposeFloatOver();
        mocks.windows.length = 0;
        const window = showDockOnRight();
        window.setOpacity.mockClear();

        postLayout({ width: 84, height: 174, mode: "dock" });
        postLayout({ width: 18, height: 174, mode: "dock" });
        postLayout({ width: 408, height: 300, mode: "dock", stackTop: 60, stackHeight: 174 });
        postLayout({ width: 84, height: 174, mode: "dock" });

        expect(window.setOpacity).not.toHaveBeenCalled();
        expect(window.syncQueue).toEqual([]);
        expect(window.getBounds()).toEqual({ x: 1356, y: 288, width: 84, height: 174 });
      } finally {
        Object.defineProperty(process, "platform", { value: "darwin" });
      }
    }
  });

  it("dockResizeNeedsOpacityShield matches origin-moving shrinks on darwin only", () => {
    const rectArb = fc.record({
      x: fc.integer({ min: 0, max: 2000 }),
      y: fc.integer({ min: 0, max: 1200 }),
      width: fc.integer({ min: 18, max: 500 }),
      height: fc.integer({ min: 54, max: 600 })
    });
    fc.assert(
      fc.property(
        rectArb,
        rectArb,
        fc.constantFrom<NodeJS.Platform>("darwin", "win32", "linux"),
        (from, to, platform) => {
          const expected =
            platform === "darwin" &&
            ((to.x !== from.x && to.width < from.width) ||
              (to.y !== from.y && to.height < from.height));
          expect(dockResizeNeedsOpacityShield(from, to, platform)).toBe(expected);
        }
      ),
      { numRuns: 300 }
    );
  });
});
