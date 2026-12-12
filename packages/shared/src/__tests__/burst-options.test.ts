import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  BURST_FPS_CHOICES,
  BURST_LIMIT_CHOICES,
  BURST_MAX_FRAMES,
  BURST_OPTIONS_DEFAULT,
  burstRingSeconds,
  isBurstFps,
  isBurstLimitSeconds,
  stepChoice
} from "../protocol";

describe("stepChoice", () => {
  // Rules: a step stays in the list; forward then back is the identity;
  // N steps one way around a list of N come back to the start; a value
  // not in the list lands on the first choice.
  const lists = [BURST_FPS_CHOICES, BURST_LIMIT_CHOICES] as const;

  test("stays in the list, undoes, and wraps", () => {
    fc.assert(
      fc.property(fc.constantFrom(...lists), fc.nat(), fc.constantFrom(1 as const, -1 as const), (list, at, d) => {
        const choices = list as readonly number[];
        const start = choices[at % choices.length]!;
        const once = stepChoice(choices, start, d);
        expect(choices).toContain(once);
        expect(once).not.toBe(start);
        expect(stepChoice(choices, once, d === 1 ? -1 : 1)).toBe(start);
        let v = start;
        for (let i = 0; i < choices.length; i++) v = stepChoice(choices, v, d);
        expect(v).toBe(start);
      })
    );
  });

  test("a value not in the list lands on the first choice", () => {
    expect(stepChoice(BURST_FPS_CHOICES as readonly number[], 7, 1)).toBe(1);
    expect(stepChoice(BURST_LIMIT_CHOICES as readonly number[], 7, -1)).toBe(0);
  });
});

describe("burst choices", () => {
  test("the default is a listed choice, and bursts keep running as they did", () => {
    expect(isBurstFps(BURST_OPTIONS_DEFAULT.fps)).toBe(true);
    expect(isBurstLimitSeconds(BURST_OPTIONS_DEFAULT.limitSeconds)).toBe(true);
    expect(BURST_OPTIONS_DEFAULT).toEqual({ fps: 10, limitSeconds: 0 });
  });

  test("every limit fits in the ring at every rate, so a limited take loses nothing", () => {
    for (const fps of BURST_FPS_CHOICES) {
      for (const limit of BURST_LIMIT_CHOICES) {
        expect(fps * limit).toBeLessThanOrEqual(BURST_MAX_FRAMES);
      }
      expect(burstRingSeconds(fps)).toBe(Math.round(BURST_MAX_FRAMES / fps));
    }
  });
});
