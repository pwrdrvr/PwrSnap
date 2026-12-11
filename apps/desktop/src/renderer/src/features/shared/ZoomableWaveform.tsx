// Viewport-rendered audio waveform for the zoomable Library timeline.
//
// Why not mount wavesurfer across a 32× wide inner container:
//   • A 5-minute clip at 32× zoom is ~33,000 px wide — past Chromium's
//     16,384 px canvas texture limit and slow to re-render on older Macs.
//   • Re-decoding audio on zoom burns CPU and flashes empty lanes.
//
// Instead, we decode `audioBlob` ONCE into a compact peak buffer
// (PEAKS_PER_SEC buckets per second: 5 minutes = 60k floats ≈ 240 KB)
// and paint ONLY the visible `[viewStartSec, viewEndSec]` slice onto a
// single viewport-width `<canvas>` (< 0.5 ms per zoom/pan frame).
//
// Falls back quietly to the idle baseline in jsdom or when AudioContext
// / decodeAudioData is unavailable.

import { useEffect, useRef, useState, type ReactElement } from "react";

export const WAVEFORM_PEAKS_PER_SEC = 200;

export type WaveformPeaks = {
  /** Max-pooled absolute amplitude in `[0, 1]` per bucket. */
  readonly buckets: Float32Array;
  readonly peaksPerSec: number;
  readonly audioDurationSec: number;
  /** Peak amplitude across the clip for normalization. */
  readonly maxPeak: number;
};

/** Pure downsampler: fold decoded PCM channels into `peaksPerSec`
 *  max-pooled buckets in `[0, 1]`. Separated for direct unit tests. */
export function extractWaveformPeaks(
  channels: readonly Float32Array[],
  sampleRate: number,
  peaksPerSec = WAVEFORM_PEAKS_PER_SEC
): WaveformPeaks {
  const first = channels[0];
  if (first === undefined || first.length === 0 || !(sampleRate > 0) || !(peaksPerSec > 0)) {
    return { buckets: new Float32Array(0), peaksPerSec, audioDurationSec: 0, maxPeak: 0 };
  }
  const totalSamples = first.length;
  const audioDurationSec = totalSamples / sampleRate;
  const bucketCount = Math.max(1, Math.ceil(audioDurationSec * peaksPerSec));
  const buckets = new Float32Array(bucketCount);
  const samplesPerBucket = sampleRate / peaksPerSec;
  let maxPeak = 0;

  for (let b = 0; b < bucketCount; b += 1) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(totalSamples, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    let peak = 0;
    for (let c = 0; c < channels.length; c += 1) {
      const data = channels[c]!;
      for (let i = start; i < end; i += 1) {
        const v = Math.abs(data[i]!);
        if (v > peak) peak = v;
      }
    }
    buckets[b] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }

  return { buckets, peaksPerSec, audioDurationSec, maxPeak };
}

/** Sample normalized bar heights `[0, 1]` for `barCount` columns across
 *  `[viewStartSec, viewEndSec]`. Pure so tests can verify zoom resolution. */
export function sampleWaveformBars(
  peaks: WaveformPeaks,
  viewStartSec: number,
  viewEndSec: number,
  barCount: number
): Float32Array {
  const count = Math.max(0, Math.floor(barCount));
  const out = new Float32Array(count);
  const span = viewEndSec - viewStartSec;
  if (count === 0 || !(span > 0) || peaks.buckets.length === 0 || !(peaks.maxPeak > 0)) {
    return out;
  }
  const scale = 1 / peaks.maxPeak;
  const secPerBar = span / count;
  const n = peaks.buckets.length;
  for (let i = 0; i < count; i += 1) {
    const t0 = viewStartSec + i * secPerBar;
    const t1 = t0 + secPerBar;
    const from = Math.max(0, Math.floor(t0 * peaks.peaksPerSec));
    const to = Math.min(n, Math.max(from + 1, Math.ceil(t1 * peaks.peaksPerSec)));
    if (from >= n || to <= 0) continue;
    let peak = 0;
    for (let j = from; j < to; j += 1) {
      const v = peaks.buckets[j]!;
      if (v > peak) peak = v;
    }
    out[i] = Math.min(1, peak * scale);
  }
  return out;
}

export type ZoomableWaveformProps = {
  audioBlob: Blob;
  widthPx: number;
  heightPx: number;
  viewStartSec: number;
  viewEndSec: number;
  className?: string | undefined;
};

const BAR_WIDTH = 2;
const BAR_GAP = 1;
const BAR_STRIDE = BAR_WIDTH + BAR_GAP;

export function ZoomableWaveform({
  audioBlob,
  widthPx,
  heightPx,
  viewStartSec,
  viewEndSec,
  className = "vtl__wave-canvas"
}: ZoomableWaveformProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [peaks, setPeaks] = useState<WaveformPeaks | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPeaks(null);
    const AudioCtx =
      typeof window !== "undefined"
        ? (window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    if (AudioCtx === undefined) return;

    void (async () => {
      let ctx: AudioContext | null = null;
      try {
        const buffer = await audioBlob.arrayBuffer();
        if (cancelled) return;
        ctx = new AudioCtx();
        const decoded = await ctx.decodeAudioData(buffer.slice(0));
        if (cancelled) return;
        const channels: Float32Array[] = [];
        for (let c = 0; c < decoded.numberOfChannels; c += 1) {
          channels.push(decoded.getChannelData(c));
        }
        const extracted = extractWaveformPeaks(channels, decoded.sampleRate);
        if (!cancelled) setPeaks(extracted);
      } catch {
        // jsdom or unplayable audio — leave the quiet baseline.
      } finally {
        if (ctx !== null) void ctx.close().catch(() => undefined);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [audioBlob]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || !(widthPx > 0) || !(heightPx > 0)) return;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return;

    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const pixelW = Math.max(1, Math.round(widthPx * dpr));
    const pixelH = Math.max(1, Math.round(heightPx * dpr));
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, widthPx, heightPx);

    const accent =
      getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#ff8a1f";
    const midY = heightPx / 2;

    if (peaks === null || peaks.buckets.length === 0 || !(peaks.maxPeak > 0)) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.32;
      ctx.fillRect(0, Math.floor(midY), widthPx, 1);
      ctx.globalAlpha = 1;
      return;
    }

    const barCount = Math.max(1, Math.floor(widthPx / BAR_STRIDE));
    const bars = sampleWaveformBars(peaks, viewStartSec, viewEndSec, barCount);
    const maxBarH = Math.max(2, heightPx - 2);

    ctx.fillStyle = accent;
    for (let i = 0; i < barCount; i += 1) {
      const level = bars[i]!;
      const x = i * BAR_STRIDE;
      if (level < 0.015) {
        // Quiet silence: draw a subtle 1 px baseline tick so silent gaps
        // between spoken words and fillers stand out clearly.
        ctx.globalAlpha = 0.22;
        ctx.fillRect(x, Math.floor(midY), BAR_WIDTH, 1);
      } else {
        ctx.globalAlpha = 0.9;
        const h = Math.max(2, Math.round(level * maxBarH));
        const y = Math.round(midY - h / 2);
        ctx.fillRect(x, y, BAR_WIDTH, h);
      }
    }
    ctx.globalAlpha = 1;
  }, [heightPx, peaks, viewEndSec, viewStartSec, widthPx]);

  return (
    <canvas
      ref={canvasRef}
      className={className}
      style={{ width: `${Math.max(0, widthPx)}px`, height: `${heightPx}px` }}
      aria-hidden="true"
      data-testid="video-timeline-waveform-canvas"
    />
  );
}
