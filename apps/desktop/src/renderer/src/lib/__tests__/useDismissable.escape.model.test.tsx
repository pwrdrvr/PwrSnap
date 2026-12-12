// Model test: one physical Escape press, however it is delivered, closes
// exactly one overlay — the owner — or, with none open, reaches the app once.
//
// The region selector is where this matters: main holds Escape as a global
// shortcut and forwards it over IPC, and a focused selector ALSO receives
// the press as a keydown, in either order. The "app" below is wired exactly
// as RegionSelector wires its Escape: a window keydown handler with a
// de-dupe window, and a forwarded handler that asks
// `dismissForwardedEscape` first and arms the same de-dupe when it is spent.
//
// Oracle, per press: if any overlay was open, the newest one (focus is on
// <body>, so the newest owns the key) closed and nothing else changed;
// otherwise exactly one app Escape ran. Presses are at least 60 ms apart (a
// person cannot press Escape twice faster), and the two copies of one press
// land within 40 ms of each other.

import fc from "fast-check";
import { act, createElement, useRef, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { __resetEscapeClaimForTests, dismissForwardedEscape, useDismissable } from "../useDismissable";

/** RegionSelector's ESCAPE_DEDUPE_MS. */
const DEDUPE_MS = 50;
const OVERLAYS = 3;

let clock = 1_000;
let appEscapes = 0;
let appLast = Number.NEGATIVE_INFINITY;

function appEscape(): void {
  const now = performance.now();
  if (now - appLast < DEDUPE_MS) return;
  appLast = now;
  appEscapes += 1;
}

function forwardedEscape(): void {
  if (dismissForwardedEscape(DEDUPE_MS)) {
    appLast = performance.now();
    return;
  }
  appEscape();
}

function onAppKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape") appEscape();
}

function Overlay({ id, open, onClose }: { id: number; open: boolean; onClose: (id: number) => void }): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  useDismissable({ open, onDismiss: () => onClose(id), surfaceRef: ref });
  return open ? createElement("div", { ref, "data-overlay": id }) : null;
}

let setOpenRef: ((next: (prev: number[]) => number[]) => void) | null = null;

function Host(): ReactElement {
  // Open overlays, oldest first.
  const [open, setOpen] = useState<number[]>([]);
  setOpenRef = setOpen;
  const close = (id: number): void => setOpen((prev) => prev.filter((x) => x !== id));
  return createElement(
    "div",
    null,
    Array.from({ length: OVERLAYS }, (_, id) => createElement(Overlay, { key: id, id, open: open.includes(id), onClose: close }))
  );
}

function openInDom(): number[] {
  return [...document.querySelectorAll<HTMLElement>("[data-overlay]")].map((el) => Number(el.dataset.overlay)).sort();
}

type Delivery = "keydown" | "forwarded";
type Command =
  | { kind: "open"; id: number }
  | { kind: "press"; copies: readonly Delivery[]; gap: number; after: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("open" as const), id: fc.nat({ max: OVERLAYS - 1 }) }),
  fc.record({
    kind: fc.constant("press" as const),
    copies: fc.constantFrom<readonly Delivery[]>(
      ["keydown"],
      ["forwarded"],
      ["keydown", "forwarded"],
      ["forwarded", "keydown"]
    ),
    gap: fc.integer({ min: 0, max: 40 }),
    after: fc.integer({ min: 60, max: 400 })
  })
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  window.addEventListener("keydown", onAppKeyDown);
});

afterEach(() => {
  window.removeEventListener("keydown", onAppKeyDown);
  vi.restoreAllMocks();
});

async function run(commands: readonly Command[]): Promise<void> {
  clock += 10_000; // clear any de-dupe window left by an earlier run
  __resetEscapeClaimForTests();
  appEscapes = 0;
  appLast = Number.NEGATIVE_INFINITY;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(Host)));
  // The model: open overlays in open order, and the app's Escape count.
  const model: number[] = [];
  let modelApp = 0;
  try {
    for (const c of commands) {
      if (c.kind === "open") {
        if (model.includes(c.id)) continue;
        model.push(c.id);
        await act(async () => setOpenRef!((prev) => [...prev, c.id]));
      } else {
        if (model.length > 0) model.pop();
        else modelApp += 1;
        for (const [i, copy] of c.copies.entries()) {
          if (i > 0) clock += c.gap;
          await act(async () => {
            if (copy === "forwarded") forwardedEscape();
            else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          });
        }
        clock += c.after;
      }
      expect(openInDom()).toEqual([...model].sort());
      expect(appEscapes).toBe(modelApp);
    }
  } finally {
    await act(async () => root!.unmount());
    container.remove();
  }
}

describe("useDismissable — one Escape press, one effect", () => {
  test("any open order and any delivery of each press", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 14 }), run), { numRuns: 300 });
  });

  // Shrunk counterexamples, pinned by name.
  test("two overlays, one press delivered keydown then forwarded: only the newest closes", async () => {
    await run([
      { kind: "open", id: 0 },
      { kind: "open", id: 1 },
      { kind: "press", copies: ["keydown", "forwarded"], gap: 0, after: 60 }
    ]);
  });

  test("two overlays, one press delivered forwarded then keydown: only the newest closes", async () => {
    await run([
      { kind: "open", id: 0 },
      { kind: "open", id: 1 },
      { kind: "press", copies: ["forwarded", "keydown"], gap: 0, after: 60 }
    ]);
  });
});
