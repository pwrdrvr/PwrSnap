import { describe, expect, test } from "vitest";
import { extractWaveformPeaks, sampleWaveformBars } from "../ZoomableWaveform";

describe("ZoomableWaveform peak extraction and zoomed sampling", () => {
  test("resolves a 0.35 s filler burst inside a silent pause once zoomed in", () => {
    const sampleRate = 8000;
    const durationSec = 300;
    const samples = new Float32Array(sampleRate * durationSec);
    // Speech everywhere except a silence from 60.0..61.4 s with a 0.35 s
    // filler burst at 60.5..60.85 s.
    for (let i = 0; i < samples.length; i += 1) {
      const t = i / sampleRate;
      const inPause = t >= 60.0 && t < 61.4;
      const inFiller = t >= 60.5 && t < 60.85;
      samples[i] = !inPause || inFiller ? 0.8 * Math.sin(2 * Math.PI * 220 * t) : 0;
    }

    const peaks = extractWaveformPeaks([samples], sampleRate, 100);
    expect(peaks.maxPeak).toBeCloseTo(0.8, 2);

    // At 1× Fit (~300 bars across 300 s → 1 s/bar), the 0.5 s silences
    // around the filler blur into neighboring speech bars.
    const fitBars = sampleWaveformBars(peaks, 0, durationSec, 300);
    expect(fitBars[60]!).toBeGreaterThan(0.5);

    // Zoomed into 59..63 s (4 s across 300 bars → 0.013 s/bar):
    //   • 60.2 s (index 90) is clearly silent (< 0.05)
    //   • 60.65 s (index 124) is the spoken filler (> 0.8)
    //   • 61.1 s (index 157) is clearly silent (< 0.05)
    const zoomedBars = sampleWaveformBars(peaks, 59, 63, 300);
    expect(zoomedBars[90]!).toBeLessThan(0.05);
    expect(zoomedBars[124]!).toBeGreaterThan(0.8);
    expect(zoomedBars[157]!).toBeLessThan(0.05);
  });

  test("handles empty channels safely", () => {
    const empty = extractWaveformPeaks([], 8000);
    expect(empty.buckets.length).toBe(0);
    expect(sampleWaveformBars(empty, 0, 10, 20).every((v) => v === 0)).toBe(true);
  });
});
