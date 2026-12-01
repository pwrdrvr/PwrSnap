// Conservative pre-flight render-effort estimator for GIF / MP4 video exports.
//
// Shared by main (`video:presetMetrics`) and the renderer (Library preset cards,
// keyboard shortcuts, and drag handles before metrics arrive) so both sides
// agree on whether an export can feel immediate or needs an explicit Render
// action into the background render queue.
//
// Rules:
//   1. Never run FFmpeg or read file bytes to measure work. Everything here is
//      pure O(1) arithmetic on metadata + verified cache state.
//   2. An exact verified on-disk cache hit (`fromCache: true`) is ALWAYS
//      immediate (`estimatedRenderMs: 0`, `requiresExplicitRender: false`).
//   3. Work likely to take more than ~1 second (`VIDEO_EXPLICIT_RENDER_THRESHOLD_MS`)
//      requires an explicit Render action so a clipboard or drag gesture never
//      stalls or writes to the clipboard long after the user moved on.
//   4. Monotonic in duration, cut count, source/output pixel area, preset tier,
//      audio inclusion, and presenter compositing.

import type { VideoPreset } from "./protocol";

/** Work estimated past this threshold exposes an explicit Render action instead
 *  of encoding inline inside a clipboard copy or native drag gesture. */
export const VIDEO_EXPLICIT_RENDER_THRESHOLD_MS = 1_000;

export const VIDEO_GIF_PRESET_WIDTHS: Readonly<Record<VideoPreset, number>> = {
  low: 480,
  med: 540,
  high: 720
};

export const VIDEO_GIF_PRESET_FPS: Readonly<Record<VideoPreset, number>> = {
  low: 15,
  med: 24,
  high: 30
};

export const VIDEO_MP4_PRESET_WIDTHS: Readonly<Record<VideoPreset, number | null>> = {
  low: 720,
  med: 1080,
  high: null
};

const PRESET_EFFORT_WEIGHT: Readonly<Record<VideoPreset, number>> = {
  low: 0.9,
  med: 1.0,
  high: 1.15
};

function evenDimension(value: number): number {
  const floored = Math.floor(Number.isFinite(value) ? value : 2);
  return Math.max(2, floored - (floored % 2));
}

/** Output dimensions for a (format, preset) pair against source dimensions.
 *  Matches `recording-exporter.ts::computeOutputDimensions` exactly. */
export function computeVideoPresetOutputDimensions(
  format: "gif" | "mp4",
  preset: VideoPreset,
  sourceWidthPx: number,
  sourceHeightPx: number
): { readonly widthPx: number; readonly heightPx: number } {
  const srcW = Math.max(2, Math.floor(Number.isFinite(sourceWidthPx) ? sourceWidthPx : 2));
  const srcH = Math.max(2, Math.floor(Number.isFinite(sourceHeightPx) ? sourceHeightPx : 2));
  const targetWidth =
    format === "gif" ? VIDEO_GIF_PRESET_WIDTHS[preset] : VIDEO_MP4_PRESET_WIDTHS[preset];
  if (targetWidth === null || targetWidth >= srcW) {
    return { widthPx: evenDimension(srcW), heightPx: evenDimension(srcH) };
  }
  const w = targetWidth - (targetWidth % 2);
  const h = Math.round((srcH * w) / srcW);
  return { widthPx: Math.max(2, w), heightPx: evenDimension(h) };
}

export type VideoRenderEffortInput = {
  readonly format: "gif" | "mp4";
  readonly preset: VideoPreset;
  readonly sourceWidthPx: number;
  readonly sourceHeightPx: number;
  readonly outputWidthPx?: number | undefined;
  readonly outputHeightPx?: number | undefined;
  /** Kept duration in seconds (sum of exported spans). */
  readonly durationSec: number;
  /** Number of continuous export spans (1 = uncut / split-only, >1 = cuts). */
  readonly spanCount: number;
  /** Whether an MP4 export keeps at least one audio track. Ignored for GIF. */
  readonly hasAudio: boolean;
  /** Whether a presenter camera overlay will be composited. */
  readonly hasPresenter: boolean;
  /** True only when an exact verified on-disk cache hit exists for these coordinates. */
  readonly fromCache: boolean;
};

export type VideoRenderEffortReason =
  | "cached"
  | "quick"
  | "presenter"
  | "cuts"
  | "gif"
  | "duration";

export type VideoRenderEffort = {
  readonly mode: "immediate" | "render-first";
  readonly requiresExplicitRender: boolean;
  readonly estimatedRenderMs: number;
  readonly reason: VideoRenderEffortReason;
};

// Conservative throughput figures calibrated for older Macs / software fallback
// while keeping quick 1–4s clips immediate:
//   - GIF runs two full CPU passes (palettegen + paletteuse + lanczos scale).
//   - MP4 decodes source pixels, optionally scales, encodes H.264, mixes AAC,
//     and rewrites moov atom (+faststart).
//   - Multi-span cuts add filter_complex splice + sparse-frame hold probing.
//   - Presenter compositing runs MediaPipe background segmentation + overlay.
const GIF_STARTUP_MS = 300;
const GIF_PIXEL_FRAMES_PER_SEC = 15_000_000;
const GIF_FLOOR_MS_PER_SEC = 85;
const GIF_CUT_BASE_MS = 450;
const GIF_PER_CUT_MS = 220;

const MP4_STARTUP_MS = 250;
const MP4_AUDIO_MIX_MS = 90;
const MP4_PIXEL_SECONDS_PER_SEC = 12_000_000;
const MP4_FLOOR_MS_PER_SEC = 45;
const MP4_CUT_BASE_MS = 350;
const MP4_PER_CUT_MS = 180;

const PRESENTER_BASE_MS = 2_500;
const PRESENTER_MS_PER_SEC = 250;

export function estimateVideoRenderEffort(input: VideoRenderEffortInput): VideoRenderEffort {
  if (input.fromCache) {
    return {
      mode: "immediate",
      requiresExplicitRender: false,
      estimatedRenderMs: 0,
      reason: "cached"
    };
  }

  const duration = Math.max(0, Number.isFinite(input.durationSec) ? input.durationSec : 0);
  const spans = Math.max(1, Math.floor(Number.isFinite(input.spanCount) ? input.spanCount : 1));
  const cutCount = spans - 1;
  const srcW = Math.max(2, Math.floor(Number.isFinite(input.sourceWidthPx) ? input.sourceWidthPx : 2));
  const srcH = Math.max(2, Math.floor(Number.isFinite(input.sourceHeightPx) ? input.sourceHeightPx : 2));
  const computedDims = computeVideoPresetOutputDimensions(input.format, input.preset, srcW, srcH);
  const outW =
    input.outputWidthPx !== undefined && Number.isFinite(input.outputWidthPx) && input.outputWidthPx >= 2
      ? Math.floor(input.outputWidthPx)
      : computedDims.widthPx;
  const outH =
    input.outputHeightPx !== undefined && Number.isFinite(input.outputHeightPx) && input.outputHeightPx >= 2
      ? Math.floor(input.outputHeightPx)
      : computedDims.heightPx;

  const srcPixels = srcW * srcH;
  const outPixels = outW * outH;
  const weight = PRESET_EFFORT_WEIGHT[input.preset];
  const presenterMs = input.hasPresenter
    ? PRESENTER_BASE_MS + duration * PRESENTER_MS_PER_SEC
    : 0;

  let estimatedRenderMs: number;
  if (input.format === "gif") {
    const fps = VIDEO_GIF_PRESET_FPS[input.preset];
    const effectivePixels = Math.max(outPixels, 0.35 * srcPixels);
    const pixelMs = ((duration * fps * effectivePixels * weight) / GIF_PIXEL_FRAMES_PER_SEC) * 1000;
    const floorMs = duration * GIF_FLOOR_MS_PER_SEC;
    const cutMs = cutCount > 0 ? GIF_CUT_BASE_MS + cutCount * GIF_PER_CUT_MS : 0;
    estimatedRenderMs = Math.round(
      GIF_STARTUP_MS + Math.max(pixelMs, floorMs) + cutMs + presenterMs
    );
  } else {
    const startupMs = MP4_STARTUP_MS + (input.hasAudio ? MP4_AUDIO_MIX_MS : 0);
    const effectivePixels = 0.5 * srcPixels + 0.5 * outPixels;
    const pixelMs = ((duration * effectivePixels * weight) / MP4_PIXEL_SECONDS_PER_SEC) * 1000;
    const floorMs = duration * MP4_FLOOR_MS_PER_SEC;
    const cutMs = cutCount > 0 ? MP4_CUT_BASE_MS + cutCount * MP4_PER_CUT_MS : 0;
    estimatedRenderMs = Math.round(
      startupMs + Math.max(pixelMs, floorMs) + cutMs + presenterMs
    );
  }

  const requiresExplicitRender = estimatedRenderMs > VIDEO_EXPLICIT_RENDER_THRESHOLD_MS;
  if (!requiresExplicitRender) {
    return {
      mode: "immediate",
      requiresExplicitRender: false,
      estimatedRenderMs,
      reason: "quick"
    };
  }

  const reason: VideoRenderEffortReason = input.hasPresenter
    ? "presenter"
    : cutCount > 0
      ? "cuts"
      : input.format === "gif"
        ? "gif"
        : "duration";

  return {
    mode: "render-first",
    requiresExplicitRender: true,
    estimatedRenderMs,
    reason
  };
}
