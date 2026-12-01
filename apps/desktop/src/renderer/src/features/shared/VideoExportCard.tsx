// Per-(format, preset) export card. Renders the same shape as
// `<CopyButton>` (image L/M/H) — preset label + dim +
// bytes + click-to-copy overlay + FILE chip — but talks to the
// video-aware bus verbs instead of the image clipboard ones.
//
// Click the card body → encode + `clipboard:copyVideoFile` (places
// the media file on the platform clipboard).
// Click the FILE chip → `clipboard:copyVideoPath` (writes the
// platform-native path as text).
// Drag the FILE chip → run-scoped export preflight, then `startVideoDrag`
// starts the native drag from the cached file with a poster-frame icon.
//
// The card disables itself while encoding (`Encoding…` subtitle
// replaces the dim/bytes meta) so the user knows the click is
// in-flight. Other cards stay clickable — each (format, preset) has
// its own state machine.

import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import type { VideoExportProgressPhase, VideoPreset } from "@pwrsnap/shared";
import type { CopyButtonMetric } from "./CopyButton";
import type { ExportButtonState } from "./useVideoExportPresets";
import type { VideoExportCardMode } from "./video-export-card-mode";
import type { RenderQueueJobStatus } from "./video-render-queue-state";
import { FoIcon } from "../float-over/FoIcons";

export type VideoExportCardQueueState = {
  readonly status: RenderQueueJobStatus;
  readonly phase: VideoExportProgressPhase | null;
  readonly ratio: number | null;
  readonly error: string | null;
};

export type VideoExportCardProps = {
  readonly format: "gif" | "mp4";
  readonly preset: VideoPreset;
  /** Display label — "Low" / "Med" / "High" (the format prefix
   *  lives elsewhere; this is just the preset tier). */
  readonly label: string;
  /** Keyboard hint owned by the active parent surface (never this card). */
  readonly kbd: string | null;
  /** Output dimensions string from `useVideoPresetMetrics`. May be
   *  estimated (no cache row yet) or exact (post-encode). */
  readonly dim: string;
  /** Byte-size label, optionally prefixed with "~" when estimated. */
  readonly bytes: string;
  /** Current state from `useVideoExportPresets.states[key]`. */
  readonly state: ExportButtonState;
  /** Whether this preset can run immediately (`immediate` / `cached`) or
   *  requires an explicit Render action (`render-first`). Defaults to
   *  `"immediate"` for compact popovers without a render queue. */
  readonly mode?: VideoExportCardMode;
  /** Live queue state when an explicit render job matches this exact card's
   *  coordinates/cache identity. */
  readonly queueState?: VideoExportCardQueueState | undefined;
  /** Triggered by clicking the card body when immediate or cached. */
  readonly onCopy: () => void;
  /** Triggered by clicking the FILE chip when immediate or cached. */
  readonly onCopyPath: () => void;
  /** Triggered by dragging the FILE chip when immediate or cached. */
  readonly onDrag: () => void;
  /** Triggered when the card requires an explicit Render action. */
  readonly onRender?: (() => void) | undefined;
  /** Triggered when clicking a card whose job is already queued/rendering. */
  readonly onOpenQueue?: (() => void) | undefined;
};

const COPIED_VISIBLE_MS = 1200;

function splitDimensionLabel(dim: string): readonly [string, string] {
  const match = /^(.+?)\s+×\s+(.+)$/.exec(dim);
  if (match === null) return [dim, ""];
  return [`${match[1]} ×`, match[2]];
}

function splitBytesLabel(bytes: string): readonly [string, string] {
  const match = /^(.+?)\s+([A-Z]+)$/.exec(bytes);
  if (match === null) return [bytes, ""];
  return [match[1], match[2]];
}

export function VideoExportCard({
  format,
  preset,
  label,
  kbd,
  dim,
  bytes,
  state,
  mode = "immediate",
  queueState,
  onCopy,
  onCopyPath,
  onDrag,
  onRender,
  onOpenQueue
}: VideoExportCardProps): ReactElement {
  // Local success timers. All three actions share one state cell, so
  // the action tag is load-bearing: only a successful media clipboard
  // write may pulse the card-body "Copied" overlay, and only a
  // successful path clipboard write may mark the FILE chip "Copied".
  // A completed drag prepared a file, but changed no clipboard state.
  const [copiedPulse, setCopiedPulse] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);
  const progressId = useId();
  const cardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevStateRef = useRef<ExportButtonState>(state);

  useEffect(() => {
    const previous = prevStateRef.current;
    // A new request, error, or scope reset must not inherit the prior
    // capture/action's short-lived success badge. This matters when a user
    // retries inside the 1.2 s pulse or changes capture/range immediately.
    if (state.kind !== "done") {
      setCopiedPulse(false);
      setPathCopied(false);
      if (cardTimerRef.current !== null) {
        clearTimeout(cardTimerRef.current);
        cardTimerRef.current = null;
      }
      if (pathTimerRef.current !== null) {
        clearTimeout(pathTimerRef.current);
        pathTimerRef.current = null;
      }
    }
    const completedCurrentAction =
      state.kind === "done" &&
      (previous.kind !== "done" ||
        previous.action !== state.action ||
        previous.path !== state.path);

    if (completedCurrentAction && state.action === "copy") {
      setCopiedPulse(true);
      if (cardTimerRef.current !== null) clearTimeout(cardTimerRef.current);
      cardTimerRef.current = setTimeout(() => {
        setCopiedPulse(false);
        cardTimerRef.current = null;
      }, COPIED_VISIBLE_MS);
    } else if (completedCurrentAction && state.action === "path") {
      setPathCopied(true);
      if (pathTimerRef.current !== null) clearTimeout(pathTimerRef.current);
      pathTimerRef.current = setTimeout(() => {
        setPathCopied(false);
        pathTimerRef.current = null;
      }, COPIED_VISIBLE_MS);
    }
    prevStateRef.current = state;
  }, [state]);

  useEffect(() => {
    return () => {
      if (cardTimerRef.current !== null) clearTimeout(cardTimerRef.current);
      if (pathTimerRef.current !== null) clearTimeout(pathTimerRef.current);
    };
  }, []);

  const isQueueActive =
    queueState !== undefined &&
    (queueState.status === "queued" || queueState.status === "rendering");
  const isQueueFailed =
    mode === "render-first" && queueState?.status === "failed";
  const isQueueCancelled =
    mode === "render-first" && queueState?.status === "cancelled";
  const requiresRender = mode === "render-first" && onRender !== undefined;
  const isInlineRunning = state.kind === "running";
  const isRunning = isInlineRunning || isQueueActive;

  const activePhase = isInlineRunning
    ? state.phase
    : isQueueActive
      ? (queueState.phase ?? (queueState.status === "queued" ? "queued" : "encoding"))
      : null;
  const activeRatio = isInlineRunning
    ? state.ratio
    : isQueueActive
      ? queueState.ratio
      : null;

  const handleCardClick = (): void => {
    if (isInlineRunning) return;
    if (isQueueActive) {
      onOpenQueue?.();
      return;
    }
    if (requiresRender) {
      onRender();
      return;
    }
    onCopy();
  };

  const handleFileClick = (event: React.MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    if (isInlineRunning) return;
    if (isQueueActive) {
      onOpenQueue?.();
      return;
    }
    if (requiresRender) {
      onRender();
      return;
    }
    onCopyPath();
  };

  const handleDragStart = (event: React.DragEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    if (isRunning || requiresRender) return;
    onDrag();
  };

  const progressPercent =
    isRunning && activeRatio !== null ? Math.round(activeRatio * 100) : null;
  const progressLabel =
    !isRunning
      ? null
      : activePhase === "queued"
        ? "Queued"
        : activePhase === "palette"
          ? "Building palette"
          : activePhase === "finalizing"
            ? "Finalizing"
            : "Encoding";
  const isCopyError = (state.kind === "error" && state.action === "copy") || isQueueFailed;
  const isFileError = !requiresRender && state.kind === "error" && state.action !== "copy";

  const [dimLine1, dimLine2] = splitDimensionLabel(dim);
  const [bytesLine1, bytesLine2] = splitBytesLabel(bytes);

  const formatTitle = format === "gif" ? "GIF" : "MP4";
  const kbdSuffix = kbd === null ? "" : ` · ${kbd}`;
  const cardTitle = isCopyError
    ? `Failed: ${state.kind === "error" ? state.message : (queueState?.error ?? "Render failed")}`
    : isQueueActive
      ? `${progressLabel}${progressPercent === null ? "…" : ` ${progressPercent}%`} · click to view render queue`
      : isInlineRunning
        ? `${progressLabel}${progressPercent === null ? "…" : ` ${progressPercent}%`}`
        : requiresRender
          ? `Render ${label} ${formatTitle}${kbdSuffix}`
          : `Copy ${label} ${formatTitle} to clipboard${kbdSuffix}`;
  const cardDetail = isCopyError || isRunning
    ? undefined
    : requiresRender
      ? isQueueCancelled
        ? "Previous render was cancelled — click to render again"
        : "Queues background render — copy, save, or drag when ready"
      : mode === "cached"
        ? "Cached · instant"
        : undefined;
  const fileTitle = isFileError
    ? `${state.action === "path" ? "Copy path" : "File export"} failed: ${state.message}`
    : isQueueActive
      ? `${progressLabel}${progressPercent === null ? "…" : ` ${progressPercent}%`} · click to open render queue`
      : requiresRender
        ? `Render ${label} ${formatTitle} first to copy path or drag file`
        : `Click to copy ${label} ${formatTitle} file path · drag for the file itself`;
  const fileAriaLabel = isFileError
    ? `${state.action === "path" ? "Copy path" : "File export"} failed: ${state.message}`
    : isQueueActive
      ? `${label} ${formatTitle}: ${progressLabel}, open render queue`
      : requiresRender
        ? `Render ${label} ${formatTitle}`
        : `Copy ${label} ${formatTitle} file path to clipboard, or drag for the file`;
  const fileChipLabel = pathCopied
    ? "Copied"
    : isFileError
      ? "Failed"
      : isQueueActive
        ? activePhase === "queued"
          ? "Queued"
          : "Rendering"
        : requiresRender
          ? "Render"
          : "File";

  return (
    <div className="fo__copy-card" data-export-mode={mode}>
      <button
        type="button"
        className={
          "fo__copy-btn" +
          (copiedPulse ? " is-copied" : "") +
          (isRunning ? " is-running" : "") +
          (isCopyError ? " is-error" : "") +
          (requiresRender && !isRunning ? " is-render-required" : "") +
          (mode === "cached" && !isRunning ? " is-cached" : "")
        }
        onClick={handleCardClick}
        disabled={isInlineRunning}
        // The fast tooltip: an encode error's message or render-queue note lives here.
        data-tip={cardTitle}
        {...(cardDetail === undefined ? {} : { "data-tip-detail": cardDetail })}
        aria-label={
          isRunning
            ? `${label} ${formatTitle}: ${progressLabel}${
                progressPercent === null ? "" : ` ${progressPercent}%`
              }`
            : requiresRender
              ? `Render ${label} ${formatTitle}`
              : `Copy ${label} ${formatTitle} to clipboard`
        }
        aria-busy={isRunning}
        aria-describedby={isRunning ? progressId : undefined}
      >
        <div className="fo__copy-btn-row1">
          <span className="fo__copy-label">{label}</span>
          {kbd === null ? null : <span className="fo__copy-kbd">{kbd}</span>}
        </div>
        <div className="fo__copy-meta">
          {isRunning ? (
            <span
              className={
                "fo__export-progress" + (progressPercent === null ? " is-indeterminate" : "")
              }
              aria-hidden="true"
            >
              <span className="fo__export-progress-label">
                <span>{progressLabel}</span>
                <span>{progressPercent === null ? "…" : `${progressPercent}%`}</span>
              </span>
              <span className="fo__export-progress-track" aria-hidden="true">
                <span
                  className="fo__export-progress-fill"
                  style={
                    progressPercent === null
                      ? undefined
                      : { width: `${progressPercent}%` }
                  }
                />
              </span>
            </span>
          ) : isCopyError ? (
            <span className="fo__copy-dim">
              <span>Failed</span>
              <span>retry?</span>
            </span>
          ) : (
            <>
              <span className="fo__copy-dim">
                <span>{dimLine1}</span>
                {dimLine2.length > 0 ? <span>{dimLine2}</span> : null}
              </span>
              <span className="fo__copy-bytes">
                <span>{bytesLine1}</span>
                {bytesLine2.length > 0 ? <span>{bytesLine2}</span> : null}
              </span>
            </>
          )}
        </div>
        <span className="fo__copy-overlay" aria-hidden="true">
          Copied
        </span>
      </button>
      {isRunning ? (
        <span
          id={progressId}
          className="sr-only"
          role="progressbar"
          aria-label={`${label} ${formatTitle} export`}
          aria-busy="true"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(progressPercent === null ? {} : { "aria-valuenow": progressPercent })}
          aria-valuetext={
            progressPercent === null
              ? `${progressLabel}, progress unavailable`
              : `${progressLabel}, ${progressPercent}%`
          }
        >
          {progressPercent === null
            ? `${progressLabel}, progress unavailable`
            : `${progressLabel}, ${progressPercent}%`}
        </span>
      ) : null}
      <a
        className={
          "fo__copy-file" +
          (pathCopied ? " is-copied" : "") +
          (isFileError ? " is-error" : "") +
          (requiresRender && !isQueueActive ? " is-render-action" : "") +
          (isQueueActive ? " is-queued-action" : "")
        }
        // Native drag is only legal once the export is cached or quick enough
        // to feel immediate. Heavy uncached work exposes an explicit Render
        // action instead of starting FFmpeg inside an OS drag gesture.
        draggable={!isRunning && !requiresRender}
        aria-disabled={isInlineRunning}
        href="#"
        data-tip={fileTitle}
        aria-label={fileAriaLabel}
        role="button"
        onClick={handleFileClick}
        onDragStart={handleDragStart}
        data-format={format}
        data-preset={preset}
      >
        {requiresRender || isQueueActive ? null : <FoIcon name="hand" size={10} />}
        {fileChipLabel}
      </a>
    </div>
  );
}

/** Helper to extract a label/byte pair from a metrics map. Used by
 *  the grid wrapper to feed each card; exported separately so a
 *  unit test can verify the "no cache row yet" fallback path. */
export function readMetric(
  metric: CopyButtonMetric | undefined,
  fallback: { dim: string; bytes: string }
): { dim: string; bytes: string } {
  if (metric === undefined) return fallback;
  return { dim: metric.dim, bytes: metric.bytes };
}
