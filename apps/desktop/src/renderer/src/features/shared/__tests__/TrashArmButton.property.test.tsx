// Move to Trash is two clicks and no dialog. The rule, as a model:
// a click confirms (moves the snap to Trash) only when the click before
// it armed the button, the pointer has not left it and it has not lost
// focus since, and less than TRASH_ARM_MS has passed. Every other click
// arms. Nothing else ever confirms.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import { TRASH_ARM_MS, TrashArmButton } from "../TrashArmButton";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

type Step =
  | { readonly kind: "click" }
  | { readonly kind: "leave" }
  | { readonly kind: "blur" }
  | { readonly kind: "wait"; readonly ms: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.constant({ kind: "click" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "leave" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "blur" } as const) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("wait" as const),
      ms: fc.oneof(
        fc.integer({ min: 0, max: 400 }),
        fc.integer({ min: TRASH_ARM_MS - 50, max: TRASH_ARM_MS + 50 })
      )
    })
  }
);

test("a click confirms only straight after an arming click, within the arm window", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { maxLength: 24 }), async (steps) => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root: Root = createRoot(container);
      const onConfirm = vi.fn();
      try {
        await act(async () => {
          root.render(createElement(TrashArmButton, { className: "t", onConfirm }));
        });
        const button = container.querySelector("button")!;
        // The model: when the button was armed, or null.
        let armedAt: number | null = null;
        let now = 0;
        let confirms = 0;
        for (const step of steps) {
          if (step.kind === "click") {
            const live = armedAt !== null && now - armedAt < TRASH_ARM_MS;
            await act(async () => {
              button.click();
            });
            if (live) {
              confirms += 1;
              armedAt = null;
            } else {
              armedAt = now;
            }
          } else if (step.kind === "leave") {
            await act(async () => {
              button.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
            });
            armedAt = null;
          } else if (step.kind === "blur") {
            await act(async () => {
              button.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
            });
            armedAt = null;
          } else {
            await act(async () => {
              vi.advanceTimersByTime(step.ms);
            });
            now += step.ms;
          }
          const armed = armedAt !== null && now - armedAt < TRASH_ARM_MS;
          expect(onConfirm).toHaveBeenCalledTimes(confirms);
          expect(button.classList.contains("is-armed")).toBe(armed);
          expect(button.getAttribute("aria-label")).toBe(
            armed ? "Confirm: move to Trash" : "Move to Trash"
          );
        }
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    }),
    { numRuns: 150 }
  );
});
