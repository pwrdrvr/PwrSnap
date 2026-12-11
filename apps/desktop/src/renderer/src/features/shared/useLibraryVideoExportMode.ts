// Shared hook connecting a Library video export preset grid to the Render
// Queue and the 1-second render-effort threshold. Used by both `DetailRail`
// and `GridCopyPalette` (via `VideoExportPresetsPanel`) so every Library export
// surface applies the exact same cache/threshold/queue behavior.

import { useCallback, useMemo } from "react";
import type { VideoPreset } from "@pwrsnap/shared";
import type { VideoExportCardQueueState } from "./VideoExportCard";
import {
  resolveVideoExportCardMeta,
  type ResolvedVideoExportCardMeta,
  type VideoExportCardMode,
  type VideoExportContextMeta
} from "./video-export-card-mode";
import {
  videoPresetKey,
  type VideoPresetKey,
  type VideoPresetMetricMap
} from "./useVideoPresetMetrics";
import { useOptionalVideoRenderQueue } from "./VideoRenderQueueContext";

const FORMATS: readonly ("gif" | "mp4")[] = ["gif", "mp4"] as const;
const PRESETS: readonly VideoPreset[] = ["low", "med", "high"] as const;

export type LibraryVideoExportBinding = {
  readonly modes: Partial<Record<VideoPresetKey, VideoExportCardMode>> | undefined;
  readonly queueStates: Partial<Record<VideoPresetKey, VideoExportCardQueueState>> | undefined;
  readonly onRender: ((format: "gif" | "mp4", preset: VideoPreset) => void) | undefined;
  readonly onOpenQueue: (() => void) | undefined;
};

export function useLibraryVideoExportBinding(
  context: VideoExportContextMeta | null,
  metrics: VideoPresetMetricMap
): LibraryVideoExportBinding {
  const renderQueue = useOptionalVideoRenderQueue();

  const resolvedByKey = useMemo(() => {
    if (context === null || renderQueue === null) return null;
    const out: Partial<Record<VideoPresetKey, ResolvedVideoExportCardMeta>> = {};
    for (const format of FORMATS) {
      for (const preset of PRESETS) {
        const key = videoPresetKey(format, preset);
        out[key] = resolveVideoExportCardMeta(context, format, preset, metrics[key]);
      }
    }
    return out;
  }, [context, metrics, renderQueue]);

  const modes = useMemo(() => {
    if (resolvedByKey === null) return undefined;
    const out: Partial<Record<VideoPresetKey, VideoExportCardMode>> = {};
    for (const format of FORMATS) {
      for (const preset of PRESETS) {
        const key = videoPresetKey(format, preset);
        const resolved = resolvedByKey[key];
        if (resolved !== undefined) out[key] = resolved.mode;
      }
    }
    return out;
  }, [resolvedByKey]);

  const queueStates = useMemo(() => {
    if (resolvedByKey === null || renderQueue === null) return undefined;
    const out: Partial<Record<VideoPresetKey, VideoExportCardQueueState>> = {};
    for (const format of FORMATS) {
      for (const preset of PRESETS) {
        const key = videoPresetKey(format, preset);
        const resolved = resolvedByKey[key];
        if (resolved === undefined) continue;
        const job = renderQueue.findJob(resolved.coordKey, resolved.cacheKey);
        if (job !== undefined) {
          out[key] = {
            status: job.status,
            phase: job.phase,
            ratio: job.ratio,
            error: job.error
          };
        }
      }
    }
    return out;
  }, [renderQueue, resolvedByKey]);

  const onRender = useCallback(
    (format: "gif" | "mp4", preset: VideoPreset): void => {
      if (context === null || renderQueue === null || resolvedByKey === null) return;
      const key = videoPresetKey(format, preset);
      const resolved = resolvedByKey[key];
      if (resolved === undefined) return;
      renderQueue.enqueueRender({
        coords: resolved.coords,
        cacheKey: resolved.cacheKey,
        presenterRevision: context.presenterRevision,
        captureLabel: context.captureLabel,
        detail: resolved.detail,
        excludedAudio: resolved.excludedAudio
      });
    },
    [context, renderQueue, resolvedByKey]
  );

  const onOpenQueue = useCallback((): void => {
    renderQueue?.setExpanded(true);
  }, [renderQueue]);

  if (context === null || renderQueue === null) {
    return {
      modes: undefined,
      queueStates: undefined,
      onRender: undefined,
      onOpenQueue: undefined
    };
  }

  return {
    modes,
    queueStates,
    onRender,
    onOpenQueue
  };
}
