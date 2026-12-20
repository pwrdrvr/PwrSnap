// The Burst card's open/close state machine, under generated interleavings
// on a fake clock.
//
// The rule: the card opens once the pointer has rested in Burst's wrapper
// (button, card, bridge) for BURST_CARD_OPEN_MS, closes once it has been
// out of it for BURST_CARD_CLOSE_MS, reopens at once on re-entry inside
// that grace, and is never open while Burst is refused or the selector is
// hidden. Escape closes it. Clicking Burst always chooses Burst, whatever
// the card is doing.
//
// Real component: BurstModeButton, with React's own enter/leave synthesis
// from pointerover/pointerout and the real useDismissable Escape owner.
// Modeled: the pointer, as boundary events — entering and leaving the
// wrapper from outside, and moving between the button and the card inside
// it (which must not count as leaving); the clock; `usable` flipping (a
// second pick refuses Burst); the pre-warmed selector going hidden, which
// delivers no pointerleave. The oracle is an independent model of the two
// timers.
//
// What the pointer is OVER — whether the card's bridge covers a control —
// is layout, which jsdom does not do: BurstModeButton.hit.test.ts checks
// that in Chromium.

import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import { BURST_OPTIONS_DEFAULT, type BurstOptions } from "@pwrsnap/shared";
import { BURST_CARD_CLOSE_MS, BURST_CARD_OPEN_MS, BurstModeButton } from "../BurstModeButton";

type Step =
  | { readonly kind: "enter" }
  | { readonly kind: "leave" }
  /** Button ↔ card inside the wrapper: no boundary of the wrapper is crossed. */
  | { readonly kind: "within" }
  | { readonly kind: "wait"; readonly ms: number }
  | { readonly kind: "escape" }
  | { readonly kind: "usable"; readonly value: boolean }
  | { readonly kind: "hidden"; readonly value: boolean }
  | { readonly kind: "clickBurst" }
  | { readonly kind: "clickRate"; readonly at: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Step>({ kind: "enter" }) },
  { weight: 3, arbitrary: fc.constant<Step>({ kind: "leave" }) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: "within" }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("wait" as const),
      // Weighted to the timers' edges: a delay that is off by a few ms
      // only shows in a wait that ends just short of it.
      ms: fc.oneof(
        fc.integer({ min: 0, max: 50 }),
        fc.constantFrom(
          BURST_CARD_CLOSE_MS - 1,
          BURST_CARD_CLOSE_MS,
          BURST_CARD_OPEN_MS - 1,
          BURST_CARD_OPEN_MS
        ),
        fc.integer({ min: BURST_CARD_CLOSE_MS - 50, max: BURST_CARD_OPEN_MS + 20 }),
        fc.integer({ min: 0, max: 1000 })
      )
    })
  },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "escape" }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("usable" as const), value: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("hidden" as const), value: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: "clickBurst" }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("clickRate" as const), at: fc.nat(3) }) }
);

/** The oracle: the two timers, independent of the component's code. */
type Model = {
  now: number;
  hovered: boolean;
  /** Where the pointer is inside the wrapper, for `within` moves. */
  on: "button" | "card";
  usable: boolean;
  hidden: boolean;
  open: boolean;
  pending: { readonly to: boolean; readonly at: number } | null;
  chosen: number;
  sets: number;
};

function settle(m: Model, until: number): void {
  if (m.pending !== null && m.pending.at <= until) {
    m.open = m.pending.to;
    m.pending = null;
  }
  m.now = until;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let hiddenFlag = false;

beforeEach(() => {
  vi.useFakeTimers();
  hiddenFlag = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hiddenFlag });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  // The jsdom default, so later files see a visible document.
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  vi.useRealTimers();
});

async function run(steps: readonly Step[]): Promise<void> {
  const counts = { chosen: 0, sets: 0 };
  let options: BurstOptions = BURST_OPTIONS_DEFAULT;
  let usable = true;
  const render = (): void => {
    root!.render(
      <BurstModeButton
        pressed={false}
        usable={usable}
        options={options}
        onChoose={() => {
          counts.chosen += 1;
        }}
        onSet={(next) => {
          counts.sets += 1;
          options = next;
          render();
        }}
      >
        B
      </BurstModeButton>
    );
  };
  await act(async () => {
    root = createRoot(container!);
    render();
  });
  const wrapper = (): HTMLElement => container!.querySelector<HTMLElement>(".region-hud__burst")!;
  const button = (): HTMLElement => container!.querySelector<HTMLElement>("button")!;
  const card = (): HTMLElement | null =>
    container!.querySelector<HTMLElement>('[data-testid="region-hud-burst-card"]');

  const m: Model = {
    now: 0,
    hovered: false,
    on: "button",
    usable: true,
    hidden: false,
    open: false,
    pending: null,
    chosen: 0,
    sets: 0
  };
  const trace: string[] = [];

  for (const step of steps) {
    trace.push(JSON.stringify(step));
    switch (step.kind) {
      case "enter": {
        if (m.hovered || m.hidden) continue;
        await act(async () => {
          button().dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }));
        });
        m.hovered = true;
        m.on = "button";
        if (m.usable) m.pending = { to: true, at: m.now + (m.open ? 0 : BURST_CARD_OPEN_MS) };
        break;
      }
      case "leave": {
        if (!m.hovered || m.hidden) continue;
        const from = m.on === "card" && card() !== null ? card()! : button();
        await act(async () => {
          from.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
        });
        m.hovered = false;
        m.pending = { to: false, at: m.now + BURST_CARD_CLOSE_MS };
        break;
      }
      case "within": {
        // Only possible with the card there to move to (or back from).
        if (!m.hovered || m.hidden || card() === null) continue;
        const [from, to] = m.on === "button" ? [button(), card()!] : [card()!, button()];
        await act(async () => {
          from.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: to }));
          to.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: from }));
        });
        m.on = m.on === "button" ? "card" : "button";
        break;
      }
      case "wait": {
        await act(async () => {
          vi.advanceTimersByTime(step.ms);
        });
        settle(m, m.now + step.ms);
        break;
      }
      case "escape": {
        if (m.hidden) continue;
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        m.open = false;
        break;
      }
      case "usable": {
        if (m.usable === step.value) continue;
        usable = step.value;
        await act(async () => {
          render();
        });
        m.usable = step.value;
        if (!step.value) {
          m.open = false;
          m.pending = null;
        }
        break;
      }
      case "hidden": {
        if (m.hidden === step.value) continue;
        hiddenFlag = step.value;
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        m.hidden = step.value;
        if (step.value) {
          // Hidden: no pointerleave ever comes, and the pointer is gone.
          m.open = false;
          m.pending = null;
          m.hovered = false;
        }
        break;
      }
      case "clickBurst": {
        if (!m.hovered || m.hidden || m.on !== "button") continue;
        await act(async () => {
          button().click();
        });
        m.chosen += 1;
        break;
      }
      case "clickRate": {
        const c = card();
        if (c === null || !m.hovered || m.on !== "card") continue;
        const rates = c.querySelectorAll<HTMLButtonElement>('[data-testid^="region-hud-burst-rate-"]');
        await act(async () => {
          rates[step.at % rates.length]!.click();
        });
        m.sets += 1;
        break;
      }
    }
    const where = `after ${trace.join(" → ")}`;
    expect(card() !== null, where).toBe(m.open);
    expect(button().getAttribute("aria-expanded"), where).toBe(m.usable ? String(m.open) : null);
    expect(wrapper().dataset.cardOpen, where).toBe(String(m.open));
    if (m.open) {
      expect(m.usable && !m.hidden, where).toBe(true);
    }
    expect(counts.chosen, where).toBe(m.chosen);
    expect(counts.sets, where).toBe(m.sets);
  }
}

test("the card follows its timers through any interleaving of hover, time, Escape, refusal and hiding", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 30 }), async (steps) => {
      await run(steps);
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }),
    { numRuns: 300 }
  );
});

test("the report: hover, cross into the card, come back, click — Burst is chosen", async () => {
  await run([
    { kind: "enter" },
    { kind: "wait", ms: BURST_CARD_OPEN_MS },
    { kind: "within" },
    { kind: "wait", ms: 200 },
    { kind: "within" },
    { kind: "clickBurst" }
  ]);
});

test("leaving keeps the card for the whole grace, then closes it", async () => {
  await run([
    { kind: "enter" },
    { kind: "wait", ms: BURST_CARD_OPEN_MS },
    { kind: "leave" },
    { kind: "wait", ms: BURST_CARD_CLOSE_MS - 1 },
    { kind: "wait", ms: 1 }
  ]);
});

// Scaling rule: pointer traffic inside Burst's wrapper costs no renders.
// Sweeping the card's ten buttons, or going back and forth between the
// button and the card, crosses no wrapper boundary; leaving and coming
// back inside the close grace changes nothing on screen. Work counter:
// React commits of the button's subtree across n such moves, after the
// card is open, n = 10, 20, 40. Measured: 0 for the moves; 1 for the
// bounces at every n (React rendering once to confirm the first same-value
// `setOpen(true)` bails out) — a constant, never n.
test.each([10, 20, 40])("n = %i: moves inside the wrapper and leave/return bounces cost no per-event renders", async (n) => {
  let commits = 0;
  await act(async () => {
    root = createRoot(container!);
    root.render(
      <Profiler id="burst" onRender={() => (commits += 1)}>
        <BurstModeButton pressed={false} usable options={BURST_OPTIONS_DEFAULT} onChoose={() => {}} onSet={() => {}}>
          B
        </BurstModeButton>
      </Profiler>
    );
  });
  const button = container!.querySelector<HTMLElement>("button")!;
  await act(async () => {
    button.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }));
  });
  await act(async () => {
    vi.advanceTimersByTime(BURST_CARD_OPEN_MS);
  });
  const card = container!.querySelector<HTMLElement>('[data-testid="region-hud-burst-card"]')!;
  expect(card).not.toBeNull();
  const rows = [...card.querySelectorAll<HTMLElement>("button")];
  const opened = commits;

  // Sweep: button → card rows in turn → button, n hops.
  let from: HTMLElement = button;
  for (let i = 0; i < n; i += 1) {
    const to = i === n - 1 ? button : rows[i % rows.length]!;
    await act(async () => {
      from.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: to }));
      to.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: from }));
    });
    from = to;
  }
  expect(commits - opened, "moves inside the wrapper").toBe(0);

  // Bounce: out and back inside the grace, n times.
  for (let i = 0; i < n; i += 1) {
    await act(async () => {
      button.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      vi.advanceTimersByTime(BURST_CARD_CLOSE_MS - 10);
    });
    await act(async () => {
      button.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
  }
  expect(container!.querySelector('[data-testid="region-hud-burst-card"]')).not.toBeNull();
  expect(commits - opened, "leave/return bounces inside the grace").toBeLessThanOrEqual(1);
});
