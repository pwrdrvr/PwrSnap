// Property, oracle, and deterministic simulation tests for elevated
// fullscreen windows interacting with `decidePreviousAppPid` and
// `prepareWindowListPayload` across multiple displays.
//
// Broken promise:
//   1. An inactive elevated fullscreen window (e.g. Dormer lowered to
//      layer 1 on Display 1) sorts ahead of every layer-0 window in
//      CGWindowList. When the user is actively working in PwrSnap's
//      Library or another app on Display 2, `decidePreviousAppPid`
//      must restore the active app (or return null for PwrSnap), NEVER
//      the inactive elevated window on Display 1.
//   2. `prepareWindowListPayload` must not log a false z-order mismatch
//      warning merely because an elevated window precedes the active
//      layer-0 frontmost app.
//   3. Under any async interleaving of window-list enumeration, display
//      snapshots, paint acks, and commit/cancel in `pickRegion`, both
//      displays receive their localized window list once ready and
//      `previousAppPid` matches the active app once enumeration lands.

import { afterEach, describe, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { Display } from "electron";
import type { ScreenSnapshot } from "../capture/screen-snapshot";
import type { WindowInfo } from "../capture/window-list";

const DISPLAYS = [
  { id: 1, bounds: { x: 0, y: 0, width: 1496, height: 967 }, workArea: { x: 0, y: 28, width: 1496, height: 939 }, scaleFactor: 2 },
  { id: 2, bounds: { x: 1496, y: 0, width: 2560, height: 1440 }, workArea: { x: 1496, y: 25, width: 2560, height: 1415 }, scaleFactor: 2 }
];

const h = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  warnCalls: [] as unknown[][],
  scheduler: null as fc.Scheduler | null,
  nextSnapshot: 0,
  ourPid: 4242,
  snapshotPayload: {
    windows: [] as WindowInfo[],
    frontmostPid: null as number | null,
    frontmostBundleId: null as string | null
  },
  cursorPoint: { x: 1600, y: 200 }
}));

class FakeWindow {
  readonly id = 700 + h.windows.length;
  destroyed = false;
  visible = false;
  displayId: number;
  readonly receivedWindowLists: unknown[] = [];
  modeScreenUrl: string | null = null;
  readonly events = new Map<string, (...args: unknown[]) => void>();
  readonly webContents = {
    id: this.id,
    focus: () => undefined,
    on: () => undefined,
    send: (channel: string, payload: Record<string, unknown>) => {
      if (channel === "region-selector:mode" && typeof payload.screenUrl === "string") {
        this.modeScreenUrl = payload.screenUrl;
      } else if (channel === "region-selector:window-list") {
        this.receivedWindowLists.push(payload);
      }
    }
  };
  constructor(options: { x: number }) {
    this.displayId = options.x >= 1496 ? 2 : 1;
    h.windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isFocused() { return this.visible; }
  on(name: string, callback: (...args: unknown[]) => void) { this.events.set(name, callback); }
  setTitle() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setSimpleFullScreen() {}
  setFullScreen() {}
  isSimpleFullScreen() { return false; }
  setBounds() {}
  setContentBounds() {}
  getBounds() { return DISPLAYS.find((d) => d.id === this.displayId)!.bounds; }
  getContentBounds() { return this.getBounds(); }
  focus() {}
  blur() {}
  moveTop() {}
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  isVisible() { return this.visible; }
  setIgnoreMouseEvents() {}
  destroy() {
    this.visible = false;
    this.destroyed = true;
    this.events.get("closed")?.();
  }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
}

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/elevated-dst" },
  BrowserWindow: Object.assign(function (options: { x: number }) { return new FakeWindow(options); }, {
    fromId: () => null
  }),
  screen: {
    getAllDisplays: () => DISPLAYS,
    getDisplayNearestPoint: (p: { x: number }) => (p.x >= 1496 ? DISPLAYS[1] : DISPLAYS[0]),
    getDisplayMatching: (b: { x: number }) => (b.x >= 1496 ? DISPLAYS[1] : DISPLAYS[0]),
    getCursorScreenPoint: () => h.cursorPoint,
    screenToDipRect: (_win: unknown, rect: unknown) => rect,
    on: () => undefined,
    removeListener: () => undefined
  },
  globalShortcut: { register: () => true, unregister: () => undefined },
  ipcMain: {
    on: (channel: string, callback: (event: unknown, payload: unknown) => void) => h.listeners.set(channel, callback),
    handle: () => undefined,
    removeHandler: () => undefined,
    removeAllListeners: (channel: string) => h.listeners.delete(channel)
  }
}));
vi.mock("../window", () => ({ getPreloadPath: () => "/elevated-dst/preload.cjs" }));
vi.mock("../log", () => ({
  getMainLogger: () => ({
    debug() {},
    info() {},
    warn: (...args: unknown[]) => { h.warnCalls.push(args); },
    error() {}
  })
}));
vi.mock("../tray", () => ({ hideTrayPopoverIfVisible() {} }));
vi.mock("../float-over", () => ({ setFloatOverState() {}, ensureFloatOverTopmost() {} }));
vi.mock("../hotkeys/hotkey-recorder-suspension-instance", () => ({
  hotkeyRecorderSuspension: { registerParticipant() {} }
}));
vi.mock("../capture/window-list", () => ({
  selfPidSet: () => new Set<number>([h.ourPid]),
  boundsApproxEqual: () => false,
  listWindowsSnapshot: () => {
    const snap = h.snapshotPayload;
    return h.scheduler
      ? h.scheduler.schedule(Promise.resolve(snap), "listWindowsSnapshot")
      : Promise.resolve(snap);
  }
}));
vi.mock("../capture/screen-snapshot", () => ({
  captureAndRegister: (displayId: number) => {
    const make = () => ({
      id: `snap-${++h.nextSnapshot}`,
      displayId,
      transport: "png-file",
      acquisition: {
        sourceBitmapBytes: 0,
        retainedBitmapBytes: 0,
        bitmapNormalizeMs: 0,
        mappingWriteBytes: 0,
        fullScreenPngEncodeCount: 1,
        fullScreenPngBytes: 1,
        fullScreenTempFileWriteBytes: 1
      }
    } satisfies ScreenSnapshot);
    return h.scheduler
      ? h.scheduler.schedule(Promise.resolve(), `capture:${displayId}`).then(make)
      : Promise.resolve(make());
  },
  releaseSnapshot: () => Promise.resolve(),
  releaseAllSnapshots: () => Promise.resolve(),
  readSnapshotForRenderer() {},
  recordSnapshotCanvasUpload() {}
}));

afterEach(() => {
  vi.useRealTimers();
  h.scheduler = null;
  h.warnCalls.length = 0;
  h.windows.length = 0;
  h.listeners.clear();
});

function makeWin(overrides: Partial<WindowInfo> & { windowId: number; pid: number }): WindowInfo {
  return {
    bundleId: `com.example.app${overrides.pid}`,
    appName: `App${overrides.pid}`,
    title: `Window ${overrides.windowId}`,
    bounds: { x: 1600, y: 100, width: 900, height: 600 },
    layer: 0,
    alpha: 1,
    isFrontmostInApp: true,
    ...overrides
  };
}

function oraclePreviousAppPid(
  snapshot: readonly WindowInfo[],
  ourPids: ReadonlySet<number>,
  frontmostPid: number | null
): number | null {
  if (snapshot.length === 0) return null;
  if (frontmostPid !== null) {
    if (ourPids.has(frontmostPid)) return null;
    if (snapshot.some((w) => w.pid === frontmostPid)) return frontmostPid;
  }
  if (ourPids.has(snapshot[0]!.pid)) return null;
  return snapshot.find((w) => !ourPids.has(w.pid))?.pid ?? null;
}

describe("decidePreviousAppPid and prepareWindowListPayload with elevated fullscreen windows", () => {
  test("named regression: Library active on Display 2 while inactive Dormer sits at layer 1 on Display 1", async () => {
    const { prepareWindowListPayload } = await import("../capture/region-selector");
    const dormer = makeWin({
      windowId: 34563,
      pid: 700,
      bundleId: "com.pwrdrvr.dormer",
      appName: "Dormer",
      bounds: { x: 0, y: 0, width: 1496, height: 967 },
      layer: 1
    });
    const library = makeWin({
      windowId: 101,
      pid: 4242,
      bundleId: "com.pwrdrvr.pwrsnap",
      appName: "PwrSnap",
      bounds: { x: 1600, y: 100, width: 1100, height: 760 },
      layer: 0
    });
    const fakeSelector = { getBounds: () => DISPLAYS[1]!.bounds, getContentBounds: () => DISPLAYS[1]!.bounds, isSimpleFullScreen: () => false };

    h.warnCalls.length = 0;
    const result = prepareWindowListPayload({
      rawSnapshot: [dormer, library],
      targetDisplay: DISPLAYS[1]! as unknown as Display,
      displayCursor: { x: 100, y: 100 },
      ourPids: new Set([4242]),
      excludeWindowBounds: [],
      selectorWindow: fakeSelector as never,
      frontmostPid: 4242,
      frontmostBundleId: "com.pwrdrvr.pwrsnap"
    });

    expect(result.previousAppPid).toBeNull();
    expect(h.warnCalls).toHaveLength(0);
  });

  test("named regression: Terminal active on Display 2 while inactive Dormer sits at layer 1 on Display 1", async () => {
    const { prepareWindowListPayload } = await import("../capture/region-selector");
    const dormer = makeWin({
      windowId: 34563,
      pid: 700,
      bundleId: "com.pwrdrvr.dormer",
      appName: "Dormer",
      bounds: { x: 0, y: 0, width: 1496, height: 967 },
      layer: 1
    });
    const terminal = makeWin({
      windowId: 202,
      pid: 8080,
      bundleId: "com.apple.Terminal",
      appName: "Terminal",
      bounds: { x: 1700, y: 120, width: 900, height: 640 },
      layer: 0
    });
    const fakeSelector = { getBounds: () => DISPLAYS[1]!.bounds, getContentBounds: () => DISPLAYS[1]!.bounds, isSimpleFullScreen: () => false };

    h.warnCalls.length = 0;
    const result = prepareWindowListPayload({
      rawSnapshot: [dormer, terminal],
      targetDisplay: DISPLAYS[1]! as unknown as Display,
      displayCursor: { x: 100, y: 100 },
      ourPids: new Set([4242]),
      excludeWindowBounds: [],
      selectorWindow: fakeSelector as never,
      frontmostPid: 8080,
      frontmostBundleId: "com.apple.Terminal"
    });

    expect(result.previousAppPid).toBe(8080);
    expect(h.warnCalls).toHaveLength(0);
  });

  test("named regression: multiple elevated full-display windows do not trigger a false z-order warning", async () => {
    const { prepareWindowListPayload } = await import("../capture/region-selector");
    const elevatedDisplay1 = makeWin({
      windowId: 34563,
      pid: 700,
      bundleId: "com.pwrdrvr.dormer",
      appName: "Dormer",
      bounds: { x: 0, y: 0, width: 1496, height: 967 },
      layer: 25
    });
    const elevatedDisplay2 = makeWin({
      windowId: 34564,
      pid: 800,
      bundleId: "com.example.viewer",
      appName: "Viewer2",
      bounds: { x: 1496, y: 0, width: 2560, height: 1440 },
      layer: 1
    });
    const backgroundNormal = makeWin({
      windowId: 202,
      pid: 900,
      bundleId: "com.apple.Terminal",
      appName: "Terminal",
      bounds: { x: 1700, y: 120, width: 900, height: 640 },
      layer: 0
    });
    const fakeSelector = { getBounds: () => DISPLAYS[1]!.bounds, getContentBounds: () => DISPLAYS[1]!.bounds, isSimpleFullScreen: () => false };

    h.warnCalls.length = 0;
    const result = prepareWindowListPayload({
      rawSnapshot: [elevatedDisplay1, elevatedDisplay2, backgroundNormal],
      targetDisplay: DISPLAYS[1]! as unknown as Display,
      displayCursor: { x: 100, y: 100 },
      ourPids: new Set([4242]),
      excludeWindowBounds: [],
      selectorWindow: fakeSelector as never,
      frontmostPid: 800,
      frontmostBundleId: "com.example.viewer"
    });

    expect(result.previousAppPid).toBe(800);
    expect(h.warnCalls).toHaveLength(0);
  });

  test("named regression: PwrSnap elevated overlay window (layer > 0) is dropped from snapshot and candidates", async () => {
    const { prepareWindowListPayload } = await import("../capture/region-selector");
    const recordingFrame = makeWin({
      windowId: 9301,
      pid: 4242,
      bundleId: "com.github.Electron",
      appName: "Electron",
      title: "PwrSnap Recording Frame",
      bounds: { x: 0, y: 0, width: 1496, height: 967 },
      layer: 3
    });
    const terminal = makeWin({
      windowId: 202,
      pid: 8080,
      bundleId: "com.apple.Terminal",
      appName: "Terminal",
      bounds: { x: 100, y: 100, width: 900, height: 640 },
      layer: 0
    });
    const fakeSelector = { getBounds: () => DISPLAYS[0]!.bounds, getContentBounds: () => DISPLAYS[0]!.bounds, isSimpleFullScreen: () => false };

    h.warnCalls.length = 0;
    const result = prepareWindowListPayload({
      rawSnapshot: [recordingFrame, terminal],
      targetDisplay: DISPLAYS[0]! as unknown as Display,
      displayCursor: { x: 200, y: 200 },
      ourPids: new Set([4242]),
      excludeWindowBounds: [],
      selectorWindow: fakeSelector as never,
      frontmostPid: 8080,
      frontmostBundleId: "com.apple.Terminal"
    });

    expect(result.snapshot.map((w) => w.windowId)).toEqual([202]);
    expect(result.payload.windows.map((w) => w.windowId)).toEqual([202]);
    expect(result.previousAppPid).toBe(8080);
    expect(h.warnCalls).toHaveLength(0);
  });

  test("property: multi-display stacks with elevated fullscreen windows always agree with oracle", async () => {
    const { decidePreviousAppPid, prepareWindowListPayload } = await import("../capture/region-selector");
    const ourPids = new Set([4242]);
    const pidArb = fc.constantFrom(700, 800, 900, 4242);
    const layerArb = fc.constantFrom(0, 0, 0, 1, 25);
    const fakeSelector = { getBounds: () => DISPLAYS[1]!.bounds, getContentBounds: () => DISPLAYS[1]!.bounds, isSimpleFullScreen: () => false };

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            pid: pidArb,
            layer: layerArb,
            onPrimary: fc.boolean()
          }),
          { minLength: 0, maxLength: 10 }
        ),
        fc.option(fc.constantFrom(700, 800, 900, 4242, 9999), { nil: null }),
        (rawEntries, frontmostPid) => {
          // CGWindowList returns windows ordered by layer descending.
          const ordered = [...rawEntries].sort((a, b) => b.layer - a.layer);
          const snapshot = ordered.map((e, idx) =>
            makeWin({
              windowId: 1000 + idx,
              pid: e.pid,
              layer: e.layer,
              bounds: e.onPrimary
                ? { x: 0, y: 0, width: 1496, height: 967 }
                : { x: 1600, y: 100, width: 900, height: 600 }
            })
          );

          const expected = oraclePreviousAppPid(snapshot, ourPids, frontmostPid);
          expect(decidePreviousAppPid(snapshot, ourPids, frontmostPid)).toBe(expected);

          h.warnCalls.length = 0;
          const prepared = prepareWindowListPayload({
            rawSnapshot: snapshot,
            targetDisplay: DISPLAYS[1]! as unknown as Display,
            displayCursor: { x: 50, y: 50 },
            ourPids,
            excludeWindowBounds: [],
            selectorWindow: fakeSelector as never,
            frontmostPid,
            frontmostBundleId: frontmostPid === null ? null : `com.example.app${frontmostPid}`
          });
          // No false z-order warning when an elevated window precedes another
          // elevated window or the topmost layer-0 window matching frontmostPid.
          const filteredSnapshot = snapshot.filter((w) => !(ourPids.has(w.pid) && w.layer > 0));
          const expectedForFiltered = oraclePreviousAppPid(filteredSnapshot, ourPids, frontmostPid);
          expect(prepared.previousAppPid).toBe(expectedForFiltered);

          if (frontmostPid !== null && filteredSnapshot.length > 0) {
            const top = filteredSnapshot[0]!;
            const topNormal = top.layer > 0 ? filteredSnapshot.find((w) => w.layer === 0) : undefined;
            const hasElevated =
              top.layer > 0 && filteredSnapshot.some((w) => w.layer > 0 && w.pid === frontmostPid);
            const matches =
              top.pid === frontmostPid || topNormal?.pid === frontmostPid || hasElevated;
            expect(h.warnCalls.length > 0).toBe(!matches);
          } else {
            expect(h.warnCalls).toHaveLength(0);
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  test("deterministic simulation: async enumeration vs display snapshots and cancel/commit across two displays", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<"library" | "terminal" | "dormer">("library", "terminal", "dormer"),
        fc.constantFrom<"cancel" | "commit">("cancel", "commit"),
        async (scheduler, activeApp, finishAction) => {
          vi.useFakeTimers();
          vi.resetModules();
          h.windows.length = 0;
          h.listeners.clear();
          h.warnCalls.length = 0;
          h.nextSnapshot = 0;
          h.scheduler = scheduler;
          h.cursorPoint = activeApp === "dormer" ? { x: 200, y: 200 } : { x: 1700, y: 200 };

          const dormerWin = makeWin({
            windowId: 34563,
            pid: 700,
            bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer",
            bounds: { x: 0, y: 0, width: 1496, height: 967 },
            layer: activeApp === "dormer" ? 25 : 1
          });
          const activeDisplay2Win = makeWin({
            windowId: activeApp === "library" ? 101 : 202,
            pid: activeApp === "library" ? 4242 : 8080,
            bundleId: activeApp === "library" ? "com.pwrdrvr.pwrsnap" : "com.apple.Terminal",
            appName: activeApp === "library" ? "PwrSnap" : "Terminal",
            bounds: { x: 1600, y: 100, width: 900, height: 600 },
            layer: 0
          });
          const frontmostPid = activeApp === "dormer" ? 700 : activeApp === "library" ? 4242 : 8080;
          h.snapshotPayload = {
            windows: [dormerWin, activeDisplay2Win],
            frontmostPid,
            frontmostBundleId: activeApp === "dormer" ? "com.pwrdrvr.dormer" : activeDisplay2Win.bundleId
          };

          const selector = await import("../capture/region-selector");
          try {
            selector.preWarmRegionSelector();
            await vi.advanceTimersByTimeAsync(1);

            const pickPromise = selector.pickRegion({ mode: "region" });
            let settled = false;
            let outcome: Awaited<ReturnType<typeof selector.pickRegion>> | null = null;
            void pickPromise.then((res) => {
              settled = true;
              outcome = res;
            });

            // Let `waitForSelectorWindowLoad` settle so `pickRegion` reaches its
            // 50 ms chrome-hide flush and schedules both `listWindowsSnapshot()`
            // and `captureAndRegister()`.
            for (let t = 0; t < 10; t += 1) await Promise.resolve();
            await vi.advanceTimersByTimeAsync(60);
            for (let t = 0; t < 10; t += 1) await Promise.resolve();

            // Drive all scheduled async work in the generated order, firing
            // paint acks whenever a surface receives its mode signal.
            for (let step = 0; step < 8 && scheduler.count() > 0; step += 1) {
              await scheduler.waitOne();
              for (let t = 0; t < 15; t += 1) await Promise.resolve();
              for (const win of h.windows) {
                if (win.modeScreenUrl !== null && !win.visible) {
                  const mainFrame = { processId: 1, routingId: 2 };
                  h.listeners.get("region-selector:painted")?.(
                    { sender: { id: win.id, mainFrame, isDestroyed: () => win.destroyed }, senderFrame: mainFrame },
                    { screenUrl: win.modeScreenUrl }
                  );
                }
              }
              for (let t = 0; t < 15; t += 1) await Promise.resolve();
            }
            await vi.advanceTimersByTimeAsync(20);

            const primaryDisplayId = activeApp === "dormer" ? 1 : 2;
            const secondaryDisplayId = primaryDisplayId === 1 ? 2 : 1;
            const primaryWin = h.windows.find((w) => w.displayId === primaryDisplayId && w.visible);
            const secondaryWin = h.windows.find((w) => w.displayId === secondaryDisplayId && w.visible);
            expect(primaryWin, "primary selector window must be visible").toBeDefined();
            expect(secondaryWin, "secondary selector window must be visible").toBeDefined();
            expect(primaryWin!.receivedWindowLists).toHaveLength(1);
            expect(secondaryWin!.receivedWindowLists).toHaveLength(1);
            const sentPrimary = primaryWin!.receivedWindowLists[0] as { windows: { windowId: number }[] };
            const sentSecondary = secondaryWin!.receivedWindowLists[0] as { windows: { windowId: number }[] };
            const expectedPrimaryWindowId = activeApp === "dormer" ? 34563 : activeDisplay2Win.windowId;
            const expectedSecondaryWindowId = activeApp === "dormer" ? activeDisplay2Win.windowId : 34563;
            expect(sentPrimary.windows.map((w) => w.windowId)).toEqual([expectedPrimaryWindowId]);
            expect(sentSecondary.windows.map((w) => w.windowId)).toEqual([expectedSecondaryWindowId]);

            // Finish the session via cancel or commit from the primary window.
            const mainFrame = { processId: 1, routingId: 2 };
            const ipcEvent = {
              sender: { id: primaryWin!.id, mainFrame, isDestroyed: () => primaryWin!.destroyed },
              senderFrame: mainFrame
            };
            if (finishAction === "cancel") {
              h.listeners.get("region-selector:result")?.(ipcEvent, {
                ok: false,
                reason: "cancelled",
                screenUrl: primaryWin!.modeScreenUrl
              });
            } else {
              h.listeners.get("region-selector:result")?.(ipcEvent, {
                ok: true,
                screenUrl: primaryWin!.modeScreenUrl,
                rect: { x: 0, y: 0, w: 500, h: 400 },
                displayId: primaryDisplayId,
                snappedWindowId: expectedPrimaryWindowId
              });
            }
            await vi.advanceTimersByTimeAsync(10);
            expect(settled).toBe(true);
            expect(outcome).not.toBeNull();

            const expectedPreviousPid = activeApp === "library" ? null : frontmostPid;
            expect(outcome!.previousAppPid).toBe(expectedPreviousPid);
            expect(h.warnCalls).toHaveLength(0);
          } finally {
            selector.disposeRegionSelector();
          }
        }
      ),
      { numRuns: 30 }
    );
  });
});
