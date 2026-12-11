import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  clampRange,
  clampTimelineViewport,
  exportEyebrowLabel,
  exportRangeLabel,
  formatSpan,
  formatTimecode,
  formatTimecodeShort,
  formatZoomLabel,
  fullRange,
  isFullRange,
  isValidRange,
  maxTimelineZoom,
  MIN_RANGE_SEC,
  nextTimelineZoom,
  pxToSec,
  revealTimeInViewport,
  roundTime,
  secToPx,
  secToViewPx,
  stepTime,
  tickMarks,
  tickMarksInRange,
  trimLabel,
  viewPxToSec,
  zoomTimelineViewport
} from "../video-range";

describe("formatTimecode", () => {
  test("m:ss.d with floored tenths", () => {
    expect(formatTimecode(0)).toBe("0:00.0");
    expect(formatTimecode(3.4)).toBe("0:03.4");
    expect(formatTimecode(3.49)).toBe("0:03.4");
    expect(formatTimecode(16)).toBe("0:16.0");
    expect(formatTimecode(62.05)).toBe("1:02.0");
    expect(formatTimecode(600)).toBe("10:00.0");
  });

  test("never goes negative / NaN", () => {
    expect(formatTimecode(-2)).toBe("0:00.0");
    expect(formatTimecode(Number.NaN)).toBe("0:00.0");
  });

  test("short form rounds to seconds", () => {
    expect(formatTimecodeShort(3.4)).toBe("0:03");
    expect(formatTimecodeShort(11.2)).toBe("0:11");
    expect(formatTimecodeShort(59.6)).toBe("1:00");
  });

  test("span label drops the decimal when whole", () => {
    expect(formatSpan(7.8)).toBe("7.8 s");
    expect(formatSpan(8)).toBe("8 s");
    expect(formatSpan(8.04)).toBe("8 s");
    expect(formatSpan(7.8, 0)).toBe("8 s");
  });
});

describe("labels", () => {
  test("trim eyebrow", () => {
    expect(trimLabel({ start: 3.4, end: 11.2 })).toBe("TRIM 0:03.4 – 0:11.2 · 7.8 s");
  });

  test("export eyebrow is bare EXPORT for the full clip / null", () => {
    expect(exportEyebrowLabel(null, 16)).toBe("EXPORT");
    expect(exportEyebrowLabel({ start: 0, end: 16 }, 16)).toBe("EXPORT");
    expect(exportEyebrowLabel({ start: 0.01, end: 15.98 }, 16)).toBe("EXPORT");
  });

  test("export eyebrow shows the range when trimmed", () => {
    expect(exportEyebrowLabel({ start: 3.4, end: 11.2 }, 16)).toBe("EXPORT · 0:03–0:11 (8 s)");
    expect(exportEyebrowLabel({ start: 0, end: 8 }, 16)).toBe("EXPORT · 0:00–0:08 (8 s)");
    expect(exportRangeLabel({ start: 3.4, end: 11.2 }, 16)).toBe("0:03–0:11 (8 s)");
    expect(exportRangeLabel({ start: 0, end: 16 }, 16)).toBeNull();
    expect(exportRangeLabel(null, 16)).toBeNull();
  });
});

describe("clampRange / isFullRange", () => {
  test("clamps into [0, duration] and rounds to ms", () => {
    expect(clampRange({ start: -1, end: 99 }, 16)).toEqual({ start: 0, end: 16 });
    expect(clampRange({ start: 1.23456, end: 4.56789 }, 16)).toEqual({ start: 1.235, end: 4.568 });
  });

  test("enforces the minimum gap by pushing end out, or start in at the tail", () => {
    expect(clampRange({ start: 5, end: 5 }, 16)).toEqual({ start: 5, end: 5 + MIN_RANGE_SEC });
    expect(clampRange({ start: 16, end: 16 }, 16)).toEqual({
      start: roundTime(16 - MIN_RANGE_SEC),
      end: 16
    });
    // end < start never swaps — end is pulled to start then pushed by MIN.
    expect(clampRange({ start: 8, end: 2 }, 16)).toEqual({ start: 8, end: 8.1 });
  });

  test("full range detection tolerates tiny drift", () => {
    expect(isFullRange({ start: 0, end: 16 }, 16)).toBe(true);
    expect(isFullRange({ start: 0.02, end: 15.97 }, 16)).toBe(true);
    expect(isFullRange({ start: 0.5, end: 16 }, 16)).toBe(false);
    // Full range keeps the exact duration so a reset re-keys onto the
    // recorder-seeded range (export cache hit).
    expect(fullRange(16.0333333)).toEqual({ start: 0, end: 16.0333333 });
    expect(isValidRange({ start: 0, end: 16.0333333 }, 16.0333333)).toBe(true);
    expect(isValidRange({ start: 0, end: 17 }, 16)).toBe(false);
    expect(isValidRange({ start: 5, end: 5.05 }, 16)).toBe(false);
  });
});

describe("px ↔ sec", () => {
  test("round-trips linearly", () => {
    expect(secToPx(4, 16, 800)).toBe(200);
    expect(pxToSec(200, 16, 800)).toBe(4);
    expect(pxToSec(-50, 16, 800)).toBe(0);
    expect(pxToSec(5000, 16, 800)).toBe(16);
    expect(secToPx(4, 0, 800)).toBe(0);
  });

  test("stepTime clamps and rounds", () => {
    expect(stepTime(0, -1 / 30, 16)).toBe(0);
    expect(stepTime(15.99, 1, 16)).toBe(16);
    expect(stepTime(3, 1 / 30, 16)).toBe(3.033);
  });
});

describe("tickMarks", () => {
  test("1 s minors, 5 s labeled majors on a roomy strip", () => {
    const ticks = tickMarks(16, 800);
    expect(ticks[0]).toEqual({ sec: 0, major: true, label: "0:00" });
    expect(ticks.filter((t) => t.major).map((t) => t.sec)).toEqual([0, 5, 10, 15]);
    expect(ticks.length).toBe(17);
  });

  test("coarsens on a dense strip so labels never crowd", () => {
    const ticks = tickMarks(600, 400); // 0.67 px/s
    const majors = ticks.filter((t) => t.major).map((t) => t.sec);
    expect(majors[0]).toBe(0);
    // Label spacing >= 48 px → majors at least 72 s apart.
    for (let i = 1; i < majors.length; i += 1) {
      expect((majors[i]! - majors[i - 1]!) * (400 / 600)).toBeGreaterThanOrEqual(48);
    }
  });

  test("empty for degenerate input", () => {
    expect(tickMarks(0, 800)).toEqual([]);
    expect(tickMarks(16, 0)).toEqual([]);
  });
});

describe("timeline zoom viewport math", () => {
  test("maxTimelineZoom caps short clips at 1× and gives 5-min recordings ~32× zoom", () => {
    expect(maxTimelineZoom(5, 800)).toBe(1);
    expect(maxTimelineZoom(300, 1000)).toBeGreaterThanOrEqual(32);
    expect(nextTimelineZoom(1, 1, 36)).toBe(2);
    expect(nextTimelineZoom(16, 1, 36)).toBe(32);
    expect(nextTimelineZoom(16, -1, 36)).toBe(8);
    expect(nextTimelineZoom(1, -1, 36)).toBe(1);
    expect(formatZoomLabel(1)).toBe("Fit");
    expect(formatZoomLabel(16)).toBe("16×");
  });

  test("property: zoomTimelineViewport stays in bounds and preserves anchor screen position", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 600 }),
        fc.constantFrom(1, 2, 4, 8, 16, 32),
        fc.constantFrom(1, 2, 4, 8, 16, 32),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0.1, max: 0.9, noNaN: true }),
        (durationSec, z1, z2, startFrac, anchorFrac) => {
          const vp1 = clampTimelineViewport(durationSec, z1, startFrac * durationSec);
          const anchorSec = vp1.startSec + anchorFrac * (vp1.endSec - vp1.startSec);
          const vp2 = zoomTimelineViewport(vp1, durationSec, z2, anchorSec);
          expect(vp2.startSec).toBeGreaterThanOrEqual(0);
          expect(vp2.endSec).toBeLessThanOrEqual(durationSec + 1e-6);
          expect(vp2.endSec - vp2.startSec).toBeCloseTo(durationSec / z2, 5);
          // Anchor stays inside the new viewport whenever zoomed.
          expect(anchorSec).toBeGreaterThanOrEqual(vp2.startSec - 1e-6);
          expect(anchorSec).toBeLessThanOrEqual(vp2.endSec + 1e-6);
          // When not pinned against the clip edges, screen ratio is preserved.
          if (vp2.startSec > 1e-4 && vp2.endSec < durationSec - 1e-4) {
            const nextRatio = (anchorSec - vp2.startSec) / (vp2.endSec - vp2.startSec);
            expect(nextRatio).toBeCloseTo(anchorFrac, 4);
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  test("property: revealTimeInViewport always brings targetSec on screen without altering zoom", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 20, max: 600 }),
        fc.constantFrom(2, 4, 8, 16, 32),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (durationSec, zoom, startFrac, targetFrac) => {
          const vp = clampTimelineViewport(durationSec, zoom, startFrac * durationSec);
          const target = targetFrac * durationSec;
          const next = revealTimeInViewport(vp, durationSec, target);
          expect(next.zoom).toBe(vp.zoom);
          expect(target).toBeGreaterThanOrEqual(next.startSec - 1e-6);
          expect(target).toBeLessThanOrEqual(next.endSec + 1e-6);
        }
      ),
      { numRuns: 200 }
    );
  });

  test("secToViewPx and viewPxToSec round-trip across zoomed windows", () => {
    const px = secToViewPx(62.4, 55, 75, 1000);
    expect(px).toBeCloseTo(370, 5);
    expect(viewPxToSec(px, 55, 75, 1000, 300)).toBeCloseTo(62.4, 5);
  });

  test("tickMarksInRange subdivides to sub-second ticks at high zoom", () => {
    const ticks = tickMarksInRange(40, 48, 1000); // 125 px/s
    expect(ticks.some((t) => t.major && t.label === "0:42.5")).toBe(true);
    expect(ticks.every((t) => t.sec >= 40 && t.sec <= 48)).toBe(true);
  });
});
