// Nonheaded media integration for cut editing: real FFmpeg against a
// generated recording. No screen capture, Electron or operator data.
//
// The fixture reproduces the one property of a real screen recording that
// the cut path exists to survive — VARIABLE frame rate. Between 2 s and
// 6 s it carries a single frame, held on screen for four seconds, exactly
// what ScreenCaptureKit writes while nothing moves. A span that starts
// inside that stretch has no frame of its own at its start.
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { CaptureRecord, VideoCaptureMetadata, VideoRange } from "@pwrsnap/shared";
import { videoExportSpans, videoSpansKey, videoStillSpans } from "@pwrsnap/shared";

const state = vi.hoisted(() => ({ root: "" }));
vi.mock("electron", () => ({ app: {
  getAppPath: () => resolve("apps/desktop"),
  getPath: () => state.root
} }));
vi.mock("../../persistence/paths", () => ({ getCacheRoot: () => state.root }));
vi.mock("../../persistence/video-repo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../persistence/video-repo")>()),
  lookupExport: () => null,
  recordExport: () => undefined
}));
vi.mock("../../log", () => ({ getMainLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { resolveFfmpegPath } from "../ffmpeg-resolver";
import { buildSegmentedMp4EncodeArgs, exportVideoRange } from "../recording-exporter";
import { probeFrameHolds } from "../sparse-video-frames";
import { ensureVideoActivity } from "../video-activity";
import { compose } from "../../sizzle/composer";
import { extractVideoAudio } from "../../sizzle/audio-extract";

const ffmpeg = resolveFfmpegPath();

function run(args: string[], timeout = 30_000): Buffer {
  return execFileSync(ffmpeg!, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args], {
    timeout,
    maxBuffer: 16 * 1024 * 1024
  });
}

function frameCount(path: string, timeout?: number): number {
  // `passthrough`: count the frames that are in the file, not the ones a
  // constant-rate output would duplicate into its gaps.
  const bytes = run(["-i", path, "-map", "0:v:0", "-vf", "scale=8:8,format=gray", "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"], timeout);
  return bytes.length / 64;
}

/** Every decoded frame as an 8×8 grayscale thumbnail, in order. */
function frames(path: string, fps?: number): Buffer[] {
  const filters = [fps === undefined ? "" : `fps=${fps},`, "scale=8:8,format=gray"].join("");
  const bytes = run(["-i", path, "-map", "0:v:0", "-vf", filters, "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"]);
  const out: Buffer[] = [];
  for (let i = 0; i + 64 <= bytes.length; i += 64) out.push(bytes.subarray(i, i + 64));
  return out;
}

function audioSamples(path: string): Buffer {
  return run(["-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
}

function audioSeconds(path: string): number {
  return audioSamples(path).length / 2 / 8000;
}

const DURATION = 8;
let source: string;
let talking: string;

function record(): CaptureRecord {
  return {
    id: "cut-fixture",
    kind: "video",
    legacy_src_path: source,
    width_px: 320,
    height_px: 180
  } as unknown as CaptureRecord;
}

const video: VideoCaptureMetadata = {
  durationSec: DURATION,
  containerFormat: "mp4",
  hasSystemAudio: true,
  hasMicrophoneAudio: false,
  requestedSystemAudio: true,
  requestedMicrophone: false,
  defaultRange: { start: 0, end: DURATION },
  segments: [{ start: 0, end: DURATION }],
  previewPath: null,
  previewStatus: "ready"
};

// Middle span sits wholly inside the held-frame stretch.
const SPANS: VideoRange[] = [
  { start: 0.5, end: 1.5 },
  { start: 3, end: 4 },
  { start: 6.5, end: 7.5 }
];

describe.skipIf(ffmpeg === null)("cut editing through real FFmpeg", () => {
  beforeAll(() => {
    state.root = mkdtempSync(join(tmpdir(), "pwrsnap-video-cuts-"));
    source = join(state.root, "vfr-with-still.mp4");
    // testsrc2 moves every frame; keep 0–2 s and 6–8 s whole, and from the
    // 2–6 s stretch keep only the frame at 2 s. `passthrough` preserves the
    // gap instead of re-duplicating frames into it.
    run([
      "-f", "lavfi", "-i", `testsrc2=s=320x180:r=20:d=${DURATION}`,
      "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${DURATION}`,
      "-vf", "select='lt(t\\,2)+gte(t\\,6)+eq(n\\,40)'",
      // Silent while the frame is held, so the stretch is idle in sound
      // as well as picture.
      "-af", "volume=enable='between(t,2,6)':volume=0",
      "-fps_mode", "passthrough",
      "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "3", "-c:a", "aac",
      source
    ]);
    talking = join(state.root, "still-with-voice.mp4");
    // The same held frame, with the tone running straight through it:
    // someone talking over a screen that does not move.
    run([
      "-i", source, "-f", "lavfi", "-i", `sine=frequency=220:sample_rate=48000:duration=${DURATION}`,
      "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac",
      talking
    ]);
  }, 30_000);
  afterAll(() => {
    if (state.root) rmSync(state.root, { recursive: true, force: true });
  });

  test("the fixture really is variable-frame-rate", () => {
    // 40 + 1 + 40 frames, not 160.
    expect(frameCount(source)).toBe(81);
  });

  test("activity analysis finds the held-frame stretch and nothing else", async () => {
    const { track } = await ensureVideoActivity(record(), video);
    expect(track.sampleHz).toBe(5);
    const still = videoStillSpans(track, { minStillSec: 1 });
    expect(still).toHaveLength(1);
    expect(still[0]!.start).toBeCloseTo(2, 0);
    expect(still[0]!.end).toBeCloseTo(6, 0);
    // Cached: a second call reads the file rather than re-running ffmpeg.
    const again = await ensureVideoActivity(record(), video);
    expect(again.track.magnitudes).toEqual(track.magnitudes);
    expect(again.track.sound).toEqual(track.sound);
  }, 30_000);

  test("a still screen with someone talking over it is not idle", async () => {
    const { track } = await ensureVideoActivity(
      { ...record(), id: "talking-fixture", legacy_src_path: talking } as CaptureRecord,
      video
    );
    expect(track.sound).toHaveLength(track.magnitudes.length);
    // The picture alone would call 2–6 s still; the voice keeps it.
    expect(videoStillSpans({ ...track, sound: undefined }, { minStillSec: 1 })).toHaveLength(1);
    expect(videoStillSpans(track, { minStillSec: 1 })).toEqual([]);
  }, 30_000);

  test("a cut GIF runs exactly the kept length, including the span inside the still", async () => {
    const result = await exportVideoRange({
      record: record(),
      video,
      format: "gif",
      preset: "low",
      range: { start: SPANS[0]!.start, end: SPANS[2]!.end },
      spans: SPANS,
      audio: { includeSystemAudio: false, includeMicrophone: false }
    });
    expect(result.durationSec).toBeCloseTo(3, 3);
    expect(result.path).toMatch(/\.c[0-9a-f]{12}\.low\.silent\.gif$/);
    // LOW is 15 fps: three one-second spans are 45 frames. An accurate
    // per-span seek would have opened the middle span on the NEXT frame
    // after the still (6 s) and lost it entirely — ~30 frames.
    expect(frameCount(result.path)).toBeGreaterThanOrEqual(44);
    expect(frameCount(result.path)).toBeLessThanOrEqual(46);
  }, 60_000);

  // The model splices the source on a continuous millisecond clock, then
  // samples the finished edit at 60 Hz. Rounding each piece separately
  // accumulates error at every cut.
  let sourceFrames: Buffer[];
  function checkSplice(cutLengthsMs: number[]): void {
    const spans: VideoRange[] = [];
    let start = 0;
    for (const [i, ms] of cutLengthsMs.entries()) {
      const end = i + 0.5;
      spans.push({ start, end });
      start = end + ms / 1000;
    }
    spans.push({ start, end: DURATION });
    const out = join(state.root, "splice-model.mp4");
    run(buildSegmentedMp4EncodeArgs({
      src: source, spans, audioStreams: [0], scale: null, holds: [{ start: 121, end: 360 }],
      encoderArgs: ["-c:v", "mpeg4", "-q:v", "2"], outPath: out
    }));
    const durationMs = DURATION * 1000 - cutLengthsMs.reduce((a, b) => a + b, 0);
    const decoded = frames(out, 60);
    expect(decoded).toHaveLength(Math.ceil(durationMs * 60 / 1000));
    expect(frameCount(out)).toBeLessThan(decoded.length);
    sourceFrames ??= frames(source);
    const pcm = audioSamples(out);
    // Walk the removals on the original timeline for each output timestamp.
    // Compare decoded pixels including the four-second VFR hold.
    let worstMeanError = 0;
    for (const [i, thumbnail] of decoded.entries()) {
      let time = i * 1000; // milliseconds times 60, exact at frame boundaries
      for (const [cut, length] of cutLengthsMs.entries()) {
        if (time >= (cut * 1000 + 500) * 60) time += length * 60;
      }
      // The fixture retains original 20 Hz pictures 0..40 and 120..159.
      const inputFrame = Math.floor(time * 20 / 60_000);
      const expected = sourceFrames[inputFrame < 120 ? Math.min(inputFrame, 40) : inputFrame - 79]!;
      const error = thumbnail.reduce((sum, pixel, j) => sum + Math.abs(pixel - expected[j]!), 0);
      worstMeanError = Math.max(worstMeanError, error / thumbnail.length);
      // Tone before 2 s and after 6 s, silence in between. Sample the
      // interior of each region to allow for the AAC transition window.
      const sourceSec = time / 60_000;
      if (i % 6 === 0 && i > 0 && i + 1 < decoded.length &&
          Math.abs(sourceSec - 2) > 0.1 && Math.abs(sourceSec - 6) > 0.1) {
        const offset = Math.floor(i * 8000 / 60) * 2;
        let peak = 0;
        for (let j = offset; j < offset + 128; j += 2) {
          peak = Math.max(peak, Math.abs(pcm.readInt16LE(j)));
        }
        expect(peak > 500).toBe(sourceSec < 2 || sourceSec > 6);
      }
    }
    expect(worstMeanError).toBeLessThan(2);
    expect(Math.abs(pcm.length / 2 / 8000 - durationMs / 1000)).toBeLessThan(0.05);
  }

  test("cutting a 24 fps flash keeps only the pictures visible at the mapped timestamps", () => {
    const src = join(state.root, "flash.mp4");
    run(["-f", "lavfi", "-i", "color=black:s=32x32:r=24:d=1",
      "-vf", "drawbox=color=white:t=fill:enable='between(n,12,14)'", "-c:v", "mpeg4", src]);
    const originals = frames(src);
    for (const gap of [126, 124, 125, 130, 157]) {
      const out = join(state.root, "flash-cut.mp4");
      run(buildSegmentedMp4EncodeArgs({ src, spans: [{ start: 0, end: 0.5 },
        { start: (500 + gap) / 1000, end: 1 }], audioStreams: [], scale: null,
        encoderArgs: ["-c:v", "mpeg4"], outPath: out }));
      const pictures = frames(out);
      expect(pictures).toHaveLength(Math.ceil((1000 - gap) * 60 / 1000));
      for (const [tick, picture] of pictures.entries()) {
        const mapped = tick * 1000 + (tick >= 30 ? gap * 60 : 0);
        // Original packet n starts at n/24, independently of the export clock.
        expect(picture[0]).toBe(originals[Math.floor(mapped * 24 / 60000)]![0]);
      }
    }
  });

  test("identical millisecond edit keys produce identical encoder instructions", () => {
    const args = (spans: VideoRange[]) => buildSegmentedMp4EncodeArgs({ src: source, spans,
      audioStreams: [0], scale: null, encoderArgs: ["-c:v", "mpeg4"], outPath: "out.mp4" });
    for (const delta of [0.00049, 0.0005, 0.00051]) {
      const spans = [{ start: 0, end: 1 + delta }, { start: 2 + delta, end: 3 + delta }];
      const keyed = spans.map(s => ({ start: Number(s.start.toFixed(3)), end: Number(s.end.toFixed(3)) }));
      expect(videoSpansKey(spans)).toBe(videoSpansKey(keyed));
      expect(args(spans)).toEqual(args(keyed));
    }
  });

  test("fractional-frame cuts share one output clock", () => checkSplice([101, 175]));
  test("a held H.264 picture changes at its presentation timestamp after a cut", async () => {
    // This recording has negative decode timestamps and three screen
    // updates. The cut starts during the first hold, before the second update.
    const src = resolve(__dirname, "../../../../e2e/fixtures/trimmed-preview-vfr.mp4");
    const end = 3.4;
    const holds = await probeFrameHolds(ffmpeg!, src, end, 60, new AbortController().signal);
    const out = join(state.root, "sparse-slide.mp4");
    run(buildSegmentedMp4EncodeArgs({
      src, spans: [{ start: 0, end: 1 }, { start: 1.5, end }], holds, audioStreams: [], scale: null,
      encoderArgs: ["-c:v", "mpeg4", "-q:v", "2"], outPath: out
    }));
    const original = frames(src);
    expect(original).toHaveLength(3);
    const edited = frames(out, 60);
    expect(edited).toHaveLength(174);
    expect(frameCount(out)).toBeLessThan(100);
    for (const [i, picture] of edited.entries()) {
      // Original packet PTS are 0, 2.4 and 3.4 s. The last is outside the edit.
      const sourceTick = i < 60 ? i : i + 30;
      const expected = original[sourceTick < 144 ? 0 : 1]!;
      const difference = picture.reduce((sum, pixel, j) => sum + Math.abs(pixel - expected[j]!), 0);
      expect(difference / picture.length).toBeLessThan(2);
    }
  });
  test("generated filler removals agree with the continuous edit clock", () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 101, max: 399 }), {
      minLength: 2, maxLength: 7
    }), checkSplice), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  }, 60_000);

  // The sizzle composer pins VideoToolbox, so this half is macOS-only
  // (the same bucket as composer.test.ts's ffmpeg-invoking suite).
  describe.skipIf(process.platform !== "darwin")("a reel clip that skips Library cuts", () => {
    test("renders the kept picture and sound, including the span inside the still", async () => {
      const audioPath = await extractVideoAudio({
        videoPath: source,
        hasSystemAudio: true,
        hasMicrophoneAudio: false,
        requestedSystemAudio: true,
        requestedMicrophone: false,
        startSec: SPANS[0]!.start,
        durationSec: 3,
        spans: SPANS
      });
      expect(audioSeconds(audioPath)).toBeCloseTo(3, 1);

      const outputPath = join(state.root, "reel.mp4");
      await compose({
        scenes: [
          {
            kind: "video",
            videoPath: source,
            startSec: SPANS[0]!.start,
            trimDurationSec: 3,
            durationSec: 3,
            audioPath,
            transition: "cut",
            spans: SPANS
          }
        ],
        outputPath,
        width: 320,
        height: 180,
        fps: 20,
        platform: "darwin"
      });

      const out = frames(outputPath);
      // 3 s at 20 fps.
      expect(out.length).toBeGreaterThanOrEqual(59);
      expect(out.length).toBeLessThanOrEqual(61);
      // The middle second is the held frame from the still stretch — one
      // unchanging picture, not the moving footage from after 6 s that an
      // input seek would have opened the span on.
      const still = out.slice(21, 39);
      const differs = (a: Buffer, b: Buffer): boolean =>
        a.some((byte, i) => Math.abs(byte - b[i]!) > 6);
      expect(still.every((frame) => !differs(frame, still[0]!))).toBe(true);
      // ...and the parts either side of it do move.
      expect(differs(out[2]!, out[12]!)).toBe(true);
      expect(differs(out[42]!, out[55]!)).toBe(true);
      expect(audioSeconds(outputPath)).toBeCloseTo(3, 1);
    }, 60_000);
  });

  describe.skipIf(process.platform !== "darwin" && process.platform !== "win32")("MP4", () => {
    // Choose 1, slides, screen-motion, retina-static, or retina-motion.
    // The source override replays byte-identical synthetic fixtures across builds.
    const profile = process.env.PWRSNAP_LONG_CUT_TEST;
    const retina = profile === "retina-static" || profile === "retina-motion";
    const slides = profile === "slides";
    const lecture = slides || profile === "screen-motion";
    const sourceDuration = lecture ? 313.6 : 300;
    let fiveMinuteSource: string;
    function longFixture(): string {
      if (process.env.PWRSNAP_LONG_CUT_SOURCE) return process.env.PWRSNAP_LONG_CUT_SOURCE;
      if (fiveMinuteSource) return fiveMinuteSource;
      fiveMinuteSource = join(state.root, "five-minute.mp4");
      let picture = "testsrc2=s=1280x720:r=10:d=300";
      if (slides) {
        // Narrated slides with a brief animation every 25 seconds. Long VFR
        // holds cross the split and the audio continues to the end.
        picture = "testsrc2=s=1512x982:r=10:d=313.6,select='lt(mod(t,25),5)'";
      } else if (profile === "screen-motion") {
        // Same geometry, duration and bitrate target as the slides, with
        // continuous motion and a less compressible picture.
        picture = "testsrc2=s=1512x982:r=10:d=313.6,noise=alls=16:allf=t";
      } else if (profile === "retina-static") {
        picture = "testsrc2=s=1512x982:r=30:d=0.1,trim=end_frame=1,scale=3024:1964,tpad=stop_mode=clone:stop_duration=300";
      } else if (profile === "retina-motion") {
        picture = "testsrc2=s=1512x982:r=30:d=300,noise=alls=16:allf=t,scale=3024:1964:flags=bilinear";
      }
      run(["-filter_threads", "2", "-f", "lavfi", "-i", picture,
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=" + sourceDuration,
        "-fps_mode", "passthrough", "-t", String(sourceDuration), "-threads", "2", "-c:v", process.platform === "win32" ? "h264_mf" : "h264_videotoolbox",
        "-g", "120", "-b:v", retina || lecture ? "8M" : "2M", "-c:a", "aac", "-movflags", "+faststart",
        fiveMinuteSource], 600_000);
      return fiveMinuteSource;
    }
    test.skipIf(profile !== "1" && !retina && !lecture).each(lecture ? [1, 10, 100] : [10, 100])(
      "exports and decodes a five-minute recording after %i filler removals",
      async (count) => {
        const path = longFixture();
        const { openCutFixture } = await import("./multi-cut-browser");
        const width = retina ? 3024 : lecture ? 1512 : 1280;
        const height = retina ? 1964 : lecture ? 982 : 720;
        const player = await openCutFixture(state.root, path, width, height, sourceDuration, lecture);
        try {
          const cuts = count === 1 ? [{ start: 115, end: 124.5 }] : Array.from({ length: count }, (_, i) => {
            const startMs = Math.round(i * sourceDuration * 1000 / count) + 1000;
            return { start: startMs / 1000, end: (startMs + 511) / 1000 };
          });
          const segments = await player.cut(cuts);
          await player.retryFailedLoad();
          const duration = sourceDuration - (count === 1 ? 9.5 : count * 0.511);
          expect(segments).toEqual(Array.from({ length: count + 1 }, (_, i) => ({
            start: cuts[i - 1]?.end ?? 0, end: cuts[i]?.start ?? sourceDuration
          })));
          const input = {
            record: { ...record(), legacy_src_path: path, width_px: width, height_px: height },
            video: { ...video, durationSec: sourceDuration, segments, defaultRange: { start: 0, end: sourceDuration },
              hasMicrophoneAudio: lecture, requestedMicrophone: lecture, hasSystemAudio: !lecture, requestedSystemAudio: !lecture },
            range: { start: 0, end: sourceDuration }, spans: videoExportSpans(segments),
            format: "mp4", preset: "high", audio: { includeSystemAudio: !lecture, includeMicrophone: lecture },
          } as const;
          const abort = new AbortController();
          // Stop a real encoder after it produces packets, then retry the same
          // key immediately while its old child and staging file retire.
          await expect(exportVideoRange({ ...input, signal: abort.signal,
            progress: { runId: "cancel-mid-encode", emit: (p) => {
              if (p.phase === "encoding" && p.ratio !== null && p.ratio > 0) abort.abort();
            } }
          })).rejects.toMatchObject({ name: "AbortError" });
          const before = performance.now();
          const [result] = await Promise.all([
            exportVideoRange({ ...input, signal: AbortSignal.timeout(600_000) }).then(result => {
              process.stdout.write(`${profile}: ${count} cuts, ${statSync(path).size} source bytes, ${Math.round(performance.now() - before)} ms to export\n`);
              return result;
            }),
            player.playAcrossCuts(segments)
          ]);
          expect(result.durationSec).toBeCloseTo(duration, 6);
          const encodedFrames = frameCount(result.path, 300_000);
          process.stdout.write(`${profile}: ${encodedFrames} video frames for ${duration.toFixed(3)} seconds\n`);
          if (slides) expect(encodedFrames).toBeLessThan(duration * 30);
          else expect(Math.abs(encodedFrames - duration * 60)).toBeLessThanOrEqual(1);
          expect(Math.abs(audioSeconds(result.path) - duration)).toBeLessThan(0.05);
          await player.playExport(result.path, duration);
        } finally {
          await player.close();
        }
      }, 1_200_000
    );

    test("a cut MP4 keeps picture and sound the same length", async () => {
      const result = await exportVideoRange({
        record: record(),
        video,
        format: "mp4",
        preset: "low",
        range: { start: SPANS[0]!.start, end: SPANS[2]!.end },
        spans: SPANS,
        audio: { includeSystemAudio: true, includeMicrophone: false }
      });
      expect(result.durationSec).toBeCloseTo(3, 3);
      // 60 fps constant: 180 frames for 3 s.
      expect(frameCount(result.path)).toBe(180);
      expect(audioSeconds(result.path)).toBeCloseTo(3, 1);
    }, 60_000);
  });
});
