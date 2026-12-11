// Burst Review: cull, preview, export, or keep stills of a burst.
//
// A burst is a ring of stills the recorder took up to ten times a second
// while the screen changed. Stop opens this window on it. The user can:
//   - Cull unwanted stills rapidly with Delete/Backspace (with motion + ⌘Z undo);
//   - Choose stills with Space, checkbox, ⌘/Ctrl-click, or ⇧-range;
//   - Preview the chosen stills live as a Contact Sheet on the stage;
//   - Export directly (Copy contact sheet, Copy all separate files, Zip,
//     Save PNG, or native Drag) WITHOUT saving anything to the Library —
//     then click Done to close cleanly;
//   - Or Keep the chosen stills in the Library (as a collapsed group by
//     default when 2+ stills are chosen, as 1 contact sheet snap, or as
//     individual snaps) and discard everything else.
//
// Keys (whole-window; popovers/menus get Escape/Tab from renderer focus hooks):
//   ← / →          previous / next visible still (Shift extends the choice)
//   Home / End     first / last visible still
//   Space          choose / unchoose the still on the stage
//   A              choose all visible / none
//   Delete / ⌫     remove chosen stills (or stage still) from strip
//   Cmd/Ctrl+Z     undo remove (Shift redoes)
//   Cmd/Ctrl+C     copy chosen (contact sheet when 2+, snap when 1)
//   Cmd/Ctrl+Enter keep chosen snaps in Library
//   Escape         clear choice (when no popover/menu is open)

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement
} from "react";
import {
  acceleratorToDisplayKeys,
  BURST_FPS,
  CONTACT_SHEET_WIDTHS,
  DEFAULT_CONTACT_SHEET_LAYOUT,
  planContactSheet,
  type BurstFrame,
  type BurstSessionView,
  type ContactSheetLayout,
  type ContactSheetSize,
  type RenderPreset
} from "@pwrsnap/shared";
import { dispatch, startBurstDrag } from "../../lib/pwrsnap";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { useDismissable } from "../../lib/useDismissable";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { paintsOwnCaptionButtons, rendererPlatform } from "../../lib/window-chrome";
import { PwrSnapMark, PwrSnapWordmark } from "../shared/BrandMark";
import { WindowControls } from "../shared/WindowControls";
import { closeWhenFocusLeaves } from "../shared/close-when-focus-leaves";
import { BurstExportPopover, type BurstExportMode } from "./BurstExportPopover";
import {
  applyCull,
  applyCullStepToView,
  centeredScrollLeft,
  cullTargets,
  EMPTY_CULL_HISTORY,
  formatClock,
  formatGap,
  formatOffset,
  nextFocusAfterCull,
  reconcileCullHistory,
  reconcileSelection,
  redoCull,
  restoreAllCulled,
  revealScrollLeft,
  selectRange,
  stampPreview,
  stillGaps,
  toggleAll,
  toggleFrame,
  undoCull,
  visibleFrames,
  type CullHistory,
  type Selection
} from "./burst-review-model";
import "./BurstReview.css";

export function readBurstId(hash: string = window.location.hash): string | null {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get("burst");
  return id !== null && /^[A-Za-z0-9_-]{6,32}$/.test(id) ? id : null;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "gone" }
  | { kind: "ready"; view: BurstSessionView };

type Busy = null | "keep" | "keep-sheet" | "discard" | `export:${string}`;
type StageMode = "still" | "sheet";

type ExitingCell = {
  readonly frame: BurstFrame;
  /** Capture-order neighbor index it sat next to, for rendering in place while collapsing. */
  readonly index: number;
};

type BannerNotice = { kind: "note" | "error"; text: string };

const EXIT_ANIMATION_MS = 160;
/** Load full-res PNGs in Contact Sheet preview only when few tiles are shown;
 *  larger grids use 360px thumbnails so Chromium never decodes gigabytes of 5K RGBA. */
const SHEET_PREVIEW_FULL_RES_MAX = 6;

// Remembered across bursts in this session (same pattern as CartExportPanel).
let rememberedExportMode: BurstExportMode = "sheet";
let rememberedSheetSize: ContactSheetSize = "m";
let rememberedSheetLayout: ContactSheetLayout = DEFAULT_CONTACT_SHEET_LAYOUT;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    (target instanceof HTMLInputElement && target.type !== "checkbox") ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  );
}

/** Space / Enter / Delete on a focused control belong to that control, not the window. */
function isControlTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("button, input, select, textarea, a") !== null;
}

function plural(n: number, one: string, many: string = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function BurstReview({ burstId = readBurstId() }: { readonly burstId?: string | null }): ReactElement {
  const [load, setLoad] = useState<LoadState>(burstId === null ? { kind: "gone" } : { kind: "loading" });
  const [selection, setSelection] = useState<Selection>([]);
  const [cullHistory, setCullHistory] = useState<CullHistory>(EMPTY_CULL_HISTORY);
  const [exiting, setExiting] = useState<readonly ExitingCell[]>([]);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [stageMode, setStageMode] = useState<StageMode>("still");
  const [stamp, setStamp] = useState(true);
  // The pointer is not in the stills' pixels; this draws it on top here and
  // gives each kept snap a removable Cursor layer (and composites on export).
  const [withPointer, setWithPointer] = useState(true);
  const [busy, setBusy] = useState<Busy>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hasExported, setHasExported] = useState(false);
  const [discardArmed, setDiscardArmed] = useState(false);
  const [banner, setBanner] = useState<BannerNotice | null>(null);

  const [exportMode, setExportModeState] = useState<BurstExportMode>(rememberedExportMode);
  const [sheetSize, setSheetSizeState] = useState<ContactSheetSize>(rememberedSheetSize);
  const [sheetLayout, setSheetLayoutState] = useState<ContactSheetLayout>(rememberedSheetLayout);
  const [exportOpen, setExportOpen] = useState(false);
  const [keepMenuOpen, setKeepMenuOpen] = useState(false);

  const setExportMode = useCallback((next: BurstExportMode) => {
    rememberedExportMode = next;
    setExportModeState(next);
  }, []);
  const setSheetSize = useCallback((next: ContactSheetSize) => {
    rememberedSheetSize = next;
    setSheetSizeState(next);
  }, []);
  const setSheetLayout = useCallback((patch: Partial<ContactSheetLayout>) => {
    setSheetLayoutState((prev) => {
      rememberedSheetLayout = { ...prev, ...patch };
      return rememberedSheetLayout;
    });
  }, []);

  const thumbRefs = useRef(new Map<number, HTMLElement>());
  const stripRef = useRef<HTMLDivElement | null>(null);
  const exportTriggerRef = useRef<HTMLButtonElement | null>(null);
  const exportSurfaceRef = useRef<HTMLDivElement | null>(null);
  const keepTriggerRef = useRef<HTMLButtonElement | null>(null);
  const keepMenuRef = useRef<HTMLDivElement | null>(null);
  const exitTimersRef = useRef<Map<number, number>>(new Map());
  // Mirrors culling/selection/focus synchronously so rapid same-render key
  // presses (double Delete, double Cmd+Z, Space+Delete) never read stale state.
  const reviewRef = useRef({
    cullHistory,
    selection,
    focusIndex,
    anchor
  });
  reviewRef.current = { cullHistory, selection, focusIndex, anchor };

  // The first centring (on open, at the newest still) jumps; later ones
  // glide with the strip's own `scroll-behavior`.
  const stripCentred = useRef(false);
  // How the strip follows the next stage change: the keys centre the still;
  // a click only brings it fully into view, so the strip never slides out
  // from under the pointer between two clicks.
  const follow = useRef<"center" | "reveal">("center");
  // Re-runs the follow when the window (and so the strip) changes width.
  const [stripWidth, setStripWidth] = useState(0);

  // Clean up all in-flight collapse timers on unmount (prevents stray updates).
  useEffect(() => {
    const timers = exitTimersRef.current;
    return () => {
      for (const id of timers.values()) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (copiedKey === null) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1200);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  const closeKeepMenu = useCallback(() => setKeepMenuOpen(false), []);
  useDismissable({
    open: keepMenuOpen,
    onDismiss: closeKeepMenu,
    surfaceRef: keepMenuRef,
    triggerRef: keepTriggerRef
  });
  useMenuNavigation({
    open: keepMenuOpen,
    menuRef: keepMenuRef,
    onClose: closeKeepMenu,
    returnFocusRef: keepTriggerRef
  });

  const refresh = useCallback(async (): Promise<void> => {
    if (burstId === null) return;
    const result = await dispatch("burst:get", { burstId });
    if (!result.ok) {
      setLoad({ kind: "gone" });
      return;
    }
    setLoad({ kind: "ready", view: result.value });
  }, [burstId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const view = load.kind === "ready" ? load.view : null;
  const allFrames: readonly BurstFrame[] = view?.frames ?? [];
  const kept = useMemo(() => new Set(view?.keptIndexes ?? []), [view]);
  const culledSet = useMemo(() => new Set(cullHistory.culled), [cullHistory.culled]);
  const frames = useMemo(() => visibleFrames(allFrames, culledSet), [allFrames, culledSet]);
  const fps = view?.fps ?? BURST_FPS;
  const gaps = useMemo(() => stillGaps(frames, fps), [frames, fps]);

  const commitReview = useCallback(
    (next: {
      cullHistory: CullHistory;
      selection: Selection;
      focusIndex: number | null;
      anchor: number | null;
    }) => {
      reviewRef.current = next;
      setCullHistory(next.cullHistory);
      setSelection(next.selection);
      setFocusIndex(next.focusIndex);
      setAnchor(next.anchor);
    },
    []
  );

  // A fresh view (first load, or after a partial keep) settles the stage on
  // the newest visible still and drops choices/culls that are no longer valid.
  useEffect(() => {
    if (view === null) return;
    const keptSet = new Set(view.keptIndexes);
    const cur = reviewRef.current;
    const nextHistory = reconcileCullHistory(cur.cullHistory, view.frames, keptSet);
    const nextVisible = visibleFrames(view.frames, new Set(nextHistory.culled));
    const nextSelection = reconcileSelection(cur.selection, nextVisible, keptSet);
    const nextFocus =
      cur.focusIndex !== null && nextVisible.some((f) => f.index === cur.focusIndex)
        ? cur.focusIndex
        : nextVisible.at(-1)?.index ?? null;
    const nextAnchor =
      cur.anchor !== null && nextVisible.some((f) => f.index === cur.anchor) ? cur.anchor : nextFocus;
    commitReview({
      cullHistory: nextHistory,
      selection: nextSelection,
      focusIndex: nextFocus,
      anchor: nextAnchor
    });
  }, [view, commitReview]);

  const focusPos = frames.findIndex((f) => f.index === focusIndex);
  const focused = focusPos >= 0 ? frames[focusPos]! : null;
  const hasPointer = useMemo(() => allFrames.some((f) => f.pointer !== undefined), [allFrames]);
  const chosenSet = useMemo(() => new Set(selection), [selection]);
  const chosenFrames = useMemo(
    () => frames.filter((f) => chosenSet.has(f.index)),
    [frames, chosenSet]
  );
  const firstChosenOffset = chosenFrames[0]?.offsetMs ?? null;

  // Return to Still stage automatically when fewer than 2 stills are chosen.
  const effectiveStageMode: StageMode = chosenFrames.length >= 2 ? stageMode : "still";
  useEffect(() => {
    if (chosenFrames.length < 2 && stageMode === "sheet") setStageMode("still");
    if (chosenFrames.length < 2 && keepMenuOpen) setKeepMenuOpen(false);
    if (chosenFrames.length === 0 && exportOpen) setExportOpen(false);
  }, [chosenFrames.length, stageMode, keepMenuOpen, exportOpen]);

  const sheetPlan = useMemo(() => {
    if (effectiveStageMode !== "sheet" || chosenFrames.length === 0) return null;
    return planContactSheet({
      images: chosenFrames.map((f) => ({ width: f.widthPx, height: f.heightPx })),
      widthPx: CONTACT_SHEET_WIDTHS[sheetSize],
      columns: sheetLayout.columns,
      spacing: sheetLayout.spacing,
      ...(stamp ? { captionRow: true } : {})
    });
  }, [effectiveStageMode, chosenFrames, sheetSize, sheetLayout.columns, sheetLayout.spacing, stamp]);

  // Merge visible frames with any currently-collapsing exiting ghosts in capture order.
  // Carry each live frame's visible index so strip rendering stays O(N), not O(N²).
  const stripItems = useMemo(() => {
    if (exiting.length === 0) {
      return frames.map((frame, pos) => ({ kind: "live" as const, frame, pos }));
    }
    const exitingByIndex = new Map(exiting.map((e) => [e.index, e.frame]));
    const visibleByIndex = new Map(frames.map((f, pos) => [f.index, { frame: f, pos }]));
    const merged: Array<
      { kind: "live"; frame: BurstFrame; pos: number } | { kind: "exiting"; frame: BurstFrame }
    > = [];
    for (const f of allFrames) {
      const live = visibleByIndex.get(f.index);
      if (live !== undefined) {
        merged.push({ kind: "live", frame: live.frame, pos: live.pos });
      } else {
        const ghost = exitingByIndex.get(f.index);
        if (ghost !== undefined) merged.push({ kind: "exiting", frame: ghost });
      }
    }
    return merged;
  }, [allFrames, frames, exiting]);

  // Keep the still on the stage in the middle of the strip (or, after a
  // click, just in view). Layout boxes only, never a transformed rect.
  useEffect(() => {
    const strip = stripRef.current;
    const thumb = focusIndex === null ? undefined : thumbRefs.current.get(focusIndex);
    if (strip === null || thumb === undefined) return;
    const mode = follow.current;
    follow.current = "center";
    const left =
      mode === "reveal"
        ? revealScrollLeft(thumb.offsetLeft, thumb.offsetWidth, strip.scrollLeft, strip.clientWidth, strip.scrollWidth, 20)
        : centeredScrollLeft(thumb.offsetLeft, thumb.offsetWidth, strip.clientWidth, strip.scrollWidth);
    if (stripCentred.current) {
      strip.scrollLeft = left;
      return;
    }
    stripCentred.current = true;
    strip.style.scrollBehavior = "auto";
    strip.scrollLeft = left;
    strip.style.scrollBehavior = "";
  }, [focusIndex, view, stripWidth, frames.length]);

  const hasView = view !== null;
  useEffect(() => {
    const strip = stripRef.current;
    if (!hasView || strip === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setStripWidth(strip.clientWidth));
    observer.observe(strip);
    return () => observer.disconnect();
  }, [hasView]);

  const moveFocus = useCallback(
    (toPos: number, extend: boolean) => {
      const cur = reviewRef.current;
      const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
      const target = curVisible[Math.max(0, Math.min(curVisible.length - 1, toPos))];
      if (target === undefined) return;
      follow.current = "center";
      let nextSelection = cur.selection;
      let nextAnchor = target.index;
      if (extend) {
        const from = cur.anchor ?? cur.focusIndex ?? target.index;
        nextSelection = selectRange(cur.selection, curVisible, from, target.index, kept);
        nextAnchor = cur.anchor ?? from;
      }
      commitReview({
        cullHistory: cur.cullHistory,
        selection: nextSelection,
        focusIndex: target.index,
        anchor: nextAnchor
      });
    },
    [allFrames, kept, commitReview]
  );

  // Fast subtractive culling: commits state synchronously via reviewRef so
  // rapid Delete taps (even within one render) advance with zero lag while
  // per-frame ghost collapse timers clean up cleanly over 160 ms.
  const cullSelected = useCallback(() => {
    if (busy !== null) return;
    const cur = reviewRef.current;
    const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
    const targets = cullTargets(cur.selection, cur.focusIndex, curVisible, kept);
    if (targets.length === 0) return;
    const removingSet = new Set(targets);
    const removedFrames = curVisible.filter((f) => removingSet.has(f.index));
    const nextFocus = nextFocusAfterCull(curVisible, cur.focusIndex, removingSet);

    follow.current = "reveal";
    commitReview({
      cullHistory: applyCull(cur.cullHistory, targets),
      selection: cur.selection.filter((i) => !removingSet.has(i)),
      focusIndex: nextFocus,
      anchor: nextFocus
    });
    setDiscardArmed(false);

    if (!prefersReducedMotion() && removedFrames.length > 0) {
      const batch = removedFrames.map((frame) => ({ frame, index: frame.index }));
      setExiting((prev) => [
        ...prev.filter((e) => !removingSet.has(e.index)),
        ...batch
      ]);
      for (const frame of removedFrames) {
        const prevTimer = exitTimersRef.current.get(frame.index);
        if (prevTimer !== undefined) window.clearTimeout(prevTimer);
        const timer = window.setTimeout(() => {
          exitTimersRef.current.delete(frame.index);
          setExiting((prev) => prev.filter((e) => e.index !== frame.index));
        }, EXIT_ANIMATION_MS);
        exitTimersRef.current.set(frame.index, timer);
      }
    }
  }, [busy, allFrames, kept, commitReview]);

  const applyCullStep = useCallback(
    (
      cur: {
        cullHistory: CullHistory;
        selection: Selection;
        focusIndex: number | null;
        anchor: number | null;
      },
      step: { history: CullHistory; restored: readonly number[]; removed: readonly number[] },
      selectRestoredBatch: boolean
    ) => {
      const currentVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
      const nextVisible = visibleFrames(allFrames, new Set(step.history.culled));
      const next = applyCullStepToView({
        currentVisible,
        nextVisible,
        selection: cur.selection,
        focusIndex: cur.focusIndex,
        restored: step.restored,
        removed: step.removed,
        selectRestoredBatch
      });
      if (step.restored.length > 0) {
        const restoredSet = new Set(step.restored);
        for (const idx of step.restored) {
          const timer = exitTimersRef.current.get(idx);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            exitTimersRef.current.delete(idx);
          }
        }
        setExiting((prev) => prev.filter((e) => !restoredSet.has(e.index)));
      }
      follow.current = step.restored.length > 0 ? "center" : "reveal";
      commitReview({
        cullHistory: step.history,
        selection: next.selection,
        focusIndex: next.focusIndex,
        anchor: next.anchor
      });
    },
    [allFrames, commitReview]
  );

  const performUndoCull = useCallback(() => {
    const cur = reviewRef.current;
    if (busy !== null || cur.cullHistory.undoStack.length === 0) return;
    applyCullStep(cur, undoCull(cur.cullHistory), true);
  }, [busy, applyCullStep]);

  const performRedoCull = useCallback(() => {
    const cur = reviewRef.current;
    if (busy !== null || cur.cullHistory.redoStack.length === 0) return;
    applyCullStep(cur, redoCull(cur.cullHistory), false);
  }, [busy, applyCullStep]);

  const performRestoreAll = useCallback(() => {
    const cur = reviewRef.current;
    if (busy !== null || cur.cullHistory.culled.length === 0) return;
    for (const timer of exitTimersRef.current.values()) window.clearTimeout(timer);
    exitTimersRef.current.clear();
    setExiting([]);
    applyCullStep(cur, restoreAllCulled(cur.cullHistory), false);
  }, [busy, applyCullStep]);

  const keep = useCallback(async (asGroup?: boolean): Promise<void> => {
    if (burstId === null || busy !== null || selection.length === 0) return;
    setKeepMenuOpen(false);
    setExportOpen(false);
    setBusy("keep");
    setBanner(null);
    const groupParam =
      selection.length >= 2
        ? { group: asGroup ?? true }
        : asGroup === false
          ? { group: false }
          : {};
    const result = await dispatch("burst:keep", {
      burstId,
      frameIndexes: [...selection],
      stampTime: stamp,
      pointer: withPointer,
      ...groupParam
    });
    setBusy(null);
    if (result.ok) return;
    setBanner({
      kind: "error",
      text: `Couldn’t keep every still — ${result.error.message}. The ones marked Kept are in your Library.`
    });
    await refresh();
  }, [burstId, busy, selection, stamp, withPointer, refresh]);

  const keepAsSheet = useCallback(async (): Promise<void> => {
    if (burstId === null || busy !== null || selection.length === 0) return;
    setKeepMenuOpen(false);
    setExportOpen(false);
    setBusy("keep-sheet");
    setBanner(null);
    const result = await dispatch("burst:keepSheet", {
      burstId,
      frameIndexes: [...selection],
      stampTime: stamp,
      pointer: withPointer,
      size: sheetSize,
      layout: sheetLayout
    });
    setBusy(null);
    if (result.ok) return;
    setBanner({ kind: "error", text: `Couldn’t save the contact sheet — ${result.error.message}` });
  }, [burstId, busy, selection, stamp, withPointer, sheetSize, sheetLayout]);

  const exportSheet = useCallback(
    async (size: ContactSheetSize, action: "copy" | "save"): Promise<void> => {
      if (burstId === null || busy !== null || selection.length === 0) return;
      const key = `sheet:${size}`;
      setBusy(`export:${key}`);
      setBanner(null);
      const result = await dispatch("burst:exportSheet", {
        burstId,
        frameIndexes: [...selection],
        stampTime: stamp,
        pointer: withPointer,
        size,
        layout: sheetLayout,
        action
      });
      setBusy(null);
      if (result.ok) {
        setHasExported(true);
        setDiscardArmed(false);
        if (action === "copy") setCopiedKey(key);
        setBanner({
          kind: "note",
          text:
            `${action === "copy" ? "Copied" : "Saved"} ${result.value.width} × ${result.value.height} sheet of ${result.value.imageCount}` +
            (result.value.scaledDown ? " · narrowed to fit" : "") +
            " · click Done to close without saving to Library"
        });
      } else if (result.error.code !== "cancelled") {
        setBanner({ kind: "error", text: result.error.message });
      }
    },
    [burstId, busy, selection, stamp, withPointer, sheetLayout]
  );

  const exportImages = useCallback(
    async (preset: RenderPreset, action: "copy" | "zip"): Promise<void> => {
      if (burstId === null || busy !== null || selection.length === 0) return;
      const key = `${action === "copy" ? "copy" : "zip"}:${preset}`;
      setBusy(`export:${key}`);
      setBanner(null);
      const result = await dispatch("burst:exportImages", {
        burstId,
        frameIndexes: [...selection],
        stampTime: stamp,
        pointer: withPointer,
        preset,
        action
      });
      setBusy(null);
      if (result.ok) {
        setHasExported(true);
        setDiscardArmed(false);
        if (action === "copy") setCopiedKey(key);
        setBanner({
          kind: "note",
          text:
            action === "copy"
              ? `Copied ${plural(result.value.fileCount, "image")} to clipboard · click Done to close without saving to Library`
              : `Saved ${plural(result.value.fileCount, "PNG")} to Zip · click Done to close without saving to Library`
        });
      } else if (result.error.code !== "cancelled") {
        setBanner({ kind: "error", text: result.error.message });
      }
    },
    [burstId, busy, selection, stamp, withPointer]
  );

  const quickCopy = useCallback(async (): Promise<void> => {
    if (selection.length === 0) return;
    if (selection.length === 1) {
      await exportImages("high", "copy");
      return;
    }
    await exportSheet(sheetSize, "copy");
  }, [selection.length, exportImages, exportSheet, sheetSize]);

  const onDragSheet = useCallback(
    (size: ContactSheetSize) => {
      if (burstId === null || busy !== null || selection.length === 0) return;
      setHasExported(true);
      setDiscardArmed(false);
      startBurstDrag({
        kind: "sheet",
        burstId,
        frameIndexes: [...selection],
        stampTime: stamp,
        pointer: withPointer,
        size,
        layout: { ...sheetLayout }
      });
    },
    [burstId, busy, selection, stamp, withPointer, sheetLayout]
  );

  const onDragImages = useCallback(
    (preset: RenderPreset, kind: "files" | "zip") => {
      if (burstId === null || busy !== null || selection.length === 0) return;
      setHasExported(true);
      setDiscardArmed(false);
      startBurstDrag({
        kind,
        burstId,
        frameIndexes: [...selection],
        stampTime: stamp,
        pointer: withPointer,
        preset
      });
    },
    [burstId, busy, selection, stamp, withPointer]
  );

  const discard = useCallback(async (): Promise<void> => {
    if (burstId === null || busy !== null) return;
    // Once the user has exported (or already armed Discard), close in 1 click.
    if (!hasExported && !discardArmed) {
      setDiscardArmed(true);
      return;
    }
    setBusy("discard");
    setBanner(null);
    const result = await dispatch("burst:discard", { burstId });
    setBusy(null);
    setDiscardArmed(false);
    if (!result.ok) setBanner({ kind: "error", text: `Couldn’t discard the burst — ${result.error.message}` });
  }, [burstId, busy, hasExported, discardArmed]);

  // An armed Discard disarms itself if the user does anything else.
  useEffect(() => {
    if (!discardArmed) return;
    const timer = window.setTimeout(() => setDiscardArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [discardArmed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (exportOpen || keepMenuOpen) return;
      if (isTypingTarget(event.target)) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey) {
        if (event.key === "Enter") {
          event.preventDefault();
          void keep();
          return;
        }
        const lower = event.key.toLowerCase();
        if (lower === "z") {
          event.preventDefault();
          if (event.shiftKey) performRedoCull();
          else performUndoCull();
          return;
        }
        if (lower === "y" && event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          performRedoCull();
          return;
        }
        if (lower === "c" && !event.shiftKey && selection.length > 0) {
          event.preventDefault();
          void quickCopy();
          return;
        }
        return;
      }
      if (event.altKey) return;
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowRight": {
          event.preventDefault();
          const cur = reviewRef.current;
          const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
          const curPos = curVisible.findIndex((f) => f.index === cur.focusIndex);
          const step = event.key === "ArrowLeft" ? -1 : 1;
          moveFocus((curPos < 0 ? curVisible.length - 1 : curPos) + step, event.shiftKey);
          return;
        }
        case "Home":
          event.preventDefault();
          moveFocus(0, event.shiftKey);
          return;
        case "End": {
          event.preventDefault();
          const cur = reviewRef.current;
          const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
          moveFocus(curVisible.length - 1, event.shiftKey);
          return;
        }
        case " ": {
          if (isControlTarget(event.target)) return;
          const cur = reviewRef.current;
          if (cur.focusIndex === null) return;
          const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
          if (!curVisible.some((f) => f.index === cur.focusIndex)) return;
          event.preventDefault();
          commitReview({
            cullHistory: cur.cullHistory,
            selection: toggleFrame(cur.selection, cur.focusIndex, kept),
            focusIndex: cur.focusIndex,
            anchor: cur.focusIndex
          });
          return;
        }
        case "a":
        case "A": {
          event.preventDefault();
          const cur = reviewRef.current;
          const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
          commitReview({
            cullHistory: cur.cullHistory,
            selection: toggleAll(cur.selection, curVisible, kept),
            focusIndex: cur.focusIndex,
            anchor: cur.anchor
          });
          return;
        }
        case "Delete":
        case "Backspace":
          // isTypingTarget already guards text fields; Delete/Backspace must
          // still cull when focus sits on a thumb checkbox or toolbar button.
          event.preventDefault();
          cullSelected();
          return;
        case "Escape": {
          // Open popovers/menus claim Escape first in capture phase via
          // useDismissable and stop propagation — this only sees unclaimed Esc.
          const cur = reviewRef.current;
          if (cur.selection.length > 0) {
            event.preventDefault();
            commitReview({
              cullHistory: cur.cullHistory,
              selection: [],
              focusIndex: cur.focusIndex,
              anchor: cur.anchor
            });
          }
          return;
        }
        default:
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    exportOpen,
    keepMenuOpen,
    allFrames,
    kept,
    keep,
    moveFocus,
    cullSelected,
    performUndoCull,
    performRedoCull,
    quickCopy,
    selection.length,
    commitReview
  ]);

  const onThumbClick = (frame: BurstFrame, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): void => {
    const cur = reviewRef.current;
    const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
    follow.current = "reveal";
    if (event.shiftKey) {
      const from = cur.anchor ?? cur.focusIndex ?? frame.index;
      commitReview({
        cullHistory: cur.cullHistory,
        selection: selectRange(cur.selection, curVisible, from, frame.index, kept),
        focusIndex: frame.index,
        anchor: cur.anchor ?? from
      });
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      commitReview({
        cullHistory: cur.cullHistory,
        selection: toggleFrame(cur.selection, frame.index, kept),
        focusIndex: frame.index,
        anchor: frame.index
      });
      return;
    }
    commitReview({
      cullHistory: cur.cullHistory,
      selection: cur.selection,
      focusIndex: frame.index,
      anchor: frame.index
    });
  };

  const onCheckClick = (frame: BurstFrame, shift: boolean): void => {
    const cur = reviewRef.current;
    const curVisible = visibleFrames(allFrames, new Set(cur.cullHistory.culled));
    follow.current = "reveal";
    if (shift && cur.anchor !== null) {
      commitReview({
        cullHistory: cur.cullHistory,
        selection: selectRange(cur.selection, curVisible, cur.anchor, frame.index, kept),
        focusIndex: frame.index,
        anchor: cur.anchor
      });
    } else {
      commitReview({
        cullHistory: cur.cullHistory,
        selection: toggleFrame(cur.selection, frame.index, kept),
        focusIndex: frame.index,
        anchor: frame.index
      });
    }
  };

  const keepable = frames.filter((f) => !kept.has(f.index)).length;
  const totalUnkept = allFrames.filter((f) => !kept.has(f.index)).length;
  const culledCount = cullHistory.culled.length;
  const focusedChosen = focused !== null && chosenSet.has(focused.index);
  const focusedKept = focused !== null && kept.has(focused.index);
  const spanMs = frames.length > 1 ? frames.at(-1)!.offsetMs - frames[0]!.offsetMs : 0;
  const platform = rendererShortcutPlatform();
  const keepKeys = acceleratorToDisplayKeys("CommandOrControl+Enter", platform).join("");
  const copyKeys = acceleratorToDisplayKeys("CommandOrControl+C", platform).join("");
  const undoKeys = acceleratorToDisplayKeys("CommandOrControl+Z", platform).join("");
  const modKey = acceleratorToDisplayKeys("CommandOrControl", platform)[0] ?? "Ctrl";
  const shiftKey = acceleratorToDisplayKeys("Shift", platform)[0] ?? "Shift";

  const exportBusyKey = busy !== null && busy.startsWith("export:") ? busy.slice("export:".length) : null;
  const primaryCopyKey = selection.length === 1 ? "copy:high" : `sheet:${sheetSize}`;
  const primaryCopied = copiedKey === primaryCopyKey;
  const primaryWorking = exportBusyKey === primaryCopyKey;

  const pct = (v: number, of: number): string => `${(v / Math.max(1, of)) * 100}%`;

  return (
    <div className="ps-doc ps-burst" data-testid="burst-review">
      <header className="ps-doc__titlebar">
        <div className="ps-doc__brand">
          <PwrSnapMark size={20} decorative />
          <PwrSnapWordmark />
        </div>
        <div className="ps-doc__crumb">
          <span>Burst</span>
          <span aria-hidden="true">/</span>
          <b>
            {frames.length} {frames.length === 1 ? "still" : "stills"}
            {culledCount > 0 ? ` (${culledCount} removed)` : ""}
            {view?.sourceAppName ? ` · ${view.sourceAppName}` : ""}
          </b>
        </div>
        {paintsOwnCaptionButtons(rendererPlatform()) ? <WindowControls /> : null}
      </header>

      {load.kind === "loading" && <main className="ps-burst__empty">Loading the burst…</main>}
      {load.kind === "gone" && (
        <main className="ps-burst__empty" role="status">
          This burst has ended. Its stills were kept or discarded.
        </main>
      )}
      {view !== null && (
        <main className="ps-burst__main">
          <section className="ps-burst__stage" aria-label={effectiveStageMode === "sheet" ? "Contact sheet preview" : "Selected still"}>
            {chosenFrames.length >= 2 && (
              <div className="ps-burst__stage-tabs" role="radiogroup" aria-label="Stage view">
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveStageMode === "still"}
                  className={"ps-burst__stage-tab" + (effectiveStageMode === "still" ? " is-on" : "")}
                  data-testid="burst-stage-mode-still"
                  onClick={() => setStageMode("still")}
                >
                  Still
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveStageMode === "sheet"}
                  className={"ps-burst__stage-tab" + (effectiveStageMode === "sheet" ? " is-on" : "")}
                  data-testid="burst-stage-mode-sheet"
                  data-tip="Preview the chosen stills as a contact sheet"
                  onClick={() => setStageMode("sheet")}
                >
                  Contact sheet
                </button>
              </div>
            )}

            {effectiveStageMode === "sheet" && sheetPlan !== null ? (
              <>
                <div className="ps-burst__stage-box">
                  <div
                    className={`ps-burst__sheet-stage ps-burst__sheet-bg--${sheetLayout.background}`}
                    data-testid="burst-sheet-preview"
                    style={{ "--ps-burst-ar": sheetPlan.width / sheetPlan.height } as CSSProperties}
                  >
                    {chosenFrames.map((frame, idx) => {
                      const tile = sheetPlan.tiles[idx]!;
                      const caption = tile.caption;
                      const label = `${formatClock(frame.capturedAt)} (${formatOffset(frame.offsetMs - (firstChosenOffset ?? frame.offsetMs))})`;
                      return (
                        <div key={frame.index} className="ps-burst__sheet-slot">
                          <button
                            type="button"
                            className="ps-burst__sheet-tile"
                            data-testid="burst-sheet-tile"
                            data-index={frame.index}
                            aria-label={`Inspect still ${idx + 1}, ${label}`}
                            style={{
                              left: pct(tile.x, sheetPlan.width),
                              top: pct(tile.y, sheetPlan.height),
                              width: pct(tile.width, sheetPlan.width),
                              height: pct(tile.height, sheetPlan.height)
                            }}
                            onClick={() => {
                              follow.current = "reveal";
                              const cur = reviewRef.current;
                              commitReview({ ...cur, focusIndex: frame.index });
                            }}
                            onDoubleClick={() => {
                              follow.current = "reveal";
                              const cur = reviewRef.current;
                              commitReview({ ...cur, focusIndex: frame.index });
                              setStageMode("still");
                            }}
                          >
                            <img
                              src={chosenFrames.length <= SHEET_PREVIEW_FULL_RES_MAX ? frame.url : frame.thumbUrl}
                              alt=""
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                            />
                            {withPointer && frame.pointer !== undefined && (
                              <img
                                className="ps-burst__pointer"
                                src={frame.pointer.url}
                                alt=""
                                aria-hidden="true"
                                draggable={false}
                                style={{
                                  left: `${frame.pointer.left * 100}%`,
                                  top: `${frame.pointer.top * 100}%`,
                                  width: `${frame.pointer.width * 100}%`,
                                  height: `${frame.pointer.height * 100}%`
                                }}
                              />
                            )}
                          </button>
                          {stamp && caption !== undefined && (
                            <div
                              className={
                                "ps-burst__sheet-caption" +
                                (sheetLayout.background === "white" ? " is-light" : "")
                              }
                              data-testid="burst-sheet-caption"
                              style={{
                                left: pct(caption.x, sheetPlan.width),
                                top: pct(caption.y, sheetPlan.height),
                                width: pct(caption.width, sheetPlan.width),
                                height: pct(caption.height, sheetPlan.height)
                              }}
                            >
                              <b>{idx + 1}</b>
                              <span>{label}</span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="ps-burst__chip" data-testid="burst-sheet-info">
                  <b>
                    {sheetPlan.width} × {sheetPlan.height}
                  </b>
                  <span>{plural(sheetPlan.columns, "col")}</span>
                  <span className="ps-burst__chip-n">{plural(chosenFrames.length, "still")}</span>
                </div>
              </>
            ) : focused !== null ? (
              <>
                <div className="ps-burst__stage-box">
                  <div
                    className="ps-burst__stage-frame"
                    data-chosen={focusedChosen}
                    style={{ "--ps-burst-ar": focused.widthPx / focused.heightPx } as CSSProperties}
                  >
                    <img
                      key={`thumb-${focused.index}`}
                      className="ps-burst__stage-under"
                      src={focused.thumbUrl}
                      alt=""
                      aria-hidden="true"
                    />
                    <img
                      key={`full-${focused.index}`}
                      className="ps-burst__stage-img"
                      src={focused.url}
                      alt={`Still ${focusPos + 1} of ${frames.length}, ${formatClock(focused.capturedAt)}`}
                      data-testid="burst-stage-img"
                    />
                    {withPointer && focused.pointer !== undefined && (
                      <img
                        className="ps-burst__pointer"
                        src={focused.pointer.url}
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        data-testid="burst-stage-pointer"
                        style={{
                          left: `${focused.pointer.left * 100}%`,
                          top: `${focused.pointer.top * 100}%`,
                          width: `${focused.pointer.width * 100}%`,
                          height: `${focused.pointer.height * 100}%`
                        }}
                      />
                    )}
                  </div>
                </div>
                <div className="ps-burst__chip" data-testid="burst-stage-time">
                  <b>{formatClock(focused.capturedAt)}</b>
                  <span>{formatOffset(focused.offsetMs)}</span>
                  <span className="ps-burst__chip-n">
                    {focusPos + 1} / {frames.length}
                  </span>
                </div>
                <button
                  type="button"
                  className="ps-burst__pick"
                  data-testid="burst-stage-pick"
                  aria-pressed={focusedChosen || focusedKept}
                  disabled={focusedKept}
                  data-tip={focusedKept ? "Already kept" : focusedChosen ? "Don’t keep this still" : "Keep this still"}
                  data-tip-keys="Space"
                  onClick={() => {
                    if (focused === null) return;
                    const cur = reviewRef.current;
                    commitReview({
                      ...cur,
                      selection: toggleFrame(cur.selection, focused.index, kept),
                      anchor: focused.index
                    });
                  }}
                >
                  <CheckGlyph on={focusedChosen || focusedKept} />
                  {focusedKept ? "Kept" : focusedChosen ? "Keeping" : "Keep"}
                </button>
              </>
            ) : culledCount > 0 ? (
              <div className="ps-burst__empty-culled" data-testid="burst-all-culled">
                <p>All {plural(culledCount, "still")} removed from the strip.</p>
                <div className="ps-burst__empty-actions">
                  <button
                    type="button"
                    className="ps-burst__btn ps-burst__btn--ghost"
                    data-testid="burst-undo-empty"
                    onClick={performUndoCull}
                  >
                    Undo ({undoKeys})
                  </button>
                  <button
                    type="button"
                    className="ps-burst__btn ps-burst__btn--primary"
                    data-testid="burst-restore-all"
                    onClick={performRestoreAll}
                  >
                    Restore all
                  </button>
                </div>
              </div>
            ) : (
              <p className="ps-burst__empty">This burst has no stills — the screen never changed.</p>
            )}
          </section>

          <div
            ref={stripRef}
            className="ps-burst__strip"
            role="listbox"
            aria-label="Burst stills"
            aria-multiselectable="true"
            data-testid="burst-strip"
          >
            {stripItems.map((item) => {
              const { frame } = item;
              if (item.kind === "exiting") {
                return (
                  <div
                    className="ps-burst__cell ps-burst__cell--exiting"
                    key={`exiting-${frame.index}`}
                    aria-hidden="true"
                    data-testid="burst-thumb-exiting"
                  >
                    <div className="ps-burst__thumb">
                      <div className="ps-burst__pic">
                        <img src={frame.thumbUrl} alt="" draggable={false} />
                      </div>
                      <span className="ps-burst__offset">{formatOffset(frame.offsetMs)}</span>
                    </div>
                  </div>
                );
              }
              const { pos } = item;
              const chosen = chosenSet.has(frame.index);
              const isKept = kept.has(frame.index);
              const gap = gaps.get(frame.index);
              return (
                <div className="ps-burst__cell" key={frame.index}>
                  <div
                    ref={(el) => {
                      if (el === null) thumbRefs.current.delete(frame.index);
                      else thumbRefs.current.set(frame.index, el);
                    }}
                    role="option"
                    aria-selected={chosen || isKept}
                    aria-current={frame.index === focusIndex ? "true" : undefined}
                    aria-label={`Still ${pos + 1}, ${formatOffset(frame.offsetMs)}${isKept ? ", kept" : chosen ? ", chosen" : ""}`}
                    className="ps-burst__thumb"
                    data-testid="burst-thumb"
                    data-index={frame.index}
                    data-chosen={chosen}
                    data-kept={isKept}
                    onClick={(e) => onThumbClick(frame, e)}
                  >
                    <div className="ps-burst__pic">
                      <img src={frame.thumbUrl} alt="" loading="lazy" decoding="async" draggable={false} />
                      <button
                        type="button"
                        className="ps-burst__check"
                        data-testid="burst-thumb-check"
                        tabIndex={-1}
                        aria-label={isKept ? "Already kept" : chosen ? "Don’t keep" : "Keep"}
                        data-tip={isKept ? "Already kept" : chosen ? "Don’t keep this still" : "Keep this still"}
                        disabled={isKept}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCheckClick(frame, e.shiftKey);
                        }}
                      >
                        {chosen || isKept ? <TickGlyph /> : null}
                      </button>
                    </div>
                    <span className="ps-burst__offset">{isKept ? "Kept" : formatOffset(frame.offsetMs)}</span>
                  </div>
                  {gap !== undefined && (
                    <div
                      className="ps-burst__gap"
                      data-testid="burst-gap"
                      data-tip={`Nothing on screen changed for ${formatGap(gap)}`}
                    >
                      <span>{formatGap(gap)}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <footer className="ps-burst__bar">
            <div className="ps-burst__summary" aria-live="polite">
              <b data-testid="burst-chosen-count">
                {selection.length} of {keepable}
              </b>{" "}
              chosen
              <span className="ps-burst__meta">
                {" · "}
                {formatGap(spanMs)} at up to {view.fps}/s
                {view.evictedFrames > 0 ? ` · ${view.evictedFrames} older stills already gone` : ""}
                {view.droppedFrames > 0 ? ` · ${view.droppedFrames} skipped while busy` : ""}
              </span>
              {selection.length > 0 && (
                <button
                  type="button"
                  className="ps-burst__inline-btn"
                  data-testid="burst-cull-btn"
                  disabled={busy !== null}
                  data-tip="Remove the chosen stills from the strip"
                  data-tip-keys="⌫"
                  onClick={cullSelected}
                >
                  Remove {selection.length}
                </button>
              )}
              {culledCount > 0 && (
                <button
                  type="button"
                  className="ps-burst__inline-btn"
                  data-testid="burst-undo-cull"
                  disabled={busy !== null}
                  data-tip={`Undo removing ${plural(culledCount, "still")}`}
                  data-tip-keys={undoKeys}
                  onClick={performUndoCull}
                >
                  Undo ({culledCount} removed)
                </button>
              )}
            </div>

            <label className="ps-burst__stamp" data-tip="Adds timestamps to kept snaps and contact sheet tiles">
              <input
                type="checkbox"
                checked={stamp}
                data-testid="burst-stamp"
                onChange={(e) => setStamp(e.target.checked)}
              />
              <span>
                Label with time
                {stamp && focused !== null && (
                  <code data-testid="burst-stamp-preview">
                    {stampPreview(focused, firstChosenOffset ?? focused.offsetMs)}
                  </code>
                )}
              </span>
            </label>

            {hasPointer && (
              <label className="ps-burst__stamp" data-tip="Draws the pointer on exports and as a removable layer on kept snaps">
                <input
                  type="checkbox"
                  checked={withPointer}
                  data-testid="burst-pointer"
                  onChange={(e) => setWithPointer(e.target.checked)}
                />
                <span>Pointer</span>
              </label>
            )}

            <span className="ps-burst__spacer" />

            <button
              type="button"
              className={"ps-burst__btn ps-burst__btn--ghost" + (hasExported ? " ps-burst__btn--done" : "")}
              data-testid="burst-discard"
              aria-pressed={!hasExported && discardArmed}
              disabled={busy !== null}
              data-tip={
                hasExported
                  ? "Close and discard the burst stills — nothing is saved to your Library"
                  : "Discard every unkept still and close"
              }
              onClick={() => void discard()}
            >
              {busy === "discard"
                ? "Closing…"
                : hasExported
                  ? "Done"
                  : discardArmed
                    ? `Discard ${totalUnkept} ${totalUnkept === 1 ? "still" : "stills"}?`
                    : "Discard all"}
            </button>

            <div className="ps-burst__split">
              <button
                type="button"
                className={
                  "ps-burst__btn ps-burst__btn--secondary" +
                  (selection.length >= 2 ? " ps-burst__split-main" : "")
                }
                data-testid="burst-keep"
                disabled={busy !== null || selection.length === 0}
                data-tip={
                  selection.length >= 2
                    ? `Keep the ${selection.length} chosen stills as one stacked group in your Library and delete the rest`
                    : "Keep the chosen still as a snap in your Library and delete the rest"
                }
                data-tip-keys={keepKeys}
                onClick={() => void keep(selection.length >= 2 ? true : undefined)}
              >
                {busy === "keep"
                  ? "Keeping…"
                  : busy === "keep-sheet"
                    ? "Saving sheet…"
                    : selection.length >= 2
                      ? `Keep as group (${selection.length})`
                      : `Keep ${selection.length} ${selection.length === 1 ? "snap" : "snaps"}`}
              </button>
              {selection.length >= 2 && (
                <button
                  ref={keepTriggerRef}
                  type="button"
                  className="ps-burst__btn ps-burst__btn--secondary ps-burst__split-caret"
                  data-testid="burst-keep-menu-trigger"
                  aria-label="More keep options"
                  aria-haspopup="menu"
                  aria-expanded={keepMenuOpen}
                  disabled={busy !== null}
                  data-tip="Keep as group, 1 contact sheet, or separate snaps"
                  onClick={() => {
                    setExportOpen(false);
                    setKeepMenuOpen((open) => !open);
                  }}
                >
                  <CaretGlyph />
                </button>
              )}
              {keepMenuOpen && (
                <div
                  ref={keepMenuRef}
                  className="ps-burst__menu"
                  role="menu"
                  tabIndex={-1}
                  aria-label="Keep in Library"
                  data-testid="burst-keep-menu"
                  onBlur={closeWhenFocusLeaves(closeKeepMenu)}
                >
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="ps-burst__menu-item"
                    data-testid="burst-keep-as-group"
                    onClick={() => void keep(true)}
                  >
                    <b>Keep as group</b>
                    <span>One stacked card of {selection.length} snaps · deletes the rest</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="ps-burst__menu-item"
                    data-testid="burst-keep-as-sheet"
                    onClick={() => void keepAsSheet()}
                  >
                    <b>Save as 1 contact sheet</b>
                    <span>One snap in your Library · deletes the rest</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="ps-burst__menu-item"
                    data-testid="burst-keep-as-snaps"
                    onClick={() => void keep(false)}
                  >
                    <b>Keep {selection.length} individual snaps</b>
                    <span>Separate snaps in your Library · deletes the rest</span>
                  </button>
                </div>
              )}
            </div>

            <div className="ps-burst__split">
              <button
                type="button"
                className="ps-burst__btn ps-burst__btn--primary ps-burst__split-main"
                data-testid="burst-copy"
                disabled={busy !== null || selection.length === 0}
                data-tip={
                  selection.length >= 2
                    ? "Copy the chosen stills as one contact sheet (no Library copy)"
                    : "Copy the chosen still to the clipboard (no Library copy)"
                }
                data-tip-keys={copyKeys}
                onClick={() => void quickCopy()}
              >
                {primaryWorking
                  ? "Copying…"
                  : primaryCopied
                    ? "Copied"
                    : selection.length >= 2
                      ? "Copy sheet"
                      : "Copy snap"}
              </button>
              <button
                ref={exportTriggerRef}
                type="button"
                className="ps-burst__btn ps-burst__btn--primary ps-burst__split-caret"
                data-testid="burst-export-trigger"
                aria-label="Export options"
                aria-haspopup="dialog"
                aria-expanded={exportOpen}
                disabled={busy !== null || selection.length === 0}
                data-tip="Contact sheet layout, Copy all, Zip, Save PNG, or Drag"
                onClick={() => {
                  setKeepMenuOpen(false);
                  setExportOpen((open) => !open);
                }}
              >
                <CaretGlyph />
              </button>
              <BurstExportPopover
                open={exportOpen}
                onClose={() => setExportOpen(false)}
                triggerRef={exportTriggerRef}
                surfaceRef={exportSurfaceRef}
                mode={exportMode}
                onModeChange={setExportMode}
                layout={sheetLayout}
                onLayoutChange={(patch) => {
                  setSheetLayout(patch);
                  if (chosenFrames.length >= 2) setStageMode("sheet");
                }}
                activeSheetSize={sheetSize}
                onSelectSheetSize={setSheetSize}
                chosenFrames={chosenFrames}
                stampTime={stamp}
                busy={busy !== null}
                busyKey={exportBusyKey}
                copiedKey={copiedKey}
                onExportSheet={(size, action) => void exportSheet(size, action)}
                onExportImages={(preset, action) => void exportImages(preset, action)}
                onDragSheet={onDragSheet}
                onDragImages={onDragImages}
              />
            </div>
          </footer>

          {banner !== null && (
            <p
              className={banner.kind === "error" ? "ps-burst__error" : "ps-burst__notice"}
              role={banner.kind === "error" ? "alert" : "status"}
              data-testid={banner.kind === "error" ? "burst-error" : "burst-notice"}
            >
              {banner.text}
            </p>
          )}

          <p className="ps-burst__keys" aria-hidden="true">
            <kbd>←</kbd>
            <kbd>→</kbd> step · <kbd>Space</kbd> / <kbd>{modKey}</kbd>click choose · <kbd>{shiftKey}</kbd> range ·{" "}
            <kbd>⌫</kbd> remove · <kbd>{undoKeys}</kbd> undo · <kbd>{copyKeys}</kbd> copy · <kbd>{keepKeys}</kbd> keep
          </p>
        </main>
      )}
    </div>
  );
}

/** The tick inside a chosen thumb's check; the button itself is the box. */
function TickGlyph(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.4 8.4l3 3 6.2-6.6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CheckGlyph({ on }: { readonly on: boolean }): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" data-on={on}>
      <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" />
      {on && <path d="M4.6 8.2l2.2 2.2 4.6-4.8" fill="none" stroke="var(--bg-app)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

function CaretGlyph(): ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
