// Per-(format, preset) metrics hook for the video 6-card grid.
// Mirrors `usePresetRenderMetrics` for images but returns a
// (format, preset) -> CopyButtonMetric map instead of a flat
// preset map.
//
// Each entry carries: output dimensions string, byte size label,
// and an `exact` flag distinguishing "this is from the cache row"
// (after the first encode) from "this is an estimate computed
// against the source resolution" (before any click).
//
// Main side: `video:presetMetrics` returns six entries; cache hits
// return real byte counts, cache misses return the estimator's
// guess. The renderer renders both states identically — the only
// visible diff is the "~" prefix on the estimated byte label.

import { useEffect, useRef, useState } from "react";
import type {
  VideoExportAudio,
  VideoPreset,
  VideoPresetMetric,
  VideoRange
} from "@pwrsnap/shared";
import { dispatch } from "../../lib/pwrsnap";
import { videoSegmentsDepKey } from "./video-range";
import type { CopyButtonMetric } from "./CopyButton";
import { useOptionalVideoRenderQueue } from "./VideoRenderQueueContext";

/** Key shape for the metric map. `"gif-low"` / `"mp4-high"` etc.
 *  Distinct from `CopyPreset` because the keyspace is 2D. */
export type VideoPresetKey = `${"gif" | "mp4"}-${VideoPreset}`;

export type VideoPresetMetricEntry = CopyButtonMetric & {
  readonly cacheKey?: string | undefined;
  readonly estimatedRenderMs?: number | undefined;
  readonly requiresExplicitRender?: boolean | undefined;
  /** Effective MP4 audio choice resolved by main for this metrics snapshot. */
  readonly resolvedAudio?: VideoExportAudio | undefined;
};

export type VideoPresetMetricMap = Partial<Record<VideoPresetKey, VideoPresetMetricEntry>>;

export function videoPresetKey(
  format: "gif" | "mp4",
  preset: VideoPreset
): VideoPresetKey {
  return `${format}-${preset}` as const;
}

export function useVideoPresetMetrics(
  captureId: string | null,
  /** Trim range being displayed. Passed explicitly so byte estimates
   *  re-derive from the range duration as soon as the handles move
   *  (not only after the debounced persist). Omitted → main uses the
   *  persisted `defaultRange`. */
  range?: VideoRange | undefined,
  /** Export spans when the edit has cuts, so the byte estimates follow
   *  the KEPT length rather than the outer range. */
  segments?: readonly VideoRange[] | undefined,
  /** MP4 audio choice the row is showing, so a cached encode is found
   *  under the key the next click hits and the estimate counts the AAC
   *  track only when one is kept. Omitted → the saved preference. */
  audio?: VideoExportAudio | undefined,
  /** Optional refresh version (e.g. after a quick export finishes) that
   *  re-queries cache status without clearing existing labels. */
  refreshVersion: number = 0,
  /** Presenter / avatar overlay revision (`videoPresenterRevision`).
   *  Changing it clears stale cache/effort metrics and re-queries main. */
  presenterRevision?: string | null | undefined
): VideoPresetMetricMap {
  const [metrics, setMetrics] = useState<VideoPresetMetricMap>({});
  const renderQueue = useOptionalVideoRenderQueue();
  const queueRefreshVersion =
    renderQueue !== null && captureId !== null
      ? (renderQueue.state.metricsRevisionByCapture[captureId] ?? 0)
      : 0;
  const rangeStart = range?.start;
  const rangeEnd = range?.end;
  const includeMicrophone = audio?.includeMicrophone;
  const includeSystemAudio = audio?.includeSystemAudio;
  const segmentsKey = videoSegmentsDepKey(segments);
  const presenterKey = presenterRevision ?? "";
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const prevQueryKeyRef = useRef<string | null>(null);
  const queryKey =
    captureId === null
      ? null
      : `${captureId}|${rangeStart ?? ""}|${rangeEnd ?? ""}|${segmentsKey}|${includeMicrophone ?? ""}|${includeSystemAudio ?? ""}|${presenterKey}`;

  useEffect(() => {
    if (captureId === null || queryKey === null) {
      prevQueryKeyRef.current = null;
      setMetrics({});
      return undefined;
    }

    let cancelled = false;
    // Clear metrics only when the coordinates themselves change; a cache-hit
    // refresh after a completed render keeps the existing labels steady.
    if (prevQueryKeyRef.current !== queryKey) {
      prevQueryKeyRef.current = queryKey;
      setMetrics({});
    }
    const spans = segmentsKey === "" ? undefined : segmentsRef.current;
    const req = {
      captureId,
      ...(rangeStart === undefined || rangeEnd === undefined
        ? {}
        : { range: { start: rangeStart, end: rangeEnd } }),
      ...(includeMicrophone === undefined || includeSystemAudio === undefined
        ? {}
        : { audio: { includeMicrophone, includeSystemAudio } }),
      ...(spans === undefined ? {} : { segments: spans.map((s) => ({ ...s })) })
    };
    void dispatch("video:presetMetrics", req).then((result) => {
      if (cancelled) return;
      if (!result.ok) return;
      setMetrics(metricsByKey(result.value.metrics, result.value.mp4Audio));
    });

    return () => {
      cancelled = true;
    };
  }, [
    captureId,
    includeMicrophone,
    includeSystemAudio,
    presenterKey,
    queryKey,
    queueRefreshVersion,
    rangeEnd,
    rangeStart,
    refreshVersion,
    segmentsKey
  ]);

  return metrics;
}

function metricsByKey(
  metrics: readonly VideoPresetMetric[],
  mp4Audio?: VideoExportAudio | undefined
): VideoPresetMetricMap {
  const out: VideoPresetMetricMap = {};
  for (const m of metrics) {
    out[videoPresetKey(m.format, m.preset)] = {
      dim: `${m.widthPx} × ${m.heightPx}`,
      bytes: formatBytesLabel(m.byteSize, !m.fromCache),
      exact: m.fromCache,
      ...(m.cacheKey === undefined ? {} : { cacheKey: m.cacheKey }),
      ...(m.estimatedRenderMs === undefined ? {} : { estimatedRenderMs: m.estimatedRenderMs }),
      ...(m.requiresExplicitRender === undefined
        ? {}
        : { requiresExplicitRender: m.requiresExplicitRender }),
      ...(m.format === "mp4" && mp4Audio !== undefined
        ? { resolvedAudio: { ...mp4Audio } }
        : {})
    };
  }
  return out;
}

function formatBytesLabel(n: number, estimated: boolean): string {
  const prefix = estimated ? "~" : "";
  if (n < 1024) return `${prefix}${n} B`;
  if (n < 1024 * 1024) return `${prefix}${Math.round(n / 1024)} KB`;
  return `${prefix}${(n / (1024 * 1024)).toFixed(1)} MB`;
}
