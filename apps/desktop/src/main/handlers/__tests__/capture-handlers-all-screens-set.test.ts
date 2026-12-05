// `capture:allScreens` split mode: one capture per display, saved as a
// capture SET (one Library group) when there are two or more displays,
// ordered left to right by display position. Electron, screencapture and
// persistence are faked; the real handler decides what crosses the
// `persistCaptureFromTempV2` boundary and in what order.

import fc from "fast-check";
import { beforeEach, describe, expect, test, vi } from "vitest";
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

function display(id: number, x: number, y: number, scaleFactor = 1): FakeDisplay {
  return { id, bounds: { x, y, width: 1000, height: 800 }, scaleFactor };
}

/** The display each saved capture came from, in save order, with its set claim. */
async function splitAll(): Promise<{
  ok: boolean;
  saved: { displayId: number; set: { setId: string; setIndex: number } | undefined }[];
}> {
  vi.clearAllMocks();
  const shot: number[] = [];
  mocks.captureScreen.mockImplementation(async (displayId: number) => {
    shot.push(displayId);
    return { ok: true, tempPath: `/tmp/display-${displayId}.png` };
  });
  let n = 0;
  mocks.persistCaptureFromTempV2.mockImplementation(async () => ({
    record: record(`cap_all_${(n += 1)}`)
  }));
  const result = await bus.dispatch("capture:allScreens", { mode: "split" }, { principal: "ipc" });
  const calls = mocks.persistCaptureFromTempV2.mock.calls.map(
    (c) => c[0] as { set?: { setId: string; setIndex: number } }
  );
  return {
    ok: result.ok,
    saved: calls.map((call, i) => ({ displayId: shot[i]!, set: call.set }))
  };
}

beforeEach(() => {
  mocks.guardScreenCapture.mockResolvedValue(null);
  mocks.ensureCapturesDirReady.mockResolvedValue(null);
  mocks.resolveCursorLayerForRect.mockResolvedValue(undefined);
  mocks.runWithCapturesDirFallback.mockImplementation(
    async (operation: (outputDir: string) => Promise<unknown>) => operation("/captures")
  );
});

describe("capture:allScreens — split", () => {
  test("two displays save as one group, left display first, toast on the first", async () => {
    // Enumerated right-hand display first, the way the OS may list them.
    mocks.displays = [display(2, 1440, 0), display(1, 0, 0, 2)];
    const { ok, saved } = await splitAll();

    expect(ok).toBe(true);
    expect(saved.map((s) => s.displayId)).toEqual([1, 2]);
    const setId = saved[0]!.set?.setId;
    expect(typeof setId).toBe("string");
    expect(setId!.length).toBeGreaterThan(0);
    expect(saved.map((s) => s.set)).toEqual([
      { setId, setIndex: 0 },
      { setId, setIndex: 1 }
    ]);
    expect(mocks.setFloatOverState).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "show-loaded", captureId: "cap_all_1" })
    );
  });

  test("one display is an ordinary snap, not a group of one", async () => {
    mocks.displays = [display(7, 0, 0)];
    const { ok, saved } = await splitAll();
    expect(ok).toBe(true);
    expect(saved).toEqual([{ displayId: 7, set: undefined }]);
  });

  test("any layout: one capture per display; 2+ share one group indexed left to right", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({ x: fc.integer({ min: -4000, max: 4000 }), y: fc.integer({ min: -2000, max: 2000 }) }),
          { minLength: 1, maxLength: 4, selector: (p) => `${p.x},${p.y}` }
        ),
        async (positions) => {
          mocks.displays = positions.map((p, i) => display(i + 1, p.x, p.y));
          const { ok, saved } = await splitAll();
          expect(ok).toBe(true);
          // Oracle: sort by (x, y) — the physical left-to-right order.
          const expected = [...mocks.displays]
            .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
            .map((d) => d.id);
          expect(saved.map((s) => s.displayId)).toEqual(expected);
          if (positions.length === 1) {
            expect(saved[0]!.set).toBeUndefined();
            return;
          }
          const ids = new Set(saved.map((s) => s.set?.setId));
          expect(ids.size).toBe(1);
          expect([...ids][0]).toEqual(expect.any(String));
          expect(saved.map((s) => s.set?.setIndex)).toEqual(saved.map((_, i) => i));
        }
      ),
      { numRuns: 40 }
    );
  }, 60_000);

  test("stitched stays one capture with no group", async () => {
    mocks.displays = [display(1, 0, 0), display(2, 1000, 0)];
    vi.clearAllMocks();
    mocks.captureScreen.mockImplementation(async (displayId: number) => ({
      ok: true,
      tempPath: `/tmp/display-${displayId}.png`
    }));
    mocks.persistCaptureFromTempV2.mockImplementation(async () => ({ record: record("cap_stitched") }));
    const result = await bus.dispatch("capture:allScreens", { mode: "stitched" }, { principal: "ipc" });
    expect(result.ok).toBe(true);
    expect(mocks.persistCaptureFromTempV2).toHaveBeenCalledTimes(1);
    expect((mocks.persistCaptureFromTempV2.mock.calls[0]![0] as { set?: unknown }).set).toBeUndefined();
  });
});
