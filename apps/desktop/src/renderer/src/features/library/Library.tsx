import type { FocusEvent, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import type {
  AppRuntimeIdentity,
  CaptureRecord,
  CapturesLocation,
  CaptureSearchResultRow,
  LibraryCountsRequest,
  LibraryCursor,
  LibrarySidebarTab,
  PwrSnapError,
  Res,
  Result,
  ScrollProbeRequest,
  Settings,
  ShortcutPlatform,
  AcpAgentDiscovery,
  DesktopCodexDiscoverySnapshot,
  EnrichmentRepairOpenRequest
} from "@pwrsnap/shared";
import {
  EVENT_CHANNELS,
  capturesFolderDisplayPath,
  GRID_ZOOM_DEFAULT,
  GRID_ZOOM_MAX,
  GRID_ZOOM_MIN,
  formatCaptureEditSummary,
  revealInFileManagerLabel,
  resolveSizzleProjectCoverCaptureId,
  type CaptureEditSummary,
  type SettingsChangedEvent,
  type SizzleProject
} from "@pwrsnap/shared";
import {
  defaultRangeExtractor,
  measureElement as defaultMeasureElement,
  useVirtualizer,
  type Range
} from "@tanstack/react-virtual";
import {
  AppIcon,
  AppTag,
  appIdentifierDisplayLabel
} from "../shared/AppIcons";
import { DeleteConfirm } from "../shared/DeleteConfirm";
import { PsIcon } from "../shared/PsIcon";
import { PwrSnapMark, PwrSnapWordmark } from "../shared/BrandMark";
import type { CopyPreset } from "../shared/CopyButton";
import { useEditorToolState } from "../editor/useEditorToolState";
import { DEFAULT_BLUR_STYLE, type BlurStyle } from "@pwrsnap/shared";
import {
  FixtureBackedRecords,
  countProjectsCreatedToday,
  isSameLocalDay,
  mapBundleIdToAppId
} from "./adapter";
import type { Capture } from "./captures";
import { APP_INFO, PROJECT_APP_KEY, groupByDay } from "./captures";
import { DetailRail, type DetailRailGroupProps } from "./DetailRail";
import { GroupFilmstrip } from "./GroupFilmstrip";
import {
  createLibraryGroupActions,
  isCollapsedGroupRecord,
  preserveRetainedSetSummary,
  useSelectedCaptureGroup
} from "./useCaptureSet";
import { ContextMenuChoiceRow, ContextSubmenuRow } from "./ContextSubmenu";
import {
  captureEditSummaryFor,
  duplicateChoiceLabels,
  useCaptureDuplicate,
  useCaptureFamilies,
  useFamilyMembers,
  type DuplicateMode
} from "./useCaptureDuplicate";
import {
  DuplicateJobsContext,
  DuplicateProgressToasts,
  DuplicateTileProgress
} from "./DuplicateProgress";
import { EnrichmentRepairDialog } from "./enrichment-repair/EnrichmentRepairDialog";
import {
  EnrichmentRecoveryToast,
  EnrichmentRepairToast,
  RepairSplitBar
} from "./enrichment-repair/EnrichmentRepairProgress";
import { repairWindowToken } from "./enrichment-repair/enrichment-repair-model";
import { useEnrichmentRepairCounts } from "./enrichment-repair/use-enrichment-repair-counts";
import { useEnrichmentRepairJob } from "./enrichment-repair/use-enrichment-repair-job";
import { useEnrichmentRecoveryOffer } from "./enrichment-repair/use-enrichment-recovery-offer";
import { GridCopyPalette } from "./GridCopyPalette";
import { closeWhenFocusLeaves } from "../shared/close-when-focus-leaves";
import { primeEditToolbarDock } from "./useEditToolbarDock";
import { resolveLibraryAiToggleAction } from "./library-ai-toggle";
import { nextAfterDelete } from "./delete-nav";
import { DeleteUndoStack } from "./delete-undo-stack";
import { mergeOpenedLiveRecords } from "./library-records";
import {
  initialLibraryView,
  libraryReducer,
  resolveDefaultPinnedGridSelection,
  type LibraryAction,
  type LibraryView
} from "./library-view";
import {
  appRowState,
  describeChipRow,
  filterFixturesByScopeAndSourceAppFacet,
  sourceAppMatches,
  initialLibraryFilter,
  isDefaultLibraryFilter,
  libraryCountsRequestFor,
  libraryFilterKey,
  libraryFilterReducer,
  sameLibraryFilter,
  summarizeLibraryFilter,
  TYPE_KEYS,
  type ChipClearAction,
  type FacetModifier,
  type LibraryFilterAction,
  type LibraryFilterState,
  type LibraryTypeKey
} from "./library-filters";
import { useFilterDrain } from "./filter-drain";
import { resolveCellIntent, toGridCell, type CellTrigger } from "./resolve-cell-intent";
import { GRID_NAV_KEYS, nextGridSelectionId } from "./grid-nav";
import { Stage } from "./Stage";
import type { LayersPanelApi } from "../editor/Editor";
import { UndoToast } from "./UndoToast";
import {
  cacheUrl,
  captureSrcUrl,
  dispatch,
  dispatchInteractiveCapture,
  perfMark,
  sizzleOutputUrl,
  subscribe
} from "../../lib/pwrsnap";
import { copyImagePreset } from "../../lib/clipboard-copy";
import { useSizzleProjects } from "../../lib/useSizzleProjects";
import { useLibraryCount } from "../../lib/useLibraryCount";
import { useCart, useCartIsEmpty } from "./CartContext";
import { formatBytes } from "../../lib/format-bytes";
import { useLibrary } from "../../lib/useLibrary";
import { snapGridZoom, stepGridZoom } from "../../lib/gridZoom";
import { resolveColumnCount } from "../../lib/gridColumns";
import { useGridPinchZoom } from "../../lib/useGridPinchZoom";
import { registerCaptureUndoFallback } from "../../lib/editMenuBridge";
import { useStorageSnapshot } from "../../lib/useStorageSnapshot";
import { useCapturesLocationDisplayState } from "../../lib/useCapturesLocationDisplayState";
import { useDismissable } from "../../lib/useDismissable";
import { useContextMenuDismiss } from "../shared/useContextMenuDismiss";
import { useHotkeys } from "../shared/useHotkeys";
import { useVideoTrimRange } from "../shared/useVideoTrimRange";
import { AppMenuBar } from "../shared/AppMenuBar";
import { WindowControls } from "../shared/WindowControls";
import {
  menuBarIsInToolbar,
  paintsOwnCaptionButtons,
  rendererPlatform
} from "../../lib/window-chrome";
import { LayoutToggleButtons } from "../shared/LayoutToggleButtons";
import "../shared/LayoutToggleButtons.css";
import {
  acceleratorToDisplayKeys,
  acceleratorToDisplayText
} from "../../lib/format-hotkey";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { isPrimaryAccel } from "../shared/keyboard";
import { useSurfaceCopyShortcuts } from "../shared/useSurfaceCopyShortcuts";
import { useOptionalVideoRenderQueue } from "../shared/VideoRenderQueueContext";
import {
  resolveVideoExportCardMeta,
  videoCaptureLabel,
  videoHasActivePresenter,
  videoPresenterRevision
} from "../shared/video-export-card-mode";
import { videoSegmentsDepKey } from "../shared/video-range";
import { AiConsentDialog } from "../shared/AiConsentDialog";
import { enrichmentBackendLabel } from "../shared/CodexStatusPill";
import { isEnrichmentProviderAvailable } from "../shared/enrichment-provider-availability";
import { useAppleFmStatusWhenSelected } from "../shared/useAppleFmStatus";
// Thumb (synthetic per-app gradient) is the fallback for the empty
// state and for fixture rows in dev. Real captures render via
// <img src="pwrsnap-cache://"> through CellThumb below.
import { Thumb } from "./Thumb";

/** How long the "Moved to Trash · Undo" toast stays up. This is ONLY the
 *  toast's visible lifetime (it renders a countdown strip over this window and
 *  pauses on hover) — it does NOT bound ⌘Z / Edit ▸ Undo, which restores from
 *  the session-lived undo stack regardless of whether the toast is showing. */
const UNDO_TOAST_MS = 8000;

/** How long a failed one-shot action (e.g. "Save File…") keeps its banner
 *  up. Longer than the undo toast because there's nothing to act on — the
 *  user just needs time to read why nothing happened. */
const ACTION_ERROR_MS = 10_000;

/** Cap on the in-memory capture-delete undo/redo stacks. Entries are just
 *  capture ids (a few bytes each), so this is generous — it only exists so a
 *  marathon session can't grow the arrays without bound. */
const MAX_DELETE_UNDO = 200;

type CaptureMutationCommand = "library:delete" | "library:restore" | "library:purge";

type CaptureMutationFailure = {
  readonly id: string;
  readonly message: string;
};

type CaptureMutationOutcome = {
  readonly succeededIds: string[];
  readonly failures: CaptureMutationFailure[];
};

type ActionErrorState = {
  readonly message: string;
  readonly retryLabel?: string;
  readonly retry?: () => void;
};

type CaptureMutationJob = {
  readonly key: string;
  readonly task: () => Promise<void>;
};

/**
 * Run one Result-returning capture mutation per id and preserve the per-id
 * outcome. Bulk Library actions deliberately do not use an optimistic local
 * state: navigation, cart membership, undo history, and success toasts are
 * reconciled from `succeededIds` only after every Result has settled.
 */
async function mutateCaptures(
  command: CaptureMutationCommand,
  ids: readonly string[]
): Promise<CaptureMutationOutcome> {
  const uniqueIds = [...new Set(ids)];
  const settled = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        const result = await dispatch(command, { id });
        return result.ok
          ? ({ id, ok: true as const })
          : ({ id, ok: false as const, message: result.error.message });
      } catch (cause) {
        return {
          id,
          ok: false as const,
          message: cause instanceof Error ? cause.message : String(cause)
        };
      }
    })
  );

  return {
    succeededIds: settled.filter((item) => item.ok).map((item) => item.id),
    failures: settled
      .filter((item): item is Extract<(typeof settled)[number], { ok: false }> => !item.ok)
      .map(({ id, message }) => ({ id, message }))
  };
}

async function removeCartCaptures(ids: readonly string[]): Promise<CaptureMutationOutcome> {
  const uniqueIds = [...new Set(ids)];
  const settled = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        const result = await dispatch("cart:remove", { captureId: id });
        return result.ok
          ? ({ id, ok: true as const })
          : ({ id, ok: false as const, message: result.error.message });
      } catch (cause) {
        return {
          id,
          ok: false as const,
          message: cause instanceof Error ? cause.message : String(cause)
        };
      }
    })
  );

  return {
    succeededIds: settled.filter((item) => item.ok).map((item) => item.id),
    failures: settled
      .filter((item): item is Extract<(typeof settled)[number], { ok: false }> => !item.ok)
      .map(({ id, message }) => ({ id, message }))
  };
}

function mutationFailureMessage(
  action: string,
  failures: readonly CaptureMutationFailure[]
): string {
  const ids = failures.map(({ id }) => id).join(", ");
  const reasons = [...new Set(failures.map(({ message }) => message))].join("; ");
  return `${action} failed for ${failures.length} capture${
    failures.length === 1 ? "" : "s"
  }. Failed capture ID${failures.length === 1 ? "" : "s"}: ${ids}. ${reasons}`;
}

function codexAvailableInSnapshot(snapshot: DesktopCodexDiscoverySnapshot): boolean {
  if (snapshot.resolvedPath === null) return false;
  if (snapshot.auth?.status !== "authenticated") return false;
  return snapshot.candidates.some(
    (candidate) => candidate.available && candidate.path === snapshot.resolvedPath
  );
}

/** Preset order + labels for the capture tile's context menu. Same
 *  Low/Med/High rungs, in the same order, as the DetailRail copy cards
 *  and the ⌘1/⌘2/⌘3 shortcuts. */
const COPY_PRESET_ORDER = ["low", "med", "high"] as const;
const COPY_PRESET_LABELS: Record<CopyPreset, string> = {
  low: "Low",
  med: "Med",
  high: "High"
};

function sizzleProjectMatchesQuery(project: SizzleProject, query: string): boolean {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return true;
  const haystack = [
    project.name,
    project.createdAt,
    project.modifiedAt,
    ...project.scenes.flatMap((scene) => [
      scene.scriptLine,
      scene.kind === "sequence" ? scene.narration ?? "" : ""
    ])
  ]
    .join(" ")
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

type ProjectContextMenuState = {
  projectId: string;
  projectName: string;
  x: number;
  y: number;
};

/** Right-click target on a CAPTURE tile (as opposed to a Sizzle project
 *  tile, which has its own menu). Parks the grid cell itself so the menu
 *  can hand it back to the SAME handlers the tile's own buttons call —
 *  `onSelectCell(capture, "edit-cta")`, `trashCapture(capture.id)` — and
 *  the resolved `recordId` for the verbs that take a real capture id
 *  (copy / save / reveal / cart). */
type CaptureContextMenuState = {
  capture: Capture;
  recordId: string;
  isVideo: boolean;
  isTrashed: boolean;
  setId: string | null;
  setCount: number;
  /** What a with-edits copy would carry. `null` = unknown, so the
   *  duplicate rows offer the choice rather than guess. */
  editSummary: CaptureEditSummary | null;
  x: number;
  y: number;
};

/** An accelerator IPC this soon after the ⇧⌘D keydown is the same keypress
 *  (same window as the edit-menu bridge's KEYBOARD_DEDUP_MS). */
const DUPLICATE_KEY_DEDUP_MS = 250;

/** Room the duplicate submenu needs beside the menu before it flips left. */
const CAPTURE_CONTEXT_SUBMENU_WIDTH = 236;

/** How long the pointer may sit on another row before an open submenu
 *  closes. A path from the row to the submenu that clips a neighbouring
 *  row is still on its way over; one that rests there has left. */
const CAPTURE_CONTEXT_SUBMENU_CLOSE_DELAY_MS = 300;

const PROJECT_CONTEXT_MENU_WIDTH = 188;
const PROJECT_CONTEXT_MENU_HEIGHT = 70;

const CAPTURE_CONTEXT_MENU_WIDTH = 208;
/** Rough menu height for the viewport clamp: 32px per row + 6px padding
 *  top/bottom + a couple of 1px separators. Only used to keep the menu
 *  on-screen, so an approximation is fine — the real box is laid out by
 *  the browser. */
function captureContextMenuHeight(rows: number): number {
  return rows * 32 + 14;
}

function clampContextMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number
): { x: number; y: number } {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8))
  };
}

function sameCaptureIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const INITIAL_COPY_PULSES: Record<CopyPreset, number> = {
  low: 0,
  med: 0,
  high: 0
};

/**
 * Picks the right thumb representation: real cache-rendered image
 * when we have a record, synthetic per-app gradient otherwise. The
 * cache URL goes through main's protocol handler → render pipeline,
 * so the very first read of a freshly-captured snap composes its
 * 240w.webp on demand and caches it.
 */
/**
 * Per-cell cart checkbox. Self-subscribes to the cart via context so a
 * cart toggle re-renders ONLY the checkboxes, not the enclosing cells
 * (thumbnail, app tag, etc.) or the whole virtualized grid. Dispatches
 * `cart:toggle` directly. The hover-reveal, the dark-fill + hairline ring
 * (`--psl-ov-*`, shared with every other control drawn over the thumbnail)
 * that keeps the unchecked box legible on any capture, and the
 * collected-cell accent ring are pure CSS (`.psl__cell:hover .psl__cell-cart`,
 * `.psl__cell:has(.psl__cell-cart.is-checked)`).
 * "Selection mode" — every box visible at rest once anything is checked —
 * rides `data-selecting` on `.psl` instead, so it flips on the cart's
 * empty↔non-empty edge rather than on every toggle.
 */
function CartCellCheckbox({ captureId }: { captureId: string }): React.ReactElement {
  const cart = useCart();
  const inCart = cart.captureIds.includes(captureId);
  return (
    <button
      type="button"
      className={"psl__cell-cart" + (inCart ? " is-checked" : "")}
      role="checkbox"
      aria-checked={inCart}
      aria-label={inCart ? "Remove from project draft" : "Add to project draft"}
      data-tip={inCart ? "Remove from project draft" : "Add to project draft"}
      onClick={(e) => {
        // Stop propagation so checking doesn't also fire the cell's
        // onSelectCell (which would open the capture in Focus mode).
        e.stopPropagation();
        void dispatch("cart:toggle", { captureId });
      }}
    >
      {inCart ? (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="m5 12 5 5 9-11" />
        </svg>
      ) : null}
    </button>
  );
}

function CellThumb({
  capture,
  record,
  project,
  projectCoverRecord = null,
  width
}: {
  capture: Capture;
  record: CaptureRecord | null;
  project: SizzleProject | null;
  projectCoverRecord?: CaptureRecord | null;
  width: number;
}) {
  // Sizzle Reels project cell — saved cover thumbnail as the
  // background + a project-kind badge + a "N scenes · MM:SS" pill.
  // Click handling is in the parent's onSelectCell, which dispatches
  // sizzle:open instead of OPEN_FOCUS for project cells.
  if (capture.kind === "project" && project !== null) {
    const coverCaptureId = resolveSizzleProjectCoverCaptureId(project);
    const sceneCount = project.timeline?.scenes.length ?? project.scenes.length;
    const totalSec = project.timeline ? project.timeline.scenes.reduce((n, scene) => n + scene.durationFrames, 0) / project.timeline.fps : project.scenes.reduce((acc, s) => {
      const explicit = s.durationOverrideSec;
      if (typeof explicit === "number" && explicit > 0) return acc + explicit;
      const trim = s.mediaTrim;
      if (trim != null) return acc + (trim.endSec - trim.startSec);
      return acc + 3;
    }, 0);
    const durLabel =
      totalSec >= 60
        ? `${Math.floor(totalSec / 60)}:${Math.round(totalSec % 60)
            .toString()
            .padStart(2, "0")}`
        : `${Math.round(totalSec)}s`;
    const coverThumb =
      projectCoverRecord?.kind === "video" ? (
        <VideoCellThumb record={projectCoverRecord} />
      ) : projectCoverRecord !== null ? (
        <img
          src={cacheUrl(projectCoverRecord.id, width, "webp", projectCoverRecord.edits_version)}
          alt=""
          loading="lazy"
          decoding="async"
          style={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            display: "block"
          }}
        />
      ) : coverCaptureId !== null ? (
        <img
          src={cacheUrl(coverCaptureId, width, "webp")}
          alt=""
          loading="lazy"
          decoding="async"
          style={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            display: "block"
          }}
        />
      ) : (
        <span className="psl__cell-project-empty" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="3" y="6" width="14" height="12" rx="2" />
            <path d="m17 10 4-2v8l-4-2z" fill="currentColor" />
          </svg>
        </span>
      );
    return (
      <div className="psl__cell-project">
        {typeof project.outputPath === "string" && project.outputPath.length > 0 ? (
          <ProjectMovieCellThumb project={project}>{coverThumb}</ProjectMovieCellThumb>
        ) : (
          coverThumb
        )}
        <span className="psl__cell-project-kind" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="6" width="14" height="12" rx="2" />
            <path d="m17 10 4-2v8l-4-2z" fill="currentColor" />
          </svg>
        </span>
        <span className="psl__cell-project-meta">
          {sceneCount === 0 ? "empty" : `${sceneCount} · ${durLabel}`}
        </span>
      </div>
    );
  }
  if (record !== null && isCollapsedGroupRecord(record)) {
    const previews =
      record.set_preview !== undefined && record.set_preview.length > 0
        ? record.set_preview
        : [{ id: record.id, edits_version: record.edits_version, kind: record.kind }];
    const cover = previews[0]!;
    const backCards = previews.slice(1, 3);
    return (
      <div className="psl__cell-stack" data-set-count={record.set_count}>
        {backCards.map((item, idx) => (
          <span
            key={item.id}
            className={`psl__cell-stack-back psl__cell-stack-back--${idx + 1}`}
            aria-hidden="true"
          >
            {item.kind === "image" ? (
              <img
                src={cacheUrl(item.id, Math.min(width, 200), "webp", item.edits_version)}
                alt=""
                loading="lazy"
                decoding="async"
              />
            ) : null}
          </span>
        ))}
        <span className="psl__cell-stack-front">
          {cover.kind === "video" ? (
            <PreviewVideoThumb src={captureSrcUrl(cover.id)} showPlayButton />
          ) : (
            <img
              src={cacheUrl(cover.id, width, "webp", cover.edits_version)}
              alt=""
              loading="lazy"
              decoding="async"
              style={{
                width: "100%",
                height: "100%",
                objectFit: "contain",
                display: "block"
              }}
            />
          )}
        </span>
        <span
          className="psl__cell-set-badge"
          data-testid="cell-set-badge"
          aria-label={`Group of ${record.set_count} captures`}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="8" y="8" width="12" height="12" rx="2" />
            <path d="M4 16V6a2 2 0 0 1 2-2h10" />
          </svg>
          {record.set_count}
        </span>
      </div>
    );
  }
  if (record !== null && record.kind === "video") {
    return <VideoCellThumb record={record} showPlayButton />;
  }
  if (record !== null) {
    return (
      <img
        src={cacheUrl(record.id, width, "webp", record.edits_version)}
        alt=""
        // loading=lazy + decoding=async let the browser skip decode
        // for offscreen cells. With content-visibility:auto on the
        // .psl__cell wrapper (library.css), this is sufficient
        // through ~1000 captures without a virtualization library.
        loading="lazy"
        decoding="async"
        style={{
          width: "100%",
          height: "100%",
          // `contain` preserves the capture's true aspect ratio.
          // Cells use `aspect-ratio: 16/10` for a uniform grid layout;
          // letterboxing inside the cell keeps the thumbnail honest
          // for any source aspect (a tiny region capture stays small;
          // a tall window capture stays tall).
          objectFit: "contain",
          display: "block"
        }}
      />
    );
  }
  return <Thumb c={capture} />;
}

// Memoized so a grid re-render driven by SELECT (single-click → the
// is-selected ring + inspector) skips re-rendering the thumbnail — the
// dominant per-cell cost. Props are referentially stable across a
// selection re-render: `capture` comes from the memoized `grouped`,
// `record`/`project`/`projectCoverRecord` from the memoized
// `fixtureBacking`, and `width` is a constant. (The cheaper cell chrome
// still re-renders; collapsing that to only the two affected cells is a
// tracked follow-up.)
const CellThumbMemo = memo(CellThumb);

/**
 * Video Library card thumbnail. Renders a silent source preview on
 * hover and stops playback on mouseleave so the grid stays calm with
 * many videos in view.
 *
 * A translucent center play button (`showPlayButton`) makes video
 * cards instantly recognizable from images at a glance, and fades out
 * on hover as the preview starts playing. The duration chip lives in
 * the cell's bottom-right rail (see CellRow), not here, so it can
 * coexist with the hover trash button instead of being covered by it.
 */
function VideoCellThumb({
  record,
  showPlayButton = false
}: {
  record: CaptureRecord;
  showPlayButton?: boolean;
}): React.ReactElement {
  // Deliberately the capture's own URL, not a `video:playback` resolution.
  // `PreviewVideoThumb` is `muted` with `pointerEvents: none` and no
  // controls, so it has no way to become audible and cannot play the wrong
  // track audibly. Resolving here would also be the one place it is most
  // harmful: the verb can spawn a source-sized remux, and this renders once
  // per video cell in a grid.
  return (
    <PreviewVideoThumb
      src={captureSrcUrl(record.id)}
      showPlayButton={showPlayButton}
    />
  );
}

function ProjectMovieCellThumb({
  project,
  children
}: {
  project: SizzleProject;
  children: ReactNode;
}): React.ReactElement {
  const src = sizzleOutputUrl(project.id, project.lastRenderedAt);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  if (failed) {
    return <>{children}</>;
  }
  return <PreviewVideoThumb src={src} onError={() => setFailed(true)} />;
}

/** True while the surrounding surface is actually visible on screen.
 *
 *  The grid stays MOUNTED under `display: none` while the user is in
 *  Focus or Reel mode (see the virtualizer notes below), and Chromium
 *  keeps DECODING a playing muted <video> at full frame rate under a
 *  display:none ancestor — element visibility is not part of its media
 *  suspension logic, only page visibility is, and this app disables
 *  backgroundThrottling so the page is always "visible". A hover
 *  preview that's still playing when Focus opens (hover + Enter or
 *  double-click; Chromium doesn't recompute :hover / fire mouseleave
 *  without a mousemove) would silently decode a Retina screen
 *  recording for as long as the user stays in the detail view.
 *  Measured: 30fps decode continues under display:none; idle
 *  preload="metadata" tiles hold no decode CPU, so paused tiles need
 *  no further teardown (no src-detach — keeps back-to-grid instant).
 *  Probe + numbers: docs/solutions/2026-08-20-hidden-grid-video-decode.md.
 *
 *  Scoped as a context (not derived from view.kind inside the thumb)
 *  because CellThumb renders in TWO places: the grid pane (hidden in
 *  focus/reel) and the Reel filmstrip (visible in reel). Only the grid
 *  subtree gets a provider; the filmstrip inherits the `true` default. */
const SurfaceVisibleContext = createContext(true);

function PreviewVideoThumb({
  src,
  showPlayButton = false,
  onError
}: {
  src: string;
  showPlayButton?: boolean;
  onError?: () => void;
}): React.ReactElement {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [hovering, setHovering] = useState(false);
  const surfaceVisible = useContext(SurfaceVisibleContext);

  // Drop the hover latch when the surface hides so a preview doesn't
  // auto-resume on return to grid under a pointer that has long moved on.
  useEffect(() => {
    if (!surfaceVisible) setHovering(false);
  }, [surfaceVisible]);

  // The preview is deliberately non-interactive so its native video surface
  // cannot cover the tile controls. Follow the enclosing tile instead: that
  // preserves hover playback when the pointer is anywhere over the capture,
  // including its overlaid Edit / Trash actions.
  useEffect(() => {
    const cell = previewRef.current?.closest(".psl__cell");
    if (cell === null || cell === undefined) return;
    const onEnter = (): void => setHovering(true);
    const onLeave = (): void => setHovering(false);
    cell.addEventListener("mouseenter", onEnter);
    cell.addEventListener("mouseleave", onLeave);
    return () => {
      cell.removeEventListener("mouseenter", onEnter);
      cell.removeEventListener("mouseleave", onLeave);
    };
  }, []);

  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    if (hovering && surfaceVisible) {
      el.currentTime = 0;
      void el.play().catch(() => undefined);
    } else {
      el.pause();
      el.currentTime = 0;
    }
  }, [hovering, surfaceVisible]);
  return (
    <div
      ref={previewRef}
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        background: "var(--bg)",
        pointerEvents: "none"
      }}
    >
      <video
        ref={videoRef}
        src={src}
        muted
        playsInline
        preload="metadata"
        onError={onError}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
          display: "block"
        }}
      />
      {showPlayButton ? (
        // Center play button — the at-a-glance "this is a video" cue.
        // Fades out on cell hover (CSS) because hovering starts the
        // preview playing, so the affordance gets out of the way of the
        // frame. Driven by `.psl__cell:hover` rather than this element's
        // own hover so it doesn't flash back when the pointer moves onto
        // the corner trash button (a sibling stacked over the thumb).
        <span className="psl__cell-play" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
            <path d="M8 5v14l11-7z" />
          </svg>
        </span>
      ) : null}
    </div>
  );
}

function formatDurationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins === 0) return `${secs}s`;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

/**
 * Local-day stamp as "YYYY-MM-DD@tzOffsetMinutes". Used as a memo key
 * so date-derived UI (the "Today" filter, day-bucket headers, cached
 * date formatters) rebuilds when the local date changes — across
 * midnight while the app stays open — or when the OS time zone
 * changes (the offset suffix; a same-date zone hop shifts every time
 * label without moving the date string). Day-granular on purpose;
 * intra-day re-renders shouldn't invalidate fixture caches. DST
 * transitions move the offset too, but they also coincide with a
 * normal in-zone relabel, so the extra rebuild is correct anyway.
 */
function localDayStamp(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}@${d.getTimezoneOffset()}`;
}

type SourceAppRowsState = {
  bundleKey: string;
  loading: boolean;
  rows: CaptureRecord[];
  error: string | null;
};

type LibraryHistoryLocation = {
  readonly view: LibraryView;
  readonly activeFilter: LibraryFilterState;
  readonly searchQuery: string;
};

type PendingOpenCapture = {
  readonly captureId: string;
  readonly from: LibraryHistoryLocation;
  readonly scrollTop: number;
};

function capturesChangedIds(payload: unknown): string[] | null {
  if (typeof payload !== "object" || payload === null) return null;
  const raw = (payload as { changedIds?: unknown }).changedIds;
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((id): id is string => typeof id === "string");
  return ids.length === 0 ? null : ids;
}

function sameLibraryView(a: LibraryView, b: LibraryView): boolean {
  if (a.kind !== b.kind || a.selectedRecordId !== b.selectedRecordId) return false;
  if (a.kind === "focus" && b.kind === "focus") {
    return (
      a.returnAnchor.cellId === b.returnAnchor.cellId &&
      a.returnAnchor.scrollTop === b.returnAnchor.scrollTop
    );
  }
  return true;
}

function sameHistoryLocation(
  a: LibraryHistoryLocation,
  b: LibraryHistoryLocation
): boolean {
  return (
    sameLibraryView(a.view, b.view) &&
    sameLibraryFilter(a.activeFilter, b.activeFilter) &&
    a.searchQuery === b.searchQuery
  );
}

function appendHistoryLocation(
  stack: LibraryHistoryLocation[],
  location: LibraryHistoryLocation
): LibraryHistoryLocation[] {
  const last = stack[stack.length - 1];
  if (last !== undefined && sameHistoryLocation(last, location)) return stack;
  return [...stack, location].slice(-50);
}

export type LibraryProps = {
  /** Explicit host semantics keep shortcut behavior deterministic in tests. */
  readonly shortcutPlatform?: ShortcutPlatform;
};

export function Library(props: LibraryProps) {
  const render = useLibraryController(props);
  return <LibraryView render={render} />;
}

// Keep this component identity stable so parent renders preserve controls,
// refs and child effects. React calls it after the controller frame returns:
// development JSX owner-stack capture is costly inside a large V8 frame.
function LibraryView({ render }: { render: () => ReactNode }) {
  return render();
}

function useLibraryController({ shortcutPlatform = rendererShortcutPlatform() }: LibraryProps) {
  const primaryModifierLabel =
    acceleratorToDisplayKeys("CommandOrControl", shortcutPlatform)[0] ?? "Ctrl";
  const altModifierLabel = acceleratorToDisplayKeys("Alt", shortcutPlatform)[0] ?? "Alt";
  const reelBackChord = acceleratorToDisplayText("CommandOrControl+[", shortcutPlatform);
  const reelForwardChord = acceleratorToDisplayText("CommandOrControl+]", shortcutPlatform);
  // Composable sidebar filter — scope (radio) + types (include-set) +
  // source apps (include/exclude facet). See library-filters.ts for
  // the model and the gesture table. Types used to live in their own
  // `useState` outside history; folding them in here means titlebar
  // Back restores the whole composed query, not two thirds of it.
  const [activeFilter, setActiveFilter] = useState<LibraryFilterState>(initialLibraryFilter);
  const activeFilterRef = useRef(activeFilter);
  useEffect(() => {
    activeFilterRef.current = activeFilter;
  }, [activeFilter]);
  // Library full-text search — wired to `library:search` (bus verb landed
  // in PR #154). The input lives in the topbar at `.psl__search`. When
  // the trimmed query is non-empty the grid renders search results
  // instead of the keyset-paginated `library:list` snapshot; when empty
  // the normal pipeline resumes. Source-app + Today filters are
  // intentionally bypassed during search — the model is Spotify-style
  // "search across everything," matching the placeholder copy. Trash
  // search is unsupported because `library:search` only returns live
  // rows (captures-repo's WHERE clause); we disable the input in trash.
  const [searchQuery, setSearchQuery] = useState<string>("");
  const searchQueryRef = useRef(searchQuery);
  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchState, setSearchState] = useState<{
    /** Trimmed query the rows below reflect — guards against showing
     *  stale results while a newer debounced dispatch is in flight. */
    forQuery: string;
    rows: CaptureRecord[];
    /** True when the response returned exactly LIMIT rows, so callers
     *  can show a "refine your search" hint instead of pretending the
     *  hit count is the full match set. The bus has no cursor; LIMIT
     *  is the hard ceiling. */
    capped: boolean;
    loading: boolean;
    error: string | null;
  }>({ forQuery: "", rows: [], capped: false, loading: false, error: null });
  const [sourceAppRows, setSourceAppRows] = useState<Record<string, SourceAppRowsState>>(
    {}
  );
  const [openedRecords, setOpenedRecords] = useState<CaptureRecord[]>([]);
  const [projectContextMenu, setProjectContextMenu] =
    useState<ProjectContextMenuState | null>(null);
  const [captureContextMenu, setCaptureContextMenu] =
    useState<CaptureContextMenuState | null>(null);
  // Bumped on every open and close, so an edit-summary read that lands
  // after the menu was dismissed (or reopened elsewhere) is dropped.
  const captureContextMenuSeqRef = useRef(0);
  const openedRecordsRef = useRef(openedRecords);
  // `captures:changed` listeners read this ref synchronously. Update it
  // before Focus navigation too: an event can arrive before React commits
  // the matching state update for an off-page record.
  const retainOpenedRecord = useCallback((record: CaptureRecord): void => {
    openedRecordsRef.current = [
      record,
      ...openedRecordsRef.current.filter((existing) => existing.id !== record.id)
    ];
    setOpenedRecords((prev) => {
      const next = [record, ...prev.filter((existing) => existing.id !== record.id)];
      openedRecordsRef.current = next;
      return next;
    });
  }, []);
  useEffect(() => {
    openedRecordsRef.current = openedRecords;
  }, [openedRecords]);

  // Capture-delete Undo. Two independent concerns, deliberately decoupled:
  //
  //  • `deleteUndoRef` — the in-memory undo/redo stack behind ⌘Z / Edit ▸ Undo
  //    (registered as the edit-menu bridge's capture fallback). Just capture
  //    ids; it lives for the whole session, so the menu restores the most-
  //    recent delete whether or not the toast is still on screen — exactly when
  //    you'd reach for it.
  //  • `lastDeleted` — the single capture the Undo TOAST is advertising right
  //    now. The toast owns its own countdown; its expiry/dismiss only HIDES
  //    the toast and never touches the undo stack.
  const deleteUndoRef = useRef<DeleteUndoStack | null>(null);
  if (deleteUndoRef.current === null) {
    deleteUndoRef.current = new DeleteUndoStack(MAX_DELETE_UNDO);
  }
  const [lastDeleted, setLastDeleted] = useState<{ ids: string[] } | null>(null);

  // "Confirm before moving to Trash" preference (Settings →
  // library.confirmBeforeTrash). Seeded from settings:read + kept live via
  // the settings broadcast below; the DeleteConfirm popover's "Don't ask
  // again" flips it off (deletes then go straight to Trash, still recoverable
  // via the Undo toast / ⌘Z). Default true until the read resolves.
  const [confirmBeforeTrash, setConfirmBeforeTrash] = useState<boolean>(true);
  const suppressTrashConfirm = useCallback(() => {
    setConfirmBeforeTrash(false); // optimistic; broadcast confirms
    void dispatch("settings:write", { library: { confirmBeforeTrash: false } });
  }, []);

  // Hide the toast only — does NOT pop the undo stack.
  const clearLastDeleted = useCallback(() => {
    setLastDeleted(null);
  }, []);

  /**
   * Transient failure banner for one-shot actions the user explicitly
   * asked for (the tile context menu's "Save File…", so far).
   *
   * The `error` further down comes from `useLibraryData` and only covers
   * the list fetch. Command failures had no surface at all: a
   * `void dispatch(...)` throws the `Result` away, so a save that failed
   * in main looked exactly like a save that succeeded, and the user
   * would go looking for a file that was never written.
   */
  const [actionError, setActionError] = useState<ActionErrorState | null>(null);
  useEffect(() => {
    if (actionError === null) return;
    const timer = setTimeout(() => setActionError(null), ACTION_ERROR_MS);
    return () => clearTimeout(timer);
  }, [actionError]);
  const {
    prefs: duplicatePrefs,
    duplicate: duplicateRecord,
    jobStore: duplicateJobStore,
    cancelJob: cancelDuplicateJob
  } = useCaptureDuplicate({
    onError: (message) => setActionError({ message })
  });
  const { families: captureFamilies, liveCountByFamily } = useCaptureFamilies();
  // Grid filtered to one duplicate family (Family tab ▸ a family, or "Show
  // in grid"). Not part of LibraryFilterState: it swaps the record source
  // the way search does, and it clears itself when the sidebar filter or
  // the search changes — it is a lens on one family, not a facet.
  const [familyFilterId, setFamilyFilterId] = useState<string | null>(null);
  const familyFilterMembers = useFamilyMembers(familyFilterId);
  const familyFilterIdRef = useRef(familyFilterId);
  familyFilterIdRef.current = familyFilterId;
  // A sidebar filter change or a typed search is the user asking for a
  // different slice; the family lens steps aside rather than compose.
  useEffect(() => {
    setFamilyFilterId(null);
  }, [activeFilter]);
  useEffect(() => {
    if (searchQuery.trim().length > 0) setFamilyFilterId(null);
  }, [searchQuery]);
  /**
   * ⇧⌘D and File ▸ Duplicate Snap / Edit a Copy act on the selected snap
   * with the choice remembered from the last time the user was asked
   * (`library.duplicateWithEdits`); the menus and the inspector's chooser
   * are where it is asked. Held in a ref so the window keydown effect
   * does not resubscribe as the preference changes.
   */
  const duplicateSelectedRef = useRef<(mode: DuplicateMode) => Promise<void>>(async () => {});
  duplicateSelectedRef.current = async (mode) => {
    if (activeFilterRef.current.scope === "trash") return;
    const recordId = viewRef.current.selectedRecordId;
    if (recordId === null) return;
    const record =
      recordsRef.current.find((candidate) => candidate.id === recordId) ??
      openedRecordsRef.current.find((candidate) => candidate.id === recordId) ??
      null;
    if (record === null || record.deleted_at !== null) return;
    const summary = await captureEditSummaryFor(record);
    const offerChoice = summary === null || summary.hasEdits;
    const withEdits = offerChoice
      ? duplicatePrefs[record.kind === "video" ? "video" : "image"]
      : true;
    await duplicateRecord(record, { mode, withEdits });
  };
  const lastDuplicateKeyAtRef = useRef(Number.NEGATIVE_INFINITY);
  useEffect(
    () =>
      subscribe(EVENT_CHANNELS.libraryDuplicate, (payload) => {
        const evt = payload as { mode?: unknown; viaAccelerator?: unknown } | null;
        const mode: DuplicateMode = evt?.mode === "edit-copy" ? "edit-copy" : "duplicate";
        // The accelerator for the keypress the keydown above already handled.
        if (
          evt?.viaAccelerator === true &&
          performance.now() - lastDuplicateKeyAtRef.current < DUPLICATE_KEY_DEDUP_MS
        ) {
          return;
        }
        void duplicateSelectedRef.current(mode);
      }),
    []
  );
  // A captures-changed broadcast can beat the matching invoke Result back to
  // the renderer. Retain the selected record while its delete is pending so
  // that early broadcast cannot close/advance Focus and report success before
  // the Result itself succeeds.
  const [pendingMutationRecords, setPendingMutationRecords] = useState<
    ReadonlyMap<string, CaptureRecord>
  >(() => new Map());
  const [pendingMutationCounts, setPendingMutationCounts] = useState<{
    readonly totalLive: number;
    readonly trashTotal: number;
  } | null>(null);
  const captureMutationActiveKeyRef = useRef<string | null>(null);
  const captureMutationQueueRef = useRef<CaptureMutationJob[]>([]);
  const [captureMutationBusy, setCaptureMutationBusy] = useState(false);
  // Tracks successful mutations synchronously across queued jobs. The
  // captures-changed refresh and React render can land after the next queued
  // job starts, so navigation cannot rely on the visible list alone.
  const sessionDeletedCaptureIdsRef = useRef(new Set<string>());
  const sourceAppRowsRef = useRef(sourceAppRows);
  useEffect(() => {
    sourceAppRowsRef.current = sourceAppRows;
  }, [sourceAppRows]);

  // Left-bar pin / collapse / hover-peek (PwrAgnt's HoverRevealPanel
  // pattern, mirrored for the left side). Default = pinned. State is
  // intentionally per-window for now; a future settings entry can lift
  // it once we decide where view-prefs live (see CLAUDE.md preference
  // notes).
  //   • leftPinned — sticky: occupies its grid column, always visible.
  //   • leftRevealed — transient: hover-peek when not pinned.
  // Both effective when (pinned || revealed).
  const [leftPinned, setLeftPinned] = useState(true);
  const [leftRevealed, setLeftRevealed] = useState(false);
  const leftHideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const revealLeft = useCallback(() => {
    if (leftHideTimerRef.current !== undefined) {
      clearTimeout(leftHideTimerRef.current);
      leftHideTimerRef.current = undefined;
    }
    setLeftRevealed(true);
  }, []);
  const hideLeft = useCallback(() => {
    if (leftHideTimerRef.current !== undefined) clearTimeout(leftHideTimerRef.current);
    // 200ms debounce — matches HoverRevealPanel. Without it, the slide
    // transition under the cursor causes flicker (mouseleave fires as
    // the panel moves out from under the pointer mid-animation).
    leftHideTimerRef.current = setTimeout(() => {
      setLeftRevealed(false);
      leftHideTimerRef.current = undefined;
    }, 200);
  }, []);

  // Right-rail (DetailRail) pin + active-tab state. Lifted to the
  // Library level so the title-bar LayoutToggleButtons can drive the
  // rail without crossing component boundaries or routing through
  // Settings broadcasts. Seeded once from `settings:read`; each user
  // write also fires `settings:write` so the choice survives relaunch.
  //
  // `settingsHydrated` gates the data-right attribute below — without
  // it, a fresh launch paints with the in-memory default (pinned:
  // true) for the ~50ms before settings:read resolves, then snaps to
  // the user's saved choice. Worth a flag to avoid the visual stutter.
  //
  // `userTouchedRailRef` guards against a click-before-hydrate race:
  // settings:read is a real IPC round-trip and can take 10–50ms. If
  // the user presses ⌘⌥B (or clicks the toggle chip) within that
  // window, their click moves the state to the OPPOSITE of the saved
  // value. Without the gate, the settings:read resolution would then
  // overwrite the user's choice — surfacing as "I clicked the toggle
  // and nothing happened." The ref is mutated synchronously by every
  // user-driven setter so the in-flight settings read knows to bail.
  const [rightPinned, setRightPinnedState] = useState<boolean>(true);
  const [rightActiveTab, setRightActiveTabState] =
    useState<LibrarySidebarTab>("info");
  // Grid-mode rail tab (Info/OCR/Cart), lifted here so a cart-item jump
  // can keep the rail on Cart instead of flipping to Info. Session-scoped
  // (not persisted) — the grid tab is a transient browse concern.
  const [gridActiveTab, setGridActiveTab] = useState<LibrarySidebarTab>("info");
  const [settingsHydrated, setSettingsHydrated] = useState<boolean>(false);
  const [capturesLocation, setCapturesLocationState] =
    useState<CapturesLocation>("documents");
  const capturesDisplay = useCapturesLocationDisplayState(capturesLocation);
  const userTouchedRailRef = useRef<boolean>(false);
  // Mirror of `rightPinned` kept in a ref so `toggleRightPinned` can
  // compute `!current` without subscribing to the state and triggering
  // a callback-identity churn (which would make the
  // LayoutToggleButtons keydown listener re-attach on every toggle).
  // The companion effect updates the ref whenever React commits a new
  // value; reads from the ref are always one render fresh.
  const rightPinnedRef = useRef<boolean>(true);
  useEffect(() => {
    rightPinnedRef.current = rightPinned;
  }, [rightPinned]);

  // Sticky Library-grid thumbnail size (target cell min-width px). Pinch-
  // to-zoom on the grid steps this; it persists to settings.library.gridZoom
  // and snaps to a fixed ladder of levels. `gridZoomRef` mirrors the state
  // so the pinch handler can compute the next level without subscribing
  // (keeps the handler identity stable → listeners attach once).
  // `userTouchedGridZoomRef` guards the same click-before-hydrate race as
  // the rail: a pinch within the settings:read round-trip must not be
  // clobbered by the resolved (older) value.
  const [gridZoom, setGridZoomState] = useState<number>(GRID_ZOOM_DEFAULT);
  const gridZoomRef = useRef<number>(GRID_ZOOM_DEFAULT);
  useEffect(() => {
    gridZoomRef.current = gridZoom;
  }, [gridZoom]);
  const userTouchedGridZoomRef = useRef<boolean>(false);
  // Live resolved column count, mirrored up from VirtualizedGrid so the
  // status-bar +/- stepper can show the actual number it's changing.
  const [liveColumns, setLiveColumns] = useState<number>(4);

  const [aiEnabled, setAiEnabledState] = useState<boolean>(false);
  const [aiConsentAcceptedAt, setAiConsentAcceptedAtState] = useState<string | null>(null);
  const [aiToggleBusy, setAiToggleBusy] = useState<boolean>(false);
  const [aiConsentDialogOpen, setAiConsentDialogOpen] = useState<boolean>(false);
  const [codexAvailable, setCodexAvailable] = useState<boolean | undefined>(undefined);
  // Selected enrichment backend ("" / "codex" / "acp:<id>") so the footer
  // toggle names the actual provider instead of always saying "Codex", and so
  // its "Configure AI" gating reflects the chosen backend's availability — not
  // just Codex's. Mirrors the float-over toast + detail rail, which derive the
  // same label from `enrichmentBackendLabel`.
  const [customModels, setCustomModels] = useState<Settings["ai"]["customModels"]>([]);
  const [enrichmentProvider, setEnrichmentProvider] = useState<string>("");
  // ACP-agent install status, so an enabled+installed ACP enrichment backend
  // (Kimi/Gemini/Grok/Qwen) counts as "available" even when Codex is absent.
  const [acpDiscovery, setAcpDiscovery] = useState<AcpAgentDiscovery | undefined>(undefined);
  const userTouchedAiRef = useRef<boolean>(false);
  // Last-seen `settings.codex` slice (JSON), used to skip Codex
  // discovery refreshes on broadcasts that didn't touch it.
  const lastCodexSettingsRef = useRef<string | null>(null);

  const applyAiSettings = useCallback((settings: Settings): void => {
    setAiEnabledState(settings.ai.enabled);
    setAiConsentAcceptedAtState(settings.ai.consentAcceptedAt);
    setEnrichmentProvider(settings.ai.defaults.enrichment.provider ?? "");
    setCustomModels(settings.ai.customModels ?? []);
  }, []);

  // Short label ("Codex", "Kimi", "Gemini", …) derived from the selected
  // provider. Custom selectors use their saved model name and update on rename.
  const enrichmentProviderLabel = useMemo(
    () => enrichmentBackendLabel({ provider: enrichmentProvider }, { customModels }).providerLabel,
    [enrichmentProvider, customModels]
  );

  const appleFm = useAppleFmStatusWhenSelected(enrichmentProvider);
  const enrichmentProviderAvailable = useMemo(
    () =>
      isEnrichmentProviderAvailable({
        provider: enrichmentProvider,
        customModels,
        codexAvailable,
        acpDiscovery,
        appleFm
      }),
    [enrichmentProvider, codexAvailable, acpDiscovery, customModels, appleFm]
  );

  useEffect(() => {
    let cancelled = false;
    void dispatch("settings:read", {}).then((result) => {
      if (cancelled) return;
      if (result.ok && !userTouchedRailRef.current) {
        const rail = (result.value as Settings | undefined)?.library
          ?.detailRail;
        if (rail !== undefined) {
          setRightPinnedState(rail.pinned);
          setRightActiveTabState(rail.lastSelectedTab);
        }
      }
      if (result.ok) {
        setConfirmBeforeTrash(result.value.library.confirmBeforeTrash);
        primeEditToolbarDock(result.value.library.editToolbarDock);
        setCapturesLocationState(result.value.storage?.capturesLocation ?? "documents");
        // `??=` so a codex-change broadcast that raced this read wins.
        lastCodexSettingsRef.current ??= JSON.stringify(result.value.codex);
      }
      if (result.ok && !userTouchedGridZoomRef.current) {
        setGridZoomState(snapGridZoom(result.value.library.gridZoom));
      }
      if (result.ok && !userTouchedAiRef.current) {
        applyAiSettings(result.value);
      }
      // Always mark hydrated — even on read failure / user-touched
      // bail — so the rail doesn't stay in its pre-hydration phantom
      // state forever. Mirror of the same pattern in DetailRail's
      // uncontrolled-mode read.
      setSettingsHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, [applyAiSettings]);
  useEffect(() => {
    const unsubscribe = subscribe(EVENT_CHANNELS.settingsChanged, (payload) => {
      const evt = payload as SettingsChangedEvent;
      applyAiSettings(evt.settings);
      setConfirmBeforeTrash(evt.settings.library.confirmBeforeTrash);
      setCapturesLocationState(evt.settings.storage?.capturesLocation ?? "documents");
      // Don't re-apply gridZoom from the broadcast once the user has
      // pinched in THIS window. Every pinch step writes, and each write
      // echoes a broadcast back; a stale echo (e.g. 220) arriving after a
      // newer local step (280) would momentarily revert the displayed zoom
      // and reflow the grid mid-pinch. Local state owns the value here.
      // Mirrors the rail, which likewise doesn't re-apply detailRail on
      // broadcast. (One Library window is the norm, so cross-window sync of
      // this preference isn't worth the flicker.)
      if (!userTouchedGridZoomRef.current) {
        setGridZoomState(snapGridZoom(evt.settings.library.gridZoom));
      }
      // Codex availability depends only on `settings.codex` (the
      // discovery inputs), so gate the refresh on that slice changing.
      // Re-dispatching on EVERY broadcast used to re-trigger full discovery
      // work before discovery became an event-driven store publication —
      // grid-zoom writes, rail pins, and secret updates all paid it.
      const codexSlice = JSON.stringify(evt.settings.codex);
      if (lastCodexSettingsRef.current !== codexSlice) {
        lastCodexSettingsRef.current = codexSlice;
        void dispatch("settings:refreshCodexDiscovery", { force: false }).then((result) => {
          if (result.ok) setCodexAvailable(codexAvailableInSnapshot(result.value));
        });
      }
    });
    return unsubscribe;
  }, [applyAiSettings]);
  useEffect(() => {
    let cancelled = false;
    void dispatch("settings:refreshCodexDiscovery", { force: false }).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        const snapshot = result.value as DesktopCodexDiscoverySnapshot;
        setCodexAvailable(codexAvailableInSnapshot(snapshot));
      } else {
        setCodexAvailable(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Read ACP install status only when an ACP agent is the enrichment backend.
  // Provider changes consume the current store publication; installing or
  // removing a CLI is picked up by explicit Settings Refresh or relaunch.
  // Window focus must never become an implicit machine scan.
  useEffect(() => {
    if (!enrichmentProvider.startsWith("acp:")) return;
    let cancelled = false;
    void dispatch("acp:discover", {}).then((result) => {
      if (!cancelled && result.ok) setAcpDiscovery(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, [enrichmentProvider]);
  // All three setters mark `userTouchedRailRef` synchronously BEFORE
  // any state write. The settings:read resolution checks this flag
  // and bails — see the race-guard comment above. The setters use
  // direct value writes (not functional `setState((prev) => …)`)
  // because the dispatch must run OUTSIDE the React state-setter
  // callback; functional setters are meant to be pure and StrictMode
  // double-invokes them in dev, which would fire `settings:write`
  // twice per toggle.
  const setRightPinned = useCallback((next: boolean): void => {
    userTouchedRailRef.current = true;
    setRightPinnedState(next);
    void dispatch("settings:write", {
      library: { detailRail: { pinned: next } }
    });
  }, []);
  const setRightActiveTab = useCallback((next: LibrarySidebarTab): void => {
    userTouchedRailRef.current = true;
    setRightActiveTabState(next);
    void dispatch("settings:write", {
      library: { detailRail: { lastSelectedTab: next } }
    });
  }, []);
  const toggleLeftPinned = useCallback((): void => {
    setLeftPinned((v) => !v);
  }, []);
  // Reads `rightPinnedRef.current` (synced via the effect above) so
  // the toggle has stable identity — no `rightPinned` in deps. The
  // chord listener in LayoutToggleButtons attaches once on mount.
  const toggleRightPinned = useCallback((): void => {
    userTouchedRailRef.current = true;
    const next = !rightPinnedRef.current;
    setRightPinnedState(next);
    void dispatch("settings:write", {
      library: { detailRail: { pinned: next } }
    });
  }, []);

  // Step the grid zoom one level (pinch in/out). Reads + writes through
  // `gridZoomRef` so the callback identity is stable (the pinch listeners
  // attach once). No-op at the ladder ends; only persists on a real change
  // so a pinch that's already maxed/minned doesn't spam settings writes.
  // dispatch runs OUTSIDE any setState updater (StrictMode double-invokes
  // updaters in dev — see the rail setters' note).
  const stepGridZoomBy = useCallback((direction: 1 | -1): void => {
    const next = stepGridZoom(gridZoomRef.current, direction);
    if (next === gridZoomRef.current) return;
    userTouchedGridZoomRef.current = true;
    gridZoomRef.current = next;
    setGridZoomState(next);
    void dispatch("settings:write", { library: { gridZoom: next } });
  }, []);

  const writeAiEnabled = useCallback((next: boolean, consentAcceptedAt: string | null): void => {
    const previousEnabled = aiEnabled;
    const previousConsentAcceptedAt = aiConsentAcceptedAt;

    userTouchedAiRef.current = true;
    setAiToggleBusy(true);
    setAiEnabledState(next);
    setAiConsentAcceptedAtState(consentAcceptedAt);
    void dispatch("settings:write", {
      ai: {
        enabled: next,
        consentAcceptedAt
      }
    }).then((result) => {
      setAiToggleBusy(false);
      if (result.ok) {
        applyAiSettings(result.value);
        return;
      }
      setAiEnabledState(previousEnabled);
      setAiConsentAcceptedAtState(previousConsentAcceptedAt);
    });
  }, [aiConsentAcceptedAt, aiEnabled, applyAiSettings]);

  const toggleAiEnabled = useCallback((): void => {
    const action = resolveLibraryAiToggleAction({
      aiEnabled,
      aiConsentAcceptedAt,
      providerAvailable: enrichmentProviderAvailable
    });
    switch (action) {
      case "disable":
        writeAiEnabled(false, aiConsentAcceptedAt);
        return;
      case "configure":
        void dispatch("settings:open", { page: "ai" });
        return;
      case "consent":
        userTouchedAiRef.current = true;
        setAiConsentDialogOpen(true);
        return;
      case "enable":
        userTouchedAiRef.current = true;
        writeAiEnabled(true, aiConsentAcceptedAt);
        return;
    }
  }, [aiConsentAcceptedAt, aiEnabled, enrichmentProviderAvailable, writeAiEnabled]);

  const acceptAiConsent = useCallback((): void => {
    setAiConsentDialogOpen(false);
    writeAiEnabled(true, new Date().toISOString());
  }, [writeAiEnabled]);

  // View-state reducer — single source of truth for {grid, focus, reel}
  // mode + selected record id. Discriminated-union shape encodes the
  // illegal-state guard at compile time (focus mode requires non-null
  // selectedRecordId). The transition rules live on the union in
  // ./library-view.ts; tests at ./__tests__/library-view.test.ts.
  const [view, setView] = useState<LibraryView>(initialLibraryView);
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  const [navHistory, setNavHistory] = useState<{
    back: LibraryHistoryLocation[];
    forward: LibraryHistoryLocation[];
  }>({ back: [], forward: [] });
  const currentHistoryLocation = useCallback(
    (): LibraryHistoryLocation => ({
      view: viewRef.current,
      activeFilter: activeFilterRef.current,
      searchQuery: searchQueryRef.current
    }),
    []
  );
  const restoreHistoryLocation = useCallback((location: LibraryHistoryLocation): void => {
    activeFilterRef.current = location.activeFilter;
    searchQueryRef.current = location.searchQuery;
    viewRef.current = location.view;
    setActiveFilter(location.activeFilter);
    setSearchQuery(location.searchQuery);
    setView(location.view);
  }, []);
  const viewDispatch = useCallback(
    (action: LibraryAction, options?: { history?: "push" | "replace" }): void => {
      const current = currentHistoryLocation();
      const nextView = libraryReducer(current.view, action);
      if (sameLibraryView(current.view, nextView)) return;
      const historyMode = options?.history ?? "push";
      if (historyMode === "push") {
        setNavHistory((prev) => ({
          back: appendHistoryLocation(prev.back, current),
          forward: []
        }));
      }
      viewRef.current = nextView;
      setView(nextView);
    },
    [currentHistoryLocation]
  );
  const goBack = useCallback((): void => {
    const previous = navHistory.back[navHistory.back.length - 1];
    if (previous === undefined) return;
    const current = currentHistoryLocation();
    setNavHistory({
      back: navHistory.back.slice(0, -1),
      forward: sameHistoryLocation(current, previous)
        ? navHistory.forward
        : [current, ...navHistory.forward].slice(0, 50)
    });
    restoreHistoryLocation(previous);
  }, [currentHistoryLocation, navHistory, restoreHistoryLocation]);
  const goForward = useCallback((): void => {
    const next = navHistory.forward[0];
    if (next === undefined) return;
    const current = currentHistoryLocation();
    setNavHistory({
      back: sameHistoryLocation(current, next)
        ? navHistory.back
        : appendHistoryLocation(navHistory.back, current),
      forward: navHistory.forward.slice(1)
    });
    restoreHistoryLocation(next);
  }, [currentHistoryLocation, navHistory, restoreHistoryLocation]);
  const { projects: sizzleProjects } = useSizzleProjects();
  // The Project Asset Cart. Drives the cell checkboxes (which captures
  // are checked). Library only needs the COARSE empty/non-empty signal
  // (it opens the Grid right rail when the cart is non-empty even with
  // nothing selected, so the cart can show as a tab). Consuming the
  // boolean context means a toggle WITHIN a non-empty cart doesn't
  // re-render Library (and therefore doesn't reflow the un-memoized
  // virtualized grid) — only the empty↔non-empty edge does. Per-cell
  // membership lives in <CartCellCheckbox>, which self-subscribes to
  // the full-cart context so only the checkboxes re-render on a toggle.
  const cartIsEmpty = useCartIsEmpty();
  // Library "Types" facet — now an explicit include/exclude mode inside
  // `activeFilter` (all three on by default, and never all-off: see
  // library-filters.ts `applyTypeRowClick`). Read-only alias so the many
  // `visibleTypes.x` call sites below stay untouched.
  const visibleTypes = activeFilter.types;
  const allTypesOn = visibleTypes.images && visibleTypes.videos && visibleTypes.projects;
  // Programmatic "make this capture's type visible again" — used by the
  // external open-capture intent so a capture whose type is currently
  // filtered out doesn't land in an invisible grid. Deliberately does
  // NOT go through `applyFilterAction`: it's not a user filter gesture,
  // so it must not reset the grid scroll or push history.
  const ensureRecordTypeVisible = useCallback((record: CaptureRecord): void => {
    const key: LibraryTypeKey | null =
      record.kind === "image" ? "images" : record.kind === "video" ? "videos" : null;
    if (key === null) return;
    setActiveFilter((prev) => {
      const next = libraryFilterReducer(prev, { type: "TYPE_ENSURE_ON", key });
      if (next !== prev) activeFilterRef.current = next;
      return next;
    });
  }, []);
  const [copyPulses, setCopyPulses] = useState(INITIAL_COPY_PULSES);
  const selectedRecordId = view.selectedRecordId;
  // When the grid selection clears (only possible in grid), reset the grid
  // rail tab to Info so the NEXT selection shows the capture's details
  // rather than a stale Cart tab left over from a prior cart-item jump.
  useEffect(() => {
    if (selectedRecordId === null) setGridActiveTab("info");
  }, [selectedRecordId]);

  const {
    rows: records,
    error,
    hasMore,
    isLoadingMore,
    loading,
    loadMore,
    refresh: refreshLibrary,
    totalLive: fetchedTotalLive,
    appStats,
    kindStats,
    trashTotal: fetchedTrashTotal
  } = useLibrary();
  // The main process broadcasts captures-changed before invoke resolves.
  // Freeze both authoritative totals at command start; deriving adjustments
  // from loaded rows would under-correct a purgeAll larger than one page.
  const totalLive = pendingMutationCounts?.totalLive ?? fetchedTotalLive;
  const trashTotal = pendingMutationCounts?.trashTotal ?? fetchedTrashTotal;
  // First-run nudge: while the Library has no live captures (and the
  // head fetch has resolved, so we don't flicker on cold start for users
  // who DO have captures), breathe the Quick Capture button to point a
  // brand-new user at the one action that fills the Library. Drops the
  // moment the first capture lands (totalLive > 0).
  const libraryIsEmpty = !loading && totalLive === 0;
  const recordsRef = useRef(records);
  useEffect(() => {
    recordsRef.current = records;
  }, [records]);
  const storage = useStorageSnapshot();
  const storageLabel =
    storage.snapshot !== null
      ? `${formatBytes(storage.snapshot.totalBytes)} local`
      : storage.summary !== null
        ? `${formatBytes(storage.summary.sourceCaptures.bytes)} snaps`
        : "calculating storage";
  const [storagePanelOpen, setStoragePanelOpen] = useState(false);
  // AI repair: the dialog is ours, the job is main's. Closing the dialog
  // while the job runs leaves its progress toast in the lower-left stack.
  // A request (from the rail, Settings, or the back-online toast) opens it
  // on set up, configured as asked; a new one re-mounts it.
  const [enrichmentRepair, setEnrichmentRepair] = useState<{
    key: number;
    request: EnrichmentRepairOpenRequest | undefined;
  } | null>(null);
  const enrichmentRepairOpen = enrichmentRepair !== null;
  const { job: enrichmentRepairJob, setJob: setEnrichmentRepairJob } = useEnrichmentRepairJob();
  const enrichmentRepairCounts = useEnrichmentRepairCounts();
  const openEnrichmentRepairWith = useCallback((request: EnrichmentRepairOpenRequest | undefined) => {
    setEnrichmentRepair((current) => ({ key: (current?.key ?? 0) + 1, request }));
  }, []);
  const openEnrichmentRepair = useCallback(() => openEnrichmentRepairWith(undefined), [openEnrichmentRepairWith]);
  const openFailedEnrichmentRepair = useCallback(
    () => openEnrichmentRepairWith({ statuses: ["failed"], window: "all" }),
    [openEnrichmentRepairWith]
  );
  // Settings → AI Features asks over a latched channel (main sends once,
  // after load); this is its only subscriber.
  useEffect(
    () =>
      subscribe(EVENT_CHANNELS.libraryOpenEnrichmentRepair, (payload) => {
        openEnrichmentRepairWith(
          typeof payload === "object" && payload !== null ? (payload as EnrichmentRepairOpenRequest) : undefined
        );
      }),
    [openEnrichmentRepairWith]
  );
  // The caption model answered again after captures failed to reach it.
  const { offer: enrichmentRecovery, dismiss: dismissEnrichmentRecovery } = useEnrichmentRecoveryOffer();
  const storagePanelRef = useRef<HTMLDivElement | null>(null);
  const storageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const storagePopoverRef = useRef<HTMLDivElement | null>(null);
  // Escape closes the popover and ONLY the popover. Its old window-bubble
  // listener did not stop the event, so the Library's own Escape handler
  // (same target, same phase) ran as well and collapsed the pinned rail —
  // or, in Focus, closed the editor. Focus goes back to the trigger, and Tab
  // out past the popover's last button closes it.
  useDismissable({
    open: storagePanelOpen,
    onDismiss: () => setStoragePanelOpen(false),
    surfaceRef: storagePopoverRef,
    triggerRef: storageTriggerRef,
    dismissOnFocusLeave: true
  });
  const appCacheBytes =
    (storage.snapshot?.chromiumHttpCache.bytes ?? 0) +
    (storage.snapshot?.chromiumCodeCache.bytes ?? 0);
  const sourceSnapCount =
    storage.snapshot?.sourceCaptures.captureCount ??
    storage.summary?.sourceCaptures.captureCount ??
    0;
  const storageBusy = storage.workingAction !== null;
  const refreshStorage = storage.refresh;

  // Hotkeys subscription — drives the live "Quick Capture · <chord>"
  // hint in the top bar so it tracks whatever the user has bound in
  // Settings → Hotkeys. `useHotkeys` seeds with the EMPTY snapshot
  // (all chords `""`) until the first `settings:read` resolves, so
  // the button renders bare "Quick Capture" briefly on cold start and
  // identically when the user explicitly unbinds the chord.
  const hotkeys = useHotkeys();
  const quickCaptureChord = useMemo(
    () => acceleratorToDisplayText(hotkeys.quickCapture, shortcutPlatform),
    [hotkeys.quickCapture, shortcutPlatform]
  );
  // Record Video shares the same live-chord treatment (default ⌘⌥C,
  // editable in Settings → Hotkeys). Sits left of Quick Capture as the
  // app's second headline verb so the header advertises both.
  const videoCaptureChord = useMemo(
    () => acceleratorToDisplayText(hotkeys.videoCapture, shortcutPlatform),
    [hotkeys.videoCapture, shortcutPlatform]
  );

  // Responsive toolbar. The right cluster (search + sidebar toggles +
  // Settings + Record Video + Quick Capture) overcrowds a narrow Library
  // window and squeezes the orange Quick Capture CTA. Progressive tiers
  // preserve the highest-value controls for as long as they fit:
  //   • narrow — hide Settings (still on the menu + ⌘,), drop the search
  //     placeholder, shrink the search field, drop the "captures" word from
  //     the count pill (just the number).
  //   • tight — collapse both capture actions to icon-only buttons.
  //   • compact — hide Record Video, leaving the orange camera action.
  //   • small — hide Quick Capture too; its global hotkey remains live.
  //   • minimal / tiny — progressively yield secondary chrome so the
  //     supported 480px minimum still fits on macOS and Windows.
  // Windows also paints the application menu into this same row, so its tier
  // calculation subtracts that reserved width before applying the shared
  // breakpoints. One atomic tier drives every class. Independent media-query
  // hooks can resolve on adjacent frames during a live resize, briefly
  // combining old and new tiers and making the right cluster visibly shimmy.
  const toolbarTier = useToolbarTier();
  const toolbarTierRank = TOOLBAR_TIER_RANK[toolbarTier];
  const isToolbarNarrow = toolbarTierRank >= TOOLBAR_TIER_RANK.narrow;
  const isToolbarTight = toolbarTierRank >= TOOLBAR_TIER_RANK.tight;
  const isToolbarCompact = toolbarTierRank >= TOOLBAR_TIER_RANK.compact;
  const isToolbarSmall = toolbarTierRank >= TOOLBAR_TIER_RANK.small;
  const isToolbarMinimal = toolbarTierRank >= TOOLBAR_TIER_RANK.minimal;
  const isToolbarTiny = toolbarTierRank >= TOOLBAR_TIER_RANK.tiny;
  // Below this even focus/reel collapse the right rail: the left sidebar
  // (220) + a pinned rail (360) would otherwise leave the Stage near-zero
  // width. See `railEffectivePinned`.
  const isWindowVeryNarrow = isToolbarMinimal;
  // Column-shedding added for the 480px minimum reads the SAME breakpoints
  // against the content width alone. The Windows/Linux in-toolbar menu
  // takes no width from the columns, so the toolbar tier would have parked
  // Reel's nav at any window up to 1324px there.
  const layoutTierRank = TOOLBAR_TIER_RANK[useToolbarTier({ for: "layout" })];
  const isLayoutNarrow = layoutTierRank >= TOOLBAR_TIER_RANK.narrow;
  const isLayoutSmall = layoutTierRank >= TOOLBAR_TIER_RANK.small;
  const isLayoutVeryNarrow = layoutTierRank >= TOOLBAR_TIER_RANK.minimal;

  // Development instances identify their checkout branch in the footer;
  // packaged builds keep showing the app version. Both are stable at runtime,
  // so this remains a one-shot read on mount.
  const [appBuild, setAppBuild] = useState<{
    version: string;
    runtimeIdentity?: AppRuntimeIdentity;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await dispatch("app:version", {});
      if (cancelled) return;
      if (result.ok) setAppBuild(result.value);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const runtimeBranch = appBuild?.runtimeIdentity?.branch;
  const runtimeDetached = appBuild?.runtimeIdentity?.detachedHead === true;
  let appBuildLabel = "—";
  let appBuildTitle: string | undefined;
  if (runtimeBranch !== undefined) {
    appBuildLabel = runtimeBranch;
    appBuildTitle = runtimeBranch;
  } else if (runtimeDetached) {
    appBuildLabel = "HEAD";
    appBuildTitle = appBuild?.runtimeIdentity?.commitSha;
  } else if (appBuild !== null) {
    appBuildLabel = `v${appBuild.version}`;
  }

  useEffect(() => {
    if (!storagePanelOpen) return;
    void refreshStorage({ force: true });
    function closeOnOutsidePointer(event: PointerEvent): void {
      const root = storagePanelRef.current;
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return;
      setStoragePanelOpen(false);
    }
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => {
      window.removeEventListener("pointerdown", closeOnOutsidePointer);
    };
  }, [refreshStorage, storagePanelOpen]);

  // Phase 5 perf instrumentation. Fires once per Library mount when
  // the grid commits its first row of real data — the seeder reads
  // these marks to compute cold-load latency. Skipped in dev when
  // Library mounts with empty records (the dispatch arrives later).
  const firstPaintFired = useRef(false);
  useLayoutEffect(() => {
    if (firstPaintFired.current) return;
    if (records.length === 0) return;
    firstPaintFired.current = true;
    perfMark({
      kind: "library:firstPaint",
      rowsRendered: records.length,
      timeOriginMs: performance.timeOrigin
    });
  }, [records.length]);

  // Local-date watcher. The fixture day-bucket ("Today" / "Yesterday"
  // / "Earlier") is computed against `new Date()` when the snapshot is
  // built, then frozen on the fixture object. If the user keeps the
  // app open across midnight, yesterday's captures still claim
  // `day: "Today"` until the next records refetch, which can be hours
  // away. This watcher tracks a "YYYY-MM-DD@tzOffset" stamp; when it
  // changes, the fixture-backing memos below take it as a dep and
  // rebuild against a fresh `now`, so day-hdrs, the Today badge, and
  // the Today filter all re-flow at the same moment.
  //
  // The stamp includes the UTC-offset minutes, not just the local
  // date, so an OS time-zone change (laptop travel) with the app open
  // also triggers the rebuild — the adapter's cached formatters
  // refresh at build time (see adapter.ts:refreshFormattersIfTimeZoneChanged),
  // but without a stamp change nothing would rebuild the already-built
  // fixtures until midnight or the next page-append. A same-date zone
  // hop is exactly the case the date string alone misses.
  //
  // Two trigger sources, both needed:
  //   • setTimeout scheduled for ~5s past the next midnight — handles
  //     the "app sat open all night" case while the machine stays
  //     awake.
  //   • window 'focus' event — setTimeout pauses while the machine is
  //     asleep, so a wake-from-sleep doesn't fire the midnight timer
  //     on time (and a time-zone change usually comes with a
  //     sleep/wake). Refocusing PwrSnap re-checks; if the stamp moved,
  //     we update.
  const [todayDateStr, setTodayDateStr] = useState(() => localDayStamp(new Date()));
  useEffect(() => {
    let nextTimer: ReturnType<typeof setTimeout> | undefined;
    function checkDate(): void {
      const next = localDayStamp(new Date());
      setTodayDateStr((prev) => (prev === next ? prev : next));
    }
    function scheduleMidnight(): void {
      const now = new Date();
      const m = new Date(now);
      m.setHours(24, 0, 5, 0); // 5s past midnight; small buffer for clock drift
      nextTimer = setTimeout(() => {
        checkDate();
        scheduleMidnight();
      }, m.getTime() - now.getTime());
    }
    scheduleMidnight();
    window.addEventListener("focus", checkDate);
    return () => {
      if (nextTimer !== undefined) clearTimeout(nextTimer);
      window.removeEventListener("focus", checkDate);
    };
  }, []);

  // A captures-changed event can arrive before the Result for the command
  // that caused it. While a mutation is pending, overlay its pre-command
  // records onto the fetched snapshot so the grid/focus/trash UI cannot
  // visually claim success before the matching Result resolves.
  const recordsForDisplay = useMemo(() => {
    if (pendingMutationRecords.size === 0) return records;
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const [id, record] of pendingMutationRecords) byId.set(id, record);
    return [...byId.values()].sort(
      (a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at)
    );
  }, [pendingMutationRecords, records]);

  // Partition records into live + trash. useLibrary fetches with
  // `includeDeleted: true`, so the keyset-paginated snapshot contains
  // both; we partition here so the Trash sidebar entry swaps the
  // active universe without a second fetch.
  const liveRecords = useMemo(() => {
    return mergeOpenedLiveRecords(recordsForDisplay, openedRecords);
  }, [openedRecords, recordsForDisplay]);
  const trashRecords = useMemo(
    () => recordsForDisplay.filter((r) => r.deleted_at !== null),
    [recordsForDisplay]
  );
  const trashRecordsRef = useRef(trashRecords);
  trashRecordsRef.current = trashRecords;

  const revalidateOpenedRecords = useCallback((changedIds: readonly string[] | null) => {
    const opened = openedRecordsRef.current;
    if (opened.length === 0) return;
    const changedSet = changedIds === null ? null : new Set(changedIds);
    const ids = opened
      .filter((record) => changedSet === null || changedSet.has(record.id))
      .map((record) => record.id);
    if (ids.length === 0) return;

    void (async () => {
      const refreshed = await Promise.all(
        ids.map(async (id) => {
          const result: Result<Res<"library:byId">, PwrSnapError> = await dispatch(
            "library:byId",
            { id }
          );
          return { id, result };
        })
      );
      const idSet = new Set(ids);
      const failedIds = new Set<string>();
      const liveById = new Map<string, CaptureRecord>();
      for (const { id, result } of refreshed) {
        if (!result.ok) {
          failedIds.add(id);
          continue;
        }
        if (result.value === null || result.value.deleted_at !== null) {
          continue;
        }
        liveById.set(result.value.id, result.value);
      }
      setOpenedRecords((prev) => {
        let changed = false;
        const next: CaptureRecord[] = [];
        for (const record of prev) {
          if (!idSet.has(record.id)) {
            next.push(record);
            continue;
          }
          if (failedIds.has(record.id)) {
            next.push(record);
            continue;
          }
          const replacement = liveById.get(record.id);
          if (replacement === undefined) {
            changed = true;
            continue;
          }
          const preserved = preserveRetainedSetSummary(record, replacement);
          next.push(preserved);
          if (preserved !== record) changed = true;
        }
        return changed ? next : prev;
      });
    })();
  }, []);

  useEffect(() => {
    return subscribe(EVENT_CHANNELS.capturesChanged, (payload) => {
      revalidateOpenedRecords(capturesChangedIds(payload));
    });
  }, [revalidateOpenedRecords]);

  const isTodayView = activeFilter.scope === "today";
  const isTrashView = activeFilter.scope === "trash";
  // Search swaps the record source below, but its other sidebar facets
  // still compose over those results.
  const isSearchActive = searchQuery.trim().length > 0;
  const sourceAppFacet = activeFilter.sourceApps;
  const appFacetActive = sourceAppFacet.appIds.length > 0;
  // Stable identity for the app facet — the facet's `appIds` are
  // already sorted by the reducer, so this key is order-independent.
  const sourceAppFacetKey = `${sourceAppFacet.mode}:${sourceAppFacet.appIds.join("|")}`;
  // INCLUDE mode gets a dedicated server fetch (one `library:list`
  // paginated loop over the union of every selected app's bundle ids)
  // because the selected apps' captures may be far outside the loaded
  // keyset window. EXCLUDE mode deliberately does NOT: "everything
  // except Electron" against a large library would mean fetching
  // essentially the whole table up front, whereas filtering the
  // already-loaded live rows keeps the normal keyset pagination (and
  // its "load more on scroll" behavior) intact. The server-side
  // `excludeAppBundleIds` clause exists in captures-repo for callers
  // that want the query pushed down — the sidebar just doesn't need
  // it yet. Search + Trash both own their own row source, so neither
  // triggers the include fetch.
  const includeFetchActive =
    !isTrashView && !isSearchActive && sourceAppFacet.mode === "include" && appFacetActive;
  // Bundle ids behind the facet's selected appIds, for BOTH modes. An
  // appId can front more than one bundle id (casing variants fold into
  // one row), so this is a flat-map rather than a lookup. `library:counts`
  // needs it in exclude mode too, which is why it is no longer gated on
  // `includeFetchActive`.
  const facetBundleIds = useMemo<Array<string | null>>(() => {
    if (sourceAppFacet.appIds.length === 0) return [];
    const wanted = new Set(sourceAppFacet.appIds);
    const bundles: Array<string | null> = [];
    for (const stat of appStats) {
      if (wanted.has(mapBundleIdToAppId(stat.bundleId))) bundles.push(stat.bundleId);
    }
    return bundles;
    // sourceAppFacetKey is the membership fingerprint for `appIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceAppFacetKey, appStats]);
  const sourceAppBundleIds = useMemo<Array<string | null>>(
    () => (includeFetchActive ? facetBundleIds : []),
    [includeFetchActive, facetBundleIds]
  );
  const sourceAppBundleKey = useMemo(() => {
    const sourceAppBundleCounts = sourceAppBundleIds.map((bundleId) => {
      const stat = appStats.find((candidate) => candidate.bundleId === bundleId);
      return [bundleId, stat?.count ?? 0] as const;
    });
    return JSON.stringify(sourceAppBundleCounts);
  }, [appStats, sourceAppBundleIds]);

  useEffect(() => {
    if (!includeFetchActive) return;
    if (sourceAppBundleIds.length === 0) return;
    const cached = sourceAppRowsRef.current[sourceAppFacetKey];
    // A same-key rerun cleans up the in-flight fetch first; restart if
    // the cached entry is still loading so the source view cannot stick empty.
    if (cached?.bundleKey === sourceAppBundleKey && !cached.loading) return;

    let cancelled = false;
    const appKey = sourceAppFacetKey;
    const bundleIds = sourceAppBundleIds;
    const bundleKey = sourceAppBundleKey;
    setSourceAppRows((prev) => ({
      ...prev,
      [appKey]: {
        bundleKey,
        loading: true,
        rows: prev[appKey]?.rows ?? [],
        error: null
      }
    }));

    void (async () => {
      const fetched: CaptureRecord[] = [];
      let cursor: LibraryCursor | null = null;
      do {
        const bundleFilter =
          bundleIds.length === 1 && bundleIds[0] !== null
            ? { appBundleId: bundleIds[0] }
            : { appBundleIds: bundleIds };
        const result: Result<Res<"library:list">, PwrSnapError> = await dispatch("library:list", {
          limit: 200,
          includeDeleted: false,
          collapseSets: true,
          ...bundleFilter,
          ...(cursor === null ? {} : { cursor })
        });
        if (cancelled) return;
        if (!result.ok) {
          setSourceAppRows((prev) => ({
            ...prev,
            [appKey]: {
              bundleKey,
              loading: false,
              rows: prev[appKey]?.rows ?? [],
              error: result.error.message
            }
          }));
          return;
        }
        fetched.push(...result.value.rows);
        cursor = result.value.nextCursor;
      } while (cursor !== null);

      const seen = new Set<string>();
      const unique = fetched.filter((row) => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        return true;
      });
      setSourceAppRows((prev) => ({
        ...prev,
        [appKey]: {
          bundleKey,
          loading: false,
          rows: unique,
          error: null
        }
      }));
    })();

    return () => {
      cancelled = true;
    };
  }, [
    includeFetchActive,
    sourceAppFacetKey,
    sourceAppBundleIds,
    sourceAppBundleKey
  ]);

  // Search dispatch — debounced ~150ms so keystrokes coalesce into one
  // round-trip, with a monotonic seq guarding against stale resolutions
  // clobbering newer ones. Empty / whitespace-only queries short-circuit
  // back to a clean state without hitting the bus. The 500-row limit is
  // the repo-side max (SEARCH_MAX_LIMIT); we request it so the cap-hint
  // affordance below is meaningful for power users with huge libraries.
  const SEARCH_LIMIT = 500;
  const searchSeqRef = useRef(0);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const seq = ++searchSeqRef.current;
    if (trimmed.length === 0) {
      setSearchState({
        forQuery: "",
        rows: [],
        capped: false,
        loading: false,
        error: null
      });
      return;
    }
    setSearchState((prev) => ({
      ...prev,
      loading: true,
      error: null
    }));
    const timer = setTimeout(() => {
      void (async () => {
        const result: Result<Res<"library:search">, PwrSnapError> = await dispatch(
          "library:search",
          { query: trimmed, limit: SEARCH_LIMIT }
        );
        if (searchSeqRef.current !== seq) return;
        if (!result.ok) {
          setSearchState({
            forQuery: trimmed,
            rows: [],
            capped: false,
            loading: false,
            error: result.error.message
          });
          return;
        }
        const rows: CaptureRecord[] = result.value.rows.map(
          (r: CaptureSearchResultRow) => r.record
        );
        setSearchState({
          forQuery: trimmed,
          rows,
          capped: rows.length >= SEARCH_LIMIT,
          loading: false,
          error: null
        });
      })();
    }, 150);
    return () => {
      clearTimeout(timer);
    };
  }, [searchQuery]);

  // Universe of records the current view operates on. Trash is a
  // top-level swap (not a per-app filter) so the per-app filter only
  // applies when viewing live captures. Search swaps the record source
  // but still composes with Today, Types, and Source App below, so the
  // chip row never describes a filter the grid ignored. Bus-side
  // `library:search` excludes soft-deleted rows (see captures-repo:503),
  // so search ∩ trash is empty by construction; the input is disabled in
  // trash to make that clear.
  const sourceAppState = includeFetchActive ? sourceAppRows[sourceAppFacetKey] : undefined;
  const familyFilterActive = familyFilterId !== null && !isTrashView;
  // The member list is re-read only when the family itself changes, so an
  // edit to a member leaves its row stale. Prefer the copy the Library
  // already keeps live (the paged window, or a retained opened record).
  const familyFilterRows = useMemo(() => {
    if (familyFilterMembers === null) return null;
    const live = new Map<string, CaptureRecord>();
    for (const record of records) live.set(record.id, record);
    for (const record of openedRecords) live.set(record.id, record);
    return familyFilterMembers
      .map((member) => live.get(member.id) ?? member)
      .filter((record) => record.deleted_at === null)
      .sort((a, b) => b.captured_at.localeCompare(a.captured_at));
  }, [familyFilterMembers, records, openedRecords]);
  const universeRecordsRaw = isTrashView
    ? trashRecords
    : familyFilterActive && familyFilterRows !== null
    ? familyFilterRows
    : isSearchActive
    ? searchState.rows
    : sourceAppState?.bundleKey === sourceAppBundleKey
    ? sourceAppState.rows
    : liveRecords;
  // Apply the Types filter (Images / Videos) to the universe before
  // the fixtureBacking wraps it. This way every downstream consumer
  // (grouped, visible, gridHasMore, etc.) sees a coherent filtered
  // view without each having to learn about the type filter.
  // Trash view bypasses the type filter — trash is its own mode.
  const universeRecords = useMemo(() => {
    if (isTrashView) return universeRecordsRaw;
    if (visibleTypes.images && visibleTypes.videos) return universeRecordsRaw;
    return universeRecordsRaw.filter((r) => {
      if (r.kind === "image") return visibleTypes.images;
      if (r.kind === "video") return visibleTypes.videos;
      return true;
    });
  }, [universeRecordsRaw, visibleTypes.images, visibleTypes.videos, isTrashView]);
  // `library:search` has no cursor — the bus surface caps at
  // SEARCH_LIMIT and the caller renders a "refine your search" hint
  // if hit. Loading the next page would mean re-running the query,
  // which doesn't compose with FTS5 rank ordering.
  // The include-mode source-app fetch drains its own cursor to
  // completion, so there is nothing left to page. Exclude mode rides
  // the normal live keyset window and keeps paginating.
  const gridHasMore =
    familyFilterActive || isSearchActive ? false : includeFetchActive ? false : hasMore;
  // Search never paginates (gridHasMore is false), so it must not drive
  // the grid's bottom "Loading more…" footer — that label would be a
  // lie (we're re-running a query, not fetching the next page). The
  // topbar count badge already shows "searching…" for search progress.
  const gridIsLoadingMore =
    familyFilterActive || isSearchActive
    ? false
    : includeFetchActive
      ? sourceAppState?.loading ?? false
      : isLoadingMore;

  // Project fixtures only fold into the grid when:
  //   • the Types filter has "Projects" on (UI control), AND
  //   • we're NOT in trash view (projects don't go to trash today), AND
  //   • we're NOT INCLUDING specific source apps (projects aren't FROM
  //     any app — surfacing them inside e.g. "Safari" would be
  //     incoherent). An EXCLUDE facet is the opposite case: "everything
  //     except Electron" plainly still contains the projects, so they
  //     stay.
  //
  // Note the deliberate asymmetry with the Images/Videos Types
  // filter below: those DO apply inside a source-app filter (a user
  // filtering to "Safari" can still narrow further to just images
  // from Safari). Projects can't compose that way because they have
  // no source-app dimension to begin with.
  const includeFacetActive = sourceAppFacet.mode === "include" && appFacetActive;
  const gridProjects = useMemo(
    () => {
      if (!visibleTypes.projects || isTrashView || includeFacetActive || familyFilterActive) {
        return [];
      }
      if (!isSearchActive) return sizzleProjects;
      return sizzleProjects.filter((project) =>
        sizzleProjectMatchesQuery(project, searchQuery)
      );
    },
    [
      visibleTypes.projects,
      isTrashView,
      includeFacetActive,
      isSearchActive,
      sizzleProjects,
      searchQuery,
      familyFilterActive
    ]
  );
  const fixtureBacking = useMemo(
    () => new FixtureBackedRecords(universeRecords, gridProjects),
    // todayDateStr drives the day-bucket inside FixtureBackedRecords;
    // including it forces a rebuild when the local date crosses so the
    // grid's day-hdrs ("Today" / "Yesterday") update without a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [universeRecords, gridProjects, todayDateStr]
  );
  const fixtureCaptures = useMemo(() => fixtureBacking.fixtures(), [fixtureBacking]);
  const projectCoverIds = useMemo(
    () =>
      Array.from(
        new Set(
          gridProjects
            .map(resolveSizzleProjectCoverCaptureId)
            .filter((id): id is string => id !== null)
        )
      ),
    [gridProjects]
  );
  const projectCoverIdsKey = projectCoverIds.join(",");
  const [projectCoverRecordsById, setProjectCoverRecordsById] = useState<
    Map<string, CaptureRecord>
  >(new Map());
  useEffect(() => {
    if (projectCoverIds.length === 0) {
      setProjectCoverRecordsById((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    const wanted = new Set(projectCoverIds);
    setProjectCoverRecordsById((prev) => {
      let changed = false;
      const next = new Map<string, CaptureRecord>();
      for (const [id, record] of prev) {
        if (wanted.has(id)) next.set(id, record);
        else changed = true;
      }
      return changed ? next : prev;
    });
    const missing = projectCoverIds.filter((id) => !projectCoverRecordsById.has(id));
    if (missing.length === 0) return;
    let active = true;
    void dispatch("library:listByIds", { ids: missing }).then((result) => {
      if (!active || !result.ok) return;
      setProjectCoverRecordsById((prev) => {
        const next = new Map(prev);
        for (const record of result.value.rows) next.set(record.id, record);
        return next;
      });
    });
    return () => {
      active = false;
    };
    // projectCoverIdsKey is the membership fingerprint. The map is
    // intentionally not a dependency; including it would refetch on
    // every hydration write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectCoverIdsKey]);

  // Compose scope and source-app facets over every row source, including
  // FTS search. Thus "Today ∧ Activity Monitor ∧ ¬Electron" is
  // expressible and its chips always describe the visible grid.
  //
  // The app predicate runs here for BOTH modes. For include mode it's
  // redundant with the server fetch above (belt and braces while the
  // cache warms / when an app has no `app_stats` bundle to fetch by);
  // for exclude mode it IS the filter. Project fixtures carry the
  // synthetic `_sizzle_` app key, which is in neither list, so they
  // pass an exclude facet untouched and are already dropped upstream
  // for an include facet.
  //
  // Trash bypasses the source-app facet for the same reason it
  // bypasses the Types facet above: Trash is a SCOPE (its own mode),
  // and the sidebar's facet rows describe the live library. It is also
  // load-bearing for safety — the trash banner count and the
  // irreversible `library:purgeAll` both operate on the full
  // `trashRecords` set, so letting a facet narrow the rows here would
  // show "1 item" while Empty Trash destroyed all of them.
  const visible = useMemo(() => {
    return filterFixturesByScopeAndSourceAppFacet(fixtureCaptures, activeFilter);
  }, [fixtureCaptures, activeFilter]);
  const searchResultCount = isSearchActive ? visible.length : 0;
  const grouped = useMemo(() => groupByDay(visible), [visible]);

  // Per-app counts come from the denormalized `app_stats` table via
  // useLibrary's head-page response — stable on first paint, doesn't
  // climb as keyset pages stream in. The app key is the lowercased
  // bundle id, so two stats rows that differ only in casing
  // (`com.hnc.Discord` / `com.hnc.discord`) fold into one group; we
  // aggregate after mapping.
  const appCounts = useMemo<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const stat of appStats) {
      const appId = mapBundleIdToAppId(stat.bundleId);
      counts[appId] = (counts[appId] ?? 0) + stat.count;
    }
    return counts;
  }, [appStats]);

  // Live capture count per kind, for the sidebar's Types rows. Comes
  // from the head-page response for the same reason `appCounts` does:
  // stable on first paint, and it does NOT climb as keyset pages stream
  // in — a client-side `records.filter(kind).length` would read "100"
  // on a 3.7k-capture library and grow while the user scrolled. A kind
  // with no live captures is absent from the payload, hence the `?? 0`.
  const kindCounts = useMemo<{ images: number; videos: number }>(() => {
    let images = 0;
    let videos = 0;
    for (const stat of kindStats) {
      if (stat.kind === "image") images += stat.count;
      else if (stat.kind === "video") videos += stat.count;
    }
    return { images, videos };
  }, [kindStats]);

  // Today as a HALF-OPEN interval of UTC instants, [start, end).
  // Derived here (renderer) and passed down to `library:counts` because
  // main must not re-derive the user's timezone.
  //
  // The end bound is not optional. The grid buckets by
  // `isSameLocalDay` — a closed day — so a start-only predicate would
  // make the bus count "today or later" and disagree with the day
  // header for any capture whose timestamp lands in the future (clock
  // skew, an imported bundle). `setDate(+1)` handles month/year rollover
  // and re-normalizes across a DST boundary.
  const todayBounds = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { startIso: start.toISOString(), endIso: end.toISOString() };
    // todayDateStr — see comment on `fixtureBacking` above. Recomputes
    // across midnight and time-zone changes without a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [todayDateStr]);

  // "Today" sidebar count. Served by `library:counts` rather than a tally
  // over `liveRecords`: the loaded keyset window is 100 rows deep on
  // first paint, so the old local count silently under-reported for
  // anyone who took more than a page's worth of captures in one day.
  // The local tally survives as the pre-response value so the badge
  // never flashes an empty state on mount.
  const todayCountState = useLibraryCount(
    useMemo(
      () => ({
        scope: "live" as const,
        capturedAtStart: todayBounds.startIso,
        capturedAtEnd: todayBounds.endIso
      }),
      [todayBounds]
    )
  );
  const loadedTodayCount = useMemo(() => {
    const now = new Date();
    let count = 0;
    for (const r of liveRecords) {
      if (isSameLocalDay(new Date(r.captured_at), now)) count += 1;
    }
    return count;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRecords, todayDateStr]);
  // Reels created today are cells in the Today grid and are counted by
  // its day header, so the badge has to include them or it contradicts
  // the view it opens. `library:counts` can't supply this — projects
  // aren't in the captures table.
  const todayProjectCount = useMemo(
    () => countProjectsCreatedToday(sizzleProjects, new Date()),
    // todayDateStr — recounts across midnight / time-zone changes, the
    // same trigger `loadedTodayCount` uses.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sizzleProjects, todayDateStr]
  );
  const todayCount = (todayCountState.total ?? loadedTodayCount) + todayProjectCount;

  // Every item the unfiltered grid renders. `totalLive` is the
  // captures-table total (app_stats), which is why it needs the reels
  // added: it is the denominator of the topbar's "N of M" whose
  // numerator already counts them, and it is the All Captures badge
  // that the three Types rows are supposed to sum to.
  const totalItems = totalLive + sizzleProjects.length;

  // Topbar count when the sidebar is narrowing. The facets are applied
  // client-side over a partially loaded keyset window, so the honest
  // number has to come from the bus — `visible.length` would report the
  // loaded page and climb as the user scrolled.
  const isDefaultFilter = isDefaultLibraryFilter(activeFilter);
  const filteredCountRequest = useMemo<LibraryCountsRequest | null>(() => {
    // Three cases already know their answer without a round-trip:
    // search reports its own match count, Trash has an exact total from
    // the head page, and the neutral filter is just `totalLive`.
    if (isSearchActive || isTrashView || isDefaultFilter) return null;
    return libraryCountsRequestFor(activeFilter, {
      facetBundleIds,
      todayStartIso: todayBounds.startIso,
      todayEndIso: todayBounds.endIso
    });
  }, [
    isSearchActive,
    isTrashView,
    isDefaultFilter,
    activeFilter,
    facetBundleIds,
    todayBounds
  ]);
  const filteredCountState = useLibraryCount(filteredCountRequest);
  // Projects come from the filtered fixture list rather than the bus:
  // they live outside the captures table, and the renderer holds every
  // one of them, so `visible` is EXACT for projects even though it is
  // only a window for captures. Counting them here also means the
  // projects/source-app asymmetry (see `gridProjects`) is honored once,
  // in the pipeline that already owns it.
  const visibleProjectCount = useMemo(
    () => visible.reduce((n, fixture) => (fixture.app === PROJECT_APP_KEY ? n + 1 : n), 0),
    [visible]
  );
  const filteredTotal =
    filteredCountState.total === null
      ? null
      : filteredCountState.total + visibleProjectCount;

  // Display name per app key. Like appCounts, derived from app_stats
  // so the sidebar is stable on first paint instead of filling in as
  // records stream. For each bundle id:
  //   1. OS-supplied source_app_name from the stats payload wins
  //      (so jp.naver.line.mac → "LINE", com.tinyspeck.slackmacgap →
  //      whatever name macOS reports). This is the primary path.
  //   2. Otherwise, derive a Title-Case label from the bundle id's
  //      tail segment (so com.pwrsnap.synth.air-table → "Air Table").
  //   3. Loaded records only fill gaps for legacy/missing stats names.
  // (The APP_INFO lookup is a vestigial first check that no longer
  // matches real captures — real keys are lowercased bundle ids, not
  // curated short ids — so step 1 effectively leads.)
  const appLabels = useMemo<Record<string, string>>(() => {
    const labels: Record<string, string> = {};
    const capturedStatLabels = new Set<string>();
    // Pass 1: derive from app_stats bundle ids alone (stable on load).
    for (const stat of appStats) {
      const appId = mapBundleIdToAppId(stat.bundleId);
      if (labels[appId] !== undefined) continue;
      const curated = APP_INFO[appId]?.name;
      if (curated !== undefined) {
        labels[appId] = curated;
      } else if (stat.sourceAppName !== null && stat.sourceAppName.length > 0) {
        labels[appId] = stat.sourceAppName;
        capturedStatLabels.add(appId);
      } else if (stat.bundleId !== null) {
        labels[appId] = appIdentifierDisplayLabel(stat.bundleId);
      } else {
        labels[appId] = "Unknown app";
      }
    }
    // Pass 2: fill with OS-supplied `source_app_name` only when the
    // stats payload did not already provide a captured name. Otherwise
    // labels can oscillate as different pages enter the loaded window.
    // Reads the raw live records (app key + name need no fixture
    // projection — see todayCount above).
    for (const r of liveRecords) {
      const appId = mapBundleIdToAppId(r.source_app_bundle_id);
      if (APP_INFO[appId]?.name !== undefined) continue; // curated already picked
      if (capturedStatLabels.has(appId)) continue;
      if (r.source_app_name === null || r.source_app_name.length === 0) continue;
      labels[appId] = r.source_app_name;
    }
    return labels;
  }, [appStats, liveRecords]);

  // appId → display name, with the same fallback chain the sidebar
  // rows use. Feeds the filter chips and the Reel timeline header so a
  // chip never renders a bare bundle id when a nicer label exists.
  const resolveAppLabel = useCallback(
    (appId: string): string =>
      appLabels[appId] ?? APP_INFO[appId]?.name ?? appId,
    [appLabels]
  );
  // The composed query, rendered as chips above the grid. This is the
  // affordance that makes multi-app / negative facets safe to ship —
  // without it "Today ∧ Videos ∧ ¬Electron" is invisible state. The
  // active search rides in the same row for the same reason: the search
  // box sits in the far top-right corner, so a query that hides
  // thousands of captures is easy to miss when your eye is on the grid.
  //
  // The chip tracks the LIVE input rather than `searchState.forQuery`
  // (which lags by the 150ms debounce) so the row never disagrees with
  // the text in the box.
  const filterChips = useMemo(
    () => describeChipRow(activeFilter, resolveAppLabel, searchQuery),
    [activeFilter, resolveAppLabel, searchQuery]
  );

  // Representative bundle id per app key — used by `<AppIcon>` to
  // resolve the full-color icon from the installed .app via the
  // `pwrsnap-app-icon://` protocol. The app key is the lowercased
  // bundle id, so each distinct app gets its own entry; when stats
  // rows differ only in casing we pick the highest-count
  // representative so the icon is most likely installed on the user's
  // machine. Bundle ids with no installed .app fall back to the
  // procedural two-letter initials glyph automatically.
  const appBundleIds = useMemo<Record<string, string>>(() => {
    const byApp = new Map<string, { bundleId: string; count: number }>();
    for (const stat of appStats) {
      if (stat.bundleId === null) continue;
      const appId = mapBundleIdToAppId(stat.bundleId);
      const current = byApp.get(appId);
      if (current === undefined || stat.count > current.count) {
        byApp.set(appId, { bundleId: stat.bundleId, count: stat.count });
      }
    }
    const out: Record<string, string> = {};
    for (const [appId, { bundleId }] of byApp) out[appId] = bundleId;
    return out;
  }, [appStats]);

  // Apps that should appear in the left rail: any app with ≥1 capture,
  // PLUS the currently-active filter (so a user who's filtered to
  // "Telegram" and just deleted their last Telegram capture doesn't
  // get teleported away from the empty filter). The list is open —
  // unknown apps (lowercased bundle ids that don't have a curated
  // glyph) appear here with their OS-supplied name and a procedural
  // initials icon. Sorted alphabetically by display name for stable
  // ordering across renders.
  const visibleApps = useMemo<Array<{ app: string; name: string; bundleId: string | undefined }>>(() => {
    const seen = new Set<string>();
    const out: Array<{ app: string; name: string; bundleId: string | undefined }> = [];
    for (const app of Object.keys(appCounts)) {
      if ((appCounts[app] ?? 0) === 0) continue;
      seen.add(app);
      out.push({
        app,
        name: appLabels[app] ?? "Unknown app",
        bundleId: appBundleIds[app]
      });
    }
    for (const appId of sourceAppFacet.appIds) {
      if (seen.has(appId)) continue;
      seen.add(appId);
      out.push({
        app: appId,
        name: appLabels[appId] ?? APP_INFO[appId]?.name ?? "Unknown app",
        bundleId: appBundleIds[appId]
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return out;
    // sourceAppFacetKey is the membership fingerprint for `appIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appCounts, appLabels, appBundleIds, sourceAppFacetKey]);

  // The CaptureRecord for the currently-selected id — passed to
  // <DetailRail> + <Stage> so they can render metadata + L/M/H copy
  // buttons in Focus + Reel modes (Phase C). Null = nothing selected.
  const selectedRecord: CaptureRecord | null = useMemo(() => {
    if (selectedRecordId === null) return null;
    const fallbackRecord =
      recordsForDisplay.find((r) => r.id === selectedRecordId) ?? null;
    return (
      universeRecords.find((r) => r.id === selectedRecordId) ??
      (fallbackRecord !== null && (isTrashView || fallbackRecord.deleted_at === null)
        ? fallbackRecord
        : null)
    );
  }, [isTrashView, recordsForDisplay, selectedRecordId, universeRecords]);

  // Active collapsed group (`set_id`) when the selected timeline item has 2+
  // live members. `activeSetMemberId` tracks which member is currently on the
  // Stage / in the inspector while `view.selectedRecordId` stays anchored to
  // the collapsed card on the main timeline.
  const showInfoTabs = useCallback(() => {
    setGridActiveTab("info");
    setRightActiveTab("info");
  }, []);
  const {
    selectedSetId,
    setActiveSetMemberId,
    captureSetMembersRef,
    activeSetMemberIdRef,
    activeGroupMembers,
    activeGroupMemberRecord,
    stageRecord,
    handleCartSavedAsGroup,
    runLatestTimelineJump
  } = useSelectedCaptureGroup(
    selectedRecord,
    recordsRef,
    viewRef,
    viewDispatch,
    showInfoTabs,
    refreshLibrary,
    retainOpenedRecord
  );

  // ── Video trim range: ONE source of truth for the whole window ──────
  //
  // The stage's timeline and the rail's export cards must agree on the
  // range at every instant. They can't if each reads its own copy: the
  // stage owns live local state, while the persisted `defaultRange`
  // only catches up a debounce + an IPC round-trip + an
  // `events:captures:changed` revalidation after the user releases a
  // handle. An export fired inside that window used to encode the OLD
  // range while the timeline showed the new one.
  //
  // So the hook is lifted here (Library renders BOTH <Stage> and
  // <DetailRail>) and the single `trim` object is threaded down. The
  // float-over already does this correctly with its own single hook
  // instance — see FloatOver.tsx.
  const selectedVideo =
    stageRecord !== null &&
    stageRecord.kind === "video" &&
    stageRecord.video !== null &&
    stageRecord.video !== undefined
      ? stageRecord.video
      : null;
  // Unconditional hook call (rules of hooks). `captureId: null` when
  // the selection isn't a video parks the hook: no persist timers, no
  // dispatches.
  const videoTrim = useVideoTrimRange({
    captureId: selectedVideo === null ? null : stageRecord!.id,
    durationSec: selectedVideo?.durationSec ?? 0,
    persistedRange: selectedVideo?.defaultRange ?? null,
    // The stage edits cuts, and an agent's cut (MCP or chat) arrives
    // here through `events:captures:changed`.
    persist: "edit",
    persistedSegments: selectedVideo?.segments ?? null
  });
  const videoTrimRangeRef = useRef(videoTrim.range);
  videoTrimRangeRef.current = videoTrim.range;
  const videoTrimSegmentsRef = useRef(videoTrim.exportSegments);
  videoTrimSegmentsRef.current = videoTrim.exportSegments;
  // Auto-collapse the grid right rail to its hover-pop activity bar when the
  // window is narrow, so the grid keeps its width (the cart/inspector becomes
  // "on mouse over only"). Focus/reel normally keep the rail at the user's
  // pin — those modes are *about* the selected capture, so its rail is the
  // point — but at a VERY narrow window even they collapse it, otherwise the
  // 360px rail + sidebar squeeze the Stage to near-nothing. The manual layout
  // toggle still wins whenever there's room.
  //
  // Reel sheds the rail one tier earlier than Focus. Its filmstrip eats
  // ~145px of height, so at 641–720 even a nav-less stage beside a pinned
  // 360px rail (~240px wide × 249px tall at the 480px minimum) cannot hold
  // the compact edit toolbar without it covering the ←/→ buttons or being
  // clipped. Reel sheds the nav before the rail — see `leftAutoCollapsed`.
  const railEffectivePinned =
    rightPinned &&
    !(
      (view.kind === "grid" && isToolbarNarrow) ||
      (view.kind === "reel" && isLayoutSmall) ||
      isWindowVeryNarrow
    );
  // The left filter nav yields to its 36px spine (hover still peeks it)
  // when keeping it pinned would starve the mode's content. Layout-only,
  // like `railEffectivePinned`: `leftPinned` keeps the user's intent and
  // the nav returns as soon as the window widens.
  //   • Reel at ≤1024 — the stage + rail are the point. With both pinned
  //     the stage is `width − 582px`: 220px at an 800px window, where the
  //     floating edit toolbar wrapped to 196×330 and was clipped out of a
  //     249px-tall stage.
  //   • Grid at ≤640 — a 480px window left a 220px pane, and the floating
  //     copy palette's six video cards need ~330px across. No reflow of
  //     the palette fits that pane: wrapped to one column it measured
  //     583px tall in a 394px pane.
  //   • Focus already hides the nav outright (CSS keyed on data-mode).
  const leftAutoCollapsed =
    (view.kind === "reel" && isLayoutNarrow) ||
    (view.kind === "grid" && isLayoutVeryNarrow);
  const leftEffectivePinned = leftPinned && !leftAutoCollapsed;
  // A peek means nothing once the nav is pinned again, and the aside's
  // mouseleave only hides an UNpinned nav — so a peek opened while
  // auto-collapsed survived the widen and re-opened, unhovered, over the
  // content on the next narrow. Drop it whenever the nav re-pins.
  useEffect(() => {
    if (leftEffectivePinned) setLeftRevealed(false);
  }, [leftEffectivePinned]);
  // The spine's "Show sidebar" can be pressed from the keyboard, and a
  // peek otherwise closes only on mouseleave. Close it when focus leaves
  // the spine + panel for good — unless the pointer is still over them,
  // where mouseleave remains the authority. (Tracked from the same
  // enter/leave handlers rather than `:hover`, which jsdom mis-reports.)
  const leftPointerOverRef = useRef(false);
  const hideLeftOnFocusExit = useCallback(
    (event: React.FocusEvent<HTMLElement>): void => {
      if (leftEffectivePinned || leftPointerOverRef.current) return;
      const next = event.relatedTarget;
      if (next instanceof Element && next.closest(".psl__left, .psl__left-spine") !== null) return;
      hideLeft();
    },
    [leftEffectivePinned, hideLeft]
  );
  // Grid rail occupancy is independent of selection so clicking a tile
  // cannot reflow the virtualized grid under the cursor. Use the user's
  // pin intent (`rightPinned`), not `railEffectivePinned`. The latter is
  // only the 360px-vs-38px decision: at ≤1024px a pinned Grid still
  // occupies the collapsed hover-pop spine. Treating that collapse as
  // "unpinned" omitted the inspector entirely and skipped default-select.
  // Unpinned + empty cart: column stays at 0. Copy actions live on the
  // floating grid palette instead.
  const gridRailOccupiesColumn =
    view.kind === "grid" && (rightPinned || !cartIsEmpty);
  // The right rail is "showing" whenever it occupies the column: always
  // in focus/reel, and in Grid only when occupancy (above) says so.
  // Drives the data-right column-width attribute (undefined until
  // settings hydrate so it doesn't paint at the wrong width on cold start).
  const railShowing = view.kind !== "grid" || gridRailOccupiesColumn;
  // Compact L/M/H (or video export) overlay — when Grid has a selection
  // AND the inspector footer is not in the 360px pinned column. Narrow
  // pinned Grid still gets the palette because the collapsed spine hides
  // the footer.
  const showGridCopyPalette =
    view.kind === "grid" && selectedRecord !== null && !railEffectivePinned;
  const railDataRight = !settingsHydrated
    ? undefined
    : railShowing
      ? railEffectivePinned
        ? "pinned"
        : "collapsed"
      : undefined;

  // Records that match the current active filter, mapped from the
  // (already-filtered) `visible` fixture list. Drives ←/→ navigation
  // in Focus + Reel — both modes cycle through this set with wrap-
  // around at the edges.
  const visibleRecords: CaptureRecord[] = useMemo(() => {
    const out: CaptureRecord[] = [];
    for (const c of visible) {
      const r = fixtureBacking.recordFor(c.id);
      if (r !== null) out.push(r);
    }
    return out;
  }, [visible, fixtureBacking]);
  const visibleRecordsRef = useRef(visibleRecords);
  visibleRecordsRef.current = visibleRecords;

  // Keep pagination alive when a client-side facet filters the loaded
  // keyset window down to nothing. Types and EXCLUDE source-app facets
  // are local over the normal live keyset; the grid's usual load-more
  // trigger is its virtualized near-tail effect, which cannot fire with
  // zero rendered rows. The pre-facet scope count deliberately gates
  // the drain: "Today ∧ not Electron" must not walk every historical
  // page when this page simply has no Today captures.
  // Trash shares this keyset. When all loaded rows are live, only its
  // authoritative count can tell us that there are older rows to restore.
  const captureTypeFacetActive =
    (visibleTypes.images || visibleTypes.videos) &&
    (!visibleTypes.images || !visibleTypes.videos);
  const excludeFacetActive =
    !isTrashView && !isSearchActive && sourceAppFacet.mode === "exclude" && appFacetActive;
  const drainCandidateCount = useMemo(() => {
    if (isTrashView) return trashTotal;
    if (isSearchActive) return 0;
    if (!isTodayView) return universeRecordsRaw.length;
    const now = new Date();
    let count = 0;
    for (const record of universeRecordsRaw) {
      if (isSameLocalDay(new Date(record.captured_at), now)) count += 1;
    }
    return count;
    // todayDateStr keeps this calculation aligned with the fixture's
    // day buckets across midnight and time-zone changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTrashView, trashTotal, isSearchActive, isTodayView, universeRecordsRaw, todayDateStr]);
  const matchesDrain = useCallback((record: CaptureRecord) => {
    if (isTrashView) return record.deleted_at !== null;
    if (record.deleted_at !== null) return false;
    if (record.kind === "image" ? !visibleTypes.images : !visibleTypes.videos) return false;
    if (isTodayView && !isSameLocalDay(new Date(record.captured_at), new Date())) return false;
    return sourceAppMatches(sourceAppFacet, mapBundleIdToAppId(record.source_app_bundle_id));
  }, [isTrashView, isTodayView, visibleTypes, sourceAppFacet]);
  useFilterDrain({
    matches: matchesDrain,
    active: isTrashView || captureTypeFacetActive || excludeFacetActive,
    hasMore: gridHasMore,
    isLoadingMore: gridIsLoadingMore,
    // Count every rendered fixture. A matching Project provides the grid
    // tail that can request the next normal page, so it must stop this
    // empty-grid-only drain just like a matching capture does.
    visibleCount: visible.length,
    candidateCount: drainCandidateCount,
    loadedCount: records.length,
    loadMore
  });

  // Index of the selected record in the visible-records list. Drives
  // the position counter ("idx / total") and the prev/next neighbors.
  const selectedIdx = useMemo(() => {
    if (selectedRecordId === null) return -1;
    return visibleRecords.findIndex((r) => r.id === selectedRecordId);
  }, [visibleRecords, selectedRecordId]);

  // Previous/next record ids for ←/→ navigation, with wrap-around.
  // Both are null when the visible set has 0 or 1 records (no
  // navigation possible).
  const prevRecordId = useMemo(() => {
    if (visibleRecords.length <= 1 || selectedIdx < 0) return null;
    const i = (selectedIdx - 1 + visibleRecords.length) % visibleRecords.length;
    return visibleRecords[i]?.id ?? null;
  }, [visibleRecords, selectedIdx]);
  const nextRecordId = useMemo(() => {
    if (visibleRecords.length <= 1 || selectedIdx < 0) return null;
    const i = (selectedIdx + 1) % visibleRecords.length;
    return visibleRecords[i]?.id ?? null;
  }, [visibleRecords, selectedIdx]);

  // Title-bar position counter for Focus / Reel ("2 / 3 · star map").
  //
  // `total` is ALWAYS `visibleRecords.length` — the very array
  // `prevRecordId` / `nextRecordId` index and wrap around. Anything
  // else eventually disagrees with what ←/→ actually do: the old
  // `totalLive` read "1 / 3635" while → wrapped after the 3 search
  // hits, and it lies for an UNFILTERED library too, where the keyset
  // has only fetched its first 100-row page (→ would wrap at 100 under
  // a counter promising 3638).
  //
  // `partial` renders that shortfall as a "+" instead of hiding it:
  // rows the arrows cannot reach yet because the search capped or the
  // keyset cursor hasn't drained. Trash rides the same keyset snapshot
  // (`library:list` with includeDeleted, partitioned client-side), so
  // `gridHasMore` is the right signal there too.
  //
  // `query` is `searchState.forQuery` — the query the ROWS came from —
  // never the live `searchQuery`. Editing the search box while Focus is
  // open keeps the previous rows mounted for the 150ms debounce plus
  // the IPC round-trip (the search effect sets `loading` but does not
  // clear `rows`), so labelling the count with the live text would read
  // "2 / 3 · star maps" while the 3 still belongs to "star map".
  const stagePos = useMemo(() => {
    if ((view.kind !== "focus" && view.kind !== "reel") || selectedIdx < 0) return null;
    const partial = isSearchActive ? searchState.capped : gridHasMore;
    const query = isSearchActive ? searchState.forQuery : "";
    return { idx: selectedIdx + 1, total: visibleRecords.length, partial, query };
  }, [
    view.kind,
    selectedIdx,
    isSearchActive,
    searchState.capped,
    searchState.forQuery,
    gridHasMore,
    visibleRecords.length
  ]);

  // Lifted tool state — Phase 3.2: Library owns the single
  // `useEditorToolState` instance so the chromeless Editor (inside
  // <Stage>) and the floating <EditToolbar> share ONE hook. Pre-lift,
  // each component instantiated its own copy: EditToolbar's hook
  // owned the popover (where style picks landed), Editor's hook owned
  // the persistOverlay style reads, and the two never crossed — so
  // picking "red" in the popover never made the arrow red. Lifting
  // here flows the hook into both surfaces via Stage props.
  //
  // The hook depends on `captureId` to disarm the bag slot on capture
  // switches. Use the selected record id, sentinel-guarded so the hook
  // is stable when nothing is selected (grid mode).
  const liftedToolState = useEditorToolState({
    captureId: stageRecord?.id ?? "__library_no_capture__"
  });
  const tool = liftedToolState.activeTool;
  const setTool = liftedToolState.setActiveTool;
  // Resets to "pointer" on every mode change so a user who pressed S
  // in Focus doesn't accidentally drag-shape on a filmstrip click
  // after Esc → Reel (julik concern #3, plan resolved decision:
  // option A — predictable beats clever).
  useEffect(() => {
    setTool("pointer");
  }, [view.kind, setTool]);
  // Lifted blur-style state — same shape as `tool`. Persists across
  // mode changes (Focus ↔ Reel) and across capture navigations so
  // the user doesn't have to re-pick their style every time. Doesn't
  // reset on view.kind change like `tool` does, because style is a
  // preference, not a transient drawing-tool selection.
  const [blurStyle, setBlurStyle] = useState<BlurStyle>(DEFAULT_BLUR_STYLE);

  // Layers panel wiring. Library owns the MIRROR of the editor's canvas
  // selection plus the editor-published LayersPanelApi, so the
  // DetailRail's Layers tab (a sibling of the chromeless Editor) can
  // highlight rows and drive layer ops. The editor remains the single
  // source of truth for selection — this mirror is read-only here and
  // is never fed back into the Editor.
  const [selectedLayerIds, setSelectedLayerIds] = useState<readonly string[]>(
    []
  );
  const [layersApi, setLayersApi] = useState<LayersPanelApi | null>(null);
  // Drop the mirrored selection when the active capture or the view
  // mode changes, so a stale id from a prior capture can't highlight a
  // row in the new one. (The editor clears its own selection on
  // unmount; this keeps Library's mirror in step before it remounts.)
  useEffect(() => {
    setSelectedLayerIds([]);
  }, [selectedRecordId, view.kind]);

  // Ref to the scrollable grid container. Used by:
  //   • Cell click handler — captures scrollTop into the OPEN_FOCUS
  //     returnAnchor so the cell-pulse effect can find which cell
  //     to highlight on Focus → Grid return.
  //   • Stack-semantics restore on Focus → Grid (see
  //     `gridReturnScrollTopRef` below).
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  // Pinch-to-zoom on the grid: each discrete snap steps the sticky zoom
  // level. The grid-wrap is display:none in focus/reel mode, so these
  // listeners are dormant there and the editor's own pinch-zoom (its
  // window-level handlers) takes over without conflict.
  useGridPinchZoom(gridScrollRef, stepGridZoomBy);
  // Saved scrollTop captured the moment Focus opens. Restored on
  // Focus → Grid via the useLayoutEffect below.
  //
  // Why this can't ride on the browser's `display: none` preservation:
  // Chromium *does* normally restore scrollTop when an element
  // un-display:none's, BUT only if the element's scrollHeight is
  // still ≥ the saved scrollTop at restore time. Our virtualizer's
  // total height is computed from `flatRows.length × estimateSize`,
  // and during the focus-open round-trip several state changes (the
  // ResizeObserver firing on display:none with width=0, the
  // virtualizer's measureElement readings on now-hidden rows, the
  // measure-cache reset that some code paths trigger) can transiently
  // shrink the reported scrollHeight to a value below the saved
  // scrollTop. The browser then clamps scrollTop to 0 and there's no
  // signal we can listen for after the fact. Saving + restoring
  // explicitly is robust to all of those quirks: we own the value, we
  // know exactly when to put it back, and we don't depend on
  // virtualizer-internal timing.
  const gridReturnScrollTopRef = useRef<number>(0);
  // One string identity for the whole composed filter (scope + types +
  // app facet). Any change to any facet is a new query, so the grid
  // scroll resets to the top and the FILTER_CHANGED effect below
  // re-evaluates the selection — same contract as before the split,
  // just over three axes instead of one union.
  const activeFilterKey = libraryFilterKey(activeFilter);
  useLayoutEffect(() => {
    gridReturnScrollTopRef.current = 0;
    const el = gridScrollRef.current;
    if (el === null) return;
    el.scrollTop = 0;
  }, [activeFilterKey]);

  /** Single entry point for every user filter gesture (sidebar rows,
   *  hover `only` pills, chip ×, Clear). Identity-stable actions are a
   *  no-op — the reducer returns the same object and we skip the
   *  scroll reset entirely. */
  function applyFilterAction(action: LibraryFilterAction): void {
    const next = libraryFilterReducer(activeFilterRef.current, action);
    if (next === activeFilterRef.current) return;
    gridReturnScrollTopRef.current = 0;
    viewDispatch({ type: "RESET_FOCUS_RETURN_SCROLL" }, { history: "replace" });
    const el = gridScrollRef.current;
    if (el !== null) el.scrollTop = 0;
    activeFilterRef.current = next;
    setActiveFilter(next);
  }

  /** Chip × handler. Search is not part of `LibraryFilterState` (see
   *  `ChipClearAction`), so the one non-facet chip is peeled off here
   *  rather than faked as a reducer action. */
  function applyChipClear(action: ChipClearAction): void {
    if (action.type === "CLEAR_SEARCH") {
      setSearchQuery("");
      return;
    }
    applyFilterAction(action);
  }

  /** The chip row's "Clear". It clears everything the row is showing —
   *  including the search. Clearing only the facets while leaving the
   *  query in place was the old behavior and it read as a broken
   *  button: the chips vanished, the grid stayed narrowed. */
  function clearChipRow(): void {
    applyFilterAction({ type: "CLEAR_ALL" });
    setSearchQuery("");
    setFamilyFilterId(null);
  }

  /** Map a click event's modifier keys onto the facet gesture model.
   *  ⌘ on macOS / Ctrl elsewhere = multi-select; ⌥ = exclude. ⌥ wins
   *  when both are held (exclude is the more specific intent). */
  function facetModifier(e: { altKey: boolean; metaKey: boolean; ctrlKey: boolean }): FacetModifier {
    if (e.altKey) return "alt";
    if (e.metaKey || e.ctrlKey) return "meta";
    return "none";
  }

  // Scroll probe — Phase 5 of the perf plan. Subscribes to the
  // main-side trigger and runs a RAF dropped-frame counter while
  // programmatically scrolling the grid container at fixed velocity.
  // Result posts back via perfMark; the seeder's runScrollProbes
  // awaits it on the perfMark channel and writes a JSONL row.
  //
  // Idempotent: a probe arriving while another is already running
  // posts back an `already_running` error rather than starting a
  // second loop.
  const scrollProbeRunningRef = useRef(false);
  useEffect(() => {
    return subscribe(EVENT_CHANNELS.perfScrollProbeRequest, (rawPayload) => {
      const payload = rawPayload as ScrollProbeRequest;
      if (scrollProbeRunningRef.current) {
        perfMark({ kind: "perf:scrollProbe:error", reason: "already_running" });
        return;
      }
      const el = gridScrollRef.current;
      if (el === null) {
        perfMark({ kind: "perf:scrollProbe:error", reason: "no_scroll_container" });
        return;
      }
      scrollProbeRunningRef.current = true;
      const start = performance.now();
      const deadline = start + payload.durationMs;
      const startScrollTop = el.scrollTop;
      const frameDeltas: number[] = [];
      // 60Hz target frame budget = 1000/60 ≈ 16.67ms. Treat anything
      // longer than 1.5× that as a dropped frame.
      const dropThresholdMs = 1.5 * (1000 / 60);
      let lastTs = start;
      let droppedFrames = 0;

      const tick = (now: number): void => {
        const delta = now - lastTs;
        lastTs = now;
        // Skip the first delta — it's measured from probe-start to
        // the first RAF callback, which is uninformative.
        if (frameDeltas.length > 0 || now > start + 16) {
          frameDeltas.push(delta);
          if (delta > dropThresholdMs) droppedFrames += 1;
        } else {
          frameDeltas.push(delta);
        }

        // Advance the scroll position. When we hit the bottom, snap
        // back to start so the probe keeps measuring scroll-driven
        // layout work for the full duration.
        const next = el.scrollTop + payload.pxPerFrame;
        const max = el.scrollHeight - el.clientHeight;
        el.scrollTop = next > max ? startScrollTop : next;

        if (now < deadline) {
          window.requestAnimationFrame(tick);
        } else {
          scrollProbeRunningRef.current = false;
          // Drop the warm-up frame for stats (its delta is the
          // probe-start → first-RAF gap, not a real frame interval).
          const stats = frameDeltas.slice(1);
          stats.sort((a, b) => a - b);
          const p95 = stats.length === 0
            ? 0
            : (stats[Math.min(stats.length - 1, Math.floor(0.95 * stats.length))] ?? 0);
          perfMark({
            kind: "perf:scrollProbe:result",
            durationMs: now - start,
            frames: stats.length,
            droppedFrames,
            droppedPct: stats.length === 0 ? 0 : droppedFrames / stats.length,
            p95FrameMs: p95
          });
        }
      };
      window.requestAnimationFrame(tick);
    });
  }, []);

  // Reel filmstrip scroll preservation (plan D.2 + D.4). The
  // filmstrip is rendered inside Stage's `aboveStageSlot`, which
  // mounts/unmounts as the user toggles Reel ↔ Grid (Stage is
  // gated by `view.kind === "reel"` at the JSX level). Native
  // scrollLeft therefore does NOT persist across mode flips the
  // way the grid's scrollTop does (grid is kept mounted under
  // display:none). We mirror the value into a ref on every scroll
  // and restore it on Reel re-entry.
  //
  // Two refs:
  //   • reelScrollerRef — live element handle, set when the
  //     `.psl__reel` div mounts. null while not in Reel mode.
  //   • reelScrollLeftRef — persistent saved value across mounts.
  const reelScrollerRef = useRef<HTMLDivElement | null>(null);
  const reelScrollLeftRef = useRef<number>(0);

  // Restore filmstrip scrollLeft when Reel mounts. Layout effect
  // (not regular effect) so the restore lands before the browser
  // paints — no visual flash of the filmstrip scrolled to 0.
  useLayoutEffect(() => {
    if (view.kind !== "reel") return;
    const el = reelScrollerRef.current;
    if (el === null) return;
    el.scrollLeft = reelScrollLeftRef.current;
  }, [view.kind]);

  // Mirror scrollLeft into the ref so it survives Reel unmount.
  // Also dispatches `loadMore` when the user scrolls within
  // REEL_LOADMORE_THRESHOLD_PX of the right edge — without this,
  // the filmstrip stops at whatever keyset page boundary has been
  // loaded (~800 captures with default 100/page × 8 fetches), and
  // the reel appears truncated to that horizon. Mirrors the grid
  // virtualizer's loadMore-on-near-tail trigger.
  //
  // Passive listener — we never preventDefault, so passive avoids
  // the per-frame compositor warning.
  useEffect(() => {
    if (view.kind !== "reel") return;
    const el = reelScrollerRef.current;
    if (el === null) return;
    const onScroll = (): void => {
      reelScrollLeftRef.current = el.scrollLeft;
      if (!hasMore || isLoadingMore) return;
      const remaining = el.scrollWidth - (el.scrollLeft + el.clientWidth);
      if (remaining < REEL_LOADMORE_THRESHOLD_PX) {
        void loadMore();
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [view.kind, hasMore, isLoadingMore, loadMore]);

  // Initial reel mount: if the filmstrip's content fits within the
  // viewport (so there's no scroll to trigger loadMore), but more
  // pages exist, fetch them up-front. Also re-checks after each
  // page lands so a fast loader walks all the way to the dataset
  // tail (or the user toggles away). Without this, a small initial
  // viewport on a large dataset never triggers the scroll path.
  useEffect(() => {
    if (view.kind !== "reel") return;
    const el = reelScrollerRef.current;
    if (el === null) return;
    if (!hasMore || isLoadingMore) return;
    if (el.scrollWidth <= el.clientWidth + REEL_LOADMORE_THRESHOLD_PX) {
      void loadMore();
    }
  }, [view.kind, hasMore, isLoadingMore, loadMore, records.length]);

  // D.4 — pull the selected frame into view whenever:
  //   • Reel mounts (Grid → Reel toggle, with a selection inherited
  //     from Grid or fallback'd by the reducer)
  //   • selection changes within Reel (←/→ keyboard nav, or click
  //     on an offscreen frame)
  //
  // `inline: "nearest"` only scrolls if the frame is genuinely out
  // of view. If the layout-effect's scrollLeft restore already put
  // the selected frame on-screen, this is a no-op — the two
  // effects cooperate cleanly without a skip-flag.
  //
  // Layout effect (not regular effect) so the scroll lands before
  // the browser paints — otherwise the filmstrip flashes at the
  // restored scrollLeft for one frame before snapping to bring
  // the selection in.
  //
  // Note: `data-frame-id` carries the CaptureRecord's UUID (the
  // same identity in `view.selectedRecordId`). An earlier version
  // used the fixture's numeric sequence id and the selector never
  // matched — the scrollIntoView silently no-op'd on every nav.
  const reelSelectedId = view.kind === "reel" ? view.selectedRecordId : null;
  useLayoutEffect(() => {
    if (view.kind !== "reel" || reelSelectedId === null) return;
    const scroller = reelScrollerRef.current;
    if (scroller === null) return;
    const frame = scroller.querySelector<HTMLElement>(
      `[data-frame-id="${reelSelectedId}"]`
    );
    frame?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [view.kind, reelSelectedId]);

  // Tab onto a frame does not select it, so the effect above never
  // runs, and Chromium will not scroll the filmstrip for it either:
  // it scrolls a horizontal scroller to a focused child only when the
  // child is entirely out of view (measured on Chromium 151). A frame
  // already partly in view stays put when focused, even with 2px
  // showing. So Tab onto the frame cut off at the filmstrip's right
  // edge left it and its focus ring about two-thirds hidden.
  // Keyboard focus only: a mouse press focuses the frame too, and
  // scrolling it out from under the pointer before mouseup would
  // move the click onto its neighbour.
  const revealKeyboardFocusedFrame = useCallback(
    (event: FocusEvent<HTMLButtonElement>): void => {
      const frame = event.currentTarget;
      let keyboard = false;
      try {
        keyboard = frame.matches(":focus-visible");
      } catch {
        // A selector engine without :focus-visible (jsdom). Leave the
        // scroll position alone rather than guess the modality.
      }
      if (keyboard) frame.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
    []
  );

  // Stale-selection fallback: when the live list no longer contains
  // the selected record (e.g. a soft-delete races an open Focus),
  // bail to grid via the reducer's FILTER_CHANGED action.
  useEffect(() => {
    if (selectedRecordId === null) return;
    if (selectedRecord !== null) return;
    viewDispatch(
      { type: "FILTER_CHANGED", visibleIds: universeRecords.map((r) => r.id) },
      { history: "replace" }
    );
  }, [selectedRecordId, selectedRecord, universeRecords, viewDispatch]);

  // External "open this capture in Focus" trigger. Fired by main when
  // the float-over toast's Edit button (or any future entry point)
  // calls `library:openInLibrary` — main brings the window forward
  // and broadcasts the captureId; we navigate.
  //
  // Two-stage effect so an event that lands BEFORE useLibrary has
  // fetched that capture still resolves cleanly:
  //   1. Subscribe handler stashes the captureId and the pre-open
  //      Library location for titlebar Back, resets activeFilter to
  //      "all", and asks `library:byId` for the row as a fallback.
  //   2. A separate effect watches for that captureId to appear in
  //      the live-record universe, then opens Focus once.
  const [pendingOpen, setPendingOpen] = useState<PendingOpenCapture | null>(null);
  useEffect(() => {
    return subscribe(EVENT_CHANNELS.libraryOpenCapture, (payload) => {
      if (typeof payload !== "object" || payload === null) return;
      const id = (payload as { captureId?: unknown }).captureId;
      if (typeof id !== "string") return;
      const allFilter: LibraryFilterState = initialLibraryFilter;
      const knownRecord =
        recordsRef.current.find((record) => record.id === id) ??
        openedRecordsRef.current.find((record) => record.id === id) ??
        null;
      if (knownRecord !== null && knownRecord.deleted_at === null) {
        ensureRecordTypeVisible(knownRecord);
      }
      setPendingOpen({
        captureId: id,
        from: currentHistoryLocation(),
        scrollTop: gridScrollRef.current?.scrollTop ?? 0
      });
      activeFilterRef.current = allFilter;
      searchQueryRef.current = "";
      setActiveFilter(allFilter);
      setSearchQuery("");
      void (async () => {
        const result: Result<Res<"library:byId">, PwrSnapError> = await dispatch(
          "library:byId",
          { id }
        );
        if (!result.ok || result.value === null || result.value.deleted_at !== null) return;
        const record = result.value;
        ensureRecordTypeVisible(record);
        retainOpenedRecord(record);
      })();
    });
  }, [currentHistoryLocation, ensureRecordTypeVisible, retainOpenedRecord]);
  useEffect(() => {
    if (pendingOpen === null) return;
    let record = liveRecords.find((r) => r.id === pendingOpen.captureId);
    let memberToFocus: string | null = null;
    if (record === undefined) {
      const opened = openedRecords.find((r) => r.id === pendingOpen.captureId);
      if (opened?.set_id != null) {
        const rep = liveRecords.find((r) => r.set_id === opened.set_id);
        if (rep !== undefined) {
          record = rep;
          memberToFocus = opened.id;
        }
      }
    }
    // Wait until the record lands in the live list or the byId
    // fallback above has supplemented the list.
    if (record === undefined) return;
    setPendingOpen(null);
    if (memberToFocus !== null) {
      setActiveSetMemberId(memberToFocus);
    }
    const nextView: LibraryView = {
      kind: "focus",
      selectedRecordId: record.id,
      returnAnchor: {
        scrollTop: pendingOpen.scrollTop,
        cellId: record.id
      }
    };
    const target: LibraryHistoryLocation = {
      view: nextView,
      activeFilter: initialLibraryFilter,
      searchQuery: ""
    };
    if (!sameHistoryLocation(pendingOpen.from, target)) {
      setNavHistory((prev) => ({
        back: appendHistoryLocation(prev.back, pendingOpen.from),
        forward: []
      }));
    }
    gridReturnScrollTopRef.current = pendingOpen.scrollTop;
    viewRef.current = nextView;
    setView(nextView);
  }, [liveRecords, openedRecords, pendingOpen]);

  // Filter-change-while-Focus bail: when the active filter changes and the
  // current selection is no longer in the visible set, the reducer
  // closes Focus and lands the user back in Grid (resolved decision
  // from the plan — filter is a query, query changed, show new
  // result set in Grid form).
  const prevActiveFilterKeyRef = useRef(activeFilterKey);
  useEffect(() => {
    const resetReturnScroll = prevActiveFilterKeyRef.current !== activeFilterKey;
    prevActiveFilterKeyRef.current = activeFilterKey;
    viewDispatch(
      {
        type: "FILTER_CHANGED",
        visibleIds: visibleRecords.map((r) => r.id),
        resetReturnScroll
      },
      { history: "replace" }
    );
  }, [activeFilterKey, visibleRecords, viewDispatch]);

  // Pinned Grid with no selection: select the first visible capture so
  // the inspector column is occupied before the user scrolls. A later
  // click then updates the rail in place instead of opening it and
  // reflowing the virtualized grid under the cursor. Unpinned Grid is
  // left alone — the floating copy palette covers that path.
  const firstVisibleRecordId = visibleRecords[0]?.id ?? null;
  useEffect(() => {
    const nextId = resolveDefaultPinnedGridSelection({
      kind: view.kind,
      selectedRecordId: view.selectedRecordId,
      railPinned: rightPinned,
      settingsHydrated,
      firstVisibleId: firstVisibleRecordId
    });
    if (nextId === null) return;
    viewDispatch({ type: "SELECT_IN_GRID", recordId: nextId }, { history: "replace" });
  }, [
    view.kind,
    view.selectedRecordId,
    rightPinned,
    settingsHydrated,
    firstVisibleRecordId,
    viewDispatch
  ]);

  // Window keydown handler — Esc closes Focus, ←/→ navigate between
  // captures in Focus + Reel. Single listener for the lifetime of
  // Library mount; reads current state via refs so no stale-closure
  // bug after mode flips (julik concern #4a). Editor's own keydown
  // handler runs first for canvas-level concerns (V/A/S/H/T/B tool
  // hotkeys, Esc-to-cancel-draft).
  const prevRecordIdRef = useRef(prevRecordId);
  const nextRecordIdRef = useRef(nextRecordId);
  const stageRecordRef = useRef(stageRecord);
  stageRecordRef.current = stageRecord;
  // Day-grouped visible record ids + cells-per-row, read by the grid
  // arrow-key navigation in the keydown handler (refs so the single
  // listener never goes stale). The day grouping is what makes ↑/↓
  // navigate the real visual grid (each day is its own sub-grid) instead
  // of blindly stepping by cellsPerRow. cellsPerRow is owned by
  // VirtualizedGrid (it measures the container) and mirrored here.
  const dayIdGroupsRef = useRef<string[][]>([]);
  const cellsPerRowRef = useRef<number>(4);
  // Imperative scroll handle published by VirtualizedGrid (it owns the
  // virtualizer). Lets "jump to a cart item" bring an off-screen cell
  // into view. `cartJumpTargetRef` holds a pending jump until the cell
  // exists (after a filter drop / re-fetch).
  const gridScrollApiRef = useRef<GridScrollApi | null>(null);
  const cartJumpTargetRef = useRef<string | null>(null);
  useEffect(() => {
    prevRecordIdRef.current = prevRecordId;
  }, [prevRecordId]);
  useEffect(() => {
    nextRecordIdRef.current = nextRecordId;
  }, [nextRecordId]);
  const renderQueue = useOptionalVideoRenderQueue();
  const renderQueueRef = useRef(renderQueue);
  renderQueueRef.current = renderQueue;
  const videoShortcutGenRef = useRef(0);
  const activeVideoShortcutRunIdRef = useRef<string | null>(null);
  const selectedVideoId = stageRecord?.kind === "video" ? stageRecord.id : null;
  const videoTrimRangeDep =
    videoTrim.range === null ? "" : `${videoTrim.range.start}|${videoTrim.range.end}`;
  const videoTrimSegmentsDep = videoSegmentsDepKey(videoTrim.exportSegments);
  useEffect(() => {
    const cancelInFlightShortcut = (): void => {
      videoShortcutGenRef.current += 1;
      if (activeVideoShortcutRunIdRef.current !== null) {
        const staleRunId = activeVideoShortcutRunIdRef.current;
        activeVideoShortcutRunIdRef.current = null;
        void dispatch("video:cancelExport", { runId: staleRunId }).catch(() => undefined);
      }
    };
    cancelInFlightShortcut();
    const offSettings = subscribe(EVENT_CHANNELS.settingsChanged, () => {
      cancelInFlightShortcut();
    });
    return () => {
      offSettings();
      cancelInFlightShortcut();
    };
  }, [selectedVideoId, videoTrimRangeDep, videoTrimSegmentsDep]);

  useSurfaceCopyShortcuts({
    assetKind: stageRecord?.kind ?? null,
    enabled: view.kind === "grid" && stageRecord !== null,
    platform: shortcutPlatform,
    onShortcut: (shortcut) => {
      const record = stageRecordRef.current;
      if (record === null) return;
      if (shortcut.kind === "image") {
        if (record.kind !== "image") return;
        copyImagePreset(record.id, shortcut.preset);
        setCopyPulses((current) => ({
          ...current,
          [shortcut.preset]: current[shortcut.preset] + 1
        }));
        return;
      }
      if (record.kind !== "video" || !record.video) return;
      const liveRange = videoTrimRangeRef.current ?? record.video.defaultRange;
      const liveSegments = videoTrimSegmentsRef.current;
      const gen = ++videoShortcutGenRef.current;
      if (activeVideoShortcutRunIdRef.current !== null) {
        const priorRunId = activeVideoShortcutRunIdRef.current;
        activeVideoShortcutRunIdRef.current = null;
        void dispatch("video:cancelExport", { runId: priorRunId }).catch(() => undefined);
      }
      const presenterRevision = videoPresenterRevision(record.video);
      const captureLabel = videoCaptureLabel(record);
      const videoMeta = record.video;

      void (async () => {
        // Fast SQLite + stat check (never runs FFmpeg) so exact cache hits
        // stay immediate and uncached slow renders route to the Render Queue
        // instead of writing to the clipboard long after the keystroke.
        let matchedMetric:
          | {
              dim: string;
              bytes: string;
              exact: boolean;
              cacheKey?: string | undefined;
              estimatedRenderMs?: number | undefined;
              requiresExplicitRender?: boolean | undefined;
              resolvedAudio?: { includeMicrophone: boolean; includeSystemAudio: boolean } | undefined;
            }
          | undefined;
        let resolvedMp4Audio:
          | { includeMicrophone: boolean; includeSystemAudio: boolean }
          | undefined;
        try {
          const metricsRes = await dispatch("video:presetMetrics", {
            captureId: record.id,
            ...(liveRange === undefined ? {} : { range: { ...liveRange } }),
            ...(liveSegments === undefined
              ? {}
              : { segments: liveSegments.map((s) => ({ ...s })) })
          });
          if (videoShortcutGenRef.current !== gen) return;
          if (metricsRes.ok) {
            if (shortcut.format === "mp4") {
              resolvedMp4Audio =
                metricsRes.value.mp4Audio !== undefined
                  ? { ...metricsRes.value.mp4Audio }
                  : !videoMeta.hasMicrophoneAudio && !videoMeta.hasSystemAudio
                    ? { includeMicrophone: false, includeSystemAudio: false }
                    : undefined;
            }
            const hit = metricsRes.value.metrics.find(
              (m) => m.format === shortcut.format && m.preset === shortcut.preset
            );
            if (hit !== undefined) {
              matchedMetric = {
                dim: `${hit.widthPx} × ${hit.heightPx}`,
                bytes: "",
                exact: hit.fromCache,
                cacheKey: hit.cacheKey,
                estimatedRenderMs: hit.estimatedRenderMs,
                requiresExplicitRender: hit.requiresExplicitRender,
                ...(resolvedMp4Audio === undefined ? {} : { resolvedAudio: resolvedMp4Audio })
              };
            }
          }
        } catch {
          if (videoShortcutGenRef.current !== gen) return;
        }

        const resolved = resolveVideoExportCardMeta(
          {
            captureId: record.id,
            captureLabel,
            sourceWidthPx: record.width_px,
            sourceHeightPx: record.height_px,
            durationSec: videoMeta.durationSec,
            range: liveRange,
            segments: liveSegments,
            ...(resolvedMp4Audio === undefined ? {} : { audio: resolvedMp4Audio }),
            hasRecordedAudio: videoMeta.hasMicrophoneAudio || videoMeta.hasSystemAudio,
            recordedAudio: {
              microphone: videoMeta.hasMicrophoneAudio,
              systemAudio: videoMeta.hasSystemAudio
            },
            hasPresenter: videoHasActivePresenter(videoMeta),
            presenterRevision
          },
          shortcut.format,
          shortcut.preset,
          matchedMetric
        );

        if (resolved.mode === "render-first") {
          renderQueueRef.current?.enqueueRender({
            coords: resolved.coords,
            cacheKey: resolved.cacheKey,
            presenterRevision,
            captureLabel,
            detail: resolved.detail,
            excludedAudio: resolved.excludedAudio
          });
          return;
        }

        const requestCoords = {
          captureId: resolved.coords.captureId,
          format: resolved.coords.format,
          preset: resolved.coords.preset,
          ...(resolved.coords.range === undefined ? {} : { range: { ...resolved.coords.range } }),
          ...(resolved.coords.segments === undefined
            ? {}
            : { segments: resolved.coords.segments.map((s) => ({ ...s })) }),
          ...(resolved.coords.audio === undefined ? {} : { audio: { ...resolved.coords.audio } })
        };

        if (resolved.mode === "cached") {
          await dispatch("clipboard:copyVideoFile", {
            ...requestCoords,
            cacheOnly: true,
            ...(resolved.cacheKey === null ? {} : { expectedCacheKey: resolved.cacheKey })
          });
          return;
        }

        // Quick uncached clip (<= ~1 s): run-scoped encode so switching capture,
        // edit, or audio preference cancels before touching the clipboard.
        const runId = globalThis.crypto.randomUUID();
        activeVideoShortcutRunIdRef.current = runId;
        const exported = await dispatch("video:export", {
          ...requestCoords,
          runId
        });
        if (activeVideoShortcutRunIdRef.current === runId) {
          activeVideoShortcutRunIdRef.current = null;
        }
        if (videoShortcutGenRef.current !== gen || !exported.ok) return;
        const exportedCacheKey = (exported.value as { cacheKey?: string } | undefined)?.cacheKey;
        await dispatch("clipboard:copyVideoFile", {
          ...requestCoords,
          cacheOnly: true,
          ...(exportedCacheKey === undefined
            ? {}
            : { expectedCacheKey: exportedCacheKey })
        });
      })();
    }
  });
  useEffect(() => {
    // Map the rendered day groups → record ids per day (dropping any
    // fixture-only cells, which aren't selectable). This is the exact
    // visual partition the grid draws, so keyboard ↑/↓ matches it.
    dayIdGroupsRef.current = grouped.map((g) =>
      g.items
        .map((c) => fixtureBacking.recordFor(c.id)?.id)
        .filter((id): id is string => id != null)
    );
  }, [grouped, fixtureBacking]);

  // Jump the grid to a collected cart item: return to Grid, drop the
  // filter/search if the item isn't in the current visible set, select
  // it, then defer the scroll until the cell actually exists (the
  // pending-target effect below runs it once the grid reflects any
  // re-filter / re-fetch).
  // Scroll a capture back into view without touching selection, filters
  // or the rail's active tab. Shares the pending-target + `scrollToId`
  // retry below with the cart jump, so there is one scroll path: the row
  // may be virtualized away, and `scrollToId` returns false until it
  // exists. Used by the floating copy palette's locator.
  const revealCapture = useCallback((captureId: string): void => {
    cartJumpTargetRef.current = captureId;
    const found = gridScrollApiRef.current?.scrollToId(captureId) ?? false;
    if (!found) return;
    cartJumpTargetRef.current = null;
    requestAnimationFrame(() => {
      gridScrollRef.current
        ?.querySelector(`[data-cell-id="${captureId}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  }, []);

  const jumpToCapture = useCallback(
    (captureId: string): void => {
      const cur = viewRef.current;
      if (cur.kind === "focus") {
        viewDispatch({ type: "CLOSE_FOCUS" });
      } else if (cur.kind === "reel") {
        viewDispatch({ type: "TOGGLE_VIEW", to: "grid", fallbackId: null });
      }
      setGridActiveTab("cart");
      void runLatestTimelineJump(captureId, (target) => {
        if (!dayIdGroupsRef.current.flat().includes(target.timelineId)) {
          activeFilterRef.current = initialLibraryFilter;
          setActiveFilter(initialLibraryFilter);
          setSearchQuery("");
        }
        // Keep the rail on Cart — you clicked a cart item to find it, not to
        // inspect it. (Set synchronously with the selection so the inspector
        // doesn't flip to Info for a frame.)
        setGridActiveTab("cart");
        if (target.memberId !== null) {
          setActiveSetMemberId(target.memberId);
        }
        viewDispatch(
          { type: "SELECT_IN_GRID", recordId: target.timelineId },
          { history: "replace" }
        );
        cartJumpTargetRef.current = target.timelineId;
      });
    },
    [runLatestTimelineJump, setActiveSetMemberId, viewDispatch]
  );

  // Family tab ▸ a member. Fetched by id because the member may be far
  // outside the loaded keyset window (an original from last month) or
  // collapsed inside a group; resolved to its timeline card and retained
  // so the universe holds it, then selected in place.
  const selectFamilyMember = useCallback(
    (captureId: string): void => {
      void runLatestTimelineJump(captureId, (target) => {
        if (
          !dayIdGroupsRef.current.flat().includes(target.timelineId) &&
          familyFilterIdRef.current === null
        ) {
          activeFilterRef.current = initialLibraryFilter;
          setActiveFilter(initialLibraryFilter);
          setSearchQuery("");
        }
        if (target.memberId !== null) {
          setActiveSetMemberId(target.memberId);
        }
        if (viewRef.current.kind === "grid") {
          setGridActiveTab("family");
          viewDispatch(
            { type: "SELECT_IN_GRID", recordId: target.timelineId },
            { history: "replace" }
          );
          cartJumpTargetRef.current = target.timelineId;
        } else {
          viewDispatch({ type: "NAVIGATE", recordId: target.timelineId });
        }
      });
    },
    [runLatestTimelineJump, setActiveSetMemberId, viewDispatch]
  );

  // A snap the AI re-run lists as failed: show it in the grid, selected,
  // with the Info tab open (where its AI status lives). Fetched by id
  // because it may be far outside the loaded window.
  const showRepairFailure = useCallback(
    (captureId: string): void => {
      void (async () => {
        const result = await dispatch("library:byId", { id: captureId });
        // A snap that is gone or in the Trash leaves the dialog open,
        // rather than closing it onto nothing.
        if (!result.ok || result.value === null || result.value.deleted_at !== null) return;
        setEnrichmentRepair(null);
        retainOpenedRecord(result.value);
        const cur = viewRef.current;
        if (cur.kind === "focus") {
          viewDispatch({ type: "CLOSE_FOCUS" });
        } else if (cur.kind === "reel") {
          viewDispatch({ type: "TOGGLE_VIEW", to: "grid", fallbackId: null });
        }
        if (!dayIdGroupsRef.current.flat().includes(captureId)) {
          activeFilterRef.current = initialLibraryFilter;
          setActiveFilter(initialLibraryFilter);
          setSearchQuery("");
          setFamilyFilterId(null);
        }
        setGridActiveTab("info");
        viewDispatch({ type: "SELECT_IN_GRID", recordId: captureId }, { history: "replace" });
        cartJumpTargetRef.current = captureId;
      })();
    },
    [retainOpenedRecord, viewDispatch]
  );

  // Family tab ▸ a family: show it in the grid.
  const filterToFamily = useCallback(
    (familyId: string): void => {
      const cur = viewRef.current;
      if (cur.kind === "focus") {
        viewDispatch({ type: "CLOSE_FOCUS" });
      } else if (cur.kind === "reel") {
        viewDispatch({ type: "TOGGLE_VIEW", to: "grid", fallbackId: null });
      }
      setSearchQuery("");
      setGridActiveTab("family");
      setFamilyFilterId(familyId);
    },
    [viewDispatch]
  );

  useEffect(() => {
    const target = cartJumpTargetRef.current;
    if (target === null || view.kind !== "grid") return;
    // scrollToId returns false until the row exists (records still
    // loading after a filter drop) — keep the pending target and retry on
    // the next records/grouped change.
    const found = gridScrollApiRef.current?.scrollToId(target) ?? false;
    if (!found) return;
    cartJumpTargetRef.current = null;
    requestAnimationFrame(() => {
      gridScrollRef.current
        ?.querySelector(`[data-cell-id="${target}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  }, [view, records]);
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      // Primary+F — focus the library search input. Runs BEFORE the
      // text-field bail so the chord works even when focus is
      // already inside an input (matches every browser's Find).
      // Disabled in Trash view because the input is too (the bus
      // surface only returns live captures).
      if (
        isPrimaryAccel(event, shortcutPlatform) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "f"
      ) {
        const input = searchInputRef.current;
        if (input !== null && !input.disabled) {
          event.preventDefault();
          input.focus();
          input.select();
          return;
        }
      }

      const target = event.target as HTMLElement | null;
      // Skip when the user is typing in an input — single-letter
      // shortcuts and Esc must not steal focus from text fields.
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
      if (target?.isContentEditable) return;

      const kind = viewRef.current.kind;
      const usingPrimary = isPrimaryAccel(event, shortcutPlatform);

      // Primary+Shift+D — duplicate the selected snap (the editor's own
      // Primary+D duplicates a LAYER, and requires no Shift). Stamped so
      // the File menu's accelerator IPC for this same keypress is dropped.
      if (usingPrimary && event.shiftKey && !event.altKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        lastDuplicateKeyAtRef.current = performance.now();
        void duplicateSelectedRef.current("duplicate");
        return;
      }

      // Primary+[ / +] — Reel-mode scrub aliases for ←/→. Same dispatch,
      // just a second binding so the on-screen scrub hint is honest.
      // Skip in Focus (Focus uses ←/→ only;
      // Command+[ / +] is "navigate window history" elsewhere in macOS,
      // and we don't want to override it outside Reel).
      if (usingPrimary && !event.shiftKey && !event.altKey && kind === "reel") {
        if (event.key === "[") {
          const id = prevRecordIdRef.current;
          if (id !== null) {
            event.preventDefault();
            viewDispatch({ type: "NAVIGATE", recordId: id });
          }
          return;
        }
        if (event.key === "]") {
          const id = nextRecordIdRef.current;
          if (id !== null) {
            event.preventDefault();
            viewDispatch({ type: "NAVIGATE", recordId: id });
          }
          return;
        }
      }

      // Single-key shortcuts must not have any modifier set.
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "Escape" && kind === "focus") {
        event.preventDefault();
        viewDispatch({ type: "CLOSE_FOCUS" });
        return;
      }
      // Esc in Grid collapses the right rail (hides the inspector / cart
      // panel — the cart itself persists, shown as a badge on the spine).
      // Keyboard alias for the layout toggle; no-op when already collapsed.
      if (event.key === "Escape" && kind === "grid") {
        if (rightPinnedRef.current) {
          event.preventDefault();
          toggleRightPinned();
        }
        return;
      }
      // Enter on the selected grid tile → open the editor. Reads the
      // selection from viewRef.current (updated synchronously in
      // viewDispatch) — NOT the effect-synced selectedRecordRef, which
      // lags a commit and would edit the previously-selected tile if the
      // user clicks then immediately presses Enter. No-op when nothing is
      // selected; trashed captures resolve to noop (can't be edited).
      if (event.key === "Enter" && kind === "grid") {
        const recordId = viewRef.current.selectedRecordId;
        if (recordId === null) return;
        const intent = resolveCellIntent("enter", {
          kind: "capture",
          recordId,
          isTrashed: activeFilterRef.current.scope === "trash"
        });
        if (intent.kind === "edit") {
          event.preventDefault();
          const record =
            recordsRef.current.find((candidate) => candidate.id === intent.recordId) ??
            openedRecordsRef.current.find((candidate) => candidate.id === intent.recordId) ??
            null;
          if (record !== null) {
            retainOpenedRecord(record);
          }
          const savedScrollTop = gridScrollRef.current?.scrollTop ?? 0;
          gridReturnScrollTopRef.current = savedScrollTop;
          viewDispatch({
            type: "OPEN_FOCUS",
            recordId: intent.recordId,
            returnAnchor: { scrollTop: savedScrollTop, cellId: intent.recordId }
          });
        }
        return;
      }
      // Grid: arrow keys + PageUp/Down move the SELECTION through the
      // visible cells — ←/→ by one, ↑/↓ by a row, PageUp/Down by a page —
      // and keep the moved cell in view. Lets you browse + inspect from
      // the keyboard without leaving Grid. (Enter on the selection edits.)
      const gridDir = kind === "grid" ? GRID_NAV_KEYS[event.key] : undefined;
      if (gridDir !== undefined) {
        const wrap = gridScrollRef.current;
        const rowsPerPage = Math.max(
          1,
          Math.floor((wrap?.clientHeight ?? 720) / GRID_ROW_EST_PX)
        );
        const nextId = nextGridSelectionId(
          dayIdGroupsRef.current,
          viewRef.current.selectedRecordId,
          gridDir,
          cellsPerRowRef.current,
          rowsPerPage
        );
        if (nextId === null) return;
        event.preventDefault();
        // For a page jump the target is ~a page away and likely not
        // rendered yet — nudge the scroll first so the virtualizer renders
        // near it, then scroll the cell exactly into view next frame.
        if ((gridDir === "pageup" || gridDir === "pagedown") && wrap !== null) {
          wrap.scrollTop += gridDir === "pagedown" ? wrap.clientHeight : -wrap.clientHeight;
        }
        viewDispatch({ type: "SELECT_IN_GRID", recordId: nextId }, { history: "replace" });
        requestAnimationFrame(() => {
          gridScrollRef.current
            ?.querySelector(`[data-cell-id="${nextId}"]`)
            ?.scrollIntoView({ block: "nearest" });
        });
        return;
      }
      if (event.key === "ArrowLeft" && (kind === "focus" || kind === "reel")) {
        const id = prevRecordIdRef.current;
        if (id !== null) {
          event.preventDefault();
          viewDispatch({ type: "NAVIGATE", recordId: id });
        }
        return;
      }
      if (event.key === "ArrowRight" && (kind === "focus" || kind === "reel")) {
        const id = nextRecordIdRef.current;
        if (id !== null) {
          event.preventDefault();
          viewDispatch({ type: "NAVIGATE", recordId: id });
        }
        return;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcutPlatform, viewDispatch, toggleRightPinned]);

  /**
   * Grid-cell interaction handler. The grid-first select/edit split routes
   * EVERY trigger through the one pure resolver (see resolve-cell-intent):
   *   • plain click → SELECT (update the inspector, stay in grid)
   *   • double-click / the orange Edit CTA → EDIT (open the Focus takeover)
   *   • project cell → open the Sizzle window (exempt from the split)
   *   • fixture / trashed-edit → no-op
   * Reel-mode filmstrip frames have their own NAVIGATE-only handler.
   */
  function onSelectCell(c: Capture, trigger: CellTrigger): void {
    const record = fixtureBacking.recordFor(c.id);
    const cell = toGridCell({
      recordId: record?.id ?? "",
      isProject: c.kind === "project",
      projectId: c.kind === "project" && c.projectId !== undefined ? c.projectId : null,
      hasBackingRecord: record !== null,
      // Use the view-level trash signal (same one the Enter handler
      // reads) so click and keyboard agree on edit-eligibility, and so
      // the check can't lag behind a record ref.
      isTrashed: isTrashView
    });
    const intent = resolveCellIntent(trigger, cell);
    switch (intent.kind) {
      case "open-sizzle":
        // Projects are edited in the dedicated Sizzle Reels window.
        openSizzleProject(intent.projectId);
        return;
      case "select":
        // Transient inspector update — replace history so a later
        // double-click doesn't leave a stray grid-selection Back stop.
        viewDispatch({ type: "SELECT_IN_GRID", recordId: intent.recordId }, { history: "replace" });
        return;
      case "edit": {
        const cur = viewRef.current;
        // Already-opening guard: a second edit intent for the record we're
        // already focused on (e.g. a double-click landing on the Edit CTA)
        // must not push a duplicate history entry.
        if (cur.kind === "focus" && cur.selectedRecordId === intent.recordId) return;
        // A head-page refresh deliberately drops previously loaded pages.
        // Retain the record we are about to focus so an unrelated
        // captures-changed event (including a video trim save) cannot make
        // Focus lose an otherwise-live selection while its page reloads.
        if (record !== null) {
          retainOpenedRecord(record);
        }
        const savedScrollTop = gridScrollRef.current?.scrollTop ?? 0;
        gridReturnScrollTopRef.current = savedScrollTop;
        viewDispatch({
          type: "OPEN_FOCUS",
          recordId: intent.recordId,
          returnAnchor: { scrollTop: savedScrollTop, cellId: intent.recordId }
        });
        return;
      }
      case "noop":
        return;
    }
  }

  function duplicateSizzleProject(
    projectId: string,
    event?: ReactMouseEvent<HTMLElement>
  ): void {
    event?.preventDefault();
    event?.stopPropagation();
    void (async () => {
      const result = await dispatch("sizzle:duplicate", { id: projectId });
      if (result.ok) {
        void dispatch("sizzle:open", { projectId: result.value.id });
      }
    })();
  }

  function closeProjectContextMenu(): void {
    setProjectContextMenu(null);
  }

  function openProjectContextMenu(
    projectId: string,
    projectName: string,
    event: ReactMouseEvent<HTMLElement>
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const position = clampContextMenuPosition(
      event.clientX,
      event.clientY,
      PROJECT_CONTEXT_MENU_WIDTH,
      PROJECT_CONTEXT_MENU_HEIGHT
    );
    setProjectContextMenu({
      projectId,
      projectName,
      ...position
    });
  }

  function closeCaptureContextMenu(): void {
    captureContextMenuSeqRef.current += 1;
    setCaptureContextMenu(null);
  }

  /**
   * Right-click on a capture tile. Mirrors `openProjectContextMenu`'s
   * mechanism exactly (preventDefault + stopPropagation, clamp to the
   * viewport, park the target in state) — only the row set differs.
   *
   * Fixture cells with no backing record have nothing to act on, so
   * they fall through to the platform menu rather than opening an
   * all-disabled one.
   */
  function openCaptureContextMenu(c: Capture, event: ReactMouseEvent<HTMLElement>): void {
    const record = fixtureBacking.recordFor(c.id);
    if (record === null) return;
    event.preventDefault();
    event.stopPropagation();
    const isVideo = record.kind === "video";
    // Row count drives only the off-screen clamp; see
    // captureContextMenuHeight.
    const rows = isTrashView ? 3 : isVideo ? 6 : 10;
    const position = clampContextMenuPosition(
      event.clientX,
      event.clientY,
      CAPTURE_CONTEXT_MENU_WIDTH,
      captureContextMenuHeight(rows)
    );
    const isGroup = isCollapsedGroupRecord(record);
    const menu = {
      capture: c,
      recordId: record.id,
      isVideo,
      isTrashed: isTrashView,
      setId: isGroup ? record.set_id : null,
      setCount: isGroup ? record.set_count : 0,
      ...position
    };
    const seq = ++captureContextMenuSeqRef.current;
    if (isTrashView) {
      setCaptureContextMenu({ ...menu, editSummary: null });
      return;
    }
    // The duplicate rows ask "With Edits or Base Image Only?" only when the
    // snap has edits, so learn that before the menu draws — one local DB
    // read, never long enough to see — rather than redraw it under the
    // pointer when the answer lands.
    void captureEditSummaryFor(record).then((editSummary) => {
      if (seq !== captureContextMenuSeqRef.current) return;
      setCaptureContextMenu({ ...menu, editSummary });
    });
  }

  function openSizzleProject(projectId: string): void {
    void dispatch("sizzle:open", { projectId });
  }

  /**
   * Reel filmstrip frame click. Updates selectedRecordId without
   * opening Focus.
   */
  function onSelectFrame(c: Capture): void {
    const record = fixtureBacking.recordFor(c.id);
    if (record === null) return;
    viewDispatch({ type: "NAVIGATE", recordId: record.id });
  }

  /**
   * Image preload on cell hover (Phase C.12). The grid thumbnail is
   * 400w; Focus needs the source-resolution image. Preloading on
   * mouseEnter starts the fetch in the user's reaction window so the
   * stage doesn't flash blank when Focus opens. ~5 lines of code, big
   * perceived-perf win. Cancelled if the user moves off the cell
   * before clicking — but the browser already has the bytes cached
   * for next time, so the cost is just the eager fetch. */
  function preloadFullRes(record: CaptureRecord | null): void {
    if (record === null) return;
    const img = new Image();
    img.src = captureSrcUrl(record.id);
  }

  const runExclusiveCaptureMutation = useCallback(
    (key: string, task: () => Promise<void>): void => {
      // Coalesce a repeated click/shortcut for the SAME mutation. Running it
      // twice would create duplicate undo entries or consume two history
      // batches. Different actions are queued in click order instead of being
      // silently dropped behind one global boolean lock.
      if (
        captureMutationActiveKeyRef.current === key ||
        captureMutationQueueRef.current.some((job) => job.key === key)
      ) {
        return;
      }

      setActionError(null);
      captureMutationQueueRef.current.push({ key, task });
      setCaptureMutationBusy(true);

      const runNext = (): void => {
        if (captureMutationActiveKeyRef.current !== null) return;
        const next = captureMutationQueueRef.current.shift();
        if (next === undefined) return;
        captureMutationActiveKeyRef.current = next.key;
        void next
          .task()
          .catch((cause: unknown) => {
            setActionError({
              message: `Capture action failed. ${
                cause instanceof Error ? cause.message : String(cause)
              }`
            });
          })
          .finally(() => {
            captureMutationActiveKeyRef.current = null;
            runNext();
            if (
              captureMutationActiveKeyRef.current === null &&
              captureMutationQueueRef.current.length === 0
            ) {
              setCaptureMutationBusy(false);
            }
          });
      };

      runNext();
    },
    []
  );

  const holdMutationRecords = useCallback(
    (ids: readonly string[]): void => {
      setPendingMutationCounts((current) => current ?? { totalLive, trashTotal });
      const wanted = new Set(ids);
      const snapshotsById = new Map<string, CaptureRecord>();
      for (const record of [...recordsForDisplay, ...openedRecordsRef.current]) {
        if (wanted.has(record.id)) snapshotsById.set(record.id, record);
      }
      const snapshots = [...snapshotsById.values()];
      if (snapshots.length === 0) return;
      setPendingMutationRecords((current) => {
        const next = new Map(current);
        for (const record of snapshots) next.set(record.id, record);
        return next;
      });
    },
    [recordsForDisplay, totalLive, trashTotal]
  );

  const releaseMutationRecords = useCallback((ids: readonly string[]): void => {
    setPendingMutationCounts(null);
    if (ids.length === 0) return;
    const released = new Set(ids);
    setPendingMutationRecords((current) => {
      if (![...released].some((id) => current.has(id))) return current;
      const next = new Map(current);
      for (const id of released) next.delete(id);
      return next;
    });
  }, []);

  const navigateAfterSuccessfulDeletes = useCallback(
    (succeededIds: readonly string[], visibleIdsAtStart: readonly string[]): void => {
      const current = viewRef.current;
      const selectedId = current.selectedRecordId;
      if (selectedId === null || !succeededIds.includes(selectedId)) return;

      // Keep the selected id in the decision input but remove every OTHER id
      // deleted by the same batch, so navigation never lands on a neighbor
      // that the same successful cart/redo action also moved to Trash.
      const succeeded = new Set(succeededIds);
      const navigationIds = visibleIdsAtStart.filter(
        (id) =>
          id === selectedId ||
          (!succeeded.has(id) && !sessionDeletedCaptureIdsRef.current.has(id))
      );
      const nav = nextAfterDelete({
        viewKind: current.kind,
        selectedRecordId: selectedId,
        deletedId: selectedId,
        visibleIds: navigationIds
      });
      if (nav !== null) viewDispatch(nav);
    },
    [viewDispatch]
  );

  const recordSuccessfulDelete = useCallback((ids: readonly string[]): void => {
    if (ids.length === 0) return;
    const copied = [...ids];
    for (const id of copied) sessionDeletedCaptureIdsRef.current.add(id);
    deleteUndoRef.current?.pushDelete(copied);
    setLastDeleted({ ids: copied });
  }, []);

  /**
   * Soft-delete a capture (move to Trash), with the editor kept honest.
   *
   * If the deleted capture is the one currently open in Focus/Reel, advance
   * only AFTER `library:delete` returns an ok Result. The pre-command record
   * is retained while the Result is pending, so an early captures-changed
   * broadcast cannot close Focus first.
   *
   * Also arms the Undo affordance — the lower-left toast and the ⌘Z /
   * Edit ▸ Undo capture fallback — for a short window. Every soft-delete
   * entry point (grid/reel hover trash, the detail-rail Move-to-Trash
   * button) routes here, all gated behind the DeleteConfirm popover.
   */
  function deleteCaptureById(recordId: string): void {
    runExclusiveCaptureMutation(`delete:${recordId}`, async () => {
      const visibleIdsAtStart = visibleRecordsRef.current.map((record) => record.id);
      holdMutationRecords([recordId]);
      try {
        const outcome = await mutateCaptures("library:delete", [recordId]);
        if (outcome.succeededIds.length > 0) {
          navigateAfterSuccessfulDeletes(outcome.succeededIds, visibleIdsAtStart);
          recordSuccessfulDelete(outcome.succeededIds);
        }
        if (outcome.failures.length > 0) {
          setActionError({
            message: mutationFailureMessage("Move to Trash", outcome.failures),
            retryLabel: "Retry move",
            retry: () => deleteCaptureById(recordId)
          });
        }
      } finally {
        releaseMutationRecords([recordId]);
      }
    });
  }

  // Bulk soft-delete from the cart. Only successful delete ids become one
  // undoable batch and leave the cart; failed ids remain collected and are
  // named in an actionable retry banner. `cleanupOnlyIds` are captures whose
  // delete succeeded earlier but whose cart:remove Result failed — retries
  // must not soft-delete them a second time.
  function trashCartCaptures(captureIds: string[], cleanupOnlyIds: string[] = []): void {
    if (captureIds.length === 0 && cleanupOnlyIds.length === 0) return;
    runExclusiveCaptureMutation(
      `cart-delete:${[...captureIds, ...cleanupOnlyIds].sort().join(",")}`,
      async () => {
        const visibleIdsAtStart = visibleRecordsRef.current.map((record) => record.id);
        holdMutationRecords(captureIds);
        try {
          const deleteOutcome = await mutateCaptures("library:delete", captureIds);
          if (deleteOutcome.succeededIds.length > 0) {
            navigateAfterSuccessfulDeletes(deleteOutcome.succeededIds, visibleIdsAtStart);
            recordSuccessfulDelete(deleteOutcome.succeededIds);
          }

          const cartOutcome = await removeCartCaptures([
            ...cleanupOnlyIds,
            ...deleteOutcome.succeededIds
          ]);
          if (deleteOutcome.failures.length > 0 || cartOutcome.failures.length > 0) {
            const parts: string[] = [];
            if (deleteOutcome.failures.length > 0) {
              parts.push(mutationFailureMessage("Move to Trash", deleteOutcome.failures));
            }
            if (cartOutcome.failures.length > 0) {
              parts.push(mutationFailureMessage("Remove from cart", cartOutcome.failures));
            }
            setActionError({
              message: parts.join(" "),
              retryLabel: "Retry failed",
              retry: () =>
                trashCartCaptures(
                  deleteOutcome.failures.map(({ id }) => id),
                  cartOutcome.failures.map(({ id }) => id)
                )
            });
          }
        } finally {
          releaseMutationRecords(captureIds);
        }
      }
    );
  }

  const { trashGroupById, trashSetMemberById, removeSetMemberById, ungroupSetById } =
    createLibraryGroupActions({
      captureSetMembersRef,
      activeSetMemberIdRef,
      setActiveSetMemberId,
      visibleRecordsRef,
      viewRef,
      viewDispatch,
      refreshLibrary,
      retainOpenedRecord,
      runExclusiveCaptureMutation,
      holdMutationRecords,
      releaseMutationRecords,
      mutateCaptures,
      navigateAfterSuccessfulDeletes,
      recordSuccessfulDelete,
      mutationFailureMessage,
      setActionError
    });

  function trashCapture(captureId: number): void {
    const record = fixtureBacking.recordFor(captureId);
    if (record === null) return;
    if (isCollapsedGroupRecord(record)) {
      trashGroupById(record.set_id, record.id);
      return;
    }
    deleteCaptureById(record.id);
  }

  /**
   * Move-to-Trash from the tile CONTEXT MENU, gated on the same
   * `library.confirmBeforeTrash` setting every other soft-delete door
   * honors (see `deleteCaptureById`).
   *
   * The 28px rail button wraps itself in `<DeleteConfirm>`; a menu row
   * can't. That popover portals to `document.body`, so it lands OUTSIDE
   * the menu root and the menu's own click-outside dismiss would tear it
   * down before the confirm click ever landed. Use the yes/no prompt the
   * menu's sibling "Delete Permanently" row already uses instead
   * (`purgeCaptureById`), so the menu has one confirm mechanism and
   * neither door can skip the friction the other enforces.
   */
  function trashCaptureConfirmed(captureId: number): void {
    const record = fixtureBacking.recordFor(captureId);
    const confirmCopy =
      record !== null && isCollapsedGroupRecord(record)
        ? `Move group of ${record.set_count} captures to Trash? All ${record.set_count} captures can be restored with Undo.`
        : "Move this capture to Trash? You can undo this.";
    if (confirmBeforeTrash && !window.confirm(confirmCopy)) {
      return;
    }
    trashCapture(captureId);
  }

  /** Restore a soft-deleted capture. Shared by the in-trash hover
   *  affordance and the tile context menu's Restore row. */
  function restoreCaptureById(recordId: string): void {
    runExclusiveCaptureMutation(`restore:${recordId}`, async () => {
      holdMutationRecords([recordId]);
      try {
        const outcome = await mutateCaptures("library:restore", [recordId]);
        for (const id of outcome.succeededIds) {
          sessionDeletedCaptureIdsRef.current.delete(id);
        }
        if (outcome.failures.length > 0) {
          setActionError({
            message: mutationFailureMessage("Restore", outcome.failures),
            retryLabel: "Retry restore",
            retry: () => restoreCaptureById(recordId)
          });
        }
      } finally {
        releaseMutationRecords([recordId]);
      }
    });
  }

  function restoreCaptureAction(captureId: number, event: ReactMouseEvent): void {
    event.stopPropagation();
    const record = fixtureBacking.recordFor(captureId);
    if (record === null) return;
    restoreCaptureById(record.id);
  }

  /**
   * Permanently delete a single trashed capture. Confirms first —
   * library:purge is irreversible and the user shouldn't lose a
   * capture to a stray click. Shared by the in-trash hover affordance
   * and the tile context menu, so the confirm can't be skipped by
   * taking the other door.
   */
  function purgeCaptureById(recordId: string): void {
    const ok = window.confirm("Permanently delete this capture? This cannot be undone.");
    if (!ok) return;
    purgeCaptureConfirmed(recordId);
  }

  function purgeCaptureConfirmed(recordId: string): void {
    runExclusiveCaptureMutation(`purge:${recordId}`, async () => {
      holdMutationRecords([recordId]);
      try {
        const outcome = await mutateCaptures("library:purge", [recordId]);
        if (outcome.failures.length > 0) {
          setActionError({
            message: mutationFailureMessage("Permanently delete", outcome.failures),
            retryLabel: "Retry delete",
            retry: () => purgeCaptureConfirmed(recordId)
          });
        }
      } finally {
        releaseMutationRecords([recordId]);
      }
    });
  }

  function purgeCaptureAction(captureId: number, event: ReactMouseEvent): void {
    event.stopPropagation();
    const record = fixtureBacking.recordFor(captureId);
    if (record === null) return;
    purgeCaptureById(record.id);
  }

  /**
   * Empty trash. Confirmation lives in the renderer (no native dialog
   * needed) — `library:purgeAll` is irreversible so a single yes/no
   * prompt is the right friction.
   */
  function emptyTrash(): void {
    if (
      captureMutationActiveKeyRef.current !== null ||
      captureMutationQueueRef.current.length > 0
    ) {
      setActionError({
        message:
          "Another capture action is still finishing. Empty Trash was not queued; confirm it again after the current action completes.",
        retryLabel: "Empty Trash",
        retry: emptyTrash
      });
      return;
    }
    runExclusiveCaptureMutation("purge-all", async () => {
      // Refresh BEFORE confirmation. A captures-changed read from an earlier
      // mutation may still be in flight; useLibrary.refresh queues a follow-up
      // read and returns THAT authoritative count. The confirmation and purge
      // then run in this same exclusive job, so no queued trash change can
      // commit between them.
      const beforePurge = await refreshLibrary();
      if (!beforePurge.ok) {
        setActionError({
          message: `Couldn’t refresh Trash before confirmation. ${beforePurge.error.message}`,
          retryLabel: "Empty Trash",
          retry: emptyTrash
        });
        return;
      }
      const currentTrashTotal = beforePurge.value.trashTotal;
      if (currentTrashTotal === 0) return;
      const confirmed = window.confirm(
        `Permanently delete ${currentTrashTotal} capture${
          currentTrashTotal === 1 ? "" : "s"
        }? This cannot be undone.`
      );
      if (!confirmed) return;

      const visibleTrashIds = trashRecordsRef.current.map((record) => record.id);
      holdMutationRecords(visibleTrashIds);
      try {
        let result: Result<Res<"library:purgeAll">, PwrSnapError>;
        try {
          result = await dispatch("library:purgeAll", {});
        } catch (cause) {
          // The transport can fail after main started its sequential purge.
          // Reconcile whatever committed before offering an idempotent retry.
          await refreshLibrary();
          setActionError({
            message: `Couldn’t empty Trash. ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
            retryLabel: "Retry empty Trash",
            retry: emptyTrash
          });
          return;
        }

        // Reconcile even on a Result error: purgeAll hard-deletes
        // sequentially, so an unexpected mid-loop error can follow earlier
        // committed removals. If the purge succeeded but only the refresh
        // failed, never run the destructive command again just to repaint.
        const refreshResult = await refreshLibrary();
        if (result.ok && !refreshResult.ok) {
          const message = `Trash was emptied, but the Library couldn’t refresh. ${refreshResult.error.message}`;
          setActionError({
            message,
            retryLabel: "Retry refresh",
            retry: () => retryLibraryRefresh(message)
          });
          return;
        }
        if (!result.ok) {
          setActionError({
            message: `Couldn’t empty Trash. ${result.error.message}`,
            retryLabel: "Retry empty Trash",
            retry: emptyTrash
          });
        }
      } finally {
        releaseMutationRecords(visibleTrashIds);
      }
    });
  }

  function retryLibraryRefresh(previousMessage: string): void {
    runExclusiveCaptureMutation("refresh-library", async () => {
      const result = await refreshLibrary();
      if (!result.ok) {
        setActionError({
          message: `${previousMessage} ${result.error.message}`,
          retryLabel: "Retry refresh",
          retry: () => retryLibraryRefresh(previousMessage)
        });
      }
    });
  }

  function openRestoredCapture(recordId: string): void {
    runExclusiveCaptureMutation(`editor-open:${recordId}`, async () => {
      const result = await dispatch("editor:open", { captureId: recordId });
      if (!result.ok) {
        setActionError({
          message: `Restored ${recordId}, but couldn’t open it. ${result.error.message}`,
          retryLabel: "Open capture",
          retry: () => openRestoredCapture(recordId)
        });
      }
    });
  }

  // ⌘Z / Edit ▸ Undo / toast Undo: peek first, await every restore Result,
  // then move only successful ids to redo. Failed ids remain undoable.
  const undoDelete = useCallback((advertisedIds?: readonly string[]): void => {
    if (advertisedIds !== undefined) {
      if (
        captureMutationActiveKeyRef.current !== null ||
        captureMutationQueueRef.current.length > 0
      ) {
        return;
      }
      const currentIds = deleteUndoRef.current?.peekUndo();
      if (currentIds === undefined || !sameCaptureIds(currentIds, advertisedIds)) {
        setActionError({
          message:
            "That Undo notice is no longer the latest trash action. Use Edit › Undo to restore the current batch."
        });
        return;
      }
    }
    runExclusiveCaptureMutation("undo-delete", async () => {
      const ids = deleteUndoRef.current?.peekUndo();
      if (ids === undefined || ids.length === 0) return;
      holdMutationRecords(ids);
      try {
        const outcome = await mutateCaptures("library:restore", ids);
        for (const id of outcome.succeededIds) {
          sessionDeletedCaptureIdsRef.current.delete(id);
        }
        deleteUndoRef.current?.settleUndo(outcome.succeededIds);
        if (outcome.succeededIds.length > 0) {
          const restored = new Set(outcome.succeededIds);
          setLastDeleted((current) => {
            if (current === null) return null;
            const remaining = current.ids.filter((id) => !restored.has(id));
            return remaining.length === 0 ? null : { ids: remaining };
          });
        }

        if (
          ids.length === 1 &&
          outcome.succeededIds.length === 1 &&
          viewRef.current.kind === "focus"
        ) {
          const openResult = await dispatch("editor:open", { captureId: ids[0]! });
          if (!openResult.ok) {
            setActionError({
              message: `Restored ${ids[0]}, but couldn’t open it. ${openResult.error.message}`,
              retryLabel: "Open capture",
              retry: () => openRestoredCapture(ids[0]!)
            });
          }
        }
        if (outcome.failures.length > 0) {
          setActionError({
            message: mutationFailureMessage("Undo restore", outcome.failures),
            retryLabel: "Retry undo",
            retry: undoDelete
          });
        }
      } finally {
        releaseMutationRecords(ids);
      }
    });
  }, [holdMutationRecords, releaseMutationRecords, runExclusiveCaptureMutation]);

  // ⌘⇧Z / Edit ▸ Redo: mirror Undo's two-phase settlement. Only successful
  // re-deletes return to undo history, navigate, and receive a success toast.
  const redoDelete = useCallback((): void => {
    runExclusiveCaptureMutation("redo-delete", async () => {
      const ids = deleteUndoRef.current?.peekRedo();
      if (ids === undefined || ids.length === 0) return;
      const visibleIdsAtStart = visibleRecordsRef.current.map((record) => record.id);
      holdMutationRecords(ids);
      try {
        const outcome = await mutateCaptures("library:delete", ids);
        deleteUndoRef.current?.settleRedo(outcome.succeededIds);
        if (outcome.succeededIds.length > 0) {
          for (const id of outcome.succeededIds) {
            sessionDeletedCaptureIdsRef.current.add(id);
          }
          navigateAfterSuccessfulDeletes(outcome.succeededIds, visibleIdsAtStart);
          setLastDeleted({ ids: outcome.succeededIds });
        }
        if (outcome.failures.length > 0) {
          setActionError({
            message: mutationFailureMessage("Redo move to Trash", outcome.failures),
            retryLabel: "Retry redo",
            retry: redoDelete
          });
        }
      } finally {
        releaseMutationRecords(ids);
      }
    });
  }, [
    holdMutationRecords,
    navigateAfterSuccessfulDeletes,
    releaseMutationRecords,
    runExclusiveCaptureMutation,
  ]);

  // Register the capture-level undo/redo with the edit-menu bridge. The bridge
  // consults this when the editor's own history is empty (or no editor is
  // mounted), so ⌘Z restores deletes session-wide.
  useEffect(() => {
    return registerCaptureUndoFallback({
      undo: undoDelete,
      redo: redoDelete,
      canUndo: () =>
        captureMutationActiveKeyRef.current === null &&
        captureMutationQueueRef.current.length === 0 &&
        deleteUndoRef.current?.canUndo() === true,
      canRedo: () =>
        captureMutationActiveKeyRef.current === null &&
        captureMutationQueueRef.current.length === 0 &&
        deleteUndoRef.current?.canRedo() === true
    });
  }, [redoDelete, undoDelete]);

  /**
   * Cell-pulse effect (Phase C.7). When view.kind transitions from
   * "focus" back to "grid", briefly add `.is-was-open` to the cell
   * with id matching `view.returnAnchor.cellId` so the user's eye
   * can find the cell they came from. Pure CSS animation via
   * `@keyframes cell-pulse` in library.css; we only manage the class
   * lifecycle. animationend listener with { once: true } removes the
   * class self-cleaningly. Force-reflow on re-add so a rapid
   * open/close/open sequence restarts the animation instead of
   * no-oping.
   *
   * useLayoutEffect (not useEffect) so the class is added before the
   * browser paints the new Grid frame — eliminates a 1-frame gap
   * where the user sees Grid mounted with no pulse running.
   *
   * The trigger lives in a ref because we need to fire this animation
   * exactly once per Focus → Grid transition, not on every render.
   */
  const lastViewRef = useRef(view);
  const pulseAnchorRef = useRef<string | null>(null);
  if (lastViewRef.current.kind === "focus" && view.kind === "grid") {
    // Capture the cellId + scrollTop from the Focus view we just left.
    // We're reading mid-render, but only setting refs — no setState, so
    // React is happy. The new grid view's selectedRecordId matches the
    // Focus record and drives the pulse target.
    pulseAnchorRef.current = view.selectedRecordId;
    gridReturnScrollTopRef.current = lastViewRef.current.returnAnchor.scrollTop;
  }
  lastViewRef.current = view;

  useLayoutEffect(() => {
    if (view.kind !== "grid") return;
    const cellId = pulseAnchorRef.current;
    if (cellId === null) return;
    pulseAnchorRef.current = null;

    // Stack semantics: restore the grid's scrollTop to where it was
    // when Focus opened. We can't rely on Chromium's display:none
    // scrollTop preservation here — at the moment .psl__grid-wrap
    // un-display:none's, several layout-driven scroll adjustments
    // converge in the next frame:
    //   • the virtualizer's measureElement passes re-fire as cells
    //     are forced back into layout
    //   • content-visibility:auto cells flip from intrinsic-size to
    //     measured size, shifting their parent rows by ~20px each
    //   • the browser's first scroll listener post-display:block
    //     re-syncs the virtualizer's scrollOffset cache
    // Empirically this drifts scrollTop by ~1500-2000px within the
    // first 2-3 frames. Even `overflow-anchor: none` on the wrap
    // and `shouldAdjustScrollPositionOnItemSizeChange: () => false`
    // on the virtualizer don't cover all of it — the residual
    // drift is layout-driven inside Chromium and there's no API
    // surface that prevents it.
    //
    // Cheapest robust answer: re-stamp scrollTop across the first
    // few rAFs. Each write is idempotent (no-op when scrollTop is
    // already savedTop), and 6 frames is more than enough for the
    // settle to complete in dev + production builds. The writes
    // stop after frame 6 regardless.
    const wrap = gridScrollRef.current;
    const savedTop = gridReturnScrollTopRef.current;
    if (wrap !== null) {
      wrap.scrollTop = savedTop;
      let frame = 0;
      const restamp = (): void => {
        const el = gridScrollRef.current;
        if (el === null) return;
        if (el.scrollTop !== savedTop) {
          el.scrollTop = savedTop;
        }
        frame += 1;
        if (frame < 6) {
          requestAnimationFrame(restamp);
        }
      };
      requestAnimationFrame(restamp);
    }

    // Cell-pulse highlight: querySelector runs against the now-
    // visible grid; if the cell is in the rendered range (very
    // likely, since it's where the user was looking when they
    // clicked), the animation plays.
    const cell = wrap?.querySelector<HTMLElement>(
      `[data-cell-id="${cellId}"]`
    );
    if (cell === null || cell === undefined) return;
    // Force reflow so re-adding the class restarts the animation
    // (browsers no-op style changes that don't differ from the
    // current state otherwise).
    cell.classList.remove("is-was-open");
    void cell.offsetWidth;
    cell.classList.add("is-was-open");
    const onEnd = (): void => {
      cell.classList.remove("is-was-open");
    };
    cell.addEventListener("animationend", onEnd, { once: true });
    return () => {
      cell.removeEventListener("animationend", onEnd);
      cell.classList.remove("is-was-open");
    };
  }, [view.kind]);

  // The visible/grouped collections drive both the Grid and the Reel
  // mode, so the segmented toggle's fallback id (for "Reel toggle from
  // Grid with no selection") needs them in scope before the JSX block.
  const reelFallbackId = useMemo(() => {
    const firstVisibleFixture = visible[0];
    if (firstVisibleFixture === undefined) return null;
    const record = fixtureBacking.recordFor(firstVisibleFixture.id);
    return record?.id ?? null;
  }, [visible, fixtureBacking]);

  const leftState = leftEffectivePinned ? "pinned" : leftRevealed ? "peek" : "collapsed";

  return renderLibrary;

  function renderLibrary() {
    return (
    <DuplicateJobsContext.Provider value={duplicateJobStore}>
    <div
      className="psl"
      data-mode={view.kind}
      data-left={leftState}
      // `data-right` controls the right column width (38px collapsed vs
      // 360px pinned) AND the footer/overflow rules. Computed as
      // `railDataRight` above: pinned/collapsed whenever the rail is
      // showing (focus/reel always; Grid when the rail is pinned OR the
      // cart is non-empty). Selection never toggles this — clicking a
      // tile must not reflow the grid. The cart now rides in the rail
      // as a tab, so there's no separate cart rail / data-cart
      // attribute anymore.
      data-right={railDataRight}
      // "Selection mode" — once ANYTHING is in the cart, every grid
      // tile shows its checkbox at rest (CSS:
      // `.psl[data-selecting="cart"] .psl__cell-cart`). Fed by
      // `useCartIsEmpty()`, a PRIMITIVE context value, so this flips on
      // the empty↔non-empty edge only: adding a 4th item to a cart of 3
      // doesn't re-render the virtualized grid. The alternative —
      // `.psl:has(.psl__cell-cart.is-checked)` — would make the browser
      // rescan the whole grid subtree on every toggle instead.
      data-selecting={cartIsEmpty ? undefined : "cart"}
    >
      <header
        className={
          "psl__topbar" +
          (isToolbarNarrow ? " is-narrow" : "") +
          (isToolbarTight ? " is-tight" : "") +
          (isToolbarCompact ? " is-compact" : "") +
          (isToolbarSmall ? " is-small" : "") +
          (isToolbarMinimal ? " is-minimal" : "") +
          (isToolbarTiny ? " is-tiny" : "")
        }
      >
        <div className="psl__topbar-l">
          <div className="psl__title">
            <span className="psl__title-mark">
              <PwrSnapMark size={20} decorative />
            </span>
            <PwrSnapWordmark />
          </div>
          {/* Windows and Linux: custom title-bar menu bar. Both hide the
              native title bar (`titleBarStyle: "hidden"`), and with it the
              menu — Windows because the menu lived in that bar, Linux because
              a frameless window never builds one (`RootView::SetMenu` returns
              early on `!has_frame()`). macOS keeps the system menu bar. */}
          {menuBarIsInToolbar(rendererPlatform()) ? <AppMenuBar /> : null}
          <div className="psl__history" aria-label="Navigation history">
            <button
              type="button"
              className="psl__history-btn"
              aria-label="Back"
              data-tip="Back"
              disabled={navHistory.back.length === 0}
              onClick={goBack}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <button
              type="button"
              className="psl__history-btn"
              aria-label="Forward"
              data-tip="Forward"
              disabled={navHistory.forward.length === 0}
              onClick={goForward}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          </div>
          {stagePos !== null ? (
            // Focus / Reel: position in the set ←/→ walk. The query rides
            // along so "2 / 3" is obviously "of the 3 matches", not of
            // the library. `.psl__count-q` hides at the narrow tier.
            <span
              className="psl__count is-stage"
              data-testid="stage-pos"
              title={`Capture ${stagePos.idx} of ${stagePos.total}${stagePos.partial ? "+" : ""}${stagePos.query === "" ? "" : ` matching “${stagePos.query}”`}`}
            >
              <b>{stagePos.idx}</b>
              <span>
                / {stagePos.total}
                {stagePos.partial ? "+" : ""}
              </span>
              {stagePos.query === "" ? null : (
                <span className="psl__count-q">· {stagePos.query}</span>
              )}
            </span>
          ) : (
            /* Narrowing the library rewrites this badge to the size of
               the MATCH SET ("45 of 3668"), not the library. The number
               is an exact COUNT(*) over the whole table — see
               `filteredTotal` — because the facets themselves are
               applied over a partially loaded window and so cannot
               count themselves. */
            <span
              className="psl__count"
              title={
                isSearchActive
                  ? undefined
                  : isTrashView
                    ? `${trashTotal} in Trash`
                    : filteredTotal === null
                      ? `${totalItems} captures`
                      : `${filteredTotal} of ${totalItems} captures match ${summarizeLibraryFilter(
                          activeFilter,
                          resolveAppLabel
                        )}`
              }
            >
              {isSearchActive
                ? searchState.loading && searchState.forQuery !== searchQuery.trim()
                  ? "searching…"
                  : searchState.error !== null
                    ? "search failed"
                    : searchState.capped
                      ? `${searchResultCount}+ matches`
                      : `${searchResultCount} ${searchResultCount === 1 ? "match" : "matches"}`
                : isTrashView
                  ? isToolbarNarrow
                    ? `${trashTotal} trash`
                    : `${trashTotal} in trash`
                  : filteredTotal !== null
                    ? isToolbarNarrow
                      ? `${filteredTotal}`
                      : `${filteredTotal} of ${totalItems}`
                    : isToolbarNarrow
                      ? `${totalItems}`
                      : `${totalItems} captures`}
            </span>
          )}
        </div>
        <div className="psl__topbar-c">
          <div className="psl__view">
            <button
              className={"psl__view-btn" + (view.kind === "reel" ? " is-active" : "")}
              onClick={() =>
                viewDispatch({ type: "TOGGLE_VIEW", to: "reel", fallbackId: reelFallbackId })
              }
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="6" width="4" height="12" />
                <rect x="10" y="6" width="4" height="12" />
                <rect x="17" y="6" width="4" height="12" />
              </svg>
              Reel
            </button>
            <button
              className={"psl__view-btn" + (view.kind === "grid" ? " is-active" : "")}
              onClick={() =>
                viewDispatch({ type: "TOGGLE_VIEW", to: "grid", fallbackId: null })
              }
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="7" height="7" />
                <rect x="14" y="3" width="7" height="7" />
                <rect x="3" y="14" width="7" height="7" />
                <rect x="14" y="14" width="7" height="7" />
              </svg>
              Grid
            </button>
          </div>
        </div>
        <div className="psl__topbar-r">
          {/* Library full-text search — `library:search` (FTS5 over
              title / description / OCR / source-app name). Disabled
              in Trash because the bus surface only returns live
              captures. Esc clears the query; ⌘F (handled in the
              capture-phase keydown listener) focuses the input. */}
          <div className="psl__search-wrap">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={searchInputRef}
              className="psl__search"
              placeholder={
                isTrashView
                  ? "Search unavailable in Trash"
                  : isToolbarNarrow
                    ? ""
                    : "Search captures, tags, OCR…"
              }
              value={searchQuery}
              disabled={isTrashView}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && searchQuery.length > 0) {
                  e.preventDefault();
                  setSearchQuery("");
                }
              }}
              aria-label="Search captures"
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                className="psl__search-clear"
                aria-label="Clear search"
                data-tip="Clear search"
                data-tip-keys="Esc"
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <path d="M6 6l12 12" />
                  <path d="M18 6L6 18" />
                </svg>
              </button>
            )}
          </div>
          {/* VS Code-style layout chips — toggle the primary (left)
              and secondary (right) side bars from the title bar. Same
              visual language as `Toggle Primary Side Bar (⌘B)` /
              `Toggle Secondary Side Bar (⌘⌥B)`. The component owns
              the keyboard chord; clicks flip the parent state which
              also persists to Settings via setRightPinned. */}
          <LayoutToggleButtons
            primaryOpen={leftPinned}
            secondaryOpen={rightPinned}
            onTogglePrimary={toggleLeftPinned}
            onToggleSecondary={toggleRightPinned}
            // The editor takeover hides the left nav, so its toggle is
            // inert there (greyed out, ⌘B ignored) rather than producing a
            // stray spine sliver. Reel keeps it (the nav is live there).
            primaryDisabled={view.kind === "focus"}
            testIdPrefix="psl-layout-toggle"
          />
          {/* Settings gear — opens the Settings window. Sits just
              left of Quick Capture so the right side reads as
              "configure · capture". */}
          <button
            className="psl__icon-btn"
            type="button"
            data-tip="Settings"
            aria-label="Open Settings"
            onClick={() => { void dispatch("settings:open", {}); }}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z" />
            </svg>
          </button>
          {/* Record Video — the second headline verb, mirroring the
              tray's Record button. Sits left of Quick Capture so the
              header advertises both capture types. Routes through
              `capture:videoInteractive` (selector → recording:start),
              the same flow the ⌘⌥C hotkey drives. Secondary (non-accent)
              chip styling keeps Quick Capture the single orange CTA. */}
          <button
            className="psl__chip-btn psl__capture-btn psl__capture-btn--video"
            type="button"
            // The fast tooltip, because a tight top bar drops the label and
            // leaves only the icon.
            data-tip="Record Video"
            data-tip-keys={videoCaptureChord.length > 0 ? videoCaptureChord : undefined}
            data-tip-detail="Pick a region or window to capture as a video clip"
            aria-label="Record Video"
            onClick={() => {
              void dispatch("capture:videoInteractive", {});
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="6" width="13" height="12" rx="2" />
              <path d="m16 10 5-3v10l-5-3z" />
            </svg>
            <span className="psl__capture-label">
              {videoCaptureChord.length > 0
                ? `Record Video · ${videoCaptureChord}`
                : "Record Video"}
            </span>
          </button>
          {/* Mirrors the tray's Quick Capture button — same wording,
              same action, same hotkey. Routes through `capture:interactive`
              with `auto` mode (smart pick: region / window / full screen
              based on what the cursor is pointing at). */}
          <button
            className={`psl__chip-btn psl__chip-btn--accent psl__capture-btn psl__capture-btn--quick${
              libraryIsEmpty ? " psl__chip-btn--breathe" : ""
            }`}
            type="button"
            data-tip="Quick Capture"
            data-tip-keys={quickCaptureChord.length > 0 ? quickCaptureChord : undefined}
            data-tip-detail="Smart auto-mode · picks region, window, or full screen"
            aria-label="Quick Capture"
            onClick={() => {
              void dispatchInteractiveCapture("library.quick_capture", "auto");
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8.5 7 10 4.5h4L15.5 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3.5Z" />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
            <span className="psl__capture-label">
              {quickCaptureChord.length > 0
                ? `Quick Capture · ${quickCaptureChord}`
                : "Quick Capture"}
            </span>
          </button>
          {/* Linux: a frameless window gets neither traffic lights nor a
              `titleBarOverlay`, so nobody draws min/max/close but us. Last in
              the right cluster, which is GNOME's side. */}
          {paintsOwnCaptionButtons(rendererPlatform()) ? <WindowControls /> : null}
        </div>
      </header>

      {/* Spine — visible only when the left bar is collapsed (not
          pinned). Mirrors PwrAgnt's HoverRevealPanel pattern but for
          the left side. Click pins; hovering the spine OR the panel
          triggers a peek. The aside.psl__left below carries the same
          mouse handlers, so the panel stays revealed while the cursor
          is anywhere over it. */}
      {!leftEffectivePinned && (
        <div
          className="psl__left-spine"
          onMouseEnter={() => {
            leftPointerOverRef.current = true;
            revealLeft();
          }}
          onMouseLeave={() => {
            leftPointerOverRef.current = false;
            hideLeft();
          }}
          onBlur={hideLeftOnFocusExit}
        >
          {/* When the window is what collapsed the nav, the user's pin is
              already set — pinning again would do nothing visible — so the
              button peeks the panel instead. */}
          <button
            type="button"
            className="psl__left-spine-btn"
            aria-label={leftAutoCollapsed ? "Show sidebar" : "Pin sidebar"}
            data-tip={leftAutoCollapsed ? "Show sidebar" : "Pin sidebar"}
            onClick={leftAutoCollapsed ? revealLeft : () => setLeftPinned(true)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </button>
        </div>
      )}

      <aside
        className="psl__left"
        onMouseEnter={() => {
          leftPointerOverRef.current = true;
          if (!leftEffectivePinned) revealLeft();
        }}
        onMouseLeave={() => {
          leftPointerOverRef.current = false;
          if (!leftEffectivePinned) hideLeft();
        }}
        onBlur={hideLeftOnFocusExit}
      >
        <div className="psl__left-section psl__left-section--top">
          <span>Library</span>
          {/* In-panel pin toggle removed — the title-bar
              LayoutToggleButtons chip is now the single, consistent
              control for both the left + right side bars (mirrors
              VS Code's primary / secondary side bar pattern). The
              spine button at `.psl__left-spine` still surfaces when
              the panel is collapsed entirely; both the chip and the
              spine route through `setLeftPinned` so all three entry
              points stay in sync — except while the window has
              auto-collapsed the nav, when the pin is already set and
              the spine only peeks (`revealLeft`). */}
        </div>
        {/* LIBRARY = SCOPE. Radio semantics, exactly one active. */}
        <button
          className={"psl__nav" + (activeFilter.scope === "all" ? " is-active" : "")}
          aria-current={activeFilter.scope === "all" ? "true" : undefined}
          onClick={() => applyFilterAction({ type: "SET_SCOPE", scope: "all" })}
        >
          <span className="psl__nav-icon">
            <PsIcon name="all" size={16} />
          </span>
          <span className="psl__nav-label">All Captures</span>
          <span className="psl__nav-count">{totalItems}</span>
        </button>
        <button
          className={"psl__nav" + (isTodayView ? " is-active" : "")}
          aria-current={isTodayView ? "true" : undefined}
          onClick={() => applyFilterAction({ type: "SET_SCOPE", scope: "today" })}
        >
          <span className="psl__nav-icon">
            <PsIcon name="today" size={16} />
          </span>
          <span className="psl__nav-label">Today</span>
          <span className="psl__nav-count">{todayCount}</span>
        </button>
        <button
          className={"psl__nav" + (isTrashView ? " is-active" : "")}
          aria-current={isTrashView ? "true" : undefined}
          onClick={() => applyFilterAction({ type: "SET_SCOPE", scope: "trash" })}
        >
          <span className="psl__nav-icon">
            <PsIcon name="trash" size={16} />
          </span>
          <span className="psl__nav-label">Trash</span>
          <span className="psl__nav-count">{trashTotal}</span>
        </button>

        <div className="psl__left-section">Types</div>
        {(
          [
            {
              key: "images" as const,
              label: "Images",
              icon: <PsIcon name="images" size={16} />
            },
            {
              key: "videos" as const,
              label: "Videos",
              icon: <PsIcon name="videos" size={16} />
            },
            {
              key: "projects" as const,
              label: "Projects",
              icon: <PsIcon name="projects" size={16} />
            }
          ] as const
        ).map(({ key, label, icon }) => {
          const on = visibleTypes[key];
          // Live totals for the whole library, NOT the loaded window —
          // images/videos come from the head-page `kindStats`, projects
          // from `useSizzleProjects`, which already holds every one.
          const typeCount =
            key === "images"
              ? kindCounts.images
              : key === "videos"
                ? kindCounts.videos
                : sizzleProjects.length;
          const typeFacetActive = !allTypesOn;
          const selected =
            typeFacetActive && activeFilter.typeMode === "include" && on;
          const excluded =
            typeFacetActive && activeFilter.typeMode === "exclude" && !on;
          // Already "only this" — hide the only pill, it'd be a no-op.
          const isSoleType =
            selected && TYPE_KEYS.every((other) => other === key || !visibleTypes[other]);
          return (
            <button
              key={key}
              type="button"
              // A plain click creates a selection rather than toggling a
              // visibility bit. Default is deliberately all-unpressed;
              // selected values alone highlight, so an Images selection
              // does not paint Videos and Projects as negative choices.
              aria-pressed={selected}
              aria-label={`${label} type filter (${
                excluded ? "excluded" : selected ? "selected" : "not selected"
              })`}
              className={
                "psl__nav psl__facet-row" +
                (selected ? " is-active" : excluded ? " is-excluded" : "")
              }
              onClick={(e) => {
                applyFilterAction({
                  type: "TYPE_ROW_CLICK",
                  key,
                  modifier: facetModifier(e)
                });
              }}
              data-tip={
                excluded
                  ? `${label} is excluded`
                  : selected
                    ? isSoleType
                      ? `Click to clear the ${label.toLowerCase()} filter`
                      : `Remove ${label.toLowerCase()} from the filter`
                    : typeFacetActive
                      ? `Add ${label.toLowerCase()} to the filter`
                      : `Show only ${label.toLowerCase()}`
              }
              data-tip-detail={
                excluded ? `${altModifierLabel}-click to clear the exclusion` : undefined
              }
            >
              <span className="psl__nav-icon">{icon}</span>
              <span className="psl__nav-label">{label}</span>
              <span className="psl__nav-count">{typeCount}</span>
              {/* Hover-revealed "only" pill — the discoverable
                  replacement for the old hidden shift-click. A span with
                  an explicit role rather than a nested <button> (invalid
                  inside a button), matching the `.psl__frame-trash`
                  pattern already used on grid cells. */}
              {typeFacetActive && activeFilter.typeMode === "include" && !isSoleType ? (
                <span
                  role="button"
                  tabIndex={-1}
                  className="psl__facet-only"
                  data-tip={`Show only ${label.toLowerCase()}`}
                  aria-label={`Show only ${label.toLowerCase()}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    applyFilterAction({ type: "TYPE_ONLY", key });
                  }}
                >
                  only
                </span>
              ) : null}
            </button>
          );
        })}

        {/* "+ New Sizzle Reel" CTA — single sidebar affordance for
            creating a reel. The user explicitly rejected enumerating
            every project here ("we're not rebuilding the grid in the
            left bar") — projects appear inline in the day-grouped
            grid via FixtureBackedRecords. This button is the only
            project-related action that lives in the sidebar; it
            creates a project then opens it in the dedicated Sizzle
            Reels window (mirroring SizzleApp's onCreate flow). The
            sidebar subscribes to projects:changed broadcasts via
            useSizzleProjects, so the new project shows up as a cell
            in the grid as soon as the create returns — no manual
            re-fetch needed. */}
        <button
          type="button"
          className="psl__nav psl__nav--cta"
          onClick={() => {
            void (async () => {
              const r = await dispatch("sizzle:create", {
                name: "Untitled Sizzle"
              });
              if (r.ok) {
                // sizzle:open focuses the existing standalone Sizzle
                // window (or opens it if not yet shown) and selects
                // the project. The bus broadcast updates this
                // sidebar's project list as a side effect.
                void dispatch("sizzle:open", { projectId: r.value.id });
              }
            })();
          }}
          title="Create a new Sizzle Reel"
          aria-label="Create a new Sizzle Reel"
        >
          <span className="psl__nav-icon">
            <PsIcon name="plus" size={16} />
          </span>
          <span className="psl__nav-label">New Sizzle Reel</span>
        </button>

        {/* SOURCE APP = FACET. Plain click selects only that app (and
            clicking the one selected app returns to All — the Finder /
            Lightroom / Photos expectation the old `selectFilter` broke
            by never toggling). ⌘-click builds a multi-selection,
            ⌥-click flips to exclusion. Included rows take the same
            selected fill the scope rows use; excluded rows are struck
            and tinted; everything else stays plain. */}
        <div className="psl__left-section">Source App</div>
        {visibleApps.map(({ app, name, bundleId }) => {
          const rowState = appRowState(sourceAppFacet, app);
          const excludeModeActive =
            sourceAppFacet.mode === "exclude" && sourceAppFacet.appIds.length > 0;
          const isSoleInclude =
            rowState === "included" && sourceAppFacet.appIds.length === 1;
          return (
            <button
              key={app}
              type="button"
              aria-pressed={rowState !== "neutral"}
              aria-label={
                rowState === "excluded"
                  ? `${name} source filter (excluded)`
                  : rowState === "included"
                    ? `${name} source filter (selected)`
                    : `${name} source filter`
              }
              className={
                "psl__nav psl__facet-row psl__facet-row--app" +
                (rowState === "included"
                  ? " is-active"
                  : rowState === "excluded"
                    ? " is-excluded"
                    : "")
              }
              onClick={(e) => {
                applyFilterAction({
                  type: "APP_ROW_CLICK",
                  appId: app,
                  modifier: facetModifier(e)
                });
              }}
              data-tip={
                rowState === "excluded"
                  ? `${name} is excluded`
                  : isSoleInclude
                    ? `Click to clear the ${name} filter`
                    : `Show only ${name}`
              }
              data-tip-detail={
                rowState === "excluded"
                  ? `${altModifierLabel}-click to stop excluding it`
                  : isSoleInclude
                    ? `${primaryModifierLabel}-click to add another app`
                    : excludeModeActive
                      ? // ⌘-click keeps the facet's polarity, so while the
                        // facet is excluding it ADDS to the exclusion —
                        // promising "⌘-click to add" here would be a lie.
                        `${altModifierLabel}-click to also exclude it`
                      : `${primaryModifierLabel}-click to add\n${altModifierLabel}-click to exclude`
              }
            >
              <span className="psl__nav-icon">
                <AppIcon app={app} size={11} name={name} bundleId={bundleId} />
              </span>
              <span className="psl__nav-label">{name}</span>
              {/* Count keeps reading the app's real total even when the
                  row is excluded — "everything except Electron (988)"
                  is the whole point of the number. */}
              <span className="psl__nav-count">{appCounts[app] ?? 0}</span>
              {/* only pill: offered on any row that isn't already the
                  sole included app, but only once a selection exists —
                  with nothing selected a plain click already means
                  "only this app". */}
              {appFacetActive && !isSoleInclude ? (
                <span
                  role="button"
                  tabIndex={-1}
                  className="psl__facet-only"
                  data-tip={`Show only ${name}`}
                  aria-label={`Show only ${name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    applyFilterAction({ type: "APP_ONLY", appId: app });
                  }}
                >
                  only
                </span>
              ) : null}
            </button>
          );
        })}

      </aside>

      <main className="psl__main">
        {/* Grid pane — visible in grid mode only via .psl[data-mode="grid"]
            CSS toggle. All day groups render (the prior .slice(0, 2)
            band-aid is removed per Phase B.10; perf hygiene of B.9 —
            loading="lazy" + content-visibility:auto on cells — carries
            us through ~1000 captures without virtualization).

            Note: the filmstrip used to render here in a `.psl__reel-wrap`
            section, but as of Phase C/D it's passed into <Stage> as the
            `aboveStageSlot` prop in Reel mode — see the filmstripSlot
            const below. The previous "filmstrip in main + Stage as
            sibling" layout had both elements landing in grid-column 2 /
            grid-row 2 which made Stage paint on top of the filmstrip. */}
        {/* Composed-query chip row (search + filter facets). Lives in `.psl__main` ABOVE the
            scroll container (not inside `.psl__grid-wrap`) so it stays
            put while the grid scrolls — the chips are the readout of
            what you're looking at, so scrolling them away defeats the
            purpose. Hidden entirely for the neutral filter so the
            default Library gains no chrome. */}
        {(filterChips.length > 0 || familyFilterActive) && (
          <div className="psl__chips" role="status" aria-label="Active search and filters">
            {familyFilterActive ? (
              <span className="psl__chip" data-chip-kind="family">
                <span className="psl__chip-glyph psl__chip-glyph--family" aria-hidden="true">
                  ⧉
                </span>
                <span className="psl__chip-label">
                  Family · {familyFilterRows?.length ?? "…"}
                </span>
                <button
                  type="button"
                  className="psl__chip-x"
                  title="Show every snap"
                  aria-label="Remove filter Family"
                  onClick={() => setFamilyFilterId(null)}
                >
                  <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </span>
            ) : null}
            {filterChips.map((chip) => {
              const isSearch = chip.kind === "search";
              const described = chip.negated ? `not ${chip.label}` : chip.label;
              return (
                <span
                  key={chip.id}
                  className={"psl__chip" + (chip.negated ? " is-negated" : "")}
                  data-chip-kind={chip.kind}
                  // The row is a live region, and the search chip tracks
                  // every keystroke — without this a screen reader would
                  // re-announce the whole row per character typed. The ×
                  // keeps its own label, so the chip stays reachable.
                  aria-live={isSearch ? "off" : undefined}
                >
                  {isSearch ? (
                    <svg
                      className="psl__chip-glyph"
                      viewBox="0 0 24 24"
                      width="10"
                      height="10"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.6"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                  ) : null}
                  {chip.negated ? <span className="psl__chip-not">not</span> : null}
                  <span className="psl__chip-label" title={isSearch ? chip.label : undefined}>
                    {chip.label}
                  </span>
                  <button
                    type="button"
                    className="psl__chip-x"
                    data-tip={isSearch ? `Clear search ${described}` : `Remove ${described}`}
                    aria-label={
                      isSearch ? `Clear search ${described}` : `Remove filter ${described}`
                    }
                    onClick={() => applyChipClear(chip.clear)}
                  >
                    <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </span>
              );
            })}
            <button
              type="button"
              className="psl__chips-clear"
              title="Clear filters and search"
              onClick={clearChipRow}
            >
              Clear
            </button>
          </div>
        )}
        <div className="psl__grid-wrap" ref={gridScrollRef}>
          {isTrashView && (
            <div className="psl__trash-banner">
              <span className="psl__trash-banner-text">
                {trashTotal === 0
                  ? "Trash is empty."
                  : `${trashTotal} item${
                      trashTotal === 1 ? "" : "s"
                    } in trash. Items are permanently removed after 30 days.`}
                {/* Trash deliberately ignores the Types and Source app
                    facets (it's a mode, not a slice of the live
                    library). Say so rather than letting a stale
                    selection look like it's being applied — Empty
                    Trash purges every row counted above. */}
                {trashTotal > 0 && (!allTypesOn || appFacetActive) ? (
                  <span className="psl__trash-banner-note">
                    {" "}
                    {!allTypesOn && appFacetActive
                      ? "The Types and Source app filters don’t apply in Trash."
                      : appFacetActive
                        ? "The Source app filter doesn’t apply in Trash."
                        : "The Types filter doesn’t apply in Trash."}
                  </span>
                ) : null}
              </span>
              {trashTotal > 0 && (
                <button
                  type="button"
                  className="psl__trash-banner-btn"
                  onClick={emptyTrash}
                >
                  Empty Trash
                </button>
              )}
            </div>
          )}
          {isSearchActive &&
            !searchState.loading &&
            searchState.error === null &&
            searchResultCount === 0 && (
              <div className="psl__search-empty" role="status">
                No captures or Sizzle Reels match “{searchState.forQuery}”.
              </div>
            )}
          {/* SurfaceVisibleContext: the grid pane is display:none in
              focus/reel (grid stays mounted for scroll/virtualizer
              state), and hidden video tiles must stop playing — see
              PreviewVideoThumb. The Reel filmstrip's CellThumbs render
              OUTSIDE this provider on purpose: they're visible in reel
              mode and keep the default `true`. */}
          <SurfaceVisibleContext.Provider value={view.kind === "grid"}>
            <VirtualizedGrid
              grouped={grouped}
              scrollElement={gridScrollRef}
              cellMinWidth={gridZoom}
              onColumnsChange={setLiveColumns}
              cellsPerRowRef={cellsPerRowRef}
              scrollApiRef={gridScrollApiRef}
              // Recompute columns whenever the grid pane is resized by a
              // layout change rather than a window resize — the right rail
              // showing/hiding or collapsing (it claims/releases its column)
              // is the main one. `railDataRight` already folds in rail
              // visibility + the pinned/collapsed width.
              layoutSignal={`${view.kind}|${leftEffectivePinned ? "lp" : "lc"}|${
                railShowing ? "rail" : "norail"
              }|${railDataRight ?? "none"}`}
              selectedRecordId={selectedRecordId}
              fixtureBacking={fixtureBacking}
              projectCoverRecordsById={projectCoverRecordsById}
              appLabels={appLabels}
              onSelectCell={onSelectCell}
              duplicateSizzleProject={duplicateSizzleProject}
              openProjectContextMenu={openProjectContextMenu}
              openCaptureContextMenu={openCaptureContextMenu}
              preloadFullRes={preloadFullRes}
              hasMore={gridHasMore}
              isLoadingMore={gridIsLoadingMore}
              loadMore={loadMore}
              isTrashView={isTrashView}
              trashCapture={trashCapture}
              confirmBeforeTrash={confirmBeforeTrash}
              onDontAskAgainTrash={suppressTrashConfirm}
              restoreCaptureAction={restoreCaptureAction}
              purgeCaptureAction={purgeCaptureAction}
              familySizes={liveCountByFamily}
            />
          </SurfaceVisibleContext.Provider>
        </div>
        {showGridCopyPalette && stageRecord !== null ? (
          <GridCopyPalette
            record={stageRecord}
            copyPulses={copyPulses}
            onLocate={revealCapture}
            shortcutPlatform={shortcutPlatform}
          />
        ) : null}
        {error !== null && (
          <div className="psl__error" role="alert">
            Failed to load library: {error}{" "}
            <button
              type="button"
              className="psl__action-error-retry"
              onClick={() => { void refreshLibrary(); }}
            >
              Retry
            </button>
          </div>
        )}
        {captureContextMenu !== null ? (
          <LibraryCaptureContextMenu
            menu={captureContextMenu}
            onClose={closeCaptureContextMenu}
            // Every callback below routes to the SAME function the
            // tile's own affordance calls — no parallel implementation,
            // and in particular no second copy path (see
            // clipboard-copy.ts).
            onEdit={() => onSelectCell(captureContextMenu.capture, "edit-cta")}
            onDuplicate={(mode, withEdits) => {
              const record = fixtureBacking.recordFor(captureContextMenu.capture.id);
              if (record === null) return;
              void duplicateRecord(record, {
                mode,
                // No edits: the two copies are the same, so take the whole bundle.
                withEdits: withEdits ?? true,
                remember: withEdits !== null
              });
            }}
            onCopyPreset={(preset) => {
              copyImagePreset(captureContextMenu.recordId, preset);
              setCopyPulses((current) => ({ ...current, [preset]: current[preset] + 1 }));
            }}
            onSaveFile={() => {
              const captureId = captureContextMenu.recordId;
              void (async () => {
                const result = await dispatch("capture:saveAs", {
                  captureId,
                  preset: "high"
                });
                // The handler deliberately distinguishes a CANCELLED save
                // sheet (`ok({ path: null })`) from a FAILED one, so stay
                // silent on both cancel and success — only a real failure
                // gets a banner. Dropping the Result here is what made
                // every main-process error a silent no-op.
                if (!result.ok) {
                  setActionError({
                    message: `Couldn’t save the file — ${result.error.message}`
                  });
                }
              })();
            }}
            onReveal={() => {
              void dispatch("capture:reveal", { captureId: captureContextMenu.recordId });
            }}
            onToggleCart={() => {
              void dispatch("cart:toggle", { captureId: captureContextMenu.recordId });
            }}
            onTrash={() => trashCaptureConfirmed(captureContextMenu.capture.id)}
            onUngroup={
              captureContextMenu.setId !== null
                ? () => ungroupSetById(captureContextMenu.setId!)
                : undefined
            }
            onRestore={() => restoreCaptureById(captureContextMenu.recordId)}
            onPurge={() => purgeCaptureById(captureContextMenu.recordId)}
          />
        ) : null}
        {projectContextMenu !== null ? (
          <LibraryProjectContextMenu
            menu={projectContextMenu}
            onClose={closeProjectContextMenu}
            onOpenProject={(projectId) => {
              closeProjectContextMenu();
              openSizzleProject(projectId);
            }}
            onDuplicateProject={(projectId) => {
              closeProjectContextMenu();
              duplicateSizzleProject(projectId);
            }}
          />
        ) : null}
      </main>

      {/* Stage — Focus mode opens it inside a native <dialog> with
          showModal(); Reel mode renders it in-flow with the filmstrip
          on top via the `aboveStageSlot` prop. The discriminated
          union ensures selectedRecord is non-null at this point
          because focus + reel both require a non-null
          selectedRecordId in the type. */}
      {(view.kind === "focus" || view.kind === "reel") && stageRecord !== null && (
        <Stage
          view={view}
          record={stageRecord}
          dismissible={view.kind === "focus"}
          dispatch={viewDispatch}
          prevRecordId={prevRecordId}
          nextRecordId={nextRecordId}
          videoTrim={videoTrim}
          tool={tool}
          onToolChange={setTool}
          toolState={liftedToolState}
          blurStyle={blurStyle}
          onBlurStyleChange={setBlurStyle}
          onSelectionChange={setSelectedLayerIds}
          onLayersApi={setLayersApi}
          selectedLayerIds={selectedLayerIds}
          layersApi={layersApi}
          {...(activeGroupMembers !== null && activeGroupMemberRecord !== null
            ? {
                belowStageSlot: (
                  <GroupFilmstrip
                    members={activeGroupMembers}
                    activeMemberId={activeGroupMemberRecord.id}
                    onSelectMember={setActiveSetMemberId}
                    onRemoveFromGroup={removeSetMemberById}
                    onTrashMember={trashSetMemberById}
                    confirmBeforeTrash={confirmBeforeTrash}
                    onDontAskAgainTrash={suppressTrashConfirm}
                  />
                )
              }
            : {})}
          {...(view.kind === "reel"
            ? {
                aboveStageSlot: (
                  <section className="psl__reel-wrap">
                    <div className="psl__reel-hdr">
                      <span className="psl__reel-title">
                        Timeline · {summarizeLibraryFilter(activeFilter, resolveAppLabel)}
                      </span>
                      <span className="psl__reel-hint" aria-hidden="true">
                        scrub <b>{reelBackChord} / {reelForwardChord}</b>
                      </span>
                    </div>
                    <div className="psl__reel" ref={reelScrollerRef}>
                      {grouped.map((g) => (
                        <div key={g.day} className="psl__reel-day">
                          <div className="psl__reel-day-label">
                            {g.date.length > 0 ? `${g.day} · ${g.date}` : g.day}
                          </div>
                          <div className="psl__reel-day-frames">
                            {g.items.map((c) => {
                              // Resolve the underlying CaptureRecord so the
                              // `data-frame-id` and `is-selected` checks
                              // both pivot on the record UUID — the same
                              // identity that `view.selectedRecordId`
                              // carries. Using `c.id` (numeric fixture
                              // sequence) here would break the
                              // `[data-frame-id="${selectedRecordId}"]`
                              // selector in the scrollIntoView effect AND
                              // the visual `is-selected` highlight on
                              // ←/→ navigation (which dispatches NAVIGATE
                              // against the record id, not the fixture).
                              const record = fixtureBacking.recordFor(c.id);
                              const project = fixtureBacking.projectFor(c.id);
                              const coverCaptureId =
                                project === null
                                  ? null
                                  : resolveSizzleProjectCoverCaptureId(project);
                              const coverRecord =
                                coverCaptureId === null
                                  ? null
                                  : projectCoverRecordsById.get(coverCaptureId) ??
                                    fixtureBacking.recordById(coverCaptureId);
                              const recordId = record?.id ?? null;
                              const isSelected = recordId === selectedRecordId;
                              const isGroupFrame = isCollapsedGroupRecord(record);
                              return (
                                <button
                                  key={c.id}
                                  data-frame-id={recordId ?? ""}
                                  data-set-id={isGroupFrame ? record.set_id : undefined}
                                  className={
                                    "psl__frame" +
                                    (isSelected ? " is-selected" : "") +
                                    (c.hasAlpha ? " psl__frame--alpha" : "") +
                                    (isGroupFrame ? " psl__frame--group" : "")
                                  }
                                  onClick={() => onSelectFrame(c)}
                                  onFocus={revealKeyboardFocusedFrame}
                                >
                                  <CellThumb
                                    capture={c}
                                    record={record}
                                    project={project}
                                    projectCoverRecord={coverRecord}
                                    width={140}
                                  />
                                  <DuplicateTileProgress sourceId={record?.id} />
                                  <span className="psl__frame-num">
                                    <FamilyGlyph record={record} familySizes={liveCountByFamily} />
                                    {c.time}
                                  </span>
                                  <span className="psl__frame-app">
                                    <AppIcon app={c.app} size={8} name={appLabels[c.app]} bundleId={c.bundleId ?? undefined} />
                                  </span>
                                  {record !== null &&
                                    (isTrashView ? (
                                      <span className="psl__frame-actions">
                                        <span
                                          role="button"
                                          tabIndex={-1}
                                          className="psl__frame-trash psl__frame-trash--restore"
                                          data-tip="Restore from Trash"
                                          aria-label="Restore from Trash"
                                          onClick={(e) => restoreCaptureAction(c.id, e)}
                                        >
                                          <PsIcon name="restore" size={12} line={1.2} />
                                        </span>
                                        <span
                                          role="button"
                                          tabIndex={-1}
                                          className="psl__frame-trash psl__frame-trash--purge"
                                          data-tip="Delete permanently"
                                          aria-label="Delete permanently"
                                          onClick={(e) => purgeCaptureAction(c.id, e)}
                                        >
                                          <PsIcon name="purge" size={12} line={1.2} />
                                        </span>
                                      </span>
                                    ) : (
                                      <DeleteConfirm
                                        message={
                                          isGroupFrame
                                            ? `Move group of ${record.set_count} captures to Trash?`
                                            : "Move to Trash?"
                                        }
                                        detail={
                                          isGroupFrame
                                            ? `All ${record.set_count} captures can be restored with Undo.`
                                            : "You can undo this."
                                        }
                                        placement="left"
                                        enabled={confirmBeforeTrash}
                                        onDontAskAgain={suppressTrashConfirm}
                                        onConfirm={() => trashCapture(c.id)}
                                      >
                                        {(trigger) => (
                                          <span
                                            role="button"
                                            tabIndex={-1}
                                            className="psl__frame-trash"
                                            data-tip={isGroupFrame ? "Move group to Trash" : "Move to Trash"}
                                            aria-label={isGroupFrame ? "Move group to Trash" : "Move to Trash"}
                                            {...trigger}
                                          >
                                            <PsIcon name="trash" size={12} line={1.2} />
                                          </span>
                                        )}
                                      </DeleteConfirm>
                                    ))}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )
              }
            : {})}
        />
      )}

      {/* Detail rail. Shows metadata + Codex caption + L/M/H export row
          + action row. In focus/reel it's always present; in Grid it
          occupies the column only when pinned or the cart is non-empty
          — never as a side-effect of selection. Lives in the third
          grid column (360px pinned / 38px collapsed via data-right). */}
      {railShowing ? (
        <DetailRail
          view={view}
          record={stageRecord}
          // The LIVE trim range, not the persisted one — see the
          // `videoTrim` comment above. Null when the selection isn't a
          // video (the rail's video branch is inert then anyway).
          videoTrimRange={selectedVideo === null ? null : videoTrim.range}
          videoTrimSegments={selectedVideo === null ? undefined : videoTrim.exportSegments}
          copyPulses={copyPulses}
          // Use the EFFECTIVE pin, not the raw one, so the rail's own render
          // (activity-bar spine + hover-pop when unpinned) matches the
          // `data-right` column width. Without this they disagree when narrow:
          // the column collapses to 38px but DetailRail still paints its full
          // panel, which then bleeds out past the window's right edge.
          pinned={railEffectivePinned}
          onPinChange={setRightPinned}
          activeTab={rightActiveTab}
          onActiveTabChange={setRightActiveTab}
          onTrash={
            activeGroupMembers !== null
              ? trashSetMemberById
              : deleteCaptureById
          }
          onRestore={restoreCaptureById}
          onPurge={purgeCaptureById}
          confirmBeforeTrash={confirmBeforeTrash}
          onDontAskAgainTrash={suppressTrashConfirm}
          onCartJumpTo={jumpToCapture}
          onCartTrashAll={trashCartCaptures}
          onCartSavedAsGroup={handleCartSavedAsGroup}
          gridActiveTab={gridActiveTab}
          onGridActiveTabChange={setGridActiveTab}
          selectedLayerIds={selectedLayerIds}
          layersApi={layersApi}
          shortcutPlatform={shortcutPlatform}
          families={captureFamilies}
          onSelectFamilyMember={selectFamilyMember}
          onFilterFamily={filterToFamily}
          duplicatePrefs={duplicatePrefs}
          onOpenEnrichmentRepair={openFailedEnrichmentRepair}
          enrichmentFailedCount={enrichmentRepairCounts?.failed ?? null}
          onDuplicate={(record, request) => {
            void duplicateRecord(record, request);
          }}
          group={
            selectedSetId !== null &&
            activeGroupMembers !== null &&
            activeGroupMemberRecord !== null
              ? ({
                  setId: selectedSetId,
                  members: activeGroupMembers,
                  activeMemberId: activeGroupMemberRecord.id,
                  onSelectMember: setActiveSetMemberId,
                  onOpenMember: (memberId) => {
                    setActiveSetMemberId(memberId);
                    if (view.kind === "grid" && selectedRecord !== null) {
                      viewDispatch({
                        type: "OPEN_FOCUS",
                        recordId: selectedRecord.id,
                        returnAnchor: {
                          scrollTop: gridScrollRef.current?.scrollTop ?? 0,
                          cellId: selectedRecord.id
                        }
                      });
                    }
                  },
                  onRemoveMember: removeSetMemberById,
                  onTrashMember: trashSetMemberById,
                  onTrashGroup: () => trashGroupById(selectedSetId, selectedRecord?.id),
                  onUngroup: () => ungroupSetById(selectedSetId)
                } satisfies DetailRailGroupProps)
              : null
          }
        />
      ) : null}

      {/* Capture soft-delete Undo toast — lower-left, in the shared
          app-toast-stack so it stacks with the update/access banners and
          stays clear of the bottom-right post-capture float-over. Backs the
          same restore that ⌘Z / Edit ▸ Undo triggers. */}
      {lastDeleted !== null &&
        createPortal(
          <UndoToast
            key={lastDeleted.ids.join(",")}
            message={
              lastDeleted.ids.length === 1
                ? "Moved to Trash"
                : `Moved ${lastDeleted.ids.length} to Trash`
            }
            durationMs={UNDO_TOAST_MS}
            disabled={captureMutationBusy}
            onUndo={() => undoDelete(lastDeleted.ids)}
            onDismiss={clearLastDeleted}
          />,
          document.querySelector(".app-toast-stack") ?? document.body
        )}

      {/* Background video duplicates: one progress row per copy, with
          Cancel, in the same lower-left stack. */}
      <DuplicateProgressToasts onCancel={cancelDuplicateJob} />

      {/* AI re-run of failed / never-run snaps. The toast is the dialog
          collapsed: clicking it opens the dialog again. */}
      {enrichmentRepair !== null ? (
        <EnrichmentRepairDialog
          key={enrichmentRepair.key}
          job={enrichmentRepairJob}
          request={enrichmentRepair.request}
          providerLabel={enrichmentProviderLabel}
          aiEnabled={aiEnabled}
          altModifierLabel={altModifierLabel}
          onJobChange={setEnrichmentRepairJob}
          onEnableAi={toggleAiEnabled}
          onShowCapture={showRepairFailure}
          onClose={() => setEnrichmentRepair(null)}
        />
      ) : enrichmentRepairJob !== null ? (
        <EnrichmentRepairToast
          job={enrichmentRepairJob}
          onOpen={openEnrichmentRepair}
          onCancel={(jobId) => {
            void dispatch("codex:repair:cancel", { jobId }).then((result) => {
              if (result.ok) setEnrichmentRepairJob(result.value);
            });
          }}
          onDismiss={(jobId) => {
            setEnrichmentRepairJob(null);
            void dispatch("codex:repair:dismiss", { jobId });
          }}
        />
      ) : null}
      {enrichmentRecovery !== null && !enrichmentRepairOpen && enrichmentRepairJob?.state !== "running" ? (
        <EnrichmentRecoveryToast
          providerLabel={enrichmentProviderLabel}
          failed={enrichmentRecovery.failed}
          windowLabel={repairWindowToken(
            { kind: "range", since: enrichmentRecovery.downSince, until: enrichmentRecovery.upAt },
            Date.now()
          )}
          onRerun={() => {
            openEnrichmentRepairWith({
              statuses: ["failed"],
              window: { since: enrichmentRecovery.since, until: enrichmentRecovery.until }
            });
            dismissEnrichmentRecovery();
          }}
          onDismiss={dismissEnrichmentRecovery}
        />
      ) : null}

      {/* Result-aware action failures stay visible over Grid, Focus, and
          Reel. Mutation failures carry a direct retry that targets only the
          ids whose command (or cart cleanup) failed. */}
      {actionError !== null &&
        createPortal(
          <aside className="psl__error psl__action-error" role="alert" aria-live="assertive">
            <span className="psl__action-error-message">{actionError.message}</span>
            <span className="psl__action-error-actions">
              {actionError.retry !== undefined ? (
                <button
                  type="button"
                  className="psl__action-error-retry"
                  onClick={() => {
                    const retry = actionError.retry;
                    setActionError(null);
                    retry?.();
                  }}
                >
                  {actionError.retryLabel ?? "Retry"}
                </button>
              ) : null}
              <button
                type="button"
                className="psl__action-error-dismiss"
                aria-label="Dismiss action error"
                onClick={() => setActionError(null)}
              >
                Dismiss
              </button>
            </span>
          </aside>,
          document.querySelector(".app-toast-stack") ?? document.body
        )}

      {/* The grid cart no longer has a separate rail — DetailRail hosts it
          as a Cart tab (with a cart-only mode when nothing is selected),
          so it's collapsible via the layout toggle and dismissable. */}

      <footer className="psl__status">
        <div className="psl__status-l">
          <div className="psl__storage" ref={storagePanelRef}>
            <button
              ref={storageTriggerRef}
              className="psl__storage-trigger"
              type="button"
              aria-haspopup="dialog"
              aria-expanded={storagePanelOpen}
              onClick={() => setStoragePanelOpen((open) => !open)}
            >
              <span className="a" aria-hidden="true">●</span>
              <span>{storageLabel}</span>
            </button>
            {storagePanelOpen ? (
              <div
                ref={storagePopoverRef}
                className="psl__storage-popover"
                role="dialog"
                aria-label="Storage usage"
              >
                {storage.error !== null ? (
                  <div className="psl__storage-error">{storage.error}</div>
                ) : null}
                <div className="psl__storage-row">
                  <div>
                    <span>App Cache</span>
                    <small>Chromium Cache + Code Cache</small>
                  </div>
                  <b>{formatBytes(appCacheBytes)}</b>
                  <button
                    type="button"
                    disabled={storageBusy}
                    onClick={() => void storage.clearAppCache()}
                  >
                    {storage.workingAction === "app-cache" ? "Clearing" : "Clear"}
                  </button>
                </div>
                <div className="psl__storage-row">
                  <div>
                    <span>Render Sizes Cache</span>
                    <small>Rebuilds as thumbnails are needed</small>
                  </div>
                  <b>{formatBytes(storage.snapshot?.renderCache.bytes ?? 0)}</b>
                  <span className="psl__storage-actions">
                    <button
                      type="button"
                      disabled={storageBusy}
                      onClick={() => void storage.maintainRenderCache("trim")}
                    >
                      {storage.workingAction === "render-trim" ? "Trimming" : "Trim"}
                    </button>
                    <button
                      type="button"
                      disabled={storageBusy}
                      onClick={() => void storage.maintainRenderCache("clear")}
                    >
                      {storage.workingAction === "render-clear" ? "Clearing" : "Clear"}
                    </button>
                  </span>
                </div>
                <div className="psl__storage-row">
                  <div>
                    <span>Capture folders</span>
                    <small>
                      {sourceSnapCount} snaps · new →{" "}
                      {capturesFolderDisplayPath(
                        window.pwrsnapApi?.platform,
                        capturesDisplay.location,
                        capturesDisplay.overridden
                      )}
                    </small>
                  </div>
                  <b>
                    {formatBytes(
                      storage.snapshot?.sourceCaptures.bytes ??
                        storage.summary?.sourceCaptures.bytes ??
                        0
                    )}
                  </b>
                </div>
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className={
              "psl__ai-toggle" +
              (aiEnabled ? " is-on" : "") +
              (enrichmentProviderAvailable === false ? " is-configure" : "")
            }
            role="switch"
            aria-checked={aiEnabled}
            disabled={aiToggleBusy}
            title={
              enrichmentProviderAvailable === false && !aiEnabled
                ? "Open AI Providers settings to configure Codex, Gemini, or another provider"
                : aiEnabled
                ? `Turn off automatic ${enrichmentProviderLabel} enrichment for new captures`
                : `Turn on automatic ${enrichmentProviderLabel} enrichment for new captures`
            }
            onClick={toggleAiEnabled}
          >
            <span className="psl__ai-toggle-track" aria-hidden="true">
              <span className="psl__ai-toggle-thumb" />
            </span>
            <span>
              {enrichmentProviderAvailable === false && !aiEnabled ? (
                <>
                  Configure <b>AI</b>
                </>
              ) : (
                <>
                  {enrichmentProviderLabel} enrich <b>{aiEnabled ? "on" : "off"}</b>
                </>
              )}
            </span>
          </button>
          {enrichmentRepairJob?.state === "running" ? (
            <button
              type="button"
              className="psl__ai-repair is-running"
              aria-haspopup="dialog"
              aria-label={`Re-running AI, ${enrichmentRepairJob.processed} of ${enrichmentRepairJob.total}`}
              data-tip="Show the AI re-run"
              onClick={openEnrichmentRepair}
            >
              <span>
                Re-running{" "}
                <b>
                  {enrichmentRepairJob.processed.toLocaleString()}/{enrichmentRepairJob.total.toLocaleString()}
                </b>
              </span>
              <span className="psl__ai-repair-bar" aria-hidden="true">
                <RepairSplitBar job={enrichmentRepairJob} small />
              </span>
            </button>
          ) : aiEnabled && (enrichmentRepairCounts?.failed ?? 0) > 0 ? (
            <button
              type="button"
              className="psl__ai-repair has-failed"
              aria-haspopup="dialog"
              data-tip={`AI failed on ${enrichmentRepairCounts?.failed.toLocaleString()} ${
                enrichmentRepairCounts?.failed === 1 ? "snap" : "snaps"
              }`}
              data-tip-detail="Re-run AI on them"
              onClick={openFailedEnrichmentRepair}
            >
              <b>{enrichmentRepairCounts?.failed.toLocaleString()}</b> failed · Re-run…
            </button>
          ) : aiEnabled ? (
            <button
              type="button"
              className="psl__ai-repair"
              aria-haspopup="dialog"
              data-tip="Re-run AI on snaps it failed on or never read"
              onClick={openEnrichmentRepair}
            >
              Re-run AI…
            </button>
          ) : null}
        </div>
        <div className="psl__status-r">
          {/* Grid zoom stepper — the discoverable, labeled face of pinch-to-
              zoom. Both drive the SAME `gridZoom` target via `stepGridZoomBy`,
              so they stay in sync; this just shows the live resolved column
              count and lets you step without the gesture. `−` zooms in (fewer,
              larger), `+` zooms out (more, smaller); disabled at the ladder
              ends. Grid view only — the count is meaningless in reel/focus. */}
          {view.kind === "grid" ? (
            <div className="psl__colnudge" role="group" aria-label="Grid columns">
              <button
                type="button"
                className="psl__colnudge-btn"
                data-tip="Fewer, larger thumbnails"
                aria-label="Fewer columns"
                disabled={gridZoom >= GRID_ZOOM_MAX}
                onClick={() => stepGridZoomBy(1)}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="psl__colnudge-count" aria-live="polite">
                {liveColumns} {liveColumns === 1 ? "col" : "cols"}
              </span>
              <button
                type="button"
                className="psl__colnudge-btn"
                data-tip="More, smaller thumbnails"
                aria-label="More columns"
                disabled={gridZoom <= GRID_ZOOM_MIN}
                onClick={() => stepGridZoomBy(-1)}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
          ) : null}
          <span className="psl__runtime-label" title={appBuildTitle}>
            <b>{appBuildLabel}</b>
          </span>
        </div>
      </footer>
      {aiConsentDialogOpen ? (
        <AiConsentDialog
          onCancel={() => setAiConsentDialogOpen(false)}
          onAccept={acceptAiConsent}
        />
      ) : null}
    </div>
    </DuplicateJobsContext.Provider>
    );
  }
}

// ── Virtualized day-grouped grid (row-level) ─────────────────────
//
// Row-level virtualization: each virtual item is either a day-section
// header OR a single grid-row of cellsPerRow cells. DOM cell count is
// bounded by `(visibleRows + overscan) × cellsPerRow` regardless of
// how many captures live in any single day.
//
// We tried day-level virtualization first (one virtual item per
// day-group). At 10k captures with maxPerDay=200, a single heavy day
// entering the overscan would mount 200 cells at once, and the
// renderer choked on layout work even with content-visibility:auto.
// Row-level virt caps the per-frame mount count regardless of day
// shape.
//
// `cellsPerRow` is computed from container width via ResizeObserver
// — matches the original CSS `repeat(auto-fill, minmax(180px, 1fr))`
// behavior. The flat row list rebuilds when cellsPerRow changes.
//
// `measureElement` corrects estimateSize after first render so the
// scrollbar tracks correctly.

const HEADER_ESTIMATE_PX = 60;
// Per-cell-row height estimate for the virtualizer, derived from the zoom
// level rather than a fixed constant: the thumbnail is 16:10, plus a fixed
// chunk of metadata/padding/gap chrome below it. measureElement corrects
// the exact height after first paint, but a zoom-aware estimate keeps the
// pre-measure layout and scrollbar close across the ~3× zoom range — a flat
// 280 (tuned for the 180px level) badly over-/under-shot the extremes.
// `cellMinWidth` is the TARGET column width and real cells land within
// ~±0.5/N of it (round-to-nearest), so this estimate is close on average;
// measureElement corrects any drift after first paint. At the 180px default
// this yields ~280, matching the historical constant.
const CELL_THUMB_ASPECT = 10 / 16; // thumbnail height / width
const CELL_ROW_CHROME_PX = 168; // meta + padding + gap below the thumbnail
function cellRowEstimatePx(cellMinWidth: number): number {
  return Math.round(cellMinWidth * CELL_THUMB_ASPECT) + CELL_ROW_CHROME_PX;
}
// The cell min-width is no longer a constant — it's the sticky grid-zoom
// level (settings.library.gridZoom, default GRID_ZOOM_DEFAULT=180, which
// matches the historical CSS `minmax(180px, 1fr)`), threaded in as the
// `cellMinWidth` prop and stepped by pinch-to-zoom.
const CELL_GAP = 12;
const CELL_GAP_DAY_END = 18; // .psl__grid padding-bottom in the original single-grid layout
// Approximate rendered grid-cell row height (cell box ~240px +
// CELL_GAP). Only used to estimate rows-per-page for PageUp/PageDown
// keyboard nav, so a rough value is fine.
const GRID_ROW_EST_PX = 252;
const GRID_HORIZONTAL_PADDING = 18;
// Grid column-count math (round-to-nearest-target, narrow-pane floor,
// hard-min cap) lives in ../../lib/gridColumns (DOM-free, unit-tested).
// `useCellsPerRow` below measures the pane and calls resolveColumnCount.
/** Horizontal pixels from the reel's right edge at which to fire
 *  `loadMore`. ~3 viewport-widths of frames at typical filmstrip
 *  scroll speeds buys enough lead time for the next keyset page to
 *  land before the user runs out of frames. */
const REEL_LOADMORE_THRESHOLD_PX = 3000;

type DayGroup = ReturnType<typeof groupByDay>[number];

type CellAction = (captureId: number, event: ReactMouseEvent) => void;
// Trash is gated behind a confirm popover (DeleteConfirm), which owns the
// click + stopPropagation, so the action only needs the capture id.
type TrashAction = (captureId: number) => void;

type LibraryRow =
  | { kind: "header"; day: string; date: string; count: number }
  | {
      kind: "cells";
      cells: DayGroup["items"];
      /** True when this is the FIRST cell-row of its day-group. Those
       *  rows keep `.psl__grid`'s CSS `padding-top: 14px` — the
       *  UNPAINTED breathing room below the day banner where a
       *  selected cell's 1px box-shadow ring renders (see the
       *  `.psl__grid` comment in library.css). Every other row inlines
       *  `paddingTop: 0`; applying it to first-in-day rows too was a
       *  virtualization-refactor regression that clipped the top of
       *  the selection ring under the banner's painted background. */
      isFirstInDay: boolean;
      /** True when this is the last cell-row of its day-group. The
       *  renderer adds extra padding-bottom on these so the visual gap
       *  to the next day-header matches the original single-grid
       *  layout (12px between rows in same day, 18px after last row
       *  of day). Without this distinction, days look 6px tighter. */
      isLastInDay: boolean;
    };

type GridScrollApi = {
  /** Scroll the (possibly virtualized-out) cell for `captureId` into
   *  view. Returns false when no row matches (e.g. not loaded yet). */
  scrollToId: (captureId: string) => boolean;
};

type VirtualizedGridProps = {
  grouped: DayGroup[];
  scrollElement: React.RefObject<HTMLDivElement | null>;
  /** Target cell width in px (the sticky grid-zoom level). The grid renders
   *  the column count whose cell width is closest to this (round-to-target;
   *  see resolveColumnCount). */
  cellMinWidth: number;
  /** Notified with the resolved column count whenever it changes, so the
   *  status-bar +/- stepper can display the live number. */
  onColumnsChange: (columns: number) => void;
  /** Mirrors the measured cells-per-row up to Library so the keyboard
   *  grid-nav (↑/↓ by a row) can read it without re-measuring. */
  cellsPerRowRef: React.RefObject<number>;
  /** VirtualizedGrid publishes its imperative scroll handle here so
   *  Library can jump to an off-screen capture (cart item click). */
  scrollApiRef: React.RefObject<GridScrollApi | null>;
  /** Changes whenever the surrounding layout resizes the grid pane (cart
   *  rail open/close, left bar pin, view mode). Forces a synchronous
   *  column recompute — the ResizeObserver alone misses the pane shrink
   *  when the cart rail claims its column, leaving cells crammed too
   *  small (the "4 tiny columns under the cart" bug). */
  layoutSignal: string;
  selectedRecordId: string | null;
  fixtureBacking: FixtureBackedRecords;
  projectCoverRecordsById: Map<string, CaptureRecord>;
  appLabels: Record<string, string>;
  onSelectCell: (c: Capture, trigger: CellTrigger) => void;
  duplicateSizzleProject: (projectId: string, event?: ReactMouseEvent<HTMLElement>) => void;
  openProjectContextMenu: (
    projectId: string,
    projectName: string,
    event: ReactMouseEvent<HTMLElement>
  ) => void;
  openCaptureContextMenu: (capture: Capture, event: ReactMouseEvent<HTMLElement>) => void;
  preloadFullRes: (record: CaptureRecord | null) => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMore: () => Promise<void>;
  isTrashView: boolean;
  trashCapture: TrashAction;
  confirmBeforeTrash: boolean;
  onDontAskAgainTrash: () => void;
  restoreCaptureAction: CellAction;
  purgeCaptureAction: CellAction;
  /** familyId → live member count, for the ⧉ N glyph. */
  familySizes: ReadonlyMap<string, number>;
};

type ToolbarTier =
  | "wide"
  | "narrow"
  | "tight"
  | "compact"
  | "small"
  | "minimal"
  | "tiny";

const TOOLBAR_TIER_RANK: Readonly<Record<ToolbarTier, number>> = {
  wide: 0,
  narrow: 1,
  tight: 2,
  compact: 3,
  small: 4,
  minimal: 5,
  tiny: 6
};

const TOOLBAR_BREAKPOINTS = [1024, 960, 840, 720, 640, 560] as const;
/** Width the in-toolbar menu bar spends before any control gets a pixel.
 *  Charged on every platform that paints `AppMenuBar` — see
 *  `menuBarIsInToolbar`. */
const IN_TOOLBAR_MENU_BAR_RESERVE_PX = 300;

function toolbarTierForWidth(width: number, reservePx: number): ToolbarTier {
  // Treat that fixed menu as already-spent width; otherwise a 1218px VM
  // viewport selects the wide tier even though the controls have only about
  // 918px available and visibly crowd one another.
  const availableWidth = width - reservePx;
  if (availableWidth <= 560) return "tiny";
  if (availableWidth <= 640) return "minimal";
  if (availableWidth <= 720) return "small";
  if (availableWidth <= 840) return "compact";
  if (availableWidth <= 960) return "tight";
  if (availableWidth <= 1024) return "narrow";
  return "wide";
}

function inToolbarMenuReservePx(): number {
  return menuBarIsInToolbar(window.pwrsnapApi?.platform) ? IN_TOOLBAR_MENU_BAR_RESERVE_PX : 0;
}

/** Atomic responsive-toolbar tier. The renderer viewport is the Library
 *  content width (DevTools-docked included). All breakpoint listeners read
 *  the same live width and commit one tier, so a fast drag can never render
 *  a mixture such as `small` capture buttons with pre-`narrow` search.
 *
 *  `for: "layout"` drops the in-toolbar menu reserve: that menu spends
 *  width in the top bar row only, so charging it to the columns below would
 *  shift every column breakpoint 300px wider on Windows and Linux. */
function useToolbarTier(options: { for: "toolbar" | "layout" } = { for: "toolbar" }): ToolbarTier {
  const chargeMenu = options.for === "toolbar";
  const [tier, setTier] = useState<ToolbarTier>(() =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? "wide"
      : toolbarTierForWidth(window.innerWidth, chargeMenu ? inToolbarMenuReservePx() : 0)
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const responsiveReserve = chargeMenu ? inToolbarMenuReservePx() : 0;
    const queries = TOOLBAR_BREAKPOINTS.map((width) =>
      window.matchMedia(`(max-width: ${width + responsiveReserve}px)`)
    );
    const onChange = (): void =>
      setTier(toolbarTierForWidth(window.innerWidth, responsiveReserve));
    onChange();
    for (const query of queries) query.addEventListener("change", onChange);
    return () => {
      for (const query of queries) query.removeEventListener("change", onChange);
    };
  }, [chargeMenu]);
  return tier;
}

/** Compute how many cells fit per row at the current container width.
 *  Defaults to 4 if the container hasn't measured yet.
 *
 *  Stickiness on display:none — when the grid is hidden during focus
 *  mode (`.psl[data-mode="focus"] .psl__grid-wrap { display: none }`),
 *  ResizeObserver fires with `clientWidth = 0` and naive math drops
 *  cellsPerRow to 1. flatRows then re-flattens to 10k cell-rows
 *  (one per cell), the virtualizer relayouts everything, and on
 *  focus close the user lands at a wildly different scroll position.
 *  Stack semantics — opening/closing focus shouldn't reflow the
 *  grid at all. Treat zero-width measurements as "no information"
 *  and keep the last computed value. */
function useCellsPerRow(
  scrollElement: React.RefObject<HTMLDivElement | null>,
  cellMinWidth: number,
  layoutSignal: string
): number {
  const [cellsPerRow, setCellsPerRow] = useState(4);
  // Live zoom read through a ref so `measure`'s identity stays stable (the
  // ResizeObserver attaches ONCE instead of churning on every pinch step).
  const cellMinWidthRef = useRef(cellMinWidth);

  const measure = useCallback((): void => {
    const el = scrollElement.current;
    if (el === null) return;
    const width = el.clientWidth;
    // Skip zero-width measurements (the grid is display:none in focus/reel).
    // Keeping the last value avoids churning flatRows + the virtualizer's
    // offset cache while the user is away from the grid.
    if (width <= 0) return;
    const inner = width - 2 * GRID_HORIZONTAL_PADDING;
    const next = resolveColumnCount(inner, cellMinWidthRef.current, CELL_GAP);
    setCellsPerRow((prev) => (prev === next ? prev : next));
  }, [scrollElement]);

  // Attach the ResizeObserver once the scroll element is mounted.
  //
  // This MUST be a passive `useEffect`, not `useLayoutEffect`. The scroll
  // element (`.psl__grid-wrap`) is an ANCESTOR of this component, and React
  // attaches a parent's ref AFTER running its descendants' layout effects
  // (bottom-up commit). So `scrollElement.current` is still null in a
  // useLayoutEffect here — the observer never attached and cellsPerRow was
  // stuck at its initial value (the long-standing "grid never drops columns"
  // bug). A passive effect runs after all refs are attached, so the element
  // is present. The virtualizer dodged this by reading the ref lazily.
  useEffect(() => {
    const el = scrollElement.current;
    if (el === null) return;
    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  // Re-measure synchronously when the zoom (pinch / the +/- stepper) or
  // surrounding layout changes the pane width (right rail show/hide/collapse,
  // left-bar pin, view mode). These fire after mount, when the ref is
  // populated, so the update lands before paint with no flash.
  useLayoutEffect(() => {
    cellMinWidthRef.current = cellMinWidth;
    measure();
  }, [cellMinWidth, layoutSignal, measure]);

  return cellsPerRow;
}


/**
 * Right-click menu for a CAPTURE tile. Every row here is a second door
 * to something the tile already does — the 28px hover buttons are no
 * longer the ONLY path to edit / trash, and copy / save / reveal /
 * cart, which had no tile affordance at all, become reachable without a
 * trip through the inspector.
 *
 * Deliberately NOT a new copy path: the Low/Med/High rows call
 * `copyImagePreset`, the same helper the DetailRail cards, the tray, the
 * float-over and ⌘1/2/3 use (see clipboard-copy.ts — per-surface
 * dispatch calls are exactly how PR #232 drifted two surfaces onto a
 * file URL). Same for the cart (`cart:toggle`) and the trash / restore /
 * purge actions, which are the tile's own handlers passed straight
 * through.
 */
function LibraryCaptureContextMenu({
  menu,
  onClose,
  onEdit,
  onDuplicate,
  onCopyPreset,
  onSaveFile,
  onReveal,
  onToggleCart,
  onTrash,
  onUngroup,
  onRestore,
  onPurge
}: {
  menu: CaptureContextMenuState;
  onClose: () => void;
  onEdit: () => void;
  /** `withEdits: null` — the snap has no edits, so there was no choice. */
  onDuplicate: (mode: DuplicateMode, withEdits: boolean | null) => void;
  onCopyPreset: (preset: CopyPreset) => void;
  onSaveFile: () => void;
  onReveal: () => void;
  onToggleCart: () => void;
  onTrash: () => void;
  onUngroup?: (() => void) | undefined;
  onRestore: () => void;
  onPurge: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useContextMenuDismiss(rootRef, onClose);
  // Self-subscribes to the cart for the Add/Remove label, exactly like
  // the per-tile checkbox does. The menu is short-lived, so the extra
  // subscriber costs nothing.
  const cart = useCart();
  const inCart = cart.captureIds.includes(menu.recordId);

  function run(action: () => void): () => void {
    return () => {
      onClose();
      action();
    };
  }

  // Which duplicate submenu is open. Asked only when there is a choice:
  // a snap with no edits copies the same either way.
  const [openSub, setOpenSub] = useState<DuplicateMode | null>(null);
  const closeSubTimerRef = useRef<number | null>(null);
  const cancelSubClose = useCallback((): void => {
    if (closeSubTimerRef.current === null) return;
    window.clearTimeout(closeSubTimerRef.current);
    closeSubTimerRef.current = null;
  }, []);
  useEffect(() => cancelSubClose, [cancelSubClose]);
  const offerChoice = menu.editSummary === null || menu.editSummary.hasEdits;
  const choices = duplicateChoiceLabels(menu.isVideo ? "video" : "image");
  const editsHint =
    menu.editSummary === null ? undefined : formatCaptureEditSummary(menu.editSummary);
  const flipSub =
    menu.x + CAPTURE_CONTEXT_MENU_WIDTH + CAPTURE_CONTEXT_SUBMENU_WIDTH > window.innerWidth;
  function duplicateRow(mode: DuplicateMode, label: string) {
    if (!offerChoice) {
      return (
        <button
          type="button"
          role="menuitem"
          className="psl__context-menu-row"
          onClick={run(() => onDuplicate(mode, null))}
        >
          {label}
        </button>
      );
    }
    return (
      <ContextSubmenuRow
        label={label}
        open={openSub === mode}
        onOpen={() => setOpenSub(mode)}
        onClose={() => setOpenSub((current) => (current === mode ? null : current))}
        flip={flipSub}
      >
        <ContextMenuChoiceRow
          label={choices.withEdits}
          hint={editsHint}
          onSelect={run(() => onDuplicate(mode, true))}
        />
        <ContextMenuChoiceRow
          label={choices.baseOnly}
          onSelect={run(() => onDuplicate(mode, false))}
        />
      </ContextSubmenuRow>
    );
  }

  return (
    <div
      ref={rootRef}
      className="psl__context-menu"
      role="menu"
      tabIndex={-1}
      style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
      onContextMenu={(event) => event.preventDefault()}
      onBlur={closeWhenFocusLeaves(onClose)}
      onMouseOver={(event) => {
        if (openSub === null) return;
        const target = event.target as Element;
        // Still on the open submenu, or its row: stay.
        const sub = target.closest(".psl__context-menu-sub");
        if (sub?.querySelector('[aria-expanded="true"]') != null) {
          cancelSubClose();
          return;
        }
        // Only another ROW counts as leaving. The menu's own padding is the
        // strip the pointer crosses from the row to the submenu; closing on
        // it shut the submenu before the pointer could reach it.
        if (target.closest('[role="menuitem"]') === null) return;
        if (closeSubTimerRef.current !== null) return;
        const leaving = openSub;
        closeSubTimerRef.current = window.setTimeout(() => {
          closeSubTimerRef.current = null;
          setOpenSub((current) => (current === leaving ? null : current));
        }, CAPTURE_CONTEXT_SUBMENU_CLOSE_DELAY_MS);
      }}
      aria-label={`${menu.capture.n} actions`}
    >
      {menu.isTrashed ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row"
            onClick={run(onReveal)}
          >
            {revealInFileManagerLabel(window.pwrsnapApi?.platform)}
          </button>
          <div className="psl__context-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row"
            onClick={run(onRestore)}
          >
            Restore
          </button>
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row is-danger"
            onClick={run(onPurge)}
          >
            Delete Permanently
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row"
            onClick={run(onEdit)}
          >
            Edit
          </button>
          {duplicateRow("edit-copy", "Edit a Copy")}
          {duplicateRow("duplicate", "Duplicate")}
          {/* Video has no Low/Med/High preset model (see
              `capture:presetMetrics`) and no `capture:saveAs` — its
              export lives in the inspector's six-card panel. */}
          {menu.isVideo ? null : (
            <>
              <div className="psl__context-menu-sep" role="separator" />
              {COPY_PRESET_ORDER.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  role="menuitem"
                  className="psl__context-menu-row"
                  onClick={run(() => onCopyPreset(preset))}
                >
                  {`Copy ${COPY_PRESET_LABELS[preset]}`}
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="psl__context-menu-row"
                onClick={run(onSaveFile)}
              >
                Save File…
              </button>
            </>
          )}
          <div className="psl__context-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row"
            onClick={run(onReveal)}
          >
            {revealInFileManagerLabel(window.pwrsnapApi?.platform)}
          </button>
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row"
            onClick={run(onToggleCart)}
          >
            {inCart ? "Remove from Cart" : "Add to Cart"}
          </button>
          <div className="psl__context-menu-sep" role="separator" />
          {menu.setId !== null && onUngroup !== undefined ? (
            <button
              type="button"
              role="menuitem"
              className="psl__context-menu-row"
              onClick={run(onUngroup)}
            >
              {`Ungroup (${menu.setCount} snaps)`}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="psl__context-menu-row is-danger"
            onClick={run(onTrash)}
          >
            {menu.setId !== null ? `Move Group to Trash (${menu.setCount})` : "Move to Trash"}
          </button>
        </>
      )}
    </div>
  );
}

function LibraryProjectContextMenu({
  menu,
  onClose,
  onOpenProject,
  onDuplicateProject
}: {
  menu: ProjectContextMenuState;
  onClose: () => void;
  onOpenProject: (projectId: string) => void;
  onDuplicateProject: (projectId: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useContextMenuDismiss(rootRef, onClose);

  return (
    <div
      ref={rootRef}
      className="psl__context-menu"
      role="menu"
      tabIndex={-1}
      style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
      onContextMenu={(event) => event.preventDefault()}
      onBlur={closeWhenFocusLeaves(onClose)}
      aria-label={`${menu.projectName} actions`}
    >
      <button
        type="button"
        role="menuitem"
        className="psl__context-menu-row"
        onClick={() => onOpenProject(menu.projectId)}
      >
        Open
      </button>
      <button
        type="button"
        role="menuitem"
        className="psl__context-menu-row"
        onClick={() => onDuplicateProject(menu.projectId)}
      >
        Duplicate
      </button>
    </div>
  );
}

function VirtualizedGrid({
  grouped,
  scrollElement,
  cellMinWidth,
  onColumnsChange,
  cellsPerRowRef,
  scrollApiRef,
  layoutSignal,
  selectedRecordId,
  fixtureBacking,
  projectCoverRecordsById,
  appLabels,
  onSelectCell,
  duplicateSizzleProject,
  openProjectContextMenu,
  openCaptureContextMenu,
  preloadFullRes,
  hasMore,
  isLoadingMore,
  loadMore,
  isTrashView,
  trashCapture,
  confirmBeforeTrash,
  onDontAskAgainTrash,
  restoreCaptureAction,
  purgeCaptureAction,
  familySizes
}: VirtualizedGridProps) {
  const cellsPerRow = useCellsPerRow(scrollElement, cellMinWidth, layoutSignal);
  // Mirror the measured value up to Library for keyboard grid-nav + the
  // status-bar stepper's column readout.
  useEffect(() => {
    cellsPerRowRef.current = cellsPerRow;
    onColumnsChange(cellsPerRow);
  }, [cellsPerRow, cellsPerRowRef, onColumnsChange]);

  // Flatten day-groups → 1-D row list. Each header gets one row;
  // each day's items are sliced into rows of cellsPerRow. Memoized
  // on (grouped, cellsPerRow); pure scroll doesn't recompute.
  // Track header indexes too so the sticky-header rangeExtractor
  // can pin the active header without re-walking flatRows on every
  // scroll event.
  const { flatRows, headerIndexes } = useMemo<{
    flatRows: LibraryRow[];
    headerIndexes: number[];
  }>(() => {
    const rows: LibraryRow[] = [];
    const headers: number[] = [];
    for (const g of grouped) {
      headers.push(rows.length);
      rows.push({ kind: "header", day: g.day, date: g.date, count: g.items.length });
      const cellRowCount = Math.ceil(g.items.length / cellsPerRow);
      for (let i = 0, k = 0; i < g.items.length; i += cellsPerRow, k++) {
        rows.push({
          kind: "cells",
          cells: g.items.slice(i, i + cellsPerRow),
          isFirstInDay: k === 0,
          isLastInDay: k === cellRowCount - 1
        });
      }
    }
    return { flatRows: rows, headerIndexes: headers };
  }, [grouped, cellsPerRow]);

  // Sticky-header bookkeeping. The active sticky index = the topmost
  // header whose flat index is at or above the current scroll-window
  // start. We render the active one with `position: sticky; top: 0`
  // and ALL other items normally (absolute-positioned via translateY).
  // The rangeExtractor pins the active header into the rendered set
  // even when its natural position is scrolled above the viewport —
  // canonical TanStack Virtual sticky pattern, see the library's
  // sticky example. Without this, scrolling past the day boundary
  // would unmount the header and the sticky behavior would vanish.
  const activeStickyIndexRef = useRef(0);
  const isSticky = useCallback(
    (index: number) => headerIndexes.includes(index),
    [headerIndexes]
  );
  const isActiveSticky = useCallback(
    (index: number) => activeStickyIndexRef.current === index,
    []
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      // Find the topmost header that's at or above the scroll-window
      // start. Iterate descending so the first match is the topmost
      // one already-passed.
      const active =
        [...headerIndexes].reverse().find((idx) => range.startIndex >= idx) ?? 0;
      activeStickyIndexRef.current = active;
      // Always include the active sticky in the rendered range so it
      // stays in DOM and can paint via `position: sticky`.
      const next = new Set([active, ...defaultRangeExtractor(range)]);
      return [...next].sort((a, b) => a - b);
    },
    [headerIndexes]
  );

  const cellRowEstimate = cellRowEstimatePx(cellMinWidth);
  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollElement.current,
    estimateSize: (i) =>
      flatRows[i]?.kind === "header" ? HEADER_ESTIMATE_PX : cellRowEstimate,
    overscan: 5,
    rangeExtractor,
    // Zero-guard around TanStack's default measurement. The grid stays
    // MOUNTED under `display: none` while the user is in Focus or Reel
    // mode (`.psl[data-mode="focus"] .psl__grid-wrap { display: none }`)
    // — and when that flips, the per-item ResizeObserver fires one entry
    // per observed row with `borderBoxSize` = 0. virtual-core has no
    // guard: it writes the 0 straight into itemSizeCache, collapsing
    // every measured row (and getTotalSize) to ~0. Downstream: the
    // wrap's scrollHeight caves in, Chromium clamps scrollTop to 0
    // (Reel/Focus exits lose the user's position), and whichever rows
    // don't win the re-measure races on return render at translateY(0)
    // stacked UNDER the pinned day banner — the "first row chopped off
    // by the date header" degenerate state. No real row is ever
    // 0-height (headers ≈32px, cell rows ≥130px), so a measured 0
    // always means "hidden, not resized": keep the previously-measured
    // size (or the estimate) instead.
    measureElement: (element, entry, instance) => {
      const size = defaultMeasureElement(element, entry, instance);
      if (size > 0) return size;
      const index = instance.indexFromElement(element);
      return (
        instance.itemSizeCache.get(instance.options.getItemKey(index)) ??
        instance.options.estimateSize(index)
      );
    }
    // NOTE: do NOT set `useScrollendEvent: true`. That opts into the
    // browser's `scrollend` event, which fires only when scroll stops
    // — so `rangeExtractor` doesn't update the active sticky header
    // during scroll. Result: as the user scrolls through multiple
    // day-sections, the previous section's header un-mounts (it's
    // outside the rendered range) and the new section's header is
    // never marked active, so no CSS-sticky pinning happens until
    // scroll stops. Visible symptom: sticky headers vanish during
    // scroll. Default (scroll event, fires per frame) keeps the
    // active-sticky calculation in lockstep with browser scroll.
  });
  // Disable TanStack's auto-adjust-scrollOffset-on-measureElement
  // logic. By default, when measureElement reports an item-size delta
  // for a row above the current scrollOffset, the virtualizer self-
  // scrolls scrollTop by the delta to "keep visual position stable."
  // Correct for streams of variable-height items mid-scroll, but
  // contributes to the Focus → Grid scrollTop drift fixed by the
  // rAF re-stamp loop in the focus-pulse useLayoutEffect. Set after
  // construction because this is a class property on the Virtualizer
  // instance (not a constructor option in the TS surface).
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  // E2E diagnostics hook — consumed by
  // e2e/library-day-header-overlap.spec.ts to assert the virtualizer's
  // size-cache integrity (no zero-poisoned entries) through Reel/Focus
  // display:none round-trips. Read-only, negligible cost (closure
  // assignment per render); intentionally always installed so the
  // packaged-build E2E can reach it.
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__PWRSNAP_GRID_DEBUG__ = {
      dump: (): unknown => {
        const v = virtualizer as unknown as {
          itemSizeCache: Map<number, number>;
          elementsCache: Map<number, Element>;
          getScrollOffset: () => number | null;
          getTotalSize: () => number;
        };
        return {
          cache: [...v.itemSizeCache.entries()].sort((a, b) => a[0] - b[0]),
          observed: [...v.elementsCache.keys()].sort((a, b) => a - b),
          offset: v.getScrollOffset(),
          total: v.getTotalSize(),
          activeSticky: activeStickyIndexRef.current
        };
      }
    };
  });

  // Infinite-scroll boundary: when the last visible virtual row is
  // within K rows of the loaded tail, dispatch loadMore(). K=10 is
  // generous enough that the next page lands before the user runs
  // out of rendered rows.
  const items = virtualizer.getVirtualItems();

  // Publish an imperative scroll handle so Library can jump to an
  // off-screen capture (cart item click): find the flat-row index whose
  // cells include the capture, then scroll the virtualizer to it.
  const scrollToId = useCallback(
    (captureId: string): boolean => {
      const idx = flatRows.findIndex(
        (row) =>
          row.kind === "cells" &&
          row.cells.some((c) => fixtureBacking.recordFor(c.id)?.id === captureId)
      );
      if (idx < 0) return false;
      virtualizer.scrollToIndex(idx, { align: "center" });
      return true;
    },
    [flatRows, fixtureBacking, virtualizer]
  );
  useEffect(() => {
    scrollApiRef.current = { scrollToId };
    return () => {
      scrollApiRef.current = null;
    };
  }, [scrollToId, scrollApiRef]);

  const lastItem = items[items.length - 1];
  useEffect(() => {
    if (!hasMore || isLoadingMore) return;
    if (lastItem === undefined) return;
    if (lastItem.index >= flatRows.length - 10) {
      void loadMore();
    }
  }, [lastItem, flatRows.length, hasMore, isLoadingMore, loadMore]);

  // Grid template — exactly cellsPerRow columns. Used by every
  // cell-row virtual item. Reused via inline style so all rows in a
  // resize tick render with the same template (no flicker).
  const gridTemplate = `repeat(${cellsPerRow}, 1fr)`;

  return (
    <div
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: "100%",
        position: "relative"
      }}
    >
      {items.map((vi) => {
        const row = flatRows[vi.index];
        if (row === undefined) return null;
        // Sticky pinning: the active sticky index uses
        // `position: sticky` instead of absolute, so the browser
        // pins it at the top of the scroll viewport as the user
        // scrolls past its natural position. All other items
        // (including non-active headers further down) use the
        // standard absolute-positioned virtualizer translation.
        const sticky = isSticky(vi.index);
        const activeSticky = sticky && isActiveSticky(vi.index);
        const positionStyle: React.CSSProperties = activeSticky
          ? {
              position: "sticky",
              top: 0,
              zIndex: 2
            }
          : {
              position: "absolute",
              top: 0,
              transform: `translateY(${vi.start}px)`
            };
        return (
          <div
            key={vi.key}
            data-index={vi.index}
            // measureElement on EVERY row, including the active sticky
            // header. TanStack v3 measures SIZE only (ResizeObserver
            // border-box height / offsetHeight — see virtual-core's
            // measureElement), never rect position, and sticky pinning
            // doesn't change an element's height — so measuring the
            // pinned header is safe. It used to be excluded on the
            // belief that measurement read the pinned rect position;
            // the real effect of the exclusion was that a header
            // approached from below (scrolling up, where it enters the
            // rendered range already-active) could NEVER be measured,
            // so a stale cached size for it had no healing path — one
            // of the two legs of the "first row renders under the day
            // banner" bug (the other: zero-size poisoning while the
            // grid is display:none, guarded in the measureElement
            // option above).
            ref={virtualizer.measureElement}
            style={{
              ...positionStyle,
              left: 0,
              width: "100%"
            }}
          >
            {row.kind === "header" ? (
              <div className="psl__day-hdr">
                <span className="psl__day-hdr-label">{row.day}</span>
                <span className="psl__day-hdr-meta">
                  {row.date.length > 0 ? `${row.date} · ` : ""}
                  {row.count} captures
                </span>
                <span className="psl__day-hdr-line" />
              </div>
            ) : (
              <CellRow
                cells={row.cells}
                gridTemplate={gridTemplate}
                isFirstInDay={row.isFirstInDay}
                isLastInDay={row.isLastInDay}
                selectedRecordId={selectedRecordId}
                fixtureBacking={fixtureBacking}
                projectCoverRecordsById={projectCoverRecordsById}
                appLabels={appLabels}
                onSelectCell={onSelectCell}
                duplicateSizzleProject={duplicateSizzleProject}
                openProjectContextMenu={openProjectContextMenu}
                openCaptureContextMenu={openCaptureContextMenu}
                preloadFullRes={preloadFullRes}
                isTrashView={isTrashView}
                trashCapture={trashCapture}
                confirmBeforeTrash={confirmBeforeTrash}
                onDontAskAgainTrash={onDontAskAgainTrash}
                restoreCaptureAction={restoreCaptureAction}
                purgeCaptureAction={purgeCaptureAction}
                familySizes={familySizes}
              />
            )}
          </div>
        );
      })}
      {isLoadingMore && (
        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            padding: "12px 18px",
            opacity: 0.6,
            fontSize: 12
          }}
        >
          Loading more…
        </div>
      )}
    </div>
  );
}

/**
 * ⧉ N — this snap shares a family with N − 1 live copies (or originals).
 * Always shown once a family has more than one live member; a family of
 * one (every other member trashed) is just a snap again.
 */
function FamilyGlyph({
  record,
  familySizes
}: {
  record: CaptureRecord | null | undefined;
  familySizes: ReadonlyMap<string, number>;
}) {
  const familyId = record?.family_id ?? null;
  const size = familyId === null ? 0 : familySizes.get(familyId) ?? 0;
  if (size < 2) return null;
  return (
    <span
      className="psl__family-glyph"
      title={`${size} snaps in this family`}
      aria-label={`${size} snaps in this family`}
    >
      <span aria-hidden="true">⧉ {size}</span>
    </span>
  );
}

function CellRow({
  cells,
  gridTemplate,
  isFirstInDay,
  isLastInDay,
  selectedRecordId,
  fixtureBacking,
  projectCoverRecordsById,
  appLabels,
  onSelectCell,
  duplicateSizzleProject,
  openProjectContextMenu,
  openCaptureContextMenu,
  preloadFullRes,
  isTrashView,
  trashCapture,
  confirmBeforeTrash,
  onDontAskAgainTrash,
  restoreCaptureAction,
  purgeCaptureAction,
  familySizes
}: {
  cells: DayGroup["items"];
  gridTemplate: string;
  isFirstInDay: boolean;
  isLastInDay: boolean;
  selectedRecordId: string | null;
  fixtureBacking: FixtureBackedRecords;
  projectCoverRecordsById: Map<string, CaptureRecord>;
  appLabels: Record<string, string>;
  onSelectCell: (c: Capture, trigger: CellTrigger) => void;
  duplicateSizzleProject: (projectId: string, event?: ReactMouseEvent<HTMLElement>) => void;
  openProjectContextMenu: (
    projectId: string,
    projectName: string,
    event: ReactMouseEvent<HTMLElement>
  ) => void;
  openCaptureContextMenu: (capture: Capture, event: ReactMouseEvent<HTMLElement>) => void;
  preloadFullRes: (record: CaptureRecord | null) => void;
  isTrashView: boolean;
  trashCapture: TrashAction;
  confirmBeforeTrash: boolean;
  onDontAskAgainTrash: () => void;
  restoreCaptureAction: CellAction;
  purgeCaptureAction: CellAction;
  /** familyId → live member count, for the ⧉ N glyph. */
  familySizes: ReadonlyMap<string, number>;
}) {
  // Inline grid styling — `.psl__grid` from the CSS uses auto-fill;
  // we override with explicit columns matching the computed
  // cellsPerRow so every virtualized row has the same column count
  // and the visual matches the prior layout.
  //
  // Padding-bottom matches the original single-grid behavior:
  //   • Within a day (rows 1..N-1):  CELL_GAP (12px) between rows
  //   • Last row of a day:           CELL_GAP_DAY_END (18px) so the
  //     gap to the next day-header matches what the original single
  //     `.psl__grid` produced via its 18px `padding-bottom`.
  // Without the special-case, days were ~6px tighter than the
  // original layout.
  //
  // Padding-top: only the FIRST row of a day keeps `.psl__grid`'s CSS
  // `padding-top: 14px` — the unpainted strip below the sticky day
  // banner where a selected cell's box-shadow ring renders (the
  // banner's own painted padding-bottom is deliberately slim; see the
  // `.psl__day-hdr` / `.psl__grid` comments in library.css). Inlining
  // `paddingTop: 0` on every row — as the virtualization refactor
  // originally did — clipped the top edge of the selection ring under
  // the banner whenever a top-row cell was selected at scroll top.
  // Interior rows zero it out so the row-to-row rhythm stays owned by
  // paddingBottom alone. The virtualizer measures border-box heights,
  // so the per-row padding differences are reflected in row offsets
  // automatically.
  return (
    <div
      className="psl__grid"
      style={{
        gridTemplateColumns: gridTemplate,
        paddingBottom: isLastInDay ? CELL_GAP_DAY_END : CELL_GAP,
        ...(isFirstInDay ? {} : { paddingTop: 0 })
      }}
    >
      {cells.map((c) => {
        const record = fixtureBacking.recordFor(c.id);
        const project = fixtureBacking.projectFor(c.id);
        const projectCoverId =
          project === null ? null : resolveSizzleProjectCoverCaptureId(project);
        const projectCoverRecord =
          projectCoverId === null
            ? null
            : projectCoverRecordsById.get(projectCoverId) ??
              fixtureBacking.recordById(projectCoverId);
        const isProject = c.kind === "project";
        const projectId = isProject && c.projectId !== undefined ? c.projectId : null;
        // Cart checkbox shows for real (non-project) captures outside
        // trash. The checkbox SELF-SUBSCRIBES to the cart (see
        // <CartCellCheckbox>) so a cart toggle re-renders only the
        // checkbox, not this whole cell. The collected-cell accent
        // ring is applied via CSS `:has(.psl__cell-cart.is-checked)`
        // so the cell wrapper doesn't need React-level membership.
        const cartEligible = record !== null && !isProject && !isTrashView;
        const isGroupCell = isCollapsedGroupRecord(record);
        return (
          <div
            key={c.id}
            className={
              "psl__cell" +
              (record?.id === selectedRecordId ? " is-selected" : "") +
              (isProject ? " psl__cell--project" : "") +
              (isGroupCell ? " psl__cell--group" : "")
            }
            data-cell-id={record?.id ?? ""}
            data-set-id={isGroupCell ? record.set_id : undefined}
            onClick={() => onSelectCell(c, "click")}
            onDoubleClick={() => onSelectCell(c, "dblclick")}
            onContextMenu={(event) => {
              if (projectId !== null) {
                openProjectContextMenu(projectId, c.n, event);
                return;
              }
              // Capture tiles get their own menu — Edit / Copy L-M-H /
              // Save File / Reveal / Cart / Trash — so the 28px hover
              // buttons are never the only path to any of it.
              openCaptureContextMenu(c, event);
            }}
            onMouseEnter={() => preloadFullRes(record ?? null)}
          >
            <div className={"psl__cell-thumb" + (c.hasAlpha ? " psl__cell-thumb--alpha" : "")}>
              <CellThumbMemo
                capture={c}
                record={record}
                project={project}
                projectCoverRecord={projectCoverRecord}
                width={400}
              />
              <DuplicateTileProgress sourceId={record?.id} />
              {cartEligible && record !== null ? (
                <CartCellCheckbox captureId={record.id} />
              ) : null}
              <span className="psl__cell-time">
                <FamilyGlyph record={record} familySizes={familySizes} />
                {c.time}
              </span>
              <div className="psl__cell-foot">
              <span className="psl__cell-app-overlay">
                {isProject ? (
                  // Project cells get the project name as the corner
                  // chip — there's no source app to attribute.
                  <span className="psl__cell-project-name">{c.n}</span>
                ) : (
                  <AppTag app={c.app} name={appLabels[c.app] ?? "Unknown app"} size="sm" bundleId={c.bundleId ?? undefined} />
                )}
              </span>
              {/* Bottom-right rail. Action buttons first, duration chip
                  LAST — the chip owns the corner and never moves, while
                  the buttons reserve their 28px slots to its left and
                  fade in on hover (no width tween; see
                  `.psl__cell-rail` / `.psl__cell-trash` in library.css). */}
              <span className="psl__cell-rail">
                {projectId !== null ? (
                  <button
                    type="button"
                    className="psl__cell-trash psl__cell-duplicate"
                    data-tip="Duplicate Sizzle Reel"
                    aria-label={`Duplicate ${c.n}`}
                    onClick={(event) => duplicateSizzleProject(projectId, event)}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="8" y="8" width="11" height="11" rx="2" />
                      <path d="M5 15H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1v1" />
                    </svg>
                  </button>
                ) : null}
                {record !== null && !isProject && !isTrashView ? (
                  <button
                    type="button"
                    className="psl__cell-trash psl__cell-edit"
                    data-tip="Edit"
                    aria-label={`Edit ${c.n}`}
                    onClick={(e) => {
                      // Stop propagation so the CTA doesn't also fire the
                      // cell's select onClick; stop dblclick too so a
                      // double-click on the button doesn't bubble to the
                      // cell's edit handler (one open, not two).
                      e.stopPropagation();
                      onSelectCell(c, "edit-cta");
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                  </button>
                ) : null}
                {record !== null &&
                  (isTrashView ? (
                    <>
                      <button
                        type="button"
                        className="psl__cell-trash psl__cell-trash--restore"
                        data-tip="Restore from Trash"
                        aria-label="Restore from Trash"
                        onClick={(e) => restoreCaptureAction(c.id, e)}
                      >
                        <PsIcon name="restore" size={16} line={1.5} />
                      </button>
                      <button
                        type="button"
                        className="psl__cell-trash psl__cell-trash--purge"
                        data-tip="Delete permanently"
                        aria-label="Delete permanently"
                        onClick={(e) => purgeCaptureAction(c.id, e)}
                      >
                        <PsIcon name="purge" size={16} line={1.5} />
                      </button>
                    </>
                  ) : (
                    <DeleteConfirm
                      message={
                        isGroupCell
                          ? `Move group of ${record.set_count} captures to Trash?`
                          : "Move to Trash?"
                      }
                      detail={
                        isGroupCell
                          ? `All ${record.set_count} captures can be restored with Undo.`
                          : "You can undo this."
                      }
                      placement="left"
                      enabled={confirmBeforeTrash}
                      onDontAskAgain={onDontAskAgainTrash}
                      onConfirm={() => trashCapture(c.id)}
                    >
                      {(trigger) => (
                        <button
                          type="button"
                          className="psl__cell-trash"
                          data-tip={isGroupCell ? "Move group to Trash" : "Move to Trash"}
                          aria-label={isGroupCell ? "Move group to Trash" : "Move to Trash"}
                          {...trigger}
                        >
                          <PsIcon name="trash" size={16} line={1.5} />
                        </button>
                      )}
                    </DeleteConfirm>
                  ))}
                {record !== null && record.kind === "video" ? (
                  <span
                    className="psl__cell-duration"
                    data-video-duration={(record.video?.durationSec ?? 0).toFixed(1)}
                  >
                    {formatDurationLabel(record.video?.durationSec ?? 0)}
                  </span>
                ) : null}
              </span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
