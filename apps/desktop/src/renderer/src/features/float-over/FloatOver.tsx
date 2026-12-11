import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  CaptureEnrichment,
  CapturesLocation,
  ExportStrategy,
  PwrSnapError,
  Result,
  ShortcutPlatform,
  VideoRange
} from "@pwrsnap/shared";
import { normalizeTagLabel, capturesFolderDisplayPath, isAppleFmProvider } from "@pwrsnap/shared";
import { PwrSnapMark } from "../shared/BrandMark";
import {
  CopyButton,
  resolveImageCopyCards,
  type CopyAction,
  type CopyPreset
} from "../shared/CopyButton";
import { CodexStatusPill } from "../shared/CodexStatusPill";
import { enrichmentRunClock } from "../shared/EnrichmentRunClock";
import { AiConsentDialog } from "../shared/AiConsentDialog";
import { useFieldEditor } from "../shared/useFieldEditor";
import { HoverAutoplayVideo } from "../shared/HoverAutoplayVideo";
import { SourceChip } from "../shared/SourceChip";
import { AppUpdateRow } from "../update/AppUpdateRow";
import { TrashArmButton } from "../shared/TrashArmButton";
import type { PresetMetricMap } from "../shared/usePresetRenderMetrics";
import {
  VideoExportPresetsPanel,
  type VideoCopyShortcutRequest
} from "../shared/VideoExportPresetsPanel";
import { VideoTimeline } from "../shared/VideoTimeline";
import { useVideoTimelineAssets } from "../shared/useVideoTimelineAssets";
import { useVideoTrimRange, type UseVideoTrimRange } from "../shared/useVideoTrimRange";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { FoIcon } from "./FoIcons";
import { fitTagChips } from "./fitTagRow";
import { DOCK_TUCK_COUNTDOWN_MS } from "./float-over-dock-model";
import { ageTickMs, capturedAtMs, formatCaptureAgo, useNow } from "./float-over-age";

const VARIANTS = {
  compact: { showAnnotate: false, showAi: false, showFooter: false, showStorage: false, autoMs: 4000 },
  standard: { showAnnotate: true, showAi: true, showFooter: true, showStorage: false, autoMs: 6000 },
  full: { showAnnotate: true, showAi: true, showFooter: true, showStorage: true, autoMs: 8000 }
} as const;

type VariantId = keyof typeof VARIANTS;

/**
 * After a successful click on one of the toast's own copy cards (or a
 * card's FILE chip), the pointer leaving the window no longer resumes the
 * countdown: the bar drains what is left over this long and the toast
 * closes the way a countdown ends. Coming back inside it stops the drain.
 */
export const COPY_LEAVE_CLOSE_MS = 400;
/**
 * Dragging a file out of the toast arms it like a copy. During the native
 * drag the window gets no mouse events, only `dragover` while the pointer
 * is over it, every ~50ms; this long without one means it has left.
 */
export const DRAG_OUT_LEAVE_MS = 150;
/** The plain exit (`fo-out` in float-over.css). */
export const FADE_EXIT_MS = 220;
/** The fold into the screen edge (`fo-tuck` in float-over.css), used for
 *  every close that lands the snap on the edge tabs. */
export const TUCK_EXIT_MS = 260;

function dimText(w: number, h: number) {
  return `${w.toLocaleString()} × ${h.toLocaleString()}`;
}

/** Preview-size badge text from the capture's scale factor. Reads the
 *  real `device_pixel_ratio` instead of the old hardcoded "2× retina" so
 *  1× / 3× / fractional-DPI captures are labeled honestly. */
function dprBadgeLabel(dpr: number, platform?: string): string {
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const rounded = Math.round(scale * 10) / 10;
  const num = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
  if (platform === "darwin" && scale >= 2) return `${num}× retina`;
  if (platform !== "darwin" && scale > 1) return `${num}× High DPI`;
  return `${num}×`;
}

function fmtDurationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const mins = Math.floor(seconds / 60);
  const secs = (seconds - mins * 60).toFixed(1);
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

type TagMutationAction = "add" | "remove";

type TagMutation = {
  id: number;
  action: TagMutationAction;
  label: string;
  normalizedLabel: string;
};

type TagMutationFailure = Pick<TagMutation, "action" | "label"> & {
  message: string;
};

export type FloatOverTagMutationHandler = (
  label: string
) => Promise<Result<CaptureEnrichment, PwrSnapError>>;

function tagsWithMutation(tags: readonly string[], mutation: TagMutation | null): string[] {
  if (mutation === null) return [...tags];
  if (mutation.action === "remove") {
    return tags.filter((tag) => normalizeTagLabel(tag) !== mutation.normalizedLabel);
  }
  if (tags.some((tag) => normalizeTagLabel(tag) === mutation.normalizedLabel)) {
    return [...tags];
  }
  return [...tags, mutation.label];
}

/** Placeholder chips while the enrichment run is in flight. Static on
 *  purpose — they hold the row's shape, and a shimmer would repaint for the
 *  whole run. */
const TAG_GHOST_WIDTHS = [58, 76, 48] as const;
/** Mirrors `.fo__tags { gap }` and `.fo__tag-input { min-width }`. */
const TAG_ROW_GAP_PX = 4;
const TAG_INPUT_MIN_WIDTH_PX = 60;

function FoTags({
  tags,
  onAdd,
  onRemove,
  suggestions = [],
  onAcceptSuggest,
  onRejectSuggest,
  pendingMutation,
  failure,
  onRetry,
  aiPending = false
}: {
  tags: string[];
  onAdd: (t: string) => void;
  onRemove: (t: string) => void;
  suggestions?: Array<{ id: string; label: string }>;
  onAcceptSuggest: (suggestion: { id: string; label: string }) => void;
  onRejectSuggest: (suggestion: { id: string; label: string }) => void;
  pendingMutation: TagMutation | null;
  failure: TagMutationFailure | null;
  onRetry: () => void;
  /** The enrichment run is queued or running — hold the row with ghosts. */
  aiPending?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const busy = pendingMutation !== null;
  const shownSuggestions = suggestions.filter((s) => !tags.includes(s.label)).slice(0, 2);
  const chipCount = tags.length + shownSuggestions.length;
  // The row is TAG_ROW_LINES tall whatever lands in it (see fitTagRow.ts).
  // Chips past that collapse into "+N"; expanding is the user's click, so
  // the growth it causes is theirs, not a shift under them.
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [fitCount, setFitCount] = useState(Number.POSITIVE_INFINITY);
  const chipKey = [...tags, "\0", ...shownSuggestions.map((s) => s.label)].join("\u0001");
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null || expanded) return undefined;
    const measure = (): void => {
      const chips = Array.from(row.querySelectorAll<HTMLElement>(":scope > [data-tag-chip]"));
      const more = row.querySelector<HTMLElement>(":scope > .fo__tag-more");
      const next = fitTagChips(
        chips.map((chip) => chip.offsetWidth),
        {
          rowWidth: row.clientWidth,
          gap: TAG_ROW_GAP_PX,
          moreWidth: more?.offsetWidth ?? 0,
          inputMinWidth: TAG_INPUT_MIN_WIDTH_PX
        }
      );
      setFitCount((prev) => (prev === next ? prev : next));
    };
    measure();
    // Chip widths move when Geist swaps in; the row's width does not.
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const chip of Array.from(row.querySelectorAll(":scope > [data-tag-chip]"))) {
      observer.observe(chip);
    }
    return () => observer.disconnect();
  }, [chipKey, expanded]);
  const visibleCount = expanded ? chipCount : Math.min(fitCount, chipCount);
  const hiddenCount = chipCount - visibleCount;
  // Overflowed chips stay mounted — out of flow and invisible — so their
  // widths can still be measured when the row changes.
  const overflowClass = (index: number): string => (index >= visibleCount ? " is-overflow" : "");
  const showGhosts = aiPending && chipCount === 0;
  return (
    <div className="fo__tags" aria-busy={busy} ref={rowRef}>
      {tags.map((t, index) => (
        <span
          key={t}
          data-tag-chip=""
          className={`fo__tag${
            pendingMutation?.action === "add" &&
            normalizeTagLabel(t) === pendingMutation.normalizedLabel
              ? " is-pending"
              : ""
          }${overflowClass(index)}`}
        >
          {t}
          <button
            type="button"
            className="fo__tag-x"
            onClick={() => onRemove(t)}
            aria-label={`remove ${t}`}
            disabled={busy}
          >
            ×
          </button>
        </span>
      ))}
      {shownSuggestions.map((s, index) => (
        <span
          key={s.id}
          data-tag-chip=""
          className={`fo__tag is-suggest${overflowClass(tags.length + index)}`}
        >
          <button
            type="button"
            className="fo__tag-suggest-label"
            onClick={() => onAcceptSuggest(s)}
            title={`Use ${s.label}`}
            disabled={busy}
          >
            + {s.label}
          </button>
          <button
            type="button"
            className="fo__tag-x"
            onClick={() => onRejectSuggest(s)}
            aria-label={`reject ${s.label}`}
            disabled={busy}
          >
            ×
          </button>
        </span>
      ))}
      <button
        type="button"
        className={`fo__tag fo__tag-more${hiddenCount > 0 ? "" : " is-overflow"}`}
        onClick={() => setExpanded(true)}
        aria-label={`Show ${hiddenCount} more ${hiddenCount === 1 ? "tag" : "tags"}`}
        aria-hidden={hiddenCount > 0 ? undefined : true}
        tabIndex={hiddenCount > 0 ? undefined : -1}
      >
        +{Math.max(hiddenCount, 1)}
      </button>
      {showGhosts
        ? TAG_GHOST_WIDTHS.map((width) => (
            <span
              key={width}
              className="fo__tag-ghost"
              style={{ width }}
              aria-hidden
            />
          ))
        : null}
      <input
        className="fo__tag-input"
        placeholder={tags.length ? "" : "tag…"}
        value={draft}
        maxLength={64}
        onChange={(e) => setDraft(e.target.value)}
        // Typing a tag into a collapsed row would add it out of sight, and
        // Backspace would remove one the user cannot see.
        onFocus={() => {
          if (hiddenCount > 0) setExpanded(true);
        }}
        disabled={busy}
        onKeyDown={(e) => {
          if (e.key === "Enter" && draft.trim()) {
            onAdd(draft.trim());
            setDraft("");
            e.preventDefault();
          } else if (e.key === "Backspace" && !draft && tags.length) {
            onRemove(tags[tags.length - 1]!);
          }
        }}
      />
      {pendingMutation !== null ? (
        <span className="fo__tag-status" role="status">
          {pendingMutation.action === "add" ? "Adding" : "Removing"} “
          {pendingMutation.label}”…
        </span>
      ) : null}
      {failure !== null ? (
        <span className="fo__tag-error" role="alert">
          <span>
            Couldn’t {failure.action} “{failure.label}”: {failure.message}
          </span>
          <button type="button" className="fo__tag-retry" onClick={onRetry}>
            Retry
          </button>
        </span>
      ) : null}
    </div>
  );
}

/** Discriminated asset mode the toast renders.
 *
 *  - `image` (default): the existing screenshot flow — `<img>` preview
 *    with Low / Med / High clipboard buttons, drag-to-file, etc. No
 *    new behavior; the asset object passes through unchanged.
 *  - `video`: same chrome (header / scanner / annotate / AI / footer /
 *    Edit) but the preview element is a native `<video>` and the
 *    Low / Med / High clipboard row is replaced by a mini trim strip
 *    (40 px filmstrip + in/out handles bound to the record's
 *    `defaultRange`, persisted via `video:setDefaultRange`) above the
 *    GIF / MP4 L/M/H export cards. Every export / copy / drag call
 *    carries the displayed range explicitly, so the toast and the
 *    Library stage agree on what encodes. The toast stays cheap
 *    because `<video preload="metadata">` only loads the moov atom +
 *    first frame until the user actually plays.
 */
export type FloatOverAsset =
  | {
      kind: "image";
      src: string;
      enhancedSrc?: string | undefined;
      onCopy?: CopyAction;
      onCopyPath?: CopyAction;
      onDragFile?: () => void;
      onDragPreset?: (preset: "low" | "med" | "high") => void;
    }
  | {
      kind: "video";
      /**
       * The capture's own URL (`pwrsnap-capture://r/<id>` — the Range-aware
       * protocol handler streams the requested byte range).
       *
       * NOT what the preview player loads, and must not be wired to one:
       * a recording whose audible track is not the one a player takes needs
       * a prepared rendition, or it plays silence. `HoverAutoplayVideo`
       * resolves that from `captureId` + the flags below. Kept because the
       * toast's generic `src` prop is shared with the image variant.
       */
      src: string;
      /** Video capture id. Threads into the 6-card export grid
       *  (`VideoExportPresetsPanel`) which owns its own hooks for
       *  per-(format, preset) copy / drag / state — matching the
       *  library DetailRail's chrome exactly. */
      captureId: string;
      /** Encoded duration (sec). Surfaced in the preview-size chip
       *  AND drives the short-clip warning banner (clips under 1.5s
       *  are usually an accidental Stop press right after Start). */
      durationSec: number;
      /** What the recorder actually persisted, not merely what the user
       * requested before capture. Drives the post-recording confirmation. */
      hasSystemAudio?: boolean;
      hasMicrophoneAudio?: boolean;
      /** What the take asked for. The pair `requested && !has` is the
       * one the receipt exists to surface: a source the user turned on
       * that produced nothing. */
      requestedSystemAudio?: boolean;
      requestedMicrophone?: boolean;
      /** Source pixel size — sizes the mini-trim filmstrip cells. */
      widthPx: number;
      heightPx: number;
      /** Persisted trim range (`record.video.defaultRange`) that seeds
       *  the mini-trim handles. Fresh recordings arrive full-clip. */
      defaultRange: VideoRange;
      /** Discard the just-saved recording. Wired by the host to
       *  `library:delete` + `library:purge` + `float-over:dismiss`
       *  so the Library row, source file, and any cached exports
       *  all disappear. Shown as a destructive footer action. */
      onDiscard?: () => void;
    };

/** "3m 23s ago", ticking. Its own component so the clock re-renders
 *  this span, not the whole toast. */
function CaptureAge({ capturedAt }: { capturedAt: string | undefined }): React.ReactElement {
  const at = capturedAt === undefined ? null : capturedAtMs(capturedAt);
  const initial = Date.now();
  const now = useNow(at === null ? null : ageTickMs(at, initial));
  return <span>{at === null ? "just now" : formatCaptureAgo(at, now)}</span>;
}

export function FloatOver({
  variant = "standard",
  asset,
  shortcutPlatform = rendererShortcutPlatform(),
  src,
  enhancedSrc,
  srcW = 2880,
  srcH = 1800,
  srcBytes = 2.4 * 1024 * 1024,
  srcDpr = 2,
  capturedAt,
  exportStrategy = "legacy",
  capturesLocation = "documents",
  capturesRootOverridden = false,
  copyMetrics,
  copyPulses,
  videoCopyShortcut,
  onDismiss,
  onTimeout,
  dockable = false,
  sidebarVisible = true,
  externalHover = false,
  onEdit,
  onTrash,
  onCopy,
  onCopyPath,
  onDragFile,
  onDragPreset,
  startCountdown = true,
  initialTitle = "",
  initialDescription = "",
  initialTags = [],
  enrichment,
  providerAvailable = true,
  aiEnabled = false,
  aiConsentAccepted = false,
  aiSafetyDisabled = false,
  enrichmentProviderLabel,
  enrichmentModelLabel,
  enrichmentFallbackFromLabel,
  autoAcceptSuggestions = false,
  onEnableAi,
  onCancelEnrichment,
  onConfigureAi,
  onSetAutoAccept,
  onAcceptTitle,
  onAcceptDescription,
  onAddTag,
  onRemoveTag,
  onAcceptTag,
  onRejectTag
}: {
  variant?: VariantId;
  /** Asset descriptor. `image` keeps the existing screenshot toast
   *  unchanged; `video` swaps the preview + clipboard row for the
   *  video player + GIF/MP4 export. Optional for backwards-compat —
   *  call sites that haven't migrated stay on the image flow via
   *  `src` / `onCopy` / etc. */
  asset?: FloatOverAsset;
  /** Explicit host semantics for the shortcut hints rendered in this toast. */
  shortcutPlatform?: ShortcutPlatform;
  src: string;
  enhancedSrc?: string | undefined;
  srcW?: number;
  srcH?: number;
  srcBytes?: number;
  /** Capture's display scale factor (`device_pixel_ratio`). Drives the
   *  preview "Retina" badge and the DPI-aware export ladder. Defaults to
   *  2 to match the legacy hardcoded "2× retina" badge. */
  srcDpr?: number;
  /** The capture's `captured_at`. The header counts its age from this;
   *  without one it says "just now", as the design mocks do. */
  capturedAt?: string | undefined;
  /** Active export-preset strategy. `legacy` (default) keeps the cards
   *  visually identical for normal users; the DPI-aware strategies add
   *  the Retina/scale tags + rescale the dim estimates. */
  exportStrategy?: ExportStrategy;
  /** Active durable captures root. */
  capturesLocation?: CapturesLocation;
  /** PWRSNAP_DATA_ROOT controls the real path, which renderer cannot know. */
  capturesRootOverridden?: boolean;
  copyMetrics?: PresetMetricMap | undefined;
  copyPulses?: Readonly<Record<CopyPreset, number>> | undefined;
  videoCopyShortcut?: VideoCopyShortcutRequest | null | undefined;
  /** The user closed the toast: the X, the footer's Dismiss. */
  onDismiss?: () => void;
  /**
   * The countdown ran out (or the user pressed Tuck). `inFlight` says the
   * model had not answered yet, which is the host's cue to tuck the snap
   * to the screen-edge dock rather than close it. Without it the
   * countdown closes the toast through `onDismiss`, as it always did.
   */
  onTimeout?: (outcome: { inFlight: boolean }) => void;
  /**
   * The host can tuck this toast to the screen-edge dock. When it can and
   * enrichment will run, the countdown no longer waits for the model: it
   * runs `DOCK_TUCK_COUNTDOWN_MS` and ends in a tuck if the model is still
   * reading. False where PwrSnap cannot place windows (native Wayland) —
   * the toast then holds the corner until the model answers.
   */
  dockable?: boolean;
  /**
   * Settings → Recent captures. Off hides the Tuck button, which would
   * send the snap to a dock nobody can see, and a close onto the dock
   * fades instead of folding into an edge with nothing on it. Nothing
   * else here follows it: the countdown and its timeout are the same
   * either way.
   */
  sidebarVisible?: boolean;
  /** The pointer is over part of the float-over window that is not this
   *  toast (the rail beside it), or its menu is open. Pauses the
   *  countdown exactly as hovering the toast does. */
  externalHover?: boolean;
  /** Open the snap full size: the footer's Open, the Open chip on the
   *  preview, and a click on the picture itself. The parent dispatches
   *  `library:openInLibrary`, where the snap shows big and can be marked
   *  up. Without it the Open controls render disabled, never as live
   *  no-ops. */
  onEdit?: () => void;
  /** Move this snap to the Library's Trash (two clicks, see
   *  TrashArmButton). Image snaps only: a recording has Discard. */
  onTrash?: () => void;
  /** Fired when the user clicks Low / Med / High in the toast. The
   *  parent dispatches `clipboard:copy` with the preset; this
   *  component just animates the "copied" badge. Without this prop
   *  wired (which was the original bug), the buttons looked
   *  responsive but never actually copied anything. */
  onCopy?: CopyAction;
  /** Fired when the user clicks the FILE chip under a preset. Parent
   *  dispatches `clipboard:copy-path` so the rendered cache file's
   *  platform-native absolute path lands on the clipboard as text. */
  onCopyPath?: CopyAction;
  /** Fired from a drag-start gesture to hand a real PNG file to the OS. */
  onDragFile?: () => void;
  /** Fired from a Low / Med / High drag gesture to hand that preset to the OS. */
  onDragPreset?: (preset: "low" | "med" | "high") => void;
  startCountdown?: boolean;
  initialTitle?: string;
  initialDescription?: string;
  initialTags?: string[];
  enrichment?: CaptureEnrichment | null;
  /** Whether the selected enrichment backend (Codex or the chosen ACP agent)
   *  is usable. When false the toast offers "Configure AI" instead of Enable. */
  providerAvailable?: boolean;
  aiEnabled?: boolean;
  aiConsentAccepted?: boolean;
  aiSafetyDisabled?: boolean;
  /** Enrichment backend label for the status pill (e.g. "Codex", "Gemini"). */
  enrichmentProviderLabel?: string | undefined;
  /** Optional model id shown in parens in the status pill. */
  enrichmentModelLabel?: string | undefined;
  /** The primary backend's label when the caption run moved to its fallback. */
  enrichmentFallbackFromLabel?: string | undefined;
  /** Mirrors `settings.ai.autoAcceptSuggestions`. When true, the
   *  toast renders the checkbox in the "checked" state and trusts
   *  main to promote `suggested_*` → `accepted_*` on its own at the
   *  moment the enrichment completes. */
  autoAcceptSuggestions?: boolean;
  onEnableAi?: () => void;
  onCancelEnrichment?: (runId: string) => void;
  onConfigureAi?: () => void;
  /** Persist a flip of the auto-accept toggle. Wired to a
   *  `settings:write` dispatch in the host so the change survives
   *  the toast closing and applies to subsequent captures. */
  onSetAutoAccept?: (next: boolean) => void;
  onAcceptTitle?: (title: string) => void;
  onAcceptDescription?: (description: string) => void;
  /** Persist a user-typed tag through `library:addTag`. The returned
   *  enrichment is the authoritative tag snapshot used to reconcile
   *  the optimistic chip. */
  onAddTag?: FloatOverTagMutationHandler;
  /** Persist removal through `library:removeTag`. Result failures roll
   *  the optimistic removal back and remain visible with a Retry action. */
  onRemoveTag?: FloatOverTagMutationHandler;
  onAcceptTag?: (tagId: string) => void;
  onRejectTag?: (tagId: string) => void;
}) {
  const cfg = VARIANTS[variant];
  const aiStatus = enrichment?.status ?? null;
  const aiNeedsConsent = !aiEnabled || !aiConsentAccepted;
  const acceptedTitle = enrichment?.acceptedTitle ?? initialTitle;
  const suggestedTitle = enrichment?.suggestedTitle ?? "";
  const acceptedDescription = enrichment?.acceptedDescription ?? initialDescription;
  const suggestedDescription = enrichment?.suggestedDescription ?? "";
  const acceptedTags = enrichment?.acceptedTags ?? initialTags;
  const aiSuggestions =
    enrichment?.suggestedTags
      .filter((tag) => tag.id !== undefined && tag.accepted_at === null && tag.rejected_at === null)
      .map((tag) => ({ id: tag.id!, label: tag.label })) ?? [];
  const thinking = aiStatus === "queued" || aiStatus === "running";
  const aiFailed = aiStatus === "failed";
  const [aiConsentDialogOpen, setAiConsentDialogOpen] = useState<boolean>(false);
  // Derived "has unaccepted drafts" — replaces the one-shot `aiAccepted`
  // flag for the Use-button visibility. Necessary because main-side
  // auto-accept lands acceptedTitle/acceptedDescription without the
  // user clicking anything; the button must hide in that case too.
  const titleDraftMatchesAccepted =
    suggestedTitle.length > 0 && acceptedTitle === suggestedTitle;
  const descriptionDraftMatchesAccepted =
    suggestedDescription.length > 0 && acceptedDescription === suggestedDescription;
  const hasUnacceptedDrafts =
    (suggestedTitle.length > 0 && !titleDraftMatchesAccepted) ||
    (suggestedDescription.length > 0 && !descriptionDraftMatchesAccepted);
  const allDraftsAccepted =
    (suggestedTitle.length > 0 || suggestedDescription.length > 0) && !hasUnacceptedDrafts;
  // Note: the prior `copiedId` / `initiallyCopied` state is gone — the
  // shared CopyButton component now owns its own copied state and the
  // visual is the orange "Copied" overlay (no `is-primary` highlight,
  // no bytes-text swap). See features/shared/CopyButton.tsx.
  //
  // Title / Description provenance is owned by the shared
  // `useFieldEditor` hook so the float-over and the Library DetailRail
  // reason about accepted/suggested/manual the same way. The float-
  // over remounts on capture change (FloatOverHost's `key={record.id}`),
  // so the captureId-reset branch here only fires for in-place
  // enrichment updates — same shape as the sidebar.
  const fieldCaptureId = enrichment?.captureId ?? "fo-pre-capture";
  const [title, titleOrigin, setTitle, commitTitle] = useFieldEditor({
    captureId: fieldCaptureId,
    accepted: acceptedTitle,
    suggested: suggestedTitle
  });
  const [description, descriptionOrigin, setDescription, commitDescription] = useFieldEditor({
    captureId: fieldCaptureId,
    accepted: acceptedDescription,
    suggested: suggestedDescription
  });
  const [tags, setTags] = useState<string[]>(acceptedTags);
  const tagsRef = useRef<string[]>(acceptedTags);
  const confirmedTagsRef = useRef<string[]>(acceptedTags);
  const pendingTagMutationRef = useRef<TagMutation | null>(null);
  const nextTagMutationIdRef = useRef(0);
  const tagMutationMountedRef = useRef(true);
  const [pendingTagMutation, setPendingTagMutation] = useState<TagMutation | null>(null);
  const [tagMutationFailure, setTagMutationFailure] = useState<TagMutationFailure | null>(
    null
  );
  const [hovering, setHovering] = useState(false);
  // A trim-handle drag on the video strip takes pointer capture, so it
  // keeps running after the pointer leaves the toast — `mouseleave`
  // fires, `hovering` drops, and without this term the countdown would
  // resume and close the toast mid-drag, losing the trim. Cleared by
  // VideoTimeline on release / cancel / lost capture / unmount.
  const [trimDragging, setTrimDragging] = useState(false);
  const [progress, setProgress] = useState(1);
  const progressRef = useRef(1);
  // "fade" for a close that removes the snap, "tuck" for one that lands
  // it on the edge tabs (the window folds into that edge).
  const [exiting, setExiting] = useState<"fade" | "tuck" | null>(null);
  // The user took the snap: a copy card click that succeeded, a ⌘1–3
  // copy, or a file dragged out. Leaving the window now closes the toast
  // (COPY_LEAVE_CLOSE_MS) instead of resuming the countdown. Never
  // disarms; the toast remounts for every snap it shows.
  const [closeOnLeave, setCloseOnLeave] = useState(false);
  // While a file dragged out of the toast is in flight: the timer that
  // decides the pointer has left (DRAG_OUT_LEAVE_MS without a dragover).
  const dragOutRef = useRef(false);
  const dragOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [storage, setStorage] = useState({ drive: false, dropbox: false, s3: false });
  const [visibleSrc, setVisibleSrc] = useState(src);
  const [sourceLoaded, setSourceLoaded] = useState(false);

  const isSuggestedDescriptionPreview =
    descriptionOrigin === "suggested" && suggestedDescription.trim().length > 0;
  // Countdown time spent running, banked each time a run stops. Only a
  // run adds to it, so an effect re-run while paused adds nothing.
  const elapsedAtPause = useRef(0);
  const rafRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The preview `<video>`, handed to the trim strip so dragging an
  // in/out handle parks the preview on that frame.
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  // One local selection owns the preview, duration badge, timeline and
  // exports, including drag frames before the debounced persist lands.
  const videoTrim = useVideoTrimRange({
    captureId: asset?.kind === "video" ? asset.captureId : null,
    durationSec: asset?.kind === "video" ? asset.durationSec : 0,
    persistedRange: asset?.kind === "video" ? asset.defaultRange : null,
    persist: "range"
  });
  // Stable ref to `onDismiss` so the countdown effect can call the
  // latest callback without re-subscribing on every parent re-render.
  // Without this, an enrichment-arrived re-render (which creates a
  // fresh `onDismiss` function reference in FloatOverHost) would
  // retrigger the countdown effect mid-tick, restart the current run
  // to "now", and effectively halt the countdown's forward progress.
  // See bug vii.
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  // Exit-animation timeout handle. Stored in a ref so we can clear it
  // on unmount — without this, an in-flight `setTimeout(..., 220)` from
  // the previous capture's exit animation would survive a renderer
  // re-mount and call `onDismiss` ~220ms after the NEW toast appears,
  // hiding it. That was the "toast flashes for a microsecond" bug.
  // (With the persistent renderer + state machine added in this same
  // phase, re-mount is rare — but defensive cleanup is cheap.)
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Counter for tags the USER explicitly added/removed via the input
  // field or the suggestion-accept buttons. Distinct from `tags.length`
  // because enrichment auto-accept lands acceptedTags directly into
  // `tags` via the sync useEffect — that path must NOT pause the
  // countdown (otherwise the toast hangs indefinitely once Codex
  // auto-applies its suggestions). See bug vii.
  const userTagInteractionsRef = useRef(0);
  const [userTagInteractions, setUserTagInteractions] = useState(0);

  const replaceVisibleTags = useCallback((next: readonly string[]): void => {
    const copy = [...next];
    tagsRef.current = copy;
    setTags(copy);
  }, []);

  const runTagMutation = useCallback(
    (action: TagMutationAction, rawLabel: string): void => {
      const label = rawLabel.trim();
      const normalizedLabel = normalizeTagLabel(label);
      if (normalizedLabel.length === 0 || pendingTagMutationRef.current !== null) return;

      const isPresent = tagsRef.current.some(
        (tag) => normalizeTagLabel(tag) === normalizedLabel
      );
      // The persistence layer is idempotent too, but keeping duplicate
      // requests out of IPC prevents full-enrichment responses from racing
      // each other and briefly reverting another tag mutation.
      if ((action === "add" && isPresent) || (action === "remove" && !isPresent)) {
        setTagMutationFailure(null);
        return;
      }

      const handler = action === "add" ? onAddTag : onRemoveTag;
      if (handler === undefined) {
        setTagMutationFailure({
          action,
          label,
          message: "Tag saving is unavailable. Reopen the toast and try again."
        });
        return;
      }

      const mutation: TagMutation = {
        id: ++nextTagMutationIdRef.current,
        action,
        label,
        normalizedLabel
      };
      pendingTagMutationRef.current = mutation;
      setPendingTagMutation(mutation);
      setTagMutationFailure(null);
      replaceVisibleTags(tagsWithMutation(tagsRef.current, mutation));

      // Starting from a resolved Promise also turns a synchronous bridge
      // exception into the same actionable failure path as an invoke rejection.
      void Promise.resolve()
        .then(() => handler(label))
        .then((result) => {
          if (
            !tagMutationMountedRef.current ||
            pendingTagMutationRef.current?.id !== mutation.id
          ) {
            return;
          }
          pendingTagMutationRef.current = null;
          setPendingTagMutation(null);
          if (result.ok) {
            // The handler returns the complete accepted-tag snapshot in
            // canonical DB order/casing. Use it directly; the matching
            // aiRunUpdated broadcast remains the cross-window sync path.
            confirmedTagsRef.current = [...result.value.acceptedTags];
            replaceVisibleTags(result.value.acceptedTags);
            return;
          }
          replaceVisibleTags(confirmedTagsRef.current);
          setTagMutationFailure({ action, label, message: result.error.message });
        })
        .catch((cause: unknown) => {
          if (
            !tagMutationMountedRef.current ||
            pendingTagMutationRef.current?.id !== mutation.id
          ) {
            return;
          }
          pendingTagMutationRef.current = null;
          setPendingTagMutation(null);
          replaceVisibleTags(confirmedTagsRef.current);
          setTagMutationFailure({
            action,
            label,
            message: cause instanceof Error ? cause.message : String(cause)
          });
        });
    },
    [onAddTag, onRemoveTag, replaceVisibleTags]
  );

  useEffect(() => {
    tagMutationMountedRef.current = true;
    return () => {
      tagMutationMountedRef.current = false;
      pendingTagMutationRef.current = null;
    };
  }, []);

  // "Awaiting AI" covers the window between mount and the first
  // aiStatus broadcast — without this, the toast races the codex:enrich
  // dispatch and the countdown can deplete before Codex even queues
  // the run. We trust AI is going to show up when consent is granted;
  // a 3s grace caps the wait so a silent failure (codex never queued)
  // can't keep the toast pinned forever.
  const [awaitingAiTimedOut, setAwaitingAiTimedOut] = useState(false);
  useEffect(() => {
    if (aiNeedsConsent || aiStatus !== null) {
      setAwaitingAiTimedOut(false);
      return undefined;
    }
    setAwaitingAiTimedOut(false);
    const timer = setTimeout(() => setAwaitingAiTimedOut(true), 3000);
    return () => clearTimeout(timer);
  }, [aiNeedsConsent, aiStatus]);
  const awaitingAi = !aiNeedsConsent && providerAvailable && aiStatus === null && !awaitingAiTimedOut;

  const hasUserDescription =
    description.trim().length > 0 && descriptionOrigin === "manual";
  const hasUserTitle = title.trim().length > 0 && titleOrigin === "manual";
  // Note: accepting AI drafts (the "Save"/"Use" button) is intentionally
  // NOT a pause condition. It is a terminal action, not in-progress
  // editing — once the pointer leaves the toast the auto-close timer must
  // resume. A prior one-shot `aiAccepted` flag lived here and was never
  // reset, which pinned the toast on screen forever after a single Save.
  // Enrichment is going to run and the host can tuck: the countdown runs
  // while the model reads, and a snap still being read when it ends goes
  // to the dock. Otherwise the toast holds the corner until the model
  // answers, as it always did.
  const tuckMode = dockable && !aiNeedsConsent && providerAvailable;
  const inFlight = thinking || awaitingAi;
  const inFlightRef = useRef(inFlight);
  inFlightRef.current = inFlight;
  const onTimeoutRef = useRef(onTimeout);
  onTimeoutRef.current = onTimeout;
  const autoMs = tuckMode ? DOCK_TUCK_COUNTDOWN_MS : cfg.autoMs;
  const isPaused =
    (!tuckMode && inFlight) ||
    externalHover ||
    hovering ||
    trimDragging ||
    hasUserDescription ||
    hasUserTitle ||
    userTagInteractions > 0;

  const syncHoverFromPoint = (clientX: number, clientY: number): void => {
    const root = rootRef.current;
    if (root === null) return;
    const target = document.elementFromPoint(clientX, clientY);
    setHovering(target !== null && root.contains(target));
  };

  useEffect(() => {
    setVisibleSrc(src);
    setSourceLoaded(false);
  }, [src]);

  useEffect(() => {
    if (!sourceLoaded || enhancedSrc === undefined || enhancedSrc === src) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled) setVisibleSrc(enhancedSrc);
    };
    img.src = enhancedSrc;
    return () => {
      cancelled = true;
    };
  }, [sourceLoaded, src, enhancedSrc]);

  // useFieldEditor owns the accepted/suggested sync for title +
  // description. Tags mirror the latest authoritative enrichment, with
  // any single in-flight manual mutation re-applied so an unrelated AI
  // broadcast cannot erase the optimistic chip before its Result lands.
  useEffect(() => {
    confirmedTagsRef.current = [...acceptedTags];
    replaceVisibleTags(tagsWithMutation(acceptedTags, pendingTagMutationRef.current));
  }, [acceptedTags.join("\0"), replaceVisibleTags]);

  // A close through `onTimeout` lands the snap on the edge tabs whenever
  // they can be seen, so the window folds into that edge instead of
  // fading. Where there are no tabs (no dock, or Recent captures off) the
  // fold would point at nothing, and the plain fade plays.
  const tucksToEdge = dockable && sidebarVisible && onTimeout !== undefined;

  // Countdown over, the Tuck button, or a leave after a copy: play the
  // exit, then hand the host the outcome. Reads refs so a re-render
  // mid-exit cannot swap in a stale answer.
  const finishCountdown = (): void => {
    // Once. The countdown keeps ticking through the exit animation, so a
    // Tuck or X pressed near the end would otherwise close twice.
    if (exitTimerRef.current !== null) return;
    setExiting(tucksToEdge ? "tuck" : "fade");
    exitTimerRef.current = setTimeout(() => {
      const timeout = onTimeoutRef.current;
      if (timeout !== undefined) timeout({ inFlight: inFlightRef.current });
      else onDismissRef.current?.();
    }, tucksToEdge ? TUCK_EXIT_MS : FADE_EXIT_MS);
  };
  const finishCountdownRef = useRef(finishCountdown);
  finishCountdownRef.current = finishCountdown;

  // Enrichment updates the contents without restarting this countdown.
  // While paused nothing runs; a run banks its time when it stops. Once a
  // copy has armed `closeOnLeave`, a run no longer counts down `autoMs`:
  // it drains whatever is left of the bar over COPY_LEAVE_CLOSE_MS. Every
  // hold that pauses the countdown also holds the close.
  useEffect(() => {
    if (!startCountdown || !autoMs || isPaused) return;
    const runStart = Date.now();
    const drainFrom = progressRef.current;
    const tick = () => {
      const ran = Date.now() - runStart;
      const p = closeOnLeave
        ? Math.max(0, drainFrom * (1 - ran / COPY_LEAVE_CLOSE_MS))
        : Math.max(0, 1 - (elapsedAtPause.current + ran) / autoMs);
      progressRef.current = p;
      setProgress(p);
      if (p <= 0) {
        // Through a ref so we always reach the latest callbacks without
        // requiring the effect to re-subscribe on every parent re-render
        // (which would restart the run mid-tick and stall the
        // countdown — bug vii).
        finishCountdownRef.current();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      elapsedAtPause.current += Date.now() - runStart;
    };
    // `onDismiss` is intentionally NOT a dep — it is read via
    // `onDismissRef`. Adding it back would re-run this effect on
    // every parent re-render (e.g., enrichment IPC arrival),
    // restarting the run and freezing the countdown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPaused, startCountdown, autoMs, closeOnLeave]);

  // A click on a copy card (or its FILE chip) arms close-on-leave once
  // the copy reports success.
  const armingCopy = (action: CopyAction | undefined): CopyAction => (preset) => {
    const outcome = action?.(preset);
    if (outcome === undefined) {
      if (action !== undefined) setCloseOnLeave(true);
      return outcome;
    }
    return Promise.resolve(outcome).then((result) => {
      if (result.ok) setCloseOnLeave(true);
      return result;
    });
  };

  // ⌘1–3 arm it too. Main pulses a card for every shortcut copy (it owns
  // the chords globally, so this fires with another app frontmost); with
  // the pointer already elsewhere, the toast drains and closes right
  // away. The pulse counts are the host's and outlive a toast, so only a
  // rise past what this toast mounted with counts.
  const pulseTotal = (copyPulses?.low ?? 0) + (copyPulses?.med ?? 0) + (copyPulses?.high ?? 0);
  const pulseBaselineRef = useRef(pulseTotal);
  useEffect(() => {
    if (pulseTotal > pulseBaselineRef.current) setCloseOnLeave(true);
  }, [pulseTotal]);

  // No dragover for DRAG_OUT_LEAVE_MS: the dragged file, and the pointer
  // with it, has left the window.
  const awaitDragOutLeave = (): void => {
    if (dragOutTimerRef.current !== null) clearTimeout(dragOutTimerRef.current);
    dragOutTimerRef.current = setTimeout(() => {
      dragOutTimerRef.current = null;
      setHovering(false);
    }, DRAG_OUT_LEAVE_MS);
  };
  const endDragOut = (): void => {
    dragOutRef.current = false;
    if (dragOutTimerRef.current !== null) clearTimeout(dragOutTimerRef.current);
    dragOutTimerRef.current = null;
  };
  const awaitDragOutLeaveRef = useRef(awaitDragOutLeave);
  awaitDragOutLeaveRef.current = awaitDragOutLeave;
  const endDragOutRef = useRef(endDragOut);
  endDragOutRef.current = endDragOut;

  // A file dragged out of the preview or a card's FILE chip is the snap
  // being taken, like a copy: it arms close-on-leave, and the drag
  // leaving the window is the leave. Nothing holds the toast for the
  // drag.
  const startDragOut = (): void => {
    setCloseOnLeave(true);
    dragOutRef.current = true;
    awaitDragOutLeave();
  };

  useEffect(() => {
    const finishNativeDrag = (event?: MouseEvent | DragEvent): void => {
      endDragOutRef.current();
      // Backstop for the trim hold. The strip's own pointerup only
      // reaches `VideoTimeline` while pointer capture holds; if capture
      // was never taken (setPointerCapture threw) the release lands on
      // whatever element is under the pointer and the hold would stick,
      // pinning the toast on screen forever. A window-level mouseup
      // means the button is up, so it can never fire mid-drag.
      setTrimDragging(false);
      if (event !== undefined) {
        syncHoverFromPoint(event.clientX, event.clientY);
      }
    };

    const handleMouseMove = (event: MouseEvent): void => {
      syncHoverFromPoint(event.clientX, event.clientY);
    };
    const handleMouseOut = (event: MouseEvent): void => {
      if (event.relatedTarget === null) setHovering(false);
    };
    // Over the window mid-drag, the only sign of the pointer.
    const handleDragOver = (event: DragEvent): void => {
      if (!dragOutRef.current) return;
      syncHoverFromPoint(event.clientX, event.clientY);
      awaitDragOutLeaveRef.current();
    };
    const handleBlur = (): void => {
      setHovering(false);
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseout", handleMouseOut);
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("mouseup", finishNativeDrag);
    window.addEventListener("dragend", finishNativeDrag);
    window.addEventListener("drop", finishNativeDrag);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseout", handleMouseOut);
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("mouseup", finishNativeDrag);
      window.removeEventListener("dragend", finishNativeDrag);
      window.removeEventListener("drop", finishNativeDrag);
      window.removeEventListener("blur", handleBlur);
      endDragOutRef.current();
    };
    // Registered once: everything it calls is reached through refs, or
    // reads only refs (syncHoverFromPoint).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clear any pending exit-animation timer on unmount. Prevents a
  // setTimeout from a previous mount firing onDismiss after the NEW
  // toast has appeared (the "microsecond flash" bug).
  useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, []);

  const dismissNow = () => {
    if (exitTimerRef.current !== null) return;
    setExiting("fade");
    exitTimerRef.current = setTimeout(() => onDismiss?.(), FADE_EXIT_MS);
  };

  const dragFile = (event: React.DragEvent): void => {
    if (onDragFile === undefined) return;
    event.preventDefault();
    startDragOut();
    onDragFile();
  };

  const dragPreset = (preset: "low" | "med" | "high"): void => {
    if (onDragPreset === undefined) return;
    startDragOut();
    onDragPreset(preset);
  };

  return (
    <div
      ref={rootRef}
      className={[
        "fo",
        `fo--variant-${variant}`,
        exiting !== null ? "is-exiting" : "is-entering",
        exiting === "tuck" ? "is-tucking" : "",
        isPaused ? "is-paused" : "",
        thinking ? "is-thinking" : ""
      ]
        .join(" ")
        .trim()}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {startCountdown && autoMs ? (
        <div className="fo__progress">
          <div className="fo__progress-fill" style={{ transform: `scaleX(${progress})` }} />
        </div>
      ) : null}

      <div className="fo__scanner" />

      <div className="fo__hdr">
        <span className="fo__hdr-mark">
          <PwrSnapMark size={12} />
        </span>
        <div className="fo__hdr-meta">
          <div className="fo__hdr-title">
            {asset?.kind === "video" ? "Recording saved" : "Snap captured"}
          </div>
          {/* Video drops the sub-line: its dims and duration are both
              printed on the preview's corner overlays, and the video toast
              is the one that runs out of height (FLOAT_OVER_HEIGHT_MAX). */}
          {asset?.kind === "video" ? null : (
            <div className="fo__hdr-sub">
              {dimText(srcW, srcH)} · <CaptureAge capturedAt={capturedAt} />
            </div>
          )}
        </div>
        <div className="fo__hdr-actions">
          {/* Auto-dismiss pauses on hover / typing — no need for a
              separate Pin affordance. The footer Edit button is the
              primary editor entry; an extra pencil here would be
              redundant. */}
          {tuckMode && sidebarVisible && inFlight && onTimeout !== undefined ? (
            <button
              className="fo__icon-btn"
              type="button"
              data-tip="Tuck to the screen edge"
              data-tip-detail="Until the model answers"
              aria-label="Tuck to the screen edge"
              onClick={finishCountdown}
            >
              <FoIcon name="tuck" size={12} />
            </button>
          ) : null}
          <button
            className="fo__icon-btn"
            type="button"
            aria-label="Dismiss"
            data-tip="Dismiss"
            onClick={dismissNow}
          >
            <FoIcon name="x" size={12} />
          </button>
        </div>
      </div>

      {/* Everything between the header and the footer scrolls when the
          toast hits its ceiling (`--fo-max-h`, published by
          FloatOverHost). The header and footer stay pinned, because
          the alternative — which is what shipped — is that the window
          clips whatever ran past the ceiling, and the footer is last:
          Discard, Dismiss and Edit simply could not be clicked. The
          ceiling is ~12px above the video toast's natural height as of
          PR #638. Enrichment no longer moves that height (the tag row
          holds two lines and the Codex pill one), but an update row, a
          short-clip warning or an expanded "+N" tag row each cross it
          on their own. */}
      <div className="fo__body">
        {/* Renders nothing unless a downloaded update (or a failed
            install) is waiting. Under the header rather than beside the
            footer buttons so it never competes with Edit, this toast's
            own primary action. Its dismissal is renderer-scoped, so it
            survives this component's per-capture remount — see
            AppUpdateRow.tsx. */}
        {/* The receipt. Prose said "screen + microphone"; it could not say
            "microphone, and it recorded nothing", which is the outcome the
            whole pre-flight design exists to prevent. Same chips the
            selector and the recording HUD show, third density. The prose
            form survives as the accessible name so a screen reader still
            gets one sentence instead of three controls. */}
        {asset?.kind === "video" ? (
          <div
            className="fo__sources"
            data-testid="fo-sources"
            role="group"
            aria-label={`Captured: ${recordingSourcesLabel(asset)}`}
          >
            {recordingSourceReceipts(asset).map((receipt) => (
              <SourceChip
                key={receipt.source}
                source={receipt.source}
                state={receipt.state}
                density="static"
                meterTone="recorded"
                {...(receipt.why !== undefined
                  ? { why: RECEIPT_SILENT_MARK, detail: receipt.why }
                  : {})}
                testId={`fo-source-${receipt.source}`}
              />
            ))}
          </div>
        ) : null}

        <AppUpdateRow variant="float-over" />

        <div
          className={asset?.kind === "video" ? "fo__preview fo__preview--video" : "fo__preview"}
        >
          {asset?.kind === "video" ? (
            // The live trim owns both the playback window and the
            // preview's elapsed clock, before persistence completes.
            <HoverAutoplayVideo
              captureId={asset.captureId}
              // The descriptor's flags are optional on the type; a video
              // asset always carries all four (FloatOverHost fills them from
              // the record), and a missing one only costs a round trip that
              // resolves to the capture URL.
              video={{
                hasSystemAudio: asset.hasSystemAudio === true,
                hasMicrophoneAudio: asset.hasMicrophoneAudio === true,
                requestedSystemAudio: asset.requestedSystemAudio,
                requestedMicrophone: asset.requestedMicrophone
              }}
              videoRef={previewVideoRef}
              range={videoTrim.range}
            />
          ) : (
            // The picture is the door: a click opens it full size (a drag
            // still drags the PNG out). The Open chip below is the same
            // action as a real button, for the keyboard and for anyone
            // who would not think to click a picture.
            <img
              src={visibleSrc}
              alt="capture preview"
              className={onEdit !== undefined ? "fo__preview-open" : undefined}
              draggable
              onClick={() => onEdit?.()}
              onDragStart={dragFile}
              onLoad={() => {
                if (visibleSrc === src) setSourceLoaded(true);
              }}
            />
          )}
          <div className="fo__preview-dim">
            <FoIcon name="ruler" size={10} style={{ color: "var(--accent)" }} />
            <b>{dimText(srcW, srcH)}</b>
          </div>
          <div className="fo__preview-size">
            {asset?.kind === "video"
              ? fmtDurationLabel(videoTrim.range.end - videoTrim.range.start)
              : dprBadgeLabel(srcDpr, window.pwrsnapApi?.platform)}
          </div>

          {asset?.kind !== "video" && (
            <div className="fo__preview-actions">
              <div className="fo__preview-actions-l">
                <button
                  className="fo__hover-btn"
                  title="Drag PNG file"
                  draggable={onDragFile !== undefined}
                  onDragStart={dragFile}
                  disabled={onDragFile === undefined}
                >
                  <FoIcon name="hand" size={11} /> Drag
                </button>
              </div>
            </div>
          )}
          {asset?.kind !== "video" && (
            // Always on screen, so "you can see this bigger" is visible
            // before any hover; it grows its label while the preview is
            // hovered (CSS).
            <button
              className="fo__open"
              type="button"
              data-tip="Open full size"
              data-tip-detail="View, mark up, crop"
              aria-label="Open full size"
              onClick={() => onEdit?.()}
              disabled={onEdit === undefined}
            >
              <FoIcon name="expand" size={11} />
              <span className="fo__open-label" aria-hidden="true">Open full size</span>
            </button>
          )}
        </div>

        {/* Short-clip warning — clips under 1.5s are usually an
            accidental Stop right after the countdown ended. Surfaces a
            gentle "you sure?" with a one-tap Discard so users can blow
            the take away without hunting through the Library. Only
            renders for the video asset; image captures don't have a
            notion of "too short". */}
        {asset?.kind === "video" && asset.durationSec < 1.5 && asset.onDiscard !== undefined && (
          <div
            data-fo-warning="short-clip"
            style={{
              margin: "8px 12px 0",
              padding: "8px 10px",
              border: "1px solid rgba(255, 138, 31, 0.5)",
              background: "rgba(255, 138, 31, 0.08)",
              borderRadius: 6,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              font: "500 11px/1.4 var(--font-sans)",
              color: "var(--text-primary)"
            }}
          >
            <span>
              Very short ({fmtDurationLabel(asset.durationSec)}). Stop pressed too soon?
            </span>
            <button
              type="button"
              onClick={() => asset.onDiscard?.()}
              style={{
                padding: "4px 10px",
                borderRadius: 4,
                border: "1px solid rgba(239, 68, 68, 0.6)",
                background: "transparent",
                color: "#ef4444",
                font: "600 11px/1 var(--font-sans)",
                cursor: "pointer",
                whiteSpace: "nowrap"
              }}
            >
              Discard
            </button>
          </div>
        )}

        {asset?.kind === "video" ? (
          // Video export grid — sits in the same slot as the image
          // Low / Med / High copy buttons. Full 6-card chrome (GIF
          // L/M/H + MP4 L/M/H) matching the library DetailRail and
          // the tray popover; each card supports click-to-copy +
          // FILE-chip copy-path + FILE-chip drag-out via
          // `clipboard:copyVideoFile` / `copyVideoPath` /
          // `startVideoDrag`. The panel owns its own hooks (the
          // toast just hands it a captureId).
          //
          // Wrapper is a plain block (NOT `.fo__copy` which imposes
          // a 3-col grid) — the panel renders two
          // `.psl__copy-row-group` children that each impose their
          // own 3-col grid via `.psl__copy-row`. CSS ships from
          // library.css which app.css loads for every stage. The
          // 12px padding mirrors `.fo__copy`'s `padding: 10px 12px
          // 4px` so the grid sits at the same horizontal inset as
          // the image copy row.
          <div className="fo__export-grid">
            <FloatOverVideoExport
              asset={asset}
              trim={videoTrim}
              copyShortcut={videoCopyShortcut}
              onTrimDraggingChange={setTrimDragging}
              previewVideoRef={previewVideoRef}
              shortcutPlatform={shortcutPlatform}
            />
          </div>
        ) : (
          <div className="fo__copy">
            {resolveImageCopyCards({
              widthPx: srcW,
              heightPx: srcH,
              devicePixelRatio: srcDpr,
              byteSize: srcBytes,
              strategy: exportStrategy,
              metrics: copyMetrics ?? {},
              platform: window.pwrsnapApi?.platform
            }).map((card) => (
              <CopyButton
                key={card.preset}
                preset={card.preset}
                label={card.label}
                dim={card.dim}
                bytes={card.bytes}
                tag={card.tag}
                disabled={card.disabled}
                onCopy={armingCopy(onCopy)}
                {...(onCopyPath !== undefined ? { onCopyPath: armingCopy(onCopyPath) } : {})}
                {...(onDragPreset !== undefined ? { onDrag: dragPreset } : {})}
                copyPulse={copyPulses?.[card.preset] ?? 0}
              />
            ))}
          </div>
        )}

        {cfg.showAnnotate && (
          <div className="fo__annotate">
            <input
              className={`fo__title${titleOrigin === "suggested" ? " is-suggested" : ""}`}
              type="text"
              placeholder="Title — short headline"
              value={title}
              maxLength={120}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => {
                const trimmed = title.trim();
                if (
                  trimmed.length > 0 &&
                  trimmed !== acceptedTitle &&
                  titleOrigin === "manual"
                ) {
                  onAcceptTitle?.(trimmed);
                }
              }}
            />
            <textarea
              className={`fo__desc${descriptionOrigin === "suggested" ? " is-suggested" : ""}`}
              placeholder="Description — a sentence or two of context"
              value={description}
              maxLength={2000}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => {
                const trimmed = description.trim();
                if (
                  trimmed.length > 0 &&
                  trimmed !== acceptedDescription &&
                  descriptionOrigin === "manual"
                ) {
                  onAcceptDescription?.(trimmed);
                }
              }}
              rows={2}
            />
            <FoTags
              tags={tags}
              onAdd={(t) => {
                runTagMutation("add", t);
                // Bumping the user-interaction counter — not just
                // tags.length — is what keeps the countdown paused on
                // user-added tags WITHOUT being tricked into a permanent
                // pause when Codex's auto-accept lands acceptedTags via
                // the enrichment broadcast. See bug vii.
                userTagInteractionsRef.current += 1;
                setUserTagInteractions(userTagInteractionsRef.current);
              }}
              onRemove={(t) => {
                runTagMutation("remove", t);
                userTagInteractionsRef.current += 1;
                setUserTagInteractions(userTagInteractionsRef.current);
              }}
              suggestions={aiSuggestions}
              onAcceptSuggest={(suggestion) => {
                replaceVisibleTags([...tags, suggestion.label]);
                userTagInteractionsRef.current += 1;
                setUserTagInteractions(userTagInteractionsRef.current);
                onAcceptTag?.(suggestion.id);
              }}
              onRejectSuggest={(suggestion) => {
                onRejectTag?.(suggestion.id);
              }}
              pendingMutation={pendingTagMutation}
              failure={tagMutationFailure}
              aiPending={thinking}
              onRetry={() => {
                if (tagMutationFailure !== null) {
                  runTagMutation(tagMutationFailure.action, tagMutationFailure.label);
                }
              }}
            />
          </div>
        )}

        {cfg.showAi && (
          <div className="fo__ai-row">
            <CodexStatusPill
              status={aiStatus}
              draftAvailable={
                suggestedTitle.trim().length > 0 || suggestedDescription.trim().length > 0
              }
              accepted={allDraftsAccepted}
              needsConsent={aiNeedsConsent}
              safetyDisabled={aiSafetyDisabled}
              error={enrichment?.error}
              fallbackAfterRefusal={isAppleFmProvider(enrichment?.fallbackFrom)}
              clock={enrichmentRunClock(enrichment)}
              {...(enrichmentProviderLabel !== undefined
                ? { providerLabel: enrichmentProviderLabel }
                : {})}
              {...(enrichmentModelLabel !== undefined
                ? { modelLabel: enrichmentModelLabel }
                : {})}
              {...(enrichmentFallbackFromLabel !== undefined
                ? { fallbackFrom: enrichmentFallbackFromLabel }
                : {})}
              action={
                thinking && enrichment?.latestRunId && onCancelEnrichment ? (
                  <button className="fo__ai-accept is-quiet" title="Cancel enrichment"
                    onClick={() => onCancelEnrichment(enrichment.latestRunId!)}>
                    Cancel
                  </button>
                ) : !thinking && !aiFailed ? (
                  suggestedTitle.length === 0 && suggestedDescription.length === 0 && !providerAvailable ? (
                    <button className="fo__ai-accept" onClick={() => onConfigureAi?.()}>
                      Configure AI
                    </button>
                  ) : suggestedTitle.length === 0 && suggestedDescription.length === 0 && aiNeedsConsent ? (
                    <button
                      className="fo__ai-accept"
                      onClick={() => {
                        if (aiConsentAccepted) {
                          onEnableAi?.();
                          return;
                        }
                        setAiConsentDialogOpen(true);
                      }}
                    >
                      {aiSafetyDisabled ? "Re-enable" : "Enable"}
                    </button>
                  ) : hasUnacceptedDrafts ? (
                    <button
                      className="fo__ai-accept"
                      disabled={pendingTagMutation !== null}
                      onClick={() => {
                        if (suggestedTitle.length > 0) {
                          commitTitle(suggestedTitle, "accepted");
                          onAcceptTitle?.(suggestedTitle);
                        }
                        if (suggestedDescription.length > 0) {
                          commitDescription(suggestedDescription, "accepted");
                          onAcceptDescription?.(suggestedDescription);
                        }
                        replaceVisibleTags(
                          Array.from(
                            new Set([
                              ...tags,
                              ...aiSuggestions.slice(0, 2).map((tag) => tag.label)
                            ])
                          )
                        );
                        for (const suggestion of aiSuggestions.slice(0, 2)) {
                          onAcceptTag?.(suggestion.id);
                        }
                      }}
                    >
                      {isSuggestedDescriptionPreview || titleOrigin === "suggested" ? "Save" : "Use"}
                    </button>
                  ) : null
                ) : null
              }
            />
            {!aiNeedsConsent && onSetAutoAccept !== undefined ? (
              <label className="fo__auto-accept" data-tip="Apply AI enrichment automatically when ready">
                {/* Visible text is short so the checkbox fits on the Codex
                    pill's row; the full name stays on the control. */}
                <input
                  type="checkbox"
                  aria-label="Auto-apply AI enrichment"
                  checked={autoAcceptSuggestions}
                  onChange={(event) => onSetAutoAccept(event.target.checked)}
                />
                <span>Auto-apply</span>
              </label>
            ) : null}
          </div>
        )}

        {aiConsentDialogOpen ? (
          <AiConsentDialog
            onCancel={() => setAiConsentDialogOpen(false)}
            onAccept={() => {
              setAiConsentDialogOpen(false);
              onEnableAi?.();
            }}
          />
        ) : null}
      </div>

      {cfg.showFooter && (
        <div className="fo__foot">
          {cfg.showStorage ? (
            <div className="fo__dest">
              <button
                className={"fo__dest-btn " + (storage.drive ? "is-on" : "")}
                onClick={() => setStorage({ ...storage, drive: !storage.drive })}
                title="Sync to Google Drive"
              >
                <FoIcon name="hard-drive" size={11} /> Drive
              </button>
              <button
                className={"fo__dest-btn " + (storage.dropbox ? "is-on" : "")}
                onClick={() => setStorage({ ...storage, dropbox: !storage.dropbox })}
                title="Sync to Dropbox"
              >
                <FoIcon name="package" size={11} /> Dropbox
              </button>
              <button
                className={"fo__dest-btn " + (storage.s3 ? "is-on" : "")}
                onClick={() => setStorage({ ...storage, s3: !storage.s3 })}
                title="Upload to S3 / R2"
              >
                <FoIcon name="cloud-upload" size={11} /> S3
              </button>
            </div>
          ) : (
            <div className="fo__dest-saved">
              <FoIcon name="check" size={11} /> saved ·{" "}
              {capturesFolderDisplayPath(
                window.pwrsnapApi?.platform,
                capturesLocation,
                capturesRootOverridden
              )}
            </div>
          )}
          <div className="fo__foot-actions">
            {/* Discard — video-only. Confirms before destroying the
                just-saved Library row + source file + any cached
                exports. Image captures don't get this (the user
                wanted a snap, the snap is fine). */}
            {asset?.kind === "video" && asset.onDiscard !== undefined && (
              <button
                className="fo__foot-btn"
                type="button"
                title="Discard this recording — Library row + file are removed"
                onClick={() => {
                  if (
                    typeof window !== "undefined" &&
                    !window.confirm(
                      "Discard this recording? The clip will be removed from your Library and the source file deleted."
                    )
                  ) {
                    return;
                  }
                  asset.onDiscard?.();
                }}
                style={{ color: "#ef4444", borderColor: "rgba(239, 68, 68, 0.4)" }}
              >
                Discard
              </button>
            )}
            {asset?.kind !== "video" && onTrash !== undefined ? (
              <TrashArmButton
                className="fo__foot-btn fo__foot-btn--icon"
                onConfirm={onTrash}
                testId="fo-trash"
              />
            ) : null}
            <button className="fo__foot-btn" onClick={dismissNow}>
              Dismiss
            </button>
            {/* Open, not Edit: most people want to SEE the snap bigger,
                and "Edit" promised work they had not come to do. Same
                place either way — the Library, full size, where it can
                also be marked up. */}
            <button
              className="fo__foot-btn is-primary"
              type="button"
              onClick={() => onEdit?.()}
              disabled={onEdit === undefined}
              data-tip="Open full size"
              data-tip-detail="View, mark up, crop"
            >
              <FoIcon name="expand" size={11} /> Open
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Turn the four persisted booleans into the chips the receipt shows.
 *
 * Screen is unconditional — every recording has it, and stating it is
 * what makes "screen only" legible as a complete answer rather than a
 * row that failed to render.
 *
 * An audio source appears only when it is part of the story: it landed
 * (`live`), or it was asked for and did not (`silent`). A source nobody
 * requested is simply absent — listing three greyed chips after every
 * capture would train the user to stop reading the row.
 */
export function recordingSourceReceipts(
  asset: Pick<
    Extract<FloatOverAsset, { kind: "video" }>,
    "hasSystemAudio" | "hasMicrophoneAudio" | "requestedSystemAudio" | "requestedMicrophone"
  >
): ReadonlyArray<{
  source: "screen" | "microphone" | "systemAudio";
  state: "live" | "silent";
  why?: string;
}> {
  const receipts: Array<{
    source: "screen" | "microphone" | "systemAudio";
    state: "live" | "silent";
    why?: string;
  }> = [{ source: "screen", state: "live" }];
  if (asset.hasMicrophoneAudio === true) {
    receipts.push({ source: "microphone", state: "live" });
  } else if (asset.requestedMicrophone === true) {
    receipts.push({ source: "microphone", state: "silent", why: "no audio captured" });
  }
  if (asset.hasSystemAudio === true) {
    receipts.push({ source: "systemAudio", state: "live" });
  } else if (asset.requestedSystemAudio === true) {
    receipts.push({ source: "systemAudio", state: "silent", why: "no audio captured" });
  }
  return receipts;
}

/**
 * What a silent receipt chip prints where its meter would be. One word,
 * chosen for its width: "none" at the chip's 11px is the meter plus its gap,
 * so every combination of live and silent sources is the same 355px and
 * fits the toast's 366px row on one line. The full reason (`receipt.why`)
 * still reaches the row's accessible name and the chip's tooltip.
 */
const RECEIPT_SILENT_MARK = "none";

const RECEIPT_SOURCE_NAMES: Record<"screen" | "microphone" | "systemAudio", string> = {
  screen: "screen",
  microphone: "microphone",
  systemAudio: "system audio"
};

/**
 * The accessible name for the receipt row — derived from the SAME receipts
 * the chips render, never re-read from the flags.
 *
 * Reading only `has*Audio` here made the accessible name contradict the
 * chips on the same element: a take with the microphone armed but silent
 * drew a `silent` mic chip saying "no audio captured" while announcing
 * "Captured: screen only", i.e. that no microphone was involved at all.
 * The two also enumerated sources in different orders, so the name did not
 * match the visual reading order either.
 */
export function recordingSourcesLabel(
  asset: Parameters<typeof recordingSourceReceipts>[0]
): string {
  const receipts = recordingSourceReceipts(asset);
  const parts = receipts.map((receipt) => {
    const name = RECEIPT_SOURCE_NAMES[receipt.source];
    return receipt.state === "silent" ? `${name} (${receipt.why ?? "nothing captured"})` : name;
  });
  return parts.length === 1 ? "screen only" : parts.join(" + ");
}

/**
 * Video export block for the toast: a compact trim strip (40 px
 * filmstrip + in/out handles, no waveform / playhead) above the
 * 6-card GIF / MP4 grid. The trim range is the same persisted
 * `defaultRange` the Library stage edits — `useVideoTrimRange`
 * persists on handle release (debounced) and the panel receives the
 * displayed range explicitly so what you see is what encodes.
 *
 * `onTrimDraggingChange` forwards the strip's drag state up to the
 * toast's auto-dismiss pause set — the drag holds pointer capture and
 * routinely continues outside the toast's bounds, where hover state
 * can no longer see it.
 *
 * `previewVideoRef` points at the toast's own preview `<video>`, which
 * doubles as the trim strip's scrub monitor: dragging a handle (or
 * pressing the filmstrip) parks it on that frame. Without it you're
 * picking trim points off a 40 px filmstrip blind.
 */
function FloatOverVideoExport({
  asset,
  trim,
  copyShortcut,
  onTrimDraggingChange,
  previewVideoRef,
  shortcutPlatform
}: {
  asset: Extract<FloatOverAsset, { kind: "video" }>;
  trim: UseVideoTrimRange;
  copyShortcut?: VideoCopyShortcutRequest | null | undefined;
  onTrimDraggingChange: (dragging: boolean) => void;
  previewVideoRef: React.RefObject<HTMLVideoElement | null>;
  shortcutPlatform: ShortcutPlatform;
}) {
  const [stripWidth, setStripWidth] = useState(0);
  const seekPreview = useCallback(
    (sec: number): void => {
      const el = previewVideoRef.current;
      if (el === null) return;
      // Hovering the preview autoplays it; a live playhead would fight
      // the scrub and immediately drift off the frame we just parked on.
      el.pause();
      el.currentTime = sec;
    },
    [previewVideoRef]
  );
  const assets = useVideoTimelineAssets({
    captureId: asset.captureId,
    stripWidthPx: stripWidth,
    laneHeightPx: 40,
    sourceWidthPx: asset.widthPx,
    sourceHeightPx: asset.heightPx,
    wantAudio: false,
    hasAudioTrack: false
  });
  return (
    <>
      <div className="fo__trim" data-testid="fo-video-trim">
        <VideoTimeline
          compact
          durationSec={asset.durationSec}
          range={trim.range}
          frames={assets.frames}
          onSeek={seekPreview}
          onRangeChange={trim.setRange}
          onWidthChange={setStripWidth}
          onInteractingChange={onTrimDraggingChange}
          label="Trim recording"
        />
      </div>
      <VideoExportPresetsPanel
        captureId={asset.captureId}
        audioTracks={{
          microphone: asset.hasMicrophoneAudio === true,
          systemAudio: asset.hasSystemAudio === true
        }}
        range={trim.range}
        copyShortcut={copyShortcut}
        shortcutPlatform={shortcutPlatform}
      />
    </>
  );
}
