// Library-wide render queue context for background GIF / MP4 exports.
//
// Owns all explicit Render jobs so background encodes survive switching
// captures, toggling Grid / Focus / Reel, or collapsing the inspector rail.
// Reuses #858's `video:export`, `video:cancelExport`, `EVENT_CHANNELS.renderProgress`,
// and canonical cache identity (`cacheKey`). Ready-file actions (Save, Reveal,
// Copy, Native Drag) strictly require an exact on-disk cache hit (`cacheOnly: true`,
// `expectedCacheKey`) and never silently trigger a re-encode or deliver a stale file.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode
} from "react";
import { EVENT_CHANNELS } from "@pwrsnap/shared";
import type {
  VideoExportAudio,
  VideoExportCoordinates,
  VideoExportProgressEvent
} from "@pwrsnap/shared";
import { dispatch, startVideoDrag, subscribe } from "../../lib/pwrsnap";
import {
  buildRenderCoordKey,
  INITIAL_RENDER_QUEUE_STATE,
  isRenderJobActive,
  jobMatchesTarget,
  planEnqueueDecision,
  renderQueueReducer,
  withAudioLabelInDetail,
  type ExcludedMp4AudioWarning,
  type RenderQueueAction,
  type RenderQueueActionFeedback,
  type RenderQueueJob,
  type RenderQueueJobCoords,
  type RenderQueueState
} from "./video-render-queue-state";

export type EnqueueVideoRenderInput = {
  readonly coords: RenderQueueJobCoords;
  readonly cacheKey?: string | null | undefined;
  readonly presenterRevision?: string | null | undefined;
  readonly captureLabel: string;
  readonly detail: string;
  readonly excludedAudio?: ExcludedMp4AudioWarning | null | undefined;
};

export type VideoRenderQueueApi = {
  readonly state: RenderQueueState;
  readonly enqueueRender: (input: EnqueueVideoRenderInput) => string;
  readonly cancelJob: (jobId: string) => void;
  readonly retryJob: (jobId: string) => void;
  readonly includeAudioAndRender: (jobId: string) => void;
  readonly saveJob: (jobId: string) => Promise<void>;
  readonly revealJob: (jobId: string) => Promise<void>;
  readonly copyJob: (jobId: string) => Promise<void>;
  readonly dragJob: (jobId: string) => void;
  readonly removeJob: (jobId: string) => void;
  readonly clearFinished: () => void;
  readonly setExpanded: (expanded: boolean) => void;
  readonly dismissToast: () => void;
  readonly findJob: (
    coordKey: string,
    cacheKey?: string | null | undefined
  ) => RenderQueueJob | undefined;
};

const VideoRenderQueueContext = createContext<VideoRenderQueueApi | null>(null);

const FEEDBACK_VISIBLE_MS = 1_800;

function newId(): string {
  return globalThis.crypto.randomUUID();
}

function parseRenderProgressEvent(payload: unknown): VideoExportProgressEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const event = payload as Partial<VideoExportProgressEvent>;
  if (
    typeof event.runId !== "string" ||
    typeof event.captureId !== "string" ||
    (event.format !== "gif" && event.format !== "mp4") ||
    (event.preset !== "low" && event.preset !== "med" && event.preset !== "high") ||
    (event.phase !== "queued" &&
      event.phase !== "palette" &&
      event.phase !== "encoding" &&
      event.phase !== "finalizing" &&
      event.phase !== "done") ||
    (event.ratio !== null &&
      (typeof event.ratio !== "number" || !Number.isFinite(event.ratio)))
  ) {
    return null;
  }
  if (event.phase === "done") {
    const terminal = payload as Record<string, unknown>;
    if (
      (terminal["outcome"] !== "succeeded" &&
        terminal["outcome"] !== "failed" &&
        terminal["outcome"] !== "cancelled") ||
      (terminal["outcome"] === "succeeded" && terminal["ratio"] !== 1) ||
      (terminal["outcome"] !== "succeeded" && terminal["ratio"] !== null)
    ) {
      return null;
    }
    if (terminal["outcome"] === "failed") {
      const error = terminal["error"];
      if (
        typeof error !== "object" ||
        error === null ||
        typeof (error as Record<string, unknown>)["code"] !== "string" ||
        typeof (error as Record<string, unknown>)["message"] !== "string"
      ) {
        return null;
      }
    }
  }
  return event as VideoExportProgressEvent;
}

function buildVerifiedCacheCoords(job: RenderQueueJob): VideoExportCoordinates {
  const expectedCacheKey = job.result?.cacheKey ?? job.cacheKey ?? undefined;
  return {
    captureId: job.coords.captureId,
    format: job.coords.format,
    preset: job.coords.preset,
    ...(job.coords.range === undefined ? {} : { range: { ...job.coords.range } }),
    ...(job.coords.segments === undefined
      ? {}
      : { segments: job.coords.segments.map((segment) => ({ ...segment })) }),
    ...(job.coords.audio === undefined ? {} : { audio: { ...job.coords.audio } }),
    cacheOnly: true,
    ...(expectedCacheKey === undefined ? {} : { expectedCacheKey })
  };
}

function isCacheInvalidationCode(code: string): boolean {
  return code === "video_export_not_cached" || code === "video_export_stale";
}

export function VideoRenderQueueProvider({
  children
}: {
  readonly children: ReactNode;
}): ReactElement {
  const [state, setState] = useState<RenderQueueState>(INITIAL_RENDER_QUEUE_STATE);
  // Authoritative synchronous mirror updated on every action before React commits,
  // so back-to-back calls within the same tick (e.g. rapid double-click or repeat
  // shortcut on enqueueRender/retryJob/cancelJob) never observe a stale pre-commit
  // snapshot and launch duplicate orphaned exports.
  const stateRef = useRef<RenderQueueState>(INITIAL_RENDER_QUEUE_STATE);
  const dispatchQueue = useCallback((action: RenderQueueAction): void => {
    const next = renderQueueReducer(stateRef.current, action);
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);
  const mountedRef = useRef(true);
  const feedbackTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const clearFeedbackTimer = useCallback((jobId: string): void => {
    const existing = feedbackTimersRef.current.get(jobId);
    if (existing !== undefined) {
      clearTimeout(existing);
      feedbackTimersRef.current.delete(jobId);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const timers = feedbackTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      // Cancel any active queue runs when the Library window itself unmounts.
      for (const job of stateRef.current.jobs) {
        if (job.status === "queued" || job.status === "rendering") {
          void dispatch("video:cancelExport", { runId: job.runId }).catch(() => undefined);
        }
      }
    };
  }, []);

  useEffect(() => {
    return subscribe(EVENT_CHANNELS.renderProgress, (payload) => {
      const event = parseRenderProgressEvent(payload);
      if (event === null) return;
      dispatchQueue({ kind: "progress", event, now: Date.now() });
    });
  }, [dispatchQueue]);

  const flashFeedback = useCallback(
    (jobId: string, runId: string, feedback: RenderQueueActionFeedback): void => {
      clearFeedbackTimer(jobId);
      dispatchQueue({ kind: "setActionFeedback", jobId, runId, feedback });
      const timer = setTimeout(() => {
        feedbackTimersRef.current.delete(jobId);
        if (!mountedRef.current) return;
        dispatchQueue({ kind: "setActionFeedback", jobId, runId, feedback: null });
      }, FEEDBACK_VISIBLE_MS);
      feedbackTimersRef.current.set(jobId, timer);
    },
    [clearFeedbackTimer, dispatchQueue]
  );

  const launchExport = useCallback(
    (jobId: string, runId: string, coords: RenderQueueJobCoords): void => {
      void dispatch("video:export", {
        captureId: coords.captureId,
        format: coords.format,
        preset: coords.preset,
        ...(coords.range === undefined ? {} : { range: { ...coords.range } }),
        ...(coords.segments === undefined
          ? {}
          : { segments: coords.segments.map((segment) => ({ ...segment })) }),
        ...(coords.audio === undefined ? {} : { audio: { ...coords.audio } }),
        runId
      })
        .then((res) => {
          if (!mountedRef.current) return;
          if (res.ok) {
            dispatchQueue({
              kind: "complete",
              jobId,
              runId,
              outcome: "ready",
              result: {
                path: res.value.path,
                byteSize: res.value.byteSize,
                widthPx: res.value.widthPx,
                heightPx: res.value.heightPx,
                durationSec: res.value.durationSec,
                cacheKey: res.value.cacheKey ?? null
              },
              now: Date.now()
            });
          } else if (res.error.code === "video_export_cancelled") {
            dispatchQueue({
              kind: "complete",
              jobId,
              runId,
              outcome: "cancelled",
              now: Date.now()
            });
          } else {
            dispatchQueue({
              kind: "complete",
              jobId,
              runId,
              outcome: "failed",
              message: res.error.message,
              now: Date.now()
            });
          }
        })
        .catch((cause: unknown) => {
          if (!mountedRef.current) return;
          dispatchQueue({
            kind: "complete",
            jobId,
            runId,
            outcome: "failed",
            message: cause instanceof Error ? cause.message : "Render failed",
            now: Date.now()
          });
        });
    },
    [dispatchQueue]
  );

  const enqueueRender = useCallback(
    (input: EnqueueVideoRenderInput): string => {
      const coordKey = buildRenderCoordKey(input.coords, input.presenterRevision);
      const cacheKey = input.cacheKey ?? null;
      const proposedId = newId();
      const proposedRunId = newId();
      const decision = planEnqueueDecision(
        stateRef.current,
        { coordKey, cacheKey },
        proposedId,
        proposedRunId
      );
      dispatchQueue({
        kind: "enqueue",
        request: {
          id: decision.jobId,
          runId: decision.action === "start" ? decision.runId : proposedRunId,
          coordKey,
          cacheKey,
          presenterRevision: input.presenterRevision ?? null,
          coords: {
            captureId: input.coords.captureId,
            format: input.coords.format,
            preset: input.coords.preset,
            ...(input.coords.range === undefined ? {} : { range: { ...input.coords.range } }),
            ...(input.coords.segments === undefined
              ? {}
              : { segments: input.coords.segments.map((s) => ({ ...s })) }),
            ...(input.coords.audio === undefined ? {} : { audio: { ...input.coords.audio } })
          },
          captureLabel: input.captureLabel,
          detail: input.detail,
          excludedAudio: input.excludedAudio ?? null,
          now: Date.now()
        }
      });
      if (decision.action === "start") {
        clearFeedbackTimer(decision.jobId);
        launchExport(decision.jobId, decision.runId, input.coords);
      }
      return decision.jobId;
    },
    [clearFeedbackTimer, dispatchQueue, launchExport]
  );

  const cancelJob = useCallback(
    (jobId: string): void => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || (job.status !== "queued" && job.status !== "rendering")) return;
      if (job.cancelling) return;
      dispatchQueue({ kind: "markCancelling", jobId, now: Date.now() });
      void dispatch("video:cancelExport", { runId: job.runId }).catch(() => undefined);
    },
    [dispatchQueue]
  );

  const retryJob = useCallback(
    (jobId: string): void => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || job.status === "queued" || job.status === "rendering") return;
      const nextRunId = newId();
      clearFeedbackTimer(jobId);
      dispatchQueue({ kind: "retry", jobId, runId: nextRunId, now: Date.now() });
      launchExport(job.id, nextRunId, job.coords);
    },
    [clearFeedbackTimer, dispatchQueue, launchExport]
  );

  const includeAudioAndRender = useCallback(
    (jobId: string): void => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || job.excludedAudio === null || job.coords.format !== "mp4") return;
      const { excludedMicrophone, excludedSystemAudio } = job.excludedAudio;
      const nextAudio: VideoExportAudio = {
        includeMicrophone: (job.coords.audio?.includeMicrophone ?? false) || excludedMicrophone,
        includeSystemAudio: (job.coords.audio?.includeSystemAudio ?? false) || excludedSystemAudio
      };
      const recordingPatch: {
        mp4IncludeMicrophone?: boolean;
        mp4IncludeSystemAudio?: boolean;
      } = {
        ...(excludedMicrophone ? { mp4IncludeMicrophone: true } : {}),
        ...(excludedSystemAudio ? { mp4IncludeSystemAudio: true } : {})
      };
      void dispatch("settings:write", { recording: recordingPatch }).catch(() => undefined);
      if (isRenderJobActive(job)) {
        cancelJob(job.id);
      }
      enqueueRender({
        coords: {
          ...job.coords,
          audio: nextAudio
        },
        cacheKey: null,
        presenterRevision: job.presenterRevision,
        captureLabel: job.captureLabel,
        detail: withAudioLabelInDetail(job.detail, nextAudio),
        excludedAudio: null
      });
    },
    [cancelJob, enqueueRender]
  );

  const saveJob = useCallback(
    async (jobId: string): Promise<void> => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || job.status !== "ready" || job.result === null) return;
      const expectedRunId = job.runId;
      const res = await dispatch("video:saveExport", buildVerifiedCacheCoords(job));
      if (!mountedRef.current) return;
      if (!res.ok) {
        dispatchQueue({
          kind: "actionError",
          jobId,
          runId: expectedRunId,
          message: res.error.message,
          invalidateReady: isCacheInvalidationCode(res.error.code),
          now: Date.now()
        });
        return;
      }
      if (res.value.path !== null) {
        flashFeedback(jobId, expectedRunId, { kind: "saved", label: "Saved" });
      }
    },
    [dispatchQueue, flashFeedback]
  );

  const revealJob = useCallback(
    async (jobId: string): Promise<void> => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || job.status !== "ready" || job.result === null) return;
      const expectedRunId = job.runId;
      const res = await dispatch("video:revealExport", buildVerifiedCacheCoords(job));
      if (!mountedRef.current) return;
      if (!res.ok) {
        dispatchQueue({
          kind: "actionError",
          jobId,
          runId: expectedRunId,
          message: res.error.message,
          invalidateReady: isCacheInvalidationCode(res.error.code),
          now: Date.now()
        });
        return;
      }
      flashFeedback(jobId, expectedRunId, { kind: "revealed", label: "Revealed" });
    },
    [dispatchQueue, flashFeedback]
  );

  const copyJob = useCallback(
    async (jobId: string): Promise<void> => {
      const job = stateRef.current.jobs.find((item) => item.id === jobId);
      if (job === undefined || job.status !== "ready" || job.result === null) return;
      const expectedRunId = job.runId;
      const res = await dispatch("clipboard:copyVideoFile", buildVerifiedCacheCoords(job));
      if (!mountedRef.current) return;
      if (!res.ok) {
        dispatchQueue({
          kind: "actionError",
          jobId,
          runId: expectedRunId,
          message: res.error.message,
          invalidateReady: isCacheInvalidationCode(res.error.code),
          now: Date.now()
        });
        return;
      }
      flashFeedback(jobId, expectedRunId, { kind: "copied", label: "Copied" });
    },
    [dispatchQueue, flashFeedback]
  );

  const dragJob = useCallback((jobId: string): void => {
    const job = stateRef.current.jobs.find((item) => item.id === jobId);
    if (job === undefined || job.status !== "ready" || job.result === null) return;
    const expectedCacheKey = job.result.cacheKey ?? job.cacheKey ?? undefined;
    startVideoDrag(
      job.coords.captureId,
      job.coords.format,
      job.coords.preset,
      job.coords.range,
      job.coords.segments,
      job.coords.audio,
      {
        cacheOnly: true,
        ...(expectedCacheKey === undefined ? {} : { expectedCacheKey })
      }
    );
  }, []);

  const removeJob = useCallback(
    (jobId: string): void => {
      clearFeedbackTimer(jobId);
      dispatchQueue({ kind: "removeJob", jobId });
    },
    [clearFeedbackTimer, dispatchQueue]
  );

  const clearFinished = useCallback((): void => {
    for (const job of stateRef.current.jobs) {
      if (job.status !== "queued" && job.status !== "rendering") {
        clearFeedbackTimer(job.id);
      }
    }
    dispatchQueue({ kind: "clearFinished" });
  }, [clearFeedbackTimer, dispatchQueue]);

  const setExpanded = useCallback(
    (expanded: boolean): void => {
      dispatchQueue({ kind: "setExpanded", expanded });
    },
    [dispatchQueue]
  );

  const dismissToast = useCallback((): void => {
    dispatchQueue({ kind: "dismiss" });
  }, [dispatchQueue]);

  const findJob = useCallback(
    (coordKey: string, cacheKey?: string | null | undefined): RenderQueueJob | undefined => {
      return state.jobs.find((job) => jobMatchesTarget(job, { coordKey, cacheKey }));
    },
    [state.jobs]
  );

  const api = useMemo<VideoRenderQueueApi>(
    () => ({
      state,
      enqueueRender,
      cancelJob,
      retryJob,
      includeAudioAndRender,
      saveJob,
      revealJob,
      copyJob,
      dragJob,
      removeJob,
      clearFinished,
      setExpanded,
      dismissToast,
      findJob
    }),
    [
      state,
      enqueueRender,
      cancelJob,
      retryJob,
      includeAudioAndRender,
      saveJob,
      revealJob,
      copyJob,
      dragJob,
      removeJob,
      clearFinished,
      setExpanded,
      dismissToast,
      findJob
    ]
  );

  return (
    <VideoRenderQueueContext.Provider value={api}>
      {children}
    </VideoRenderQueueContext.Provider>
  );
}

export function useOptionalVideoRenderQueue(): VideoRenderQueueApi | null {
  return useContext(VideoRenderQueueContext);
}

export function useVideoRenderQueue(): VideoRenderQueueApi {
  const ctx = useContext(VideoRenderQueueContext);
  if (ctx === null) {
    throw new Error("useVideoRenderQueue must be used within a VideoRenderQueueProvider");
  }
  return ctx;
}
