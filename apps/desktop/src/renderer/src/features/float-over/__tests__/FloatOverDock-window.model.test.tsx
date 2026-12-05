// Model test: what the user SEES of the edge tabs while the pointer comes
// and goes, with main applying each window layout LATE, as it does: the
// renderer redraws at once, the window moves a few frames later.
//
// Promises:
//   1. The tabs never move on screen without a drag. On screen, the stack
//      is at window top + its offset in the window. The offset is drawn
//      now; the window top follows main's last applied layout. If the
//      offset changes while the window has not moved yet, the tabs jump
//      (the "pop" on peek open, close and tab switch).
//   2. Once the pointer has left the tabs and the card, the tabs only go
//      in: `is-out` never comes back without the pointer coming back.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { CaptureRecord } from "@pwrsnap/shared";
import { FloatOverDock } from "../FloatOverDock";
import type { DockItem } from "../float-over-dock-model";
import { PEEK_CARD_HEIGHT, PEEK_CLOSE_MS, PEEK_INTENT_MS } from "../float-over-dock-peek";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  window.pwrsnapApi = {
    dispatch: vi.fn(async () => ({ ok: true, value: { metrics: [] } })),
    on: () => () => undefined
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as { pwrsnapApi?: unknown }).pwrsnapApi;
});

function item(n: number): DockItem {
  const record = {
    id: `cap_${n}`, kind: "image", captured_at: "2026-12-04T10:00:00.000Z",
    width_px: 1440, height_px: 900, device_pixel_ratio: 1, byte_size: 1000,
    edits_version: 0, source_app_name: "Cereal Box", video: null, deleted_at: null
  } as unknown as CaptureRecord;
  return { captureId: `cap_${n}`, addedAt: n, record, enrichment: null, awaitingFirstRun: false };
}

type Where = { readonly kind: "tab"; readonly i: number } | { readonly kind: "card" } | { readonly kind: "away" };
type Step = { readonly to: Where; readonly dwell: number };

const whereArb = (tabs: number): fc.Arbitrary<Where> =>
  fc.oneof(
    { weight: 5, arbitrary: fc.integer({ min: 0, max: tabs - 1 }).map((i): Where => ({ kind: "tab", i })) },
    { weight: 2, arbitrary: fc.constant<Where>({ kind: "card" }) },
    { weight: 2, arbitrary: fc.constant<Where>({ kind: "away" }) }
  );
const dwellArb = fc.oneof(
  fc.integer({ min: 0, max: 40 }),
  fc.integer({ min: PEEK_INTENT_MS - 30, max: PEEK_INTENT_MS + 60 }),
  fc.integer({ min: 0, max: 600 })
);

/** Main applies a layout this long after the renderer drew it. */
const MAIN_LAG_MS = 16;

async function run(tabs: number, room: { above: number; below: number }, steps: readonly Step[]): Promise<void> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const items = Array.from({ length: tabs }, (_, n) => item(n));
  // The stack's home on screen. Main keeps it there (floatOverDockWindowBounds).
  const STACK_Y = 1000;
  let windowY = STACK_Y;
  let pending: { at: number; y: number }[] = [];
  let now = 0;
  let lastPostedTop = 0;
  const drawn = (): { stackTop: number; out: boolean; card: boolean } => {
    const fod = container.querySelector<HTMLElement>(".fod")!;
    return {
      stackTop: Number(fod.dataset.stackTop ?? 0),
      out: fod.classList.contains("is-out"),
      card: container.querySelector(".fod-peek") !== null
    };
  };
  // The host posts on every layout change; main applies it MAIN_LAG_MS later.
  const sample = (where: Where, awaySince: number | null, wasOutWhileAway: { v: boolean }): void => {
    const d = drawn();
    if (d.stackTop !== lastPostedTop) {
      lastPostedTop = d.stackTop;
      pending.push({ at: now + MAIN_LAG_MS, y: STACK_Y - d.stackTop });
    }
    const due = pending.filter((p) => p.at <= now);
    if (due.length > 0) windowY = due[due.length - 1]!.y;
    pending = pending.filter((p) => p.at > now);
    // 1. On screen, the stack never leaves home.
    expect({ at: now, where: where.kind, screenY: windowY + d.stackTop }).toEqual({
      at: now, where: where.kind, screenY: STACK_Y
    });
    // 2. Away, the tabs only go in.
    if (awaySince !== null && !d.card) {
      if (!d.out) wasOutWhileAway.v = false;
      else if (!wasOutWhileAway.v) throw new Error(`tabs popped back out at ${now}ms, away since ${awaySince}ms`);
    }
  };
  try {
    await act(async () => {
      root.render(createElement(FloatOverDock, {
        items, overflowCount: 0, side: "right", room,
        onOpen: () => undefined, onMore: () => undefined,
        onOpenFull: () => undefined, onTrash: () => undefined
      }));
    });
    const stack = (): HTMLElement => container.querySelector<HTMLElement>(".fod__stack")!;
    const tab = (i: number): HTMLElement => container.querySelectorAll<HTMLElement>(".fod-tab")[i]!;
    const card = (): HTMLElement | null => container.querySelector<HTMLElement>(".fod-peek");
    const fire = async (el: Element | null, type: "mouseover" | "mouseout", related: Element | null): Promise<void> => {
      if (el === null) return;
      await act(async () => {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: related }));
      });
    };
    let where: Where = { kind: "away" };
    let awaySince: number | null = 0;
    const wasOut = { v: false };
    for (const step of steps) {
      // The card only exists while it is open; elsewhere is away.
      const to: Where = step.to.kind === "card" && card() === null ? { kind: "away" } : step.to;
      if (JSON.stringify(to) !== JSON.stringify(where)) {
        const fromEl = where.kind === "tab" ? tab(where.i) : where.kind === "card" ? card() : null;
        const toEl = to.kind === "tab" ? tab(to.i) : to.kind === "card" ? card() : null;
        await fire(fromEl, "mouseout", toEl ?? document.body);
        if (where.kind === "tab" && to.kind !== "tab") await fire(stack(), "mouseout", toEl ?? document.body);
        if (to.kind === "tab" && where.kind !== "tab") await fire(stack(), "mouseover", fromEl ?? document.body);
        await fire(toEl, "mouseover", fromEl ?? document.body);
        where = to;
        awaySince = to.kind === "away" ? now : null;
        wasOut.v = drawn().out;
      }
      sample(where, awaySince, wasOut);
      // Advance in frames so every layout the user could see is checked.
      // One frame at 60 Hz.
      for (let t = 0; t < step.dwell; t += 16) {
        await act(async () => {
          vi.advanceTimersByTime(16);
        });
        now += 16;
        sample(where, awaySince, wasOut);
      }
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

test("the tabs never jump and never pop back out (room below the stack)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }).chain((tabs) =>
        fc.tuple(fc.constant(tabs), fc.array(fc.record({ to: whereArb(tabs), dwell: dwellArb }), { maxLength: 14 }))
      ),
      fc.integer({ min: 0, max: 600 }),
      async ([tabs, steps], above) => {
        // Enough room below the stack's top for the card: the common case,
        // and the default placement (30% down the screen).
        await run(tabs, { above, below: PEEK_CARD_HEIGHT }, steps);
      }
    ),
    { numRuns: 50 }
  );
}, 30_000);

test("regression: resting on the top tab, then leaving, does not jump the tabs", async () => {
  await run(3, { above: 400, below: 400 }, [
    { to: { kind: "tab", i: 0 }, dwell: PEEK_INTENT_MS + 40 },
    { to: { kind: "away" }, dwell: PEEK_CLOSE_MS + 400 }
  ]);
});

test("regression: switching tabs with the card open does not jump the tabs", async () => {
  await run(3, { above: 400, below: 400 }, [
    { to: { kind: "tab", i: 0 }, dwell: PEEK_INTENT_MS + 40 },
    { to: { kind: "tab", i: 2 }, dwell: 40 }
  ]);
});

// Work per gesture: sweeping the pointer across the tabs with a card open
// swaps the card for every tab. Reading the export strategy is settings
// work that does not change per snap, so it must not repeat per swap.
test.each([1, 2, 4])("a sweep across %i tab switches reads settings once", async (switches) => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const items = Array.from({ length: 5 }, (_, n) => item(n));
  try {
    await act(async () => {
      root.render(createElement(FloatOverDock, {
        items, overflowCount: 0, side: "right", room: { above: 400, below: 400 },
        onOpen: () => undefined, onMore: () => undefined,
        onOpenFull: () => undefined, onTrash: () => undefined
      }));
    });
    const tab = (i: number): HTMLElement => container.querySelectorAll<HTMLElement>(".fod-tab")[i]!;
    await act(async () => {
      tab(0).dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      vi.advanceTimersByTime(PEEK_INTENT_MS + 10);
    });
    for (let i = 1; i <= switches; i += 1) {
      await act(async () => {
        tab(i - 1).dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: tab(i) }));
        tab(i).dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: tab(i - 1) }));
      });
      expect(container.querySelector(".fod-peek")?.getAttribute("data-capture-id")).toBe(`cap_${i}`);
    }
    const dispatch = window.pwrsnapApi!.dispatch as ReturnType<typeof vi.fn>;
    const reads = dispatch.mock.calls.filter(([name]) => name === "settings:read").length;
    expect(reads).toBeLessThanOrEqual(1);
    // One metrics read per snap shown, not more.
    const metrics = dispatch.mock.calls.filter(([name]) => name === "capture:presetMetrics").length;
    expect(metrics).toBe(switches + 1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
