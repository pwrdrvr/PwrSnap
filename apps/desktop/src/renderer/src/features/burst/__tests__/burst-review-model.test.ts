// The Burst Review selection rules, against a plain-set model.
//
// Model: the choice is a set of frame indexes. Toggling flips membership;
// a range adds every frame between the two ends (inclusive, strip order);
// "all" chooses every keepable frame or, when they all already are, none.
// Kept frames (already snaps) are never in the choice, whatever the user
// does. The implementation keeps a sorted array; after every step it must
// equal the model's set, sorted.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  centeredScrollLeft,
  formatOffset,
  reconcileSelection,
  revealScrollLeft,
  selectRange,
  stampPreview,
  stillGaps,
  toggleAll,
  toggleFrame,
  type Selection
} from "../burst-review-model";

type Op =
  | { kind: "toggle"; pos: number }
  | { kind: "range"; from: number; to: number }
  | { kind: "all" };

const opArb = (n: number): fc.Arbitrary<Op> =>
  fc.oneof(
    fc.record({ kind: fc.constant("toggle" as const), pos: fc.nat(n - 1) }),
    fc.record({ kind: fc.constant("range" as const), from: fc.nat(n - 1), to: fc.nat(n - 1) }),
    fc.record({ kind: fc.constant("all" as const) })
  );

describe("selection", () => {
  test("matches the set model under any sequence of toggles, ranges and select-all", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }).chain((n) =>
          fc.tuple(
            fc.constant(n),
            // Ring indexes: increasing, with gaps (evicted / skipped frames).
            fc.uniqueArray(fc.nat(500), { minLength: n, maxLength: n }).map((xs) => xs.sort((a, b) => a - b)),
            fc.array(fc.boolean(), { minLength: n, maxLength: n }),
            fc.array(opArb(n), { maxLength: 40 })
          )
        ),
        ([, indexes, keptFlags, ops]) => {
          const frames = indexes.map((index) => ({ index }));
          const kept = new Set(indexes.filter((_, i) => keptFlags[i]));
          const keepable = indexes.filter((i) => !kept.has(i));
          let selection: Selection = [];
          const model = new Set<number>();
          for (const op of ops) {
            if (op.kind === "toggle") {
              const idx = indexes[op.pos]!;
              selection = toggleFrame(selection, idx, kept);
              if (!kept.has(idx)) {
                if (model.has(idx)) model.delete(idx);
                else model.add(idx);
              }
            } else if (op.kind === "range") {
              selection = selectRange(selection, frames, indexes[op.from]!, indexes[op.to]!, kept);
              const [lo, hi] = op.from <= op.to ? [op.from, op.to] : [op.to, op.from];
              for (let p = lo; p <= hi; p++) if (!kept.has(indexes[p]!)) model.add(indexes[p]!);
            } else {
              selection = toggleAll(selection, frames, kept);
              const all = keepable.every((i) => model.has(i));
              model.clear();
              if (!all) for (const i of keepable) model.add(i);
            }
            expect(selection).toEqual([...model].sort((a, b) => a - b));
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  test("reconcile drops exactly the choices that are kept or gone", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.nat(60), { maxLength: 20 }),
        fc.uniqueArray(fc.nat(60), { maxLength: 20 }),
        fc.uniqueArray(fc.nat(60), { maxLength: 20 }),
        (chosen, present, keptList) => {
          const selection = [...chosen].sort((a, b) => a - b);
          const kept = new Set(keptList);
          const next = reconcileSelection(selection, present.map((index) => ({ index })), kept);
          expect(next).toEqual(selection.filter((i) => present.includes(i) && !kept.has(i)));
        }
      )
    );
  });
});

describe("still gaps", () => {
  test("marks exactly the spacings past one and a half frame intervals", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 2000 }), { maxLength: 40 }), (steps) => {
        let t = 0;
        const frames = [{ index: 0, offsetMs: 0 }];
        steps.forEach((step, i) => {
          t += step;
          frames.push({ index: i + 1, offsetMs: t });
        });
        const gaps = stillGaps(frames, 10);
        const expected = new Map<number, number>();
        steps.forEach((step, i) => {
          if (step > 150) expected.set(i, step);
        });
        expect(gaps).toEqual(expected);
      })
    );
  });
});

describe("strip follows the stage", () => {
  // Oracle: a strip of n equal thumbs (width w, gap g, padding p) seen
  // through a viewport v wide. Stepping to thumb i must leave it in the
  // middle when the strip can scroll that far, at the nearest end when it
  // can't, and always wholly on screen when it fits.
  const layout = fc
    .record({
      n: fc.integer({ min: 1, max: 120 }),
      w: fc.integer({ min: 40, max: 240 }),
      g: fc.integer({ min: 0, max: 16 }),
      p: fc.integer({ min: 0, max: 40 }),
      v: fc.integer({ min: 120, max: 3000 })
    })
    .chain((l) => fc.tuple(fc.constant(l), fc.nat(l.n - 1), fc.nat(l.n - 1)));

  test("centres the current still, clamped to the scroll range, never off screen", () => {
    fc.assert(
      fc.property(layout, ([{ n, w, g, p, v }, i]) => {
        const content = 2 * p + n * w + (n - 1) * g;
        const left = p + i * (w + g);
        const max = Math.max(0, content - v);
        const got = centeredScrollLeft(left, w, v, content);
        expect(got).toBeGreaterThanOrEqual(0);
        expect(got).toBeLessThanOrEqual(max);
        if (w <= v) {
          expect(left).toBeGreaterThanOrEqual(got);
          expect(left + w).toBeLessThanOrEqual(got + v);
        }
        const centred = left + w / 2 - v / 2;
        if (centred >= 0 && centred <= max) expect(got + v / 2).toBeCloseTo(left + w / 2, 9);
        else expect(got).toBe(centred < 0 ? 0 : max);
      }),
      { numRuns: 500 }
    );
  });

  test("a clicked still is brought into view with the least scroll, and one in view stays put", () => {
    fc.assert(
      fc.property(layout, fc.double({ min: 0, max: 1, noNaN: true }), ([{ n, w, g, p, v }, i], at) => {
        const content = 2 * p + n * w + (n - 1) * g;
        const max = Math.max(0, content - v);
        const scroll = at * max;
        const left = p + i * (w + g);
        const margin = Math.min(p, 20);
        const got = revealScrollLeft(left, w, scroll, v, content, margin);
        expect(got).toBeGreaterThanOrEqual(0);
        expect(got).toBeLessThanOrEqual(max);
        const inView = left - margin >= scroll && left + w + margin <= scroll + v;
        if (inView) expect(got).toBe(scroll);
        if (w + 2 * margin <= v) {
          expect(left - margin).toBeGreaterThanOrEqual(got - 1e-9);
          expect(left + w + margin).toBeLessThanOrEqual(got + v + 1e-9);
          // Least scroll: it moves no further than the nearer edge needs.
          const need = left - margin < scroll ? scroll - (left - margin) : Math.max(0, left + w + margin - (scroll + v));
          expect(Math.abs(got - scroll)).toBeLessThanOrEqual(need + 1e-9);
        }
      }),
      { numRuns: 500 }
    );
  });

  test("a later still never scrolls the strip further left", () => {
    fc.assert(
      fc.property(layout, ([{ n, w, g, p, v }, a, b]) => {
        const content = 2 * p + n * w + (n - 1) * g;
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const at = (k: number) => centeredScrollLeft(p + k * (w + g), w, v, content);
        expect(at(lo)).toBeLessThanOrEqual(at(hi));
      })
    );
  });
});

describe("time words", () => {
  test("offsets read +S.mmm s", () => {
    expect(formatOffset(0)).toBe("+0.000 s");
    expect(formatOffset(1300)).toBe("+1.300 s");
    expect(formatOffset(61_005.4)).toBe("+61.005 s");
  });

  test("the stamp preview counts from the first kept still", () => {
    const iso = new Date(2026, 10, 21, 9, 15, 30, 250).toISOString();
    expect(stampPreview({ capturedAt: iso, offsetMs: 2700 }, 1200)).toBe("09:15:30.250 (+1.500 s)");
  });
});
