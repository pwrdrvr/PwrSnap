// Timeline strip for video captures — filmstrip lane + activity lane +
// waveform lane on one time axis, with zoom/pan, a drag-scrub playhead,
// Shift-drag range cutting, in/out trim handles, a dimming scrim outside
// the range, tick marks, an overview minimap when zoomed, and the
// `TRIM 0:03.4 – 0:11.2 · 7.8 s` eyebrow with zoom + `Full clip` chips.
//
// With `onSegmentsChange` the strip also edits CUTS (the kept-segment
// model in `@pwrsnap/shared` video-segments.ts). Everything stays in
// source time — the strip never ripples — so a cut is a hatched span in
// place, and the filmstrip / waveform / activity lanes keep lining up
// with the recording:
//   • a split is a thin marker: drag it to move, double-click to remove;
//   • each side of an interior cut has its own edge handle, and dragging
//     one onto the other closes the cut back into a split (directional
//     snap: widening a short cut never snaps it shut);
//   • Shift-drag across the strip cuts that range in one gesture;
//   • hovering a part offers `Cut` (or `Keep` over a cut) — the same
//     thing X does at the playhead;
//   • `Cut idle` removes every stretch where nothing on screen changed
//     and nobody spoke for IDLE_MIN_SEC or more, read off the activity
//     track (picture and sound), and previews what it will remove while
//     hovered.
//
// Used in two places with the same machinery:
//   • Library video stage (`features/library/VideoStage.tsx`) — full
//     variant: 56 px filmstrip + 24 px zoomable waveform + ticks +
//     playhead + zoom controls + overview minimap when zoomed.
//   • Float-over post-capture toast (`compact`) — 40 px filmstrip +
//     handles + trim label; no waveform, no ticks, no playhead, no zoom.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from "react";
import {
  acceleratorToDisplayKeys,
  activityLevelOfMagnitude,
  cutVideoSegments,
  isFullClipEdit,
  joinVideoSegmentsAt,
  moveVideoSegmentBoundary,
  subtractVideoSpans,
  toggleVideoPiece,
  videoExportSpans,
  videoKeptDurationSec,
  videoPieces,
  videoSegmentsEqual,
  videoStillCuts,
  videoStillSpans,
  type VideoActivityLevel,
  type VideoActivityTrack,
  type VideoFramesResult,
  type VideoPiece,
  type VideoRange
} from "@pwrsnap/shared";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { CAMERA_LANE_H, CameraLane, type CameraLaneModel } from "../camera/CameraLane";
import type { PlayheadSource } from "./playhead";
import { ZoomableWaveform } from "./ZoomableWaveform";
import {
  clampRange,
  clampTimelineViewport,
  formatSpan,
  formatTimecode,
  formatZoomLabel,
  fullRange,
  isFullRange,
  maxTimelineZoom,
  MIN_RANGE_SEC,
  nextTimelineZoom,
  revealTimeInViewport,
  roundTime,
  secToPx,
  secToViewPx,
  tickMarks,
  tickMarksInRange,
  trimLabel,
  viewPxToSec,
  zoomTimelineViewport,
  type TimelineViewport
} from "./video-range";

export type VideoTimelineProps = {
  durationSec: number;
  /** A recording with a camera track gets a lane under the filmstrip;
   *  dragging it is how the camera is synced. */
  cameraLane?: CameraLaneModel | undefined;
  /** Playhead position. Ignored (not rendered) in `compact` mode.
   *  During playback this prop only carries DISCRETE positions (seek,
   *  pause) — the live head arrives on `playhead`. */
  currentTime?: number | undefined;
  /** Live playhead channel. When present the playhead line and the
   *  slider's aria value are written straight to the DOM from a
   *  subscription instead of re-rendering this subtree every frame;
   *  `currentTime` is then only the initial / fallback position. See
   *  `playhead.ts`. Absent in `compact` mode (no playhead to draw). */
  playhead?: PlayheadSource | undefined;
  /** True while the stage is actively playing; enables auto-follow when
   *  the timeline is zoomed in. */
  playing?: boolean | undefined;
  range: VideoRange;
  /** Filmstrip descriptor from `video:frames`, `null` while loading /
   *  unavailable (lane renders an empty checker). */
  frames: VideoFramesResult | null;
  /** `undefined` = still loading, `null` = no audio track (empty lane),
   *  `Blob` = decoded once into peaks for the zoomable waveform.
   *  Ignored in `compact` mode. */
  audioBlob?: Blob | null | undefined;
  onSeek?: ((sec: number) => void) | undefined;
  /** `commit=false` while dragging, `true` on release / keyboard set. */
  onRangeChange: (range: VideoRange, commit: boolean) => void;
  /** Kept spans (see `useVideoTrimRange`). Omitted → one span, `range`.
   *  Interior cuts are drawn whether or not the strip may edit them. */
  segments?: readonly VideoRange[] | undefined;
  /** Present → the strip edits splits and cuts (see the header).
   *  `commit` as for `onRangeChange`. */
  onSegmentsChange?: ((segments: readonly VideoRange[], commit: boolean) => void) | undefined;
  /** On-screen activity for the activity lane and `Cut idle`.
   *  `undefined` = no lane; `null` = still analysing (empty lane). */
  activity?: VideoActivityTrack | null | undefined;
  /** Controlled zoom viewport. When omitted, the timeline manages its
   *  own viewport internally. */
  viewport?: TimelineViewport | undefined;
  onViewportChange?: ((next: TimelineViewport) => void) | undefined;
  /** Pending keyboard cut-mark start (`C`), drawn as a pin + live span
   *  to the playhead. */
  cutMarkSec?: number | null | undefined;
  /** Optional pending speech-to-text filler suggestions rendered as amber
   *  proposed-cut bands on the timeline and overview minimap. */
  fillerSuggestions?:
    | ReadonlyArray<{
        id: string;
        startSec: number;
        endSec: number;
        text: string;
        status: "pending" | "applied" | "dismissed";
      }>
    | undefined;
  activeFillerId?: string | null | undefined;
  onSelectFiller?: ((id: string) => void) | undefined;
  /** Called with the measured strip viewport width (CSS px) so the
   *  caller can size its `video:frames` request. */
  onWidthChange?: ((widthPx: number) => void) | undefined;
  /** `true` when a pointer drag (scrub / trim handle / cut range)
   *  starts, `false` when it ends — release, cancel, lost capture, or
   *  unmount mid-drag. */
  onInteractingChange?: ((interacting: boolean) => void) | undefined;
  compact?: boolean | undefined;
  /** Test hook / a11y label prefix. */
  label?: string | undefined;
};

type DragMode =
  | { kind: "scrub" }
  | { kind: "cutRange"; anchorSec: number }
  | { kind: "in" }
  | { kind: "out" }
  /** The split between `segments[index - 1]` and `segments[index]`. */
  | { kind: "split"; index: number }
  /** One side of an interior cut: `segments[index]`'s start or end. */
  | { kind: "edge"; index: number; side: "start" | "end" };

const HANDLE_W = 8;
const EDGE_W = 6;
const ACTIVITY_H = 10;

/** `Cut idle` removes still stretches at least this long… */
export const IDLE_MIN_SEC = 3;
/** …keeping this much of the still screen either side of each jump, so
 *  the edit does not snap from one change straight into the next. */
export const IDLE_PAD_SEC = 0.5;

/** A boundary dragged TOWARD its opposite edge within this many px
 *  lands ON it — closing the cut on release. Capped in time so a long
 *  recording never gets a multi-second snap window. */
const SNAP_PX = 5;
const MAX_SNAP_SEC = 0.15;

/** Keyboard nudge increments when a split or cut-edge handle is focused. */
const HANDLE_NUDGE_SEC = 0.05;
const HANDLE_SHIFT_NUDGE_SEC = 0.25;

/** A part narrower than this gets no hover chip; X at the playhead
 *  still works on it. */
const CHIP_MIN_PX = 28;

const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault();

type ActivityPaths = { levels: Record<1 | 2 | 3, string>; idle: string };

/** One rect per run of equal-level pixel columns across the visible
 *  window `[viewStartSec, viewEndSec]`, max-pooled so a one-sample
 *  burst survives any zoom level. */
function activityPaths(
  track: VideoActivityTrack,
  viewStartSec: number,
  viewEndSec: number,
  widthPx: number,
  heightPx: number
): ActivityPaths {
  const levels: Record<1 | 2 | 3, string> = { 1: "", 2: "", 3: "" };
  const n = track.magnitudes.length;
  const cols = Math.max(0, Math.floor(widthPx));
  const spanSec = viewEndSec - viewStartSec;
  if (n === 0 || cols === 0 || !(spanSec > 0) || !(track.sampleHz > 0)) {
    return { levels, idle: "" };
  }
  const secPerCol = spanSec / cols;
  const bar: Record<1 | 2 | 3, number> = { 1: 4, 2: 7, 3: heightPx };
  let runStart = 0;
  let runLevel: VideoActivityLevel = 0;
  const flush = (end: number): void => {
    if (runLevel === 0 || end <= runStart) return;
    const h = bar[runLevel];
    levels[runLevel] += `M${runStart} ${heightPx - h}h${end - runStart}v${h}h${runStart - end}z`;
  };
  for (let x = 0; x < cols; x += 1) {
    const t0 = viewStartSec + x * secPerCol;
    const t1 = t0 + secPerCol;
    const from = Math.max(0, Math.floor(t0 * track.sampleHz));
    const to = Math.min(n, Math.max(from + 1, Math.ceil(t1 * track.sampleHz)));
    let level: VideoActivityLevel = 0;
    for (let i = from; i < to; i += 1) {
      const l = activityLevelOfMagnitude(track.magnitudes[i]!);
      if (l > level) level = l;
    }
    if (level !== runLevel) {
      flush(x);
      runStart = x;
      runLevel = level;
    }
  }
  flush(cols);
  let idle = "";
  for (const span of videoStillSpans(track, { minStillSec: IDLE_MIN_SEC })) {
    const s0 = Math.max(viewStartSec, span.start);
    const s1 = Math.min(viewEndSec, span.end);
    if (s1 <= s0) continue;
    const x0 = ((s0 - viewStartSec) / spanSec) * cols;
    const x1 = ((s1 - viewStartSec) / spanSec) * cols;
    idle += `M${x0.toFixed(1)} 0h${(x1 - x0).toFixed(1)}v${heightPx}h${(x0 - x1).toFixed(1)}z`;
  }
  return { levels, idle };
}

function samePiece(a: VideoPiece | null, b: VideoPiece | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.start === b.start && a.end === b.end;
}

export function VideoTimeline(props: VideoTimelineProps): ReactElement {
  const {
    durationSec,
    currentTime = 0,
    playing = false,
    range,
    frames,
    audioBlob,
    onSeek,
    onRangeChange,
    onSegmentsChange,
    onWidthChange,
    playhead,
    activity,
    cutMarkSec = null,
    compact = false
  } = props;
  const segs = useMemo<readonly VideoRange[]>(
    () => props.segments ?? [range],
    [props.segments, range]
  );
  const editable = onSegmentsChange !== undefined && !compact;

  const stripRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const overviewHeadRef = useRef<HTMLDivElement | null>(null);
  const markSpanRef = useRef<HTMLDivElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [stripBorderLeft, setStripBorderLeft] = useState(0);
  const [tipWidth, setTipWidth] = useState(0);
  const [drag, setDrag] = useState<{ mode: DragMode; sec: number } | null>(null);
  const dragRef = useRef<{ mode: DragMode; pointerId: number; moved: boolean } | null>(null);
  const overviewDragRef = useRef<{ pointerId: number; grabOffsetSec: number } | null>(null);
  const dragStartRef = useRef<{
    range: VideoRange;
    segments: readonly VideoRange[];
    time: number;
  } | null>(null);
  const [hoverPiece, setHoverPiece] = useState<VideoPiece | null>(null);
  const [idlePreview, setIdlePreview] = useState(false);

  // Viewport (zoom + horizontal window). Controlled when `props.viewport`
  // is passed; internal otherwise. Always Fit (`1×`) in `compact` mode.
  const [internalViewport, setInternalViewport] = useState<TimelineViewport>(() =>
    clampTimelineViewport(durationSec, 1, 0)
  );
  const maxZoom = useMemo(
    () => (compact ? 1 : maxTimelineZoom(durationSec, width)),
    [compact, durationSec, width]
  );
  const rawViewport = compact ? { zoom: 1, startSec: 0, endSec: durationSec } : (props.viewport ?? internalViewport);
  const viewport = useMemo(
    () => clampTimelineViewport(durationSec, Math.min(rawViewport.zoom, maxZoom), rawViewport.startSec),
    [durationSec, maxZoom, rawViewport.startSec, rawViewport.zoom]
  );
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const updateViewport = useCallback(
    (next: TimelineViewport): void => {
      const clamped = clampTimelineViewport(durationSec, Math.min(next.zoom, maxZoom), next.startSec);
      const prev = viewportRef.current;
      if (
        Math.abs(prev.zoom - clamped.zoom) < 1e-6 &&
        Math.abs(prev.startSec - clamped.startSec) < 1e-4 &&
        Math.abs(prev.endSec - clamped.endSec) < 1e-4
      ) {
        return;
      }
      if (props.onViewportChange !== undefined) props.onViewportChange(clamped);
      if (props.viewport === undefined) setInternalViewport(clamped);
    },
    [durationSec, maxZoom, props.onViewportChange, props.viewport]
  );

  // Reset internal viewport when clip duration changes significantly.
  useEffect(() => {
    if (props.viewport !== undefined) return;
    setInternalViewport((prev) => clampTimelineViewport(durationSec, prev.zoom, prev.startSec));
  }, [durationSec, props.viewport]);

  const viewStart = viewport.startSec;
  const viewEnd = viewport.endSec;
  const viewSpan = Math.max(0.001, viewEnd - viewStart);
  const isZoomed = !compact && viewport.zoom > 1 + 1e-6;
  const toX = useCallback(
    (sec: number): number =>
      isZoomed ? secToViewPx(sec, viewStart, viewEnd, width) : secToPx(sec, durationSec, width),
    [durationSec, isZoomed, viewEnd, viewStart, width]
  );

  // Interaction notification goes through a ref so the unmount cleanup
  // can reach the latest callback without re-subscribing, and so a
  // parent that re-creates the function each render doesn't churn.
  const interactingCbRef = useRef(props.onInteractingChange);
  interactingCbRef.current = props.onInteractingChange;
  const interactingRef = useRef(false);
  const setInteracting = useCallback((next: boolean): void => {
    if (interactingRef.current === next) return;
    interactingRef.current = next;
    interactingCbRef.current?.(next);
  }, []);

  // Measure the strip's layout padding box (`clientWidth`).
  // See AGENTS.md "Never mix a post-transform rect with a layout measure".
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (el === null) return;
    const post = (): void => {
      const w = Math.round(el.clientWidth);
      setStripBorderLeft(el.clientLeft);
      setWidth(w);
      onWidthChange?.(w);
    };
    post();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(post);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onWidthChange]);

  const pieces = useMemo(() => videoPieces(segs, durationSec), [durationSec, segs]);
  const pieceAt = (t: number): VideoPiece | null => {
    for (const piece of pieces) if (t >= piece.start && t < piece.end) return piece;
    return pieces[pieces.length - 1] ?? null;
  };

  const secAt = useCallback(
    (clientX: number): number => {
      const el = stripRef.current;
      if (el === null) return 0;
      const rect = el.getBoundingClientRect();
      const vp = viewportRef.current;
      return viewPxToSec(clientX - rect.left, vp.startSec, vp.endSec, rect.width, durationSec);
    },
    [durationSec]
  );

  // Wheel / trackpad zoom (Ctrl/⌘ + wheel) and horizontal pan when zoomed.
  useEffect(() => {
    const el = stripRef.current;
    if (el === null || compact) return;
    const onWheel = (event: WheelEvent): void => {
      const vp = viewportRef.current;
      if ((event.ctrlKey || event.metaKey) && event.deltaY !== 0) {
        if (maxZoom <= 1.05) return;
        event.preventDefault();
        const rect = el.getBoundingClientRect();
        const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0.5;
        const anchorSec = viewPxToSec(event.clientX - rect.left, vp.startSec, vp.endSec, rect.width, durationSec);
        const factor = Math.exp(-event.deltaY * 0.008);
        const nextZoom = Math.min(maxZoom, Math.max(1, vp.zoom * factor));
        updateViewport(
          zoomTimelineViewport(vp, durationSec, nextZoom <= 1.04 ? 1 : nextZoom, anchorSec, ratio)
        );
        return;
      }
      if (vp.zoom <= 1 + 1e-6) return;
      const deltaPx =
        Math.abs(event.deltaX) > 0.5
          ? event.deltaX
          : event.shiftKey && Math.abs(event.deltaY) > 0.5
            ? event.deltaY
            : 0;
      if (deltaPx === 0 || width <= 0) return;
      event.preventDefault();
      const deltaSec = (deltaPx / width) * (vp.endSec - vp.startSec);
      updateViewport(clampTimelineViewport(durationSec, vp.zoom, vp.startSec + deltaSec));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [compact, durationSec, maxZoom, updateViewport, width]);

  /** Move one split / cut-edge boundary using the shared directional-snap
   *  helper so short speech-filler cuts never snap shut when widened. */
  const segmentDrag = useCallback(
    (
      mode: Extract<DragMode, { kind: "split" | "edge" }>,
      base: readonly VideoRange[],
      sec: number,
      commit: boolean
    ): { segments: VideoRange[]; at: number; closed: boolean } | null => {
      const span = viewportRef.current.endSec - viewportRef.current.startSec;
      const snapSec = Math.min(width > 0 ? (SNAP_PX / width) * span : 0, MAX_SNAP_SEC);
      return moveVideoSegmentBoundary(base, mode, roundTime(sec), {
        snapSec,
        minSpanSec: MIN_RANGE_SEC,
        closeOnSnap: commit
      });
    },
    [width]
  );

  const applyDrag = useCallback(
    (mode: DragMode, sec: number, commit: boolean): void => {
      if (mode.kind === "scrub") {
        onSeek?.(roundTime(sec));
        return;
      }
      if (mode.kind === "cutRange") {
        const clampedSec = roundTime(sec);
        onSeek?.(clampedSec);
        if (!commit || onSegmentsChange === undefined) return;
        const base = dragStartRef.current?.segments ?? segs;
        const start = Math.min(mode.anchorSec, clampedSec);
        const end = Math.max(mode.anchorSec, clampedSec);
        if (end - start < MIN_RANGE_SEC) return;
        const next = cutVideoSegments(base, [{ start, end }], durationSec);
        if (!videoSegmentsEqual(next, base)) {
          onSegmentsChange(next, true);
          // Land at the start of the new cut so P auditions the join and X restores it.
          onSeek?.(start);
        }
        return;
      }
      if (mode.kind === "split" || mode.kind === "edge") {
        const base = dragStartRef.current?.segments;
        if (base === undefined || onSegmentsChange === undefined) return;
        const moved = segmentDrag(mode, base, sec, commit);
        if (moved === null) return;
        onSegmentsChange(moved.segments, commit);
        onSeek?.(moved.at);
        return;
      }
      const next =
        mode.kind === "in"
          ? clampRange({ start: Math.min(sec, range.end - MIN_RANGE_SEC), end: range.end }, durationSec)
          : clampRange({ start: range.start, end: Math.max(sec, range.start + MIN_RANGE_SEC) }, durationSec);
      onRangeChange(next, commit);
      onSeek?.(mode.kind === "in" ? next.start : next.end);
    },
    [durationSec, onRangeChange, onSeek, onSegmentsChange, range.end, range.start, segmentDrag, segs]
  );

  const beginDrag = (mode: DragMode) => (e: ReactPointerEvent<HTMLElement>): void => {
    if (e.button !== 0) return;
    if (mode.kind === "scrub" && onSeek === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const strip = stripRef.current;
    if (strip === null) return;
    try {
      strip.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
    const sec = secAt(e.clientX);
    // Shift-drag on the strip body directly marks and cuts a range on release.
    const actualMode: DragMode =
      mode.kind === "scrub" && editable && e.shiftKey
        ? { kind: "cutRange", anchorSec: roundTime(sec) }
        : mode;
    dragRef.current = { mode: actualMode, pointerId: e.pointerId, moved: false };
    dragStartRef.current = { range, segments: segs, time: playhead?.get() ?? currentTime };
    setInteracting(true);
    setHoverPiece(null);
    setDrag({ mode: actualMode, sec });
    if (actualMode.kind === "split" || actualMode.kind === "edge") return;
    applyDrag(actualMode, sec, false);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (d === null) {
      if (!editable || e.pointerType === "touch") return;
      const el = stripRef.current;
      if (el === null) return;
      const piece = pieceAt(secAt(e.clientX));
      setHoverPiece((prev) => (samePiece(prev, piece) ? prev : piece));
      return;
    }
    if (d.pointerId !== e.pointerId) return;
    d.moved = true;
    const sec = secAt(e.clientX);
    setDrag({ mode: d.mode, sec });
    applyDrag(d.mode, sec, false);
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (d === null || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    const sec = secAt(e.clientX);
    setDrag(null);
    if (d.moved || (d.mode.kind !== "split" && d.mode.kind !== "edge")) {
      applyDrag(d.mode, sec, true);
    }
    dragStartRef.current = null;
    setInteracting(false);
    try {
      stripRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
  };

  const onLostPointerCapture = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (d === null || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    const sec = drag?.sec;
    setDrag(null);
    if (sec !== undefined && (d.moved || (d.mode.kind !== "split" && d.mode.kind !== "edge"))) {
      applyDrag(d.mode, sec, true);
    }
    dragStartRef.current = null;
    setInteracting(false);
  };

  const cancelDrag = (): void => {
    const d = dragRef.current;
    if (d === null) return;
    const start = dragStartRef.current;
    dragRef.current = null;
    dragStartRef.current = null;
    setDrag(null);
    if (start !== null) {
      if (d.mode.kind === "scrub" || d.mode.kind === "cutRange") {
        onSeek?.(start.time);
      } else if (d.mode.kind === "split" || d.mode.kind === "edge") {
        if (d.moved) {
          onSegmentsChange?.(start.segments, true);
          const restored =
            d.mode.kind === "split"
              ? start.segments[d.mode.index]?.start
              : d.mode.side === "start"
                ? start.segments[d.mode.index]?.start
                : start.segments[d.mode.index]?.end;
          if (restored !== undefined) onSeek?.(restored);
        }
      } else {
        onRangeChange(start.range, true);
        onSeek?.(d.mode.kind === "in" ? start.range.start : start.range.end);
      }
    }
    setInteracting(false);
    try {
      stripRef.current?.releasePointerCapture(d.pointerId);
    } catch {
      /* jsdom */
    }
  };
  const cancelDragRef = useRef(cancelDrag);
  cancelDragRef.current = cancelDrag;

  // Keyboard nudging when a split or cut-edge handle holds focus.
  const onBoundaryKeyDown =
    (boundary: Extract<DragMode, { kind: "split" | "edge" }>) =>
    (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (onSegmentsChange === undefined) return;
      if (boundary.kind === "split" && (event.key === "Backspace" || event.key === "Delete")) {
        event.preventDefault();
        event.stopPropagation();
        const at = segs[boundary.index]?.start;
        if (at !== undefined) onSegmentsChange(joinVideoSegmentsAt(segs, at), true);
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      const step =
        (event.key === "ArrowRight" ? 1 : -1) *
        (event.shiftKey ? HANDLE_SHIFT_NUDGE_SEC : HANDLE_NUDGE_SEC);
      const currentPos =
        boundary.kind === "split"
          ? segs[boundary.index]?.start
          : boundary.side === "start"
            ? segs[boundary.index]?.start
            : segs[boundary.index]?.end;
      if (currentPos === undefined) return;
      const moved = moveVideoSegmentBoundary(segs, boundary, roundTime(currentPos + step), {
        snapSec: 0,
        minSpanSec: MIN_RANGE_SEC,
        closeOnSnap: true
      });
      if (moved === null) return;
      onSegmentsChange(moved.segments, true);
      onSeek?.(moved.at);
      if (viewportRef.current.zoom > 1 + 1e-6) {
        updateViewport(
          revealTimeInViewport(viewportRef.current, durationSec, moved.at, {
            marginRatio: 0.08,
            landRatio: 0.5
          })
        );
      }
    };

  // Overview minimap pointer scrub / lens drag (when zoomed).
  const onOverviewPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || !isZoomed) return;
    const ov = overviewRef.current;
    if (ov === null) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      ov.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
    const rect = ov.getBoundingClientRect();
    const clickSec =
      rect.width > 0 ? Math.min(durationSec, Math.max(0, ((e.clientX - rect.left) / rect.width) * durationSec)) : 0;
    const vp = viewportRef.current;
    const span = vp.endSec - vp.startSec;
    const insideLens = clickSec >= vp.startSec && clickSec <= vp.endSec;
    const grabOffsetSec = insideLens ? clickSec - vp.startSec : span / 2;
    overviewDragRef.current = { pointerId: e.pointerId, grabOffsetSec };
    if (!insideLens) {
      updateViewport(clampTimelineViewport(durationSec, vp.zoom, clickSec - grabOffsetSec));
    }
  };

  const onOverviewPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = overviewDragRef.current;
    const ov = overviewRef.current;
    if (d === null || d.pointerId !== e.pointerId || ov === null) return;
    const rect = ov.getBoundingClientRect();
    const sec =
      rect.width > 0 ? Math.min(durationSec, Math.max(0, ((e.clientX - rect.left) / rect.width) * durationSec)) : 0;
    updateViewport(clampTimelineViewport(durationSec, viewportRef.current.zoom, sec - d.grabOffsetSec));
  };

  const onOverviewPointerUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = overviewDragRef.current;
    if (d === null || d.pointerId !== e.pointerId) return;
    overviewDragRef.current = null;
    try {
      overviewRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
  };

  // Playhead placement runs OFF the render path — see `playhead.ts`.
  const placedRef = useRef<{
    el: HTMLElement;
    devicePx: number;
    scale: number;
    hidden: boolean;
  } | null>(null);
  const overviewPlacedRef = useRef<{
    el: HTMLElement;
    devicePx: number;
    scale: number;
  } | null>(null);
  const cutMarkRef = useRef(cutMarkSec);
  cutMarkRef.current = cutMarkSec;
  const playingRef = useRef(playing);
  playingRef.current = playing;

  const placePlayhead = useCallback(
    (sec: number): void => {
      const el = playheadRef.current;
      const vp = viewportRef.current;
      const zoomed = !compact && vp.zoom > 1 + 1e-6;
      const xCss = zoomed
        ? secToViewPx(sec, vp.startSec, vp.endSec, width)
        : secToPx(sec, durationSec, width);

      if (el !== null) {
        const scale = window.devicePixelRatio || 1;
        const devicePx = Math.round(xCss * scale);
        const hidden = zoomed && (xCss < -2 || xCss > width + 2);
        const placed = placedRef.current;
        if (
          placed === null ||
          placed.el !== el ||
          placed.scale !== scale ||
          placed.devicePx !== devicePx ||
          placed.hidden !== hidden
        ) {
          placedRef.current = { el, devicePx, scale, hidden };
          el.style.transform = `translateX(${devicePx / scale}px)`;
          el.style.visibility = hidden ? "hidden" : "";
        }
      }

      // Live playhead tick on the overview minimap — cached device-pixel
      // `translateX` (same off-layout path as `.vtl__playhead`) so zoomed
      // playback never triggers per-frame `style.left` layout invalidation.
      const ovHead = overviewHeadRef.current;
      if (ovHead !== null && durationSec > 0) {
        const ovWidth = overviewRef.current?.clientWidth || width;
        if (ovWidth > 0) {
          const scale = window.devicePixelRatio || 1;
          const devicePx = Math.round(secToPx(sec, durationSec, ovWidth) * scale);
          const placed = overviewPlacedRef.current;
          if (
            placed === null ||
            placed.el !== ovHead ||
            placed.scale !== scale ||
            placed.devicePx !== devicePx
          ) {
            overviewPlacedRef.current = { el: ovHead, devicePx, scale };
            ovHead.style.transform = `translateX(${devicePx / scale}px)`;
          }
        }
      }

      // Live pending cut-mark highlight from `cutMarkSec` to playhead.
      const markEl = markSpanRef.current;
      const mark = cutMarkRef.current;
      if (markEl !== null && mark !== null && width > 0) {
        const lo = Math.min(mark, sec);
        const hi = Math.max(mark, sec);
        const x0 = Math.max(0, Math.min(width, toX(lo)));
        const x1 = Math.max(0, Math.min(width, toX(hi)));
        markEl.style.left = `${x0}px`;
        markEl.style.width = `${Math.max(0, x1 - x0)}px`;
      }

      // Auto-follow during continuous playback when zoomed.
      if (zoomed && playingRef.current && dragRef.current === null && overviewDragRef.current === null) {
        const revealed = revealTimeInViewport(vp, durationSec, sec, {
          marginRatio: 0.06,
          landRatio: 0.2
        });
        if (revealed !== vp) updateViewport(revealed);
      }
    },
    [compact, durationSec, toX, updateViewport, width]
  );

  const ariaTenthRef = useRef<number | null>(null);
  const publishAria = useCallback((sec: number): void => {
    const el = stripRef.current;
    if (el === null) return;
    const tenth = Math.floor(sec * 10);
    if (ariaTenthRef.current === tenth) return;
    ariaTenthRef.current = tenth;
    el.setAttribute("aria-valuenow", String(sec));
    el.setAttribute("aria-valuetext", formatTimecode(sec));
  }, []);

  useEffect(() => {
    if (playhead === undefined) return;
    return playhead.subscribe((sec) => {
      placePlayhead(sec);
      publishAria(sec);
    });
  }, [placePlayhead, playhead, publishAria]);

  useLayoutEffect(() => {
    placePlayhead(playhead?.get() ?? currentTime);
  });

  const inX = toX(range.start);
  const outX = toX(range.end);
  const leftScrimW = Math.max(0, Math.min(width, inX));
  const rightScrimLeft = Math.max(0, Math.min(width, outX));
  const exportSpans = useMemo(() => videoExportSpans(segs), [segs]);
  const hasCuts = exportSpans.length > 1;
  const full = isFullRange(range, durationSec);
  const pristine = segs.length === 1 && isFullClipEdit(segs, durationSec);
  const splitCount = segs.length - exportSpans.length;
  const keptSec = useMemo(() => videoKeptDurationSec(segs), [segs]);
  const ticks = useMemo(
    () =>
      compact
        ? []
        : isZoomed
          ? tickMarksInRange(viewStart, viewEnd, width)
          : tickMarks(durationSec, width),
    [compact, durationSec, isZoomed, viewEnd, viewStart, width]
  );

  const filmH = compact ? 40 : 56;
  const cameraH = !compact && props.cameraLane !== undefined ? CAMERA_LANE_H : 0;
  const waveH = compact ? 0 : 24;
  const showActivity = !compact && activity !== undefined;
  const actH = showActivity ? ACTIVITY_H : 0;
  const actPaths = useMemo(
    () =>
      activity === null || activity === undefined || compact
        ? null
        : activityPaths(activity, viewStart, viewEnd, width, ACTIVITY_H),
    [activity, compact, viewEnd, viewStart, width]
  );

  const idle = useMemo(() => {
    if (!editable || activity === null || activity === undefined) return null;
    const cuts = videoStillCuts(activity, {
      minStillSec: IDLE_MIN_SEC,
      paddingSec: IDLE_PAD_SEC,
      durationSec
    });
    if (cuts.length === 0) return null;
    const next = cutVideoSegments(segs, cuts, durationSec);
    const savedSec = keptSec - videoKeptDurationSec(next);
    if (videoSegmentsEqual(next, segs) || savedSec < MIN_RANGE_SEC) return null;
    return { next, savedSec, removed: subtractVideoSpans(segs, next, durationSec) };
  }, [activity, durationSec, editable, keptSec, segs]);
  useEffect(() => {
    if (idle === null) setIdlePreview(false);
  }, [idle]);

  const dragging = drag !== null;
  const cutDragBounds =
    drag?.mode.kind === "cutRange"
      ? {
          start: Math.min(drag.mode.anchorSec, roundTime(drag.sec)),
          end: Math.max(drag.mode.anchorSec, roundTime(drag.sec))
        }
      : null;
  const tooltipSec =
    drag === null
      ? null
      : cutDragBounds !== null
        ? (cutDragBounds.start + cutDragBounds.end) / 2
        : drag.sec;
  const tooltipText =
    drag === null
      ? null
      : cutDragBounds !== null
        ? `CUT ${formatTimecode(cutDragBounds.start)} – ${formatTimecode(cutDragBounds.end)} · ${formatSpan(cutDragBounds.end - cutDragBounds.start)}`
        : formatTimecode(drag.sec);
  const tooltipX = tooltipSec === null ? 0 : toX(tooltipSec);
  const tipHalf = tipWidth / 2;
  const tooltipLeft =
    stripBorderLeft + Math.min(Math.max(tooltipX, tipHalf), Math.max(tipHalf, width - tipHalf));

  useLayoutEffect(() => {
    const el = tipRef.current;
    setTipWidth(el === null ? 0 : el.offsetWidth);
  }, [tooltipText]);

  const resetRange = (): void => {
    if (onSegmentsChange !== undefined) onSegmentsChange([fullRange(durationSec)], true);
    else onRangeChange(fullRange(durationSec), true);
  };

  const togglePiece = (piece: VideoPiece): void => {
    if (onSegmentsChange === undefined) return;
    onSegmentsChange(toggleVideoPiece(segs, durationSec, piece), true);
    setHoverPiece(null);
  };

  const footLabel = hasCuts
    ? `${exportSpans.length} PARTS · ${formatSpan(keptSec)} OF ${formatTimecode(durationSec)}`
    : `${full ? `FULL CLIP · ${formatTimecode(durationSec)}` : trimLabel(range)}${
        splitCount > 0 ? ` · ${splitCount} SPLIT${splitCount === 1 ? "" : "S"}` : ""
      }`;

  const chip = (() => {
    if (!editable || drag !== null || hoverPiece === null) return null;
    const piece = hoverPiece;
    if (piece.kind === "kept" && segs.length < 2) return null;
    if (piece.kind === "cut" && piece.where !== "inner") return null;
    const x0 = Math.max(0, toX(piece.start));
    const x1 = Math.min(width, toX(piece.end));
    if (x1 - x0 < CHIP_MIN_PX) return null;
    return { piece, x: (x0 + x1) / 2 };
  })();

  const zoomBy = (direction: -1 | 1): void => {
    const anchor = playhead?.get() ?? currentTime;
    const nextZoom = nextTimelineZoom(viewport.zoom, direction, maxZoom);
    updateViewport(zoomTimelineViewport(viewport, durationSec, nextZoom, anchor));
  };

  const resetZoom = (): void => {
    updateViewport(clampTimelineViewport(durationSec, 1, 0));
  };

  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelDragRef.current();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [dragging]);

  useEffect(() => {
    return () => {
      dragRef.current = null;
      overviewDragRef.current = null;
      if (interactingRef.current) {
        interactingRef.current = false;
        interactingCbRef.current?.(false);
      }
    };
  }, []);

  const filmStyle: CSSProperties = isZoomed
    ? {
        width: `${(durationSec / viewSpan) * 100}%`,
        transform: `translateX(${-(viewStart / durationSec) * 100}%)`
      }
    : {};

  const canZoomIn = nextTimelineZoom(viewport.zoom, 1, maxZoom) > viewport.zoom + 1e-6;
  const showZoomControls =
    !compact && (isZoomed || nextTimelineZoom(1, 1, maxZoom) > 1 + 1e-6);
  const shiftKeyLabel =
    acceleratorToDisplayKeys("Shift", rendererShortcutPlatform())[0] ?? "Shift";

  return (
    <div
      className={`vtl${compact ? " vtl--compact" : ""}${dragging ? " is-dragging" : ""}${isZoomed ? " is-zoomed" : ""}`}
      data-testid={compact ? "video-timeline-compact" : "video-timeline"}
      onClick={(event) => event.stopPropagation()}
    >
      {!compact && (
        <div className="vtl__ticks" aria-hidden="true">
          {ticks.map((t) => {
            const left = toX(t.sec);
            const atEnd = width > 0 && left > width - 38;
            return (
              <span
                key={t.sec}
                className={`vtl__tick${t.major ? " is-major" : ""}${atEnd ? " is-end" : ""}`}
                style={{ left: `${left}px` }}
              >
                {t.label !== null && <i>{t.label}</i>}
              </span>
            );
          })}
        </div>
      )}

      <div className="vtl__strip-wrap">
        <div
          ref={stripRef}
          className="vtl__strip"
          style={{ height: `${filmH + cameraH + actH + waveH}px` }}
          onPointerDown={beginDrag({ kind: "scrub" })}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setHoverPiece(null)}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={onLostPointerCapture}
          role="slider"
          aria-label={props.label ?? "Video timeline"}
          aria-valuemin={0}
          aria-valuemax={durationSec}
          aria-valuenow={currentTime}
          aria-valuetext={formatTimecode(currentTime)}
          tabIndex={-1}
        >
          {/* Filmstrip lane */}
          <div className="vtl__film" style={{ height: `${filmH}px` }} aria-hidden="true">
            <div
              className="vtl__film-track"
              style={
                {
                  ...filmStyle,
                  "--vtl-cells": frames?.frameCount ?? 24
                } as CSSProperties
              }
            >
              {frames !== null ? (
                <img
                  className="vtl__film-img"
                  src={frames.url}
                  alt=""
                  draggable={false}
                  decoding="async"
                />
              ) : (
                <div className="vtl__film-empty" />
              )}
            </div>
          </div>

          {cameraH > 0 && props.cameraLane !== undefined && (
            <CameraLane
              lane={props.cameraLane}
              durationSec={durationSec}
              width={width}
              viewStartSec={viewStart}
              viewEndSec={viewEnd}
            />
          )}

          {/* Activity lane */}
          {showActivity && (
            <div
              className={`vtl__act${actPaths === null ? " is-loading" : ""}`}
              style={{ height: `${actH}px` }}
              aria-hidden="true"
              data-tip="Screen activity"
              data-tip-detail={`Taller bars: more of the screen changed\nShort bars: the cursor moved or someone typed\nHatched: nothing moved and nobody spoke for ${IDLE_MIN_SEC} s or more`}
              data-testid="video-timeline-activity"
            >
              {actPaths !== null && width > 0 && (
                <svg
                  className="vtl__act-svg"
                  width={width}
                  height={ACTIVITY_H}
                  viewBox={`0 0 ${width} ${ACTIVITY_H}`}
                  preserveAspectRatio="none"
                >
                  <defs>
                    <pattern
                      id="vtl-idle-hatch"
                      width="5"
                      height="5"
                      patternUnits="userSpaceOnUse"
                      patternTransform="rotate(45)"
                    >
                      <rect className="vtl__act-hatch-bg" width="5" height="5" />
                      <line className="vtl__act-hatch-line" x1="0" y1="0" x2="0" y2="5" />
                    </pattern>
                  </defs>
                  {actPaths.idle !== "" && <path className="vtl__act-idle" d={actPaths.idle} />}
                  {actPaths.levels[1] !== "" && <path className="vtl__act-l1" d={actPaths.levels[1]} />}
                  {actPaths.levels[2] !== "" && <path className="vtl__act-l2" d={actPaths.levels[2]} />}
                  {actPaths.levels[3] !== "" && <path className="vtl__act-l3" d={actPaths.levels[3]} />}
                </svg>
              )}
            </div>
          )}

          {/* Waveform lane — viewport-rendered at full resolution at any zoom */}
          {!compact && (
            <div className="vtl__wave" style={{ height: `${waveH}px` }} aria-hidden="true">
              {audioBlob instanceof Blob ? (
                <ZoomableWaveform
                  audioBlob={audioBlob}
                  widthPx={width}
                  heightPx={waveH}
                  viewStartSec={viewStart}
                  viewEndSec={viewEnd}
                />
              ) : (
                <div className={`vtl__wave-empty${audioBlob === undefined ? " is-loading" : ""}`} />
              )}
            </div>
          )}

          {/* Dimming scrim outside the outer trim range */}
          <div className="vtl__scrim is-left" style={{ width: `${leftScrimW}px` }} aria-hidden="true" />
          <div
            className="vtl__scrim is-right"
            style={{ left: `${rightScrimLeft}px`, right: 0 }}
            aria-hidden="true"
          />

          {/* Interior cuts intersecting the visible window */}
          {pieces.map((piece) => {
            if (piece.kind !== "cut" || piece.where !== "inner") return null;
            if (isZoomed && (piece.end < viewStart || piece.start > viewEnd)) return null;
            const x0 = toX(piece.start);
            const x1 = toX(piece.end);
            return (
              <div
                key={`cut-${piece.start}`}
                className="vtl__scrim is-cut"
                style={{ left: `${x0}px`, width: `${x1 - x0}px` }}
                aria-hidden="true"
                data-testid="video-timeline-cut"
              />
            );
          })}

          {/* Shift-drag live cut range selection */}
          {cutDragBounds !== null && cutDragBounds.end > cutDragBounds.start && (
            <div
              className="vtl__cut-selection"
              style={{
                left: `${Math.max(0, toX(cutDragBounds.start))}px`,
                width: `${Math.max(0, Math.min(width, toX(cutDragBounds.end)) - Math.max(0, toX(cutDragBounds.start)))}px`
              }}
              aria-hidden="true"
              data-testid="video-timeline-cut-selection"
            />
          )}

          {/* Pending keyboard cut-mark pin + live band to playhead */}
          {cutMarkSec !== null && (
            <>
              <div
                ref={markSpanRef}
                className="vtl__cut-selection is-mark"
                aria-hidden="true"
                data-testid="video-timeline-cut-mark-span"
              />
              {(!isZoomed || (cutMarkSec >= viewStart && cutMarkSec <= viewEnd)) && (
                <div
                  className="vtl__cut-mark"
                  style={{ left: `${toX(cutMarkSec)}px` }}
                  aria-hidden="true"
                  data-testid="video-timeline-cut-mark"
                />
              )}
            </>
          )}

          {/* Pending speech-to-text filler cut proposals intersecting the visible window */}
          {!compact &&
            props.fillerSuggestions?.map((item) => {
              if (item.status !== "pending") return null;
              if (isZoomed && (item.endSec < viewStart || item.startSec > viewEnd)) return null;
              const x0 = Math.max(0, toX(item.startSec));
              const x1 = Math.min(width > 0 ? width : toX(item.endSec), toX(item.endSec));
              const w = Math.max(4, x1 - x0);
              const isActive = item.id === props.activeFillerId;
              return (
                <button
                  key={`filler-${item.id}`}
                  type="button"
                  className={`vtl__filler-band${isActive ? " is-active" : ""}`}
                  style={{ left: `${x0}px`, width: `${w}px` }}
                  data-tip={`Suggested cut: “${item.text}”`}
                  data-tip-detail={`${formatTimecode(item.startSec)} – ${formatTimecode(item.endSec)}\nClick to inspect in Filler Suggestions`}
                  aria-label={`Suggested filler cut ${item.text} at ${formatTimecode(item.startSec)}`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onSelectFiller?.(item.id);
                  }}
                  data-testid={`video-timeline-filler-${item.id}`}
                />
              );
            })}

          {/* What `Cut idle` would remove, while its chip is hovered. */}
          {idlePreview &&
            idle !== null &&
            idle.removed.map((span) => {
              if (isZoomed && (span.end < viewStart || span.start > viewEnd)) return null;
              const x0 = toX(span.start);
              const x1 = toX(span.end);
              return (
                <div
                  key={`idle-${span.start}`}
                  className="vtl__idle-preview"
                  style={{ left: `${x0}px`, width: `${x1 - x0}px` }}
                  aria-hidden="true"
                  data-testid="video-timeline-idle-preview"
                />
              );
            })}

          {/* Splits and interior cut edges intersecting the visible window */}
          {editable &&
            segs.map((seg, i) => {
              if (i === 0) return null;
              const prev = segs[i - 1]!;
              if (prev.end === seg.start) {
                const x = toX(seg.start);
                const draggingSplit = drag?.mode.kind === "split" && drag.mode.index === i;
                if (isZoomed && width > 0 && !draggingSplit && (x < 0 || x > width)) return null;
                return (
                  <button
                    key={`split-${i}`}
                    type="button"
                    className={`vtl__split${draggingSplit ? " is-active" : ""}`}
                    style={{ left: `${x}px` }}
                    data-tip="Split"
                    data-tip-detail={"Drag or ←/→ to move\nDouble-click or Delete to remove"}
                    aria-label={`Split at ${formatTimecode(seg.start)}`}
                    onPointerDown={beginDrag({ kind: "split", index: i })}
                    onKeyDown={onBoundaryKeyDown({ kind: "split", index: i })}
                    onDoubleClick={() =>
                      onSegmentsChange?.(joinVideoSegmentsAt(segs, seg.start), true)
                    }
                    data-testid="video-timeline-split"
                  />
                );
              }
              const outEdgeX = toX(prev.end);
              const inEdgeX = toX(seg.start);
              const draggingEnd =
                drag?.mode.kind === "edge" && drag.mode.index === i - 1 && drag.mode.side === "end";
              const draggingStart =
                drag?.mode.kind === "edge" && drag.mode.index === i && drag.mode.side === "start";
              // Cull each interior handle individually against `[0, width]` so
              // off-screen clipped buttons never remain in keyboard Tab order.
              const showEnd =
                !isZoomed ||
                width <= 0 ||
                draggingEnd ||
                (outEdgeX > 0 && outEdgeX - EDGE_W < width);
              const showStart =
                !isZoomed ||
                width <= 0 ||
                draggingStart ||
                (inEdgeX + EDGE_W > 0 && inEdgeX < width);
              if (!showEnd && !showStart) return null;
              const out: ReactElement[] = [];
              if (showEnd) {
                out.push(
                  <button
                    key={`edge-end-${i - 1}`}
                    type="button"
                    className={`vtl__handle is-out is-edge${draggingEnd ? " is-active" : ""}`}
                    style={{ left: `${outEdgeX - EDGE_W}px` }}
                    data-tip="Cut starts here"
                    data-tip-detail={"Drag or ←/→ to adjust\nDrag onto the other edge to undo the cut"}
                    aria-label={`Cut from ${formatTimecode(prev.end)}`}
                    onPointerDown={beginDrag({ kind: "edge", index: i - 1, side: "end" })}
                    onKeyDown={onBoundaryKeyDown({ kind: "edge", index: i - 1, side: "end" })}
                    data-testid="video-timeline-cut-in"
                  />
                );
              }
              if (showStart) {
                out.push(
                  <button
                    key={`edge-start-${i}`}
                    type="button"
                    className={`vtl__handle is-in is-edge${draggingStart ? " is-active" : ""}`}
                    style={{ left: `${inEdgeX}px` }}
                    data-tip="Cut ends here"
                    data-tip-detail={"Drag or ←/→ to adjust\nDrag onto the other edge to undo the cut"}
                    aria-label={`Cut to ${formatTimecode(seg.start)}`}
                    onPointerDown={beginDrag({ kind: "edge", index: i, side: "start" })}
                    onKeyDown={onBoundaryKeyDown({ kind: "edge", index: i, side: "start" })}
                    data-testid="video-timeline-cut-out"
                  />
                );
              }
              return out;
            })}

          {/* Outer in / out handles */}
          {(!isZoomed ||
            width <= 0 ||
            drag?.mode.kind === "in" ||
            (inX + HANDLE_W > 0 && inX < width)) && (
            <button
              type="button"
              className={`vtl__handle is-in${drag?.mode.kind === "in" ? " is-active" : ""}`}
              style={{ left: `${inX}px` }}
              data-tip="Trim in"
              data-tip-keys="I"
              data-tip-detail="Drag, or press I at the playhead"
              aria-label={`Trim in ${formatTimecode(range.start)}`}
              onPointerDown={beginDrag({ kind: "in" })}
              data-testid="video-timeline-in"
            />
          )}
          {(!isZoomed ||
            width <= 0 ||
            drag?.mode.kind === "out" ||
            (outX > 0 && outX - HANDLE_W < width)) && (
            <button
              type="button"
              className={`vtl__handle is-out${drag?.mode.kind === "out" ? " is-active" : ""}`}
              style={{ left: `${outX - HANDLE_W}px` }}
              data-tip="Trim out"
              data-tip-keys="O"
              data-tip-detail="Drag, or press O at the playhead"
              aria-label={`Trim out ${formatTimecode(range.end)}`}
              onPointerDown={beginDrag({ kind: "out" })}
              data-testid="video-timeline-out"
            />
          )}

          {/* Cut / Keep chip for the part under the pointer */}
          {chip !== null && (
            <button
              type="button"
              className={`vtl__piece-chip${chip.piece.kind === "cut" ? " is-restore" : ""}`}
              style={{ left: `${Math.min(Math.max(chip.x, 24), Math.max(24, width - 24))}px` }}
              title={
                chip.piece.kind === "cut"
                  ? "Keep this part again (X at the playhead)"
                  : "Cut this part (X at the playhead)"
              }
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
              }}
              onClick={() => togglePiece(chip.piece)}
              data-testid="video-timeline-piece-chip"
            >
              {chip.piece.kind === "cut" ? "Keep" : "Cut"}
            </button>
          )}

          {/* Playhead */}
          {!compact && (
            <div
              ref={playheadRef}
              className="vtl__playhead"
              aria-hidden="true"
              data-testid="video-timeline-playhead"
            />
          )}
        </div>

        {/* Timecode / range tooltip while dragging */}
        {tooltipText !== null && (
          <div
            ref={tipRef}
            className="vtl__tip"
            style={{ left: `${tooltipLeft}px` }}
            aria-hidden="true"
            data-testid="video-timeline-tip"
          >
            {tooltipText}
          </div>
        )}
      </div>

      {/* Overview minimap — appears only when zoomed so the user always
          sees where they sit in a long recording and where all cuts lie. */}
      {isZoomed && (
        <div
          ref={overviewRef}
          className="vtl__overview"
          onPointerDown={onOverviewPointerDown}
          onPointerMove={onOverviewPointerMove}
          onPointerUp={onOverviewPointerUp}
          onPointerCancel={onOverviewPointerUp}
          aria-hidden="true"
          data-testid="video-timeline-overview"
        >
          {pieces.map((piece) =>
            piece.kind === "cut" && piece.where === "inner" && durationSec > 0 ? (
              <span
                key={`ov-cut-${piece.start}`}
                className="vtl__overview-cut"
                style={{
                  left: `${(piece.start / durationSec) * 100}%`,
                  width: `${Math.max(0.3, ((piece.end - piece.start) / durationSec) * 100)}%`
                }}
              />
            ) : null
          )}
          {props.fillerSuggestions?.map((item) =>
            item.status === "pending" && durationSec > 0 ? (
              <span
                key={`ov-filler-${item.id}`}
                className={`vtl__overview-filler${item.id === props.activeFillerId ? " is-active" : ""}`}
                style={{
                  left: `${(item.startSec / durationSec) * 100}%`,
                  width: `${Math.max(0.35, ((item.endSec - item.startSec) / durationSec) * 100)}%`
                }}
              />
            ) : null
          )}
          <div
            className="vtl__overview-lens"
            style={{
              left: `${durationSec > 0 ? (viewStart / durationSec) * 100 : 0}%`,
              width: `${durationSec > 0 ? (viewSpan / durationSec) * 100 : 100}%`
            }}
            data-testid="video-timeline-overview-lens"
          />
          <div ref={overviewHeadRef} className="vtl__overview-head" />
        </div>
      )}

      <div className="vtl__foot">
        <span className="vtl__trim-label" data-testid="video-timeline-trim-label">
          {footLabel}
        </span>
        <span className="vtl__foot-line" />
        {editable && segs.length === 1 && cutMarkSec === null && (
          <span className="vtl__hint" data-testid="video-timeline-hint">
            C mark cut · {shiftKeyLabel}-drag cut · S split
          </span>
        )}
        {editable && cutMarkSec !== null && (
          <span className="vtl__hint is-accent" data-testid="video-timeline-cut-mark-hint">
            CUT FROM {formatTimecode(cutMarkSec)} · C TO CUT · ESC CANCEL
          </span>
        )}
        {showZoomControls && (
          <div className="vtl__zoom" role="group" aria-label="Timeline zoom" data-testid="video-timeline-zoom">
            <button
              type="button"
              className="vtl__zoom-btn"
              onMouseDown={keepFocus}
              onClick={() => zoomBy(-1)}
              disabled={!isZoomed}
              data-tip="Zoom out timeline"
              data-tip-keys="-"
              aria-label="Zoom out timeline"
              data-testid="video-timeline-zoom-out"
            >
              −
            </button>
            <button
              type="button"
              className={`vtl__zoom-readout${isZoomed ? " is-active" : ""}`}
              onMouseDown={keepFocus}
              onClick={resetZoom}
              disabled={!isZoomed}
              data-tip="Reset timeline zoom to fit"
              data-tip-keys="0"
              aria-label={`Timeline zoom ${formatZoomLabel(viewport.zoom)}`}
              data-testid="video-timeline-zoom-reset"
            >
              {formatZoomLabel(viewport.zoom)}
            </button>
            <button
              type="button"
              className="vtl__zoom-btn"
              onMouseDown={keepFocus}
              onClick={() => zoomBy(1)}
              disabled={!canZoomIn}
              data-tip="Zoom in timeline"
              data-tip-keys="+"
              aria-label="Zoom in timeline"
              data-testid="video-timeline-zoom-in"
            >
              +
            </button>
          </div>
        )}
        {idle !== null && (
          <button
            type="button"
            className="vtl__chip is-accent"
            onClick={() => {
              onSegmentsChange?.(idle.next, true);
              setIdlePreview(false);
            }}
            onPointerEnter={() => setIdlePreview(true)}
            onPointerLeave={() => setIdlePreview(false)}
            onFocus={() => setIdlePreview(true)}
            onBlur={() => setIdlePreview(false)}
            title={`Cut every stretch where nothing on screen changed and nobody spoke for ${IDLE_MIN_SEC} s or more, keeping ${IDLE_PAD_SEC} s either side`}
            data-testid="video-timeline-cut-idle"
          >
            Cut idle −{formatSpan(idle.savedSec, 0)}
          </button>
        )}
        <button
          type="button"
          className="vtl__chip"
          onClick={resetRange}
          disabled={pristine}
          title={
            editable
              ? "Reset to the whole recording — removes the trim, splits and cuts"
              : "Reset trim to the whole recording"
          }
          data-testid="video-timeline-full-clip"
        >
          Full clip
        </button>
      </div>
    </div>
  );
}
