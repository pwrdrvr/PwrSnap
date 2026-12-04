// DetailRail — right-side panel showing capture metadata, the Codex
// title + description editor, suggested tags + free-form tag input,
// and the L/M/H copy row. Visible in Focus + Reel modes; returns null
// in Grid (mode-conditional lives INSIDE the component per
// architecture-strategist's recommendation D6).
//
// Issue #85 redesign: title and description are now independent fields,
// both editable in the sidebar, matching the float-over toast's
// affordances. The Codex status surfaces through the shared
// CodexStatusPill so "thinking" looks identical on both surfaces.
//
// Tabs are now vertical (VS-Code-style activity bar on the right edge)
// with three surfaces: Info (the prior "Detail" panel), OCR, and Chat
// (placeholder for the upcoming Codex dynamic-tools wiring). The bar
// can be pinned open or auto-hidden — same hover-pop pattern the
// editor's chrome uses. The L/M/H copy row + secondary action row sit
// in a persistent footer beneath the bar so a tab switch (or a hover-
// pop closing) never strands the user without copy/file/trash access.
//
// Pinned + last-selected state is per-window local state — settings
// persistence can land later if cross-window memory becomes desirable.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement
} from "react";
import {
  EVENT_CHANNELS,
  exportStrategyFromSettings,
  desktopFileManagerName,
  isAppleFmProvider,
  sizzleProjectHasCapture,
  sizzleSceneCaptureIds
} from "@pwrsnap/shared";
import type {
  AiEnrichmentBudgetStatus,
  AiRunUsageDetail,
  CaptureEnrichment,
  CaptureFamilySummary,
  CaptureRecord,
  ExportStrategy,
  LibraryDuplicateWithEditsSettings,
  LibrarySidebarTab,
  ShortcutPlatform,
  SettingsChangedEvent,
  Settings,
  SuggestedTag,
  VideoRange
} from "@pwrsnap/shared";
import {
  CopyButton,
  resolveImageCopyCards,
  type CopyPreset
} from "../shared/CopyButton";
import { CodexStatusPill, enrichmentBackendLabel, enrichmentRegenerateLabel } from "../shared/CodexStatusPill";
import { useFieldEditor } from "../shared/useFieldEditor";
import { usePresetRenderMetrics } from "../shared/usePresetRenderMetrics";
import { useVideoExportPresets } from "../shared/useVideoExportPresets";
import { useVideoPresetMetrics } from "../shared/useVideoPresetMetrics";
import { useLibraryVideoExportBinding } from "../shared/useLibraryVideoExportMode";
import {
  videoCaptureLabel,
  videoHasActivePresenter,
  videoPresenterRevision,
  type VideoExportContextMeta
} from "../shared/video-export-card-mode";
import { recordedAudioTracks, useMp4ExportAudio } from "../shared/useMp4ExportAudio";
import { VideoExportPresetGrid } from "../shared/VideoExportPresetGrid";
import { VideoFrameRow } from "./VideoFrameRow";
import { exportRangeLabel, exportSegmentsOf, videoSegmentsDepKey } from "../shared/video-range";
import { AppTag } from "../shared/AppIcons";
import { enrichmentRunClock } from "../shared/EnrichmentRunClock";
import { DeleteConfirm } from "../shared/DeleteConfirm";
import { PsIcon } from "../shared/PsIcon";
import {
  RightActivityBar,
  type RightActivityTab
} from "../shared/RightActivityBar";
import "../shared/RightActivityBar.css";
import { LibraryChatPanel } from "./chat/LibraryChatPanel";
import { LayerPropertiesPanel } from "./LayerPropertiesPanel";
import { LayersPanel } from "./LayersPanel";
import type { LayersPanelApi } from "../editor/Editor";
import { cacheUrl, captureSrcUrl, dispatch, startCaptureDrag, subscribe } from "../../lib/pwrsnap";
import { copyImagePreset, copyImagePresetPath } from "../../lib/clipboard-copy";
import { useSizzleProjects } from "../../lib/useSizzleProjects";
import { useCart, useCartLoaded } from "./CartContext";
import { CartExportPanel } from "./CartExportPanel";
import { CartPanel } from "./CartPanel";
import { DuplicateChooser, type DuplicateRequest } from "./DuplicateChooser";
import { FamilyTab } from "./FamilyTab";
import { GroupFilmstrip } from "./GroupFilmstrip";
import { mapBundleIdToAppId } from "./adapter";
import type { LibraryView } from "./library-view";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";


type SidebarTab = LibrarySidebarTab;

export type DetailRailProps = {
  readonly view: LibraryView;
  readonly record: CaptureRecord | null;
  readonly copyPulses?: Readonly<Record<CopyPreset, number>>;
  /** Controlled pin state — when both `pinned` and `onPinChange` are
   *  provided the rail is "controlled" by the parent (Library top-bar
   *  layout toggle owns the truth + settings persistence). When
   *  omitted, the rail falls back to its own local state seeded from
   *  Settings on mount. Symmetric prop pattern to the Editor's
   *  controlled mode. */
  readonly pinned?: boolean;
  readonly onPinChange?: (next: boolean) => void;
  /** The LIVE video trim range the stage's timeline is showing, from
   *  the window's single `useVideoTrimRange` instance (Library owns
   *  it). This — not the record's persisted `defaultRange` — is what
   *  the export cards encode, because the persisted value trails a
   *  handle release by the 150 ms persist debounce plus an IPC round-
   *  trip plus the `events:captures:changed` revalidation. An export
   *  fired inside that window would otherwise encode the OLD range
   *  while the timeline showed the new one.
   *
   *  `null` / omitted → fall back to the persisted `defaultRange`, so
   *  the rail still works standalone (tests, future embeddings). */
  readonly videoTrimRange?: VideoRange | null;
  /** The live edit's export spans when it has cuts (`exportSegments`
   *  from the same `useVideoTrimRange` instance), `undefined` for an
   *  uncut edit. Rides every export beside `videoTrimRange`. Only read
   *  when `videoTrimRange` is present — without it the rail falls back
   *  to the persisted edit as a whole. */
  readonly videoTrimSegments?: readonly VideoRange[] | undefined;
  /** Controlled active-tab — same shape as `pinned`. */
  readonly activeTab?: LibrarySidebarTab;
  readonly onActiveTabChange?: (next: LibrarySidebarTab) => void;
  /** Soft-delete handler. Library routes this through its delete
   *  coordinator (advance-to-next in Focus, arm the Undo toast + ⌘Z
   *  restore). When omitted, the rail falls back to a bare dispatch so it
   *  stays usable in isolation. */
  readonly onTrash?: (id: string) => void;
  /** Restore handler. Library supplies its Result-aware coordinator so the
   *  rail cannot silently bypass retry/error state. */
  readonly onRestore?: (id: string) => void;
  /** Permanent-delete handler, including confirmation. Library supplies its
   *  Result-aware coordinator for the same reason as `onRestore`. */
  readonly onPurge?: (id: string) => void;
  /** When false, the Move-to-Trash button skips its confirm popover and
   *  deletes immediately (still recoverable via Undo). Defaults to true. */
  readonly confirmBeforeTrash?: boolean;
  /** Flip `library.confirmBeforeTrash` off — wired to the popover's
   *  "Don't ask again". */
  readonly onDontAskAgainTrash?: () => void;
  /** Jump the grid to a cart item (select + scroll). Threaded to the
   *  CartPanel so clicking a collected item navigates back to it. */
  readonly onCartJumpTo?: (captureId: string) => void;
  /** Bulk-trash the cart's captures (wired through Library's undo stack
   *  so the toast + ⌘Z restore the batch). Threaded to the CartPanel. */
  readonly onCartTrashAll?: (captureIds: string[]) => void;
  /** Called after CartPanel's "Save as group" groups the cart captures and
   *  clears the cart, so Library can focus the newly created group card. */
  readonly onCartSavedAsGroup?: (setId: string) => void;
  /** Controlled grid-mode active tab (Info/OCR/Cart). Lifted to Library so
   *  a cart-item jump can keep the rail on Cart instead of flipping to
   *  Info. When omitted, the rail owns it locally. */
  readonly gridActiveTab?: LibrarySidebarTab;
  readonly onGridActiveTabChange?: (next: LibrarySidebarTab) => void;
  /** Mirror of the editor's canvas selection (Library owns it). Drives
   *  the highlighted row in the Layers tab. Defaults to empty. */
  readonly selectedLayerIds?: readonly string[];
  /** Editor-published Layers API. The Layers tab appears only when this
   *  is non-null AND the capture is an image (i.e. an editor is
   *  mounted). Omitted/null in isolation (e.g. tests) → no Layers tab. */
  readonly layersApi?: LayersPanelApi | null;
  readonly shortcutPlatform?: ShortcutPlatform;
  /** Every duplicate family (Library's `useCaptureFamilies`). The Family
   *  tab appears once there is at least one. */
  readonly families?: readonly CaptureFamilySummary[];
  /** Family tab: select a member (it may not be loaded in the grid yet). */
  readonly onSelectFamilyMember?: (captureId: string) => void;
  /** Family tab: filter the grid to one family. */
  readonly onFilterFamily?: (familyId: string) => void;
  /** Footer Duplicate button. Omitted → no button. */
  readonly onDuplicate?: (record: CaptureRecord, request: DuplicateRequest) => void;
  /** The remembered With Edits / Base Only choice, per kind. */
  readonly duplicatePrefs?: LibraryDuplicateWithEditsSettings;
  /** Opens the dialog that re-runs AI over every snap it failed on. */
  readonly onOpenEnrichmentRepair?: () => void;
  /** Snaps AI failed on, across all time, for the rail's re-run link. */
  readonly enrichmentFailedCount?: number | null;
  /** Active collapsed Library group when a grouped card is selected. Reuses
   *  CartExportPanel in the inspector so saved groups support Copy all, Zip,
   *  and Contact sheet out of the box. */
  readonly group?: DetailRailGroupProps | null;
};

export type DetailRailGroupProps = {
  readonly setId: string;
  readonly members: readonly CaptureRecord[];
  readonly activeMemberId: string;
  readonly onSelectMember: (captureId: string) => void;
  readonly onOpenMember: (captureId: string) => void;
  readonly onRemoveMember: (captureId: string) => void;
  readonly onTrashMember: (captureId: string) => void;
  readonly onTrashGroup: () => void;
  readonly onUngroup: () => void;
};

export function DetailRail({
  view,
  record,
  copyPulses,
  videoTrimRange = null,
  videoTrimSegments,
  pinned: pinnedProp,
  onPinChange,
  activeTab: activeTabProp,
  onActiveTabChange,
  onTrash,
  onRestore,
  onPurge,
  confirmBeforeTrash = true,
  onDontAskAgainTrash,
  onCartJumpTo,
  onCartTrashAll,
  onCartSavedAsGroup,
  gridActiveTab: gridActiveTabProp,
  onGridActiveTabChange,
  selectedLayerIds = [],
  layersApi = null,
  shortcutPlatform = rendererShortcutPlatform(),
  families = NO_FAMILIES,
  onSelectFamilyMember,
  onFilterFamily,
  onDuplicate,
  duplicatePrefs = DEFAULT_DUPLICATE_PREFS,
  onOpenEnrichmentRepair,
  enrichmentFailedCount,
  group = null
}: DetailRailProps): ReactElement | null {
  const activeGroup = group !== null && group.members.length >= 2 ? group : null;
  const activeGroupSetId = activeGroup?.setId ?? null;
  const [groupExportScope, setGroupExportScope] = useState<"group" | "snap">("group");
  useEffect(() => {
    setGroupExportScope("group");
  }, [activeGroupSetId]);
  const groupMemberIds = useMemo(
    () => (activeGroup === null ? [] : activeGroup.members.map((member) => member.id)),
    [activeGroup]
  );
  const groupRecordsMap = useMemo(() => {
    const out = new Map<string, CaptureRecord | null>();
    if (activeGroup !== null) {
      for (const member of activeGroup.members) out.set(member.id, member);
    }
    return out;
  }, [activeGroup]);
  // Skip the image render-metrics IPC for video captures — the
  // sharp-based preset pipeline is image-only and the video branch
  // below renders GIF / MP4 export cards instead of Low / Med / High
  // clipboard cards. Mirrors TrayMenu.tsx + FloatOverHost.tsx.
  const renderMetrics = usePresetRenderMetrics(
    record?.kind === "image" ? record.id : null,
    record?.kind === "image" ? record.edits_version : null
  );
  const [enrichment, setEnrichment] = useState<CaptureEnrichment | null>(null);
  // Per-(format, preset) export machinery for the 6-card grid.
  // Owns six button states + the four bus verbs the cards drive:
  //   click body → clipboard:copyVideoFile
  //   click FILE chip → clipboard:copyVideoPath
  //   drag FILE chip → startVideoDrag (fire-and-forget IPC)
  // Input goes null when the selection isn't a video so the hook
  // stays idle and the trigger fns no-op.
  const videoCaptureId =
    record?.kind === "video" && record.video !== null && record.video !== undefined
      ? record.id
      : null;
  // The trim range that exports. Prefer the LIVE range from the
  // window's shared `useVideoTrimRange` instance (`videoTrimRange`,
  // the very object the stage's timeline renders) and fall back to the
  // record's persisted `defaultRange` only when the rail is mounted
  // without it. Reading the persisted value here used to be a race:
  // it lands a 150 ms debounce + an IPC round-trip + an
  // `events:captures:changed` revalidation after the user releases a
  // handle, so a card clicked in that window encoded the previous
  // range. It rides on every export/copy/drag call explicitly and keys
  // the eyebrow + metrics below.
  const persistedVideoRange =
    record?.kind === "video" && record.video !== null && record.video !== undefined
      ? record.video.defaultRange
      : null;
  const videoRange = videoTrimRange ?? persistedVideoRange;
  // Cuts follow the same rule: live when the Library threads the trim
  // down, the record's persisted spans otherwise. `undefined` for an
  // uncut edit, so those requests are unchanged.
  const persistedVideoSegments =
    record?.kind === "video" && record.video !== null && record.video !== undefined
      ? exportSegmentsOf(record.video.segments)
      : undefined;
  const videoSegments = videoTrimRange !== null ? videoTrimSegments : persistedVideoSegments;
  // Byte/dimension estimates deliberately stay keyed on the PERSISTED
  // range. They're labels, not payloads — no race to fix — and the
  // live range changes on every pointermove, which would fire
  // `video:presetMetrics` per frame and blank the cards mid-drag
  // (the hook resets its map on each key change). They catch up on
  // release, same as before.
  const videoMetricsRange = persistedVideoRange;
  const { audio: videoExportAudio, control: mp4AudioControl } = useMp4ExportAudio(
    recordedAudioTracks(record?.kind === "video" ? record.video : null)
  );
  const [videoMetricsRefreshSeq, setVideoMetricsRefreshSeq] = useState(0);
  const bumpVideoMetricsRefresh = useCallback(() => {
    setVideoMetricsRefreshSeq((n) => n + 1);
  }, []);
  const {
    states: videoExportStates,
    triggerCopy: triggerVideoCopy,
    triggerCopyPath: triggerVideoCopyPath,
    triggerDrag: triggerVideoDrag
  } = useVideoExportPresets(
    videoCaptureId === null
      ? null
      : {
          captureId: videoCaptureId,
          range: videoRange ?? undefined,
          segments: videoSegments,
          audio: videoExportAudio,
          onExportSuccess: bumpVideoMetricsRefresh
        }
  );
  const videoPresenterRev = videoPresenterRevision(record?.kind === "video" ? record.video : null);
  // Per-(format, preset) dimensions + byte estimates for the grid
  // cards. Estimated until the user clicks a card and the cache
  // row lands; exact thereafter. Mirrors `usePresetRenderMetrics`
  // for images. Re-fetched when the PERSISTED trim range, cuts, MP4 audio,
  // or presenter state changes so cache/effort status never stays stale.
  const videoPresetMetrics = useVideoPresetMetrics(
    videoCaptureId,
    videoMetricsRange ?? undefined,
    persistedVideoSegments,
    videoExportAudio,
    videoMetricsRefreshSeq,
    videoPresenterRev
  );
  // If the live timeline edit (trim or cuts) diverges from the persisted
  // edit that `videoPresetMetrics` was queried against, treat cached flags
  // as stale immediately so a changed edit can never present an old render
  // as an instant cache hit during the debounce window.
  const videoMetricsStale =
    videoRange !== null &&
    persistedVideoRange !== null &&
    (Math.abs(videoRange.start - persistedVideoRange.start) > 1e-4 ||
      Math.abs(videoRange.end - persistedVideoRange.end) > 1e-4 ||
      videoSegmentsDepKey(videoSegments) !== videoSegmentsDepKey(persistedVideoSegments));
  const enrichmentTitle = enrichment?.acceptedTitle ?? enrichment?.suggestedTitle;
  const videoExportContext = useMemo<VideoExportContextMeta | null>(() => {
    if (videoCaptureId === null || record === null || record.kind !== "video" || !record.video) {
      return null;
    }
    return {
      captureId: videoCaptureId,
      captureLabel: videoCaptureLabel(record, enrichmentTitle),
      sourceWidthPx: record.width_px,
      sourceHeightPx: record.height_px,
      durationSec: record.video.durationSec,
      range: videoRange ?? undefined,
      segments: videoSegments,
      audio: videoExportAudio,
      hasRecordedAudio: record.video.hasMicrophoneAudio || record.video.hasSystemAudio,
      recordedAudio: {
        microphone: record.video.hasMicrophoneAudio,
        systemAudio: record.video.hasSystemAudio
      },
      hasPresenter: videoHasActivePresenter(record.video),
      presenterRevision: videoPresenterRev,
      metricsStale: videoMetricsStale
    };
  }, [
    enrichmentTitle,
    record,
    videoCaptureId,
    videoExportAudio,
    videoMetricsStale,
    videoPresenterRev,
    videoRange,
    videoSegments
  ]);
  const {
    modes: videoExportModes,
    queueStates: videoExportQueueStates,
    onRender: triggerVideoRender,
    onOpenQueue: openVideoRenderQueue
  } = useLibraryVideoExportBinding(videoExportContext, videoPresetMetrics);
  // Active tab + pin state. The pin pair and the tab pair are
  // controlled INDEPENDENTLY — a caller can control just the pin
  // (e.g. drive it from a title-bar toggle) while letting the rail
  // own which tab is active, or vice versa. The previous
  // all-or-nothing `isControlled` check silently degraded a partial
  // pass to fully-uncontrolled, which was a footgun: passing
  // `pinned` without `onPinChange` made the prop a no-op. Independent
  // pairs match React's standard controlled-input idiom (`value` +
  // `onChange` per input).
  //
  // Pair coherence is checked at dev-time: passing one half of a
  // pair without the other emits a console.warn so a caller that
  // intended to control sees the bug instead of silent fallback.
  const [localActiveTab, setLocalActiveTab] = useState<SidebarTab>("info");
  const [localPinned, setLocalPinned] = useState<boolean>(true);
  // Grid keeps its OWN active tab, separate from the focus/reel
  // controlled tab. The grid set is restricted to Info/OCR, so reusing
  // the shared tab would force a clamp-to-Info that overwrites the
  // user's focus/reel tab choice (e.g. Chat) every time they drop back
  // to Grid. A local tab side-steps that; it's session-scoped (not
  // persisted) by design for this slice.
  const [localGridTab, setLocalGridTab] = useState<SidebarTab>("info");
  // Controlled-or-local grid tab. When Library drives it (gridActiveTab +
  // onGridActiveTabChange), a cart-item jump can set it to "cart"
  // synchronously so the rail doesn't flip to Info on the first jump.
  const gridTab = gridActiveTabProp ?? localGridTab;
  const setGridTab = useCallback(
    (next: SidebarTab): void => {
      if (onGridActiveTabChange !== undefined) onGridActiveTabChange(next);
      else setLocalGridTab(next);
    },
    [onGridActiveTabChange]
  );
  const [budgetStatus, setBudgetStatus] = useState<AiEnrichmentBudgetStatus | null>(null);
  // Current defaults describe the NEXT run, never the capture's history.
  const [regenerateLabel, setRegenerateLabel] = useState("configured model");
  // Custom models + connections, so a fallback chip can name the primary.
  const [labelModels, setLabelModels] = useState<NonNullable<Parameters<typeof enrichmentBackendLabel>[1]>>({});
  const fallbackFromLabel = enrichment?.fallbackFrom
    ? enrichmentBackendLabel({ provider: enrichment.fallbackFrom }, labelModels).providerLabel
    : undefined;
  // Mirrors settings.ai.autoAcceptSuggestions, same switch the post-capture
  // popover shows. `null` hides the control: settings not read yet, or AI is
  // off / unconsented (the popover hides it then too).
  const [autoApply, setAutoApply] = useState<boolean | null>(null);
  // Experimental DPI-aware export strategy (default legacy = no change).
  const [exportStrategy, setExportStrategy] = useState<ExportStrategy>("legacy");

  const refreshBudgetStatus = useCallback(async (): Promise<void> => {
    const result = await dispatch("codex:budgetStatus", {});
    if (result.ok) setBudgetStatus(result.value);
  }, []);
  const initialReadDoneRef = useRef<boolean>(false);
  // Subscribe to the canonical sizzle project list so the Project
  // tab can appear/disappear without a relaunch. The hook fetches
  // once on mount + subscribes to events:sizzle:projects:changed.
  const { projects: sizzleProjects } = useSizzleProjects();
  // Projects this capture is a scene of. The Project tab only
  // appears when projects.length > 0 (any project exists) — when
  // the capture isn't in any project the panel renders an empty
  // state with a "Add to a Sizzle Reel…" picker.
  const containingProjects = useMemo(
    () =>
      record === null
        ? []
        : sizzleProjects.filter((p) => sizzleProjectHasCapture(p.scenes, record.id)),
    [sizzleProjects, record]
  );
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  // Keep activeProjectId valid as the containingProjects set changes
  // (e.g. user removed the capture from this project elsewhere).
  useEffect(() => {
    if (
      activeProjectId !== null &&
      !containingProjects.some((p) => p.id === activeProjectId)
    ) {
      setActiveProjectId(containingProjects[0]?.id ?? null);
    } else if (activeProjectId === null && containingProjects.length > 0) {
      setActiveProjectId(containingProjects[0]!.id);
    }
  }, [containingProjects, activeProjectId]);

  // The Project Asset Cart. The Cart tab appears whenever the cart is
  // non-empty (in any mode where the rail renders). cartCount drives
  // the tab badge + the auto-pop effect below.
  const cart = useCart();
  const cartCount = cart.captureIds.length;
  const cartLoaded = useCartLoaded();

  const isPinControlled =
    pinnedProp !== undefined && onPinChange !== undefined;
  const isTabControlled =
    activeTabProp !== undefined && onActiveTabChange !== undefined;
  const pinned = isPinControlled ? pinnedProp : localPinned;
  const activeTab = isTabControlled ? activeTabProp : localActiveTab;

  // Skip the settings read entirely when BOTH pairs are controlled —
  // the parent owns the truth and handles its own hydration. When
  // either pair is uncontrolled the rail still owns that half's
  // state and reads it from Settings on mount.
  const fullyControlled = isPinControlled && isTabControlled;
  useEffect(() => {
    if (fullyControlled) return undefined;
    let cancelled = false;
    void dispatch("settings:read", {}).then((result) => {
      if (cancelled) return;
      if (initialReadDoneRef.current) return; // user already touched it
      if (!result.ok) return;
      // settings:read returns a fully-shaped Settings at runtime
      // (parseV1 fills any missing nested fields with defaults), but
      // renderer test mocks frequently return `{ ok: true, value:
      // undefined }` for verbs they don't explicitly stub. Keep an
      // optional chain on `result.value` itself so a mock that
      // forgets to wire settings:read doesn't crash the panel.
      const rail = (result.value as Settings | undefined)?.library
        ?.detailRail;
      if (rail === undefined) return;
      // Only hydrate the halves we still own.
      if (!isPinControlled) setLocalPinned(rail.pinned);
      if (!isTabControlled) setLocalActiveTab(rail.lastSelectedTab);
      initialReadDoneRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, [fullyControlled, isPinControlled, isTabControlled]);

  // Track the enrichment backend label (provider + model) so the status pill +
  // OCR copy name the actual agent — plus the experimental export-preset
  // strategy (DPI-aware ladder) so the L/M/H copy cards label + estimate
  // the right sizes. Read once + refresh on settings changes; the
  // `usePresetRenderMetrics` hook separately refetches the exact bytes.
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void dispatch("settings:read", {}).then((result) => {
        if (cancelled || !result.ok) return;
        const settings = result.value as Settings | undefined;
        if (settings !== undefined) {
          setRegenerateLabel(enrichmentRegenerateLabel(settings.ai?.defaults?.enrichment, settings.ai));
          setLabelModels({ customModels: settings.ai?.customModels, customConnections: settings.ai?.customConnections });
        }
        const ai = settings?.ai;
        setAutoApply(
          ai !== undefined && ai.enabled === true && ai.consentAcceptedAt !== null && ai.consentAcceptedAt !== undefined
            ? ai.autoAcceptSuggestions === true
            : null
        );
        setExportStrategy(exportStrategyFromSettings(settings));
      });
    };
    load();
    const off = subscribe(EVENT_CHANNELS.settingsChanged, () => load());
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  // Dev-only coherence warning. We catch:
  //   • `pinned` without `onPinChange` (or vice versa)
  //   • `activeTab` without `onActiveTabChange` (or vice versa)
  // Each is a likely bug — the caller probably intended to control
  // that pair and forgot the handler half. Gated on
  // `import.meta.env.DEV` so the entire block tree-shakes out of
  // production bundles AND so React StrictMode's double-invoke
  // doesn't produce duplicate console output during dev.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const pinHalf = pinnedProp !== undefined;
    const pinHandler = onPinChange !== undefined;
    if (pinHalf !== pinHandler) {
      // eslint-disable-next-line no-console
      console.warn(
        "[DetailRail] partial pin control — pass both `pinned` and `onPinChange` together (or neither)"
      );
    }
    const tabHalf = activeTabProp !== undefined;
    const tabHandler = onActiveTabChange !== undefined;
    if (tabHalf !== tabHandler) {
      // eslint-disable-next-line no-console
      console.warn(
        "[DetailRail] partial tab control — pass both `activeTab` and `onActiveTabChange` together (or neither)"
      );
    }
  }, [pinnedProp, onPinChange, activeTabProp, onActiveTabChange]);

  // Inside the branches below TypeScript can't narrow `onPinChange`
  // through the separately-computed `isPinControlled`, so we check
  // the handler directly. The READ path above uses `isPinControlled`
  // (both halves must agree to USE pinnedProp); the WRITE path here
  // routes through the handler whenever it's defined — even if the
  // controlled half is missing the value, the user's click should
  // still surface to the parent rather than silently dropping. The
  // partial-control warning above fires first to surface the bug.
  const writePinned = useCallback(
    (next: boolean): void => {
      if (onPinChange !== undefined) {
        onPinChange(next);
        return;
      }
      initialReadDoneRef.current = true;
      setLocalPinned(next);
      void dispatch("settings:write", {
        library: { detailRail: { pinned: next } }
      });
    },
    [onPinChange]
  );

  const writeActiveTab = useCallback(
    (next: SidebarTab): void => {
      if (onActiveTabChange !== undefined) {
        onActiveTabChange(next);
        return;
      }
      initialReadDoneRef.current = true;
      setLocalActiveTab(next);
      void dispatch("settings:write", {
        library: { detailRail: { lastSelectedTab: next } }
      });
    },
    [onActiveTabChange]
  );

  // Auto-pop the Cart tab when the user checks their FIRST item (cart
  // count transitions 0 → 1). Subsequent additions don't re-pop, so
  // the user can switch to the Info tab while collecting without the
  // cart yanking focus back on every check. Tracks the previous count
  // in a ref so we only fire on the rising 0→1 edge.
  //
  // Two things this must not do, both of which left the editor opening
  // on Cart instead of Info:
  //   • Fire on the saved cart LOADING. The cart persists across
  //     launches and reads as empty until `cart:get` answers, so every
  //     launch with a non-empty cart looked like a 0 → N add. The ref
  //     stays null until the cart has loaded, so the first count it
  //     sees is the baseline, not an edge.
  //   • Pop the focus/reel tab from Grid. That tab is the persisted
  //     `lastSelectedTab`, which Grid does not even show, so the pop was
  //     invisible until the next capture opened. Grid pops its own tab.
  const prevCartCountRef = useRef<number | null>(null);
  const isGridView = view.kind === "grid";
  useEffect(() => {
    if (!cartLoaded) return;
    if (prevCartCountRef.current === 0 && cartCount > 0) {
      if (isGridView) setGridTab("cart");
      else writeActiveTab("cart");
    }
    prevCartCountRef.current = cartCount;
  }, [cartLoaded, cartCount, isGridView, setGridTab, writeActiveTab]);

  useEffect(() => {
    if (record === null) {
      setEnrichment(null);
      return undefined;
    }
    // Clear synchronously so child `useFieldEditor` instances snapshot
    // EMPTY accepted/suggested for the new capture instead of the
    // previous capture's stale values. The dispatch below repopulates
    // within ms. Without this clear, navigating between captures in
    // Reel mode briefly leaked the prior capture's text into the new
    // capture's inputs.
    setEnrichment(null);
    let cancelled = false;
    void dispatch("codex:enrichment", { captureId: record.id }).then((result) => {
      if (!cancelled) {
        setEnrichment(result.ok ? result.value : null);
      }
    });
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.aiRunUpdated, (payload) => {
      const next = (payload as { enrichment?: CaptureEnrichment | null }).enrichment;
      if (next === undefined || next === null || next.captureId !== record.id) return;
      setEnrichment(next);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [record?.id]);

  useEffect(() => {
    void refreshBudgetStatus();
    const unsubscribeBudget = window.pwrsnapApi?.on(EVENT_CHANNELS.aiBudgetUpdated, (payload) => {
      setBudgetStatus(payload as AiEnrichmentBudgetStatus);
    });
    const unsubscribeSettings = window.pwrsnapApi?.on(EVENT_CHANNELS.settingsChanged, (payload) => {
      const { settings } = payload as SettingsChangedEvent;
      if (settings.ai.budgetSafetyDisabledAt === null) {
        void refreshBudgetStatus();
      }
    });
    return () => {
      unsubscribeBudget?.();
      unsubscribeSettings?.();
    };
  }, [refreshBudgetStatus]);

  // Tabs are memo'd UNCONDITIONALLY (Rules of Hooks: every render
  // must call the same hooks in the same order). The original
  // implementation kept `useMemo` BELOW the `view.kind === "grid"`
  // / `record === null` early returns, which silently broke React's
  // hook-count invariant the moment the component transitioned from
  // grid (returns null after fewer hooks) to focus (continues past
  // the early returns and reaches the useMemo). React detects the
  // mismatch and bails the render — the parent commit never
  // applies, the outer `.psl[data-mode]` stays at "grid", and any
  // E2E that exercises the cell-click → focus transition hangs on
  // the data-mode assertion (caught via library-source-filter.spec
  // L373 on CI). Compute tabs up front; the early returns below
  // just gate rendering, not hook-count.
  const hasOcrText = (enrichment?.ocrText ?? "").length > 0;
  // Layer-tab gating, as stable primitives so the tabs memo doesn't
  // churn on every selection change (the layersApi object's identity
  // changes whenever the editor's selection does).
  const isImageCapture = record?.kind === "image";
  const hasLayersApi = layersApi !== null;
  const ownFamilyId = record?.family_id ?? null;
  const ownFamilySize =
    ownFamilyId === null
      ? 0
      : families.find((family) => family.familyId === ownFamilyId)?.liveCount ?? 0;
  const tabs: ReadonlyArray<RightActivityTab<SidebarTab>> = useMemo(
    () => [
      // Every tab carries a `title` (tooltip) and, whenever it can show
      // the accent dot, a `badgeLabel` naming what the dot points at.
      // The dot means the same thing on every tab — "this tab has
      // content waiting for you" — and `badgeLabel` says which content.
      {
        id: "info",
        label: "Info",
        title: "Info — details, AI drafts, tags",
        icon: INFO_ICON
      },
      {
        id: "ocr",
        label: "OCR",
        title: hasOcrText ? "OCR — extracted text ready" : "OCR — no extracted text",
        badge: hasOcrText,
        badgeLabel: "extracted text available",
        icon: OCR_ICON
      },
      {
        id: "chat",
        label: "Chat",
        title: "Chat with AI",
        icon: CHAT_ICON
      },
      // Project tab appears only when any sizzle project exists in
      // the workspace. The panel itself handles the "this capture
      // isn't in any project yet" case so the tab itself is a
      // workspace-level affordance, not a per-capture one.
      ...(sizzleProjects.length > 0
        ? [
            {
              id: "project" as const,
              label: "Project",
              title:
                containingProjects.length > 0
                  ? `In ${containingProjects.length} Sizzle Reel${containingProjects.length === 1 ? "" : "s"}`
                  : "Not yet in a Sizzle Reel",
              badge: containingProjects.length > 0,
              badgeLabel: "already in a Sizzle Reel",
              icon: PROJECT_ICON
            }
          ]
        : []),
      // Cart tab appears whenever the draft cart is non-empty. It's a
      // workspace-global affordance (not per-capture), so unlike the
      // Project tab it doesn't depend on the selected record. The
      // count rides in the label so the user sees how many assets
      // they've collected at a glance.
      ...(cartCount > 0
        ? [
            {
              id: "cart" as const,
              label: `Cart ${cartCount}`,
              title: `${cartCount} asset${cartCount === 1 ? "" : "s"} collected for a Sizzle Reel`,
              badge: true,
              badgeLabel: `${cartCount} asset${cartCount === 1 ? "" : "s"} collected`,
              icon: CART_ICON
            }
          ]
        : []),
      // Family tab appears once any duplicate family exists. Like Cart it
      // is a workspace-level list (every family), and it also leads with
      // the selected snap's own family; the dot says the selected snap
      // has copies.
      ...(families.length > 0
        ? [
            {
              id: "family" as const,
              label: "Family",
              title:
                ownFamilySize > 1
                  ? `${ownFamilySize} snaps in this family`
                  : `${families.length} duplicate famil${families.length === 1 ? "y" : "ies"}`,
              badge: ownFamilySize > 1,
              badgeLabel: "this snap has copies",
              icon: FAMILY_ICON
            }
          ]
        : []),
      // Properties + Layers tabs — only for image captures with an
      // editor mounted (the editor publishes `layersApi`; videos mount
      // no editor, so both tabs are absent). Gated on `hasLayersApi`
      // (a stable boolean) rather than the api object so the memo
      // doesn't recompute on every selection change.
      ...(isImageCapture && hasLayersApi
        ? [
            {
              id: "properties" as const,
              label: "Properties",
              title: "Selected layer properties",
              icon: PROPERTIES_ICON
            },
            {
              id: "layers" as const,
              label: "Layers",
              title: "Layers",
              icon: LAYERS_ICON
            }
          ]
        : [])
    ],
    [
      hasOcrText,
      sizzleProjects.length,
      containingProjects.length,
      cartCount,
      families.length,
      ownFamilySize,
      isImageCapture,
      hasLayersApi
    ]
  );

  // Grid restricts the rail to Info + OCR + Cart (the cross-asset cart
  // tab, surfaced when the cart is non-empty). Chat/Project stay
  // focus/reel-only; the export footer rides along for free. `tabs`
  // already gates the Cart entry on cartCount > 0, so this picks it up
  // only when there's actually a cart.
  const gridTabs = useMemo(
    () =>
      tabs.filter(
        (t) => t.id === "info" || t.id === "ocr" || t.id === "cart" || t.id === "family"
      ),
    [tabs]
  );

  // If the active tab no longer exists in the tab set — e.g. the user
  // was on the Cart tab and then committed/cleared the cart (the Cart
  // tab is gated on cartCount > 0), or the only sizzle project got
  // deleted while on the Project tab — fall back to Info. Without this
  // the RightActivityBar would render a panel for a tab with no
  // corresponding chip in the strip (an orphaned/headless panel).
  useEffect(() => {
    if (!tabs.some((t) => t.id === activeTab)) {
      writeActiveTab("info");
    }
  }, [tabs, activeTab, writeActiveTab]);

  // Same orphan guard for the grid-local tab: if the cart empties while
  // the grid Cart tab is active, fall back to Info so the bar and panel
  // don't disagree.
  useEffect(() => {
    if (!gridTabs.some((t) => t.id === gridTab)) {
      setGridTab("info");
    }
  }, [gridTabs, gridTab]);

  // Cart-only empty state: in Grid with a non-empty cart but nothing
  // selected, render the rail with just the Cart tab. This keeps the cart
  // INSIDE the right bar — toggle-controlled, collapsible, dismissable —
  // instead of an orphaned separate rail the layout toggle can't reach.
  // Info/OCR and the export footer all need a selected capture, so none
  // of them show here. (Hooks all run above this branch — see below.)
  if (record === null && view.kind === "grid" && cartCount > 0) {
    const cartOnlyTabs = tabs.filter((t) => t.id === "cart");
    return (
      <aside className="psl__right psl__right--vertical" aria-label="Project asset cart">
        <div className="psl__right-content">
          <RightActivityBar
            tabs={cartOnlyTabs}
            activeTab="cart"
            pinned={pinned}
            onTabChange={() => undefined}
            onPinChange={writePinned}
            renderPanel={() => (
              <div className="psl__right-body psl__right-body--cart">
                <CartPanel
                  onJumpTo={onCartJumpTo}
                  onTrashAll={onCartTrashAll}
                  onSavedAsGroup={onCartSavedAsGroup}
                />
              </div>
            )}
            testIdPrefix="psl-right"
            pinnedWidthPx="fill"
            keyboardEnabled={false}
          />
        </div>
      </aside>
    );
  }
  // Pinned Grid with nothing selected: keep the inspector column (so
  // selecting a tile later updates in place and cannot reflow the
  // grid) but render an inert empty shell — no footer, no per-capture
  // IPC beyond what the hooks above already gated on `record === null`.
  if (record === null && view.kind === "grid" && pinned) {
    return (
      <aside className="psl__right psl__right--vertical" aria-label="Capture details">
        <div className="psl__right-content">
          <RightActivityBar
            tabs={gridTabs}
            activeTab={gridTabs.some((t) => t.id === gridTab) ? gridTab : "info"}
            pinned={pinned}
            onTabChange={setGridTab}
            onPinChange={writePinned}
            renderPanel={() => (
              <div className="psl__right-body">
                {/* Grid default-selects the first visible capture once
                    settings hydrate (resolveDefaultPinnedGridSelection),
                    so the only way to sit here for more than a frame is
                    an empty visible set — a filter that matches nothing,
                    or a library with no captures yet (first run). Word
                    it so it's true in both, and don't tell the user to
                    select something they can't. */}
                <div className="psl__right-empty" data-testid="psl-right-empty">
                  No captures to show.
                </div>
              </div>
            )}
            testIdPrefix="psl-right"
            pinnedWidthPx={320}
            keyboardEnabled={false}
          />
        </div>
      </aside>
    );
  }
  // No selection (and no cart / pinned-grid shell to show) → no rail.
  // This single guard covers unpinned grid-empty, focus, and reel.
  // Hooks above this point run every render regardless of view.kind —
  // do NOT move any hook below here (Rules of Hooks; guarded by
  // DetailRail.test + library-*-spec).
  if (record === null) return null;

  // Grid uses its own restricted tab set + local tab; focus/reel use the
  // full set + the parent-controlled tab. Pin is shared across modes.
  const isGrid = view.kind === "grid";
  const railTabs = isGrid ? gridTabs : tabs;
  const railActiveTab = isGrid ? gridTab : activeTab;
  const onRailTabChange = isGrid ? setGridTab : writeActiveTab;

  const capturedAt = formatTimestamp(record.captured_at);
  const sourceName = record.source_app_name ?? "Unknown app";
  const appId = mapBundleIdToAppId(record.source_app_bundle_id);
  const hasExactRenderMetrics = renderMetrics.high?.exact === true;
  // `record.video` is `VideoCaptureMetadata | null | undefined` even
  // for video-kind records (older recordings persisted before the
  // metadata column was backfilled). Carry both checks into the
  // boolean so the video-branch JSX can assume `videoMeta` is present.
  const videoMeta =
    record.kind === "video" && record.video !== null && record.video !== undefined
      ? record.video
      : null;
  const isVideo = videoMeta !== null;
  // `0:03–0:11 (8 s)` when the persisted trim is a strict sub-range,
  // null for the full clip (eyebrow reads plain `EXPORT`).
  const videoExportRangeLabel =
    videoMeta === null
      ? null
      : exportRangeLabel(videoRange, videoMeta.durationSec, videoSegments);
  const codexStatus = enrichment?.status ?? null;
  const draftAvailable =
    (enrichment?.suggestedTitle ?? "").trim().length > 0 ||
    (enrichment?.suggestedDescription ?? "").trim().length > 0;
  const titleAccepted =
    enrichment?.acceptedTitle !== null &&
    enrichment?.acceptedTitle !== undefined &&
    enrichment.acceptedTitle === enrichment.suggestedTitle;
  const descriptionAccepted =
    enrichment?.acceptedDescription !== null &&
    enrichment?.acceptedDescription !== undefined &&
    enrichment.acceptedDescription === enrichment.suggestedDescription;
  const allDraftsAccepted =
    (enrichment?.suggestedTitle ?? "") !== "" &&
    (enrichment?.suggestedDescription ?? "") !== "" &&
    titleAccepted &&
    descriptionAccepted;
  const aiSafetyDisabled = budgetStatus?.mode === "safety_disabled";

  // renderPanel returns the panel BODY only — the outer role="tabpanel"
  // wrapper (with id + aria-labelledby) is supplied by RightActivityBar
  // so the tab→panel aria-controls link is single-source-of-truth. Two
  // nested role="tabpanel" elements would confuse assistive tech about
  // which container is the "real" panel.
  const renderPanel = (id: SidebarTab): ReactElement => {
    if (id === "info") {
      return (
        <div className="psl__right-body">
          {isGrid && activeGroup !== null ? (
            <GroupFilmstrip
              members={activeGroup.members}
              activeMemberId={activeGroup.activeMemberId}
              onSelectMember={activeGroup.onSelectMember}
              onOpenMember={activeGroup.onOpenMember}
              onRemoveFromGroup={activeGroup.onRemoveMember}
              onTrashMember={activeGroup.onTrashMember}
              confirmBeforeTrash={confirmBeforeTrash}
              {...(onDontAskAgainTrash !== undefined
                ? { onDontAskAgainTrash }
                : {})}
              compact
            />
          ) : null}
          <DetailTab
            record={record}
            enrichment={enrichment}
            sourceName={sourceName}
            appId={appId}
            capturedAt={capturedAt}
            codexStatus={codexStatus}
            draftAvailable={draftAvailable}
            allDraftsAccepted={allDraftsAccepted}
            aiSafetyDisabled={aiSafetyDisabled}
            regenerateLabel={regenerateLabel}
            fallbackFromLabel={fallbackFromLabel}
            autoApply={autoApply}
            onSetAutoApply={(next) => {
              const previous = autoApply;
              setAutoApply(next);
              void dispatch("settings:write", { ai: { autoAcceptSuggestions: next } }).then((result) => {
                if (!result.ok) setAutoApply(previous);
              });
            }}
            onEnrichmentUpdate={setEnrichment}
            onOpenEnrichmentRepair={onOpenEnrichmentRepair}
            enrichmentFailedCount={enrichmentFailedCount}
          />
        </div>
      );
    }
    if (id === "ocr") {
      return (
        <div className="psl__right-body">
          <OcrTab
            record={record}
            enrichment={enrichment}
            aiSafetyDisabled={aiSafetyDisabled}
            regenerateLabel={regenerateLabel}
            fallbackFromLabel={fallbackFromLabel}
          />
        </div>
      );
    }
    if (id === "project") {
      return (
        <div className="psl__right-body">
          <ProjectTab
            record={record}
            allProjects={sizzleProjects}
            containingProjects={containingProjects}
            activeProjectId={activeProjectId}
            onSelectProject={setActiveProjectId}
          />
        </div>
      );
    }
    if (id === "cart") {
      // CartPanel is workspace-global — it reads the cart itself via
      // useDraftCart and doesn't need the selected record.
      return (
        <div className="psl__right-body psl__right-body--cart">
          <CartPanel
            onJumpTo={onCartJumpTo}
            onTrashAll={onCartTrashAll}
            onSavedAsGroup={onCartSavedAsGroup}
          />
        </div>
      );
    }
    if (id === "family") {
      return (
        <div className="psl__right-body">
          <FamilyTab
            record={record}
            families={families}
            onSelectMember={(captureId) => onSelectFamilyMember?.(captureId)}
            onFilterFamily={(familyId) => onFilterFamily?.(familyId)}
          />
        </div>
      );
    }
    if (id === "properties") {
      return (
        <div className="psl__right-body">
          <LayerPropertiesPanel
            captureId={record.id}
            selectedLayerIds={selectedLayerIds}
            api={layersApi}
          />
        </div>
      );
    }
    if (id === "layers") {
      return (
        <div className="psl__right-body">
          <LayersPanel
            captureId={record.id}
            selectedLayerIds={selectedLayerIds}
            api={layersApi}
          />
        </div>
      );
    }
    return (
      <div className="psl__right-body psl__right-body--chat">
        <LibraryChatPanel anchorCaptureId={record.id} />
      </div>
    );
  };

  // Panel-local footer — the per-capture copy / export / file / trash
  // controls. Rendered INSIDE the panel column (via `renderPanelFooter`)
  // rather than as a sibling spanning the whole aside. Two things fall
  // out of that: the 38px activity rail now runs unbroken from the top
  // of the aside to its bottom edge instead of stopping where the
  // footer started, and the hover-popped panel carries the exact same
  // controls the pinned panel does (so unpinning no longer has to
  // `display: none` the footer away).
  const renderFooter = (id: SidebarTab): ReactElement | null => {
    // The per-capture copy/file footer applies to the SELECTED capture,
    // which is confusing under the Cart tab (whose actions are about the
    // whole collection). Omit it there — the cart's own export (Zip)
    // lives in the Cart panel.
    if (id === "cart") return null;
    const showGroupExport = activeGroup !== null && groupExportScope === "group";
    const groupSuggestedName =
      enrichmentTitle ??
      activeGroup?.members[0]?.source_app_name ??
      "group";
    return (
      <div className="psl__right-footer" data-testid="psl-right-footer">
        {activeGroup !== null ? (
          <div
            className="psl__group-export-scope"
            role="radiogroup"
            aria-label="Export target"
            data-testid="group-export-scope"
          >
            <button
              type="button"
              role="radio"
              aria-checked={groupExportScope === "group"}
              className={
                "psl__group-export-scope-btn" +
                (groupExportScope === "group" ? " is-on" : "")
              }
              onClick={() => setGroupExportScope("group")}
            >
              Group ({activeGroup.members.length})
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={groupExportScope === "snap"}
              className={
                "psl__group-export-scope-btn" +
                (groupExportScope === "snap" ? " is-on" : "")
              }
              onClick={() => setGroupExportScope("snap")}
            >
              This snap
            </button>
          </div>
        ) : null}
        {showGroupExport ? (
          <>
            <CartExportPanel
              captureIds={groupMemberIds}
              records={groupRecordsMap}
              settling={false}
              suggestedName={groupSuggestedName}
              scopeLabel="group"
            />
            <div className="psl__action-row">
              {isGrid ? (
                <button
                  type="button"
                  data-tip="Open group on the stage"
                  onClick={() => activeGroup.onOpenMember(activeGroup.activeMemberId)}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                  Edit
                </button>
              ) : null}
              <button
                type="button"
                data-tip="Split into individual snaps"
                onClick={() => activeGroup.onUngroup()}
                data-testid="group-ungroup-btn"
              >
                Ungroup
              </button>
              <DeleteConfirm
                message={`Move group of ${activeGroup.members.length} captures to Trash?`}
                detail={`All ${activeGroup.members.length} captures can be restored with Undo.`}
                placement="top"
                enabled={confirmBeforeTrash}
                {...(onDontAskAgainTrash !== undefined
                  ? { onDontAskAgain: onDontAskAgainTrash }
                  : {})}
                onConfirm={() => activeGroup.onTrashGroup()}
              >
                {(trigger) => (
                  <button
                    type="button"
                    className="is-danger"
                    aria-label="Move group to Trash"
                    data-tip={`Move all ${activeGroup.members.length} snaps to Trash`}
                    data-testid="group-trash-btn"
                    {...trigger}
                  >
                    <PsIcon name="trash" size={13} line={1.2} />
                  </button>
                )}
              </DeleteConfirm>
            </div>
          </>
        ) : (
        <>
        <div>
          <div className="psl__copy-eyebrow">
            <span data-testid="psl-export-eyebrow">
              {isVideo && videoMeta !== null ? (
                <>
                  Export
                  {videoExportRangeLabel !== null && (
                    <>
                      {" · "}
                      <span className="psl__copy-eyebrow-range">{videoExportRangeLabel}</span>
                    </>
                  )}
                </>
              ) : (
                "Copy to clipboard"
              )}
            </span>
            <span className="psl__copy-eyebrow-line" />
            {isVideo ? null : (
              <span className="psl__copy-eyebrow-meta">
                {hasExactRenderMetrics ? "actual files" : "rendering files"}
              </span>
            )}
          </div>
          {isVideo && videoMeta !== null ? (
            // 6-card grid (2 rows × 3 cards) — GIF L/M/H on top,
            // MP4 L/M/H below. Each card supports click-copy +
            // FILE-chip copy-path + FILE-chip drag-out, mirroring
            // the image L/M/H affordances. State + metrics live in
            // the two hooks above; the grid is purely presentational.
            <div data-testid="psl-copy-row-video">
              <VideoFrameRow
                captureId={record.id}
                widthPx={record.width_px}
                heightPx={record.height_px}
              />
              <VideoExportPresetGrid
                metrics={videoPresetMetrics}
                states={videoExportStates}
                modes={videoExportModes}
                queueStates={videoExportQueueStates}
                onCopy={triggerVideoCopy}
                onCopyPath={triggerVideoCopyPath}
                onDrag={triggerVideoDrag}
                onRender={triggerVideoRender}
                onOpenQueue={openVideoRenderQueue}
                shortcutPlatform={shortcutPlatform}
                showShortcutHints={isGrid}
                mp4Audio={mp4AudioControl}
              />
            </div>
          ) : (
            <div className="psl__copy-row">
              {resolveImageCopyCards({
                widthPx: record.width_px,
                heightPx: record.height_px,
                devicePixelRatio: record.device_pixel_ratio,
                byteSize: record.byte_size,
                strategy: exportStrategy,
                metrics: renderMetrics,
                platform: window.pwrsnapApi?.platform
              }).map((card) => (
                <CopyButton
                  key={`${record.id}:${card.preset}`}
                  preset={card.preset}
                  label={card.label}
                  dim={card.dim}
                  bytes={card.bytes}
                  tag={card.tag}
                  disabled={card.disabled}
                  // Image BYTES, via the shared helper so every copy
                  // surface stays in lockstep (see clipboard-copy.ts —
                  // PR #232 drifted this card body to a file URL).
                  onCopy={(preset) => copyImagePreset(record.id, preset)}
                  shortcutPlatform={shortcutPlatform}
                  showShortcutHint={isGrid}
                  onCopyPath={(preset) => copyImagePresetPath(record.id, preset)}
                  onDrag={(preset) => startCaptureDrag(record.id, preset)}
                  copyPulse={copyPulses?.[card.preset] ?? 0}
                />
              ))}
            </div>
          )}
        </div>

        <div className="psl__action-row">
          {record.deleted_at !== null ? (
            <>
              <button
                type="button"
                title="Restore from Trash"
                onClick={() => {
                  if (onRestore !== undefined) onRestore(record.id);
                  else void dispatch("library:restore", { id: record.id });
                }}
              >
                <PsIcon name="restore" size={13} line={1.2} />
                Restore
              </button>
              <button
                type="button"
                className="is-danger"
                title="Delete permanently"
                onClick={() => {
                  if (onPurge !== undefined) {
                    onPurge(record.id);
                    return;
                  }
                  const ok = window.confirm(
                    "Permanently delete this capture? This cannot be undone."
                  );
                  if (!ok) return;
                  void dispatch("library:purge", { id: record.id });
                }}
              >
                <PsIcon name="purge" size={13} line={1.2} />
                Delete
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                // "File" alone does not say what a click does; the
                // tooltip does.
                data-tip={`Reveal in ${desktopFileManagerName(window.pwrsnapApi?.platform)}`}
                data-tip-detail={isVideo ? undefined : "Or drag the PNG file out"}
                // Image: this is the only drag affordance in the
                // rail, so it carries `draggable` + HIGH preset.
                // Video: drag-out lives in the 6-card grid above
                // (each card drags its own format/preset combo via
                // `startVideoDrag`). The action-row button stays a
                // simple click-to-reveal affordance —
                // no drag for video, no encoding triggered here.
                draggable={!isVideo}
                onClick={() => {
                  void dispatch("capture:reveal", { captureId: record.id });
                }}
                onDragStart={(event) => {
                  event.preventDefault();
                  startCaptureDrag(record.id, "high");
                }}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <path d="M14 2v6h6" />
                </svg>
                File
              </button>
              {onDuplicate !== undefined && (
                <DuplicateChooser
                  record={record}
                  prefs={duplicatePrefs}
                  onDuplicate={onDuplicate}
                />
              )}
              {view.kind !== "focus" && view.kind !== "reel" && (
                <button
                  type="button"
                  title="Open in editor"
                  onClick={() => {
                    void dispatch("editor:open", { captureId: record.id });
                  }}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" />
                  </svg>
                  Editor
                </button>
              )}
              <DeleteConfirm
                message="Move to Trash?"
                detail="You can undo this."
                placement="top"
                enabled={confirmBeforeTrash}
                {...(onDontAskAgainTrash !== undefined
                  ? { onDontAskAgain: onDontAskAgainTrash }
                  : {})}
                onConfirm={() => {
                  if (onTrash !== undefined) onTrash(record.id);
                  else void dispatch("library:delete", { id: record.id });
                }}
              >
                {(trigger) => (
                  <button
                    type="button"
                    className="is-danger"
                    aria-label="Move to Trash"
                    data-tip="Move to Trash"
                    {...trigger}
                  >
                    <PsIcon name="trash" size={13} line={1.2} />
                  </button>
                )}
              </DeleteConfirm>
            </>
          )}
        </div>
        </>
        )}
      </div>
    );
  };

  return (
    <aside className="psl__right psl__right--vertical" aria-label="Capture details">
      <div className="psl__right-content">
        <RightActivityBar
          tabs={railTabs}
          activeTab={railActiveTab}
          pinned={pinned}
          onTabChange={onRailTabChange}
          onPinChange={writePinned}
          renderPanel={renderPanel}
          renderPanelFooter={renderFooter}
          testIdPrefix="psl-right"
          // "fill", not 320: the aside owns a fixed 360px column
          // (`--right-col`) and draws the ONE separator between the
          // stage and the rail. A hardcoded panel width leaves the
          // rail's slack track a 1–2px gutter beside that separator,
          // which reads as a double rule.
          pinnedWidthPx="fill"
          shortcutPlatform={shortcutPlatform}
          keyboardEnabled={!isGrid}
        />
      </div>
    </aside>
  );
}

const INFO_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8h0M11 12h1v5h1" />
  </svg>
);

const OCR_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 7V5h4M20 7V5h-4M4 17v2h4M20 17v2h-4" />
    <path d="M7 9h10M7 13h10M7 17h6" />
  </svg>
);

const CHAT_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 5h16v11H8l-4 4z" />
  </svg>
);

/** Stacked-film icon for the Project tab. Same "play strip"
 *  language used by the sidebar Sizzle Reels rows, to keep the
 *  Library/Right-Rail/Sidebar visual triad consistent. */
const PROJECT_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3" y="6" width="14" height="12" rx="2" />
    <path d="m17 10 4-2v8l-4-2z" fill="currentColor" />
  </svg>
);

const NO_FAMILIES: readonly CaptureFamilySummary[] = [];
const DEFAULT_DUPLICATE_PREFS: LibraryDuplicateWithEditsSettings = { image: true, video: true };

/** Two overlapping frames — the same mark as the ⧉ tile glyph. */
const FAMILY_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
  </svg>
);

/** Checklist / collected-items icon for the Cart tab. */
const CART_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M3 5h2l1.6 9.5a1 1 0 0 0 1 .8h8.8a1 1 0 0 0 1-.8L20 8H6" />
    <circle cx="9" cy="19" r="1.2" fill="currentColor" />
    <circle cx="17" cy="19" r="1.2" fill="currentColor" />
  </svg>
);

const PROPERTIES_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 7h16M4 17h16" />
    <circle cx="9" cy="7" r="2" />
    <circle cx="15" cy="17" r="2" />
  </svg>
);

const LAYERS_ICON: ReactElement = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m12 3 9 5-9 5-9-5 9-5Z" />
    <path d="m3 13 9 5 9-5" />
    <path d="m3 17 9 5 9-5" />
  </svg>
);

type DetailTabProps = {
  readonly record: CaptureRecord;
  readonly enrichment: CaptureEnrichment | null;
  readonly sourceName: string;
  readonly appId: ReturnType<typeof mapBundleIdToAppId>;
  readonly capturedAt: string;
  readonly codexStatus: CaptureEnrichment["status"] | null;
  readonly draftAvailable: boolean;
  readonly allDraftsAccepted: boolean;
  readonly aiSafetyDisabled: boolean;
  /** Current target for the Regenerate action only. */
  readonly regenerateLabel: string;
  /** The primary backend this run's caption fallback stood in for. */
  readonly fallbackFromLabel?: string | undefined;
  /** Current auto-apply setting, or null when the control should not show. */
  readonly autoApply: boolean | null;
  readonly onSetAutoApply: (next: boolean) => void;
  readonly onEnrichmentUpdate: (next: CaptureEnrichment) => void;
  readonly onOpenEnrichmentRepair?: (() => void) | undefined;
  readonly enrichmentFailedCount?: number | null | undefined;
};

function DetailTab({
  record,
  enrichment,
  sourceName,
  appId,
  capturedAt,
  codexStatus,
  draftAvailable,
  allDraftsAccepted,
  aiSafetyDisabled,
  regenerateLabel,
  fallbackFromLabel,
  autoApply,
  onSetAutoApply,
  onEnrichmentUpdate,
  onOpenEnrichmentRepair,
  enrichmentFailedCount
}: DetailTabProps): ReactElement {
  const acceptedTitle = enrichment?.acceptedTitle ?? "";
  const suggestedTitle = enrichment?.suggestedTitle ?? "";
  const acceptedDescription = enrichment?.acceptedDescription ?? "";
  const suggestedDescription = enrichment?.suggestedDescription ?? "";
  const acceptedFilenameStem = enrichment?.acceptedFilenameStem ?? "";
  const suggestedFilenameStem = enrichment?.suggestedFilenameStem ?? "";
  const effectiveFilenameStem = acceptedFilenameStem || suggestedFilenameStem;
  const [usageDetail, setUsageDetail] = useState<AiRunUsageDetail | null>(null);

  useEffect(() => {
    const runId = enrichment?.latestRunId ?? null;
    if (runId === null) {
      setUsageDetail(null);
      return;
    }
    let cancelled = false;
    const load = (): void => {
      void dispatch("codex:usageRunDetail", { runId }).then((result) => {
        if (!cancelled) {
          setUsageDetail(result.ok && isAiRunUsageDetail(result.value) ? result.value : null);
        }
      });
    };
    load();
    const off = subscribe(EVENT_CHANNELS.settingsChanged, load);
    return () => {
      cancelled = true;
      off();
    };
  }, [enrichment?.latestRunId, enrichment?.status, enrichment?.fallbackFrom]);

  const [titleValue, titleOrigin, setTitleEdit, commitTitle] = useFieldEditor({
    captureId: record.id,
    accepted: acceptedTitle,
    suggested: suggestedTitle
  });
  const [descriptionValue, descriptionOrigin, setDescriptionEdit, commitDescription] =
    useFieldEditor({
      captureId: record.id,
      accepted: acceptedDescription,
      suggested: suggestedDescription
    });
  const [filenameValue, filenameOrigin, setFilenameEdit] = useFieldEditor({
    captureId: record.id,
    accepted: effectiveFilenameStem,
    suggested: ""
  });

  const pendingTags =
    enrichment?.suggestedTags.filter(
      (tag) => tag.id !== undefined && tag.accepted_at === null && tag.rejected_at === null
    ) ?? [];
  const acceptedTags = enrichment?.acceptedTags ?? [];

  const acceptTitleIfNeeded = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (trimmed.length === 0) return;
      if (trimmed === acceptedTitle) return;
      const result = await dispatch("codex:acceptTitle", {
        captureId: record.id,
        title: trimmed
      });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [acceptedTitle, onEnrichmentUpdate, record.id]
  );

  const acceptDescriptionIfNeeded = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (trimmed.length === 0) return;
      if (trimmed === acceptedDescription) return;
      const result = await dispatch("codex:acceptDescription", {
        captureId: record.id,
        description: trimmed
      });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [acceptedDescription, onEnrichmentUpdate, record.id]
  );

  const acceptFilenameIfNeeded = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (trimmed.length === 0) return;
      if (trimmed === effectiveFilenameStem) return;
      const result = await dispatch("codex:acceptFilenameStem", {
        captureId: record.id,
        filenameStem: trimmed
      });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [effectiveFilenameStem, onEnrichmentUpdate, record.id]
  );

  // Per-field draft acceptance — the prior bulk "Use draft" button
  // accepted title + description + every pending tag in one click,
  // which surprised users in two ways:
  //   1. Pending tags they'd ignored on the float-over (e.g., `github`)
  //      got applied along with the text drafts.
  //   2. The accepted title/description got overwritten with no
  //      preview of what they were about to lose.
  // Now: each field's drafted text is previewed below the input with
  // an inline "Use" button. Tags continue to live in <TagEditor/>
  // with their own +/× per-suggestion controls.
  // Per-field Use callbacks both commit() locally AND dispatch the
  // accept verb. Without the commit, a user mid-edit (origin=manual)
  // would click Use and only see their typed text — the sync effect
  // deliberately leaves manual edits alone, so the broadcast that
  // lands back from the server wouldn't replace the textarea value.
  // Commit forces a local override so the click feels instant; the
  // server broadcast that lands moments later is a no-op (same
  // value + origin).
  // Per-field Use callbacks: commit() locally (instant feedback even
  // when origin=manual), dispatch the accept verb, roll back the
  // commit on failure so the UI doesn't lie about what's persisted.
  // "Roll back" means setting the field back to the prior server-side
  // state — if there was an accepted value before, it returns to
  // "accepted" with that value; otherwise it falls back to the
  // suggested italic preview. Mid-typing manual text is lost on
  // failure, but a Use-button dispatch failure is a rare edge case.
  const acceptTitleDraft = useCallback(async () => {
    if (suggestedTitle.trim().length === 0) return;
    commitTitle(suggestedTitle, "accepted");
    const result = await dispatch("codex:acceptTitle", {
      captureId: record.id,
      title: suggestedTitle
    });
    if (result.ok) {
      onEnrichmentUpdate(result.value);
    } else {
      commitTitle(acceptedTitle, acceptedTitle.length > 0 ? "accepted" : "suggested");
    }
  }, [acceptedTitle, commitTitle, onEnrichmentUpdate, record.id, suggestedTitle]);

  const acceptDescriptionDraft = useCallback(async () => {
    if (suggestedDescription.trim().length === 0) return;
    commitDescription(suggestedDescription, "accepted");
    const result = await dispatch("codex:acceptDescription", {
      captureId: record.id,
      description: suggestedDescription
    });
    if (result.ok) {
      onEnrichmentUpdate(result.value);
    } else {
      commitDescription(
        acceptedDescription,
        acceptedDescription.length > 0 ? "accepted" : "suggested"
      );
    }
  }, [
    acceptedDescription,
    commitDescription,
    onEnrichmentUpdate,
    record.id,
    suggestedDescription
  ]);

  const titleDraftDiverged =
    suggestedTitle.trim().length > 0 && suggestedTitle !== acceptedTitle;
  const descriptionDraftDiverged =
    suggestedDescription.trim().length > 0 && suggestedDescription !== acceptedDescription;

  const regenerate = useCallback(() => {
    void dispatch("codex:enrich", {
      captureId: record.id,
      triggerSource: "library-regenerate"
    });
  }, [record.id]);

  // Bulk "Use draft" — applies title + description atomically
  // in one server transaction via `codex:acceptAllDrafts`. Optimistic
  // local commits for instant feedback; the server broadcast that
  // lands moments later is a no-op. Filename suggestions are already
  // the effective filename while accepted_filename_stem remains a
  // user override, so the bulk action deliberately leaves filename
  // alone. Tags stay user-driven (their own +/× chip controls) to
  // avoid surprise-accepts.
  const acceptAllTextDrafts = useCallback(async () => {
    const wantTitle = titleDraftDiverged;
    const wantDescription = descriptionDraftDiverged;
    if (!wantTitle && !wantDescription) return;

    if (wantTitle) commitTitle(suggestedTitle, "accepted");
    if (wantDescription) commitDescription(suggestedDescription, "accepted");

    const payload: {
      captureId: string;
      title?: string;
      description?: string;
    } = { captureId: record.id };
    if (wantTitle) payload.title = suggestedTitle;
    if (wantDescription) payload.description = suggestedDescription;

    const result = await dispatch("codex:acceptAllDrafts", payload);
    if (result.ok) {
      onEnrichmentUpdate(result.value);
    } else {
      // Roll back the optimistic commits so the UI doesn't lie about
      // what the server accepted. Re-derive origin from the
      // server-side state we last had.
      if (wantTitle) commitTitle(acceptedTitle, acceptedTitle.length > 0 ? "accepted" : "suggested");
      if (wantDescription)
        commitDescription(
          acceptedDescription,
          acceptedDescription.length > 0 ? "accepted" : "suggested"
        );
    }
  }, [
    acceptedDescription,
    acceptedTitle,
    commitDescription,
    commitTitle,
    descriptionDraftDiverged,
    onEnrichmentUpdate,
    record.id,
    suggestedDescription,
    suggestedTitle,
    titleDraftDiverged
  ]);

  const hasAnyDraft = titleDraftDiverged || descriptionDraftDiverged;
  const codexBusy = codexStatus === "queued" || codexStatus === "running";
  return (
    <>
      <div className="psl__detail-meta">
        <div className="psl__detail-name">{sourceName} snap</div>
        {typeof record.source_window_title === "string" &&
        record.source_window_title.length > 0 ? (
          <div className="psl__detail-window-row">
            <span className="psl__detail-window-label">Window title</span>
            <span
              className="psl__detail-window-title"
              data-testid="detail-window-title"
              dir="auto"
            >
              {record.source_window_title}
            </span>
          </div>
        ) : null}
        <div className="psl__detail-row">
          <span>
            <b>
              {record.width_px}×{record.height_px}
            </b>
          </span>
          <span>{formatBytes(record.byte_size)}</span>
          <span>{record.kind === "image" ? "PNG" : record.kind.toUpperCase()}</span>
          <span>{capturedAt}</span>
        </div>
        {/* Header only carries the source-app chip — accepted content
            tags render below in <TagEditor/> so they aren't duplicated.
            Used to also mirror `acceptedTags` here, which produced two
            "live" tag rows in the sidebar (the user-reported goof). */}
        <div className="psl__detail-tags">
          <AppTag
            app={appId}
            name={sourceName}
            bundleId={record.source_app_bundle_id ?? undefined}
          />
        </div>
      </div>

      <CodexStatusPill
        status={codexStatus}
        draftAvailable={draftAvailable}
        accepted={allDraftsAccepted}
        safetyDisabled={aiSafetyDisabled}
        providerLabel={null}
        error={enrichment?.error}
        // The usage strip below names the model that actually answered; the
        // chip says it wasn't the usual one, and the tooltip which one failed.
        fallbackFrom={fallbackFromLabel}
        fallbackAfterRefusal={isAppleFmProvider(enrichment?.fallbackFrom)}
        clock={enrichmentRunClock(enrichment)}
        // Only recorded run metadata supplies attribution, once. Defaults
        // belong to the Regenerate tooltip, even while this detail is loading.
        {...(usageDetail !== null && usageDetail.run.id === enrichment?.latestRunId &&
          (usageDetail.run.fallbackFrom ?? null) === (enrichment.fallbackFrom ?? null)
          ? { meta: <AiRunUsageStrip detail={usageDetail} /> } : {})}
        footer={
          codexBusy || hasAnyDraft || !aiSafetyDisabled || autoApply !== null ? (
            <>
              <span className="ps-codex-pill__footer-actions">
                {codexBusy && enrichment?.latestRunId ? (
                  <button type="button" className="psl__chip-link" title="Cancel enrichment"
                    onClick={() => void dispatch("codex:cancel", { runId: enrichment.latestRunId! })}>
                    Cancel
                  </button>
                ) : null}
                {/* Prominent bulk Use — the common case. Covers title +
                    description in one click. Tags stay separate (per-chip
                    +/× controls in the TagEditor) so suggestions a user
                    ignored don't sneak in. */}
                {hasAnyDraft && !codexBusy ? (
                  <button
                    type="button"
                    className="psl__chip-btn psl__chip-btn--accent"
                    onClick={() => void acceptAllTextDrafts()}
                  >
                    Use draft
                  </button>
                ) : null}
                {/* Regenerate de-emphasized — text-link weight. Hidden
                    while the model is mid-run; the status already says so. */}
                {!codexBusy && !aiSafetyDisabled ? (
                  <button
                    type="button"
                    className="psl__chip-link"
                    onClick={regenerate}
                    title={`Regenerate with ${regenerateLabel}`}
                  >
                    Regenerate
                  </button>
                ) : null}
                {/* One failure is rarely alone (a model that was down, an
                    endpoint that moved): offer the batch repair from here. */}
                {codexStatus === "failed" && !aiSafetyDisabled && onOpenEnrichmentRepair !== undefined ? (
                  <button
                    type="button"
                    className="psl__chip-link"
                    aria-haspopup="dialog"
                    onClick={onOpenEnrichmentRepair}
                    data-tip="Re-run AI on every snap it failed on"
                  >
                    {enrichmentFailedCount !== null &&
                    enrichmentFailedCount !== undefined &&
                    enrichmentFailedCount > 1
                      ? `Re-run all ${enrichmentFailedCount.toLocaleString()} failed…`
                      : "Re-run all failed…"}
                  </button>
                ) : null}
              </span>
              {/* Same switch, wording and tooltip as the post-capture popover. */}
              {autoApply !== null ? (
                <label className="ps-codex-pill__auto" data-tip="Apply AI enrichment automatically when ready">
                  <input
                    type="checkbox"
                    aria-label="Auto-apply AI enrichment"
                    checked={autoApply}
                    onChange={(event) => onSetAutoApply(event.target.checked)}
                  />
                  <span>Auto-apply</span>
                </label>
              ) : null}
            </>
          ) : undefined
        }
      />

      <div className="psl__detail-fields">
        <label className="psl__field">
          <span className="psl__field-label">
            <span>Title</span>
            {titleOrigin === "suggested" ? (
              <>
                <span className="psl__field-origin">AI draft</span>
                <button
                  type="button"
                  className="psl__field-use"
                  onClick={() => void acceptTitleDraft()}
                  data-tip="Save this draft as your title"
                >
                  Use
                </button>
              </>
            ) : null}
          </span>
          <input
            className={"psl__field-input" + (titleOrigin === "suggested" ? " is-suggested" : "")}
            type="text"
            value={titleValue}
            placeholder="Short headline (will appear above the snap)"
            maxLength={120}
            onChange={(event) => setTitleEdit(event.target.value)}
            onBlur={() => void acceptTitleIfNeeded(titleValue)}
          />
          {titleDraftDiverged && titleOrigin !== "suggested" ? (
            <DraftPreview
              label="AI draft"
              text={suggestedTitle}
              onUse={() => void acceptTitleDraft()}
            />
          ) : null}
        </label>

        <label className="psl__field">
          <span className="psl__field-label">
            <span>Description</span>
            {descriptionOrigin === "suggested" ? (
              <>
                <span className="psl__field-origin">AI draft</span>
                <button
                  type="button"
                  className="psl__field-use"
                  onClick={() => void acceptDescriptionDraft()}
                  data-tip="Save this draft as your description"
                >
                  Use
                </button>
              </>
            ) : null}
          </span>
          <textarea
            className={
              "psl__field-textarea" + (descriptionOrigin === "suggested" ? " is-suggested" : "")
            }
            value={descriptionValue}
            placeholder="What is this? Why might you come back to it?"
            maxLength={2000}
            rows={4}
            onChange={(event) => setDescriptionEdit(event.target.value)}
            onBlur={() => void acceptDescriptionIfNeeded(descriptionValue)}
          />
          {descriptionDraftDiverged && descriptionOrigin !== "suggested" ? (
            <DraftPreview
              label="AI draft"
              text={suggestedDescription}
              onUse={() => void acceptDescriptionDraft()}
            />
          ) : null}
        </label>

        <label className="psl__field">
          <span className="psl__field-label">
            <span>Export filename</span>
            {filenameValue.length > 0 ? (
              <button
                type="button"
                className="psl__field-use"
                onClick={() => {
                  void dispatch("clipboard:copyText", { text: filenameValue });
                }}
                data-tip="Copy the export filename stem to the clipboard"
              >
                Copy
              </button>
            ) : null}
          </span>
          <input
            className={
              "psl__field-input psl__field-input--mono" +
              (filenameOrigin === "suggested" ? " is-suggested" : "")
            }
            type="text"
            value={filenameValue}
            placeholder="kebab-case stem for File / drag-out exports"
            maxLength={120}
            onChange={(event) => setFilenameEdit(event.target.value)}
            onBlur={() => void acceptFilenameIfNeeded(filenameValue)}
          />
        </label>
      </div>

      <TagEditor
        captureId={record.id}
        acceptedTags={acceptedTags}
        pendingTags={pendingTags}
        onEnrichmentUpdate={onEnrichmentUpdate}
      />
    </>
  );
}

function isAiRunUsageDetail(value: unknown): value is AiRunUsageDetail {
  return typeof value === "object" && value !== null && "cost" in value && "mediaInputs" in value;
}

/** Compact model + cost run-metadata, designed to ride INSIDE the
 *  CodexStatusPill's row (`meta` prop) rather than as its own bordered
 *  card below it. Two boxed strips stacked above the first field cost
 *  ~70px of Description real estate and said nothing the one-liner
 *  can't; the token / cache / media accounting that used to occupy the
 *  second and third lines now lives in the strip's `title` tooltip. */
export function AiRunUsageStrip({ detail }: { detail: AiRunUsageDetail }): ReactElement {
  const cost =
    detail.cost.status === "available"
      ? formatCostMicros(detail.cost.totalCostMicros)
      : "Price unavailable";
  const showCost = detail.cost.status === "available";
  const tokens =
    detail.tokens === null
      ? "Usage unavailable"
      : formatUsageTokenBreakdown(detail.tokens);
  const media = detail.mediaInputs[0] ?? null;
  const mediaText =
    media === null
      ? "Media unavailable"
      : detail.mediaInputs.length === 1
        ? `${media.sentWidthPx}×${media.sentHeightPx} ${media.format.toUpperCase()} · ${formatBytes(media.sentByteSize)}${media.quality === null ? "" : ` · q${media.quality}`}`
        : `${detail.mediaInputs.length} frames · ${media.sentWidthPx}×${media.sentHeightPx} ${media.format.toUpperCase()}`;

  // Headline model name: prefer the effective model's friendly label / id; while
  // a run is in flight (effective `model` not yet recorded) fall back to the
  // REQUESTED model so it reads e.g. "GPT-5.4-Mini" instead of "model
  // unavailable". Long names clip with a CSS ellipsis (full name on hover).
  const requestedName = detail.selectedModelLabel ?? null;
  const modelName = detail.modelLabel ?? detail.model ?? requestedName ?? "model unavailable";
  // Override note: shown only once the effective model is KNOWN and it differs
  // from the requested one (the agent ran a different model than picked — e.g.
  // Grok rejecting set_model for Composer 2.5 and using its own default).
  const effectiveKnown = detail.model !== null && detail.model.length > 0;
  const selectedId = detail.run.selectedModel;
  const overrode =
    effectiveKnown &&
    typeof selectedId === "string" &&
    selectedId.length > 0 &&
    selectedId !== detail.model;

  // Token + cache + media accounting moved off-screen into a tooltip.
  // Kept as ONE newline-joined title string (not per-span titles) so a
  // single hover anywhere on the strip surfaces the whole accounting.
  const accounting = `${cost}\n${tokens}\n${mediaText}`;

  return (
    // role=group so the aria-label is actually exposed — a bare <span>
    // with aria-label and no role is not reliably announced.
    <span className="psl__ai-usage" role="group" aria-label="AI usage" title={accounting}>
      <span className="psl__ai-usage-model" title={modelName}>
        {modelName}
      </span>
      {showCost ? <b className="psl__ai-usage-cost">{cost}</b> : null}
      {overrode ? (
        <span className="psl__ai-usage-override" role="note">
          <span
            title={`The agent doesn't support switching to "${requestedName ?? selectedId}", so it ran ${modelName} instead.`}
          >
            ⚠ you picked {requestedName ?? selectedId} — agent ran {modelName}
          </span>
        </span>
      ) : null}
    </span>
  );
}

function formatCostMicros(micros: number): string {
  const dollars = micros / 1_000_000;
  if (dollars > 0 && dollars < 0.001) return "<$0.001";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: dollars > 0 && dollars < 0.1 ? 3 : dollars < 10 ? 2 : 0,
    maximumFractionDigits: dollars > 0 && dollars < 0.1 ? 3 : dollars < 10 ? 2 : 0
  }).format(dollars);
}

function formatTokenCount(tokens: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(tokens);
}

function formatUsageTokenBreakdown(tokens: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}): string {
  const uncachedInput = Math.max(0, tokens.inputTokens - tokens.cachedInputTokens);
  const output = tokens.reasoningOutputTokens > 0
    ? `${formatTokenCount(tokens.outputTokens)} out (${formatTokenCount(tokens.reasoningOutputTokens)} reasoning)`
    : `${formatTokenCount(tokens.outputTokens)} out`;
  return `${formatTokenCount(uncachedInput)} uncached in · ${formatTokenCount(tokens.cachedInputTokens)} cached · ${output}`;
}

type TagEditorProps = {
  readonly captureId: string;
  readonly acceptedTags: readonly string[];
  readonly pendingTags: readonly SuggestedTag[];
  readonly onEnrichmentUpdate: (next: CaptureEnrichment) => void;
};

function TagEditor({
  captureId,
  acceptedTags,
  pendingTags,
  onEnrichmentUpdate
}: TagEditorProps): ReactElement {
  const [draft, setDraft] = useState("");

  const acceptTag = useCallback(
    async (tagId: string) => {
      const result = await dispatch("codex:acceptTag", { captureId, tagId });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [captureId, onEnrichmentUpdate]
  );

  const rejectTag = useCallback(
    async (tagId: string) => {
      const result = await dispatch("codex:rejectTag", { captureId, tagId });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [captureId, onEnrichmentUpdate]
  );

  // Remove an already-accepted tag. Server normalizes the label, so
  // there's no need to track tag ids on the client.
  const removeTag = useCallback(
    async (label: string) => {
      const result = await dispatch("library:removeTag", { captureId, label });
      if (result.ok) onEnrichmentUpdate(result.value);
    },
    [captureId, onEnrichmentUpdate]
  );

  // Free-form tag input — Enter commits via `library:addTag`. The
  // verb normalizes the label, reuses an existing tag row when one
  // matches, and inserts a `capture_tags` row with `source = 'user'`.
  // Idempotent on the server side, so a double-Enter doesn't create
  // duplicates.
  const submitDraft = (): void => {
    const label = draft.trim();
    if (label.length === 0) return;
    setDraft("");
    void dispatch("library:addTag", { captureId, label }).then((result) => {
      if (result.ok) onEnrichmentUpdate(result.value);
    });
  };

  return (
    <div className="psl__tag-editor">
      <div className="psl__tag-editor-eyebrow">
        Tags
        {pendingTags.length > 0 ? (
          <span className="psl__tag-editor-suggest-count">
            {pendingTags.length} suggested
          </span>
        ) : null}
      </div>
      <div className="psl__tag-row">
        {acceptedTags.map((tag) => (
          <span key={`accepted-${tag}`} className="ps-tag is-sm psl__tag-accepted">
            <span>{tag}</span>
            <button
              type="button"
              className="psl__tag-remove"
              onClick={() => void removeTag(tag)}
              aria-label={`remove ${tag}`}
              data-tip="Remove tag"
            >
              ×
            </button>
          </span>
        ))}
        {pendingTags.map((tag) => {
          const tagId = tag.id;
          if (tagId === undefined) return null;
          return (
            <span key={`suggest-${tagId}`} className="ps-tag is-suggest">
              <button
                type="button"
                className="psl__tag-suggest-label"
                onClick={() => void acceptTag(tagId)}
                title={`Use ${tag.label}`}
              >
                + {tag.label}
              </button>
              <button
                type="button"
                className="psl__tag-suggest-x"
                onClick={() => void rejectTag(tagId)}
                aria-label={`reject ${tag.label}`}
              >
                ×
              </button>
            </span>
          );
        })}
        <input
          className="psl__tag-input"
          type="text"
          value={draft}
          placeholder={acceptedTags.length === 0 ? "add a tag…" : ""}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submitDraft();
            }
          }}
        />
      </div>
    </div>
  );
}

type OcrTabProps = {
  readonly record: CaptureRecord;
  readonly enrichment: CaptureEnrichment | null;
  readonly aiSafetyDisabled: boolean;
  readonly regenerateLabel: string;
  /** The primary backend this run's caption fallback stood in for. */
  readonly fallbackFromLabel?: string | undefined;
};

function OcrTab({
  record,
  enrichment,
  aiSafetyDisabled,
  regenerateLabel,
  fallbackFromLabel
}: OcrTabProps): ReactElement {
  const ocrText = enrichment?.ocrText ?? "";
  const status = enrichment?.status ?? null;
  const refreshing = status === "queued" || status === "running";

  const copyOcrText = (): void => {
    if (ocrText.length === 0) return;
    void dispatch("clipboard:copyText", { text: ocrText });
  };

  return (
    <div className="psl__ocr-tab">
      <div className="psl__ocr-tab-hdr">
        <CodexStatusPill
          variant="inline"
          status={status}
          draftAvailable={ocrText.length > 0}
          accepted={ocrText.length > 0 && status === "completed"}
          safetyDisabled={aiSafetyDisabled}
          providerLabel={null}
          error={enrichment?.error}
          fallbackFrom={fallbackFromLabel}
          fallbackAfterRefusal={isAppleFmProvider(enrichment?.fallbackFrom)}
        />
        <div className="psl__ocr-tab-actions">
          {refreshing && enrichment?.latestRunId ? (
            <button type="button" className="psl__chip-btn" title="Cancel enrichment"
              onClick={() => void dispatch("codex:cancel", { runId: enrichment.latestRunId! })}>
              Cancel
            </button>
          ) : null}
          <button
            type="button"
            className="psl__chip-btn"
            onClick={() =>
              void dispatch("codex:enrich", {
                captureId: record.id,
                triggerSource: "library-regenerate"
              })
            }
            title={`Refresh OCR with ${regenerateLabel}`}
            disabled={refreshing || aiSafetyDisabled}
          >
            {refreshing ? "Reading…" : "Refresh OCR"}
          </button>
          <button
            type="button"
            className="psl__chip-btn"
            onClick={copyOcrText}
            disabled={ocrText.length === 0}
          >
            Copy text
          </button>
        </div>
      </div>
      {ocrText.length > 0 ? (
        <pre className="psl__ocr-tab-body">{ocrText}</pre>
      ) : (
        <div className="psl__ocr-tab-empty">
          {refreshing
            ? "Reading the snap…"
            : status === "failed"
            ? "Could not extract text from this snap."
            : "No OCR text yet. Hit Refresh to read the snap."}
        </div>
      )}
    </div>
  );
}

type DraftPreviewProps = {
  readonly label: string;
  readonly text: string;
  readonly onUse: () => void;
};

// DraftPreview — small banner shown under a field when Codex has a
// suggestion that diverges from the value the user has accepted. The
// prior bulk-overwrite button gave the user no visibility into what
// they were about to lose; this surfaces the alternative text so the
// "Use" click is informed, not a leap of faith.
function DraftPreview({ label, text, onUse }: DraftPreviewProps): ReactElement {
  return (
    <div className="psl__draft-preview" role="group" aria-label={label}>
      <div className="psl__draft-preview-hdr">
        <span className="psl__draft-preview-label">{label}</span>
        <button
          type="button"
          className="psl__draft-preview-use"
          onClick={onUse}
          data-tip="Replace current text with this draft"
        >
          Use this
        </button>
      </div>
      <p className="psl__draft-preview-text">{text}</p>
    </div>
  );
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

type ProjectTabProps = {
  readonly record: CaptureRecord;
  readonly allProjects: ReadonlyArray<import("@pwrsnap/shared").SizzleProject>;
  readonly containingProjects: ReadonlyArray<import("@pwrsnap/shared").SizzleProject>;
  readonly activeProjectId: string | null;
  readonly onSelectProject: (id: string | null) => void;
};

/**
 * Project Assets right-rail tab. Shows which sizzle reels the
 * current capture belongs to, an ordered scene list, and a button
 * that opens the project in the sizzle editor window. When the
 * capture isn't in any project, surfaces an "Add to Sizzle Reel"
 * picker drawn from the project list.
 *
 * Notes:
 *   - Drag-to-reorder is deliberately out of scope; ordering is
 *     edited in the sizzle window. The list here is read-only with
 *     order badges + a kind chip per scene.
 *   - The picker uses sizzle:toggleScene which appends or removes a
 *     scene; this matches the in-library +/✓ flow.
 */
function ProjectTab({
  record,
  allProjects,
  containingProjects,
  activeProjectId,
  onSelectProject
}: ProjectTabProps): ReactElement {
  const active =
    activeProjectId === null
      ? null
      : containingProjects.find((p) => p.id === activeProjectId) ?? null;

  // Captures referenced by the active project's scenes — for the
  // body list we render each scene's thumbnail + scriptLine snippet.
  // Pulled in one round via library:listByIds, fall-through is the
  // capture for THIS row (already known) so the very common
  // "single-scene project" case doesn't pay a fetch.
  // One row per CLIP, not per scene: a reel is "one scene = one
  // voiceover over N clips", so a scene's `captureId` is only its FIRST
  // clip. Listing by scene would show a 12-clip reel as a single row and
  // never highlight the capture this rail is showing.
  type SceneCapture = {
    sceneIdx: number;
    clipIdx: number;
    sceneId: string;
    captureId: string;
    record: CaptureRecord | null;
  };
  const clipRefs = useMemo(
    () =>
      active === null
        ? []
        : active.scenes.flatMap((s, sceneIdx) =>
            sizzleSceneCaptureIds(s).map((captureId, clipIdx) => ({
              sceneIdx,
              clipIdx,
              sceneId: s.id,
              captureId
            }))
          ),
    [active]
  );
  const [sceneCaptures, setSceneCaptures] = useState<SceneCapture[]>([]);
  useEffect(() => {
    if (clipRefs.length === 0) {
      setSceneCaptures([]);
      return;
    }
    let mounted = true;
    const ids = [...new Set(clipRefs.map((c) => c.captureId))];
    void dispatch("library:listByIds", { ids }).then((r) => {
      if (!mounted) return;
      if (!r.ok) {
        setSceneCaptures([]);
        return;
      }
      const byId = new Map(r.value.rows.map((c) => [c.id, c]));
      setSceneCaptures(
        clipRefs.map((c) => ({ ...c, record: byId.get(c.captureId) ?? null }))
      );
    });
    return () => {
      mounted = false;
    };
  }, [clipRefs]);

  if (containingProjects.length === 0) {
    // Empty state: this capture isn't in any project. Show every
    // existing project as a +chip so adding is one click away.
    return (
      <div className="psl__proj-tab">
        <p className="psl__proj-empty">
          This capture isn't in any Sizzle Reel yet.
        </p>
        {allProjects.length === 0 ? (
          <p className="psl__proj-hint">
            Create your first Sizzle Reel from the Library sidebar or the
            File menu.
          </p>
        ) : (
          <>
            <p className="psl__proj-hint">Add to:</p>
            <ul className="psl__proj-picker">
              {allProjects.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    className="psl__proj-picker-row"
                    onClick={() => {
                      void dispatch("sizzle:toggleScene", {
                        projectId: p.id,
                        captureId: record.id
                      });
                    }}
                  >
                    <span className="psl__proj-picker-name">{p.name}</span>
                    <span className="psl__proj-picker-meta">
                      {p.scenes.length} scene{p.scenes.length === 1 ? "" : "s"}
                    </span>
                    <span className="psl__proj-picker-add" aria-hidden="true">+</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="psl__proj-tab">
      {containingProjects.length > 1 ? (
        <label className="psl__proj-pick">
          <span>Project</span>
          <select
            value={active?.id ?? ""}
            onChange={(e) => onSelectProject(e.target.value)}
          >
            {containingProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <div className="psl__proj-header">
          <span className="psl__proj-name">{active?.name}</span>
        </div>
      )}

      <ul className="psl__proj-scenes">
        {sceneCaptures.length === 0 ? (
          <li className="psl__proj-hint">Loading scenes…</li>
        ) : (
          sceneCaptures.map(({ sceneIdx, clipIdx, sceneId, record: r }, rowIdx) => {
            const scene = active!.scenes[sceneIdx]!;
            const isCurrent = r?.id === record.id;
            return (
              <li
                key={`${sceneId}:${clipIdx}`}
                className={"psl__proj-scene" + (isCurrent ? " is-current" : "")}
              >
                <span className="psl__proj-scene-order">
                  {(rowIdx + 1).toString().padStart(2, "0")}
                </span>
                <span className="psl__proj-scene-thumb">
                  {r === null ? (
                    <span className="psl__proj-scene-missing">×</span>
                  ) : r.kind === "video" ? (
                    // `muted`, no controls: silent by construction, so the
                    // audible-track resolution (`video:playback`) would buy
                    // nothing and can cost a source-sized remux per row.
                    <video
                      src={captureSrcUrl(r.id)}
                      preload="metadata"
                      muted
                      playsInline
                    />
                  ) : (
                    <img
                      src={cacheUrl(r.id, 96, "webp", r.edits_version)}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  )}
                  {r?.kind === "video" ? (
                    <span className="psl__proj-scene-kind" aria-hidden="true">▶</span>
                  ) : null}
                </span>
                <span className="psl__proj-scene-body">
                  <span className="psl__proj-scene-app">
                    {r?.source_app_name ?? "—"}
                  </span>
                  <span className="psl__proj-scene-script">
                    {clipIdx > 0
                      ? "↳ same scene"
                      : scene.scriptLine.trim().length === 0
                        ? "— no script —"
                        : scene.scriptLine.length > 60
                          ? scene.scriptLine.slice(0, 57) + "…"
                          : scene.scriptLine}
                  </span>
                </span>
              </li>
            );
          })
        )}
      </ul>

      <div className="psl__proj-actions">
        <button
          type="button"
          className="psl__proj-btn"
          onClick={() => {
            void dispatch("sizzle:toggleScene", {
              projectId: active!.id,
              captureId: record.id
            });
          }}
          title="Remove this capture from the project"
        >
          Remove from project
        </button>
        <button
          type="button"
          className="psl__proj-btn psl__proj-btn--primary"
          onClick={() => {
            void dispatch("sizzle:open", { projectId: active!.id });
          }}
        >
          Open editor
        </button>
      </div>
    </div>
  );
}
