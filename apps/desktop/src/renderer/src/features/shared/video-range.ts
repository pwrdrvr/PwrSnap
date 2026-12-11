// Pure trim-range + timecode helpers shared by the Library video stage
// (transport + timeline), the DetailRail export eyebrow, and the
// float-over mini-trim. No React, no DOM — unit-tested in isolation.
//
// Conventions:
//   • All times are seconds (float), matching `VideoRange` /
//     `VideoCaptureMetadata.durationSec` in @pwrsnap/shared.
//   • Persisted ranges are rounded to milliseconds (`roundTime`) so the
//     SQLite export-cache key (exact float equality on start/end) stays
//     stable across drag → persist → read-back → export.
//   • Timecodes render `m:ss.d` (tenths) for the transport and
//     `m:ss` for the compact export eyebrow.

import { videoExportSpans, videoKeptDurationSec, type VideoRange } from "@pwrsnap/shared";

/** Smallest range the handles allow, in seconds. Below this an export
 *  would be a single frame and the handles overlap visually. */
export const MIN_RANGE_SEC = 0.1;

/** Frame-step fallback when the source fps is unknown (metadata does
 *  not carry fps today). 30 fps is the ScreenCaptureKit default. */
export const DEFAULT_FRAME_STEP_SEC = 1 / 30;

/** Tolerance for "is this range effectively the whole clip". */
export const FULL_RANGE_EPS_SEC = 0.05;

export function roundTime(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

export function clampTime(sec: number, durationSec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.min(Math.max(sec, 0), Math.max(durationSec, 0));
}

/** Clamp a range into `[0, duration]` and enforce `end - start >=
 *  MIN_RANGE_SEC` (when the clip is long enough to allow it). Never
 *  swaps start/end — a moving `in` handle stops at `out - MIN`. */
export function clampRange(range: VideoRange, durationSec: number): VideoRange {
  const d = Math.max(durationSec, 0);
  const minGap = Math.min(MIN_RANGE_SEC, d);
  let start = clampTime(range.start, d);
  let end = clampTime(range.end, d);
  if (end < start) end = start;
  if (end - start < minGap) {
    // Prefer pushing end out; if there's no room, pull start in.
    if (start + minGap <= d) end = start + minGap;
    else {
      end = d;
      start = Math.max(0, d - minGap);
    }
  }
  return { start: roundTime(start), end: roundTime(end) };
}

export function isFullRange(range: VideoRange, durationSec: number): boolean {
  return range.start <= FULL_RANGE_EPS_SEC && range.end >= durationSec - FULL_RANGE_EPS_SEC;
}

/** The whole clip. `end` is the exact duration (not rounded) so a
 *  reset writes the same key the recorder seeded and any earlier
 *  full-clip export stays a cache hit. */
export function fullRange(durationSec: number): VideoRange {
  return { start: 0, end: Math.max(durationSec, 0) };
}

/** True when a range is already in bounds with a valid gap — such a
 *  range is adopted verbatim (no rounding) so a persisted value keeps
 *  its exact float identity for the export-cache key. */
export function isValidRange(range: VideoRange, durationSec: number): boolean {
  const d = Math.max(durationSec, 0);
  return (
    Number.isFinite(range.start) &&
    Number.isFinite(range.end) &&
    range.start >= 0 &&
    range.end <= d &&
    range.end - range.start >= Math.min(MIN_RANGE_SEC, d)
  );
}

export function rangeDuration(range: VideoRange): number {
  return Math.max(0, range.end - range.start);
}

/** `m:ss.d` — `0:03.4`, `1:02.0`, `12:00.5`. Tenths are floored so
 *  a playhead at 3.49 s reads `0:03.4`, never a value ahead of time. */
export function formatTimecode(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const tenths = Math.floor(s * 10 + 1e-6);
  const minutes = Math.floor(tenths / 600);
  const rem = tenths - minutes * 600;
  const whole = Math.floor(rem / 10);
  const tenth = rem - whole * 10;
  return `${minutes}:${String(whole).padStart(2, "0")}.${tenth}`;
}

/** `m:ss` — used in the compact export eyebrow (`EXPORT · 0:03–0:11`).
 *  Rounds to the nearest second. */
export function formatTimecodeShort(sec: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  const minutes = Math.floor(s / 60);
  const whole = s - minutes * 60;
  return `${minutes}:${String(whole).padStart(2, "0")}`;
}

/** Span label — `7.8 s` when fractional, `8 s` when whole. */
export function formatSpan(sec: number, decimals: 0 | 1 = 1): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  if (decimals === 0) return `${Math.round(s)} s`;
  const tenths = Math.round(s * 10) / 10;
  return Number.isInteger(tenths) ? `${tenths} s` : `${tenths.toFixed(1)} s`;
}

/** `TRIM 0:03.4 – 0:11.2 · 7.8 s` (eyebrow under the timeline). */
export function trimLabel(range: VideoRange): string {
  return `TRIM ${formatTimecode(range.start)} – ${formatTimecode(range.end)} · ${formatSpan(
    rangeDuration(range)
  )}`;
}

/** Range half of the export eyebrow — `0:03–0:11 (8 s)`, or
 *  `3 parts (9 s)` when the edit has cuts — or `null` for the full
 *  clip. Rendered in a non-uppercased mono span next to the `EXPORT`
 *  word so the `s` unit keeps its case. */
export function exportRangeLabel(
  range: VideoRange | null,
  durationSec: number,
  segments?: readonly VideoRange[] | null | undefined
): string | null {
  if (segments !== null && segments !== undefined) {
    const parts = videoExportSpans(segments).length;
    if (parts > 1) return `${parts} parts (${formatSpan(videoKeptDurationSec(segments), 0)})`;
  }
  if (range === null || isFullRange(range, durationSec)) return null;
  return `${formatTimecodeShort(range.start)}–${formatTimecodeShort(range.end)} (${formatSpan(
    rangeDuration(range),
    0
  )})`;
}

/** Full export eyebrow text: `EXPORT` for the full clip, otherwise
 *  `EXPORT · 0:03–0:11 (8 s)`. */
export function exportEyebrowLabel(
  range: VideoRange | null,
  durationSec: number,
  segments?: readonly VideoRange[] | null | undefined
): string {
  const rangeLabel = exportRangeLabel(range, durationSec, segments);
  return rangeLabel === null ? "EXPORT" : `EXPORT · ${rangeLabel}`;
}

export function secToPx(sec: number, durationSec: number, widthPx: number): number {
  if (durationSec <= 0 || widthPx <= 0) return 0;
  return (clampTime(sec, durationSec) / durationSec) * widthPx;
}

export function pxToSec(px: number, durationSec: number, widthPx: number): number {
  if (durationSec <= 0 || widthPx <= 0) return 0;
  return clampTime((px / widthPx) * durationSec, durationSec);
}

/** Visible window of a zoomable timeline strip, in source seconds. */
export type TimelineViewport = {
  zoom: number;
  startSec: number;
  endSec: number;
};

/** Maximum timeline density (CSS px per source second). Keeps short
 *  clips from over-zooming while letting 5-minute recordings zoom to
 *  ~32× (where a 0.4 s speech filler is ~45 px wide). */
export const TIMELINE_MAX_PX_PER_SEC = 120;

export const TIMELINE_ZOOM_STEPS: readonly number[] = [1, 2, 4, 8, 16, 32, 64];

/** Highest useful zoom multiplier for a clip of `durationSec` on a
 *  strip of `widthPx`. Returns `1` when Fit is already at or above
 *  `TIMELINE_MAX_PX_PER_SEC`. */
export function maxTimelineZoom(durationSec: number, widthPx: number): number {
  if (!(durationSec > 0) || !(widthPx > 0)) return 1;
  const raw = (durationSec * TIMELINE_MAX_PX_PER_SEC) / widthPx;
  return Math.max(1, Math.min(64, raw));
}

/** Next discrete zoom step up (`1`) or down (`-1`), bounded by `[1, maxZoom]`. */
export function nextTimelineZoom(currentZoom: number, direction: -1 | 1, maxZoom: number): number {
  const cap = Math.max(1, maxZoom);
  const cur = Math.min(Math.max(1, currentZoom), cap);
  if (direction === 1) {
    for (const step of TIMELINE_ZOOM_STEPS) {
      if (step > cur + 1e-6 && step <= cap + 1e-6) return step;
    }
    return cap > cur + 0.25 ? Math.round(cap * 10) / 10 : cur;
  }
  for (let i = TIMELINE_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = TIMELINE_ZOOM_STEPS[i]!;
    if (step < cur - 1e-6) return step;
  }
  return 1;
}

/** Clamp a zoom + start time into `[0, durationSec]`. */
export function clampTimelineViewport(
  durationSec: number,
  zoom: number,
  startSec: number
): TimelineViewport {
  const d = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0);
  const z = Math.max(1, Number.isFinite(zoom) ? zoom : 1);
  if (d <= 0 || z <= 1 + 1e-6) return { zoom: 1, startSec: 0, endSec: d };
  const span = d / z;
  const maxStart = Math.max(0, d - span);
  const start = Math.min(Math.max(Number.isFinite(startSec) ? startSec : 0, 0), maxStart);
  return { zoom: z, startSec: start, endSec: Math.min(d, start + span) };
}

/** Zoom to `nextZoom` while keeping `anchorSec` pinned at its current
 *  screen position (or at `anchorRatio`, defaulting to centre when the
 *  anchor is off-screen). */
export function zoomTimelineViewport(
  viewport: TimelineViewport,
  durationSec: number,
  nextZoom: number,
  anchorSec: number,
  anchorRatio?: number
): TimelineViewport {
  const d = Math.max(0, durationSec);
  const z = Math.max(1, nextZoom);
  if (d <= 0 || z <= 1 + 1e-6) return { zoom: 1, startSec: 0, endSec: d };
  const clampedAnchor = clampTime(anchorSec, d);
  const curSpan = viewport.endSec - viewport.startSec;
  let ratio: number;
  if (anchorRatio !== undefined && Number.isFinite(anchorRatio)) {
    ratio = Math.min(1, Math.max(0, anchorRatio));
  } else if (curSpan > 0 && clampedAnchor >= viewport.startSec && clampedAnchor <= viewport.endSec) {
    ratio = (clampedAnchor - viewport.startSec) / curSpan;
  } else {
    ratio = 0.5;
  }
  const nextSpan = d / z;
  return clampTimelineViewport(d, z, clampedAnchor - ratio * nextSpan);
}

/** Scroll a zoomed viewport only if `targetSec` falls outside the
 *  comfortable interior margin. Keeps playback and jumps on screen
 *  without disturbing manual framing when already visible. */
export function revealTimeInViewport(
  viewport: TimelineViewport,
  durationSec: number,
  targetSec: number,
  options: { marginRatio?: number; landRatio?: number } = {}
): TimelineViewport {
  if (viewport.zoom <= 1 + 1e-6 || durationSec <= 0) return viewport;
  const span = viewport.endSec - viewport.startSec;
  if (span <= 0) return viewport;
  const margin = span * Math.min(0.45, Math.max(0, options.marginRatio ?? 0.08));
  const t = clampTime(targetSec, durationSec);
  if (t >= viewport.startSec + margin && t <= viewport.endSec - margin) return viewport;
  const landRatio =
    options.landRatio ?? (t > viewport.endSec - margin ? 0.2 : 0.5);
  return clampTimelineViewport(durationSec, viewport.zoom, t - span * landRatio);
}

export function secToViewPx(
  sec: number,
  viewStartSec: number,
  viewEndSec: number,
  widthPx: number
): number {
  const span = viewEndSec - viewStartSec;
  if (span <= 0 || widthPx <= 0) return 0;
  return ((sec - viewStartSec) / span) * widthPx;
}

export function viewPxToSec(
  px: number,
  viewStartSec: number,
  viewEndSec: number,
  widthPx: number,
  durationSec: number
): number {
  const span = viewEndSec - viewStartSec;
  if (span <= 0 || widthPx <= 0) return 0;
  return clampTime(viewStartSec + (px / widthPx) * span, durationSec);
}

export function formatZoomLabel(zoom: number): string {
  if (zoom <= 1 + 1e-6) return "Fit";
  return Number.isInteger(zoom) ? `${zoom}×` : `${zoom.toFixed(1)}×`;
}

export type TickMark = { sec: number; major: boolean; label: string | null };

/**
 * Tick marks along the timeline. Minor ticks every `minor` seconds,
 * major (labeled) ticks every `major` seconds, chosen so labels never
 * crowd: at least ~48 px between labels. Always includes 0.
 */
export function tickMarks(durationSec: number, widthPx: number): TickMark[] {
  if (durationSec <= 0 || widthPx <= 0) return [];
  const pxPerSec = widthPx / durationSec;
  // (minor, major) ladders, coarsening as the strip gets denser.
  const ladders: ReadonlyArray<readonly [number, number]> = [
    [1, 5],
    [1, 10],
    [5, 30],
    [10, 60],
    [30, 300],
    [60, 600]
  ];
  let minor = 60;
  let major = 600;
  for (const [mi, ma] of ladders) {
    if (ma * pxPerSec >= 48 && mi * pxPerSec >= 4) {
      minor = mi;
      major = ma;
      break;
    }
  }
  const out: TickMark[] = [];
  const count = Math.floor(durationSec / minor + 1e-6);
  for (let i = 0; i <= count; i += 1) {
    const sec = i * minor;
    const isMajor = Math.abs((sec / major) - Math.round(sec / major)) < 1e-6;
    out.push({ sec, major: isMajor, label: isMajor ? formatTimecodeShort(sec) : null });
  }
  return out;
}

/**
 * Tick marks for a zoomed viewport `[viewStartSec, viewEndSec]`.
 * Includes sub-second ladders so zoomed-in speech editing labels every
 * 0.5 s / 1 s / 2 s cleanly without generating off-screen ticks.
 */
export function tickMarksInRange(
  viewStartSec: number,
  viewEndSec: number,
  widthPx: number
): TickMark[] {
  const span = viewEndSec - viewStartSec;
  if (span <= 0 || widthPx <= 0) return [];
  const pxPerSec = widthPx / span;
  const ladders: ReadonlyArray<readonly [number, number]> = [
    [0.1, 0.5],
    [0.2, 1],
    [0.5, 2],
    [1, 5],
    [1, 10],
    [5, 30],
    [10, 60],
    [30, 300],
    [60, 600]
  ];
  let minor = 60;
  let major = 600;
  for (const [mi, ma] of ladders) {
    if (ma * pxPerSec >= 56 && mi * pxPerSec >= 5) {
      minor = mi;
      major = ma;
      break;
    }
  }
  const firstIndex = Math.ceil(viewStartSec / minor - 1e-6);
  const lastIndex = Math.floor(viewEndSec / minor + 1e-6);
  const showTenths = major < 1;
  const out: TickMark[] = [];
  for (let i = firstIndex; i <= lastIndex; i += 1) {
    const sec = roundTime(i * minor);
    if (sec < viewStartSec - 1e-6 || sec > viewEndSec + 1e-6) continue;
    const isMajor = Math.abs(sec / major - Math.round(sec / major)) < 1e-4;
    out.push({
      sec,
      major: isMajor,
      label: isMajor ? (showTenths ? formatTimecode(sec) : formatTimecodeShort(sec)) : null
    });
  }
  return out;
}

/** Nudge a time by whole frames / seconds and clamp. */
export function stepTime(
  currentSec: number,
  amountSec: number,
  durationSec: number
): number {
  return roundTime(clampTime(currentSec + amountSec, durationSec));
}

/** The spans an export should carry for a set of kept segments: merged
 *  touching spans when there is at least one interior cut, otherwise
 *  `undefined`. */
export function exportSegmentsOf(
  segments: readonly VideoRange[] | null | undefined
): VideoRange[] | undefined {
  if (segments === null || segments === undefined) return undefined;
  const spans = videoExportSpans(segments);
  return spans.length > 1 ? spans : undefined;
}

/** Exact-float identity for a span list — a stable dependency key for
 *  callers that rebuild the array every render. */
export function videoSegmentsDepKey(segments: readonly VideoRange[] | null | undefined): string {
  if (segments === null || segments === undefined) return "";
  return segments.map((s) => `${s.start}|${s.end}`).join(",");
}
