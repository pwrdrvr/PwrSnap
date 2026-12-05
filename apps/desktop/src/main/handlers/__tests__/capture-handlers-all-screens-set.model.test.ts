// Model test for `capture:allScreens` split. Promises:
//  1. All or nothing: it saves N live captures (one Library group when
//     N >= 2) or leaves none live. Anything saved before a failure is
//     rolled back through `library:delete`.
//  2. The toast opens only on success, on the first (leftmost) member.
//  3. Displays are shot left to right, stopping at the first failure.
//  4. Overlapping invocations never mix members, and PwrSnap's own toast
//     is never on screen while either one is shooting a display.
// The real handler and persist path run; screencapture, persistence and
// the float-over are faked at their module boundaries.

import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { CaptureRecord } from "@pwrsnap/shared";
import type { WindowInfo } from "../../capture/window-list";

type FakeDisplay = {
  id: number;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
};

const mocks = vi.hoisted(() => ({
  pickRegion: vi.fn(),
  getLastWindowListSnapshot: vi.fn(),
  hideSelector: vi.fn(),
  isSelectorInvocationCurrent: vi.fn(),
  findMainLibraryWindow: vi.fn(),
  scheduleDockReclaim: vi.fn(),
  listWindows: vi.fn(),
  captureWindow: vi.fn(),
  releaseSnapshot: vi.fn(async () => undefined),
  guardScreenCapture: vi.fn(async () => null),
  ensureCapturesDirReady: vi.fn(async () => null),
  runWithCapturesDirFallback: vi.fn(),
  persistCaptureFromTempV2: vi.fn(),
  setFloatOverState: vi.fn(),
  broadcastCapturesChanged: vi.fn(),
  acquireSnapshotRaster: vi.fn(),
  /** Every crop the fake sharp wrote: which snapshot, which box. */
  crops: [] as { snapshot: string; box: unknown; path: string }[],
  /** Every PNG the fake sharp wrote from a blank canvas (the
   *  cross-display composite): its size and how many pieces. */
  composites: [] as { width: number; height: number; pieces: number; path: string }[],
  tempDirs: 0,
  cursorSample: null as null | { posX: number; posY: number },
  resolveCursorLayerForRect: vi.fn(),
  captureScreen: vi.fn(),
  displays: [] as FakeDisplay[]
}));

vi.mock("electron", () => ({
  clipboard: {
    readImage: () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) }),
    availableFormats: () => [],
    readBookmark: () => ({ title: "", url: "" }),
    readBuffer: () => Buffer.alloc(0),
    readText: () => "",
    writeText: () => undefined
  },
  screen: {
    getAllDisplays: () => mocks.displays
  },
  BrowserWindow: {
    fromId: () => null,
    getAllWindows: () => [],
    getFocusedWindow: () => null
  },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }
}));

vi.mock("sharp", () => ({
  default: (input: Buffer | { create: { width: number; height: number } }) => {
    const state: { box?: { width: number; height: number }; resize?: { width: number; height: number }; pieces: number } = {
      pieces: 0
    };
    const chain = {
      extract(box: { width: number; height: number }) {
        state.box = box;
        mocks.crops.push({ snapshot: String(input), box, path: "" });
        return chain;
      },
      resize(width: number, height: number) {
        state.resize = { width, height };
        return chain;
      },
      ensureAlpha() {
        return chain;
      },
      raw() {
        return chain;
      },
      png() {
        return chain;
      },
      composite(list: unknown[]) {
        state.pieces = list.length;
        return chain;
      },
      async toBuffer() {
        const size = state.resize ?? state.box!;
        return { data: Buffer.alloc(0), info: { width: size.width, height: size.height } };
      },
      async toFile(path: string) {
        if (Buffer.isBuffer(input)) {
          mocks.crops[mocks.crops.length - 1]!.path = path;
        } else {
          mocks.composites.push({ ...input.create, pieces: state.pieces, path });
        }
        return {};
      }
    };
    return chain;
  }
}));


vi.mock("node:fs/promises", () => ({
  copyFile: async () => undefined,
  mkdtemp: async () => `/tmp/pwrsnap-set-test-${(mocks.tempDirs += 1)}`,
  readFile: async () => Buffer.alloc(0),
  unlink: async () => undefined,
  writeFile: async () => undefined
}));

vi.mock("../../capture/region-selector", () => ({
  pickRegion: mocks.pickRegion,
  getLastWindowListSnapshot: mocks.getLastWindowListSnapshot,
  hideSelector: mocks.hideSelector,
  isSelectorInvocationCurrent: mocks.isSelectorInvocationCurrent
}));

vi.mock("../../capture/screencapture", () => ({
  captureRegion: async () => ({ ok: false, reason: "validation", message: "stub" }),
  captureScreen: mocks.captureScreen,
  captureWindow: mocks.captureWindow
}));

vi.mock("../../capture/screen-permission-gate", () => ({
  guardScreenCapture: mocks.guardScreenCapture
}));

vi.mock("../../capture/capture-storage-gate", () => ({
  CapturesLocationFallbackError: class CapturesLocationFallbackError extends Error {
    readonly pwrSnapError = {
      kind: "capture",
      code: "captures_dir_unavailable",
      message: "stub"
    };
  },
  ensureCapturesDirReady: mocks.ensureCapturesDirReady,
  runWithCapturesDirFallback: mocks.runWithCapturesDirFallback
}));

vi.mock("../../capture/screen-snapshot", () => ({
  releaseSnapshot: mocks.releaseSnapshot,
  acquireSnapshotRaster: mocks.acquireSnapshotRaster
}));

vi.mock("../../capture/window-list", () => ({
  listWindows: mocks.listWindows,
  // Topmost window whose bounds hold the point — enough of the real
  // hit test for a rect-center lookup.
  findWindowAt: (windows: readonly WindowInfo[], x: number, y: number) =>
    windows.find(
      (w) =>
        x >= w.bounds.x &&
        x < w.bounds.x + w.bounds.width &&
        y >= w.bounds.y &&
        y < w.bounds.y + w.bounds.height
    ) ?? null,
  resolveWindowListHelperPath: () => null
}));

vi.mock("../../capture/cursor-sample", () => ({
  resolveCursorLayerForRect: mocks.resolveCursorLayerForRect,
  sampleCursor: async () => null
}));

vi.mock("../../capture/cursor-capture-settings", () => ({
  startCursorSampleIfEnabled: () =>
    mocks.cursorSample === null
      ? null
      : Promise.resolve({
          pngBytes: Buffer.alloc(0),
          pixelWidth: 32,
          pixelHeight: 32,
          pointWidth: 16,
          pointHeight: 16,
          hotspotX: 0,
          hotspotY: 0,
          ...mocks.cursorSample
        })
}));

vi.mock("../../clipboard-image-buffer", () => ({
  clipboardImageBufferFormats: () => [],
  ingestImageBufferToTempPng: async () => ({
    tempPath: "/tmp/clipboard.png",
    devicePixelRatio: 1
  }),
  writeFirstDecodableClipboardBufferToPng: async () => ({
    ok: false,
    failures: []
  })
}));

vi.mock("../../events", () => ({
  broadcastCapturesChanged: mocks.broadcastCapturesChanged
}));

vi.mock("../../float-over", () => ({
  releaseFloatOverDock: () => undefined,
  setFloatOverState: mocks.setFloatOverState
}));

vi.mock("../../tray", () => ({
  hideTrayPopoverIfVisible: () => undefined,
  setTrayCountdown: () => undefined
}));

vi.mock("../../window", () => ({
  findMainLibraryWindow: mocks.findMainLibraryWindow,
  scheduleDockReclaim: mocks.scheduleDockReclaim
}));

vi.mock("../codex-handlers", () => ({
  maybeEnqueueCaptureEnrichment: () => undefined
}));

vi.mock("../../persistence/captures-repo", () => ({
  getCaptureById: () => null,
  insertCapture: () => undefined
}));

vi.mock("../../persistence/source-store", () => ({
  ensureEffectiveSrcPath: async () => ""
}));

vi.mock("../../persistence/bundle-store", () => ({
  persistCaptureFromTempV2: mocks.persistCaptureFromTempV2
}));

vi.mock("../../persistence/enrichment-repo", () => ({
  getCaptureEnrichment: () => null
}));

vi.mock("../../render/coordinator", () => ({
  renderViaCoordinator: async () => ({ cachePath: "", byteSize: 0, fromCache: false })
}));

vi.mock("../../render/file-alias", () => ({
  prepareRenderedFileAlias: async () => ""
}));

vi.mock("../../render/image-presets", () => ({
  resolveImagePresetFile: async () => ({ path: "", byteSize: 0, fromCache: false }),
  targetWidthForImagePreset: () => 1
}));

vi.mock("../settings-handlers", () => ({
  getActiveExportStrategy: async () => "balanced",
  readDesktopSettings: async () => ({
    recording: { imageCaptureCursor: false }
  })
}));

const { bus } = await import("../../command-bus");
const { registerCaptureHandlers } = await import("../capture-handlers");

registerCaptureHandlers({ includeSaveAs: false });

function record(id: string): CaptureRecord {
  return {
    id,
    kind: "image",
    captured_at: "2026-12-04T18:00:00.000Z",
    legacy_src_path: null,
    bundle_path: `/captures/${id}.pwrsnap`,
    flat_png_path: `/captures/${id}.png`,
    bundle_modified_at: null,
    bundle_format_version: 2,
    bundle_edits_version: 0,
    width_px: 100,
    height_px: 100,
    device_pixel_ratio: 1,
    byte_size: 1000,
    sha256: `sha-${id}`,
    source_app_bundle_id: null,
    source_app_name: null,
    source_window_title: null,
    edits_version: 0,
    deleted_at: null,
    has_alpha: false,
    video: null
  };
}

function display(id: number, x: number, y: number): FakeDisplay {
  return { id, bounds: { x, y, width: 1000, height: 800 }, scaleFactor: 1 };
}

type Outcome = "ok" | "captureFail" | "persistFail";

// Every event the handler causes, in order, so the oracle can check what
// was on screen when each display was shot.
type Event =
  | { type: "capture"; displayId: number }
  | { type: "float"; kind: string; captureId?: string }
  | { type: "persist"; id: string; set: { setId: string; setIndex: number } | undefined }
  | { type: "delete"; id: string };

const log: Event[] = [];
const deleted = new Set<string>();
bus.register("library:delete", async (req) => {
  log.push({ type: "delete", id: req.id });
  deleted.add(req.id);
  return { ok: true, value: undefined };
});

function arm(outcomeById: Map<number, Outcome>, wrap: <T>(v: T) => Promise<T> = (v) => Promise.resolve(v)): void {
  vi.clearAllMocks();
  log.length = 0;
  deleted.clear();
  mocks.guardScreenCapture.mockResolvedValue(null);
  mocks.ensureCapturesDirReady.mockResolvedValue(null);
  mocks.resolveCursorLayerForRect.mockResolvedValue(undefined);
  mocks.runWithCapturesDirFallback.mockImplementation(
    async (operation: (outputDir: string) => Promise<unknown>) => operation("/captures")
  );
  mocks.setFloatOverState.mockImplementation((state: { kind: string; captureId?: string }) => {
    log.push({ type: "float", kind: state.kind, ...(state.captureId ? { captureId: state.captureId } : {}) });
  });
  mocks.captureScreen.mockImplementation((displayId: number) => {
    log.push({ type: "capture", displayId });
    const outcome = outcomeById.get(displayId) ?? "ok";
    return wrap(
      outcome === "captureFail"
        ? { ok: false, reason: "capture_failed", message: "stub" }
        : { ok: true, tempPath: `/tmp/display-${displayId}.png` }
    );
  });
  let n = 0;
  mocks.persistCaptureFromTempV2.mockImplementation(
    async (args: { tempPath: string; set?: { setId: string; setIndex: number } }) => {
      const displayId = Number(/display-(\d+)/.exec(args.tempPath)![1]);
      if (outcomeById.get(displayId) === "persistFail") throw new Error("disk full");
      const id = `cap_${displayId}_${(n += 1)}`;
      log.push({ type: "persist", id, set: args.set });
      return { record: record(id) };
    }
  );
}

const layoutArb = fc.uniqueArray(
  fc.record({ x: fc.integer({ min: -3000, max: 3000 }), y: fc.integer({ min: -1500, max: 1500 }) }),
  { minLength: 1, maxLength: 4, selector: (p) => `${p.x},${p.y}` }
);
const outcomeArb = fc.constantFrom<Outcome>("ok", "ok", "ok", "captureFail", "persistFail");

function leftToRight(displays: readonly FakeDisplay[]): number[] {
  return [...displays].sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y).map((d) => d.id);
}

// The handler waits 50 ms for the compositor after hiding PwrSnap's
// chrome. Fake setTimeout so hundreds of runs take no real time; each
// test advances the clock itself.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterAll(() => {
  vi.useRealTimers();
});

/** Advance fake time until `done` settles. */
async function drive<T>(done: Promise<T>): Promise<T> {
  let settled = false;
  void done.finally(() => {
    settled = true;
  });
  while (!settled) await vi.advanceTimersByTimeAsync(10);
  return done;
}

describe("capture:allScreens split — model", () => {
  test("all or nothing, left to right, toast only on success", async () => {
    await fc.assert(
      fc.asyncProperty(layoutArb, fc.array(outcomeArb, { minLength: 4, maxLength: 4 }), async (positions, outcomes) => {
        mocks.displays = positions.map((p, i) => display(i + 1, p.x, p.y));
        const order = leftToRight(mocks.displays);
        const outcomeById = new Map(order.map((id, i) => [id, outcomes[i]!] as const));
        arm(outcomeById);

        const result = await drive(bus.dispatch("capture:allScreens", { mode: "split" }, { principal: "ipc" }));

        const failAt = order.findIndex((id) => outcomeById.get(id) !== "ok");
        const shot = log.flatMap((e) => (e.type === "capture" ? [e.displayId] : []));
        const persisted = log.flatMap((e) => (e.type === "persist" ? [e] : []));
        const live = persisted.filter((p) => !deleted.has(p.id));
        const shown = log.flatMap((e) => (e.type === "float" && e.kind === "show-loaded" ? [e] : []));

        // 3. Left to right, stopping at the first failure.
        expect(shot).toEqual(failAt === -1 ? order : order.slice(0, failAt + 1));
        if (failAt === -1) {
          // 1. Everything saved, one group when N >= 2.
          expect(result.ok).toBe(true);
          expect(live).toHaveLength(order.length);
          if (order.length >= 2) {
            expect(new Set(live.map((p) => p.set?.setId)).size).toBe(1);
            expect(live.map((p) => p.set?.setIndex)).toEqual(order.map((_, i) => i));
          } else {
            expect(live[0]!.set).toBeUndefined();
          }
          // 2. One toast, on the first member.
          expect(shown).toEqual([{ type: "float", kind: "show-loaded", captureId: live[0]!.id }]);
        } else {
          // 1. Nothing left live; each saved member rolled back exactly once.
          expect(result.ok).toBe(false);
          expect(live).toEqual([]);
          const deletes = log.flatMap((e) => (e.type === "delete" ? [e.id] : []));
          expect([...deletes].sort()).toEqual(persisted.map((p) => p.id).sort());
          // 2. No toast for a failed run.
          expect(shown).toEqual([]);
        }
      }),
      { numRuns: 120 }
    );
  }, 120_000);

  // The second run is another split, or a Full Screen grab of the
  // leftmost display (the other no-selector capture that shares the hide).
  const secondArb = fc.constantFrom<"split" | "fullScreen">("split", "fullScreen");

  async function overlapRuns(
    positions: readonly { x: number; y: number }[],
    second: "split" | "fullScreen",
    s: fc.Scheduler
  ): Promise<void> {
    mocks.displays = positions.map((p, i) => display(i + 1, p.x, p.y));
    const n = mocks.displays.length;
    arm(new Map(), (v) => s.schedule(Promise.resolve(v)));

    let settled = false;
    const runs = Promise.all([
      bus.dispatch("capture:allScreens", { mode: "split" }, { principal: "ipc" }),
      second === "split"
        ? bus.dispatch("capture:allScreens", { mode: "split" }, { principal: "ipc" })
        : bus.dispatch("capture:fullScreen", { displayId: leftToRight(mocks.displays)[0]! }, { principal: "ipc" })
    ]).finally(() => {
      settled = true;
    });
    // Let every continuation run (and schedule its next shot) before the
    // scheduler picks which pending shot completes next, so one run can
    // get ahead of the other. Fake time moves only when no shot is pending
    // (the 50 ms chrome-hide wait).
    while (!settled) {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      if (s.count() > 0) await s.waitOne();
      else await vi.advanceTimersByTimeAsync(10);
    }
    const [a, b] = await runs;
    expect(a.ok && b.ok).toBe(true);

    const persisted = log.flatMap((e) => (e.type === "persist" ? [e] : []));
    expect(persisted).toHaveLength(second === "split" ? 2 * n : n + 1);
    // Groups never mix: each set is one complete 0..N-1 run.
    const groups = new Map<string, number[]>();
    for (const p of persisted) {
      if (p.set === undefined) continue;
      groups.set(p.set.setId, [...(groups.get(p.set.setId) ?? []), p.set.setIndex]);
    }
    const expectedGroups = n < 2 ? 0 : second === "split" ? 2 : 1;
    expect(groups.size).toBe(expectedGroups);
    for (const idx of groups.values()) expect([...idx].sort()).toEqual([...Array(n).keys()]);

    // 4. A toast is up from a show-loaded until the next cancel (every
    // run hides PwrSnap's chrome with one before it shoots). No display
    // may be shot while a toast is up: it would land in the capture.
    let toastUp = false;
    for (const e of log) {
      if (e.type === "float") toastUp = e.kind === "show-loaded";
      if (e.type === "capture") expect(toastUp, JSON.stringify(log)).toBe(false);
    }
  }

  test("overlapping runs: groups never mix, and no toast is on screen while a display is shot", async () => {
    await fc.assert(
      fc.asyncProperty(layoutArb, secondArb, fc.scheduler(), overlapRuns),
      { numRuns: 80 }
    );
  }, 120_000);

  // Shrunk counterexample: two displays, two split runs. Run A shot both
  // displays and opened its toast; run B then shot display 1 with A's
  // toast on screen.
  test("regression: a second split run shot a display under the first run's toast", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constant([{ x: -92, y: -658 }, { x: -701, y: 108 }]),
        fc.constant<"split">("split"),
        fc.scheduler(),
        overlapRuns
      ),
      { numRuns: 40 }
    );
  }, 60_000);
});
