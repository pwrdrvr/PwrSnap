import { describe, expect, test } from "vitest";
import { burstCaption, burstPlanSummary, formatSpan, limitLabel, rateLabel } from "../burst-options";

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

  test("the HUD caption counts down to a limit and never below zero", () => {
    expect(burstCaption(1, 5, 2)).toBe("1 still a second while the screen changes · stops in 3 s");
    expect(burstCaption(5, 5, 9)).toBe("5 stills a second while the screen changes · stops in 0 s");
    expect(burstCaption(10, 0, 9)).toBe("10 stills a second while the screen changes · keeps the last 30 s");
  });
});
