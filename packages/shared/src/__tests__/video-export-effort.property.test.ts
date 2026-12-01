import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { VideoPreset } from "../protocol";
import {
  computeVideoPresetOutputDimensions,
  estimateVideoRenderEffort,
  VIDEO_EXPLICIT_RENDER_THRESHOLD_MS,
  type VideoRenderEffortInput
} from "../video-export-effort";

const formatArb = fc.constantFrom<"gif" | "mp4">("gif", "mp4");
const presetArb = fc.constantFrom<VideoPreset>("low", "med", "high");
const dimArb = fc.integer({ min: 160, max: 3840 });
const durationArb = fc.double({ min: 0.1, max: 600, noNaN: true, noDefaultInfinity: true });
const spanCountArb = fc.integer({ min: 1, max: 200 });

const effortInputArb: fc.Arbitrary<VideoRenderEffortInput> = fc.record({
  format: formatArb,
  preset: presetArb,
  sourceWidthPx: dimArb,
  sourceHeightPx: dimArb,
  durationSec: durationArb,
  spanCount: spanCountArb,
  hasAudio: fc.boolean(),
  hasPresenter: fc.boolean(),
  fromCache: fc.boolean()
});

describe("estimateVideoRenderEffort properties", () => {
  test("exact cache hits are always immediate with 0 ms estimated work", () => {
    fc.assert(
      fc.property(effortInputArb, (input) => {
        const result = estimateVideoRenderEffort({ ...input, fromCache: true });
        expect(result).toEqual({
          mode: "immediate",
          requiresExplicitRender: false,
          estimatedRenderMs: 0,
          reason: "cached"
        });
      })
    );
  });

  test("mode and requiresExplicitRender strictly agree with the 1-second threshold", () => {
    fc.assert(
      fc.property(effortInputArb, (input) => {
        const result = estimateVideoRenderEffort(input);
        expect(result.estimatedRenderMs).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(result.estimatedRenderMs)).toBe(true);
        if (input.fromCache) {
          expect(result.requiresExplicitRender).toBe(false);
          expect(result.mode).toBe("immediate");
        } else {
          const expectedExplicit = result.estimatedRenderMs > VIDEO_EXPLICIT_RENDER_THRESHOLD_MS;
          expect(result.requiresExplicitRender).toBe(expectedExplicit);
          expect(result.mode).toBe(expectedExplicit ? "render-first" : "immediate");
        }
      })
    );
  });

  test("uncached estimate is monotonic in kept duration", () => {
    fc.assert(
      fc.property(effortInputArb, durationArb, (input, extraDuration) => {
        const a = estimateVideoRenderEffort({ ...input, fromCache: false });
        const b = estimateVideoRenderEffort({
          ...input,
          fromCache: false,
          durationSec: input.durationSec + extraDuration
        });
        expect(b.estimatedRenderMs).toBeGreaterThanOrEqual(a.estimatedRenderMs);
        if (a.requiresExplicitRender) expect(b.requiresExplicitRender).toBe(true);
      })
    );
  });

  test("uncached estimate is monotonic in cut count (spanCount)", () => {
    fc.assert(
      fc.property(effortInputArb, fc.integer({ min: 1, max: 50 }), (input, extraCuts) => {
        const a = estimateVideoRenderEffort({ ...input, fromCache: false });
        const b = estimateVideoRenderEffort({
          ...input,
          fromCache: false,
          spanCount: input.spanCount + extraCuts
        });
        expect(b.estimatedRenderMs).toBeGreaterThanOrEqual(a.estimatedRenderMs);
        if (a.requiresExplicitRender) expect(b.requiresExplicitRender).toBe(true);
      })
    );
  });

  test("uncached estimate is monotonic across preset tiers (low <= med <= high)", () => {
    fc.assert(
      fc.property(effortInputArb, (input) => {
        const low = estimateVideoRenderEffort({ ...input, fromCache: false, preset: "low" });
        const med = estimateVideoRenderEffort({ ...input, fromCache: false, preset: "med" });
        const high = estimateVideoRenderEffort({ ...input, fromCache: false, preset: "high" });
        expect(med.estimatedRenderMs).toBeGreaterThanOrEqual(low.estimatedRenderMs);
        expect(high.estimatedRenderMs).toBeGreaterThanOrEqual(med.estimatedRenderMs);
      })
    );
  });

  test("uncached presenter compositing always requires explicit render", () => {
    fc.assert(
      fc.property(effortInputArb, (input) => {
        const result = estimateVideoRenderEffort({
          ...input,
          fromCache: false,
          hasPresenter: true
        });
        expect(result.requiresExplicitRender).toBe(true);
        expect(result.reason).toBe("presenter");
      })
    );
  });

  test("output dimensions are always positive even integers bounded by source width", () => {
    fc.assert(
      fc.property(formatArb, presetArb, dimArb, dimArb, (format, preset, w, h) => {
        const dims = computeVideoPresetOutputDimensions(format, preset, w, h);
        expect(dims.widthPx).toBeGreaterThanOrEqual(2);
        expect(dims.heightPx).toBeGreaterThanOrEqual(2);
        expect(dims.widthPx % 2).toBe(0);
        expect(dims.heightPx % 2).toBe(0);
        expect(dims.widthPx).toBeLessThanOrEqual(w);
      })
    );
  });
});

describe("estimateVideoRenderEffort practical examples", () => {
  test("quick 3 s 1280x720 uncut MP4 clips feel immediate", () => {
    for (const preset of ["low", "med", "high"] as const) {
      const effort = estimateVideoRenderEffort({
        format: "mp4",
        preset,
        sourceWidthPx: 1280,
        sourceHeightPx: 720,
        durationSec: 3,
        spanCount: 1,
        hasAudio: true,
        hasPresenter: false,
        fromCache: false
      });
      expect(effort.mode).toBe("immediate");
      expect(effort.requiresExplicitRender).toBe(false);
    }
  });

  test("quick 2 s small GIF Low feels immediate while 5 s 720p GIF High requires explicit render", () => {
    const quickGif = estimateVideoRenderEffort({
      format: "gif",
      preset: "low",
      sourceWidthPx: 640,
      sourceHeightPx: 360,
      durationSec: 2,
      spanCount: 1,
      hasAudio: false,
      hasPresenter: false,
      fromCache: false
    });
    expect(quickGif.mode).toBe("immediate");

    const heavyGif = estimateVideoRenderEffort({
      format: "gif",
      preset: "high",
      sourceWidthPx: 1512,
      sourceHeightPx: 982,
      durationSec: 5,
      spanCount: 1,
      hasAudio: false,
      hasPresenter: false,
      fromCache: false
    });
    expect(heavyGif.mode).toBe("render-first");
    expect(heavyGif.reason).toBe("gif");
  });

  test("heavy 5-minute 1512x982 100-cut edit requires explicit render until cached", () => {
    const base = {
      format: "mp4" as const,
      preset: "high" as const,
      sourceWidthPx: 1512,
      sourceHeightPx: 982,
      durationSec: 280,
      spanCount: 101,
      hasAudio: true,
      hasPresenter: false
    };
    const uncached = estimateVideoRenderEffort({ ...base, fromCache: false });
    expect(uncached.mode).toBe("render-first");
    expect(uncached.estimatedRenderMs).toBeGreaterThan(15_000);

    const cached = estimateVideoRenderEffort({ ...base, fromCache: true });
    expect(cached.mode).toBe("immediate");
    expect(cached.estimatedRenderMs).toBe(0);
    expect(cached.reason).toBe("cached");
  });
});
