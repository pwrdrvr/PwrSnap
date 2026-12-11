import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord, VideoCaptureMetadata } from "@pwrsnap/shared";
import {
  assertSpeechTranscriberArgs,
  buildCloudSpeechAudioArgs,
  createSpeechHelperRunner,
  ensureVideoFillerSuggestions,
  selectSpeechAudioStreams,
  type SpeechHelperRunner
} from "../video-fillers";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-video-fillers-"));
  tempDirs.push(dir);
  return dir;
}

function makeVideoRecord(
  id: string,
  videoOverrides: Partial<VideoCaptureMetadata> = {}
): { record: CaptureRecord; video: VideoCaptureMetadata } {
  const video: VideoCaptureMetadata = {
    durationSec: 12,
    containerFormat: "mp4",
    hasSystemAudio: true,
    hasMicrophoneAudio: true,
    requestedSystemAudio: true,
    requestedMicrophone: true,
    defaultRange: { start: 0, end: 12 },
    segments: [{ start: 0, end: 12 }],
    previewPath: null,
    previewStatus: "ready",
    ...videoOverrides
  };
  const record = {
    id,
    kind: "video",
    width_px: 1280,
    height_px: 720,
    legacy_src_path: "/tmp/fixture-video.mp4",
    video
  } as unknown as CaptureRecord;
  return { record, video };
}

describe("video-fillers main service", () => {
  test("assertSpeechTranscriberArgs enforces the strict 3-command allowlist", () => {
    for (const allowed of [["status"], ["transcribe"], ["classify"]]) {
      expect(() => assertSpeechTranscriberArgs(allowed)).not.toThrow();
    }
    fc.assert(
      fc.property(
        fc.array(fc.string(), { minLength: 0, maxLength: 4 }).filter(
          (args) => !(args.length === 1 && ["status", "transcribe", "classify"].includes(args[0]!))
        ),
        (badArgs) => {
          expect(() => assertSpeechTranscriberArgs(badArgs)).toThrow(/Invalid speech transcriber/);
        }
      ),
      { numRuns: 100 }
    );
  });

  test("selectSpeechAudioStreams prefers microphone alone when both mic and system audio exist", () => {
    const dual = makeVideoRecord("v1", { hasSystemAudio: true, hasMicrophoneAudio: true }).video;
    expect(selectSpeechAudioStreams(dual, 2)).toEqual({ streams: [1], trackTag: "mic" });

    const micOnly = makeVideoRecord("v2", { hasSystemAudio: false, hasMicrophoneAudio: true }).video;
    expect(selectSpeechAudioStreams(micOnly, 1)).toEqual({ streams: [0], trackTag: "mic" });

    const sysOnly = makeVideoRecord("v3", { hasSystemAudio: true, hasMicrophoneAudio: false }).video;
    expect(selectSpeechAudioStreams(sysOnly, 1)).toEqual({ streams: [0], trackTag: "sys" });
  });

  test.skipIf(process.platform === "win32")(
    "never launches the helper on macOS < 26",
    async () => {
      const dir = await makeTempDir();
      const binary = join(dir, "speech-transcriber");
      await writeFile(binary, '#!/bin/sh\nprintf "ran\\n" >> "${0%/*}/spawned"\nexit 1\n', {
        mode: 0o700
      });
      const run = createSpeechHelperRunner(binary, "15.4");
      const status = await run(["status"], { timeoutMs: 1000 });
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ speech: "needs-macos-26" });
      const tx = await run(["transcribe"], { timeoutMs: 1000 });
      expect(tx.code).toBe(1);
      await expect(readFile(join(dir, "spawned"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  test("on-device Apple Speech + Apple FM classifies contextual fillers, caches result, and protects meaningful speech", async () => {
    const dir = await makeTempDir();
    const { record, video } = makeVideoRecord("vid_apple_1");
    const calls: string[] = [];

    const helper: SpeechHelperRunner = async ([cmd], opts) => {
      calls.push(cmd);
      if (cmd === "status") {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ speech: "ready", fm: "ready", locales: ["en_US"] }),
          stderr: ""
        };
      }
      if (cmd === "transcribe") {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            locale: "en_US",
            words: [
              { word: "Um,", startSec: 0.4, endSec: 0.8, confidence: 0.9 },
              { word: "I", startSec: 1.0, endSec: 1.2, confidence: 0.99 },
              { word: "like", startSec: 1.25, endSec: 1.55, confidence: 0.99 },
              { word: "this", startSec: 1.6, endSec: 1.9, confidence: 0.99 },
              { word: "and", startSec: 2.1, endSec: 2.3, confidence: 0.98 },
              { word: "it", startSec: 2.35, endSec: 2.5, confidence: 0.99 },
              { word: "is", startSec: 2.55, endSec: 2.75, confidence: 0.99 },
              { word: "like,", startSec: 2.8, endSec: 3.3, confidence: 0.82 },
              { word: "really", startSec: 3.4, endSec: 3.8, confidence: 0.95 },
              { word: "fast.", startSec: 3.85, endSec: 4.3, confidence: 0.95 }
            ]
          }),
          stderr: ""
        };
      }
      // classify: reject "I like this" (#1), accept "it is like, really fast" (#2)
      const parsed = JSON.parse(opts.stdin ?? "{}") as {
        candidates: Array<{ id: number; before: string; after: string }>;
      };
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({
          verdicts: parsed.candidates.map((c) => ({
            id: c.id,
            safeToCut: !c.after.includes("I this")
          }))
        }),
        stderr: ""
      };
    };

    const deps = {
      platform: "darwin" as const,
      macosVersion: "27.2",
      resolveHelper: async () => helper,
      probeStreams: async () => 2,
      extractWav: async ({ destPath }: { destPath: string }) => {
        await writeFile(destPath, "fake-wav");
      },
      assetDirFor: () => join(dir, "assets"),
      scratchDir: async () => join(dir, "scratch")
    };

    const first = await ensureVideoFillerSuggestions(record, video, {}, deps);
    expect(first.status).toBe("ok");
    expect(first.cached).toBe(false);
    expect(first.transcriptBackend).toBe("apple-speech");
    expect(first.classifierBackend).toBe("apple-fm");
    expect(first.suggestions.map((s) => `${s.source}:${s.text}`)).toEqual([
      "lexical:Um,",
      "apple-fm:like,"
    ]);
    expect(calls).toEqual(["status", "transcribe", "classify"]);

    // Second call serves derived cache without re-running speech or Apple FM.
    const second = await ensureVideoFillerSuggestions(record, video, {}, deps);
    expect(second.status).toBe("ok");
    expect(second.cached).toBe(true);
    expect(second.suggestions).toEqual(first.suggestions);
    expect(calls).toEqual(["status", "transcribe", "classify"]);
  });

  test("degrades cleanly to lexical-only when Apple FM is off or unavailable", async () => {
    const dir = await makeTempDir();
    const { record, video } = makeVideoRecord("vid_apple_no_fm");

    const helper: SpeechHelperRunner = async ([cmd]) => {
      if (cmd === "status") {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            speech: "ready",
            fm: "apple-intelligence-off",
            locales: ["en_US"]
          }),
          stderr: ""
        };
      }
      if (cmd === "transcribe") {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            locale: "en_US",
            words: [
              { word: "Uh,", startSec: 0.5, endSec: 0.9 },
              { word: "it", startSec: 1.0, endSec: 1.2 },
              { word: "is", startSec: 1.25, endSec: 1.4 },
              { word: "like,", startSec: 1.5, endSec: 1.9 },
              { word: "great.", startSec: 2.0, endSec: 2.5 }
            ]
          }),
          stderr: ""
        };
      }
      throw new Error("classify must not be called when Apple FM is off");
    };

    const result = await ensureVideoFillerSuggestions(
      record,
      video,
      {},
      {
        platform: "darwin",
        macosVersion: "27.2",
        resolveHelper: async () => helper,
        probeStreams: async () => 2,
        extractWav: async ({ destPath }) => {
          await writeFile(destPath, "fake-wav");
        },
        assetDirFor: () => join(dir, "assets"),
        scratchDir: async () => join(dir, "scratch")
      }
    );

    expect(result.status).toBe("ok");
    expect(result.transcriptBackend).toBe("apple-speech");
    expect(result.classifierBackend).toBe("lexical-only");
    expect(result.classifierNote).toMatch(/Apple Intelligence is off/i);
    expect(result.suggestions.map((s) => s.text)).toEqual(["Uh,"]);
  });

  test("buildCloudSpeechAudioArgs uses bundled AAC (.m4a), never MP3/libmp3lame", () => {
    fc.assert(
      fc.property(
        fc.constantFrom([0], [1], [0, 1]),
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        (streams, stem) => {
          const destPath = `/tmp/${stem}.m4a`;
          const args = buildCloudSpeechAudioArgs({
            sourcePath: "/tmp/input.mp4",
            streams,
            destPath
          });
          const codecIdx = args.indexOf("-c:a");
          expect(codecIdx).toBeGreaterThan(-1);
          expect(args[codecIdx + 1]).toBe("aac");
          expect(args.at(-1)).toBe(destPath);
          expect(args.join(" ")).not.toMatch(/mp3|libmp3lame/i);
        }
      ),
      { numRuns: 30 }
    );
  });

  test("never decrypts OpenAI key or sends audio off-device unless allowCloudTranscription is explicitly true", async () => {
    const dir = await makeTempDir();
    const { record, video } = makeVideoRecord("vid_win_privacy");
    const getOpenAiApiKey = vi.fn(async () => "sk-test-secret");
    const extractedPaths: string[] = [];
    const transcribeOpenAi = vi.fn(async ({ audioPath }: { audioPath: string }) => {
      expect(audioPath.endsWith(".m4a")).toBe(true);
      return [
        { word: "Um", startSec: 1.0, endSec: 1.5 },
        { word: "hello", startSec: 1.7, endSec: 2.2 }
      ];
    });

    const deps = {
      platform: "win32" as const,
      macosVersion: null,
      resolveHelper: async () => null,
      probeStreams: async () => 1,
      extractM4a: async ({ destPath }: { destPath: string }) => {
        extractedPaths.push(destPath);
        await writeFile(destPath, "fake-m4a");
      },
      hasOpenAiApiKey: async () => true,
      getOpenAiApiKey,
      transcribeOpenAi,
      assetDirFor: () => join(dir, "assets"),
      scratchDir: async () => join(dir, "scratch")
    };

    const first = await ensureVideoFillerSuggestions(record, video, {}, deps);
    expect(first.status).toBe("unavailable");
    expect(first.unavailableReason).toBe("cloud_opt_in_available");
    expect(getOpenAiApiKey).not.toHaveBeenCalled();
    expect(transcribeOpenAi).not.toHaveBeenCalled();

    // Explicit opt-in runs OpenAI Whisper with AAC .m4a and caches the result.
    const optedIn = await ensureVideoFillerSuggestions(
      record,
      video,
      { allowCloudTranscription: true },
      deps
    );
    expect(optedIn.status).toBe("ok");
    expect(optedIn.transcriptBackend).toBe("openai-whisper");
    expect(optedIn.suggestions.map((s) => s.text)).toEqual(["Um"]);
    expect(extractedPaths).toHaveLength(1);
    expect(extractedPaths[0]!.endsWith(".m4a")).toBe(true);
    expect(getOpenAiApiKey).toHaveBeenCalledTimes(1);
    expect(transcribeOpenAi).toHaveBeenCalledTimes(1);
  });

  test("returns no_audio immediately for silent recordings", async () => {
    const { record, video } = makeVideoRecord("vid_silent", {
      hasSystemAudio: false,
      hasMicrophoneAudio: false
    });
    const result = await ensureVideoFillerSuggestions(record, video);
    expect(result.status).toBe("no_audio");
    expect(result.suggestions).toEqual([]);
  });
});
