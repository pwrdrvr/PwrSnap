// Inspectable, auditable speech-to-text filler cut suggestion review panel.
//
// Docked under `VideoTimeline` inside `VideoStage` ONLY when the user opts in
// via the transport's `Fillers` toggle. Never auto-runs on capture open and
// never auto-applies cuts: every suggestion can be auditioned (live join
// preview before cutting), boundary-adjusted, accepted individually or in one
// atomic undoable batch, skipped, or restored.

import type { ReactElement } from "react";
import type {
  SuggestionReviewStatus,
  VideoFillerAnalysisResult,
  VideoFillerCategory,
  VideoFillerSuggestion
} from "@pwrsnap/shared";
import { formatSpan, formatTimecode } from "../shared/video-range";

export type AnnotatedFillerSuggestion = VideoFillerSuggestion & {
  status: SuggestionReviewStatus;
};

export type FillerSuggestionsPanelProps = {
  loading: boolean;
  error: string | null;
  result: VideoFillerAnalysisResult | null;
  suggestions: readonly AnnotatedFillerSuggestion[];
  activeId: string | null;
  showDismissed: boolean;
  onToggleShowDismissed: () => void;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onPreview: (suggestion: AnnotatedFillerSuggestion) => void;
  onAccept: (suggestion: AnnotatedFillerSuggestion) => void;
  onRestoreApplied: (suggestion: AnnotatedFillerSuggestion) => void;
  onDismiss: (id: string) => void;
  onUndismiss: (id: string) => void;
  onAdjustBounds: (id: string, patch: { startSec?: number; endSec?: number }) => void;
  onApplyAll: () => void;
  onRescan: () => void;
  onOptInCloud: () => void;
  onClose: () => void;
};

const ADJUST_STEP_SEC = 0.05;

function categoryLabel(category: VideoFillerCategory): string {
  switch (category) {
    case "hesitation":
      return "Hesitation";
    case "repetition":
      return "Repeat";
    case "filler":
      return "Filler";
    case "false_start":
      return "False start";
  }
}

function backendLabel(result: VideoFillerAnalysisResult): string | null {
  if (result.transcriptBackend === "apple-speech") {
    return result.classifierBackend === "apple-fm"
      ? "On-device Speech + Apple FM"
      : "On-device Speech";
  }
  if (result.transcriptBackend === "openai-whisper") {
    return "OpenAI Whisper";
  }
  return null;
}

const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault();

export function FillerSuggestionsPanel(props: FillerSuggestionsPanelProps): ReactElement {
  const { loading, error, result, suggestions, activeId, showDismissed } = props;
  const pending = suggestions.filter((s) => s.status === "pending");
  const applied = suggestions.filter((s) => s.status === "applied");
  const dismissed = suggestions.filter((s) => s.status === "dismissed");
  const visible = suggestions.filter((s) => showDismissed || s.status !== "dismissed");
  const pendingSavedSec = pending.reduce((sum, s) => sum + Math.max(0, s.endSec - s.startSec), 0);
  const provenance = result !== null ? backendLabel(result) : null;

  return (
    <section
      className="vtl-fillers"
      aria-label="Filler cut suggestions"
      data-testid="filler-suggestions-panel"
    >
      <div className="vtl-fillers__head">
        <div className="vtl-fillers__title-group">
          <span className="vtl-fillers__eyebrow">FILLER SUGGESTIONS</span>
          {provenance !== null && (
            <span className="vtl-fillers__badge" data-testid="filler-suggestions-backend">
              {provenance}
            </span>
          )}
          {!loading && result?.status === "ok" && (
            <span className="vtl-fillers__summary" data-testid="filler-suggestions-summary">
              {pending.length > 0
                ? `${pending.length} suggested · −${formatSpan(pendingSavedSec, 1)}`
                : applied.length > 0
                  ? `${applied.length} applied`
                  : "0 fillers found"}
              {pending.length > 0 && applied.length > 0 ? ` · ${applied.length} applied` : ""}
            </span>
          )}
        </div>

        <div className="vtl-fillers__head-actions">
          {!loading && pending.length > 0 && (
            <button
              type="button"
              className="vtl__chip is-accent"
              onMouseDown={keepFocus}
              onClick={props.onApplyAll}
              data-tip="Apply all pending filler cuts in one undoable step"
              data-testid="filler-suggestions-apply-all"
            >
              Apply all ({pending.length})
            </button>
          )}
          {!loading && dismissed.length > 0 && (
            <button
              type="button"
              className={`vtl__chip${showDismissed ? " is-accent" : ""}`}
              onMouseDown={keepFocus}
              onClick={props.onToggleShowDismissed}
              data-testid="filler-suggestions-toggle-dismissed"
            >
              {showDismissed ? "Hide skipped" : `Skipped (${dismissed.length})`}
            </button>
          )}
          {!loading && result !== null && result.status === "ok" && (
            <button
              type="button"
              className="vtl__chip"
              onMouseDown={keepFocus}
              onClick={props.onRescan}
              data-tip="Re-run speech transcription and filler detection"
              data-testid="filler-suggestions-rescan"
            >
              Re-scan
            </button>
          )}
          <button
            type="button"
            className="vtl__chip"
            onMouseDown={keepFocus}
            onClick={props.onClose}
            aria-label="Close filler suggestions"
            data-testid="filler-suggestions-close"
          >
            Close
          </button>
        </div>
      </div>

      {loading && (
        <div className="vtl-fillers__state" role="status" data-testid="filler-suggestions-loading">
          Scanning spoken audio for filler words… Manual timeline editing remains available.
        </div>
      )}

      {!loading && error !== null && (
        <div className="vtl-fillers__state is-error" role="alert" data-testid="filler-suggestions-error">
          <span>{error}</span>
          <button type="button" className="vtl__chip" onMouseDown={keepFocus} onClick={props.onRescan}>
            Retry
          </button>
        </div>
      )}

      {!loading && error === null && result !== null && result.status === "no_audio" && (
        <div className="vtl-fillers__state" data-testid="filler-suggestions-no-audio">
          {result.message ?? "This recording has no audio track to transcribe."}
        </div>
      )}

      {!loading && error === null && result !== null && result.status === "unavailable" && (
        <div className="vtl-fillers__state" data-testid="filler-suggestions-unavailable">
          <span>{result.message ?? "Speech transcription is unavailable on this machine."}</span>
          {result.unavailableReason === "cloud_opt_in_available" && (
            <button
              type="button"
              className="vtl__chip is-accent"
              onMouseDown={keepFocus}
              onClick={props.onOptInCloud}
              data-testid="filler-suggestions-cloud-opt-in"
            >
              Transcribe with OpenAI
            </button>
          )}
        </div>
      )}

      {!loading && error === null && result !== null && result.status === "ok" && (
        <>
          {result.classifierNote !== undefined && (
            <div className="vtl-fillers__note" data-testid="filler-suggestions-note">
              {result.classifierNote}
            </div>
          )}
          {visible.length === 0 ? (
            <div className="vtl-fillers__state" data-testid="filler-suggestions-empty">
              {suggestions.length === 0
                ? `Scanned ${result.words.length} spoken words — no removable fillers detected.`
                : "All suggestions have been skipped. Toggle Skipped above to review them."}
            </div>
          ) : (
            <ul className="vtl-fillers__list" data-testid="filler-suggestions-list">
              {visible.map((item) => {
                const isActive = item.id === activeId;
                const dur = Math.max(0, item.endSec - item.startSec);
                return (
                  <li
                    key={item.id}
                    className={`vtl-fillers__row is-${item.status}${isActive ? " is-active" : ""}`}
                    onMouseEnter={() => props.onHover(item.id)}
                    onMouseLeave={() => props.onHover(null)}
                    data-testid={`filler-row-${item.id}`}
                  >
                    <button
                      type="button"
                      className="vtl-fillers__main"
                      onMouseDown={keepFocus}
                      onClick={() => props.onSelect(item.id)}
                    >
                      <span className="vtl-fillers__time">
                        {formatTimecode(item.startSec)}–{formatTimecode(item.endSec)}
                        <i>{formatSpan(dur, 1)}</i>
                      </span>
                      <span className="vtl-fillers__snippet">
                        {item.contextBefore !== "" && (
                          <span className="vtl-fillers__ctx">…{item.contextBefore} </span>
                        )}
                        <mark className="vtl-fillers__word">{item.text}</mark>
                        {item.contextAfter !== "" && (
                          <span className="vtl-fillers__ctx"> {item.contextAfter}…</span>
                        )}
                      </span>
                      <span className="vtl-fillers__meta">
                        <span className="vtl-fillers__tag">{categoryLabel(item.category)}</span>
                        {item.source === "apple-fm" && (
                          <span className="vtl-fillers__tag is-fm">Apple FM</span>
                        )}
                        {item.status === "applied" && (
                          <span className="vtl-fillers__tag is-applied">Cut</span>
                        )}
                      </span>
                    </button>

                    <div className="vtl-fillers__actions">
                      {item.status === "pending" && (
                        <div className="vtl-fillers__nudge" role="group" aria-label={`Adjust cut range for ${item.text}`}>
                          <button
                            type="button"
                            className="vtl-fillers__btn is-nudge"
                            onMouseDown={keepFocus}
                            onClick={() =>
                              props.onAdjustBounds(item.id, {
                                startSec: item.startSec - ADJUST_STEP_SEC
                              })
                            }
                            data-tip="Start 50 ms earlier"
                            aria-label={`Start ${item.text} cut 50 ms earlier`}
                            data-testid={`filler-start-minus-${item.id}`}
                          >
                            ‹
                          </button>
                          <button
                            type="button"
                            className="vtl-fillers__btn is-nudge"
                            onMouseDown={keepFocus}
                            onClick={() =>
                              props.onAdjustBounds(item.id, {
                                startSec: item.startSec + ADJUST_STEP_SEC
                              })
                            }
                            data-tip="Start 50 ms later"
                            aria-label={`Start ${item.text} cut 50 ms later`}
                            data-testid={`filler-start-plus-${item.id}`}
                          >
                            ›
                          </button>
                          <span className="vtl-fillers__nudge-sep" aria-hidden="true">|</span>
                          <button
                            type="button"
                            className="vtl-fillers__btn is-nudge"
                            onMouseDown={keepFocus}
                            onClick={() =>
                              props.onAdjustBounds(item.id, {
                                endSec: item.endSec - ADJUST_STEP_SEC
                              })
                            }
                            data-tip="End 50 ms earlier"
                            aria-label={`End ${item.text} cut 50 ms earlier`}
                            data-testid={`filler-end-minus-${item.id}`}
                          >
                            ‹
                          </button>
                          <button
                            type="button"
                            className="vtl-fillers__btn is-nudge"
                            onMouseDown={keepFocus}
                            onClick={() =>
                              props.onAdjustBounds(item.id, {
                                endSec: item.endSec + ADJUST_STEP_SEC
                              })
                            }
                            data-tip="End 50 ms later"
                            aria-label={`End ${item.text} cut 50 ms later`}
                            data-testid={`filler-end-plus-${item.id}`}
                          >
                            ›
                          </button>
                        </div>
                      )}

                      <button
                        type="button"
                        className="vtl-fillers__btn"
                        onMouseDown={keepFocus}
                        onClick={() => props.onPreview(item)}
                        data-tip="Preview join across this cut"
                        data-testid={`filler-preview-${item.id}`}
                      >
                        Preview
                      </button>

                      {item.status === "pending" && (
                        <>
                          <button
                            type="button"
                            className="vtl-fillers__btn is-accept"
                            onMouseDown={keepFocus}
                            onClick={() => props.onAccept(item)}
                            data-tip="Cut this filler (undoable)"
                            data-testid={`filler-accept-${item.id}`}
                          >
                            Cut
                          </button>
                          <button
                            type="button"
                            className="vtl-fillers__btn"
                            onMouseDown={keepFocus}
                            onClick={() => props.onDismiss(item.id)}
                            data-tip="Skip this suggestion"
                            data-testid={`filler-skip-${item.id}`}
                          >
                            Skip
                          </button>
                        </>
                      )}

                      {item.status === "applied" && (
                        <button
                          type="button"
                          className="vtl-fillers__btn"
                          onMouseDown={keepFocus}
                          onClick={() => props.onRestoreApplied(item)}
                          data-tip="Restore this span to the edit"
                          data-testid={`filler-keep-${item.id}`}
                        >
                          Keep
                        </button>
                      )}

                      {item.status === "dismissed" && (
                        <button
                          type="button"
                          className="vtl-fillers__btn"
                          onMouseDown={keepFocus}
                          onClick={() => props.onUndismiss(item.id)}
                          data-testid={`filler-restore-${item.id}`}
                        >
                          Restore
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
