// Property tests pinning the macOS Space-switch and occlusion invariants
// for interactive video & burst recording startup.
//
// Background: on macOS, `BrowserWindow.isVisible()` returns `true` for
// windows living on INACTIVE Spaces (e.g. Library + Burst Review on
// Desktop 1 while the user is on a 3-finger-swipe full-screen Space of
// Dormer), and their `getBounds()` live in the same display coordinate
// space. Raising overlapping `BrowserWindow`s without proving they are
// on-screen in the active-Space `windowListSnapshot` (and unoccluded in
// z-order) calls `activateApp(process.pid)` + `library.focus()` — which
// drags macOS back to Desktop 1 right as a burst or recording begins —
// and `recording-controller` unconditionally called `moveTop()` on them
// during `preflight` / `countdown` / `starting`.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { RecordingOutput, RecordingState } from "@pwrsnap/shared";
import type { WindowInfo } from "../../capture/window-list";

type FakeWindow = {
  id: number;
  cgWindowId: number;
  bounds: { x: number; y: number; width: number; height: number };
  title: string;
  destroyed: boolean;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  isDestroyed: () => boolean;
  isVisible: () => boolean;
  isMinimized: () => boolean;
  isFocused: () => boolean;
  getBounds: () => { x: number; y: number; width: number; height: number };
  getTitle: () => string;
  getMediaSourceId: () => string;
  restore: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  moveTop: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  setFocusable: ReturnType<typeof vi.fn>;
  setIgnoreMouseEvents: ReturnType<typeof vi.fn>;
  setMinimumSize: ReturnType<typeof vi.fn>;
  setContentSize: ReturnType<typeof vi.fn>;
  getContentSize: () => [number, number];
  setPosition: ReturnType<typeof vi.fn>;
  getSize: () => [number, number];
  on: ReturnType<typeof vi.fn>;
  webContents: {
    on: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
    getURL: () => string;
    reload: ReturnType<typeof vi.fn>;
    zoomFactor: number;
  };
};

const DISPLAY = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 }
};

function makeFakeWindow(opts: {
  id: number;
  cgWindowId: number;
  bounds: { x: number; y: number; width: number; height: number };
  title?: string;
}): FakeWindow {
  const w: FakeWindow = {
    id: opts.id,
    cgWindowId: opts.cgWindowId,
    bounds: opts.bounds,
    title: opts.title ?? "PwrSnap",
    destroyed: false,
    visible: true,
    minimized: false,
    focused: false,
    isDestroyed: () => w.destroyed,
    isVisible: () => w.visible,
    isMinimized: () => w.minimized,
    isFocused: () => w.focused,
    getBounds: () => w.bounds,
    getTitle: () => w.title,
    getMediaSourceId: () => `window:${w.cgWindowId}:0`,
    restore: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    destroy: vi.fn(() => {
      w.destroyed = true;
    }),
    moveTop: vi.fn(),
    focus: vi.fn(),
    setFocusable: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setMinimumSize: vi.fn(),
    setContentSize: vi.fn(),
    getContentSize: () => [420, 80],
    setPosition: vi.fn(),
    getSize: () => [420, 80],
    on: vi.fn(),
    webContents: {
      on: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => w.destroyed,
      getURL: () => "file:///index.html#stage=recording-controller",
      reload: vi.fn(),
      zoomFactor: 1
    }
  };
  return w;
}

const mocks = vi.hoisted(() => ({
  allWindows: [] as FakeWindow[],
  libraryWindow: null as FakeWindow | null,
  hudWindow: null as FakeWindow | null,
  activateApp: vi.fn(async (_pid: number) => undefined),
  releaseFocusSinkKey: vi.fn(),
  hideSelector: vi.fn(),
  releaseSnapshot: vi.fn(),
  reclaimDock: vi.fn(),
  scheduleDockReclaim: vi.fn(),
  dispatch: vi.fn(async (..._args: unknown[]) => ({
    ok: true as const,
    value: { sessionId: "session-1" }
  })),
  recordingState: { phase: "idle" } as RecordingState
}));

vi.mock("electron", () => ({
  app: { dock: { isVisible: () => true } },
  BrowserWindow: {
    getAllWindows: () => mocks.allWindows,
    getFocusedWindow: () => null
  },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  screen: {
    getAllDisplays: () => [DISPLAY],
    getPrimaryDisplay: () => DISPLAY
  }
}));

vi.mock("../../command-bus", () => ({ bus: { dispatch: mocks.dispatch } }));
vi.mock("../../float-over", () => ({
  setFloatOverState: () => undefined,
  releaseFloatOverDock: () => undefined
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
      title: "PwrSnap Recording Controller"
    });
    hud.visible = false;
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
  attachTrustedRecordingWindowIdentity: vi.fn()
}));

const originalPlatform = process.platform;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  mocks.allWindows.length = 0;
  mocks.libraryWindow = null;
  mocks.hudWindow = null;
  mocks.activateApp.mockClear();
  mocks.releaseFocusSinkKey.mockClear();
  mocks.hideSelector.mockClear();
  mocks.releaseSnapshot.mockClear();
  mocks.reclaimDock.mockClear();
  mocks.scheduleDockReclaim.mockClear();
  mocks.dispatch.mockClear();
  mocks.recordingState = { phase: "idle" };
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

const rectArb = fc
  .record({
    x: fc.integer({ min: 0, max: 900 }),
    y: fc.integer({ min: 0, max: 500 }),
    w: fc.integer({ min: 40, max: 612 }),
    h: fc.integer({ min: 40, max: 482 })
  });

const outputArb: fc.Arbitrary<RecordingOutput> = fc.constantFrom("burst", "video");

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
    bundleId: opts.pid === process.pid ? "com.pwrdrvr.pwrsnap" : "com.pwrdrvr.dormer",
    appName: opts.appName ?? (opts.pid === process.pid ? "PwrSnap" : "Dormer"),
    title: opts.appName ?? "Window",
    bounds: opts.bounds,
    layer: opts.layer ?? 0,
    alpha: 1,
    isFrontmostInApp: true
  };
}

describe("recording/burst startup never drags macOS back to an off-Space PwrSnap window", () => {
  test("property: when no PwrSnap window is on the active Space (full-screen app or empty Space), starting burst or video never activates, focuses, or moveTops off-Space PwrSnap windows", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    await fc.assert(
      fc.asyncProperty(
        rectArb,
        outputArb,
        fc.constantFrom("fullscreen-dormer", "empty-space") as fc.Arbitrary<
          "fullscreen-dormer" | "empty-space"
        >,
        fc.constantFrom("free-region", "snapped-other", "stale-snap") as fc.Arbitrary<
          "free-region" | "snapped-other" | "stale-snap"
        >,
        async (rect, output, spaceKind, snapKind) => {
          mocks.allWindows.length = 0;
          mocks.activateApp.mockClear();
          mocks.releaseFocusSinkKey.mockClear();
          mocks.dispatch.mockClear();
          mocks.recordingState = { phase: "idle" };

          // Library + Burst Review live on Desktop 1, covering the whole display
          // (so their bounds always intersect `rect`), with isVisible() === true
          // exactly as AppKit reports for windows on an inactive Space.
          const library = makeFakeWindow({
            id: 1,
            cgWindowId: 101,
            bounds: { x: 0, y: 0, width: 1512, height: 982 },
            title: "PwrSnap"
          });
          const review = makeFakeWindow({
            id: 2,
            cgWindowId: 102,
            bounds: { x: 40, y: 40, width: 1280, height: 820 },
            title: "PwrSnap Burst Review"
          });
          mocks.libraryWindow = library;
          mocks.allWindows.push(library, review);

          const dormerWindow = makeWindowInfo({
            windowId: 500,
            pid: 9001,
            bounds: { x: 0, y: 0, width: 1512, height: 982 },
            appName: "Dormer",
            layer: 25
          });
          const snapshot: WindowInfo[] =
            spaceKind === "fullscreen-dormer" ? [dormerWindow] : [];

          const snappedWindowId =
            snapKind === "snapped-other" && spaceKind === "fullscreen-dormer"
              ? dormerWindow.windowId
              : snapKind === "stale-snap"
                ? 77777
                : undefined;

          mocks.dispatch.mockImplementationOnce(async () => {
            // Simulate recording-service entering preflight and starting,
            // driving the real recording-controller.
            const preflight: RecordingState = {
              phase: "preflight",
              sessionId: "s-offspace",
              rect,
              displayId: DISPLAY.id
            };
            mocks.recordingState = preflight;
            applyRecordingStateToController(preflight);
            const starting: RecordingState = {
              phase: "starting",
              sessionId: "s-offspace",
              rect,
              displayId: DISPLAY.id
            };
            mocks.recordingState = starting;
            applyRecordingStateToController(starting);
            return { ok: true as const, value: { sessionId: "s-offspace" } };
          });

          const run = startRecordingFromSelection(
            {
              ok: true,
              selectorInvocationId: 1,
              rect,
              displayId: DISPLAY.id,
              screenSnapshotId: "snap-offspace",
              windowListSnapshot: snapshot,
              previousAppPid: spaceKind === "fullscreen-dormer" ? dormerWindow.pid : null,
              ...(snappedWindowId !== undefined ? { snappedWindowId } : {})
            },
            {
              includeSystemAudio: false,
              includeMicrophone: false,
              videoCaptureCursor: true
            },
            output
          );
          await vi.advanceTimersByTimeAsync(50);
          await run;
          await vi.advanceTimersByTimeAsync(1100);

          // Never activate PwrSnap or focus/moveTop off-Space PwrSnap windows.
          expect(mocks.activateApp).not.toHaveBeenCalledWith(process.pid);
          expect(library.focus).not.toHaveBeenCalled();
          expect(library.show).not.toHaveBeenCalled();
          expect(library.moveTop).not.toHaveBeenCalled();
          expect(review.focus).not.toHaveBeenCalled();
          expect(review.show).not.toHaveBeenCalled();
          expect(review.moveTop).not.toHaveBeenCalled();

          if (spaceKind === "fullscreen-dormer") {
            // Focus must return to Dormer (active-Space target) so scrolling
            // works immediately without clicking; burst also re-asserts after
            // preflight HUD/frame creation.
            expect(mocks.activateApp).toHaveBeenCalledWith(dormerWindow.pid);
            expect(mocks.activateApp).toHaveBeenCalledTimes(output === "burst" ? 2 : 1);
            expect(mocks.releaseFocusSinkKey).toHaveBeenCalledTimes(output === "burst" ? 2 : 1);
          } else {
            // Empty Space: no app on this Space to activate (never risk Space switch).
            expect(mocks.activateApp).not.toHaveBeenCalled();
            expect(mocks.releaseFocusSinkKey).not.toHaveBeenCalled();
          }
        }
      ),
      { numRuns: 40 }
    );
  });

  test("property: when another app sits above PwrSnap on the same Space and intersects the selection, a free-region or whole-display selection never pulls PwrSnap on top of it", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    await fc.assert(
      fc.asyncProperty(rectArb, outputArb, async (rect, output) => {
        mocks.allWindows.length = 0;
        mocks.activateApp.mockClear();
        mocks.dispatch.mockClear();
        mocks.recordingState = { phase: "idle" };

        const library = makeFakeWindow({
          id: 1,
          cgWindowId: 101,
          bounds: { x: 0, y: 0, width: 1512, height: 982 },
          title: "PwrSnap"
        });
        mocks.libraryWindow = library;
        mocks.allWindows.push(library);

        // Another app (e.g. Dormer / Chrome) is frontmost covering the selection,
        // with PwrSnap Library sitting behind it on the same Space.
        const frontOther = makeWindowInfo({
          windowId: 600,
          pid: 8888,
          bounds: { x: rect.x, y: rect.y, width: rect.w, height: rect.h },
          appName: "Dormer"
        });
        const behindLibrary = makeWindowInfo({
          windowId: 101,
          pid: process.pid,
          bounds: library.bounds,
          appName: "PwrSnap"
        });

        mocks.dispatch.mockImplementationOnce(async () => {
          const preflight: RecordingState = {
            phase: "preflight",
            sessionId: "s-occluded",
            rect,
            displayId: DISPLAY.id
          };
          mocks.recordingState = preflight;
          applyRecordingStateToController(preflight);
          return { ok: true as const, value: { sessionId: "s-occluded" } };
        });

        const run = startRecordingFromSelection(
          {
            ok: true,
            selectorInvocationId: 2,
            rect,
            displayId: DISPLAY.id,
            screenSnapshotId: "snap-occluded",
            windowListSnapshot: [frontOther, behindLibrary],
            previousAppPid: frontOther.pid
          },
          { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
          output
        );
        await vi.advanceTimersByTimeAsync(50);
        await run;
        await vi.advanceTimersByTimeAsync(1100);

        expect(mocks.activateApp).not.toHaveBeenCalledWith(process.pid);
        expect(mocks.activateApp).toHaveBeenCalledWith(frontOther.pid);
        expect(library.focus).not.toHaveBeenCalled();
        expect(library.moveTop).not.toHaveBeenCalled();
      }),
      { numRuns: 25 }
    );
  });

  test("when one PwrSnap window is on the active Space and Library sits on another Space at identical bounds, only the active-Space window is raised", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    const sharedBounds = { x: 100, y: 100, width: 1200, height: 800 };
    const offSpaceLibrary = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: sharedBounds,
      title: "PwrSnap"
    });
    const activeSpaceReview = makeFakeWindow({
      id: 2,
      cgWindowId: 202,
      bounds: sharedBounds,
      title: "PwrSnap Burst Review"
    });
    mocks.libraryWindow = offSpaceLibrary;
    mocks.allWindows.push(offSpaceLibrary, activeSpaceReview);

    const rect = { x: 200, y: 200, w: 600, h: 400 };
    const activeReviewInfo = makeWindowInfo({
      windowId: 202,
      pid: process.pid,
      bounds: sharedBounds,
      appName: "PwrSnap"
    });

    mocks.dispatch.mockImplementationOnce(async () => {
      const preflight: RecordingState = {
        phase: "preflight",
        sessionId: "s-sibling",
        rect,
        displayId: DISPLAY.id
      };
      mocks.recordingState = preflight;
      applyRecordingStateToController(preflight);
      return { ok: true as const, value: { sessionId: "s-sibling" } };
    });

    const run = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 3,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-sibling",
        windowListSnapshot: [activeReviewInfo],
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "burst"
    );
    await vi.advanceTimersByTimeAsync(50);
    await run;

    expect(mocks.activateApp).toHaveBeenCalledWith(process.pid);
    expect(activeSpaceReview.focus).toHaveBeenCalled();
    expect(activeSpaceReview.moveTop).toHaveBeenCalled();
    // Critical: Library on Desktop 1 shares identical bounds but a different
    // CGWindowID — touching it would Space-switch back to Desktop 1.
    expect(offSpaceLibrary.focus).not.toHaveBeenCalled();
    expect(offSpaceLibrary.moveTop).not.toHaveBeenCalled();
  });

  test("a subsequent full-screen Dormer burst never inherits lead-in raised windows from an earlier PwrSnap-window recording", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");
    const { applyRecordingStateToController } = await import("../recording-controller");

    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      title: "PwrSnap"
    });
    mocks.libraryWindow = library;
    mocks.allWindows.push(library);

    const rect = { x: 100, y: 100, w: 600, h: 400 };
    const libraryInfo = makeWindowInfo({
      windowId: 101,
      pid: process.pid,
      bounds: library.bounds,
      appName: "PwrSnap"
    });
    const dormerInfo = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      appName: "Dormer",
      layer: 25
    });

    // Take 1: recording PwrSnap Library on Desktop 1 (raises Library).
    mocks.dispatch.mockImplementationOnce(async () => {
      const preflight: RecordingState = {
        phase: "preflight",
        sessionId: "s-1",
        rect,
        displayId: DISPLAY.id
      };
      mocks.recordingState = preflight;
      applyRecordingStateToController(preflight);
      return { ok: true as const, value: { sessionId: "s-1" } };
    });
    const take1 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 10,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-1",
        windowListSnapshot: [libraryInfo],
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "video"
    );
    await vi.advanceTimersByTimeAsync(50);
    await take1;
    expect(mocks.activateApp).toHaveBeenCalledTimes(1);
    expect(library.focus).toHaveBeenCalledTimes(1);
    expect(library.moveTop).toHaveBeenCalled();

    // Now switch straight to a Burst on Dormer's full-screen Space (even
    // without an intervening idle transition clearing controller state).
    mocks.activateApp.mockClear();
    library.focus.mockClear();
    library.moveTop.mockClear();
    mocks.dispatch.mockImplementationOnce(async () => {
      const preflight: RecordingState = {
        phase: "preflight",
        sessionId: "s-2",
        rect,
        displayId: DISPLAY.id
      };
      mocks.recordingState = preflight;
      applyRecordingStateToController(preflight);
      return { ok: true as const, value: { sessionId: "s-2" } };
    });
    const take2 = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 11,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-2",
        windowListSnapshot: [dormerInfo],
        previousAppPid: dormerInfo.pid
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "burst"
    );
    await vi.advanceTimersByTimeAsync(50);
    await take2;
    await vi.advanceTimersByTimeAsync(1100);

    expect(mocks.activateApp).not.toHaveBeenCalledWith(process.pid);
    expect(mocks.activateApp).toHaveBeenCalledWith(dormerInfo.pid);
    expect(library.focus).not.toHaveBeenCalled();
    expect(library.moveTop).not.toHaveBeenCalled();
  });

  test("tray-triggered burst on full-screen Dormer (previousAppPid === null) still restores focus to Dormer", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");

    const library = makeFakeWindow({
      id: 1,
      cgWindowId: 101,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      title: "PwrSnap"
    });
    mocks.libraryWindow = library;
    mocks.allWindows.push(library);

    const rect = { x: 0, y: 0, w: 1512, h: 982 };
    const dormerInfo = makeWindowInfo({
      windowId: 500,
      pid: 9001,
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      appName: "Dormer",
      layer: 25
    });

    mocks.dispatch.mockImplementationOnce(async () => {
      mocks.recordingState = {
        phase: "recording",
        sessionId: "session-tray-burst",
        startedAt: "2026-12-28T00:00:00.000Z",
        rect,
        displayId: DISPLAY.id,
        capabilities: { systemAudio: false, microphone: false }
      };
      return { ok: true as const, value: { sessionId: "session-tray-burst" } };
    });

    const run = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 12,
        rect,
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-tray-burst",
        windowListSnapshot: [dormerInfo],
        // Clicking the tray icon activated PwrSnap, so decidePreviousAppPid returned null.
        previousAppPid: null
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "burst"
    );
    await vi.advanceTimersByTimeAsync(50);
    await run;

    expect(mocks.activateApp).not.toHaveBeenCalledWith(process.pid);
    expect(mocks.activateApp).toHaveBeenCalledWith(dormerInfo.pid);
    expect(mocks.activateApp).toHaveBeenCalledTimes(2);
    expect(mocks.releaseFocusSinkKey).toHaveBeenCalledTimes(2);
    expect(library.focus).not.toHaveBeenCalled();
  });

  test("empty Space with an off-Space previousAppPid never activates the off-Space app", async () => {
    const { startRecordingFromSelection } = await import("../record-from-selection");

    const run = startRecordingFromSelection(
      {
        ok: true,
        selectorInvocationId: 13,
        rect: { x: 100, y: 100, w: 400, h: 300 },
        displayId: DISPLAY.id,
        screenSnapshotId: "snap-empty-prev",
        windowListSnapshot: [],
        previousAppPid: 9001
      },
      { includeSystemAudio: false, includeMicrophone: false, videoCaptureCursor: true },
      "burst"
    );
    await vi.advanceTimersByTimeAsync(50);
    await run;

    expect(mocks.activateApp).not.toHaveBeenCalled();
    expect(mocks.releaseFocusSinkKey).not.toHaveBeenCalled();
  });
});
