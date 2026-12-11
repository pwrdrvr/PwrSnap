// Real-DOM model-based test for BurstReview culling, undo/redo (including
// same-render double presses), exiting-ghost timers, and partial-keep refreshes.
//
// Exercises the real BurstReview component against a strict fake dispatch and
// an independent state model, checking DOM invariants after every operation.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as shared from "@pwrsnap/shared";
import type { BurstFrame, BurstSessionView, PwrSnapError, Result } from "@pwrsnap/shared";

let planContactSheetCalls = 0;
vi.mock("@pwrsnap/shared", async () => {
  const actual = await vi.importActual<typeof shared>("@pwrsnap/shared");
  return {
    ...actual,
    planContactSheet: (...args: Parameters<typeof actual.planContactSheet>) => {
      planContactSheetCalls += 1;
      return actual.planContactSheet(...args);
    }
  };
});

const dispatchMock = vi.fn<(...args: unknown[]) => Promise<Result<unknown, PwrSnapError>>>();
const startBurstDragMock = vi.fn();

vi.mock("../../../lib/pwrsnap", () => ({
  dispatch: (...args: unknown[]) => dispatchMock(...args),
  startBurstDrag: (...args: unknown[]) => startBurstDragMock(...args)
}));

import { BurstReview } from "../BurstReview";

function makeFrames(count: number): BurstFrame[] {
  const base = Date.parse("2026-11-21T14:00:00.000Z");
  return Array.from({ length: count }, (_, i) => ({
    index: 10 + i,
    capturedAt: new Date(base + i * 200).toISOString(),
    offsetMs: i * 200,
    widthPx: 800,
    heightPx: 600,
    url: `pwrsnap-screen://b/burst-model1/${10 + i}`,
    thumbUrl: `pwrsnap-screen://b/burst-model1/${10 + i}/thumb`
  }));
}

function makeView(frames: BurstFrame[], keptIndexes: number[]): BurstSessionView {
  return {
    burstId: "burst-model1",
    frames,
    evictedFrames: 0,
    droppedFrames: 0,
    keptIndexes: [...keptIndexes].sort((a, b) => a - b),
    sourceAppName: "ModelApp",
    devicePixelRatio: 2,
    fps: 10
  };
}

function key(k: string, opts: Partial<KeyboardEventInit> = {}): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
}

function domLiveIndexes(host: HTMLElement): number[] {
  return [...host.querySelectorAll<HTMLElement>('[data-testid="burst-thumb"]')].map((el) =>
    Number(el.dataset.index)
  );
}

function domChosenIndexes(host: HTMLElement): number[] {
  return [...host.querySelectorAll<HTMLElement>('[data-testid="burst-thumb"][data-chosen="true"]')].map((el) =>
    Number(el.dataset.index)
  );
}

function domExitingIndexes(host: HTMLElement): number[] {
  return [...host.querySelectorAll<HTMLElement>('[data-testid="burst-thumb-exiting"]')].map((el) => {
    const src = el.querySelector("img")?.getAttribute("src") ?? "";
    const m = /\/(\d+)\/thumb$/.exec(src);
    return m ? Number(m[1]) : -1;
  });
}

function domStageIndex(host: HTMLElement): number | null {
  const img = host.querySelector<HTMLImageElement>('[data-testid="burst-stage-img"]');
  if (img === null) return null;
  const m = /\/(\d+)$/.exec(img.getAttribute("src") ?? "");
  return m ? Number(m[1]) : null;
}

type Op =
  | { kind: "toggle"; pos: number }
  | { kind: "cull" }
  | { kind: "doubleCull" }
  | { kind: "undo" }
  | { kind: "doubleUndo" }
  | { kind: "redo" }
  | { kind: "doubleRedo" }
  | { kind: "restoreAll" }
  | { kind: "advanceTimer"; ms: number }
  | { kind: "partialKeepFail" };

describe("BurstReview DOM model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    dispatchMock.mockReset();
    startBurstDragMock.mockReset();
    document.body.innerHTML = "";
  });

  test("DOM invariants hold across culling, double-tap undo/redo/cull, exiting timers, and partial-keep refreshes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 8 }),
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("toggle" as const), pos: fc.nat(7) }),
            fc.record({ kind: fc.constant("cull" as const) }),
            fc.record({ kind: fc.constant("doubleCull" as const) }),
            fc.record({ kind: fc.constant("undo" as const) }),
            fc.record({ kind: fc.constant("doubleUndo" as const) }),
            fc.record({ kind: fc.constant("redo" as const) }),
            fc.record({ kind: fc.constant("doubleRedo" as const) }),
            fc.record({ kind: fc.constant("restoreAll" as const) }),
            fc.record({ kind: fc.constant("advanceTimer" as const), ms: fc.constantFrom(50, 100, 200) }),
            fc.record({ kind: fc.constant("partialKeepFail" as const) })
          ) as fc.Arbitrary<Op>,
          { minLength: 4, maxLength: 24 }
        ),
        async (frameCount, ops) => {
          const allFrames = makeFrames(frameCount);
          const kept = new Set<number>();
          dispatchMock.mockReset();
          dispatchMock.mockImplementation(async (channel: unknown, payload: unknown) => {
            if (channel === "burst:get") {
              return { ok: true, value: makeView(allFrames, [...kept]) };
            }
            if (channel === "burst:keep") {
              const req = payload as { frameIndexes: number[] };
              // Simulate partial keep: keep the first chosen frame, fail on the rest.
              if (req.frameIndexes.length > 0) kept.add(req.frameIndexes[0]!);
              return {
                ok: false,
                error: { kind: "persistence", code: "disk_full", message: "simulated partial failure" }
              };
            }
            return { ok: true, value: undefined };
          });

          const host = document.createElement("div");
          document.body.append(host);
          const root: Root = createRoot(host);

          try {
            await act(async () => {
              root.render(createElement(BurstReview, { burstId: "burst-model1" }));
            });

            // Independent stack oracle for culled sets across single & double-tap ops.
            let culled: number[] = [];
            let undoStack: number[][] = [];
            let redoStack: number[][] = [];

            const assertInvariants = () => {
              const live = domLiveIndexes(host);
              const chosen = domChosenIndexes(host);
              const exiting = domExitingIndexes(host);
              const stage = domStageIndex(host);
              const liveSet = new Set(live);

              // 1. Live thumbs must exactly match non-culled frames.
              const expectedLive = allFrames.map((f) => f.index).filter((i) => !culled.includes(i));
              expect(live).toEqual(expectedLive);

              // 2. Chosen thumbs must be a subset of live, unkept frames.
              for (const idx of chosen) {
                expect(liveSet.has(idx)).toBe(true);
                expect(kept.has(idx)).toBe(false);
              }

              // 3. Stage must display a live frame whenever any frame is live, and null iff all culled.
              if (live.length === 0) {
                expect(stage).toBeNull();
                expect(host.querySelector('[data-testid="burst-all-culled"]')).not.toBeNull();
              } else {
                expect(stage).not.toBeNull();
                expect(liveSet.has(stage!)).toBe(true);
              }

              // 4. No frame may be simultaneously live and exiting.
              for (const idx of exiting) {
                expect(liveSet.has(idx)).toBe(false);
              }
            };

            assertInvariants();

            const doSingleCull = () => {
              const chosen = domChosenIndexes(host);
              const stage = domStageIndex(host);
              const targets =
                chosen.length > 0
                  ? chosen.filter((i) => !kept.has(i))
                  : stage !== null && !kept.has(stage)
                    ? [stage]
                    : [];
              if (targets.length > 0) {
                undoStack.push(culled);
                culled = [...new Set([...culled, ...targets])].sort((a, b) => a - b);
                redoStack = [];
              }
            };

            for (const op of ops) {
              await act(async () => {
                if (op.kind === "toggle") {
                  const thumbs = host.querySelectorAll<HTMLElement>('[data-testid="burst-thumb"]');
                  if (thumbs.length > 0) {
                    const thumb = thumbs[op.pos % thumbs.length]!;
                    const check = thumb.querySelector<HTMLButtonElement>('[data-testid="burst-thumb-check"]');
                    if (check !== null && !check.disabled) check.click();
                  }
                } else if (op.kind === "cull") {
                  doSingleCull();
                  key("Backspace");
                } else if (op.kind === "doubleCull") {
                  // Same-render double press of Backspace should apply two sequential culls if possible.
                  // Model: first cull removes chosen (or stage), second removes the new stage still if unkept.
                  const live = domLiveIndexes(host);
                  const chosen = domChosenIndexes(host);
                  const stage = domStageIndex(host);
                  const first =
                    chosen.length > 0
                      ? chosen.filter((i) => !kept.has(i))
                      : stage !== null && !kept.has(stage)
                        ? [stage]
                        : [];
                  if (first.length > 0) {
                    undoStack.push(culled);
                    culled = [...new Set([...culled, ...first])].sort((a, b) => a - b);
                    redoStack = [];
                    // Compute next focus after first cull to predict second cull target.
                    const firstSet = new Set(first);
                    const focusPos = stage === null ? -1 : live.indexOf(stage);
                    let nextFocus: number | null =
                      stage !== null && !firstSet.has(stage) ? stage : null;
                    if (nextFocus === null && focusPos >= 0) {
                      for (let i = focusPos + 1; i < live.length; i++) {
                        if (!firstSet.has(live[i]!)) {
                          nextFocus = live[i]!;
                          break;
                        }
                      }
                      if (nextFocus === null) {
                        for (let i = focusPos - 1; i >= 0; i--) {
                          if (!firstSet.has(live[i]!)) {
                            nextFocus = live[i]!;
                            break;
                          }
                        }
                      }
                    }
                    if (nextFocus !== null && !kept.has(nextFocus)) {
                      undoStack.push(culled);
                      culled = [...new Set([...culled, nextFocus])].sort((a, b) => a - b);
                      redoStack = [];
                    }
                  }
                  key("Backspace");
                  key("Backspace");
                } else if (op.kind === "undo") {
                  if (undoStack.length > 0) {
                    redoStack.push(culled);
                    culled = undoStack.pop()!;
                  }
                  key("z", { metaKey: true });
                } else if (op.kind === "doubleUndo") {
                  for (let k = 0; k < 2; k++) {
                    if (undoStack.length > 0) {
                      redoStack.push(culled);
                      culled = undoStack.pop()!;
                    }
                  }
                  key("z", { metaKey: true });
                  key("z", { metaKey: true });
                } else if (op.kind === "redo") {
                  if (redoStack.length > 0) {
                    undoStack.push(culled);
                    culled = redoStack.pop()!;
                  }
                  key("z", { metaKey: true, shiftKey: true });
                } else if (op.kind === "doubleRedo") {
                  for (let k = 0; k < 2; k++) {
                    if (redoStack.length > 0) {
                      undoStack.push(culled);
                      culled = redoStack.pop()!;
                    }
                  }
                  key("z", { metaKey: true, shiftKey: true });
                  key("z", { metaKey: true, shiftKey: true });
                } else if (op.kind === "restoreAll") {
                  const btn = host.querySelector<HTMLButtonElement>('[data-testid="burst-restore-all"]');
                  if (btn !== null) {
                    if (culled.length > 0) {
                      undoStack.push(culled);
                      culled = [];
                      redoStack = [];
                    }
                    btn.click();
                  }
                } else if (op.kind === "advanceTimer") {
                  vi.advanceTimersByTime(op.ms);
                } else if (op.kind === "partialKeepFail") {
                  const keepBtn = host.querySelector<HTMLButtonElement>('[data-testid="burst-keep"]');
                  if (keepBtn !== null && !keepBtn.disabled) {
                    const chosen = domChosenIndexes(host);
                    if (chosen.length > 0) {
                      const newlyKept = chosen[0]!;
                      // Reconcile model stacks the same way reconcileCullHistory does:
                      // strip the newly kept frame and prune steps that become no-ops.
                      const strip = (xs: number[]) => xs.filter((i) => i !== newlyKept);
                      const same = (a: number[], b: number[]) =>
                        a.length === b.length && a.every((v, idx) => v === b[idx]);
                      const nextCulled = strip(culled);
                      const strippedUndo = undoStack.map(strip);
                      const strippedRedo = redoStack.map(strip);
                      undoStack = strippedUndo.filter((snap, idx) => {
                        const after = idx + 1 < strippedUndo.length ? strippedUndo[idx + 1]! : nextCulled;
                        return !same(snap, after);
                      });
                      redoStack = strippedRedo.filter((snap, idx) => {
                        const before = idx + 1 < strippedRedo.length ? strippedRedo[idx + 1]! : nextCulled;
                        return !same(before, snap);
                      });
                      culled = nextCulled;
                    }
                    keepBtn.click();
                  }
                }
              });

              assertInvariants();
            }

            // Advance past all exit animations and verify zero stale exiting ghosts remain.
            await act(async () => {
              vi.advanceTimersByTime(500);
            });
            expect(domExitingIndexes(host)).toEqual([]);
          } finally {
            await act(async () => {
              root.unmount();
            });
            host.remove();
          }
        }
      ),
      { numRuns: 60 }
    );
  }, 20_000);

  test("regression: same-render double Backspace, double Cmd+Z, and double Cmd+Shift+Z apply both steps", async () => {
    const frames = makeFrames(4);
    dispatchMock.mockResolvedValue({ ok: true, value: makeView(frames, []) });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(BurstReview, { burstId: "burst-model1" }));
      });
      expect(domLiveIndexes(host)).toEqual([10, 11, 12, 13]);

      // Two Backspace presses inside one render remove 13, then 12.
      await act(async () => {
        key("Backspace");
        key("Backspace");
      });
      expect(domLiveIndexes(host)).toEqual([10, 11]);
      expect(domStageIndex(host)).toBe(11);

      // Two Cmd+Z presses inside one render restore 12, then 13.
      await act(async () => {
        key("z", { metaKey: true });
        key("z", { metaKey: true });
      });
      expect(domLiveIndexes(host)).toEqual([10, 11, 12, 13]);

      // Two Cmd+Shift+Z presses inside one render re-cull 13, then 12.
      await act(async () => {
        key("z", { metaKey: true, shiftKey: true });
        key("z", { metaKey: true, shiftKey: true });
      });
      expect(domLiveIndexes(host)).toEqual([10, 11]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  test("regression: cull -> undo -> re-cull isolates exiting-ghost timers per frame", async () => {
    const frames = makeFrames(3);
    dispatchMock.mockResolvedValue({ ok: true, value: makeView(frames, []) });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(BurstReview, { burstId: "burst-model1" }));
      });

      // t=0: cull frame 12 (timer T1 would fire at t=160).
      await act(async () => {
        key("Backspace");
      });
      expect(domExitingIndexes(host)).toEqual([12]);

      // t=50: undo restores frame 12 and cancels T1.
      await act(async () => {
        vi.advanceTimersByTime(50);
        key("z", { metaKey: true });
      });
      expect(domExitingIndexes(host)).toEqual([]);

      // t=100: re-cull frame 12 (timer T2 should keep ghost alive until t=260).
      await act(async () => {
        vi.advanceTimersByTime(50);
        key("Backspace");
      });
      expect(domExitingIndexes(host)).toEqual([12]);

      // t=180: past T1's 160ms deadline, frame 12 must STILL be animating out!
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(domExitingIndexes(host)).toEqual([12]);

      // t=260: T2 fires and clears the ghost cleanly.
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(domExitingIndexes(host)).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  test("scaling budget: closed Export popover makes 0 planContactSheet calls, and large sheet previews use thumbnails", async () => {
    const frames = makeFrames(20);
    dispatchMock.mockResolvedValue({ ok: true, value: makeView(frames, []) });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      planContactSheetCalls = 0;
      await act(async () => {
        root.render(createElement(BurstReview, { burstId: "burst-model1" }));
      });

      // Toggle 6 frames while Export popover is closed: zero sheet plans computed.
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          key(" ");
          key("ArrowLeft");
        });
      }
      expect(planContactSheetCalls).toBe(0);

      // Small sheet preview (6 frames <= 6) uses full-res URLs.
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="burst-stage-mode-sheet"]')?.click();
      });
      const smallSrcs = [...host.querySelectorAll<HTMLImageElement>('[data-testid="burst-sheet-tile"] > img')].map(
        (img) => img.getAttribute("src") ?? ""
      );
      expect(smallSrcs).toHaveLength(6);
      expect(smallSrcs.every((src) => !src.endsWith("/thumb"))).toBe(true);

      // Select all 20 frames (> 6): sheet preview switches to /thumb URLs so Chromium doesn't decode 20 full 5K PNGs.
      await act(async () => {
        key("a");
      });
      const largeSrcs = [...host.querySelectorAll<HTMLImageElement>('[data-testid="burst-sheet-tile"] > img')].map(
        (img) => img.getAttribute("src") ?? ""
      );
      expect(largeSrcs).toHaveLength(20);
      expect(largeSrcs.every((src) => src.endsWith("/thumb"))).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
