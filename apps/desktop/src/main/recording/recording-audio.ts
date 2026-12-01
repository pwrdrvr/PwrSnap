import { spawn } from "node:child_process";
import type { RecordedAudioTrackFacts, VideoRange } from "@pwrsnap/shared";
import { FfmpegProgressParser, watchFfmpegProgress } from "./ffmpeg-progress";
import { resolveFfmpegPath } from "./ffmpeg-resolver";

// Track selection moved to `@pwrsnap/shared` so renderers can answer the
// same question without a round trip. Re-exported here because it belongs
// beside `buildRecordingAudioArgs`, the function that consumes its output,
// and one implementation is the point. `videoPlaybackNeedsPreparation` is
// NOT re-exported: its consumers import it from `@pwrsnap/shared` directly,
// so it is reachable by exactly one path.
export { selectedRecordingAudioStreams, type RecordedAudioTrackFacts } from "@pwrsnap/shared";

/**
 * Version token for the recorded-audio mix produced by
 * `buildRecordingAudioArgs`. Every artifact derived from that mix — the
 * waveform asset, the prepared playback rendition, the MP4 export cache —
 * carries it, so one bump invalidates all of them together.
 *
 * It lives HERE, next to the function whose output it describes, rather
 * than beside any one consumer. When each consumer spelled its own token
 * they drifted: the export cache still said `mixed-audio-v1` after the
 * mix moved to v2, so a bump would have re-derived the other two assets
 * while `lookupExport` quietly kept serving the old mixing.
 */
export const AUDIO_PIPELINE_VERSION = "mixed-audio-v3";

/** A file on disk plus the track facts that describe its audio layout. */
export type RecordingAudioSource = RecordedAudioTrackFacts & {
  videoPath: string;
};

export class AudioExtractError extends Error {
  constructor(
    public readonly code: "ffmpeg_missing" | "ffmpeg_failed",
    message: string,
    public readonly details?: string
  ) {
    super(message);
    this.name = "AudioExtractError";
  }
}

/** Shared process runner for audio probing, extraction and playback preparation. */
export function runAudioFfmpeg(
  args: string[],
  options: { signal?: AbortSignal | undefined; silentWorkSec?: number; onStderr?: (chunk: string) => void } = {}
): Promise<void> {
  options.signal?.throwIfAborted();
  const bin = resolveFfmpegPath();
  if (bin === null) {
    return Promise.reject(new AudioExtractError(
      "ffmpeg_missing",
      "ffmpeg not found: bundled PwrSnapFFmpeg is missing and no ffmpeg was found on PATH"
    ));
  }
  return new Promise((resolve, reject) => {
    const stalled = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stalled.signal]) : stalled.signal;
    const proc = spawn(bin, ["-nostdin", "-hide_banner", "-nostats", "-progress", "pipe:1", ...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let tail = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (cause?: unknown): void => {
      if (settled) return;
      settled = true;
      watchdog.cancel();
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (cause === undefined) resolve();
      else reject(cause);
    };
    const onAbort = (): void => {
      try {
        proc.kill("SIGKILL");
        // Retain the export slot until close, with the same bounded fallback
        // as the exporter if a child fails to deliver that event.
        killTimer = setTimeout(() => finish(signal.reason), 5_000);
      } catch {
        finish(signal.reason);
      }
    };
    const parser = new FfmpegProgressParser();
    const watchdog = watchFfmpegProgress(options.silentWorkSec ?? 0, message => {
      stalled.abort(new AudioExtractError("ffmpeg_failed", message));
    }, args.includes("+faststart") ? args.at(-1) : undefined);
    proc.stdout.on("data", (chunk: Buffer) => {
      if (settled || signal.aborted) return;
      for (const record of parser.push(chunk)) watchdog.report(record);
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      tail = (tail + text).slice(-4096);
      watchdog.stderr(tail);
      options.onStderr?.(text);
    });
    proc.once("error", (cause) => finish(signal.aborted ? signal.reason : cause));
    proc.once("close", (code) => {
      if (signal.aborted) finish(signal.reason);
      else if (code === 0) finish();
      else finish(new AudioExtractError("ffmpeg_failed", `ffmpeg exited with code ${code}`, tail));
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * The shipped binary has no ffprobe. Inspect ffmpeg's input stream headers
 * with a zero-duration stream copy: no full decode, no hardware encoder.
 * Ignore output headers (which repeat stream numbers) and parse incrementally
 * so large input metadata cannot push the stream list out of a stderr tail.
 */
export async function probeAudioStreamCount(videoPath: string, signal?: AbortSignal): Promise<number> {
  const streams = new Set<string>();
  let pending = "";
  let inputFinished = false;
  await runAudioFfmpeg([
    "-loglevel", "info", "-i", videoPath,
    "-map", "0:v:0?", "-map", "0:a?", "-c", "copy", "-t", "0", "-f", "null", "-"
  ], {
    signal,
    onStderr: (chunk) => {
      if (inputFinished) return;
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (/^(?:Output #|Stream mapping:)/.test(line)) {
          inputFinished = true;
          break;
        }
        const match = /^\s*Stream #0:(\d+)(?:\[[^\]]+\])?(?:\([^)]*\))?: Audio:/.exec(line);
        if (match !== null) streams.add(match[1]!);
      }
      pending = pending.slice(-4096);
    }
  });
  return streams.size;
}

/**
 * One AAC stream for ordinary players. Multiple filter inputs MUST be probed
 * first: unlike -map, filter labels cannot be optional. A single map remains
 * optional for old recordings whose metadata promised a mic with no samples.
 */
export function buildRecordingAudioArgs(streams: readonly number[]): string[] {
  if (streams.length === 0) return ["-an"];
  if (streams.length === 1) return ["-map", `0:a:${streams[0]}?`];
  return [
    "-filter_complex", buildRecordingAudioFilters(streams, "recorded_audio").join(";"),
    "-map", "[recorded_audio]"
  ];
}

/** Align selected audio to the video clock and produce one filter output. */
export function buildRecordingAudioFilters(streams: readonly number[], output: string): string[] {
  const resample = "aresample=async=1:first_pts=0";
  if (streams.length === 1) return [`[0:a:${streams[0]}]${resample}[${output}]`];

  // FFmpeg 6.1.1 can stop delivering audio at the shorter input's EOF
  // even with duration=longest (#766). A one-sample silence frame after
  // each resampled input preserves the longer input's tail. Keep the
  // padding finite so the mix still ends with the recorded audio.
  // `normalize=0` is load-bearing. amix's default divides every input by the
  // input count, so a two-source mix came out exactly 6 dB quieter than the
  // single-`-map` path — measured -27.1 dB against -21.1 dB for the same
  // content with a silent second track. That made loudness a function of how
  // many sources were ARMED rather than of what was captured: arming a mic and
  // never speaking halved the system audio. It also stepped: with
  // `duration=longest`, amix renormalizes the instant the shorter input ends,
  // a measured +6.1 dB jump mid-file. Summing without normalization matches
  // what every single-source export already does.
  const inputs = streams.map(
    (index, i) => `[0:a:${index}]${resample},apad=pad_len=1[recorded_audio_${i}]`
  );
  const labels = streams.map((_, i) => `[recorded_audio_${i}]`).join("");
  return [
    ...inputs,
    `${labels}amix=inputs=${streams.length}:duration=longest:dropout_transition=0:normalize=0[${output}]`
  ];
}

/**
 * The same mix as `buildRecordingAudioArgs`, cut to kept spans and joined —
 * the sound for a reel clip that skips its capture's Library cuts.
 *
 * `spans` are absolute source seconds, so the input must NOT be seeked.
 * Every stream is resampled onto the video clock first (the correction the
 * multi-stream mix already applies), even when there is only one, so each
 * span's sound is cut at the same instant as its picture.
 */
export function buildRecordingAudioSpanArgs(
  streams: readonly number[],
  spans: readonly VideoRange[]
): string[] {
  if (streams.length === 0) return ["-an"];
  const n = spans.length;
  const inputs = buildRecordingAudioFilters(streams, "audio_to_cut");
  const split = spans.map((_, k) => `[span_audio_${k}]`).join("");
  const trims = spans.map(
    (span, k) =>
      `[span_audio_${k}]atrim=start=${span.start.toFixed(3)}:end=${span.end.toFixed(3)},asetpts=PTS-STARTPTS[kept_audio_${k}]`
  );
  const kept = spans.map((_, k) => `[kept_audio_${k}]`).join("");
  return [
    "-filter_complex",
    [...inputs, `[audio_to_cut]asplit=${n}${split}`, ...trims, `${kept}concat=n=${n}:v=0:a=1[recorded_audio]`].join(";"),
    "-map", "[recorded_audio]"
  ];
}
