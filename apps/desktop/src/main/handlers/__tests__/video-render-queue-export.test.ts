// Main-process verification for cache-verified preset metrics, strictly
// cache-only ready-file verbs (video:resolveCachedExport, video:saveExport,
// video:revealExport, clipboard:copyVideoFile/video:prepareDrag with cacheOnly),
// and stale cache-key refusal.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord } from "@pwrsnap/shared";
import { AUDIO_PIPELINE_VERSION } from "../../recording/recording-audio";

const mocks = vi.hoisted(() => ({
  root: "",
  capture: null as CaptureRecord | null,
  lookupExport: vi.fn((_key: unknown): unknown => null),
  readRecordingSettings: vi.fn(async (): Promise<Record<string, unknown>> => ({
    mp4IncludeMicrophone: true,
    mp4IncludeSystemAudio: false
  })),
  showSaveDialog: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({
    canceled: true
  })),
  showItemInFolder: vi.fn(),
  publishRenderedFile: vi.fn(async (_src: string, _dst: string) => undefined)
}));

vi.mock("electron", (): Partial<typeof import("electron")> => ({
  systemPreferences: {
    getMediaAccessStatus: () => "granted"
  } as unknown as typeof import("electron").systemPreferences,
  shell: {
    openExternal: async () => undefined,
    showItemInFolder: (path: string) => mocks.showItemInFolder(path)
  } as unknown as typeof import("electron").shell,
  dialog: {
    showSaveDialog: (...args: unknown[]) => mocks.showSaveDialog(...(args as []))
  } as unknown as typeof import("electron").dialog,
  BrowserWindow: {
    getAllWindows: () => [],
    fromId: () => null,
    getFocusedWindow: () => null
  } as unknown as typeof import("electron").BrowserWindow
}));

vi.mock("../../window", () => ({
  findMainLibraryWindow: () => null
}));

vi.mock("../../persistence/captures-repo", () => ({
  getCaptureById: () => mocks.capture
}));

vi.mock("../../persistence/enrichment-repo", () => ({
  getCaptureEnrichment: () => ({
    acceptedFilenameStem: "demo-recording",
    suggestedFilenameStem: null
  })
}));

vi.mock("../../persistence/video-repo", () => ({
  getVideoMetadata: () => null,
  lookupExport: (key: unknown) => mocks.lookupExport(key),
  normalizeRange: (range: { start: number; end: number }) => range,
  setDefaultRange: () => undefined,
  recordExport: () => undefined
}));

vi.mock("../../recording/recording-service", () => ({
  getRecordingService: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    restart: vi.fn(),
    isActive: () => false
  })
}));

vi.mock("../../recording/video-poster", () => ({
  ensureVideoPoster: async () => "/tmp/poster.png"
}));

vi.mock("../../settings/desktop-settings-store", () => ({
  getDesktopSettingsStore: () => ({ readDomain: mocks.readRecordingSettings })
}));

vi.mock("../../render/file-alias", () => ({
  prepareRenderedFileAlias: async (_path: string, displayName: string) =>
    join(mocks.root, "alias", displayName)
}));

vi.mock("../../render/publish-rendered-file", () => ({
  publishRenderedFile: (src: string, dst: string) => mocks.publishRenderedFile(src, dst)
}));

const { bus } = await import("../../command-bus");
const { registerRecordingHandlers } = await import("../recording-handlers");

registerRecordingHandlers({ includeSaveExport: true });

function makeHeavyVideoCapture(): CaptureRecord {
  return {
    id: "cap-heavy",
    kind: "video",
    captured_at: "2026-12-01T12:00:00.000Z",
    legacy_src_path: "/tmp/heavy-source.mp4",
    bundle_path: null,
    flat_png_path: null,
    bundle_modified_at: null,
    bundle_format_version: 1,
    bundle_edits_version: 0,
    width_px: 1512,
    height_px: 982,
    device_pixel_ratio: 2,
    byte_size: 40_000_000,
    sha256: "sha-heavy",
    edits_version: 0,
    source_app_bundle_id: "com.example.demo",
    source_app_name: "Demo",
    source_window_title: "Product Walkthrough",
    has_alpha: false,
    deleted_at: null,
    video: {
      durationSec: 300,
      containerFormat: "mp4",
      hasSystemAudio: true,
      hasMicrophoneAudio: true,
      requestedSystemAudio: true,
      requestedMicrophone: true,
      defaultRange: { start: 0, end: 300 },
      segments: [
        { start: 0, end: 100 },
        { start: 110, end: 210 },
        { start: 220, end: 300 }
      ],
      previewPath: null,
      previewStatus: "ready"
    }
  } as CaptureRecord;
}

describe("video render-queue main handlers and cache-only verification", () => {
  beforeAll(() => {
    mocks.root = mkdtempSync(join(tmpdir(), "pwrsnap-export-ux-"));
  });

  afterAll(() => {
    if (mocks.root) rmSync(mocks.root, { recursive: true, force: true });
  });

  beforeEach(() => {
    mocks.capture = makeHeavyVideoCapture();
    mocks.lookupExport.mockReset();
    mocks.lookupExport.mockReturnValue(null);
    mocks.showSaveDialog.mockReset();
    mocks.showSaveDialog.mockResolvedValue({ canceled: true });
    mocks.showItemInFolder.mockReset();
    mocks.publishRenderedFile.mockReset();
  });

  test("video:presetMetrics marks uncached heavy edits render-first and rejects missing/stale disk files", async () => {
    // Missing on-disk file must NOT claim fromCache: true even if SQLite has a row.
    mocks.lookupExport.mockReturnValue({
      path: join(mocks.root, `missing.high.gop60-${AUDIO_PIPELINE_VERSION}.s0m1.mp4`),
      byteSize: 9_000_000,
      durationSec: 280,
      widthPx: 1512,
      heightPx: 982,
      fromCache: true
    });
    const missingRes = await bus.dispatch(
      "video:presetMetrics",
      { captureId: "cap-heavy" },
      { principal: "ipc" }
    );
    expect(missingRes.ok).toBe(true);
    if (!missingRes.ok) return;
    const mp4HighMissing = missingRes.value.metrics.find(
      (m) => m.format === "mp4" && m.preset === "high"
    );
    expect(mp4HighMissing?.fromCache).toBe(false);
    expect(mp4HighMissing?.requiresExplicitRender).toBe(true);
    expect(mp4HighMissing?.estimatedRenderMs).toBeGreaterThan(1_000);
    expect(typeof mp4HighMissing?.cacheKey).toBe("string");
    expect(missingRes.value.mp4Audio).toEqual({
      includeMicrophone: true,
      includeSystemAudio: false
    });

    // Existing on-disk file with current encoder token flips to exact immediate cache hit.
    const realFile = join(mocks.root, `cached.high.gop60-${AUDIO_PIPELINE_VERSION}.s0m1.mp4`);
    writeFileSync(realFile, Buffer.alloc(4096, 1));
    mocks.lookupExport.mockImplementation((lookup) => {
      const q = lookup as { format: string; preset: string };
      if (q.format === "mp4" && q.preset === "high") {
        return { path: realFile, byteSize: 4096, durationSec: 280, widthPx: 1512, heightPx: 982, fromCache: true };
      }
      return null;
    });
    const hitRes = await bus.dispatch(
      "video:presetMetrics",
      { captureId: "cap-heavy" },
      { principal: "ipc" }
    );
    expect(hitRes.ok).toBe(true);
    if (!hitRes.ok) return;
    const mp4HighHit = hitRes.value.metrics.find(
      (m) => m.format === "mp4" && m.preset === "high"
    );
    expect(mp4HighHit?.fromCache).toBe(true);
    expect(mp4HighHit?.requiresExplicitRender).toBe(false);
    expect(mp4HighHit?.estimatedRenderMs).toBe(0);
  });

  test("video:saveExport and video:revealExport require an exact verified cache hit and refuse stale keys", async () => {
    const metricsRes = await bus.dispatch(
      "video:presetMetrics",
      { captureId: "cap-heavy" },
      { principal: "ipc" }
    );
    if (!metricsRes.ok) throw new Error("metrics failed");
    const highCacheKey = metricsRes.value.metrics.find(
      (m) => m.format === "mp4" && m.preset === "high"
    )!.cacheKey!;

    // Cache miss → refuses without starting FFmpeg.
    const uncachedSave = await bus.dispatch(
      "video:saveExport",
      { captureId: "cap-heavy", format: "mp4", preset: "high", expectedCacheKey: highCacheKey },
      { principal: "ipc" }
    );
    expect(uncachedSave).toMatchObject({
      ok: false,
      error: { code: "video_export_not_cached" }
    });
    expect(mocks.showSaveDialog).not.toHaveBeenCalled();

    // Put exact cached file on disk.
    const realFile = join(mocks.root, `ready.high.gop60-${AUDIO_PIPELINE_VERSION}.s0m1.mp4`);
    writeFileSync(realFile, Buffer.from("rendered-mp4-bytes"));
    mocks.lookupExport.mockReturnValue({
      path: realFile,
      byteSize: 18,
      durationSec: 280,
      widthPx: 1512,
      heightPx: 982,
      fromCache: true
    });

    // Changed audio/preset/edit with old expectedCacheKey → refused as stale!
    const staleReveal = await bus.dispatch(
      "video:revealExport",
      {
        captureId: "cap-heavy",
        format: "mp4",
        preset: "high",
        audio: { includeMicrophone: false, includeSystemAudio: false },
        expectedCacheKey: highCacheKey
      },
      { principal: "ipc" }
    );
    expect(staleReveal).toMatchObject({
      ok: false,
      error: { code: "video_export_stale" }
    });
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();

    // Exact match → Reveal works immediately.
    const okReveal = await bus.dispatch(
      "video:revealExport",
      {
        captureId: "cap-heavy",
        format: "mp4",
        preset: "high",
        expectedCacheKey: highCacheKey
      },
      { principal: "ipc" }
    );
    expect(okReveal.ok).toBe(true);
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(
      join(mocks.root, "alias", "demo-recording-high.mp4")
    );

    // Exact match → Save As publishes the already-rendered file.
    const saveTarget = join(mocks.root, "exported-final.mp4");
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: saveTarget });
    const okSave = await bus.dispatch(
      "video:saveExport",
      {
        captureId: "cap-heavy",
        format: "mp4",
        preset: "high",
        expectedCacheKey: highCacheKey
      },
      { principal: "ipc" }
    );
    expect(okSave).toEqual({ ok: true, value: { path: saveTarget } });
    expect(mocks.publishRenderedFile).toHaveBeenCalledWith(realFile, saveTarget);
  });
});
