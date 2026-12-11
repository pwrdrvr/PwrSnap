// Property and model tests for multi-cut editing ergonomics:
//   • Directional boundary snap (widening a short cut never closes it,
//     even on a 5-minute recording where 5 px was > 1.4 s pre-fix).
//   • Kept-time pre-roll / post-roll join auditioning across closely
//     spaced cuts and short gaps.
//   • Interior edit-point navigation ([/]) strict monotonicity.
//   • Stateful edit + undo/redo session model.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { VideoRange } from "../protocol";
import {
  adjacentVideoEditPoint,
  auditionWindowForVideoCut,
  cutVideoSegments,
  moveVideoSegmentBoundary,
  normalizeVideoSegments,
  splitVideoSegmentsAt,
  toggleVideoPiece,
  VIDEO_SEGMENT_MIN_SEC,
  videoCuts,
  videoEditPoints,
  videoExportSpans,
  videoKeptDurationSec,
  videoPieceAt,
  walkKeptVideoTime
} from "../video-segments";

/** Plain oracle: total kept seconds inside `[lo, hi]` by intersecting
 *  each export span with `[lo, hi]`. */
function keptBetween(spans: readonly VideoRange[], lo: number, hi: number): number {
  if (hi <= lo) return 0;
  let sum = 0;
  for (const s of spans) {
    const a = Math.max(lo, s.start);
    const b = Math.min(hi, s.end);
    if (b > a) sum += b - a;
  }
  return sum;
}

/** Generate a valid multi-cut timeline of `durationSec` with 1..maxCuts
 *  interior cuts, including short gaps (0.12–0.8 s) and closely spaced
 *  cuts (0.15–2.0 s kept spans between them). */
const multiCutTimelineArb = fc
  .record({
    cutCount: fc.integer({ min: 1, max: 12 }),
    seedLengths: fc.array(fc.integer({ min: 120, max: 4000 }), { minLength: 25, maxLength: 25 })
  })
  .map(({ cutCount, seedLengths }) => {
    const segments: VideoRange[] = [];
    let cursor = 0;
    for (let i = 0; i <= cutCount; i += 1) {
      const keptSec = seedLengths[i * 2]! / 1000;
      const start = Math.round(cursor * 1000) / 1000;
      const end = Math.round((cursor + keptSec) * 1000) / 1000;
      segments.push({ start, end });
      cursor = end;
      if (i < cutCount) {
        const gapSec = Math.max(0.12, (seedLengths[i * 2 + 1]! % 900) / 1000);
        cursor += gapSec;
      }
    }
    const durationSec = Math.round((cursor + 1) * 1000) / 1000;
    segments[segments.length - 1]!.end = durationSec;
    return { durationSec, segments };
  });

describe("moveVideoSegmentBoundary properties", () => {
  // Rule broken by the pre-fix `VideoTimeline.segmentDrag`: on a 5-min
  // recording, `SNAP_PX = 5` was `(5 / width) * durationSec` (~1.5 s)
  // and snapped UNDIRECTED, so dragging a 0.5 s cut edge outward by 0.2 s
  // immediately closed and deleted the cut.
  test("widening a cut by dragging either edge outward never closes or removes the cut", () => {
    fc.assert(
      fc.property(
        multiCutTimelineArb,
        fc.integer({ min: 0, max: 100 }),
        fc.boolean(),
        fc.integer({ min: 10, max: 2000 }),
        fc.integer({ min: 0, max: 3000 }),
        ({ durationSec, segments }, rawCutIdx, moveLeftEdge, widenMs, snapMs) => {
          const cutsBefore = videoCuts(segments, durationSec, { outer: false });
          fc.pre(cutsBefore.length >= 1);
          const cutIdx = rawCutIdx % cutsBefore.length;
          const leftSegIdx = cutIdx;
          const rightSegIdx = cutIdx + 1;
          const leftSeg = segments[leftSegIdx]!;
          const rightSeg = segments[rightSegIdx]!;
          const widenSec = widenMs / 1000;
          const snapSec = snapMs / 1000;

          if (moveLeftEdge) {
            const target = Math.max(leftSeg.start + VIDEO_SEGMENT_MIN_SEC, leftSeg.end - widenSec);
            fc.pre(target < leftSeg.end - 0.002);
            const res = moveVideoSegmentBoundary(
              segments,
              { kind: "edge", index: leftSegIdx, side: "end" },
              target,
              { snapSec, closeOnSnap: true }
            );
            expect(res).not.toBeNull();
            expect(res!.closed).toBe(false);
            expect(videoCuts(res!.segments, durationSec, { outer: false })).toHaveLength(cutsBefore.length);
            expect(res!.segments[leftSegIdx]!.end).toBeCloseTo(target, 6);
          } else {
            const target = Math.min(rightSeg.end - VIDEO_SEGMENT_MIN_SEC, rightSeg.start + widenSec);
            fc.pre(target > rightSeg.start + 0.002);
            const res = moveVideoSegmentBoundary(
              segments,
              { kind: "edge", index: rightSegIdx, side: "start" },
              target,
              { snapSec, closeOnSnap: true }
            );
            expect(res).not.toBeNull();
            expect(res!.closed).toBe(false);
            expect(videoCuts(res!.segments, durationSec, { outer: false })).toHaveLength(cutsBefore.length);
            expect(res!.segments[rightSegIdx]!.start).toBeCloseTo(target, 6);
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  test("regression counterexample: 5-minute clip, 0.5 s filler cut, widening by 0.25 s stays open", () => {
    const segments: VideoRange[] = [
      { start: 0, end: 42.2 },
      { start: 42.7, end: 300 }
    ];
    // Even with a huge 1.5 s snap window (what 5 px used to be on 300 s),
    // dragging 42.2 left to 41.95 must widen the cut, never close it.
    const moved = moveVideoSegmentBoundary(
      segments,
      { kind: "edge", index: 0, side: "end" },
      41.95,
      { snapSec: 1.5, closeOnSnap: true }
    );
    expect(moved).toEqual({
      segments: [
        { start: 0, end: 41.95 },
        { start: 42.7, end: 300 }
      ],
      at: 41.95,
      closed: false
    });
  });

  test("dragging a cut edge inward onto its opposite edge closes and joins cleanly", () => {
    const segments: VideoRange[] = [
      { start: 0, end: 42.2 },
      { start: 42.7, end: 300 }
    ];
    const closed = moveVideoSegmentBoundary(
      segments,
      { kind: "edge", index: 0, side: "end" },
      42.65,
      { snapSec: 0.1, closeOnSnap: true }
    );
    expect(closed).toEqual({
      segments: [{ start: 0, end: 300 }],
      at: 42.7,
      closed: true
    });
  });
});

describe("walkKeptVideoTime and auditionWindowForVideoCut oracle", () => {
  test("audition window always starts/stops on kept media and delivers exact kept pre/post-roll", () => {
    fc.assert(
      fc.property(
        multiCutTimelineArb,
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 100, max: 3000 }),
        fc.integer({ min: 100, max: 3000 }),
        ({ durationSec, segments }, rawCutIdx, preMs, postMs) => {
          const cuts = videoCuts(segments, durationSec, { outer: false });
          fc.pre(cuts.length >= 1);
          const cut = cuts[rawCutIdx % cuts.length]!;
          const preRollSec = preMs / 1000;
          const postRollSec = postMs / 1000;
          const spans = videoExportSpans(segments);
          const win = auditionWindowForVideoCut(segments, cut, { preRollSec, postRollSec });
          expect(win).not.toBeNull();

          // Start and stop must never fall strictly inside an interior cut.
          const inKept = (t: number): boolean =>
            spans.some((s) => t >= s.start - 1e-6 && t <= s.end + 1e-6);
          expect(inKept(win!.startSec)).toBe(true);
          expect(inKept(win!.stopSec)).toBe(true);

          // Exact kept pre-roll and post-roll against the interval-union oracle.
          const maxBefore = keptBetween(spans, spans[0]!.start, cut.start);
          const maxAfter = keptBetween(spans, cut.end, spans[spans.length - 1]!.end);
          expect(keptBetween(spans, win!.startSec, cut.start)).toBeCloseTo(
            Math.min(preRollSec, maxBefore),
            3
          );
          expect(keptBetween(spans, cut.end, win!.stopSec)).toBeCloseTo(
            Math.min(postRollSec, maxAfter),
            3
          );
        }
      ),
      { numRuns: 200 }
    );
  });

  test("walkKeptVideoTime skips closely spaced cuts cleanly", () => {
    const spans: VideoRange[] = [
      { start: 0, end: 60.0 },
      { start: 60.45, end: 61.95 },
      { start: 62.4, end: 63.1 },
      { start: 63.32, end: 300 }
    ];
    // 1.5 s kept before 63.1: 0.7 s in [62.4, 63.1] + 0.8 s in [60.45, 61.95] -> 61.15
    expect(walkKeptVideoTime(spans, 63.1, -1.5)).toBeCloseTo(61.15, 6);
    // 1.5 s kept after 63.32 -> 64.82
    expect(walkKeptVideoTime(spans, 63.32, 1.5)).toBeCloseTo(64.82, 6);
  });
});

describe("adjacentVideoEditPoint properties", () => {
  test("stepping forward visits every interior edit point in strictly ascending order, and backward in reverse", () => {
    fc.assert(
      fc.property(multiCutTimelineArb, ({ durationSec, segments }) => {
        const expected = videoEditPoints(segments);
        const forward: number[] = [];
        let cursor = 0;
        for (let guard = 0; guard < expected.length + 5; guard += 1) {
          const next = adjacentVideoEditPoint(segments, cursor, 1);
          if (next === null) break;
          forward.push(next.time);
          cursor = next.time;
        }
        expect(forward).toEqual(expected.map((p) => p.time));

        const backward: number[] = [];
        cursor = durationSec;
        for (let guard = 0; guard < expected.length + 5; guard += 1) {
          const prev = adjacentVideoEditPoint(segments, cursor, -1);
          if (prev === null) break;
          backward.push(prev.time);
          cursor = prev.time;
        }
        expect(backward).toEqual([...expected.map((p) => p.time)].reverse());
      }),
      { numRuns: 150 }
    );
  });
});

describe("multi-cut edit session model", () => {
  test("random sequences of cuts, splits, edge adjustments, toggles and undo/redo preserve valid normalized edits", () => {
    const durationSec = 300;
    type Op =
      | { kind: "cut"; start: number; len: number }
      | { kind: "split"; at: number }
      | { kind: "toggle"; at: number }
      | { kind: "undo" }
      | { kind: "redo" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("cut" as const),
        start: fc.integer({ min: 1, max: 295 }).map((n) => n + 0.2),
        len: fc.integer({ min: 150, max: 1200 }).map((ms) => ms / 1000)
      }),
      fc.record({
        kind: fc.constant("split" as const),
        at: fc.integer({ min: 1, max: 298 }).map((n) => n + 0.5)
      }),
      fc.record({
        kind: fc.constant("toggle" as const),
        at: fc.integer({ min: 1, max: 298 }).map((n) => n + 0.3)
      }),
      fc.constant({ kind: "undo" as const }),
      fc.constant({ kind: "redo" as const })
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 40 }), (ops) => {
        let current: VideoRange[] = [{ start: 0, end: durationSec }];
        const past: VideoRange[][] = [];
        const future: VideoRange[][] = [];

        const commit = (next: VideoRange[]): void => {
          const norm = normalizeVideoSegments(next, durationSec);
          if (norm.length === 0) return;
          if (JSON.stringify(norm) === JSON.stringify(current)) return;
          past.push(current);
          current = norm;
          future.length = 0;
        };

        for (const op of ops) {
          if (op.kind === "cut") {
            commit(cutVideoSegments(current, [{ start: op.start, end: op.start + op.len }], durationSec));
          } else if (op.kind === "split") {
            commit(splitVideoSegmentsAt(current, op.at));
          } else if (op.kind === "toggle") {
            const piece = videoPieceAt(current, durationSec, op.at);
            if (piece !== null) commit(toggleVideoPiece(current, durationSec, piece));
          } else if (op.kind === "undo" && past.length > 0) {
            future.push(current);
            current = past.pop()!;
          } else if (op.kind === "redo" && future.length > 0) {
            past.push(current);
            current = future.pop()!;
          }

          // Invariants after every step:
          expect(current.length).toBeGreaterThanOrEqual(1);
          expect(videoKeptDurationSec(current)).toBeGreaterThanOrEqual(VIDEO_SEGMENT_MIN_SEC - 1e-6);
          for (let i = 0; i < current.length; i += 1) {
            const seg = current[i]!;
            expect(seg.start).toBeGreaterThanOrEqual(0);
            expect(seg.end).toBeLessThanOrEqual(durationSec);
            expect(seg.end - seg.start).toBeGreaterThanOrEqual(VIDEO_SEGMENT_MIN_SEC - 1e-6);
            if (i > 0) expect(seg.start).toBeGreaterThanOrEqual(current[i - 1]!.end);
          }
        }
      }),
      { numRuns: 100 }
    );
  });
});
