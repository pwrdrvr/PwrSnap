import { describe, expect, test, vi } from "vitest";
import fc from "fast-check";
import {
  INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS,
  createInteractiveCaptureHotkeyGate
} from "../interactive-capture-hotkey-gate";

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("interactive capture hotkey gate", () => {
  test("starts an accepted task inside the initiating callback", async () => {
    const order: string[] = [];
    const gate = createInteractiveCaptureHotkeyGate();

    const decision = gate.tryStart(async () => {
      order.push("task_started");
    });
    order.push("try_start_returned");

    expect(order).toEqual(["task_started", "try_start_returned"]);
    if (decision.status === "accepted") await decision.completion;
  });

  test("one native callback burst starts exactly one capture task", async () => {
    let nowMs = 1_000;
    const pending = deferred();
    const task = vi.fn(() => pending.promise);
    const gate = createInteractiveCaptureHotkeyGate({ now: () => nowMs });

    const first = gate.tryStart(task);
    expect(first).toMatchObject({
      status: "accepted",
      reason: "leading_edge",
      ageMs: null
    });

    nowMs = 1_300;
    expect(gate.tryStart(task)).toEqual({
      status: "suppressed",
      reason: "active",
      ageMs: 300
    });
    nowMs = 1_600;
    expect(gate.tryStart(task)).toEqual({
      status: "suppressed",
      reason: "active",
      ageMs: 600
    });

    expect(task).toHaveBeenCalledOnce();
    pending.resolve();
    if (first.status === "accepted") await first.completion;
  });

  test("a re-press beyond the debounce while a picker is active is reported, not ignored", async () => {
    let nowMs = 2_000;
    const pending = deferred();
    const task = vi.fn(() => pending.promise);
    const gate = createInteractiveCaptureHotkeyGate({ now: () => nowMs });
    const first = gate.tryStart(task);

    // The user presses the hotkey again to get out of the picker.
    nowMs += 5_000;
    expect(gate.tryStart(task)).toEqual({
      status: "repressed",
      reason: "active",
      ageMs: 5_000
    });
    // That re-press's own duplicate callbacks are one chord.
    nowMs += INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS - 1;
    expect(gate.tryStart(task)).toMatchObject({ status: "suppressed", reason: "active" });

    // The cancel lands; a duplicate still inside the re-press's debounce
    // must not open a fresh picker.
    pending.resolve();
    if (first.status === "accepted") await first.completion;
    expect(gate.tryStart(task)).toMatchObject({ status: "suppressed", reason: "debounce" });
    nowMs += 1;
    const next = gate.tryStart(async () => undefined);
    expect(next.status).toBe("accepted");
    if (next.status === "accepted") await next.completion;
    expect(task).toHaveBeenCalledOnce();
  });

  test("a fast exit still suppresses the rest of the callback burst", async () => {
    let nowMs = 10_000;
    const task = vi.fn(async () => undefined);
    const gate = createInteractiveCaptureHotkeyGate({ now: () => nowMs });
    const first = gate.tryStart(task);
    if (first.status === "accepted") await first.completion;

    nowMs += INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS - 1;
    expect(gate.tryStart(task)).toEqual({
      status: "suppressed",
      reason: "debounce",
      ageMs: INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS - 1
    });

    nowMs += 1;
    const next = gate.tryStart(task);
    expect(next.status).toBe("accepted");
    if (next.status === "accepted") await next.completion;
    expect(task).toHaveBeenCalledTimes(2);
  });

  test("rejects invalid debounce configuration", () => {
    expect(() =>
      createInteractiveCaptureHotkeyGate({ debounceMs: -1 })
    ).toThrow(RangeError);
    expect(() =>
      createInteractiveCaptureHotkeyGate({ debounceMs: Number.NaN })
    ).toThrow(RangeError);
  });

  // Property: whatever the press timing and however long captures run,
  //  1. at most one capture task is ever active;
  //  2. one chord acts at most once: two actions (a start or a re-press)
  //     are never closer than the debounce;
  //  3. the escape hatch: a press while a task is active, with no action
  //     in the debounce before it, is reported as a re-press — never
  //     silently suppressed.
  test("generated press and completion orders keep the gate's promises", async () => {
    type Step = { kind: "press" | "finish"; dtMs: number };
    const step = fc.record({
      kind: fc.constantFrom<Step["kind"]>("press", "press", "finish"),
      dtMs: fc.oneof(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 5_000 }))
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        let nowMs = 0;
        const gate = createInteractiveCaptureHotkeyGate({ now: () => nowMs });
        const running: Array<() => void> = [];
        let active = 0;
        let lastActionAtMs: number | null = null;
        for (const s of steps) {
          nowMs += s.dtMs;
          if (s.kind === "finish") {
            running.shift()?.();
            await Promise.resolve();
            await Promise.resolve();
            continue;
          }
          const wasActive = active > 0;
          const quiet = lastActionAtMs === null || nowMs - lastActionAtMs >= INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS;
          const decision = gate.tryStart(
            () =>
              new Promise<void>((resolve) => {
                active += 1;
                expect(active, "at most one capture task at a time").toBe(1);
                running.push(() => {
                  active -= 1;
                  resolve();
                });
              })
          );
          if (decision.status !== "suppressed") {
            if (lastActionAtMs !== null) {
              expect(nowMs - lastActionAtMs, "one chord acts once").toBeGreaterThanOrEqual(
                INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS
              );
            }
            lastActionAtMs = nowMs;
          }
          if (wasActive && quiet) {
            expect(decision.status, "a deliberate re-press is never swallowed").toBe("repressed");
          }
          if (decision.status === "accepted") void decision.completion;
        }
        for (const finish of running.splice(0)) finish();
      }),
      { numRuns: 300 }
    );
  });
});
