// Floating render-queue toast in the lower-left `.app-toast-stack`, modeled on
// PwrSnap's `AppUpdateBanner`, PwrAgnt's `ProgressStrip` / `AppUpdateBanner`,
// and PwrGit's `BulkSyncToast`.
//
// Two states, both floating over the Library in the fixed bottom-left stack so
// toggling between them never shifts surrounding content:
//   • Compact: single fixed-width card showing the focal job's phase, determinate
//     or indeterminate progress track, tabular percent / size, immediate actions,
//     and an Expand control into the full queue.
//   • Expanded: same fixed-width card growing upward with a bounded scrollable
//     list of every queued, rendering, ready, cancelled, and failed job, plus
//     a Collapse control back to compact.
//
// Accessibility & pointer-safety rules (shared with AppUpdateBanner):
//   • `aria-atomic={false}` + `aria-live="off"` on ticking percentages and
//     progressbars so screen readers hear phase transitions, not "42%… 44%…".
//   • `aria-disabled` (not `disabled`) on Cancel while cancelling so Chromium
//     never drops focus to `<body>`.
//   • Trailing action slot holds Cancel while active and Dismiss once settled.

import type { ReactElement } from "react";
import { revealInFileManagerLabel } from "@pwrsnap/shared";
import { formatBytes } from "../../lib/format-bytes";
import { FoIcon } from "../float-over/FoIcons";
import { useVideoRenderQueue } from "./VideoRenderQueueContext";
import {
  formatExcludedMp4AudioBanner,
  isRenderJobActive,
  summarizeRenderQueue,
  type RenderQueueJob
} from "./video-render-queue-state";

function phaseLabel(job: RenderQueueJob): string {
  if (job.status === "queued") return "Queued";
  if (job.status === "rendering") {
    if (job.phase === "palette") return "Building palette";
    if (job.phase === "finalizing") return "Finalizing";
    return "Encoding";
  }
  if (job.status === "ready") return "Ready";
  if (job.status === "cancelled") return "Cancelled";
  return "Failed";
}

function progressPercent(job: RenderQueueJob): number | undefined {
  if (job.status === "ready") return 100;
  if (!isRenderJobActive(job) || job.ratio === null) return undefined;
  return Math.min(99, Math.max(0, Math.round(job.ratio * 100)));
}

function statusMetaLine(job: RenderQueueJob): string {
  if (job.status === "queued") {
    return job.detail.length > 0 ? `Waiting for render slot · ${job.detail}` : "Waiting for render slot";
  }
  if (job.status === "rendering") {
    const stage = phaseLabel(job);
    return job.detail.length > 0 ? `${stage} · ${job.detail}` : `${stage}…`;
  }
  if (job.status === "ready") {
    if (job.error !== null) return job.error;
    return job.detail.length > 0 ? job.detail : "Ready to copy, save, reveal, or drag";
  }
  if (job.status === "cancelled") {
    return job.detail.length > 0 ? `Cancelled · ${job.detail}` : "Cancelled before finishing";
  }
  return job.error ?? "Render failed";
}

function ChevronIcon({ direction }: { readonly direction: "up" | "down" }): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {direction === "up" ? (
        <path d="M4 10l4-4 4 4" />
      ) : (
        <path d="M4 6l4 4 4-4" />
      )}
    </svg>
  );
}

function CloseIcon(): ReactElement {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function WarningIcon(): ReactElement {
  return (
    <svg
      className="render-queue-toast__audio-warning-icon"
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 14.2 13.2a.9.9 0 0 1-.78 1.35H2.58a.9.9 0 0 1-.78-1.35L8 2.2Z" />
      <path d="M8 6.2v3.3" />
      <path d="M8 11.9h.01" />
    </svg>
  );
}

function ExcludedAudioWarningBanner({
  job,
  onIncludeAudio
}: {
  readonly job: RenderQueueJob;
  readonly onIncludeAudio: () => void;
}): ReactElement | null {
  if (job.excludedAudio === null || job.cancelling) return null;
  const active = isRenderJobActive(job);
  if (!active && job.status !== "ready") return null;
  const message = formatExcludedMp4AudioBanner(
    job.excludedAudio,
    active ? "active" : "ready"
  );
  return (
    <div
      className="render-queue-toast__audio-warning"
      data-testid="render-queue-audio-warning"
    >
      <WarningIcon />
      <span className="render-queue-toast__audio-warning-text">{message}</span>
      <button
        type="button"
        className="render-queue-toast__audio-warning-btn"
        onClick={onIncludeAudio}
      >
        {active ? "Include audio" : "Render with audio"}
      </button>
    </div>
  );
}

function ProgressTrack({
  job,
  label
}: {
  readonly job: RenderQueueJob;
  readonly label: string;
}): ReactElement {
  const active = isRenderJobActive(job);
  const pct = progressPercent(job);
  const indeterminate = active && pct === undefined;
  const toneClass =
    job.status === "ready"
      ? " is-ready"
      : job.status === "failed"
        ? " is-failed"
        : job.status === "cancelled"
          ? " is-cancelled"
          : "";
  return (
    <div
      className={
        "app-update-banner__track render-queue-toast__track" +
        (indeterminate ? " app-update-banner__track--indeterminate" : "") +
        toneClass
      }
      role="progressbar"
      aria-live="off"
      aria-label={label}
      aria-valuemin={indeterminate ? undefined : 0}
      aria-valuemax={indeterminate ? undefined : 100}
      aria-valuenow={indeterminate ? undefined : (pct ?? 0)}
    >
      <span
        style={
          indeterminate
            ? undefined
            : { width: `${String(job.status === "ready" ? 100 : (pct ?? 0))}%` }
        }
      />
    </div>
  );
}

function ReadyJobActions({
  job,
  revealLabel,
  onCopy,
  onSave,
  onReveal,
  onDrag
}: {
  readonly job: RenderQueueJob;
  readonly revealLabel: string;
  readonly onCopy: () => void;
  readonly onSave: () => void;
  readonly onReveal: () => void;
  readonly onDrag: () => void;
}): ReactElement {
  const copyFeedback = job.actionFeedback?.kind === "copied";
  const saveFeedback = job.actionFeedback?.kind === "saved";
  return (
    <div className="render-queue-toast__ready-actions">
      <button
        type="button"
        className="app-update-banner__restart render-queue-toast__btn"
        onClick={onCopy}
        data-tip={`Copy rendered ${job.presetLabel} to clipboard`}
      >
        {copyFeedback ? "Copied" : "Copy"}
      </button>
      <button
        type="button"
        className="app-update-banner__dismiss render-queue-toast__btn"
        onClick={onSave}
        data-tip={`Save rendered ${job.presetLabel} to a file`}
      >
        {saveFeedback ? "Saved" : "Save"}
      </button>
      <button
        type="button"
        className="app-update-banner__dismiss render-queue-toast__btn"
        onClick={onReveal}
        aria-label={revealLabel}
        data-tip={revealLabel}
      >
        Reveal
      </button>
      <a
        className="render-queue-toast__drag"
        href="#"
        role="button"
        draggable
        aria-label={`Drag rendered ${job.presetLabel} file`}
        data-tip={`Drag rendered ${job.presetLabel} file`}
        onClick={(event) => {
          event.preventDefault();
        }}
        onDragStart={(event) => {
          event.preventDefault();
          onDrag();
        }}
      >
        <FoIcon name="hand" size={10} />
        <span>Drag</span>
      </a>
    </div>
  );
}

export function VideoRenderQueueToast(): ReactElement | null {
  const {
    state,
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
    dismissToast
  } = useVideoRenderQueue();

  const summary = summarizeRenderQueue(state);
  if (!summary.visible || summary.focalJob === null) return null;

  const platform = typeof window !== "undefined" ? window.pwrsnapApi?.platform : undefined;
  const revealLabel = revealInFileManagerLabel(platform);
  const toneClass =
    summary.tone === "failed"
      ? " app-update-banner--error render-queue-toast--failed"
      : summary.tone === "cancelled"
        ? " render-queue-toast--cancelled"
        : summary.tone === "ready"
          ? " render-queue-toast--ready"
          : "";

  const focal = summary.focalJob;
  const hasSettled = summary.counts.total > summary.counts.active;

  if (!state.expanded) {
    const focalPct = progressPercent(focal);
    const focalMetric =
      focal.status === "ready" && focal.result !== null
        ? formatBytes(focal.result.byteSize)
        : isRenderJobActive(focal)
          ? focalPct === undefined
            ? "…"
            : `${focalPct}%`
          : phaseLabel(focal);

    return (
      <aside
        className={`app-update-banner render-queue-toast render-queue-toast--compact${toneClass}`}
        role="status"
        aria-live="polite"
        aria-atomic={false}
        aria-label="Video render queue"
        data-testid="video-render-queue-toast"
        data-state="compact"
      >
        <div className="render-queue-toast__header">
          <p className="app-update-banner__eyebrow render-queue-toast__eyebrow">
            {summary.eyebrow}
          </p>
          <button
            type="button"
            className="render-queue-toast__toggle"
            aria-expanded={false}
            aria-label="Expand render queue"
            data-tip="Expand render queue"
            data-testid="render-queue-toggle"
            onClick={() => setExpanded(true)}
          >
            <span>{summary.counts.total > 1 ? `Queue (${summary.counts.total})` : "Details"}</span>
            <ChevronIcon direction="up" />
          </button>
        </div>

        <div className="render-queue-toast__compact-body">
          <div className="render-queue-toast__headline-row">
            <p className="app-update-banner__message render-queue-toast__headline">
              {focal.presetLabel} · {focal.captureLabel}
            </p>
            <span className="render-queue-toast__stat" aria-live="off">
              {focalMetric}
            </span>
          </div>
          <ProgressTrack job={focal} label={`${focal.presetLabel} render progress`} />
          <p
            className={
              focal.status === "failed" || (focal.status === "ready" && focal.error !== null)
                ? "app-update-banner__meter render-queue-toast__meta is-error"
                : "app-update-banner__meter render-queue-toast__meta"
            }
            aria-live="off"
          >
            {statusMetaLine(focal)}
          </p>
          <ExcludedAudioWarningBanner
            job={focal}
            onIncludeAudio={() => includeAudioAndRender(focal.id)}
          />
        </div>

        <div className="render-queue-toast__footer">
          {isRenderJobActive(focal) ? (
            <>
              <span className="render-queue-toast__footer-hint">
                {summary.counts.queued > 0
                  ? `${summary.counts.queued} queued behind`
                  : "Rendering in background"}
              </span>
              <button
                type="button"
                className="app-update-banner__dismiss render-queue-toast__btn render-queue-toast__trailing"
                aria-disabled={focal.cancelling}
                onClick={() => {
                  if (focal.cancelling) return;
                  cancelJob(focal.id);
                }}
              >
                {focal.cancelling ? "Cancelling…" : "Cancel"}
              </button>
            </>
          ) : focal.status === "ready" ? (
            <>
              <ReadyJobActions
                job={focal}
                revealLabel={revealLabel}
                onCopy={() => {
                  void copyJob(focal.id);
                }}
                onSave={() => {
                  void saveJob(focal.id);
                }}
                onReveal={() => {
                  void revealJob(focal.id);
                }}
                onDrag={() => dragJob(focal.id)}
              />
              <button
                type="button"
                className="app-update-banner__dismiss render-queue-toast__btn render-queue-toast__trailing"
                aria-label="Dismiss render queue"
                onClick={dismissToast}
              >
                Dismiss
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="app-update-banner__restart render-queue-toast__btn"
                onClick={() => retryJob(focal.id)}
              >
                Retry
              </button>
              <button
                type="button"
                className="app-update-banner__dismiss render-queue-toast__btn render-queue-toast__trailing"
                aria-label="Dismiss render queue"
                onClick={dismissToast}
              >
                Dismiss
              </button>
            </>
          )}
        </div>
      </aside>
    );
  }

  const countParts: Array<{ key: string; label: string; tone: string }> = [];
  if (summary.counts.rendering > 0) {
    countParts.push({ key: "rendering", label: `${summary.counts.rendering} rendering`, tone: "active" });
  }
  if (summary.counts.queued > 0) {
    countParts.push({ key: "queued", label: `${summary.counts.queued} queued`, tone: "queued" });
  }
  if (summary.counts.ready > 0) {
    countParts.push({ key: "ready", label: `${summary.counts.ready} ready`, tone: "ready" });
  }
  if (summary.counts.cancelled > 0) {
    countParts.push({ key: "cancelled", label: `${summary.counts.cancelled} cancelled`, tone: "cancelled" });
  }
  if (summary.counts.failed > 0) {
    countParts.push({ key: "failed", label: `${summary.counts.failed} failed`, tone: "failed" });
  }

  return (
    <aside
      className={`app-update-banner render-queue-toast render-queue-toast--expanded${toneClass}`}
      role="status"
      aria-live="polite"
      aria-atomic={false}
      aria-label="Video render queue"
      data-testid="video-render-queue-toast"
      data-state="expanded"
    >
      <div className="render-queue-toast__header">
        <div className="render-queue-toast__header-left">
          <p className="app-update-banner__eyebrow render-queue-toast__eyebrow">
            Render queue
          </p>
          <div className="render-queue-toast__counts" aria-live="off">
            {countParts.map((part) => (
              <span key={part.key} className={`render-queue-toast__count is-${part.tone}`}>
                {part.label}
              </span>
            ))}
          </div>
        </div>
        <div className="render-queue-toast__header-actions">
          {hasSettled ? (
            <button
              type="button"
              className="render-queue-toast__clear"
              onClick={clearFinished}
            >
              {summary.counts.active > 0 ? "Clear finished" : "Clear all"}
            </button>
          ) : null}
          <button
            type="button"
            className="render-queue-toast__toggle"
            aria-expanded={true}
            aria-label="Collapse render queue"
            data-tip="Collapse to compact view"
            data-testid="render-queue-toggle"
            onClick={() => setExpanded(false)}
          >
            <span>Compact</span>
            <ChevronIcon direction="down" />
          </button>
        </div>
      </div>

      <ul className="render-queue-toast__list" data-testid="render-queue-list">
        {state.jobs.map((job) => {
          const pct = progressPercent(job);
          const active = isRenderJobActive(job);
          return (
            <li
              key={job.id}
              className={`render-queue-toast__item is-${job.status}`}
              data-testid={`render-queue-job-${job.status}`}
              data-job-id={job.id}
            >
              <div className="render-queue-toast__item-top">
                <span className={`render-queue-toast__badge is-${job.status}`}>
                  {job.status === "rendering" && pct !== undefined
                    ? `${phaseLabel(job)} ${pct}%`
                    : phaseLabel(job)}
                </span>
                <span className="render-queue-toast__item-title">
                  {job.presetLabel} · {job.captureLabel}
                </span>
                {job.status === "ready" && job.result !== null ? (
                  <span className="render-queue-toast__stat" aria-live="off">
                    {formatBytes(job.result.byteSize)}
                  </span>
                ) : null}
                {!active ? (
                  <button
                    type="button"
                    className="render-queue-toast__remove"
                    aria-label={`Remove ${job.presetLabel} from queue`}
                    data-tip="Remove from queue"
                    onClick={() => removeJob(job.id)}
                  >
                    <CloseIcon />
                  </button>
                ) : null}
              </div>

              {job.detail.length > 0 ? (
                <p className="render-queue-toast__item-detail">{job.detail}</p>
              ) : null}

              {active ? (
                <ProgressTrack job={job} label={`${job.presetLabel} render progress`} />
              ) : null}

              {job.error !== null ? (
                <p className="render-queue-toast__item-error">{job.error}</p>
              ) : null}

              <ExcludedAudioWarningBanner
                job={job}
                onIncludeAudio={() => includeAudioAndRender(job.id)}
              />

              <div className="render-queue-toast__item-actions">
                {active ? (
                  <button
                    type="button"
                    className="app-update-banner__dismiss render-queue-toast__btn render-queue-toast__trailing"
                    aria-disabled={job.cancelling}
                    onClick={() => {
                      if (job.cancelling) return;
                      cancelJob(job.id);
                    }}
                  >
                    {job.cancelling ? "Cancelling…" : "Cancel"}
                  </button>
                ) : job.status === "ready" ? (
                  <ReadyJobActions
                    job={job}
                    revealLabel={revealLabel}
                    onCopy={() => {
                      void copyJob(job.id);
                    }}
                    onSave={() => {
                      void saveJob(job.id);
                    }}
                    onReveal={() => {
                      void revealJob(job.id);
                    }}
                    onDrag={() => dragJob(job.id)}
                  />
                ) : (
                  <button
                    type="button"
                    className="app-update-banner__restart render-queue-toast__btn"
                    onClick={() => retryJob(job.id)}
                  >
                    Retry
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
