// Model-based tests for the edge-tab peek: the hover-intent state machine
// driven by a simulated pointer and clock, and the card's geometry. The
// rules under test are the ones the design states in time, not in events:
//
//   - a card opens only after the pointer has RESTED on one tab for
//     PEEK_INTENT_MS (or, with a card already open, at once on another tab);
//   - a card never closes while the pointer is on a tab or on the card;
//   - out of both for PEEK_CLOSE_MS, it is closed;
//   - with the pointer on a tab, an open card shows that tab's snap.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  PEEK_CARD_HEIGHT,
  PEEK_CARD_WIDTH,
  PEEK_GAP,
  PEEK_CLOSE_MS,
  PEEK_IDLE,
  PEEK_INTENT_MS,
  peekLayout,
  peekReducer,
  peekTimer,
  type PeekEvent,
  type PeekState
} from "../float-over-dock-peek";

const TABS = ["a", "b", "c", "d"] as const;
type Where = (typeof TABS)[number] | "card" | "none";
type Step =
  | { readonly kind: "move"; readonly to: Where; readonly dwell: number }
  | { readonly kind: "press"; readonly dwell: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 9,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      to: fc.constantFrom<Where>(...TABS, "card", "none"),
      // Around both thresholds, plus long rests.
      dwell: fc.oneof(
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: PEEK_CLOSE_MS - 20, max: PEEK_INTENT_MS + 20 }),
        fc.integer({ min: 0, max: 900 })
      )
    })
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("press" as const), dwell: fc.integer({ min: 0, max: 400 }) })
  }
);

type Sim = {
  state: PeekState;
  now: number;
  timer: { at: number; event: PeekEvent } | null;
  where: Where;
  /** When the pointer arrived where it is. */
  since: number;
};

function send(sim: Sim, event: PeekEvent, check: (before: PeekState, after: PeekState, sim: Sim) => void): void {
  const before = sim.state;
  const after = peekReducer(before, event);
  sim.state = after;
  if (after !== before) {
    const timer = peekTimer(after);
    sim.timer = timer === null ? null : { at: sim.now + timer.ms, event: timer.event };
  }
  check(before, after, sim);
}

/** Advance the clock, firing the state's timer when it comes due. */
function advance(sim: Sim, ms: number, check: (before: PeekState, after: PeekState, sim: Sim) => void): void {
  const end = sim.now + ms;
  while (sim.timer !== null && sim.timer.at <= end) {
    sim.now = sim.timer.at;
    const event = sim.timer.event;
    sim.timer = null;
    send(sim, event, check);
  }
  sim.now = end;
}

function run(steps: readonly Step[]): void {
  const sim: Sim = { state: PEEK_IDLE, now: 0, timer: null, where: "none", since: 0 };
  const check = (before: PeekState, after: PeekState, s: Sim): void => {
    // Opening from not-open needs a full rest on that tab.
    if (before.kind !== "open" && after.kind === "open") {
      expect(s.where).toBe(after.id);
      expect(s.now - s.since).toBeGreaterThanOrEqual(PEEK_INTENT_MS);
    }
    // Never closed with the pointer on a tab or the card, except a press.
    if (before.kind === "open" && after.kind === "idle" && s.where !== "none") {
      throw new Error(`closed with the pointer on ${s.where}`);
    }
  };
  for (const step of steps) {
    if (step.kind === "press") {
      if (TABS.includes(sim.where as (typeof TABS)[number])) {
        send(sim, { type: "press" }, () => undefined);
        // The press ends this rest: the card stays shut until the
        // pointer comes onto a tab again.
        sim.since = Number.POSITIVE_INFINITY;
      }
    } else {
      // The card exists only while a card is open.
      const to: Where = step.to === "card" && sim.state.kind !== "open" ? "none" : step.to;
      if (to !== sim.where) {
        if (sim.where !== "none") send(sim, { type: "leave" }, check);
        sim.where = to;
        sim.since = sim.now;
        if (to === "card") send(sim, { type: "card-enter" }, check);
        else if (to !== "none") send(sim, { type: "tab-enter", id: to }, check);
      }
    }
    advance(sim, step.dwell, check);
    // After the step's dwell, the rules that hold over time.
    const rested = sim.now - sim.since;
    if (sim.state.kind === "open" && TABS.includes(sim.where as (typeof TABS)[number])) {
      expect(sim.state.id).toBe(sim.where);
    }
    if (sim.where === "none" && rested >= PEEK_CLOSE_MS) {
      expect(sim.state.kind).toBe("idle");
    }
    if (step.kind === "move" && TABS.includes(sim.where as (typeof TABS)[number]) && rested >= PEEK_INTENT_MS) {
      expect(sim.state).toEqual({ kind: "open", id: sim.where, inside: "tab" });
    }
  }
}

describe("peek hover intent", () => {
  test("opens only after a rest, swaps at once, closes only from outside", () => {
    fc.assert(fc.property(fc.array(stepArb, { maxLength: 40 }), (steps) => run(steps)), {
      numRuns: 600
    });
  });

  test("sweeping across the tabs opens nothing", () => {
    const steps: Step[] = TABS.map((to) => ({ kind: "move", to, dwell: PEEK_INTENT_MS - 1 }));
    const sim = { state: PEEK_IDLE as PeekState };
    for (const step of steps) {
      if (step.kind !== "move" || step.to === "card" || step.to === "none") continue;
      sim.state = peekReducer(peekReducer(sim.state, { type: "leave" }), { type: "tab-enter", id: step.to });
    }
    expect(sim.state.kind).toBe("pending");
    run(steps);
  });

  test("a card for a snap that left the dock goes", () => {
    const open: PeekState = { kind: "open", id: "b", inside: "card" };
    expect(peekReducer(open, { type: "items", ids: ["a", "c"] })).toEqual(PEEK_IDLE);
    expect(peekReducer(open, { type: "items", ids: ["a", "b"] })).toBe(open);
  });

  test("a stale intent timer for another tab does nothing", () => {
    const pending: PeekState = { kind: "pending", id: "b" };
    expect(peekReducer(pending, { type: "intent-elapsed", id: "a" })).toBe(pending);
  });
});

describe("peek layout", () => {
  const geometry = fc
    .record({
      tabs: fc.integer({ min: 1, max: 6 }),
      index: fc.nat(),
      roomAbove: fc.integer({ min: 0, max: 1400 }),
      roomBelow: fc.integer({ min: 0, max: 1400 })
    })
    .map(({ tabs, index, roomAbove, roomBelow }) => {
      const stackHeight = tabs * 54 + (tabs - 1) * 6;
      const tab = index % tabs;
      return { stackHeight, tabTop: tab * 60, roomAbove, roomBelow };
    });

  test("the window holds the stack and the card and stays inside the work area", () => {
    fc.assert(
      fc.property(geometry, ({ stackHeight, tabTop, roomAbove, roomBelow }) => {
        const layout = peekLayout({ stackWidth: 84, stackHeight, tabTop, tabHeight: 54, roomAbove, roomBelow });
        // Nothing see-through on the card's far side: leaving the card
        // outward is a real window exit, which the page always sees.
        expect(layout.width).toBe(84 + PEEK_GAP + PEEK_CARD_WIDTH);
        // Stack and card are inside the window.
        expect(layout.stackTop).toBeGreaterThanOrEqual(0);
        expect(layout.stackTop + stackHeight).toBeLessThanOrEqual(layout.height);
        expect(layout.cardTop).toBeGreaterThanOrEqual(0);
        expect(layout.cardTop + PEEK_CARD_HEIGHT).toBeLessThanOrEqual(layout.height);
        // The window never reaches past the room around the stack, so
        // main never has to clamp it (and move the tabs with it).
        const fits = stackHeight + roomAbove + roomBelow >= PEEK_CARD_HEIGHT;
        if (fits) {
          expect(layout.stackTop).toBeLessThanOrEqual(roomAbove);
          expect(layout.height - layout.stackTop - stackHeight).toBeLessThanOrEqual(roomBelow);
        }
        // The nub stays on the card, and points at the tab when it can.
        expect(layout.nubTop).toBeGreaterThanOrEqual(14);
        expect(layout.nubTop).toBeLessThanOrEqual(PEEK_CARD_HEIGHT - 14);
        const tabCentreInCard = layout.stackTop + tabTop + 27 - layout.cardTop;
        if (tabCentreInCard >= 14 && tabCentreInCard <= PEEK_CARD_HEIGHT - 14) {
          expect(Math.abs(layout.nubTop - tabCentreInCard)).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: 1000 }
    );
  });

  // Main moves the window a few frames after the renderer draws, so the
  // stack's offset in the window must not depend on which tab the card is
  // for: any change draws the tabs off their spot until the window moves.
  test("the stack's offset in the window does not depend on the tab", () => {
    fc.assert(
      fc.property(geometry, fc.nat(), ({ stackHeight, roomAbove, roomBelow }, other) => {
        const tabs = (stackHeight + 6) / 60;
        const at = (tab: number) =>
          peekLayout({ stackWidth: 84, stackHeight, tabTop: tab * 60, tabHeight: 54, roomAbove, roomBelow });
        expect(at(other % tabs).stackTop).toBe(at(0).stackTop);
        // With room below the stack's top, the window never grows above it.
        if (stackHeight + roomBelow >= PEEK_CARD_HEIGHT) expect(at(other % tabs).stackTop).toBe(0);
      }),
      { numRuns: 1000 }
    );
  });

  test("with room below, a lower tab's card centres on it", () => {
    const layout = peekLayout({ stackWidth: 84, stackHeight: 234, tabTop: 180, tabHeight: 54, roomAbove: 500, roomBelow: 500 });
    expect(layout.stackTop).toBe(0);
    expect(layout.cardTop + PEEK_CARD_HEIGHT / 2).toBe(180 + 27);
  });
});
