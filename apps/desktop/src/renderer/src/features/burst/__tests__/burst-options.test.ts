import { describe, expect, test } from "vitest";
import { BURST_FPS_CHOICES, BURST_LIMIT_CHOICES } from "@pwrsnap/shared";
import {
  burstCaption,
  burstOutcome,
  burstPlanSummary,
  burstPlanTag,
  formatSpan,
  limitLabel,
  rateLabel
} from "../burst-options";

describe("burst option words", () => {
  test("spans read as seconds, then minutes", () => {
    expect(formatSpan(0)).toBe("0 s");
    expect(formatSpan(45)).toBe("45 s");
    expect(formatSpan(60)).toBe("1 min");
    expect(formatSpan(150)).toBe("2 min 30 s");
    expect(formatSpan(300)).toBe("5 min");
  });

  test("the chip faces", () => {
    expect(rateLabel(3)).toBe("3/s");
    expect(limitLabel(0)).toBe("∞");
    expect(limitLabel(5)).toBe("5 s");
  });

  test("the plan says how long the ring reaches back, or when it stops", () => {
    expect(burstPlanSummary(10, 0)).toBe("10/s · keeps the last 30 s");
    expect(burstPlanSummary(1, 0)).toBe("1/s · keeps the last 5 min");
    expect(burstPlanSummary(3, 5)).toBe("3/s · stops after 5 s");
  });

  test("the HUD caption names the rate, and says a limited take stops by itself", () => {
    expect(burstCaption(1, 5)).toBe("1 still a second while the screen changes · stops by itself");
    expect(burstCaption(10, 0)).toBe("10 stills a second while the screen changes · keeps the last 30 s");
  });

  test("the card's last line says what ↵ will do", () => {
    expect(burstOutcome(3, 5)).toBe("Stops by itself after 5 s and opens the review.");
    expect(burstOutcome(1, 0)).toBe("Runs until Stop; keeps the last 5 min.");
  });

  // Rule: the tag under the Burst glyph appears exactly when the plan is not
  // the default, and names only the parts that differ.
  test("the plan tag shows only what differs from 10/s until Stop", () => {
    for (const fps of BURST_FPS_CHOICES) {
      for (const limit of BURST_LIMIT_CHOICES) {
        const tag = burstPlanTag(fps, limit);
        const parts = [fps !== 10 ? `${fps}/s` : null, limit !== 0 ? `${limit}s` : null].filter((p) => p !== null);
        expect(tag).toBe(parts.length > 0 ? parts.join("·") : null);
      }
    }
  });
});
