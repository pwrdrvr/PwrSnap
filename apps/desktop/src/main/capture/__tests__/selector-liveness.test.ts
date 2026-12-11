import { describe, expect, test } from "vitest";
import {
  SELECTOR_ESCAPE_PROBE_TIMEOUT_MS,
  SELECTOR_LIVENESS_PING_INTERVAL_MS,
  SELECTOR_LIVENESS_TIMEOUT_MS,
  createSelectorLivenessMonitor,
  type SelectorLivenessLoss
} from "../selector-liveness";

// A hand-driven clock and timer queue, so a test can make main's own event
// loop late (a stall) — something vitest's fake timers never do.
function harness() {
  let nowMs = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const pings: Array<{ key: number; token: string }> = [];
  const losses: SelectorLivenessLoss[] = [];
  const monitor = createSelectorLivenessMonitor({
    now: () => nowMs,
    setTimer: (callback, ms) => {
      const id = ++nextId;
      timers.set(id, { at: nowMs + ms, callback });
      return id;
    },
    clearTimer: (handle) => timers.delete(handle as number),
    sendPing: (key, payload) => pings.push({ key, token: payload.token }),
    onLost: (loss) => losses.push(loss)
  });
  /** Advance to `toMs`, firing due timers on time — or, when main is
   *  `stalled`, all at `toMs`, late. */
  const runTo = (toMs: number, stalled = false): void => {
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= toMs)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      nowMs = stalled ? toMs : due[1].at;
      due[1].callback();
    }
    nowMs = toMs;
  };
  /** Main blocked until `toMs`: every due timer then fires late, at once. */
  const stallTo = (toMs: number): void => runTo(toMs, true);
  const lastToken = (key: number): string => pings.filter((p) => p.key === key).at(-1)!.token;
  return { monitor, pings, losses, runTo, stallTo, lastToken, now: () => nowMs };
}

describe("selector liveness monitor", () => {
  test("a surface that answers every ping is never lost", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    for (let ms = 0; ms < 60_000; ms += SELECTOR_LIVENESS_PING_INTERVAL_MS) {
      t.runTo(ms);
      expect(t.monitor.answer(1, { token: t.lastToken(1), screenUrl: "pwrsnap-screen://r/a" })).toBe(true);
    }
    expect(t.losses).toEqual([]);
  });

  test("a silent surface is lost within the timeout plus one ping interval", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    t.runTo(SELECTOR_LIVENESS_TIMEOUT_MS + SELECTOR_LIVENESS_PING_INTERVAL_MS);
    expect(t.losses).toMatchObject([{ key: 1, cause: "timeout", answered: false }]);
    expect(t.monitor.isWatching(1)).toBe(false);
  });

  test("an answer for another snapshot or an old token does not count", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    const token = t.lastToken(1);
    expect(t.monitor.answer(1, { token, screenUrl: "pwrsnap-screen://r/other" })).toBe(false);
    expect(t.monitor.answer(1, { token: "stale", screenUrl: "pwrsnap-screen://r/a" })).toBe(false);
    expect(t.monitor.answer(2, { token, screenUrl: "pwrsnap-screen://r/a" })).toBe(false);
    expect(t.monitor.answer(1, null)).toBe(false);
    t.runTo(SELECTOR_LIVENESS_TIMEOUT_MS + SELECTOR_LIVENESS_PING_INTERVAL_MS);
    expect(t.losses).toHaveLength(1);
  });

  test("Escape shortens the deadline to the probe timeout, and a re-watch cannot extend it", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    t.runTo(100);
    t.monitor.probe();
    // The surface's reveal watches it again for the same snapshot.
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    t.runTo(100 + SELECTOR_ESCAPE_PROBE_TIMEOUT_MS);
    expect(t.losses).toMatchObject([{ key: 1, cause: "escape_probe" }]);
  });

  test("an answer to a ping sent before Escape does not answer the Escape probe", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    // A ping is in flight when the user presses Escape...
    const beforeEscape = t.lastToken(1);
    t.runTo(200);
    t.monitor.probe();
    // ...and its answer lands after it. That proves nothing about the
    // Escape; the renderer dies before answering the probe's own ping.
    expect(t.monitor.answer(1, { token: beforeEscape, screenUrl: "pwrsnap-screen://r/a" })).toBe(false);
    t.runTo(200 + SELECTOR_ESCAPE_PROBE_TIMEOUT_MS);
    expect(t.losses).toMatchObject([{ key: 1, cause: "escape_probe" }]);
  });

  test("a renderer that answers the Escape probe keeps its session", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    t.monitor.probe();
    expect(t.monitor.answer(1, { token: t.lastToken(1), screenUrl: "pwrsnap-screen://r/a" })).toBe(true);
    t.runTo(SELECTOR_ESCAPE_PROBE_TIMEOUT_MS + 10);
    expect(t.losses).toEqual([]);
  });

  test("a stall in main is not blamed on the renderer", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    // Main blocks for 20 s; the renderer's answers are queued behind it.
    t.stallTo(20_000);
    expect(t.losses).toEqual([]);
    // Main reads the queued answer, and the session carries on.
    expect(t.monitor.answer(1, { token: t.lastToken(1), screenUrl: "pwrsnap-screen://r/a" })).toBe(true);
    t.runTo(30_000);
    expect(t.losses).toHaveLength(1); // nobody answered after that one
  });

  test("a main thread that is late on every tick still detects a dead renderer", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    // Every tick fires 400 ms late, forever; the renderer never answers.
    for (let ms = 0; ms <= 20_000 && t.losses.length === 0; ms += SELECTOR_LIVENESS_PING_INTERVAL_MS + 400) {
      t.stallTo(ms);
    }
    expect(t.losses).toHaveLength(1);
    expect(t.now()).toBeLessThanOrEqual(
      SELECTOR_LIVENESS_TIMEOUT_MS + 3 * (SELECTOR_LIVENESS_PING_INTERVAL_MS + 400)
    );
  });

  test("clear stops every timer and ping", () => {
    const t = harness();
    t.monitor.watch(1, "pwrsnap-screen://r/a");
    t.monitor.probe();
    t.monitor.clear();
    const pinged = t.pings.length;
    t.runTo(60_000);
    expect(t.losses).toEqual([]);
    expect(t.pings).toHaveLength(pinged);
  });
});
