// CPU-limited real FFmpeg integration for the Library export UX contract:
//   • quick clip (immediate threshold + real encode + cache hit)
//   • heavy multi-cut edit (render-first threshold + progress + cache hit)
//   • changed edit/preset/audio produces distinct #858 cache identity and
//     cache-only resolution refuses stale keys
//   • cancellation and retry through #858's AbortSignal + progress observer
//
// Uses scratch mkdtempSync(tmpdir()) only and `-threads 1` during synthetic
// fixture creation so local test runs never saturate CPU.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  estimateVideoRenderEffort,
  videoKeptDurationSec,
  type CaptureRecord,
  type VideoCaptureMetadata,
  type VideoRange
} from "@pwrsnap/shared";

const state = vi.hoisted(() => ({
  root: "",
  cacheRows: new Map<string, { path: string; byteSize: number }>()
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => resolve("apps/desktop"),
    getPath: () => state.root
  }
}));

vi.mock("../../persistence/paths", () => ({
  getCacheRoot: () => state.root
}));

function cacheRowKey(q: {
  captureId: string;
  range: VideoRange;
  segmentsKey?: string;
  format: string;
  preset: string;
  audio: { includeSystemAudio: boolean; includeMicrophone: boolean };
}): string {
  return [
    q.captureId,
    q.format,
    q.preset,
    q.range.start.toFixed(3),
    q.range.end.toFixed(3),
    q.segmentsKey ?? "",
    q.audio.includeSystemAudio ? 1 : 0,
    q.audio.includeMicrophone ? 1 : 0
  ].join("|");
}

vi.mock("../../persistence/video-repo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../persistence/video-repo")>()),
  lookupExport: (q: Parameters<typeof cacheRowKey>[0] & { durationSec?: number }) => {
    const row = state.cacheRows.get(cacheRowKey(q));
    if (row === undefined) return null;
    return {
      path: row.path,
      byteSize: row.byteSize,
      durationSec: q.durationSec ?? q.range.end - q.range.start,
      widthPx: 0,
      heightPx: 0,
      fromCache: true
    };
  },
  recordExport: (input: Parameters<typeof cacheRowKey>[0] & { path: string; byteSize: number }) => {
    state.cacheRows.set(cacheRowKey(input), { path: input.path, byteSize: input.byteSize });
  }
}));

vi.mock("../../persistence/captures-repo", () => ({
  getCaptureById: () => currentRecord
}));

vi.mock("../../settings/desktop-settings-store", () => ({
  getDesktopSettingsStore: () => ({
    readDomain: async () => ({ mp4IncludeMicrophone: false, mp4IncludeSystemAudio: true })
  })
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} })
}));

import { resolveFfmpegPath } from "../ffmpeg-resolver";
import {
  exportVideoRange,
  lookupVerifiedCachedExport,
  videoExportCacheKey,
  type VideoExportProgressUpdate
} from "../recording-exporter";
import { resolveVideoExport } from "../video-export-resolver";

const ffmpeg = resolveFfmpegPath();
let quickSrc = "";
let multiCutSrc = "";
let currentRecord: CaptureRecord | null = null;

function runFfmpegSync(args: string[]): void {
  execFileSync(
    ffmpeg!,
    ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-threads", "1", ...args],
    { timeout: 30_000 }
  );
}

function makeRecord(
  id: string,
  srcPath: string,
  widthPx: number,
  heightPx: number,
  video: VideoCaptureMetadata
): CaptureRecord {
  return {
    id,
    kind: "video",
    captured_at: "2026-12-01T12:00:00.000Z",
    legacy_src_path: srcPath,
    bundle_path: null,
    flat_png_path: null,
    bundle_modified_at: null,
    bundle_format_version: 1,
    bundle_edits_version: 0,
    width_px: widthPx,
    height_px: heightPx,
    device_pixel_ratio: 1,
    byte_size: statSync(srcPath).size,
    sha256: `sha-${id}`,
    edits_version: 0,
    source_app_bundle_id: "com.example.test",
    source_app_name: "TestApp",
    source_window_title: "Fixture",
    has_alpha: false,
    deleted_at: null,
    video
  } as CaptureRecord;
}

const mp4EncoderSupported = process.platform === "darwin" || process.platform === "win32";

describe.skipIf(ffmpeg === null)("Library export UX real FFmpeg integration (CPU-limited)", () => {
  beforeAll(() => {
    state.root = mkdtempSync(join(tmpdir(), "pwrsnap-export-queue-ffmpeg-"));
    quickSrc = join(state.root, "quick-2s.mp4");
    runFfmpegSync([
      "-f", "lavfi", "-i", "testsrc2=s=320x180:r=15:d=2",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "5", "-c:a", "aac",
      quickSrc
    ]);

    multiCutSrc = join(state.root, "multi-cut-12s.mp4");
    runFfmpegSync([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=15:d=12",
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=12",
      "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "5", "-c:a", "aac",
      multiCutSrc
    ]);
  }, 30_000);

  afterAll(() => {
    if (state.root) rmSync(state.root, { recursive: true, force: true });
  });

  beforeEach(() => {
    state.cacheRows.clear();
  });

  test.skipIf(!mp4EncoderSupported)("quick clip is immediate, encodes cleanly, and populates an exact cache hit", async () => {
    const video: VideoCaptureMetadata = {
      durationSec: 2,
      containerFormat: "mp4",
      hasSystemAudio: true,
      hasMicrophoneAudio: false,
      requestedSystemAudio: true,
      requestedMicrophone: false,
      defaultRange: { start: 0, end: 2 },
      segments: [{ start: 0, end: 2 }],
      previewPath: null,
      previewStatus: "ready"
    };
    const record = makeRecord("quick-clip", quickSrc, 320, 180, video);
    currentRecord = record;

    const beforeEffort = estimateVideoRenderEffort({
      format: "mp4",
      preset: "med",
      sourceWidthPx: 320,
      sourceHeightPx: 180,
      durationSec: 2,
      spanCount: 1,
      hasAudio: true,
      hasPresenter: false,
      fromCache: false
    });
    expect(beforeEffort.mode).toBe("immediate");

    const rendered = await exportVideoRange({
      record,
      video,
      format: "mp4",
      preset: "med",
      range: { start: 0, end: 2 },
      audio: { includeSystemAudio: true, includeMicrophone: false }
    });
    expect(rendered.fromCache).toBe(false);
    expect(rendered.byteSize).toBeGreaterThan(0);
    expect(typeof rendered.cacheKey).toBe("string");

    const cached = await lookupVerifiedCachedExport({
      record,
      format: "mp4",
      preset: "med",
      range: { start: 0, end: 2 },
      audio: { includeSystemAudio: true, includeMicrophone: false }
    });
    expect(cached).not.toBeNull();
    expect(cached?.fromCache).toBe(true);
    expect(cached?.cacheKey).toBe(rendered.cacheKey);
  }, 20_000);

  test.skipIf(!mp4EncoderSupported)("heavy 10-cut edit requires explicit render, streams progress, caches cleanly, and refuses stale edit/preset/audio", async () => {
    // 10 cuts (11 kept spans) across the 12s synthetic clip.
    const spans: VideoRange[] = Array.from({ length: 11 }, (_, i) => ({
      start: Number((i * 1.05).toFixed(2)),
      end: Number((i * 1.05 + 0.85).toFixed(2))
    }));
    const outer = { start: spans[0]!.start, end: spans.at(-1)!.end };
    const video: VideoCaptureMetadata = {
      durationSec: 12,
      containerFormat: "mp4",
      hasSystemAudio: true,
      hasMicrophoneAudio: false,
      requestedSystemAudio: true,
      requestedMicrophone: false,
      defaultRange: outer,
      segments: spans,
      previewPath: null,
      previewStatus: "ready"
    };
    const record = makeRecord("heavy-10-cut", multiCutSrc, 640, 360, video);
    currentRecord = record;

    const beforeEffort = estimateVideoRenderEffort({
      format: "mp4",
      preset: "high",
      sourceWidthPx: 640,
      sourceHeightPx: 360,
      durationSec: videoKeptDurationSec(spans),
      spanCount: spans.length,
      hasAudio: true,
      hasPresenter: false,
      fromCache: false
    });
    expect(beforeEffort.mode).toBe("render-first");

    const updates: VideoExportProgressUpdate[] = [];
    const rendered = await exportVideoRange({
      record,
      video,
      format: "mp4",
      preset: "high",
      range: outer,
      spans,
      audio: { includeSystemAudio: true, includeMicrophone: false },
      progress: {
        runId: "run-heavy-1",
        emit: (u) => updates.push(u)
      }
    });
    expect(rendered.fromCache).toBe(false);
    expect(rendered.byteSize).toBeGreaterThan(0);
    expect(updates.some((u) => u.phase === "encoding")).toBe(true);
    expect(updates.at(-1)).toEqual({ phase: "done", ratio: 1, outcome: "succeeded" });

    // Once cached, exact cache hit is immediate and cacheOnly resolution succeeds.
    const afterEffort = estimateVideoRenderEffort({
      format: "mp4",
      preset: "high",
      sourceWidthPx: 640,
      sourceHeightPx: 360,
      durationSec: videoKeptDurationSec(spans),
      spanCount: spans.length,
      hasAudio: true,
      hasPresenter: false,
      fromCache: true
    });
    expect(afterEffort.mode).toBe("immediate");

    const exactHit = await resolveVideoExport(
      {
        captureId: record.id,
        format: "mp4",
        preset: "high",
        range: outer,
        segments: spans,
        audio: { includeSystemAudio: true, includeMicrophone: false },
        cacheOnly: true,
        expectedCacheKey: rendered.cacheKey
      }
    );
    expect(exactHit.ok).toBe(true);

    // Changed edit (drop one span), changed preset (med), or changed audio (silent)
    // must NEVER deliver the old cached file.
    const changedEdit = await resolveVideoExport({
      captureId: record.id,
      format: "mp4",
      preset: "high",
      segments: spans.slice(0, 9),
      audio: { includeSystemAudio: true, includeMicrophone: false },
      cacheOnly: true,
      expectedCacheKey: rendered.cacheKey
    });
    expect(changedEdit).toMatchObject({ ok: false, error: { kind: "stale" } });

    const changedPreset = await resolveVideoExport({
      captureId: record.id,
      format: "mp4",
      preset: "med",
      segments: spans,
      audio: { includeSystemAudio: true, includeMicrophone: false },
      cacheOnly: true,
      expectedCacheKey: rendered.cacheKey
    });
    expect(changedPreset).toMatchObject({ ok: false, error: { kind: "stale" } });

    const changedAudio = await resolveVideoExport({
      captureId: record.id,
      format: "mp4",
      preset: "high",
      segments: spans,
      audio: { includeSystemAudio: false, includeMicrophone: false },
      cacheOnly: true,
      expectedCacheKey: rendered.cacheKey
    });
    expect(changedAudio).toMatchObject({ ok: false, error: { kind: "stale" } });
  }, 30_000);

  test("cancellation leaves no poisoned cache entry and retry succeeds cleanly", async () => {
    const video: VideoCaptureMetadata = {
      durationSec: 12,
      containerFormat: "mp4",
      hasSystemAudio: true,
      hasMicrophoneAudio: false,
      requestedSystemAudio: true,
      requestedMicrophone: false,
      defaultRange: { start: 0, end: 12 },
      segments: [{ start: 0, end: 12 }],
      previewPath: null,
      previewStatus: "ready"
    };
    const record = makeRecord("cancel-retry", multiCutSrc, 640, 360, video);
    currentRecord = record;

    const controller = new AbortController();
    const cancelUpdates: VideoExportProgressUpdate[] = [];
    const cancelledPromise = exportVideoRange({
      record,
      video,
      format: "gif",
      preset: "med",
      range: { start: 0, end: 12 },
      audio: { includeSystemAudio: false, includeMicrophone: false },
      signal: controller.signal,
      progress: {
        runId: "run-cancel-1",
        emit: (u) => {
          cancelUpdates.push(u);
          if (u.phase === "palette" || u.phase === "encoding") controller.abort();
        }
      }
    });
    await expect(cancelledPromise).rejects.toThrow(/cancelled/i);
    expect(cancelUpdates.at(-1)).toEqual({ phase: "done", ratio: null, outcome: "cancelled" });

    // No poisoned cache entry after cancellation.
    const cacheAfterCancel = await lookupVerifiedCachedExport({
      record,
      format: "gif",
      preset: "med",
      range: { start: 0, end: 12 },
      audio: { includeSystemAudio: false, includeMicrophone: false }
    });
    expect(cacheAfterCancel).toBeNull();

    // Retry with a fresh runId succeeds cleanly.
    const retried = await exportVideoRange({
      record,
      video,
      format: "gif",
      preset: "med",
      range: { start: 0, end: 12 },
      audio: { includeSystemAudio: false, includeMicrophone: false },
      progress: {
        runId: "run-retry-2",
        emit: () => undefined
      }
    });
    expect(retried.fromCache).toBe(false);
    expect(retried.byteSize).toBeGreaterThan(0);
    expect(retried.cacheKey).toBe(
      videoExportCacheKey({
        record,
        format: "gif",
        preset: "med",
        range: { start: 0, end: 12 },
        audio: { includeSystemAudio: false, includeMicrophone: false }
      })
    );
  }, 30_000);
});
