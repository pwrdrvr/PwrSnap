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
  applyCull,
  applyCullStepToView,
  centeredScrollLeft,
  cullTargets,
  EMPTY_CULL_HISTORY,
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

describe("culling and undo/redo model", () => {
  type CullOp =
    | { kind: "cullSelected"; selectionPos: number[]; focusPos: number }
    | { kind: "undo" }
    | { kind: "redo" }
    | { kind: "restoreAll" };

  test("undo/redo history matches a stack oracle and never culls kept frames", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 25 }).chain((n) =>
          fc.tuple(
            fc.uniqueArray(fc.nat(300), { minLength: n, maxLength: n }).map((xs) => xs.sort((a, b) => a - b)),
            fc.array(fc.boolean(), { minLength: n, maxLength: n }),
            fc.array(
              fc.oneof(
                fc.record({
                  kind: fc.constant("cullSelected" as const),
                  selectionPos: fc.array(fc.nat(n - 1), { maxLength: 5 }),
                  focusPos: fc.nat(n - 1)
                }),
                fc.record({ kind: fc.constant("undo" as const) }),
                fc.record({ kind: fc.constant("redo" as const) }),
                fc.record({ kind: fc.constant("restoreAll" as const) })
              ) as fc.Arbitrary<CullOp>,
              { maxLength: 40 }
            )
          )
        ),
        ([indexes, keptFlags, ops]) => {
          const allFrames = indexes.map((index) => ({ index }));
          const kept = new Set(indexes.filter((_, i) => keptFlags[i]));
          let history: CullHistory = EMPTY_CULL_HISTORY;
          let past: number[][] = [];
          let future: number[][] = [];
          let cur: number[] = [];

          for (const op of ops) {
            const vis = visibleFrames(allFrames, new Set(history.culled));
            expect(vis.map((f) => f.index)).toEqual(indexes.filter((i) => !cur.includes(i)));

            if (op.kind === "cullSelected") {
              const sel = [...new Set(op.selectionPos.map((p) => indexes[p]!))]
                .filter((i) => vis.some((f) => f.index === i) && !kept.has(i))
                .sort((a, b) => a - b);
              const focus = vis.length > 0 ? vis[op.focusPos % vis.length]!.index : null;
              const targets = cullTargets(sel, focus, vis, kept);
              // Kept frames are never targeted.
              for (const t of targets) expect(kept.has(t)).toBe(false);
              const nextFocus = nextFocusAfterCull(vis, focus, new Set(targets));
              const survivors = vis.map((f) => f.index).filter((i) => !targets.includes(i));
              if (survivors.length === 0) expect(nextFocus).toBeNull();
              else expect(survivors).toContain(nextFocus);

              const added = targets.filter((t) => !cur.includes(t));
              history = applyCull(history, targets);
              if (added.length > 0) {
                past.push(cur);
                cur = [...new Set([...cur, ...added])].sort((a, b) => a - b);
                future = [];
              }
            } else if (op.kind === "undo") {
              const out = undoCull(history);
              history = out.history;
              if (past.length > 0) {
                const prev = past.pop()!;
                expect(out.restored).toEqual(cur.filter((i) => !prev.includes(i)));
                expect(out.removed).toEqual(prev.filter((i) => !cur.includes(i)));
                future.push(cur);
                cur = prev;
              } else {
                expect(out.restored).toEqual([]);
                expect(out.removed).toEqual([]);
              }
            } else if (op.kind === "redo") {
              const out = redoCull(history);
              history = out.history;
              if (future.length > 0) {
                const next = future.pop()!;
                expect(out.removed).toEqual(next.filter((i) => !cur.includes(i)));
                expect(out.restored).toEqual(cur.filter((i) => !next.includes(i)));
                past.push(cur);
                cur = next;
              } else {
                expect(out.removed).toEqual([]);
                expect(out.restored).toEqual([]);
              }
            } else {
              const out = restoreAllCulled(history);
              history = out.history;
              if (cur.length > 0) {
                expect(out.restored).toEqual(cur);
                expect(out.removed).toEqual([]);
                past.push(cur);
                cur = [];
                future = [];
              } else {
                expect(out.restored).toEqual([]);
                expect(out.removed).toEqual([]);
              }
            }
            expect(history.culled).toEqual(cur);
          }
        }
      ),
      { numRuns: 250 }
    );
  });

  test("applyCullStepToView keeps selection ⊆ visible and focus valid across Restore all + undo/redo", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 15 }).chain((n) =>
          fc.tuple(
            fc.uniqueArray(fc.nat(200), { minLength: n, maxLength: n }).map((xs) => xs.sort((a, b) => a - b)),
            fc.array(
              fc.oneof(
                fc.record({ kind: fc.constant("toggle" as const), pos: fc.nat(n - 1) }),
                fc.record({ kind: fc.constant("cull" as const) }),
                fc.record({ kind: fc.constant("restoreAll" as const) }),
                fc.record({ kind: fc.constant("undo" as const) }),
                fc.record({ kind: fc.constant("redo" as const) })
              ),
              { maxLength: 50 }
            )
          )
        ),
        ([indexes, ops]) => {
          const allFrames = indexes.map((index) => ({ index }));
          const kept = new Set<number>();
          let history: CullHistory = EMPTY_CULL_HISTORY;
          let selection: Selection = [];
          let focusIndex: number | null = indexes.at(-1) ?? null;

          for (const op of ops) {
            const curVis = visibleFrames(allFrames, new Set(history.culled));
            if (op.kind === "toggle") {
              if (curVis.length > 0) {
                const target = curVis[op.pos % curVis.length]!.index;
                selection = toggleFrame(selection, target, kept);
                focusIndex = target;
              }
            } else if (op.kind === "cull") {
              const targets = cullTargets(selection, focusIndex, curVis, kept);
              const removingSet = new Set(targets);
              history = applyCull(history, targets);
              selection = selection.filter((i) => !removingSet.has(i));
              focusIndex = nextFocusAfterCull(curVis, focusIndex, removingSet);
            } else {
              const step =
                op.kind === "restoreAll"
                  ? restoreAllCulled(history)
                  : op.kind === "undo"
                    ? undoCull(history)
                    : redoCull(history);
              if (step.history !== history) {
                const nextVis = visibleFrames(allFrames, new Set(step.history.culled));
                const next = applyCullStepToView({
                  currentVisible: curVis,
                  nextVisible: nextVis,
                  selection,
                  focusIndex,
                  restored: step.restored,
                  removed: step.removed,
                  selectRestoredBatch: op.kind === "undo"
                });
                history = step.history;
                selection = next.selection;
                focusIndex = next.focusIndex;
              }
            }

            const postVis = visibleFrames(allFrames, new Set(history.culled));
            const postVisSet = new Set(postVis.map((f) => f.index));
            // Invariant 1: selection never contains a culled frame.
            for (const s of selection) expect(postVisSet.has(s)).toBe(true);
            // Invariant 2: focusIndex is null iff no frames are visible.
            if (postVis.length === 0) expect(focusIndex).toBeNull();
            else expect(postVisSet.has(focusIndex!)).toBe(true);
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  test("nextFocusAfterCull prefers the next survivor ahead, falls back behind, or keeps focus if untouched", () => {
    const vis = [10, 11, 12, 13, 14].map((index) => ({ index }));
    expect(nextFocusAfterCull(vis, 11, new Set([11]))).toBe(12);
    expect(nextFocusAfterCull(vis, 11, new Set([11, 12]))).toBe(13);
    expect(nextFocusAfterCull(vis, 14, new Set([14]))).toBe(13);
    expect(nextFocusAfterCull(vis, 14, new Set([13, 14]))).toBe(12);
    expect(nextFocusAfterCull(vis, 12, new Set([10, 11]))).toBe(12);
    expect(nextFocusAfterCull(vis, 12, new Set([10, 11, 12, 13, 14]))).toBeNull();
  });

  test("undoStack stores O(K) deltas rather than O(K^2) full snapshots across sequential culls", () => {
    let history: CullHistory = EMPTY_CULL_HISTORY;
    const n = 200;
    for (let i = 0; i < n; i++) {
      history = applyCull(history, [i]);
    }
    const storedIndexes = history.undoStack.reduce(
      (sum, delta) => sum + delta.added.length + delta.removed.length,
      0
    );
    expect(storedIndexes).toBe(n);
  });

  test("reconcileCullHistory drops kept-only deltas so Undo/Redo never stall on a no-op step", () => {
    const frames = [10, 11, 12].map((index) => ({ index }));
    let h = applyCull(EMPTY_CULL_HISTORY, [10]);
    h = undoCull(h).history; // redoStack has [{ added: [10], removed: [] }]
    const reconciled = reconcileCullHistory(h, frames, new Set([10]));
    expect(reconciled.culled).toEqual([]);
    expect(reconciled.undoStack).toEqual([]);
    expect(reconciled.redoStack).toEqual([]);
  });
});
