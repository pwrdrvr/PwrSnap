// Renderer-side state machine for the float-over toast. Replaces
// `FloatOverForCapture` (which read `?capture=<id>` from the URL hash
// and depended on `loadURL` reloads to swap captures). The new model:
//
//   - The renderer mounts ONCE per app launch (lazy on first capture
//     when main creates the window).
//   - State transitions arrive via `events:float-over:state` IPC.
//   - We render <FloatOver/> only in the LOADED state; IDLE renders
//     an empty placeholder (the user never sees IDLE — it's hidden
//     under the selector window).
//
// Why this kills the "toast flashes for a microsecond" bug: the prior
// design's `setTimeout(..., 220)` exit-animation timer in FloatOver.tsx
// was created on the page event loop and survived `loadURL` reloads.
// The next capture's renderer would mount, then the orphan timer would
// fire and call onDismiss → main hides the freshly-shown toast. With a
// persistent renderer there's no reload, and the timer cleanup added
// to FloatOver in this same phase clears the timer on unmount.
//
// The host also owns the screen-edge DOCK (float-over-dock-model.ts):
// recent snaps retained when their toast's countdown runs out, regardless
// of model status. It is the renderer's list because the renderer is
// what knows each snap's enrichment status; main only knows where the
// dock sits and whether the window is showing the toast or the tabs.
// The same window draws both — `mode` says which, and every layout post
// is tagged with it so main can drop one drawn for the shape it has
// already left.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  EVENT_CHANNELS,
  exportStrategyFromSettings,
  floatOverRailFits,
  floatOverMaxContentHeightCss,
  floatOverToastWidthCss,
  popoverDensityForWorkArea,
  type AcpAgentDiscovery,
  type CaptureEnrichment,
  type CaptureRecord,
  type DesktopCodexDiscoverySnapshot,
  type FloatOverDockSide,
  type FloatOverEvent,
  type FloatOverVideoCopyShortcutEvent,
  type LibraryCursor,
  type RenderPreset,
  type Settings,
  type SettingsChangedEvent,
  type ShortcutPlatform
} from "@pwrsnap/shared";
import { FloatOver } from "./FloatOver";
import { FloatOverDock, FloatOverRail } from "./FloatOverDock";
import {
  DOCK_VISIBLE_CAP,
  firstRunDeadline,
  mayAwaitFirstRun,
  catalogRailItems,
  mergeCatalogRecords,
  railInFlightCount,
  recentDockItems,
  removeCatalogRecords,
  removeDockItem,
  splitDockItems,
  updateDockEnrichment,
  upsertDockItem,
  type DockItem
} from "./float-over-dock-model";
import type { VideoCopyShortcutRequest } from "../shared/VideoExportPresetsPanel";
import { enrichmentBackendLabel, enrichmentRunBackend } from "../shared/CodexStatusPill";
import { isEnrichmentProviderAvailable } from "../shared/enrichment-provider-availability";
import { useAppleFmStatusWhenSelected } from "../shared/useAppleFmStatus";
import { usePresetRenderMetrics } from "../shared/usePresetRenderMetrics";
import { useSurfaceCopyShortcuts } from "../shared/useSurfaceCopyShortcuts";
import { cacheUrl, captureSrcUrl, dispatch, startCaptureDrag } from "../../lib/pwrsnap";
import { copyImagePreset, copyImagePresetPath } from "../../lib/clipboard-copy";
import { useCapturesLocationDisplayState } from "../../lib/useCapturesLocationDisplayState";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";

/** One `library:list` page of the rail's catalog. */
const CATALOG_PAGE_SIZE = 30;

type Catalog = {
  readonly rows: readonly CaptureRecord[];
  /** Where the next page starts; null once the whole library is loaded. */
  readonly cursor: LibraryCursor | null;
  /** At least the first page has arrived. */
  readonly started: boolean;
};

const EMPTY_CATALOG: Catalog = { rows: [], cursor: null, started: false };

/** Whether a record falls inside the contiguous, newest-first window the
 *  catalog has loaded. One past it belongs to a page not fetched yet. */
function inCatalogWindow(record: CaptureRecord, cursor: LibraryCursor | null): boolean {
  if (cursor === null) return true;
  if (record.captured_at !== cursor.capturedAt) return record.captured_at > cursor.capturedAt;
  return record.id >= cursor.id;
}

/**
 * How tall the toast may render, in CSS pixels, before `.fo__body`
 * starts scrolling instead of growing.
 *
 * **Every input here is independent of the toast window's current
 * size, and that is the whole point.** Main sizes the window from what
 * the wrapper below measures, so a cap read off the window — `100vh`,
 * `window.innerHeight`, the wrapper's own clientHeight — closes a loop:
 * the wrapper would report `min(natural, current window)`, main would
 * size the window to that, and the toast could never grow again.
 * Content that arrived later (a third row of tags, an update row, a
 * long Codex error) would be permanently unreachable, and unlike the
 * clipping this replaces it would not heal on the next capture. See
 * AGENTS.md §"Tray + float-over popover sizing" and
 * §"Never mix a post-transform rect with a layout measure".
 *
 * The two inputs, both measured stable under zoom on Electron 41:
 *
 *   - `window.screen.availHeight` — the work area of the display this
 *     window is on, in DIP. Equals `Display.workArea.height` exactly
 *     and does NOT change with page zoom (`window.innerHeight` does,
 *     which is precisely why it can't be used). Covers displays too
 *     short for the constant ceiling.
 *   - `getZoomFactor()` — so the DIP ceiling lands as the right number
 *     of CSS pixels. Main converts back with the same factor.
 *
 * Both are read fresh per call rather than captured at mount, because
 * both can change under a live toast: the session zoom moves whenever
 * the user presses ⌘+ in the Library (the `matchMedia` DPR listener
 * below re-posts when it does), and the window is re-anchored per
 * capture, possibly onto another display. There is no separate trigger
 * for a display change with no content change; main clamps to the
 * anchored display's work area as the backstop for that.
 */
function maxContentHeightCss(): number {
  const availHeight =
    typeof window.screen?.availHeight === "number" ? window.screen.availHeight : null;
  return floatOverMaxContentHeightCss({
    workAreaHeightDip: availHeight,
    // jsdom and any preload build without the accessor fall back to
    // 1:1, which is the un-zoomed case and the common one.
    zoomFactor: window.pwrsnapApi?.getZoomFactor?.() ?? 1
  });
}

function rendererWorkAreaDip(): { width: number | null; height: number | null } {
  return {
    width: typeof window.screen?.availWidth === "number" ? window.screen.availWidth : null,
    height: typeof window.screen?.availHeight === "number" ? window.screen.availHeight : null
  };
}

/** The toast's width in CSS pixels. Read per post for the same reason
 *  as the height cap: the zoom can change under a live toast. */
function toastWidthCss(): number {
  const workArea = rendererWorkAreaDip();
  return floatOverToastWidthCss(
    window.pwrsnapApi?.getZoomFactor?.() ?? 1,
    workArea.width,
    workArea.height
  );
}

type HostState =
  | { kind: "idle" }
  | { kind: "loading"; captureId: string }
  | {
      kind: "loaded";
      record: CaptureRecord;
      enrichment: CaptureEnrichment | null;
      settings: Settings | null;
    }
  | { kind: "error"; captureId: string; message: string };

const INITIAL_COPY_PULSES: Record<RenderPreset, number> = {
  low: 0,
  med: 0,
  high: 0
};

function codexAvailableInSnapshot(snapshot: DesktopCodexDiscoverySnapshot): boolean {
  if (snapshot.resolvedPath === null) return false;
  if (snapshot.auth?.status !== "authenticated") return false;
  return snapshot.candidates.some(
    (candidate) => candidate.available && candidate.path === snapshot.resolvedPath
  );
}

type AiRunUpdatedPayload = {
  enrichment?: CaptureEnrichment | null;
};

/** The parts of the float-over window that are drawn and take clicks.
 *  Everything else in it is see-through, and a click there goes to the
 *  app behind the window. */
const FLOAT_OVER_SOLID = ".fo-shell__toast, .fo-rail, .fod-tab, .fod-more, .fod-peek";

/** The dock's room in CSS px at the current zoom (main reports DIP). */
function dockRoomCss(
  room: { above: number; below: number } | null
): { above: number; below: number } | null {
  if (room === null) return null;
  const zoom = window.pwrsnapApi?.getZoomFactor?.() ?? 1;
  return { above: room.above / zoom, below: room.below / zoom };
}

/** What the window is showing: the toast (with the rail beside it when
 *  other snaps are waiting), or the tabs on the screen edge. */
type HostMode = "toast" | "dock";

/** The snap the toast is showing, in the dock's terms. */
function currentDockItem(state: HostState, addedAt: number): DockItem | null {
  switch (state.kind) {
    case "idle":
      return null;
    case "loading":
    case "error":
      return { captureId: state.captureId, addedAt, record: null, enrichment: null };
    case "loaded":
      return {
        captureId: state.record.id,
        addedAt,
        record: state.record,
        enrichment: state.enrichment
      };
  }
}

function capturesChangedIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const raw = (payload as { changedIds?: unknown }).changedIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string");
}

export type FloatOverHostProps = {
  /** Explicit host semantics keep local shortcut behavior deterministic. */
  readonly shortcutPlatform?: ShortcutPlatform;
};

export function FloatOverHost({
  shortcutPlatform = rendererShortcutPlatform()
}: FloatOverHostProps): React.ReactElement {
  const [state, setState] = useState<HostState>({ kind: "idle" });
  const [copyPulses, setCopyPulses] = useState(INITIAL_COPY_PULSES);
  const [videoCopyShortcut, setVideoCopyShortcut] =
    useState<VideoCopyShortcutRequest | null>(null);
  const videoCopyShortcutSequenceRef = useRef(0);
  const stateRequestedRef = useRef(false);
  const [codexAvailable, setCodexAvailable] = useState<boolean | undefined>(undefined);
  // ACP-agent install status, so an ACP enrichment backend (Kimi/Gemini/Grok/
  // Qwen) counts as available even when Codex is absent — see
  // isEnrichmentProviderAvailable.
  const [acpDiscovery, setAcpDiscovery] = useState<AcpAgentDiscovery | undefined>(undefined);

  // ---- the screen-edge dock -------------------------------------------
  const [mode, setMode] = useState<HostMode>("toast");
  const [dockSide, setDockSide] = useState<FloatOverDockSide>("right");
  // The snaps this window's toasts have shown, tracked for their AI
  // status only. What the dock SHOWS is the newest snaps in the Library
  // (`recentDockItems`); this list never decides that.
  const [queue, setQueue] = useState<readonly DockItem[]>([]);
  // The event listeners below are registered once, so they read the
  // queue through this ref; `commitQueue` keeps the two in step.
  const queueRef = useRef<readonly DockItem[]>([]);
  const commitQueue = (next: readonly DockItem[]): void => {
    queueRef.current = next;
    setQueue(next);
  };
  // False until main answers, and false for good where PwrSnap cannot
  // place its own windows (native Wayland): the toast then holds the
  // corner while the model reads, as it always did.
  const [dockSupported, setDockSupported] = useState(false);
  const dockSupportedRef = useRef(false);
  const [railHover, setRailHover] = useState(false);
  // Chromium does not consistently synthesize React's mouseleave when the
  // pointer exits a transparent BrowserWindow through its outer edge on
  // Windows. The rail's enter can therefore be the last event React sees,
  // leaving the toast's external-hover pause latched forever. Window-level
  // mouseout is the native boundary signal (`relatedTarget === null`); blur
  // covers the same stale state when the window loses activation instead.
  useEffect(() => {
    const clearRailHoverOnWindowExit = (event: MouseEvent): void => {
      if (event.relatedTarget === null) setRailHover(false);
    };
    const clearRailHover = (): void => setRailHover(false);
    // Enter/leave alone cannot recover a hold cleared while the pointer
    // stayed on the rail (a blur when main re-shows the window for a
    // thumb's snap). Every move re-derives it, as the toast does its own.
    const syncRailHoverFromPoint = (event: MouseEvent): void => {
      if (typeof document.elementFromPoint !== "function") return;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      setRailHover(target?.closest(".fo-rail") != null);
    };
    window.addEventListener("mouseout", clearRailHoverOnWindowExit);
    window.addEventListener("mousemove", syncRailHoverFromPoint);
    window.addEventListener("blur", clearRailHover);
    return () => {
      window.removeEventListener("mouseout", clearRailHoverOnWindowExit);
      window.removeEventListener("mousemove", syncRailHoverFromPoint);
      window.removeEventListener("blur", clearRailHover);
    };
  }, []);
  // The rail's catalog: every snap, newest first, a page at a time.
  const [catalog, setCatalog] = useState<Catalog>(EMPTY_CATALOG);
  const catalogRef = useRef<Catalog>(EMPTY_CATALOG);
  const commitCatalog = (next: Catalog): void => {
    catalogRef.current = next;
    setCatalog(next);
  };
  const catalogLoadingRef = useRef(false);
  // The last word from the model on every snap this window has heard
  // about, so a snap opened again from the rail shows its title (and no
  // stale "waiting" ring) without a round trip first.
  const enrichmentsRef = useRef(new Map<string, CaptureEnrichment>());
  // The room the work area leaves above and below the dock's stack, in
  // DIP as main sent it (`floatOverDockRoom`). Converted to CSS px where
  // it is used, with the zoom at that moment: the zoom can change under
  // a live dock.
  const [dockRoom, setDockRoom] = useState<{ above: number; below: number } | null>(null);
  useEffect(
    () =>
      window.pwrsnapApi?.on(EVENT_CHANNELS.floatOverDockRoom, (payload) => {
        const { above, below } = (payload ?? {}) as { above?: unknown; below?: unknown };
        if (typeof above !== "number" || typeof below !== "number") return;
        if (!Number.isFinite(above) || !Number.isFinite(below)) return;
        setDockRoom({ above: Math.max(0, above), below: Math.max(0, below) });
      }),
    []
  );
  // Main's macOS dock-shrink opacity shield: wait `frames` display vsyncs
  // (`requestAnimationFrame`) so AppKit's `opacity = 0` or the resized web
  // surface has committed to WindowServer, then acknowledge `token`.
  useEffect(() => {
    const pendingFrames = new Set<number>();
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.floatOverDockResizeSync, (payload) => {
      const { token, frames } = (payload ?? {}) as { token?: unknown; frames?: unknown };
      if (typeof token !== "number" || !Number.isFinite(token)) return;
      let left =
        typeof frames === "number" && Number.isFinite(frames) && frames >= 1
          ? Math.min(4, Math.floor(frames))
          : 1;
      const schedule = (): void => {
        const id = window.requestAnimationFrame(() => {
          pendingFrames.delete(id);
          left -= 1;
          if (left <= 0) {
            window.pwrsnapApi?.ackFloatOverDockResize?.(token);
            return;
          }
          schedule();
        });
        pendingFrames.add(id);
      };
      schedule();
    });
    return () => {
      unsubscribe?.();
      for (const id of pendingFrames) window.cancelAnimationFrame(id);
      pendingFrames.clear();
    };
  }, []);
  // Bumped on every state event so the layout effect re-posts even when
  // the new shape measures the same as the old one. Main parks the window
  // when its shape changes and shows it again only on a post for the new
  // shape, so a post that never comes is a window that never shows.
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  // When the float-over first showed the snap on the toast. Set by the
  // event handler before the state that renders it.
  const shownRef = useRef<{ captureId: string; addedAt: number } | null>(null);
  // The snap whose place (dock or gone) has already been decided. The
  // host decides at the close it caused, and main's echo of that close
  // must not decide again — by then the model may have answered, and a
  // snap tucked unread would be dropped as "finished".
  const settledRef = useRef<string | null>(null);
  const aiWillRunRef = useRef(false);
  const lastSettingsRef = useRef<Settings | null>(null);
  const toastItem = currentDockItem(state, shownRef.current?.addedAt ?? 0);
  const currentRef = useRef(toastItem);
  currentRef.current = toastItem;
  const activeCaptureRefreshSequenceRef = useRef(0);
  if (state.kind === "loaded" && state.settings !== null) lastSettingsRef.current = state.settings;
  const loadedSettings = state.kind === "loaded" ? state.settings : null;
  // Asked only while captions are set to the on-device model.
  const appleFm = useAppleFmStatusWhenSelected(loadedSettings?.ai.defaults.enrichment.provider);
  const enrichmentProviderAvailable = isEnrichmentProviderAvailable({
    provider: loadedSettings?.ai.defaults.enrichment.provider,
    customModels: loadedSettings?.ai.customModels,
    codexAvailable,
    acpDiscovery,
    appleFm
  });
  aiWillRunRef.current =
    loadedSettings !== null &&
    loadedSettings.ai.enabled &&
    loadedSettings.ai.consentAcceptedAt !== null &&
    loadedSettings.ai.budgetSafetyDisabledAt === null &&
    enrichmentProviderAvailable !== false;

  const retainSnap = (item: DockItem): void => {
    commitQueue(upsertDockItem(queueRef.current, {
      ...item,
      awaitingFirstRun: aiWillRunRef.current && mayAwaitFirstRun(item.record, Date.now())
    }));
  };

  /**
   * The snap on the toast is leaving it because something else took the
   * window: a new capture, another snap opened, the tuck. Its AI status
   * is still tracked for its tab. Main is told the dock has snaps without
   * touching the screen, so the end of the capture session can bring the
   * dock back even though this toast never tucked.
   */
  const leaveCurrent = (): void => {
    const leaving = currentRef.current;
    if (leaving === null || settledRef.current === leaving.captureId) return;
    settledRef.current = leaving.captureId;
    if (dockSupportedRef.current) {
      retainSnap(leaving);
      void dispatch("float-over:tuck", { markOnly: true });
    }
  };

  /**
   * The toast is closing by the host's own hand: the countdown ran out,
   * or the user dismissed it, opened it in the Library, trashed or
   * discarded it. However it closes, the window becomes the dock whenever
   * the Library has a snap to put on it. `deleted` is the one difference:
   * a snap that left the Library leaves the dock now, without waiting
   * for the captures-changed broadcast.
   */
  const closeToast = ({ deleted = false }: { deleted?: boolean } = {}): void => {
    const closing = currentRef.current;
    if (closing !== null && settledRef.current !== closing.captureId) {
      settledRef.current = closing.captureId;
      if (!deleted && dockSupportedRef.current) retainSnap(closing);
    }
    if (closing !== null && deleted) {
      commitQueue(removeDockItem(queueRef.current, closing.captureId));
      const current = catalogRef.current;
      commitCatalog({ ...current, rows: removeCatalogRecords(current.rows, [closing.captureId]) });
    }
    const catalogNow = catalogRef.current;
    // The closing snap is in the Library even if the catalog has not
    // heard of it yet, and even if the toast never got its record.
    const nothingToDock =
      (closing === null || deleted) &&
      catalogNow.started &&
      recentDockItems(catalogNow.rows, queueRef.current).length === 0;
    if (!dockSupportedRef.current || nothingToDock) {
      void dispatch("float-over:dismiss", {});
      return;
    }
    void dispatch("float-over:tuck", {}).then((result) => {
      if (result.ok && result.value?.docked === true) return;
      // Placement turned out not to be ours: nothing can show the dock.
      commitQueue([]);
      void dispatch("float-over:dismiss", {});
    });
  };

  /**
   * The next page of the catalog (the first, when `restart`). One load
   * at a time; a page that lands after a restart began is dropped.
   * Only refs and `dispatch` are read, so the listeners registered once
   * below can call it.
   */
  const catalogEpochRef = useRef(0);
  const loadCatalogPage = (restart: boolean): void => {
    if (restart) {
      catalogEpochRef.current += 1;
      catalogLoadingRef.current = false;
    }
    const current = catalogRef.current;
    if (catalogLoadingRef.current) return;
    if (!restart && current.started && current.cursor === null) return;
    catalogLoadingRef.current = true;
    const epoch = catalogEpochRef.current;
    const cursor = restart ? undefined : current.cursor ?? undefined;
    void dispatch("library:list", {
      limit: CATALOG_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor })
    }).then((result) => {
      if (epoch !== catalogEpochRef.current) return;
      catalogLoadingRef.current = false;
      // A bridge that answers with nothing (a test double, a verb this
      // window may not call) leaves the rail to the toast's own snap.
      const page = result.ok ? result.value : null;
      if (page == null) return;
      const base = restart ? [] : catalogRef.current.rows;
      commitCatalog({
        rows: mergeCatalogRecords(base, page.rows),
        cursor: page.nextCursor,
        started: true
      });
    });
  };

  /** Snaps changed somewhere (captured, edited, deleted, restored):
   *  re-read the ones the catalog shows or should. */
  const refreshCatalogRecords = (ids: readonly string[]): void => {
    if (ids.length === 0) {
      // A bulk change that names nothing: start over from the top.
      loadCatalogPage(true);
      return;
    }
    void dispatch("library:listByIds", { ids: [...ids] }).then((result) => {
      const rows = result.ok ? result.value?.rows : undefined;
      if (rows === undefined) return;
      const current = catalogRef.current;
      const found = new Set(rows.map((row) => row.id));
      const gone = ids.filter((id) => !found.has(id));
      const incoming = rows.filter((row) => inCatalogWindow(row, current.cursor));
      commitCatalog({
        ...current,
        rows: mergeCatalogRecords(removeCatalogRecords(current.rows, gone), incoming)
      });
    });
  };

  const openSnap = (captureId: string): void => {
    void dispatch("float-over:open", { captureId });
  };

  // The event listeners are registered once; they reach the latest
  // closures through this ref.
  const dockActionsRef = useRef({ leaveCurrent, closeToast, loadCatalogPage });
  dockActionsRef.current = { leaveCurrent, closeToast, loadCatalogPage };
  const fallbackCapturesLocation =
    state.kind === "loaded"
      ? state.settings?.storage.capturesLocation ?? "documents"
      : "documents";
  const capturesDisplay = useCapturesLocationDisplayState(
    fallbackCapturesLocation
  );
  // capture:presetMetrics returns empty for video captures (the
  // sharp render pipeline is image-only); only request the hook for
  // image-kind captures so we don't fire a no-op IPC on every video
  // load.
  const copyMetrics = usePresetRenderMetrics(
    state.kind === "loaded" && state.record.kind === "image" ? state.record.id : null,
    state.kind === "loaded" && state.record.kind === "image" ? state.record.edits_version : null
  );
  const activeImageRecord =
    state.kind === "loaded" && state.record.kind === "image" ? state.record : null;
  // Main owns these chords globally for the non-activating toast. Keep a
  // renderer owner as well so a focused toast still honors its visible
  // keycaps when the OS delivers the chord locally instead of through the
  // transient global registration.
  useSurfaceCopyShortcuts({
    assetKind: activeImageRecord === null ? null : "image",
    enabled: activeImageRecord !== null,
    platform: shortcutPlatform,
    onShortcut: (shortcut) => {
      if (shortcut.kind !== "image" || activeImageRecord === null) return;
      copyImagePreset(activeImageRecord.id, shortcut.preset);
      setCopyPulses((current) => ({
        ...current,
        [shortcut.preset]: current[shortcut.preset] + 1
      }));
    }
  });

  // ResizeObserver → main: shrink the BrowserWindow to fit the visible
  // toast. Same pattern as TrayMenu.tsx's `pwrsnap:tray:resize`
  // plumbing: post the wrapper's natural size only. Do not add
  // transparent shadow padding here — BrowserWindow hit testing uses
  // the full rectangular window bounds, so extra invisible content
  // below the toast blocks clicks on whatever sits under it. The same
  // holds for the width: the rail and the dock are measured, never
  // padded, and the dock's resting width is the 18px sliver.
  const contentRef = useRef<HTMLDivElement | null>(null);
  // Last-seen `settings.codex` slice (JSON), used to skip Codex
  // discovery refreshes on broadcasts that didn't touch it. Mirrors
  // Library's gate.
  const lastCodexSettingsRef = useRef<string | null>(null);
  const dockItems = useMemo(() => recentDockItems(catalog.rows, queue), [catalog.rows, queue]);
  const dockEmpty = dockItems.length === 0;
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (el === null) return;
    const post = (): void => {
      // An empty dock is about to be dismissed; a post for it would
      // show main a 1px strip until the dismiss lands.
      if (mode === "dock" && dockEmpty) return;
      // Publish the ceiling BEFORE measuring, so the rect we read is
      // already the capped one. `.fo` wears it as a max-height and
      // scrolls its own middle (`.fo__body`) past it, which is what
      // keeps the pinned footer — Discard / Dismiss / Edit — inside
      // the window main is about to size. Without it, content past
      // main's clamp is simply cut off the bottom.
      const workArea = rendererWorkAreaDip();
      el.dataset.popoverDensity = popoverDensityForWorkArea({
        widthDip: workArea.width,
        heightDip: workArea.height
      });
      el.style.setProperty("--fo-max-h", `${maxContentHeightCss()}px`);
      el.style.setProperty("--fo-w", `${toastWidthCss()}px`);
      // The rail is as tall as its thumbnails, and never taller than the
      // toast beside it (past that it scrolls). A layout measure, so an
      // entrance transform cannot bake itself in.
      const toast = el.querySelector<HTMLElement>(".fo-shell__toast");
      if (toast !== null) el.style.setProperty("--fo-rail-max", `${toast.offsetHeight}px`);
      const rect = el.getBoundingClientRect();
      // With the peek open the dock's box is the stack AND the card; it
      // says where the stack is inside it, so main can place the window
      // around the stack and the tabs stay put.
      const dockEl = mode === "dock" ? el.querySelector<HTMLElement>(".fod") : null;
      const stackTop = Number(dockEl?.dataset.stackTop ?? NaN);
      const stackHeight = Number(dockEl?.dataset.stackHeight ?? NaN);
      window.pwrsnapApi?.requestFloatOverResize?.({
        width: Math.ceil(rect.width),
        height: Math.ceil(rect.height),
        mode,
        ...(Number.isFinite(stackTop) && Number.isFinite(stackHeight)
          ? { stackTop, stackHeight }
          : {})
      });
    };
    post();
    const ro = new ResizeObserver(post);
    ro.observe(el);
    // A peek that moves to another tab can keep the same size and move
    // only the stack inside it; the ResizeObserver does not see that.
    const mo =
      typeof MutationObserver === "function"
        ? new MutationObserver(post)
        : null;
    mo?.observe(el, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-stack-top", "data-stack-height"]
    });
    // The toast on its own too: when it shrinks, a rail capped at its
    // old height holds the wrapper where it was, and only the toast's
    // own box reports the change.
    const toastEl = el.querySelector(".fo-shell__toast");
    if (toastEl !== null) ro.observe(toastEl);
    // Zoom self-detection — identical machinery to TrayMenu.tsx (see
    // the long comment there). Short version: a session zoom change
    // (⌘+ in the library propagates here via Chromium's HostZoomMap)
    // requires a re-post so main re-runs its CSS→DIP conversion, but
    // ResizeObserver stays silent when the CSS height doesn't move
    // and main's `zoom-changed` event is mouse-wheel-only (it never
    // fires for programmatic zoom). window.devicePixelRatio tracks
    // effective zoom, and a matchMedia resolution query fires
    // `change` whenever it moves; the query is pinned to the current
    // value, so re-arm after every fire.
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = (): void => {
      armDprQuery();
      post();
    };
    const armDprQuery = (): void => {
      // jsdom (unit tests) doesn't implement matchMedia — same guard
      // every other matchMedia call site in the renderer carries.
      if (typeof window.matchMedia !== "function") return;
      dprQuery?.removeEventListener("change", onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    armDprQuery();
    return () => {
      ro.disconnect();
      mo?.disconnect();
      dprQuery?.removeEventListener("change", onDprChange);
    };
  }, [state.kind, mode, layoutEpoch, dockEmpty]);

  // Clicks on the see-through parts of the window (below the rail, the
  // gaps between dock tabs) go to the app behind it: tell main whenever
  // the pointer crosses between those and something drawn. Main forwards
  // mouse moves while it ignores clicks, so this keeps hearing the
  // pointer. Main resets to "taking clicks" on every show and park,
  // which each follow a state event, so the memo resets with the epoch.
  //
  // Main may get no forwarded moves at all (a non-key panel on macOS), so
  // turning click-through on also hands main the drawn parts' rects: main
  // then watches the cursor itself and takes clicks back, and says so on
  // `floatOverPassThroughReset` so the next crossing is reported again.
  useEffect(() => {
    let sent: boolean | null = null;
    const onMove = (event: MouseEvent): void => {
      const target = event.target;
      const through = !(target instanceof Element) || target.closest(FLOAT_OVER_SOLID) === null;
      if (through === sent) return;
      sent = through;
      if (through) {
        // Post-transform rects are the right kind here: they are compared
        // with where the pointer is.
        const solid = Array.from(document.querySelectorAll(FLOAT_OVER_SOLID), (element) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
        });
        window.pwrsnapApi?.setFloatOverPassThrough?.(true, solid);
      } else {
        window.pwrsnapApi?.setFloatOverPassThrough?.(false);
      }
    };
    document.addEventListener("mousemove", onMove);
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.floatOverPassThroughReset, () => {
      sent = null;
    });
    return () => {
      document.removeEventListener("mousemove", onMove);
      unsubscribe?.();
    };
  }, [mode, layoutEpoch]);

  // Subscribe to main → renderer state events, then ask main for the
  // current state. The order matters: main replies on this same channel,
  // and an event that arrives before the listener exists is dropped. The
  // window is created by the first capture of the session, so its event
  // always predates this effect, however long the first render takes.
  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.floatOverState, (payload) => {
      const event = payload as FloatOverEvent;
      // A record refresh belongs to the toast that requested it, even
      // if the same capture is opened again before the read resolves.
      activeCaptureRefreshSequenceRef.current += 1;
      // A shortcut is a one-shot action for the currently mounted toast.
      // Do not replay the last action if the same capture is re-shown later.
      setVideoCopyShortcut(null);
      setLayoutEpoch((epoch) => epoch + 1);
      const dock = dockActionsRef.current;
      switch (event.kind) {
        case "show-idle":
          // A new capture took the window; the toast's snap leaves it.
          dock.leaveCurrent();
          setMode("toast");
          setState({ kind: "idle" });
          return;
        case "show-loaded": {
          if (currentRef.current?.captureId !== event.captureId) dock.leaveCurrent();
          settledRef.current = null;
          setMode("toast");
          // The rail's hover is NOT reset here. A thumb clicked in the
          // rail opens its snap through this event with the pointer still
          // resting on that thumb: the rail stays mounted, so no new
          // mouseenter comes, and a reset would run the new toast's
          // countdown under the pointer. A hover from an earlier session
          // cannot leak in: every path that hides the window unmounts the
          // rail first, and the rail clears its hover when it unmounts.
          const waiting = queueRef.current.find((item) => item.captureId === event.captureId);
          // Opened from the rail: the catalog has the record already.
          const listed = catalogRef.current.rows.find((row) => row.id === event.captureId);
          const remembered = enrichmentsRef.current.get(event.captureId) ?? null;
          const known =
            waiting?.record != null
              ? { record: waiting.record, enrichment: waiting.enrichment ?? remembered }
              : listed !== undefined
                ? { record: listed, enrichment: remembered }
                : undefined;
          if (shownRef.current?.captureId !== event.captureId) {
            shownRef.current = {
              captureId: event.captureId,
              addedAt: waiting?.addedAt ?? Date.now()
            };
          }
          // The 6-card export grid auto-resets per (format, preset)
          // when its `captureId` prop changes — no separate reset
          // dispatch needed.
          if (event.record !== undefined) {
            setState({
              kind: "loaded",
              record: event.record,
              enrichment: null,
              settings: null
            });
          } else if (known !== undefined) {
            // Opened from the dock or the rail: the host already has the
            // record, and whatever the model has said so far. Going
            // through LOADING would flash "Loading capture…" first.
            setState({
              kind: "loaded",
              record: known.record,
              enrichment: known.enrichment,
              settings: lastSettingsRef.current
            });
            if (known.enrichment === null) {
              const captureId = event.captureId;
              void dispatch("codex:enrichment", { captureId }).then((result) => {
                if (!result.ok || result.value === null) return;
                const enrichment = result.value;
                setState((prev) =>
                  prev.kind === "loaded" && prev.record.id === captureId && prev.enrichment === null
                    ? { ...prev, enrichment }
                    : prev
                );
              });
            }
          } else {
            setState({ kind: "loading", captureId: event.captureId });
          }
          return;
        }
        case "cancel":
          // Main is hiding the window: a new capture is about to be
          // taken (the chrome hide), or the selector was cancelled.
          // Reset to IDLE so a subsequent show-idle re-uses a clean
          // React tree (no stale countdown state from the previous
          // LOADED toast).
          dock.leaveCurrent();
          setMode("toast");
          setState({ kind: "idle" });
          return;
        case "dismiss":
          // Nothing is left to show, and main has forgotten the dock.
          // The tracked AI statuses stay: the dock comes back with the
          // next snap, and its tabs should still say where runs stand.
          setMode("toast");
          setState({ kind: "idle" });
          return;
        case "tucked": {
          dock.leaveCurrent();
          setDockSide(event.side);
          setRailHover(false);
          setState({ kind: "idle" });
          // The dock is the Library's newest snaps. A renderer that has
          // not read the Library yet (it reloaded) reads it now; the
          // empty-dock effect dismisses if there is nothing on it.
          const catalogNow = catalogRef.current;
          if (!catalogNow.started) dock.loadCatalogPage(false);
          else if (recentDockItems(catalogNow.rows, queueRef.current).length === 0) {
            setMode("toast");
            void dispatch("float-over:dismiss", {});
            return;
          }
          setMode("dock");
          return;
        }
      }
    });
    // Once per mount. StrictMode re-runs this effect, and a second reply
    // would re-apply `show-loaded`, which resets enrichment to null.
    if (!stateRequestedRef.current) {
      stateRequestedRef.current = true;
      window.pwrsnapApi?.requestFloatOverState?.();
    }
    return () => {
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void dispatch("float-over:capabilities", {}).then((result) => {
      if (cancelled) return;
      const supported = result.ok && result.value?.dock === true;
      dockSupportedRef.current = supported;
      setDockSupported(supported);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // The catalog loads the first time a toast shows, then keeps itself
  // current from the captures-changed broadcast.
  const toastShowing = state.kind === "loaded" && mode === "toast";
  useEffect(() => {
    if (toastShowing && !catalogRef.current.started) loadCatalogPage(false);
  }, [toastShowing]);
  // A snap that has been on the toast exists, whether or not its
  // captures-changed broadcast has arrived: keep it in the catalog, so
  // leaving it for another never takes it off the rail.
  const shownRecord = state.kind === "loaded" ? state.record : null;
  const shownEnrichment = state.kind === "loaded" ? state.enrichment : null;
  useEffect(() => {
    if (shownEnrichment !== null) {
      enrichmentsRef.current.set(shownEnrichment.captureId, shownEnrichment);
    }
  }, [shownEnrichment]);
  // Also when the first page lands: a read that started before the
  // capture was saved must not leave the toast's own snap off the dock.
  useEffect(() => {
    const current = catalogRef.current;
    if (shownRecord === null || !current.started) return;
    if (!inCatalogWindow(shownRecord, current.cursor)) return;
    const listed = current.rows.find((row) => row.id === shownRecord.id);
    if (listed === shownRecord) return;
    commitCatalog({ ...current, rows: mergeCatalogRecords(current.rows, [shownRecord]) });
  }, [shownRecord, catalog.started]);

  // The dock emptied under the tabs (the last snap deleted in the
  // Library): nothing is left to show. An unread Library is not empty.
  const catalogStarted = catalog.started;
  useEffect(() => {
    if (mode === "dock" && catalogStarted && dockEmpty) void dispatch("float-over:dismiss", {});
  }, [mode, catalogStarted, dockEmpty]);

  // A snap can join the dock before anything has told the host where its
  // enrichment stands (a toast shown with its record inline starts at
  // null and waits for the first broadcast). Ask once per snap, and let
  // a broadcast that got there first win.
  const enrichmentAskedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const item of queue) {
      if (item.enrichment !== null || enrichmentAskedRef.current.has(item.captureId)) continue;
      enrichmentAskedRef.current.add(item.captureId);
      void dispatch("codex:enrichment", { captureId: item.captureId }).then((result) => {
        if (!result.ok || result.value === null) return;
        const enrichment = result.value;
        const entry = queueRef.current.find((e) => e.captureId === enrichment.captureId);
        if (entry === undefined || entry.enrichment !== null) return;
        commitQueue(updateDockEnrichment(queueRef.current, enrichment));
      });
    }
  }, [queue]);

  // Enrichment can be skipped before a run row is created (for example,
  // by the budget limit). Retain the snap, but stop claiming it is waiting
  // once its first-run grace ends. Actual queued/running rows never expire.
  useEffect(() => {
    const deadlines = queue.map(firstRunDeadline).filter((at): at is number => at !== null);
    if (deadlines.length === 0) return;
    const timer = window.setTimeout(() => {
      const now = Date.now();
      commitQueue(queueRef.current.map((item) => {
        const deadline = firstRunDeadline(item);
        return deadline !== null && deadline <= now ? { ...item, awaitingFirstRun: false } : item;
      }));
    }, Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [queue]);

  // A snap was deleted or edited somewhere else. Re-read the active image
  // as well as queued snaps and videos, so a deleted toast cannot become a
  // retained tab. The active video's trim also follows the refreshed record.
  useEffect(() => {
    let disposed = false;
    const refreshSequences = new Map<string, number>();
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.capturesChanged, (payload) => {
      const changed = capturesChangedIds(payload);
      if (catalogRef.current.started && changed.length > 0) refreshCatalogRecords(changed);
      const active = currentRef.current;
      const activeId = active?.captureId ?? null;
      const sequence = activeId !== null && changed.includes(activeId)
        ? ++activeCaptureRefreshSequenceRef.current : null;
      const ids = changed.filter((id) =>
        id === activeId || queueRef.current.some((item) => item.captureId === id)
      );
      for (const captureId of ids) {
        const refreshSequence = (refreshSequences.get(captureId) ?? 0) + 1;
        refreshSequences.set(captureId, refreshSequence);
        void dispatch("library:byId", { id: captureId }).then((result) => {
          // The newest broadcast wins even if the toast has since tucked.
          if (disposed || !result.ok || refreshSequences.get(captureId) !== refreshSequence) return;
          // A newer refresh or re-show of this same toast supersedes the
          // old read, including an old deletion followed by a restore.
          if (captureId === activeId && currentRef.current?.captureId === captureId &&
            sequence !== activeCaptureRefreshSequenceRef.current) return;
          const record = result.value;
          if (record === null || record.deleted_at !== null) {
            commitQueue(removeDockItem(queueRef.current, captureId));
            // Whichever read hears of the deletion first takes the snap
            // off the dock; the catalog refresh may still be in flight.
            const catalogNow = catalogRef.current;
            commitCatalog({ ...catalogNow, rows: removeCatalogRecords(catalogNow.rows, [captureId]) });
            if (currentRef.current?.captureId === captureId) {
              dockActionsRef.current.closeToast({ deleted: true });
            }
            return;
          }
          if (captureId === activeId && sequence === activeCaptureRefreshSequenceRef.current) {
            setState((current) =>
              current.kind === "loaded" && current.record.id === captureId
                ? { ...current, record } : current
            );
          }
          const entry = queueRef.current.find((item) => item.captureId === captureId);
          if (entry === undefined) return;
          commitQueue(upsertDockItem(queueRef.current, { ...entry, record }));
        });
      }
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.on(
      EVENT_CHANNELS.floatOverVideoCopyShortcut,
      (payload) => {
        const event = payload as Partial<FloatOverVideoCopyShortcutEvent>;
        if (
          typeof event.captureId !== "string" ||
          (event.format !== "gif" && event.format !== "mp4") ||
          (event.preset !== "low" && event.preset !== "med" && event.preset !== "high")
        ) {
          return;
        }
        videoCopyShortcutSequenceRef.current += 1;
        setVideoCopyShortcut({
          captureId: event.captureId,
          format: event.format,
          preset: event.preset,
          sequence: videoCopyShortcutSequenceRef.current
        });
      }
    );
    return () => {
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.floatOverCopyPulse, (payload) => {
      const preset = (payload as { preset?: unknown }).preset;
      if (preset !== "low" && preset !== "med" && preset !== "high") return;
      setCopyPulses((current) => ({ ...current, [preset]: current[preset] + 1 }));
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // Fetch the capture record when entering LOADING. Cancel-safe: if a
  // new capture arrives mid-fetch, the captureId in `state` changes
  // and the closure's `cancelled` flag prevents the stale fetch from
  // updating React.
  useEffect(() => {
    if (state.kind !== "loading") return undefined;
    const captureId = state.captureId;
    let cancelled = false;
    void dispatch("library:byId", { id: captureId }).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setState({ kind: "error", captureId, message: result.error.message });
        return;
      }
      if (result.value === null) {
        setState({ kind: "error", captureId, message: `capture not found: ${captureId}` });
        return;
      }
      const record = result.value;
      void Promise.all([
        dispatch("codex:enrichment", { captureId }),
        dispatch("settings:read", {})
      ]).then(([enrichmentResult, settingsResult]) => {
        if (cancelled) return;
        if (settingsResult.ok) {
          // `??=` so a codex-change broadcast that raced this read wins.
          lastCodexSettingsRef.current ??= JSON.stringify(settingsResult.value.codex);
        }
        setState({
          kind: "loaded",
          record,
          enrichment: enrichmentResult.ok ? enrichmentResult.value : null,
          settings: settingsResult.ok ? settingsResult.value : null
        });
      });
    });
    return () => {
      cancelled = true;
    };
  }, [state]);

  // The fast `show-loaded` path (record arrives inline) sets `settings: null`
  // and never fetches them — the original pill copy was a hardcoded "Codex" so
  // it didn't matter. It does now (the pill names the enrichment provider), so
  // fill settings whenever we're loaded without them. The `settingsChanged`
  // listener keeps them fresh afterward.
  const loadedWithoutSettings = state.kind === "loaded" && state.settings === null;
  useEffect(() => {
    if (!loadedWithoutSettings) return undefined;
    let cancelled = false;
    void dispatch("settings:read", {}).then((result) => {
      // Guard nullish so a settings read that yields nothing doesn't clobber
      // `null` with `undefined` (which would flip `settings !== null` checks).
      if (cancelled || !result.ok || result.value == null) return;
      const value = result.value;
      // `??=` so a codex-change broadcast that raced this read wins.
      lastCodexSettingsRef.current ??= JSON.stringify(value.codex);
      setState((current) =>
        current.kind === "loaded" ? { ...current, settings: value } : current
      );
    });
    return () => {
      cancelled = true;
    };
  }, [loadedWithoutSettings]);

  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.aiRunUpdated, (payload) => {
      const enrichment = (payload as AiRunUpdatedPayload).enrichment;
      if (enrichment === undefined || enrichment === null) return;
      enrichmentsRef.current.set(enrichment.captureId, enrichment);
      if (queueRef.current.some((item) => item.captureId === enrichment.captureId)) {
        commitQueue(updateDockEnrichment(queueRef.current, enrichment));
      }
      setState((current) => {
        if (current.kind !== "loaded" || current.record.id !== enrichment.captureId) {
          return current;
        }
        return { ...current, enrichment };
      });
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.on(EVENT_CHANNELS.settingsChanged, (payload) => {
      const { settings } = payload as SettingsChangedEvent;
      lastSettingsRef.current = settings;
      setState((current) => {
        if (current.kind !== "loaded") return current;
        return { ...current, settings };
      });
      // Codex availability depends only on `settings.codex`, so gate the
      // refresh on that slice changing — unrelated settings broadcasts
      // shouldn't re-trigger discovery work on every broadcast. Mirrors
      // Library's gate and the store's targeted invalidation boundary.
      const codexSlice = JSON.stringify(settings.codex);
      if (lastCodexSettingsRef.current !== codexSlice) {
        lastCodexSettingsRef.current = codexSlice;
        void dispatch("settings:refreshCodexDiscovery", { force: false }).then((result) => {
          if (result.ok) setCodexAvailable(codexAvailableInSnapshot(result.value));
        });
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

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

  // Read ACP install status only when an ACP agent is the enrichment backend
  // (mirrors Library). Main owns the provider publication; key this IPC read on
  // the selected provider rather than firing on every capture or unrelated
  // settings write.
  const enrichmentProviderSelector =
    state.kind === "loaded" ? state.settings?.ai.defaults.enrichment.provider ?? "" : "";
  useEffect(() => {
    if (!enrichmentProviderSelector.startsWith("acp:")) return;
    let cancelled = false;
    void dispatch("acp:discover", {}).then((result) => {
      if (!cancelled && result.ok) setAcpDiscovery(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, [enrichmentProviderSelector]);

  // The rail beside the toast: the recent-snaps catalog, once there is
  // another snap to move to.
  const railItems =
    state.kind === "loaded"
      ? catalogRailItems(
          catalog.rows,
          queue,
          toastItem,
          aiWillRunRef.current && mayAwaitFirstRun(toastItem?.record ?? null, Date.now()),
          enrichmentsRef.current
        )
      : [];
  const showRail = railItems.length >= 2 && floatOverRailFits(rendererWorkAreaDip().width);
  const toastCaptureId = toastItem?.captureId ?? null;

  // Single return path so contentRef wraps every state — the
  // ResizeObserver above always has a stable target it can observe
  // across state transitions. Inside the wrapper we branch on state.
  let body: React.ReactNode;
  if (state.kind === "idle") {
    // IDLE: minimal empty placeholder so the wrapper has a measurable
    // height of ~0. The user never sees this — the selector covers the
    // whole display while we're idle. Keeping a rendered div (rather
    // than `null`) means the BrowserWindow always has a body to
    // compose; some Electron versions get visually weird about a
    // body-less window when shown.
    body = <div data-state="idle" />;
  } else if (state.kind === "loading") {
    // The user can briefly see this on the agent path (no selector to
    // hide behind). Keep it minimal; the LOADED transition replaces
    // it within ~10ms once library:byId resolves.
    body = (
      <div
        data-state="loading"
        style={{
          padding: 20,
          color: "var(--text-secondary)",
          font: "500 12px var(--font-sans)"
        }}
      >
        Loading capture…
      </div>
    );
  } else if (state.kind === "error") {
    body = (
      <div
        data-state="error"
        style={{
          padding: 20,
          color: "var(--danger-text)",
          font: "500 12px var(--font-sans)"
        }}
      >
        Couldn't load capture: {state.message}
      </div>
    );
  } else {
    const { enrichment, record, settings } = state;
    const isVideo =
      record.kind === "video" && record.video !== null && record.video !== undefined;
    const previewSrc = captureSrcUrl(record.id);
    // Source PNG paints immediately after capture. Keep the 1440px
    // rendered WebP as a progressive enhancement so cache-miss
    // compose work cannot leave the visible preview blank. The
    // enhanced URL is image-only — videos don't go through the
    // sharp-based render pipeline, so we skip it for that branch.
    //
    // `edits_version` is the unified rename from `overlays_version`
    // (see migration 0008_layers.sql) — the cache key picks up
    // changes whether they originated as v1 overlays or v2 layers.
    const enhancedPreviewSrc = isVideo
      ? undefined
      : cacheUrl(record.id, 1440, "webp", record.edits_version);

    // Build the asset descriptor — `image` for snaps (existing
    // behavior unchanged), `video` for recordings (swaps preview
    // element + Low/Med/High row, keeps everything else).
    const asset = isVideo
      ? ({
          kind: "video",
          src: previewSrc,
          captureId: record.id,
          durationSec: record.video!.durationSec,
          hasSystemAudio: record.video!.hasSystemAudio,
          hasMicrophoneAudio: record.video!.hasMicrophoneAudio,
          requestedSystemAudio: record.video!.requestedSystemAudio,
          requestedMicrophone: record.video!.requestedMicrophone,
          widthPx: record.width_px,
          heightPx: record.height_px,
          defaultRange: record.video!.defaultRange,
          onDiscard: () => {
            // library:delete (soft-delete + trash move) is the only
            // path that updates app_stats correctly; library:purge
            // then removes the row + trash file + cached exports
            // (purgeCacheForCapture in source-store wired into
            // library-handlers). Two-step sequence preserves the
            // SQL invariants the captures-repo asserts on boot.
            void (async () => {
              await dispatch("library:delete", { id: record.id });
              await dispatch("library:purge", { id: record.id });
              closeToast({ deleted: true });
            })();
          }
        } as const)
      : ({
          kind: "image" as const,
          src: previewSrc,
          enhancedSrc: enhancedPreviewSrc,
          onCopy: (preset: "low" | "med" | "high") => copyImagePreset(record.id, preset),
          onCopyPath: (preset: "low" | "med" | "high") =>
            copyImagePresetPath(record.id, preset),
          onDragFile: () => startCaptureDrag(record.id, "high"),
          onDragPreset: (preset: "low" | "med" | "high") => startCaptureDrag(record.id, preset)
        });

    // Shared by Open (footer), the preview's Open chip and a click on the
    // picture. Hand off to the Library window's inline editor (Focus mode +
    // Stage), not the standalone Edit Window: `library:openInLibrary`
    // is the only "show me this capture in the Library" path there is —
    // it raises the window and tells its renderer to navigate to the
    // record in Focus (see open-file.ts, which uses it for
    // double-clicked .pwrsnap files). The dismiss rides along either
    // way: attention transfers to the Library, and leaving the toast
    // open behind it is visual noise.
    const openInLibraryAndDismiss = (): void => {
      void dispatch("library:openInLibrary", { captureId: record.id });
      closeToast();
    };
    const runBackend = enrichmentRunBackend(enrichment, settings);

    body = (
      <FloatOver
        key={record.id}
        asset={asset}
        shortcutPlatform={shortcutPlatform}
        src={previewSrc}
        enhancedSrc={enhancedPreviewSrc}
        onCopy={(preset) => copyImagePreset(record.id, preset)}
        onCopyPath={(preset) => copyImagePresetPath(record.id, preset)}
        srcW={record.width_px}
        srcH={record.height_px}
        srcBytes={record.byte_size}
        srcDpr={record.device_pixel_ratio}
        capturedAt={record.captured_at}
        exportStrategy={exportStrategyFromSettings(settings)}
        capturesLocation={capturesDisplay.location}
        capturesRootOverridden={capturesDisplay.overridden}
        copyMetrics={copyMetrics}
        copyPulses={copyPulses}
        videoCopyShortcut={videoCopyShortcut}
        onDragFile={() => startCaptureDrag(record.id, "high")}
        onDragPreset={(preset) => startCaptureDrag(record.id, preset)}
        enrichment={enrichment}
        providerAvailable={enrichmentProviderAvailable !== false}
        aiEnabled={settings?.ai.enabled ?? false}
        aiConsentAccepted={settings?.ai.consentAcceptedAt !== null && settings !== null}
        aiSafetyDisabled={settings?.ai.budgetSafetyDisabledAt !== null && settings !== null}
        enrichmentProviderLabel={runBackend.providerLabel}
        enrichmentModelLabel={runBackend.modelLabel}
        {...(enrichment?.fallbackFrom
          ? { enrichmentFallbackFromLabel: enrichmentBackendLabel({ provider: enrichment.fallbackFrom }, settings?.ai).providerLabel }
          : {})}
        autoAcceptSuggestions={settings?.ai.autoAcceptSuggestions ?? false}
        onSetAutoAccept={(next) => {
          void dispatch("settings:write", {
            ai: { autoAcceptSuggestions: next }
          }).then((result) => {
            if (!result.ok) return;
            setState((current) => {
              if (current.kind !== "loaded" || current.record.id !== record.id) return current;
              return { ...current, settings: result.value };
            });
          });
        }}
        onEnableAi={() => {
          if (enrichmentProviderAvailable === false) {
            void dispatch("settings:open", { page: "ai" });
            return;
          }
          const consentAcceptedAt =
            settings?.ai.consentAcceptedAt ?? new Date().toISOString();
          void dispatch("settings:write", {
            ai: {
              enabled: true,
              consentAcceptedAt,
              budgetSafetyDisabledAt: null
            }
          }).then((result) => {
            if (!result.ok) return;
            setState((current) => {
              if (current.kind !== "loaded" || current.record.id !== record.id) return current;
              return { ...current, settings: result.value };
            });
            void dispatch("codex:enrich", {
              captureId: record.id,
              triggerSource: "popover-enable"
            });
          });
        }}
        onCancelEnrichment={(runId) => { void dispatch("codex:cancel", { runId }); }}
        onConfigureAi={() => {
          void dispatch("settings:open", { page: "ai" });
        }}
        onAcceptTitle={(title) => {
          void dispatch("codex:acceptTitle", { captureId: record.id, title });
        }}
        onAcceptDescription={(description) => {
          void dispatch("codex:acceptDescription", { captureId: record.id, description });
        }}
        onAddTag={(label) => dispatch("library:addTag", { captureId: record.id, label })}
        onRemoveTag={(label) =>
          dispatch("library:removeTag", { captureId: record.id, label })
        }
        onAcceptTag={(tagId) => {
          void dispatch("codex:acceptTag", { captureId: record.id, tagId });
        }}
        onRejectTag={(tagId) => {
          void dispatch("codex:rejectTag", { captureId: record.id, tagId });
        }}
        onDismiss={() => {
          // The X or the footer's Dismiss closes the toast; the snap is
          // still one of the newest in the Library, so it stays on the
          // dock like every other close. The IPC echo resets us to IDLE.
          closeToast();
        }}
        onTimeout={() => {
          closeToast();
        }}
        dockable={dockSupported}
        sidebarVisible={settings?.recording?.showRecentCaptureSidebar !== false}
        externalHover={showRail && railHover}
        onEdit={openInLibraryAndDismiss}
        onTrash={() => {
          // To the Library's Trash (recoverable), not a purge. The toast
          // closes now; the captures-changed echo finds it already gone.
          closeToast({ deleted: true });
          void dispatch("library:delete", { id: record.id }).then((result) => {
            // Taken off the dock before the answer; a refusal puts it back.
            if (!result.ok) refreshCatalogRecords([record.id]);
          });
        }}
      />
    );
  }

  // The wrapper is `display: inline-block` so its bounding rect tracks
  // the natural size of its content (rather than stretching to fill the
  // window, which would always report the full window size and defeat
  // the resize-to-fit logic). `.fo-host` pins it to the window corner
  // main anchors from — bottom-right for the toast, the screen edge for
  // the dock — so a frame drawn before main has resized the window
  // shows the part of the content that will stay put.
  //
  // It also carries `--fo-max-h` and `--fo-w`, written by the layout
  // effect above — on the wrapper rather than on `.fo` so the one
  // element the measurer owns is the one element that publishes them,
  // and the loading / error / idle bodies inherit them for free.
  let content: React.ReactNode;
  if (mode === "dock") {
    const { visible, overflow } = splitDockItems(dockItems, DOCK_VISIBLE_CAP);
    content = (
      <FloatOverDock
        items={visible}
        overflowCount={overflow.length}
        side={dockSide}
        room={dockRoomCss(dockRoom)}
        onOpen={openSnap}
        // ⋮ +N opens the toast on the newest snap behind the tabs; the
        // rail beside it scrolls through the rest of the Library.
        onMore={() => {
          const next = overflow[0];
          if (next !== undefined) openSnap(next.captureId);
        }}
        onOpenFull={(captureId) => {
          // Opening a snap never takes it off the dock: it is still one
          // of the newest in the Library.
          void dispatch("library:openInLibrary", { captureId });
        }}
        onTrash={(captureId) => {
          commitQueue(removeDockItem(queueRef.current, captureId));
          const current = catalogRef.current;
          commitCatalog({ ...current, rows: removeCatalogRecords(current.rows, [captureId]) });
          void dispatch("library:delete", { id: captureId }).then((result) => {
            // Taken off before the answer; a refusal puts it back.
            if (!result.ok) refreshCatalogRecords([captureId]);
          });
        }}
      />
    );
  } else {
    content = (
      <div className="fo-shell">
        {showRail ? (
          <FloatOverRail
            items={railItems}
            currentId={toastCaptureId}
            inFlightCount={railInFlightCount(railItems)}
            hasMore={catalog.cursor !== null}
            onOpen={openSnap}
            onNearEnd={() => loadCatalogPage(false)}
            onHoverChange={setRailHover}
          />
        ) : null}
        <div className="fo-shell__toast">{body}</div>
      </div>
    );
  }

  return (
    <div className={`fo-host fo-host--${mode}`} data-side={dockSide}>
      <div
        ref={contentRef}
        className="fo-host__measure"
        data-popover-density={popoverDensityForWorkArea({
          widthDip: rendererWorkAreaDip().width,
          heightDip: rendererWorkAreaDip().height
        })}
        style={{ display: "inline-block" }}
      >
        {content}
      </div>
    </div>
  );
}
