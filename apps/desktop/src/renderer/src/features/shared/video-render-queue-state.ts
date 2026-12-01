// Pure state machine and summary selectors for the Library video render queue.
//
// Separating the queue transitions from React / Electron IPC lets fast-check
// property & model tests hammer every ordering of enqueue, progress, cancel,
// retry, stale completions, expand/collapse, and dismiss against strict
// invariants — no stale runId can ever overwrite a newer attempt, and a
// changed edit/preset/audio key never aliases an older render.

import type {
  VideoExportAudio,
  VideoExportProgressEvent,
  VideoExportProgressPhase,
  VideoPreset,
  VideoRange
} from "@pwrsnap/shared";
import { videoSegmentsDepKey } from "./video-range";

export type RenderQueueJobStatus =
  | "queued"
  | "rendering"
  | "ready"
  | "cancelled"
  | "failed";

export type RenderQueueJobCoords = {
  readonly captureId: string;
  readonly format: "gif" | "mp4";
  readonly preset: VideoPreset;
  readonly range?: VideoRange | undefined;
  readonly segments?: readonly VideoRange[] | undefined;
  readonly audio?: VideoExportAudio | undefined;
};

export type RenderQueueJobResult = {
  readonly path: string;
  readonly byteSize: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly durationSec: number;
  readonly cacheKey: string | null;
};

export type RenderQueueActionFeedback = {
  readonly kind: "copied" | "saved" | "revealed";
  readonly label: string;
};

export type RenderQueueJob = {
  readonly id: string;
  readonly runId: string;
  /** Deterministic renderer-side coordinate key (captureId + format + preset + range + segments + audio). */
  readonly coordKey: string;
  /** Authoritative #858 cache identity from main (`video:presetMetrics` or `video:export`), or null until confirmed. */
  readonly cacheKey: string | null;
  readonly coords: RenderQueueJobCoords;
  /** Capture title / source app label. */
  readonly captureLabel: string;
  /** Short format + preset label, e.g. "High MP4" or "Med GIF". */
  readonly presetLabel: string;
  /** Immutable edit snapshot subtitle, e.g. "1512 × 982 · 4:32 · 100 cuts · Mic". */
  readonly detail: string;
  readonly status: RenderQueueJobStatus;
  readonly phase: VideoExportProgressPhase | null;
  /** 0..1 determinate progress, or null for indeterminate. */
  readonly ratio: number | null;
  readonly cancelling: boolean;
  readonly result: RenderQueueJobResult | null;
  readonly error: string | null;
  readonly actionFeedback: RenderQueueActionFeedback | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type RenderQueueState = {
  readonly jobs: readonly RenderQueueJob[];
  readonly expanded: boolean;
  readonly dismissed: boolean;
  /** Per-capture monotonic revision bumped whenever a capture's cache state
   *  changes (a render completes ready, or a ready job is cache-invalidated).
   *  Keyed per capture so concurrent completions across captures never clobber
   *  each other or trigger unrelated refetches. */
  readonly metricsRevisionByCapture: Readonly<Record<string, number>>;
};

export const INITIAL_RENDER_QUEUE_STATE: RenderQueueState = {
  jobs: [],
  expanded: false,
  dismissed: false,
  metricsRevisionByCapture: {}
};

const MAX_RETAINED_JOBS = 20;

const PRESET_NAMES: Readonly<Record<VideoPreset, string>> = {
  low: "Low",
  med: "Med",
  high: "High"
};

export function formatVideoPresetLabel(format: "gif" | "mp4", preset: VideoPreset): string {
  return `${PRESET_NAMES[preset]} ${format === "gif" ? "GIF" : "MP4"}`;
}

/** Deterministic coordinate key matching main's cache-key dimensions.
 *  A changed capture, format, preset, range, cuts, or MP4 audio choice
 *  always yields a distinct key. */
export function buildRenderCoordKey(
  coords: RenderQueueJobCoords,
  presenterRevision?: string | null
): string {
  const rangePart =
    coords.range === undefined
      ? "default"
      : `${coords.range.start.toFixed(3)}-${coords.range.end.toFixed(3)}`;
  const segmentsPart = videoSegmentsDepKey(coords.segments);
  const audioPart =
    coords.format === "gif"
      ? "silent"
      : coords.audio === undefined
        ? "pref"
        : `s${coords.audio.includeSystemAudio ? 1 : 0}m${coords.audio.includeMicrophone ? 1 : 0}`;
  const presenterPart = presenterRevision ?? "";
  return [
    coords.captureId,
    coords.format,
    coords.preset,
    rangePart,
    segmentsPart,
    audioPart,
    presenterPart
  ].join("|");
}

export function isRenderJobActive(job: Pick<RenderQueueJob, "status">): boolean {
  return job.status === "queued" || job.status === "rendering";
}

export function jobMatchesTarget(
  job: Pick<RenderQueueJob, "coordKey" | "cacheKey">,
  target: { readonly coordKey: string; readonly cacheKey?: string | null | undefined }
): boolean {
  if (
    job.cacheKey !== null &&
    target.cacheKey !== undefined &&
    target.cacheKey !== null
  ) {
    return job.cacheKey === target.cacheKey;
  }
  return job.coordKey === target.coordKey;
}

export type EnqueueRenderRequest = {
  readonly id: string;
  readonly runId: string;
  readonly coordKey: string;
  readonly cacheKey: string | null;
  readonly coords: RenderQueueJobCoords;
  readonly captureLabel: string;
  readonly detail: string;
  readonly now: number;
};

export type RenderQueueAction =
  | { readonly kind: "enqueue"; readonly request: EnqueueRenderRequest }
  | { readonly kind: "progress"; readonly event: VideoExportProgressEvent; readonly now: number }
  | {
      readonly kind: "complete";
      readonly jobId: string;
      readonly runId: string;
      readonly outcome: "ready";
      readonly result: RenderQueueJobResult;
      readonly now: number;
    }
  | {
      readonly kind: "complete";
      readonly jobId: string;
      readonly runId: string;
      readonly outcome: "cancelled";
      readonly now: number;
    }
  | {
      readonly kind: "complete";
      readonly jobId: string;
      readonly runId: string;
      readonly outcome: "failed";
      readonly message: string;
      readonly now: number;
    }
  | { readonly kind: "markCancelling"; readonly jobId: string; readonly now: number }
  | { readonly kind: "retry"; readonly jobId: string; readonly runId: string; readonly now: number }
  | {
      readonly kind: "actionError";
      readonly jobId: string;
      readonly runId: string;
      readonly message: string;
      readonly invalidateReady: boolean;
      readonly now: number;
    }
  | {
      readonly kind: "setActionFeedback";
      readonly jobId: string;
      readonly runId: string;
      readonly feedback: RenderQueueActionFeedback | null;
    }
  | { readonly kind: "setExpanded"; readonly expanded: boolean }
  | { readonly kind: "removeJob"; readonly jobId: string }
  | { readonly kind: "clearFinished" }
  | { readonly kind: "dismiss" };

export type EnqueueDecision =
  | { readonly action: "start"; readonly jobId: string; readonly runId: string }
  | { readonly action: "existing"; readonly jobId: string };

/** Decide whether an enqueue request should launch a new `video:export` call
 *  or coalesce with an existing active/ready job for the exact same identity. */
export function planEnqueueDecision(
  state: RenderQueueState,
  target: { readonly coordKey: string; readonly cacheKey: string | null },
  proposedId: string,
  proposedRunId: string
): EnqueueDecision {
  const existing = state.jobs.find((job) => jobMatchesTarget(job, target));
  if (existing !== undefined) {
    if ((isRenderJobActive(existing) && !existing.cancelling) || existing.status === "ready") {
      return { action: "existing", jobId: existing.id };
    }
    return { action: "start", jobId: existing.id, runId: proposedRunId };
  }
  return { action: "start", jobId: proposedId, runId: proposedRunId };
}

function pruneSettledJobs(jobs: readonly RenderQueueJob[]): readonly RenderQueueJob[] {
  if (jobs.length <= MAX_RETAINED_JOBS) return jobs;
  const kept: RenderQueueJob[] = [];
  let settledCount = 0;
  const activeCount = jobs.filter(isRenderJobActive).length;
  const maxSettled = Math.max(0, MAX_RETAINED_JOBS - activeCount);
  for (const job of jobs) {
    if (isRenderJobActive(job)) {
      kept.push(job);
    } else if (settledCount < maxSettled) {
      kept.push(job);
      settledCount += 1;
    }
  }
  return kept;
}

export function renderQueueReducer(
  state: RenderQueueState,
  action: RenderQueueAction
): RenderQueueState {
  switch (action.kind) {
    case "enqueue": {
      const { request } = action;
      const existingIndex = state.jobs.findIndex((job) =>
        jobMatchesTarget(job, { coordKey: request.coordKey, cacheKey: request.cacheKey })
      );
      if (existingIndex >= 0) {
        const existing = state.jobs[existingIndex]!;
        if ((isRenderJobActive(existing) && !existing.cancelling) || existing.status === "ready") {
          return state.dismissed ? { ...state, dismissed: false } : state;
        }
        const restarted: RenderQueueJob = {
          ...existing,
          runId: request.runId,
          coordKey: request.coordKey,
          cacheKey: request.cacheKey ?? existing.cacheKey,
          coords: request.coords,
          captureLabel: request.captureLabel,
          presetLabel: formatVideoPresetLabel(request.coords.format, request.coords.preset),
          detail: request.detail,
          status: "queued",
          phase: "queued",
          ratio: null,
          cancelling: false,
          result: null,
          error: null,
          actionFeedback: null,
          updatedAt: request.now
        };
        const jobs = state.jobs.map((job, idx) => (idx === existingIndex ? restarted : job));
        return { ...state, jobs, dismissed: false };
      }

      const job: RenderQueueJob = {
        id: request.id,
        runId: request.runId,
        coordKey: request.coordKey,
        cacheKey: request.cacheKey,
        coords: request.coords,
        captureLabel: request.captureLabel,
        presetLabel: formatVideoPresetLabel(request.coords.format, request.coords.preset),
        detail: request.detail,
        status: "queued",
        phase: "queued",
        ratio: null,
        cancelling: false,
        result: null,
        error: null,
        actionFeedback: null,
        createdAt: request.now,
        updatedAt: request.now
      };
      return {
        ...state,
        jobs: pruneSettledJobs([job, ...state.jobs]),
        dismissed: false
      };
    }

    case "progress": {
      const { event, now } = action;
      let changed = false;
      const jobs = state.jobs.map((job) => {
        if (
          job.runId !== event.runId ||
          job.coords.captureId !== event.captureId ||
          job.coords.format !== event.format ||
          job.coords.preset !== event.preset ||
          !isRenderJobActive(job)
        ) {
          return job;
        }
        changed = true;
        if (event.phase !== "done") {
          const nextRatio =
            event.ratio === null ? null : Math.max(0, Math.min(0.99, event.ratio));
          return {
            ...job,
            status: event.phase === "queued" ? ("queued" as const) : ("rendering" as const),
            phase: event.phase,
            ratio: nextRatio,
            updatedAt: now
          };
        }
        if (event.outcome === "failed") {
          return {
            ...job,
            status: "failed" as const,
            phase: null,
            ratio: null,
            cancelling: false,
            error: event.error.message,
            updatedAt: now
          };
        }
        if (event.outcome === "cancelled") {
          return {
            ...job,
            status: "cancelled" as const,
            phase: null,
            ratio: null,
            cancelling: false,
            error: null,
            updatedAt: now
          };
        }
        return {
          ...job,
          status: "rendering" as const,
          phase: "finalizing" as const,
          ratio: 0.99,
          updatedAt: now
        };
      });
      return changed ? { ...state, jobs } : state;
    }

    case "complete": {
      const index = state.jobs.findIndex(
        (job) => job.id === action.jobId && job.runId === action.runId
      );
      if (index < 0) return state;
      const target = state.jobs[index]!;
      let updated: RenderQueueJob;
      if (action.outcome === "ready") {
        updated = {
          ...target,
          cacheKey: action.result.cacheKey ?? target.cacheKey,
          status: "ready",
          phase: null,
          ratio: 1,
          cancelling: false,
          result: action.result,
          error: null,
          actionFeedback: null,
          updatedAt: action.now
        };
        const jobs = state.jobs.map((job, idx) => (idx === index ? updated : job));
        const captureId = target.coords.captureId;
        const nextCaptureRev = (state.metricsRevisionByCapture[captureId] ?? 0) + 1;
        return {
          ...state,
          jobs,
          dismissed: false,
          metricsRevisionByCapture: {
            ...state.metricsRevisionByCapture,
            [captureId]: nextCaptureRev
          }
        };
      }
      if (action.outcome === "cancelled") {
        updated = {
          ...target,
          status: "cancelled",
          phase: null,
          ratio: null,
          cancelling: false,
          error: null,
          updatedAt: action.now
        };
      } else {
        updated = {
          ...target,
          status: "failed",
          phase: null,
          ratio: null,
          cancelling: false,
          error: action.message,
          updatedAt: action.now
        };
      }
      const jobs = state.jobs.map((job, idx) => (idx === index ? updated : job));
      return { ...state, jobs };
    }

    case "markCancelling": {
      let changed = false;
      const jobs = state.jobs.map((job) => {
        if (job.id !== action.jobId || !isRenderJobActive(job) || job.cancelling) {
          return job;
        }
        changed = true;
        return { ...job, cancelling: true, updatedAt: action.now };
      });
      return changed ? { ...state, jobs } : state;
    }

    case "retry": {
      const index = state.jobs.findIndex((job) => job.id === action.jobId);
      if (index < 0) return state;
      const target = state.jobs[index]!;
      if (isRenderJobActive(target)) return state;
      const retried: RenderQueueJob = {
        ...target,
        runId: action.runId,
        status: "queued",
        phase: "queued",
        ratio: null,
        cancelling: false,
        result: null,
        error: null,
        actionFeedback: null,
        updatedAt: action.now
      };
      const jobs = state.jobs.map((job, idx) => (idx === index ? retried : job));
      return { ...state, jobs, dismissed: false };
    }

    case "actionError": {
      let changed = false;
      let invalidatedCaptureId: string | null = null;
      const jobs = state.jobs.map((job) => {
        if (
          job.id !== action.jobId ||
          job.runId !== action.runId ||
          job.status !== "ready"
        ) {
          return job;
        }
        changed = true;
        if (action.invalidateReady) {
          invalidatedCaptureId = job.coords.captureId;
          return {
            ...job,
            status: "failed" as const,
            phase: null,
            ratio: null,
            result: null,
            error: action.message,
            actionFeedback: null,
            updatedAt: action.now
          };
        }
        return {
          ...job,
          error: action.message,
          actionFeedback: null,
          updatedAt: action.now
        };
      });
      if (!changed) return state;
      if (invalidatedCaptureId !== null) {
        const nextRev = (state.metricsRevisionByCapture[invalidatedCaptureId] ?? 0) + 1;
        return {
          ...state,
          jobs,
          metricsRevisionByCapture: {
            ...state.metricsRevisionByCapture,
            [invalidatedCaptureId]: nextRev
          }
        };
      }
      return { ...state, jobs };
    }

    case "setActionFeedback": {
      let changed = false;
      const jobs = state.jobs.map((job) => {
        if (
          job.id !== action.jobId ||
          job.runId !== action.runId ||
          job.status !== "ready"
        ) {
          return job;
        }
        changed = true;
        return { ...job, actionFeedback: action.feedback, error: action.feedback !== null ? null : job.error };
      });
      return changed ? { ...state, jobs } : state;
    }

    case "setExpanded": {
      if (state.expanded === action.expanded) return state;
      return { ...state, expanded: action.expanded };
    }

    case "removeJob": {
      const target = state.jobs.find((job) => job.id === action.jobId);
      if (target === undefined || isRenderJobActive(target)) return state;
      const jobs = state.jobs.filter((job) => job.id !== action.jobId);
      return {
        ...state,
        jobs,
        expanded: jobs.length === 0 ? false : state.expanded
      };
    }

    case "clearFinished": {
      const jobs = state.jobs.filter(isRenderJobActive);
      return {
        ...state,
        jobs,
        expanded: jobs.length === 0 ? false : state.expanded,
        dismissed: jobs.length === 0 ? false : state.dismissed
      };
    }

    case "dismiss": {
      const hasActive = state.jobs.some(isRenderJobActive);
      if (hasActive) {
        return { ...state, expanded: false };
      }
      return {
        ...state,
        jobs: [],
        expanded: false,
        dismissed: true
      };
    }
  }
}

export type RenderQueueCounts = {
  readonly queued: number;
  readonly rendering: number;
  readonly ready: number;
  readonly cancelled: number;
  readonly failed: number;
  readonly active: number;
  readonly total: number;
};

export type RenderQueueSummary = {
  readonly visible: boolean;
  readonly counts: RenderQueueCounts;
  readonly focalJob: RenderQueueJob | null;
  readonly eyebrow: string;
  readonly tone: "active" | "ready" | "cancelled" | "failed";
};

export function summarizeRenderQueue(state: RenderQueueState): RenderQueueSummary {
  const counts = {
    queued: 0,
    rendering: 0,
    ready: 0,
    cancelled: 0,
    failed: 0,
    active: 0,
    total: state.jobs.length
  };
  let firstRendering: RenderQueueJob | null = null;
  let firstQueued: RenderQueueJob | null = null;
  let firstFailed: RenderQueueJob | null = null;
  let firstReady: RenderQueueJob | null = null;
  let firstCancelled: RenderQueueJob | null = null;

  for (const job of state.jobs) {
    counts[job.status] += 1;
    if (job.status === "rendering" && firstRendering === null) firstRendering = job;
    if (job.status === "queued" && firstQueued === null) firstQueued = job;
    if (job.status === "failed" && firstFailed === null) firstFailed = job;
    if (job.status === "ready" && firstReady === null) firstReady = job;
    if (job.status === "cancelled" && firstCancelled === null) firstCancelled = job;
  }
  counts.active = counts.queued + counts.rendering;

  const visible = state.jobs.length > 0 && (!state.dismissed || counts.active > 0);
  const focalJob =
    firstRendering ?? firstQueued ?? firstFailed ?? firstReady ?? firstCancelled;

  if (focalJob === null) {
    return {
      visible: false,
      counts,
      focalJob: null,
      eyebrow: "Render queue",
      tone: "ready"
    };
  }

  if (counts.active > 0) {
    const eyebrow =
      counts.rendering > 0
        ? counts.queued > 0
          ? `Rendering · ${counts.queued} queued`
          : counts.total > 1
            ? `Rendering · ${counts.ready}/${counts.total} ready`
            : "Rendering export"
        : counts.queued > 1
          ? `${counts.queued} renders queued`
          : "Queued render";
    return { visible, counts, focalJob, eyebrow, tone: "active" };
  }

  if (counts.failed > 0) {
    const eyebrow =
      counts.ready > 0
        ? `${counts.failed} failed · ${counts.ready} ready`
        : counts.failed > 1
          ? `${counts.failed} renders failed`
          : "Render failed";
    return {
      visible,
      counts,
      focalJob,
      eyebrow,
      tone: "failed"
    };
  }

  if (counts.ready > 0) {
    const eyebrow =
      counts.ready > 1
        ? `${counts.ready} renders ready`
        : "Render ready";
    return { visible, counts, focalJob, eyebrow, tone: "ready" };
  }

  return {
    visible,
    counts,
    focalJob,
    eyebrow: counts.cancelled > 1 ? `${counts.cancelled} renders cancelled` : "Render cancelled",
    tone: "cancelled"
  };
}
