// Shared Library decision layer turning a capture's live video metadata +
// `video:presetMetrics` entry into a card's action mode (`cached`,
// `immediate`, or `render-first`), canonical coordinate key, and immutable
// snapshot detail string for the Render Queue Toast.

import {
  computeVideoPresetOutputDimensions,
  estimateVideoRenderEffort,
  videoKeptDurationSec,
  type CaptureRecord,
  type VideoExportAudio,
  type VideoPreset,
  type VideoRange
} from "@pwrsnap/shared";
import {
  buildRenderCoordKey,
  resolveExcludedMp4AudioWarning,
  type ExcludedMp4AudioWarning,
  type RecordedAudioSnapshot,
  type RenderQueueJobCoords
} from "./video-render-queue-state";
import type { VideoPresetMetricEntry } from "./useVideoPresetMetrics";

export type VideoExportCardMode = "immediate" | "cached" | "render-first";

export type VideoExportContextMeta = {
  readonly captureId: string;
  readonly captureLabel: string;
  readonly sourceWidthPx: number;
  readonly sourceHeightPx: number;
  readonly durationSec: number;
  readonly range?: VideoRange | undefined;
  readonly segments?: readonly VideoRange[] | undefined;
  readonly audio?: VideoExportAudio | undefined;
  readonly hasRecordedAudio: boolean;
  /** Per-track recorded audio flags so MP4 exports can warn when recorded
   *  mic or system audio is omitted by the sticky export toggle. */
  readonly recordedAudio?: RecordedAudioSnapshot | undefined;
  readonly hasPresenter: boolean;
  readonly presenterRevision?: string | null | undefined;
  /** True when the live range/cuts diverge from the persisted edit `metrics`
   *  were fetched against; suppresses stale `fromCache` flags immediately. */
  readonly metricsStale?: boolean | undefined;
};

export type ResolvedVideoExportCardMeta = {
  readonly mode: VideoExportCardMode;
  readonly requiresExplicitRender: boolean;
  readonly estimatedRenderMs: number;
  readonly coordKey: string;
  readonly cacheKey: string | null;
  readonly coords: RenderQueueJobCoords;
  readonly detail: string;
  readonly excludedAudio: ExcludedMp4AudioWarning | null;
};

export function videoCaptureLabel(
  record: Pick<CaptureRecord, "id" | "source_app_name" | "source_window_title">,
  enrichmentTitle?: string | null
): string {
  const accepted = enrichmentTitle?.trim();
  if (accepted !== undefined && accepted.length > 0) return accepted;
  const winTitle = record.source_window_title?.trim();
  if (winTitle !== undefined && winTitle.length > 0) return winTitle;
  const app = record.source_app_name?.trim();
  if (app !== undefined && app.length > 0) return app;
  return "Recording";
}

export function videoPresenterRevision(
  video: CaptureRecord["video"]
): string | null {
  if (video === null || video === undefined || !video.camera) return null;
  return JSON.stringify({
    sha: video.camera.sha256,
    avatar: video.avatar ?? null,
    spans: video.avatarSpans ?? null
  });
}

export function videoHasActivePresenter(
  video: CaptureRecord["video"]
): boolean {
  if (video === null || video === undefined || !video.camera) return false;
  if (video.avatar?.visible !== false) return true;
  return video.avatarSpans?.some((span) => span.avatar.visible !== false) === true;
}

function formatDurationCompact(seconds: number): string {
  const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (clamped < 60) {
    return clamped < 10 ? `${clamped.toFixed(1)}s` : `${Math.round(clamped)}s`;
  }
  const totalSec = Math.round(clamped);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatAudioSnapshot(
  format: "gif" | "mp4",
  audio: VideoExportAudio | undefined,
  hasRecordedAudio: boolean
): string | null {
  if (format === "gif") return null;
  if (!hasRecordedAudio) return null;
  if (audio === undefined) return "Audio";
  if (audio.includeMicrophone && audio.includeSystemAudio) return "Mic + System";
  if (audio.includeMicrophone) return "Mic";
  if (audio.includeSystemAudio) return "System audio";
  return "Muted";
}

export function resolveVideoExportCardMeta(
  meta: VideoExportContextMeta,
  format: "gif" | "mp4",
  preset: VideoPreset,
  metric: VideoPresetMetricEntry | undefined
): ResolvedVideoExportCardMeta {
  const spans: readonly VideoRange[] =
    meta.segments !== undefined && meta.segments.length > 0
      ? meta.segments
      : meta.range !== undefined
        ? [meta.range]
        : [{ start: 0, end: Math.max(0, meta.durationSec) }];

  const keptDurationSec = videoKeptDurationSec(spans);
  const spanCount = Math.max(1, spans.length);
  const cutCount = Math.max(0, spanCount - 1);
  const metricsFresh = meta.metricsStale !== true && metric !== undefined;
  const fromCache = metricsFresh && metric.exact === true;

  const effectiveAudio: VideoExportAudio | undefined =
    format === "mp4"
      ? (meta.audio ?? (metricsFresh ? metric.resolvedAudio : undefined))
      : undefined;

  const mp4HasAudio =
    format === "mp4" &&
    (effectiveAudio !== undefined
      ? effectiveAudio.includeMicrophone || effectiveAudio.includeSystemAudio
      : meta.hasRecordedAudio);

  const dims = computeVideoPresetOutputDimensions(
    format,
    preset,
    meta.sourceWidthPx,
    meta.sourceHeightPx
  );

  let estimatedRenderMs: number;
  let requiresExplicitRender: boolean;
  if (fromCache) {
    estimatedRenderMs = 0;
    requiresExplicitRender = false;
  } else if (
    metricsFresh &&
    metric.requiresExplicitRender !== undefined &&
    metric.estimatedRenderMs !== undefined
  ) {
    estimatedRenderMs = metric.estimatedRenderMs;
    requiresExplicitRender = metric.requiresExplicitRender;
  } else {
    const effort = estimateVideoRenderEffort({
      format,
      preset,
      sourceWidthPx: meta.sourceWidthPx,
      sourceHeightPx: meta.sourceHeightPx,
      outputWidthPx: dims.widthPx,
      outputHeightPx: dims.heightPx,
      durationSec: keptDurationSec,
      spanCount,
      hasAudio: mp4HasAudio,
      hasPresenter: meta.hasPresenter,
      fromCache: false
    });
    estimatedRenderMs = effort.estimatedRenderMs;
    requiresExplicitRender = effort.requiresExplicitRender;
  }

  const mode: VideoExportCardMode = fromCache
    ? "cached"
    : requiresExplicitRender
      ? "render-first"
      : "immediate";

  const coords: RenderQueueJobCoords = {
    captureId: meta.captureId,
    format,
    preset,
    ...(meta.range === undefined ? {} : { range: { ...meta.range } }),
    ...(meta.segments === undefined
      ? {}
      : { segments: meta.segments.map((segment) => ({ ...segment })) }),
    ...(effectiveAudio === undefined ? {} : { audio: { ...effectiveAudio } })
  };

  const coordKey = buildRenderCoordKey(coords, meta.presenterRevision);
  const cacheKey = metricsFresh ? (metric.cacheKey ?? null) : null;

  const detailParts = [
    metric !== undefined && !meta.metricsStale ? metric.dim : `${dims.widthPx} × ${dims.heightPx}`,
    formatDurationCompact(keptDurationSec),
    cutCount > 0 ? `${cutCount} ${cutCount === 1 ? "cut" : "cuts"}` : null,
    formatAudioSnapshot(format, effectiveAudio, meta.hasRecordedAudio)
  ].filter((part): part is string => part !== null && part.length > 0);

  const excludedAudio = resolveExcludedMp4AudioWarning(format, meta.recordedAudio, effectiveAudio);

  return {
    mode,
    requiresExplicitRender,
    estimatedRenderMs,
    coordKey,
    cacheKey,
    coords,
    detail: detailParts.join(" · "),
    excludedAudio
  };
}
