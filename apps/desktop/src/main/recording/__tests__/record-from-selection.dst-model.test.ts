// Deterministic simulation, model-based, and scaling-audit tests for the
// recording/burst startup focus, lead-in window-raising, and dock-hold seams.
//
// Exercises the REAL production modules together in one process:
//   - `startRecordingFromSelection` (record-from-selection.ts)
//   - `applyRecordingStateToController` / `setLeadInRaisedWindows` /
//     `disposeRecordingController` (recording-controller.ts)
//   - `selectOurWindowsToRaise` / `resolveRecordingFocusReturnPid` (source-app.ts)
//   - `appWindowsMatchingSnapshot` (rect-overlap.ts)
//
// Invariants checked:
//   1. DST (concurrent/overlapping starts + async scheduler):
//      - A superseded invocation never raises stale windows, schedules
//        re-raise timers under a newer generation, clobbers
//        `leadInRaisedWindows`, dispatches `recording:start`, or releases
//        the newer invocation's float-over dock hold.
//      - Every invocation still tears down its own selector and snapshots.
//   2. DST (post-burst focus return vs session end/cancel):
//      - Re-asserting target-app focus after burst `recording:start` never
//        fires if the burst already stopped, cancelled, failed, or was
//        superseded before/during the handoff.
//   3. DST (failed/throwing start vs subsequent take):
//      - A failed or throwing `recording:start` never leaks
//        `leadInRaisedWindows` into a subsequent headless/MCP/retry take.
//      - Fault injection: `activateApp` rejecting inside a lead-in re-raise
//        timer produces no unhandled rejection.
//   4. MBT (oracle + `fc.commands`):
//      - `selectOurWindowsToRaise` and `resolveRecordingFocusReturnPid`
//        agree with an independent oracle across multi-Space, multi-PID,
//        partial-occlusion (tray trigger with `previousAppPid === null`),
//        stale-snap, and vanished-window stacks.
//      - `recording-controller` only calls `moveTop()` on approved live,
//        visible, non-HUD windows during lead-in phases and clears them on
//        leaving lead-in (`recording`, `stopping`, `processing`, `failed`,
//        `idle`, `ready`, dispose).
//   5. Scaling audit (`n`, `2n`, `4n` work counter probe):
//      - `appWindowsMatchingSnapshot` bounds-fallback matching scales
//        linearly `O(N + M)` rather than quadratically `O(N * M)`.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { BrowserWindow, Display } from "electron";
import type { RecordingOutput, RecordingState } from "@pwrsnap/shared";
import type { WindowInfo } from "../../capture/window-list";

const DISPLAY: Display = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 25, width: 1512, height: 957 },
  scaleFactor: 2
} as unknown as Display;

type FakeWindow = BrowserWindow & {
  id: number;
  visible: boolean;
  destroyed: boolean;
  minimized: boolean;
  focused: boolean;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  focus: ReturnType<typeof vi.fn>;
  moveTop: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  boundsReads: number;
};

function makeFakeWindow(opts: {
  id: number;
  cgWindowId?: number;
  bounds: { x: number; y: number; width: number; height: number };
  title: string;
  focused?: boolean;
  visible?: boolean;
  countBoundsReads?: boolean;
}): FakeWindow {
  const state = {
    visible: opts.visible ?? true,
    destroyed: false,
    minimized: false,
    focused: opts.focused ?? false,
    boundsReads: 0
  };
  const trackedBounds = opts.countBoundsReads
    ? {
        get x() {
          state.boundsReads += 1;
          return opts.bounds.x;
        },
        get y() {
          return opts.bounds.y;
        },
        get width() {
          return opts.bounds.width;
        },
        get height() {
          return opts.bounds.height;
        }
      }
    : { ...opts.bounds };

  const win = {
    id: opts.id,
    get visible() {
      return state.visible;
    },
    set visible(v: boolean) {
      state.visible = v;
    },
    get destroyed() {
      return state.destroyed;
    },
    set destroyed(v: boolean) {
      state.destroyed = v;
    },
    get minimized() {
      return state.minimized;
    },
    set minimized(v: boolean) {
      state.minimized = v;
    },
    get focused() {
      return state.focused;
    },
    set focused(v: boolean) {
      state.focused = v;
    },
    get boundsReads() {
      return state.boundsReads;
    },
    title: opts.title,
    bounds: opts.bounds,
    isDestroyed: () => state.destroyed,
    isVisible: () => !state.destroyed && state.visible,
    isMinimized: () => state.minimized,
    isFocused: () => !state.destroyed && state.focused,
    getBounds: () => trackedBounds,
    getTitle: () => opts.title,
    getMediaSourceId:
      opts.cgWindowId === undefined ? undefined : () => `window:${opts.cgWindowId}:0`,
    focus: vi.fn(() => {
      if (!state.destroyed) state.focused = true;
    }),
    moveTop: vi.fn(),
    show: vi.fn(() => {
      state.visible = true;
    }),
    showInactive: vi.fn(() => {
      state.visible = true;
    }),
    restore: vi.fn(() => {
      state.minimized = false;
    }),
    hide: vi.fn(() => {
      state.visible = false;
    }),
    destroy: vi.fn(() => {
      state.destroyed = true;
      state.visible = false;
      state.focused = false;
    }),
    setBounds: vi.fn(),
    setContentSize: vi.fn(),
    setMinimumSize: vi.fn(),
    setPosition: vi.fn(),
    setFocusable: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    getContentSize: () => [280, 60] as [number, number],
    getSize: () => [280, 60] as [number, number],
    on: vi.fn(),
    once: vi.fn(),
    webContents: {
      isDestroyed: () => state.destroyed,
      send: vi.fn(),
      on: vi.fn(),
      once: vi.fn()
    }
  };
  return win as unknown as FakeWindow;
}

const mocks = vi.hoisted(() => {
  const allWindows: FakeWindow[] = [];
  return {
    allWindows,
    libraryWindow: null as FakeWindow | null,
    hudWindow: null as FakeWindow | null,
    recordingState: { phase: "idle" } as RecordingState,
    activateApp: vi.fn<(_pid: number) => Promise<void>>(async () => undefined),
    releaseFocusSinkKey: vi.fn(),
    setFloatOverState: vi.fn(),
    releaseFloatOverDock: vi.fn(),
    hideSelector: vi.fn(),
    releaseSnapshot: vi.fn(async () => undefined),
    reclaimDock: vi.fn(),
    scheduleDockReclaim: vi.fn(),
    showMessageBox: vi.fn(async () => ({ response: 1 })),
    attachTrustedWindowIdentity: vi.fn(),
    dispatch: vi.fn(async (_channel: string, _payload?: unknown) => ({
      ok: true as const,
      value: { sessionId: "session-1" }
    }))
  };
});

vi.mock("electron", () => ({
  app: { dock: { isVisible: () => true } },
  BrowserWindow: {
    getAllWindows: () => mocks.allWindows,
    getFocusedWindow: () =>
      mocks.allWindows.find((w) => !w.isDestroyed() && w.isFocused()) ?? null
  },
  dialog: { showMessageBox: mocks.showMessageBox },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  screen: {
    getAllDisplays: () => [DISPLAY],
    getPrimaryDisplay: () => DISPLAY
  }
}));

vi.mock("../../command-bus", () => ({ bus: { dispatch: mocks.dispatch } }));
vi.mock("../../float-over", () => ({
  setFloatOverState: mocks.setFloatOverState,
  releaseFloatOverDock: mocks.releaseFloatOverDock
}));
vi.mock("../../focus-sink", () => ({
  releaseFocusSinkKey: mocks.releaseFocusSinkKey
}));
vi.mock("../../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  })
}));
vi.mock("../../capture/region-selector", () => ({
  hideSelector: mocks.hideSelector
}));
vi.mock("../../capture/screen-snapshot", () => ({
  releaseSnapshot: mocks.releaseSnapshot
}));
vi.mock("../../capture/window-list", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../capture/window-list")>();
  return {
    ...actual,
    activateApp: mocks.activateApp,
    selfPidSet: () => new Set<number>([process.pid])
  };
});
vi.mock("../../window", () => ({
  findMainLibraryWindow: () => mocks.libraryWindow,
  reclaimDockIconIfLibraryAlive: mocks.reclaimDock,
  scheduleDockReclaim: mocks.scheduleDockReclaim,
  createRecordingControllerWindow: () => {
    const hud = makeFakeWindow({
      id: 999,
      cgWindowId: 99999,
      bounds: { x: 0, y: 0, width: 280, height: 60 },
      title: "PwrSnap Recording Controller",
      visible: false
    });
    mocks.hudWindow = hud;
    mocks.allWindows.push(hud);
    return hud;
  },
  loadRecordingControllerRenderer: vi.fn()
}));
vi.mock("../../hotkeys/hotkey-recorder-suspension-instance", () => ({
  hotkeyRecorderSuspension: { registerParticipant: vi.fn() }
}));
vi.mock("../recording-state", () => ({
  getRecordingState: () => mocks.recordingState,
  subscribeToRecordingState: vi.fn(() => vi.fn())
}));
vi.mock("../recording-service", () => ({
  attachTrustedRecordingWindowIdentity: mocks.attachTrustedWindowIdentity
}));

const originalPlatform = process.platform;

function makeWindowInfo(opts: {
  windowId: number;
  pid: number;
  bounds: { x: number; y: number; width: number; height: number };
  appName?: string;
  layer?: number;
}): WindowInfo {
  return {
    windowId: opts.windowId,
    pid: opts.pid,
    bundleId: opts.pid === process.pid ? "com.pwrdrvr.pwrsnap" : `com.example.app${opts.pid}`,
    appName: opts.appName ?? (opts.pid === process.pid ? "PwrSnap" : `App-${opts.pid}`),
    title: opts.appName ?? `Window-${opts.windowId}`,
    bounds: opts.bounds,
    layer: opts.layer ?? 0,
    alpha: 1,
    isFrontmostInApp: true
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  mocks.allWindows.length = 0;
  mocks.libraryWindow = null;
  mocks.hudWindow = null;
  mocks.recordingState = { phase: "idle" };
  mocks.activateApp.mockReset();
  mocks.activateApp.mockResolvedValue(undefined);
  mocks.releaseFocusSinkKey.mockClear();
  mocks.setFloatOverState.mockClear();
  mocks.releaseFloatOverDock.mockClear();
  mocks.hideSelector.mockClear();
  mocks.releaseSnapshot.mockClear();
  mocks.reclaimDock.mockClear();
  mocks.scheduleDockReclaim.mockClear();
  mocks.showMessageBox.mockClear();
  mocks.attachTrustedWindowIdentity.mockClear();
  mocks.dispatch.mockReset();
  mocks.dispatch.mockResolvedValue({ ok: true as const, value: { sessionId: "session-1" } });
});

afterEach(async () => {
  const { disposeRecordingController } = await import("../recording-controller");
  disposeRecordingController();
  vi.useRealTimers();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("DST: overlapping startRecordingFromSelection and async completion interleavings", () => {
  test("superseded Take 1 awaiting activateApp(process.pid) cannot focus Library, hijack Take 2's generation timers, or release Take 2's dock hold", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      title: "PwrSnap"
    });
    mocks.libraryWindow = library;
    mocks.allWindows.push(library);

    const libraryInfo = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "PwrSnap"
    });
    const dormerInfo = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      appName: "Dormer",
      layer: 25
    });

    const take1Activate = deferred<void>();
    const take2Activate = deferred<void>();
    mocks.activateApp.mockImplementation((pid: number) => {
      if (pid === process.pid) return take1Activate.promise;
      return take2Activate.promise;
    });

    const dispatchCalls: Array<{ output?: string }> = [];
    mocks.dispatch.mockImplementation(async (_channel: string, payload?: unknown) => {
      const p = payload as { output?: string };
      dispatchCalls.push(p);
      const preflight: RecordingState = {
        phase: "preflight",
        sessionId: "take-2-session",
        rect,
        displayId: DISPLAY.id
      };
      mocks.recordingState = preflight;
      applyRecordingStateToController(preflight);
      const countdown: RecordingState = {
        phase: "countdown",
        sessionId: "take-2-session",
        secondsRemaining: 3,
        rect,
        displayId: DISPLAY.id
      };
      mocks.recordingState = countdown;
      applyRecordingStateToController(countdown);
      return { ok: true as const, value: { sessionId: "take-2-session" } };
    });

    // Take 1 starts targeting PwrSnap Library, finishes its 50ms flush, and
    // blocks inside `await activateApp(process.pid)`.
    const take1 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 101,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-take-1",
        windowListSnapshot: [libraryInfo],
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.activateApp).toHaveBeenCalledWith(process.pid);

    // Take 2 starts for Dormer BEFORE Take 1's `activateApp(process.pid)` resolves!
    const take2 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 102,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-take-2",
        windowListSnapshot: [dormerInfo],
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "burst"
    );

    // Take 1's slow `activateApp(process.pid)` now resolves while Take 2 is
    // still inside its 50ms compositor flush (holding the float-over dock!).
    mocks.activateApp.mockClear();
    take1Activate.resolve();
    await take1;

    // Invariant 1: Take 1 MUST NOT have focused/raised Library, dispatched
    // recording:start, or prematurely released Take 2's float-over dock hold!
    expect(library.focus).not.toHaveBeenCalled();
    expect(library.moveTop).not.toHaveBeenCalled();
    expect(dispatchCalls).toHaveLength(0);
    expect(mocks.releaseFloatOverDock).not.toHaveBeenCalled();
    expect(mocks.hideSelector).toHaveBeenCalledWith(101);
    expect(mocks.releaseSnapshot).toHaveBeenCalledWith("snap-take-1");

    // Now let Take 2 complete and advance past the entire 1000ms lead-in
    // re-raise window. If Take 1 mistakenly scheduled lead-in timers under
    // Take 2's generation, they would fire now and raise Library over Dormer!
    await vi.advanceTimersByTimeAsync(50);
    take2Activate.resolve();
    await take2;
    await vi.advanceTimersByTimeAsync(1100);

    expect(mocks.activateApp).not.toHaveBeenCalledWith(process.pid);
    expect(mocks.activateApp).toHaveBeenCalledWith(dormerInfo.pid);
    expect(library.focus).not.toHaveBeenCalled();
    expect(library.moveTop).not.toHaveBeenCalled();
    expect(dispatchCalls).toHaveLength(1);
    expect(mocks.releaseFloatOverDock).toHaveBeenCalledTimes(1);
  });

  test("post-burst focus restoration never steals focus after the burst already stopped, cancelled, or failed", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");

    const rect = { x: 0, y: 0, w: 1512, h: 982 };
    const dormerInfo = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      appName: "Dormer",
      layer: 25
    });

    for (const endPhase of ["ready", "idle", "stopping", "failed"] as const) {
      mocks.activateApp.mockClear();
      mocks.releaseFocusSinkKey.mockClear();
      mocks.recordingState = { phase: "idle" };

      mocks.dispatch.mockImplementationOnce(async () => {
        // Burst started and already ended (e.g. short limit / cancel / stop ->
        // Burst Review opened) by the time `recording:start` returns.
        if (endPhase === "ready") {
          mocks.recordingState = { phase: "ready", sessionId: "burst-1", captureId: "cap-1" };
        } else if (endPhase === "idle") {
          mocks.recordingState = { phase: "idle" };
        } else if (endPhase === "stopping") {
          mocks.recordingState = { phase: "stopping", sessionId: "burst-1" };
        } else {
          mocks.recordingState = {
            phase: "failed",
            sessionId: "burst-1",
            code: "recorder_spawn_failed",
            canRetry: false,
            displayId: DISPLAY.id
          };
        }
        return { ok: true as const, value: { sessionId: "burst-1" } };
      });

      const run = startRecordingFromSelection(
        {
          ok: true,
          selectorInvocationId: 20,
          rect,
          displayId: DISPLAY.id,
          screenSnapshotId: `snap-${endPhase}`,
          windowListSnapshot: [dormerInfo],
          previousAppPid: null
        },
        { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
        "burst"
      );
      await vi.advanceTimersByTimeAsync(50);
      await run;

      // Commit-time focus restore ran once after teardown, but the post-start
      // re-assertion MUST NOT fire because the burst is no longer active!
      expect(mocks.activateApp).toHaveBeenCalledTimes(1);
      expect(mocks.releaseFocusSinkKey).toHaveBeenCalledTimes(1);
    }
  });

  test("failed preflight on a PwrSnap-window selection never leaks leadInRaisedWindows into a later headless take", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      title: "PwrSnap"
    });
    mocks.libraryWindow = library;
    mocks.allWindows.push(library);

    const libraryInfo = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "PwrSnap"
    });

    // Take 1 fails preflight (e.g., microphone permission denied) without ever
    // entering the recording state machine (state stays `idle`).
    mocks.dispatch.mockResolvedValueOnce({
      ok: false as const,
      error: {
        kind: "permission",
        code: "microphone_not_granted",
        message: "Microphone permission required"
      }
    } as never);

    const run = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 30,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-perm-fail",
        windowListSnapshot: [libraryInfo],
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: true, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    await run;

    library.moveTop.mockClear();
    library.focus.mockClear();
    library.focused = false;
    mocks.activateApp.mockClear();

    // Later, an unrelated headless/MCP take starts on another Space within
    // the 1000ms lead-in re-raise window. Neither `leadInRaisedWindows` nor
    // leaked `scheduleLeadInReraise` timers may raise or focus Library.
    const preflight: RecordingState = {
      phase: "preflight",
      sessionId: "mcp-take-2",
      rect,
      displayId: DISPLAY.id
    };
    mocks.recordingState = preflight;
    applyRecordingStateToController(preflight);
    await vi.advanceTimersByTimeAsync(1100);

    expect(library.moveTop).not.toHaveBeenCalled();
    expect(library.focus).not.toHaveBeenCalled();
    expect(mocks.activateApp).not.toHaveBeenCalled();
  });

  test("already_recording rejection preserves the active take's leadInRaisedWindows and cancels colliding lead-in timers", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const {
      applyRecordingStateToController,
      setLeadInRaisedWindows
    } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const activeWin = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      title: "PwrSnap Active"
    });
    const collidingWin = makeFakeWindow({
      id: 2,
      cgWindowId: 102,
      bounds: { x: 20, y: 20, width: 1000, height: 700 },
      title: "PwrSnap Colliding"
    });
    mocks.libraryWindow = activeWin;
    mocks.allWindows.push(activeWin, collidingWin);

    // An existing take is already in countdown with `activeWin` approved.
    setLeadInRaisedWindows([activeWin]);
    const activeCountdown: RecordingState = {
      phase: "countdown",
      sessionId: "active-session",
      secondsRemaining: 2,
      rect,
      displayId: DISPLAY.id
    };
    mocks.recordingState = activeCountdown;

    const collidingInfo = makeWindowInfo({
      windowId: 102,
      pid: process.pid,
      bounds: { x: 20, y: 20, width: 1000, height: 700 },
      appName: "PwrSnap Colliding"
    });

    mocks.dispatch.mockResolvedValueOnce({
      ok: false as const,
      error: {
        kind: "state",
        code: "already_recording",
        message: "A recording is already in progress"
      }
    } as never);

    const run = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 35,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-already-recording",
        windowListSnapshot: [collidingInfo],
        snappedWindowId: 102,
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    await run;

    activeWin.moveTop.mockClear();
    collidingWin.moveTop.mockClear();
    collidingWin.focus.mockClear();
    collidingWin.focused = false;
    mocks.activateApp.mockClear();

    // Active take's next countdown tick MUST still raise `activeWin` (not
    // wiped by `finally` or overwritten with `collidingWin`), and advancing
    // past 1000ms must not let colliding timers raise `collidingWin`.
    const nextTick: RecordingState = {
      phase: "countdown",
      sessionId: "active-session",
      secondsRemaining: 1,
      rect,
      displayId: DISPLAY.id
    };
    mocks.recordingState = nextTick;
    applyRecordingStateToController(nextTick);
    await vi.advanceTimersByTimeAsync(1100);

    expect(activeWin.moveTop).toHaveBeenCalledTimes(1);
    expect(collidingWin.moveTop).not.toHaveBeenCalled();
    expect(collidingWin.focus).not.toHaveBeenCalled();
    expect(mocks.activateApp).not.toHaveBeenCalled();
  });

  test("superseded recording:start failure never opens a modal dialog over a newer take or attaches stale provenance", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const dormer1 = makeWindowInfo({
      windowId: 501,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "Dormer-1"
    });
    const dormer2 = makeWindowInfo({
      windowId: 502,
      pid: 9002,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "Dormer-2"
    });

    const take1Dispatch = deferred<{
      ok: false;
      error: { kind: "permission"; code: string; message: string };
    }>();

    let call = 0;
    mocks.dispatch.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return (await take1Dispatch.promise) as never;
      }
      // Take 2 enters a new failed state with its own sessionId.
      mocks.recordingState = {
        phase: "failed",
        sessionId: "take-2-failed",
        code: "recorder_spawn_failed",
        canRetry: true,
        displayId: DISPLAY.id
      };
      return {
        ok: false as const,
        error: {
          kind: "capture",
          code: "recorder_spawn_failed",
          message: "Recorder failed"
        }
      } as never;
    });

    // Take 1 reaches `bus.dispatch("recording:start")` and awaits.
    const take1 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 40,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-superseded-1",
        windowListSnapshot: [dormer1],
        snappedWindowId: 501,
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: true, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);

    // Take 2 supersedes Take 1 and fails with sessionId "take-2-failed".
    const take2 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 41,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-superseded-2",
        windowListSnapshot: [dormer2],
        snappedWindowId: 502,
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    await take2;
    expect(mocks.attachTrustedWindowIdentity).toHaveBeenCalledWith("take-2-failed", {
      windowId: 502,
      pid: 9002
    });
    mocks.attachTrustedWindowIdentity.mockClear();
    mocks.showMessageBox.mockClear();

    // Now Take 1's stale dispatch finally fails while Take 2 is active/failed.
    // Case A: Take 2 is in `failed` -> Take 1 MUST NOT overwrite Take 2's
    // trusted window identity with windowId 501.
    take1Dispatch.resolve({
      ok: false,
      error: {
        kind: "permission",
        code: "microphone_not_granted",
        message: "Microphone permission required"
      }
    });
    await take1;

    expect(mocks.attachTrustedWindowIdentity).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();

    // Case B: Take 2 is actively `recording` when Take 1's stale preflight
    // fails -> Take 1 MUST NOT open a modal error dialog over Take 2!
    const take1bDispatch = deferred<{
      ok: false;
      error: { kind: "permission"; code: string; message: string };
    }>();
    let callB = 0;
    mocks.recordingState = { phase: "idle" };
    mocks.dispatch.mockImplementation(async () => {
      callB += 1;
      if (callB === 1) return (await take1bDispatch.promise) as never;
      mocks.recordingState = {
        phase: "recording",
        sessionId: "take-2b-recording",
        startedAt: "2026-12-28T00:00:00.000Z",
        rect,
        displayId: DISPLAY.id,
        capabilities: { systemAudio: false, microphone: false }
      };
      return { ok: true as const, value: { sessionId: "take-2b-recording" } };
    });

    const take1b = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 42,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-superseded-1b",
        windowListSnapshot: [dormer1],
        snappedWindowId: 501,
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: true, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);

    const take2b = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 43,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-superseded-2b",
        windowListSnapshot: [dormer2],
        snappedWindowId: 502,
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    await take2b;

    take1bDispatch.resolve({
      ok: false,
      error: {
        kind: "permission",
        code: "microphone_not_granted",
        message: "Microphone permission required"
      }
    });
    await take1b;

    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  test("DST fault injection: rejected activateApp inside lead-in re-raise produces no unhandled rejection", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      title: "PwrSnap"
    });
    mocks.libraryWindow = library;
    mocks.allWindows.push(library);
    const libraryInfo = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "PwrSnap"
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      mocks.recordingState = {
        phase: "countdown",
        sessionId: "s-fault",
        secondsRemaining: 3,
        rect,
        displayId: DISPLAY.id
      };
      const run = startRecordingFromSelection(
        {
          ok: true,
          selectorInvocationId: 31,
          rect,
          displayId: DISPLAY.id,
          screenSnapshotId: "snap-fault",
          windowListSnapshot: [libraryInfo],
          previousAppPid: null
        },
        { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
        "video"
      );
      await vi.advanceTimersByTimeAsync(50);
      await run;

      // Demote focus and inject an error on every subsequent activateApp.
      library.focused = false;
      mocks.activateApp.mockRejectedValue(new Error("helper crashed"));
      await vi.advanceTimersByTimeAsync(1100);
      await Promise.resolve();

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("DST randomized schedules: concurrent overlapping starts with scheduler-controlled completions preserve every focus and lifecycle invariant", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 1200, h: 800 };
    const libraryInfo = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "PwrSnap"
    });
    const dormerInfo = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      appName: "Dormer",
      layer: 25
    });

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<RecordingOutput>("video", "burst"),
        fc.constantFrom<RecordingOutput>("video", "burst"),
        fc.integer({ min: 0, max: 60 }),
        async (s, out1, out2, secondStartDelayMs) => {
          mocks.allWindows.length = 0;
          mocks.activateApp.mockReset();
          mocks.releaseFocusSinkKey.mockClear();
          mocks.releaseFloatOverDock.mockClear();
          mocks.hideSelector.mockClear();
          mocks.releaseSnapshot.mockClear();
          mocks.dispatch.mockReset();
          mocks.recordingState = { phase: "idle" };

          const library = makeFakeWindow({
            id: 1,
            cgWindowId: 101,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
            title: "PwrSnap"
          });
          mocks.libraryWindow = library;
          mocks.allWindows.push(library);

          let take2Started = false;
          const postTake2Events: string[] = [];

          mocks.activateApp.mockImplementation((pid: number) =>
            s.schedule(Promise.resolve(), `activate(${pid})`).then(() => {
              if (take2Started && pid === process.pid) {
                postTake2Events.push("stale-activate-self");
              }
            })
          );
          const origFocus = library.focus;
          library.focus = vi.fn(() => {
            if (take2Started) postTake2Events.push("stale-library-focus");
            origFocus();
          });
          const origMoveTop = library.moveTop;
          library.moveTop = vi.fn(() => {
            if (take2Started) postTake2Events.push("stale-library-moveTop");
            origMoveTop();
          });

          let seq = 0;
          mocks.dispatch.mockImplementation((_channel: string, _payload?: unknown) =>
            s.schedule(Promise.resolve(), `dispatch(${++seq})`).then(() => {
              const sid = `sess-${seq}`;
              const preflight: RecordingState = {
                phase: "preflight",
                sessionId: sid,
                rect,
                displayId: DISPLAY.id
              };
              mocks.recordingState = preflight;
              applyRecordingStateToController(preflight);
              const rec: RecordingState = {
                phase: "recording",
                sessionId: sid,
                startedAt: "2026-12-28T00:00:00.000Z",
                rect,
                displayId: DISPLAY.id,
                capabilities: { systemAudio: false, microphone: false }
              };
              mocks.recordingState = rec;
              applyRecordingStateToController(rec);
              return { ok: true as const, value: { sessionId: sid } };
            })
          );

          // Take 1 targets Library; Take 2 targets off-Space Dormer.
          const p1 = startRecordingFromSelection(
            {
              ok: true,
              selectorInvocationId: 1,
              rect,
              displayId: DISPLAY.id,
              screenSnapshotId: "snap-dst-1",
              windowListSnapshot: [libraryInfo],
              previousAppPid: null
            },
            { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
            out1
          );

          if (secondStartDelayMs > 0) {
            await vi.advanceTimersByTimeAsync(secondStartDelayMs);
          }

          take2Started = true;
          const p2 = startRecordingFromSelection(
            {
              ok: true,
              selectorInvocationId: 2,
              rect,
              displayId: DISPLAY.id,
              screenSnapshotId: "snap-dst-2",
              windowListSnapshot: [dormerInfo],
              previousAppPid: null
            },
            { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
            out2
          );

          // Drive virtual clock and scheduler interleavings to quiescence.
          for (let i = 0; i < 6; i += 1) {
            await vi.advanceTimersByTimeAsync(250);
            await s.waitAll();
          }
          await Promise.all([p1, p2]);

          // Once Take 2 (Dormer) began, Take 1 must NEVER focus or moveTop Library.
          expect(postTake2Events.filter((e) => e !== "stale-activate-self")).toEqual([]);
          // Both selections must always release their snapshots and hide their selectors.
          expect(mocks.releaseSnapshot).toHaveBeenCalledWith("snap-dst-1");
          expect(mocks.releaseSnapshot).toHaveBeenCalledWith("snap-dst-2");
          expect(mocks.hideSelector).toHaveBeenCalledWith(1);
          expect(mocks.hideSelector).toHaveBeenCalledWith(2);
          // Only the latest generation releases the float-over dock hold.
          expect(mocks.releaseFloatOverDock).toHaveBeenCalledTimes(1);
        }
      ),
      { numRuns: 40 }
    );
  });
});

describe("MBT: focus-return oracle and recording-controller lead-in state model", () => {
  test("property/oracle: when selectOurWindowsToRaise returns [] (e.g. Dormer partially occluding Library on tray trigger), resolveRecordingFocusReturnPid finds an active-Space non-PwrSnap PID and never an off-Space PID", async () => {
    const {
      resolveRecordingFocusReturnPid,
      selectOurWindowsToRaise
    } = await import("../../capture/source-app");
    const { rectIntersectsBounds } = await import("../../capture/rect-overlap");

    const ourPids = new Set<number>([process.pid]);

    await fc.assert(
      fc.property(
        fc.record({
          x: fc.integer({ min: 0, max: 600 }),
          y: fc.integer({ min: 0, max: 400 }),
          w: fc.integer({ min: 60, max: 800 }),
          h: fc.integer({ min: 60, max: 500 })
        }),
        fc.array(
          fc.record({
            windowId: fc.integer({ min: 1, max: 5000 }),
            isOurs: fc.boolean(),
            pidOffset: fc.integer({ min: 1, max: 8 }),
            x: fc.integer({ min: 0, max: 900 }),
            y: fc.integer({ min: 0, max: 600 }),
            width: fc.integer({ min: 60, max: 700 }),
            height: fc.integer({ min: 60, max: 500 })
          }),
          { minLength: 0, maxLength: 8 }
        ),
        fc.option(fc.integer({ min: 0, max: 12 }), { nil: null }),
        fc.option(fc.constantFrom("first", "last", "stale"), { nil: undefined }),
        (rect, rawStack, prevAppChoice, snapMode) => {
          // Deduplicate windowIds like real CGWindowList snapshots.
          const usedIds = new Set<number>();
          const snapshot: WindowInfo[] = [];
          for (const item of rawStack) {
            if (usedIds.has(item.windowId)) continue;
            usedIds.add(item.windowId);
            snapshot.push(
              makeWindowInfo({
                windowId: item.windowId,
                pid: item.isOurs ? process.pid : 9000 + item.pidOffset,
                bounds: {
                  x: item.x,
                  y: item.y,
                  width: item.width,
                  height: item.height
                }
              })
            );
          }

          const snappedWindowId =
            snapMode === "first"
              ? snapshot[0]?.windowId
              : snapMode === "last"
                ? snapshot[snapshot.length - 1]?.windowId
                : snapMode === "stale"
                  ? 999999
                  : undefined;

          const previousAppPid =
            prevAppChoice === null
              ? null
              : prevAppChoice === 0
                ? process.pid
                : 9000 + prevAppChoice; // 9009..9012 are guaranteed off-Space!

          const raised = selectOurWindowsToRaise(rect, snappedWindowId, snapshot, ourPids);
          const focusPid = resolveRecordingFocusReturnPid(
            rect,
            snappedWindowId,
            snapshot,
            previousAppPid,
            ourPids
          );

          // Invariant 1: focusPid is NEVER one of our own PIDs.
          if (focusPid !== null) {
            expect(ourPids.has(focusPid)).toBe(false);
            // Invariant 2: focusPid MUST belong to an active-Space window in snapshot
            // (never an off-Space app).
            expect(snapshot.some((w) => w.pid === focusPid)).toBe(true);
          }

          // Invariant 3: Whenever we do NOT raise our own windows, and we did not
          // explicitly snap to one of our own windows, if ANY non-PwrSnap window
          // intersects `rect` on the active Space, we MUST return an active-Space
          // non-PwrSnap PID even when `previousAppPid === null` (tray trigger)!
          const snappedInfo =
            snappedWindowId === undefined
              ? null
              : snapshot.find((w) => w.windowId === snappedWindowId) ?? null;
          const snappedToOurs = snappedInfo !== null && ourPids.has(snappedInfo.pid);
          const anyNonOursIntersects = snapshot.some(
            (w) => !ourPids.has(w.pid) && rectIntersectsBounds(rect, w.bounds)
          );
          if (raised.length === 0 && !snappedToOurs && anyNonOursIntersects) {
            expect(focusPid).not.toBeNull();
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  test("regression: Dormer partially occluding Library on a tray-triggered free-region returns Dormer's PID", async () => {
    const {
      resolveRecordingFocusReturnPid,
      selectOurWindowsToRaise
    } = await import("../../capture/source-app");

    const ourPids = new Set<number>([process.pid]);
    const dormer = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 450, height: 800 },
      appName: "Dormer"
    });
    const library = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      appName: "PwrSnap"
    });
    // Rect covers both Dormer and Library; center (550, 400) lands on Library.
    const rect = { x: 100, y: 100, w: 900, h: 600 };
    const snapshot = [dormer, library];

    expect(selectOurWindowsToRaise(rect, undefined, snapshot, ourPids)).toEqual([]);
    expect(
      resolveRecordingFocusReturnPid(rect, undefined, snapshot, null, ourPids)
    ).toBe(9001);
  });

  test("MBT fc.commands: recording-controller leadInRaisedWindows model never calls moveTop outside approved live lead-in windows", async () => {
    const {
      applyRecordingStateToController,
      disposeRecordingController,
      setLeadInRaisedWindows
    } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 600, h: 400 };
    type Model = { approved: Set<FakeWindow> };
    type Real = { pool: FakeWindow[] };

    const setApprovedCmd = (indices: number[]): fc.Command<Model, Real> => ({
      check: () => true,
      run: (m, r) => {
        const chosen = indices
          .map((i) => r.pool[i % r.pool.length]!)
          .filter((w, idx, arr) => arr.indexOf(w) === idx);
        m.approved = new Set(chosen);
        setLeadInRaisedWindows(chosen);
      },
      toString: () => `setApproved([${indices.join(",")}])`
    });

    const toggleWinCmd = (
      index: number,
      action: "hide" | "show" | "destroy"
    ): fc.Command<Model, Real> => ({
      check: () => true,
      run: (_m, r) => {
        const w = r.pool[index % r.pool.length]!;
        if (action === "hide") w.visible = false;
        else if (action === "show" && !w.destroyed) w.visible = true;
        else w.destroyed = true;
      },
      toString: () => `${action}(${index})`
    });

    const transitionCmd = (
      phase: RecordingState["phase"]
    ): fc.Command<Model, Real> => ({
      check: () => true,
      run: (m, r) => {
        for (const w of r.pool) w.moveTop.mockClear();

        let state: RecordingState;
        switch (phase) {
          case "idle":
            state = { phase: "idle" };
            break;
          case "preflight":
            state = { phase: "preflight", sessionId: "s", rect, displayId: DISPLAY.id };
            break;
          case "countdown":
            state = {
              phase: "countdown",
              sessionId: "s",
              secondsRemaining: 2,
              rect,
              displayId: DISPLAY.id
            };
            break;
          case "starting":
            state = { phase: "starting", sessionId: "s", rect, displayId: DISPLAY.id };
            break;
          case "recording":
            state = {
              phase: "recording",
              sessionId: "s",
              startedAt: "2026-12-28T00:00:00.000Z",
              rect,
              displayId: DISPLAY.id,
              capabilities: { systemAudio: false, microphone: false }
            };
            break;
          case "stopping":
            state = { phase: "stopping", sessionId: "s" };
            break;
          case "processing":
            state = { phase: "processing", sessionId: "s" };
            break;
          case "failed":
            state = {
              phase: "failed",
              sessionId: "s",
              code: "recorder_spawn_failed",
              canRetry: true,
              displayId: DISPLAY.id
            };
            break;
          case "ready":
            state = { phase: "ready", sessionId: "s", captureId: "c-1" };
            break;
        }

        mocks.recordingState = state;
        applyRecordingStateToController(state);

        const isLeadIn =
          phase === "preflight" || phase === "countdown" || phase === "starting";
        for (const w of r.pool) {
          const shouldMoveTop =
            isLeadIn && m.approved.has(w) && !w.destroyed && w.visible;
          expect(w.moveTop.mock.calls.length).toBe(shouldMoveTop ? 1 : 0);
        }
        // Leaving lead-in MUST clear approved windows so a later phase or
        // retry cannot reuse stale windows.
        if (!isLeadIn) {
          m.approved.clear();
        }
      },
      toString: () => `phase(${phase})`
    });

    const disposeCmd = (): fc.Command<Model, Real> => ({
      check: () => true,
      run: (m) => {
        disposeRecordingController();
        m.approved.clear();
      },
      toString: () => "dispose()"
    });

    const commandsArb = fc.commands(
      [
        fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 3 }).map(setApprovedCmd),
        fc
          .tuple(
            fc.integer({ min: 0, max: 3 }),
            fc.constantFrom<"hide" | "show" | "destroy">("hide", "show", "destroy")
          )
          .map(([i, a]) => toggleWinCmd(i, a)),
        fc
          .constantFrom<RecordingState["phase"]>(
            "idle",
            "preflight",
            "countdown",
            "starting",
            "recording",
            "stopping",
            "processing",
            "failed",
            "ready"
          )
          .map(transitionCmd),
        fc.constant(disposeCmd())
      ],
      { maxCommands: 24, size: "max" }
    );

    fc.assert(
      fc.property(commandsArb, (cmds) => {
        disposeRecordingController();
        mocks.allWindows.length = 0;
        mocks.recordingState = { phase: "idle" };
        const pool = [0, 1, 2, 3].map((i) =>
          makeFakeWindow({
            id: i + 1,
            cgWindowId: 100 + i,
            bounds: { x: i * 50, y: 0, width: 400, height: 300 },
            title: `Win-${i}`
          })
        );
        mocks.allWindows.push(...pool);
        fc.modelRun(
          () => ({ model: { approved: new Set<FakeWindow>() }, real: { pool } }),
          cmds
        );
      }),
      { numRuns: 150 }
    );
  });

  test("regression: leaving lead-in via failed clears leadInRaisedWindows before any subsequent preflight/retry", async () => {
    const {
      applyRecordingStateToController,
      setLeadInRaisedWindows
    } = await import("../recording-controller");

    const rect = { x: 0, y: 0, w: 600, h: 400 };
    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      title: "PwrSnap"
    });
    mocks.allWindows.push(library);
    setLeadInRaisedWindows([library]);

    const failed: RecordingState = {
      phase: "failed",
      sessionId: "s-fail",
      code: "recorder_spawn_failed",
      canRetry: true,
      displayId: DISPLAY.id
    };
    mocks.recordingState = failed;
    applyRecordingStateToController(failed);

    library.moveTop.mockClear();
    const retryPreflight: RecordingState = {
      phase: "preflight",
      sessionId: "s-retry",
      rect,
      displayId: DISPLAY.id
    };
    mocks.recordingState = retryPreflight;
    applyRecordingStateToController(retryPreflight);

    expect(library.moveTop).not.toHaveBeenCalled();
  });
});

describe("Scaling audit: appWindowsMatchingSnapshot linear work bound (n, 2n, 4n)", () => {
  test("bounds-fallback matching (Linux / missing native IDs) scales linearly O(N + M), not quadratically O(N * M)", async () => {
    const { appWindowsMatchingSnapshot } = await import("../../capture/rect-overlap");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });

    const measure = (n: number): { matchedCount: number; boundsReads: number } => {
      mocks.allWindows.length = 0;
      const snapshot: WindowInfo[] = [];
      const wins: FakeWindow[] = [];
      for (let i = 0; i < n; i += 1) {
        const bounds = { x: i * 12, y: (i % 10) * 12, width: 200, height: 150 };
        const win = makeFakeWindow({
          id: i + 1,
          bounds,
          title: `Win-${i}`,
          countBoundsReads: true
        });
        wins.push(win);
        mocks.allWindows.push(win);
        snapshot.push(
          makeWindowInfo({
            windowId: 1000 + i,
            pid: process.pid,
            bounds
          })
        );
      }

      // Reverse snapshot order so worst-case linear scan visits the full pool.
      snapshot.reverse();
      const matched = appWindowsMatchingSnapshot(
        { x: 0, y: 0, w: n * 12 + 300, h: 400 },
        snapshot
      );
      const boundsReads = wins.reduce((sum, w) => sum + w.boundsReads, 0);
      return { matchedCount: matched.length, boundsReads };
    };

    const r1 = measure(40);
    const r2 = measure(80);
    const r4 = measure(160);

    expect(r1.matchedCount).toBe(40);
    expect(r2.matchedCount).toBe(80);
    expect(r4.matchedCount).toBe(160);

    // Quadratic growth would be ~4x per 2x input (r4/r1 ≈ 16x; >12,800 reads).
    // Linear O(N + M) stays <= 6x across a 4x input increase (and small per-window constant).
    expect(r4.boundsReads).toBeLessThan(r1.boundsReads * 6);
    expect(r4.boundsReads / 160).toBeLessThan(12);
  });

  test("differential oracle: bucketed appWindowsMatchingSnapshot matches naive linear scan identically across negative coords, tolerance edges (±2/±3px), duplicate bounds, and mixed native IDs", async () => {
    const {
      appWindowsMatchingSnapshot,
      nativeWindowIdOf,
      rectIntersectsBounds
    } = await import("../../capture/rect-overlap");
    const { boundsApproxEqual } = await import("../../capture/window-list");

    const rect = { x: -2000, y: -2000, w: 5000, h: 5000 };

    await fc.assert(
      fc.property(
        fc.constantFrom<NodeJS.Platform>("darwin", "linux"),
        fc.array(
          fc.record({
            x: fc.integer({ min: -1600, max: 1600 }),
            y: fc.integer({ min: -1200, max: 1200 }),
            width: fc.integer({ min: 40, max: 600 }),
            height: fc.integer({ min: 40, max: 500 }),
            hasNativeId: fc.boolean(),
            nativeId: fc.integer({ min: 1, max: 30 })
          }),
          { minLength: 0, maxLength: 15 }
        ),
        fc.array(
          fc.record({
            windowId: fc.integer({ min: 1, max: 30 }),
            baseIdx: fc.integer({ min: 0, max: 14 }),
            dx: fc.integer({ min: -3, max: 3 }),
            dy: fc.integer({ min: -3, max: 3 }),
            dw: fc.integer({ min: -3, max: 3 }),
            dh: fc.integer({ min: -3, max: 3 })
          }),
          { minLength: 0, maxLength: 15 }
        ),
        (platform, winSpecs, snapSpecs) => {
          Object.defineProperty(process, "platform", { value: platform, configurable: true });
          mocks.allWindows.length = 0;

          const seenNative = new Set<number>();
          const wins = winSpecs.map((spec, idx) => {
            const useId = spec.hasNativeId && !seenNative.has(spec.nativeId);
            if (useId) seenNative.add(spec.nativeId);
            const win = makeFakeWindow({
              id: idx + 1,
              ...(useId ? { cgWindowId: spec.nativeId } : {}),
              bounds: {
                x: spec.x,
                y: spec.y,
                width: spec.width,
                height: spec.height
              },
              title: `W-${idx}`
            });
            mocks.allWindows.push(win);
            return win;
          });

          const snapshot: WindowInfo[] = snapSpecs.map((s) => {
            const ref = wins.length > 0 ? wins[s.baseIdx % wins.length]!.bounds : { x: 0, y: 0, width: 100, height: 100 };
            return makeWindowInfo({
              windowId: s.windowId,
              pid: process.pid,
              bounds: {
                x: ref.x + s.dx,
                y: ref.y + s.dy,
                width: Math.max(10, ref.width + s.dw),
                height: Math.max(10, ref.height + s.dh)
              }
            });
          });

          const actual = appWindowsMatchingSnapshot(rect, snapshot);

          // Independent naive O(N * M) reference oracle.
          const useStrict = platform === "darwin" || platform === "win32";
          const cands = wins.filter((w) => rectIntersectsBounds(rect, w.getBounds()));
          const byId = new Map<number, FakeWindow>();
          const pool: FakeWindow[] = [];
          for (const w of cands) {
            const nid = useStrict ? nativeWindowIdOf(w) : null;
            if (nid !== null) byId.set(nid, w);
            else pool.push(w);
          }
          const expected: FakeWindow[] = [];
          const seen = new Set<FakeWindow>();
          for (const info of snapshot) {
            const exact = byId.get(info.windowId);
            if (exact !== undefined) {
              if (!seen.has(exact)) {
                seen.add(exact);
                expected.push(exact);
              }
              continue;
            }
            const fb = pool.find(
              (w) => !seen.has(w) && boundsApproxEqual(w.getBounds(), info.bounds)
            );
            if (fb !== undefined) {
              seen.add(fb);
              expected.push(fb);
            }
          }

          expect(actual).toEqual(expected);
        }
      ),
      { numRuns: 250 }
    );
  });
});
