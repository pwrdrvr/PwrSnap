// Process/cache lifecycle tests. Audio fidelity is verified separately by
// recording-exporter-audio-ffmpeg.test.ts using real generated tone fixtures.
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Child = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };
const state = vi.hoisted(() => ({
  root: "", available: 2, probeError: false, holdProbe: false,
  calls: [] as Array<{ args: string[]; child: Child }>
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, stat: vi.fn(fs.stat) };
});
vi.mock("electron", () => ({ app: { getPath: () => state.root } }));
vi.mock("../../recording/ffmpeg-resolver", () => ({ resolveFfmpegPath: () => "/fake/ffmpeg" }));
vi.mock("node:child_process", () => ({ spawn: (_bin: string, args: string[]) => {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => { setImmediate(() => child.emit("close", null)); return true; });
  state.calls.push({ args, child });
  if (args.at(-1) === "-" && !state.holdProbe) {
    setImmediate(() => {
      child.stderr.emit("data", Buffer.from("Input #0, mov, from 'fixture':\n"));
      for (let i = 0; i < state.available; i++) {
        // Split header across chunks, including mp4 stream id and language.
        child.stderr.emit("data", Buffer.from(`  Stream #0:${i + 1}[0x${i + 2}](un`));
        child.stderr.emit("data", Buffer.from("d): Audio: aac, 48000 Hz\n"));
      }
      // Ignore output stream declarations and unrelated diagnostics.
      child.stderr.emit("data", Buffer.from("Stream mapping:\nOutput #0, null:\n  Stream #0:9: Audio: aac\n"));
      child.emit("close", state.probeError ? 1 : 0);
    });
  }
  return child;
} }));

import {
  computeNativeAudioCacheKey,
  computeVideoPlaybackCacheKey,
  extractVideoAudio,
  prepareVideoPlayback
} from "../audio-extract";
import { probeAudioStreamCount } from "../../recording/recording-audio";

function source() {
  return { videoPath: join(state.root, "source.mp4"), hasSystemAudio: true, hasMicrophoneAudio: true };
}
/** Where the caller wants the prepared rendition written.
 *  Its own directory, so the staging-file assertions below see only what
 *  this function produced and not the source fixture beside it. */
function outPath() { return join(state.root, "out", "playback.mp4"); }
function encodes() { return state.calls.filter((call) => call.args.at(-1) !== "-"); }
async function nextEncode() {
  await vi.waitFor(() => expect(encodes().length).toBeGreaterThan(0));
  return encodes().at(-1)!;
}
function finish(call: ReturnType<typeof encodes>[number], code = 0, bytes = "encoded") {
  writeFileSync(call.args.at(-1)!, bytes);
  call.child.emit("close", code);
}

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "pwrsnap-audio-cache-"));
  writeFileSync(source().videoPath, "fixture");
  state.calls.length = 0;
  state.available = 2;
  state.probeError = false;
  state.holdProbe = false;
});
afterEach(() => { rmSync(state.root, { recursive: true, force: true }); });

describe("audio derivative cache lifecycle", () => {
  test.each(["playback", "extraction"])("%s coalesces cold requests and publishes only after FFmpeg closes", async (kind) => {
    const start = () => kind === "playback" ? prepareVideoPlayback(outPath(), source()) : extractVideoAudio({ ...source(), startSec: 0, durationSec: 2 });
    const a = start();
    const b = start();
    const encode = await nextEncode();
    expect(state.calls).toHaveLength(2); // one probe + one encode
    const staging = encode.args.at(-1)!;
    expect(staging).toContain(".partial.");
    writeFileSync(staging, "unfinished media");
    expect(await readdir(dirname(staging))).toEqual([staging.split(/[\\/]/).at(-1)]);
    let settled = false;
    void b.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finish(encode);
    const [first, second] = await Promise.all([a, b]);
    expect(first).toBe(second);
    expect(first).not.toBe(staging);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(staging)).toBe(false);
    expect(await start()).toBe(first);
    expect(state.calls).toHaveLength(2);
  });

  test.each(["failed", "empty"])("%s encode removes staging, clears shared failure, and allows retry", async (kind) => {
    const pending = prepareVideoPlayback(outPath(), source());
    const rejection = expect(pending).rejects.toThrow(/ffmpeg/);
    const encode = await nextEncode();
    finish(encode, kind === "failed" ? 1 : 0, kind === "empty" ? "" : "truncated");
    await rejection;
    expect(await readdir(dirname(encode.args.at(-1)!))).toEqual([]);
    state.calls.length = 0;
    const retry = prepareVideoPlayback(outPath(), source());
    finish(await nextEncode());
    await expect(retry).resolves.toMatch(/\.mp4$/);
  });

  test.each(["probe", "remux"])("a stalled playback %s drains and the same source can retry", async phase => {
    state.holdProbe = phase === "probe";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = prepareVideoPlayback(outPath(), source()).catch((reason: unknown) => reason);
      const count = phase === "probe" ? 1 : 2;
      await vi.waitFor(() => expect(state.calls.length).toBe(count));
      const child = state.calls[count - 1]!.child;
      await vi.advanceTimersByTimeAsync(120_001);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(await pending).toMatchObject({ code: "ffmpeg_failed" });
      expect(existsSync(outPath())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    state.holdProbe = false;
    state.calls.length = 0;
    const retry = prepareVideoPlayback(outPath(), source());
    finish(await nextEncode());
    await expect(retry).resolves.toBe(outPath());
  });

  test("a playback remux can finish moving the index after its packet clock stops", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = Promise.allSettled([prepareVideoPlayback(outPath(), source())]);
      const call = await nextEncode();
      expect(call.args[call.args.indexOf("-loglevel") + 1]).toBe("info");
      const staging = call.args.at(-1)!;
      writeFileSync(staging, "");
      truncateSync(staging, 16 * 1024 ** 2);
      const lookup = vi.mocked(stat).mock.calls.length;
      call.child.stderr.emit("data", Buffer.from("[mp4 @ 123] Starting second pass: moving the moov atom to the beginning of the file\n"));
      expect(vi.mocked(stat).mock.calls[lookup]).toEqual([staging]);
      await vi.mocked(stat).mock.results[lookup]!.value;
      await vi.advanceTimersByTimeAsync(121_000);
      expect(call.child.kill).not.toHaveBeenCalled();
      finish(call);
      expect((await pending)[0]!.status).toBe("fulfilled");
    } finally { vi.useRealTimers(); }
  });

  test("failed probe is surfaced instead of silently assuming no audio", async () => {
    state.probeError = true;
    await expect(prepareVideoPlayback(outPath(), source())).rejects.toThrow(/ffmpeg exited/);
    expect(encodes()).toHaveLength(0);
    state.probeError = false;
    state.available = 1;
    await expect(prepareVideoPlayback(outPath(), source())).resolves.toBe(source().videoPath);
    expect(encodes()).toHaveLength(0);
  });

  test("single-track playback uses the original without stat, probing or encoding", async () => {
    await expect(prepareVideoPlayback(outPath(), { ...source(), videoPath: "/not-read.mp4", hasSystemAudio: false, requestedSystemAudio: false })).resolves.toBe("/not-read.mp4");
    expect(state.calls).toHaveLength(0);
  });

  test("probe counts only input audio headers across arbitrary stderr chunks", async () => {
    expect(await probeAudioStreamCount(source().videoPath)).toBe(2);
    state.available = 0;
    expect(await probeAudioStreamCount(source().videoPath)).toBe(0);
  });

  test("aborting a probe kills its child and rejects", async () => {
    const controller = new AbortController();
    const pending = probeAudioStreamCount(source().videoPath, controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejection;
    expect(state.calls[0]?.child.kill).toHaveBeenCalledWith("SIGKILL");
  });

/**
 * The rendition is a full copy of a recording addressed by a filename, and
 * `fileHasBytes` short-circuits on that name before anything revalidates.
 * So the name IS the cache identity, and #496's name carried only the
 * pipeline version — leaving a pipeline bump as the one and only
 * invalidator, while the sibling waveform derivative re-derived itself from
 * `computeNativeAudioCacheKey`. These pin the facts that must move the key,
 * because each one is a way the served rendition stops describing the file.
 */
describe("prepared playback cache identity", () => {
  test("is stable for an unchanged source", async () => {
    await expect(computeVideoPlaybackCacheKey(source())).resolves.toBe(
      await computeVideoPlaybackCacheKey(source())
    );
  });

  test("moves when the source file is rewritten in place", async () => {
    const before = await computeVideoPlaybackCacheKey(source());
    // Same path, different contents — the shape an in-place rewrite takes.
    writeFileSync(source().videoPath, "fixture-rewritten-longer");
    await expect(computeVideoPlaybackCacheKey(source())).resolves.not.toBe(before);
  });

  test("moves when any of the four recorded track flags changes", async () => {
    const before = await computeVideoPlaybackCacheKey(source());
    // A later backfill of the `requested_*` columns relocates the
    // microphone, so the rendition prepared under the old reading maps the
    // wrong stream. This is the case that would have been served forever.
    for (const flags of [
      { requestedSystemAudio: true },
      { requestedMicrophone: true },
      { hasSystemAudio: false },
      { hasMicrophoneAudio: false }
    ]) {
      await expect(
        computeVideoPlaybackCacheKey({ ...source(), ...flags })
      ).resolves.not.toBe(before);
    }
  });

  test("is domain-separated from the native-audio key for the same source", async () => {
    // Both lanes digest the same fingerprint; only the domain tag keeps a
    // full-clip mix and a playback rendition from claiming one identity.
    await expect(computeVideoPlaybackCacheKey(source())).resolves.not.toBe(
      computeNativeAudioCacheKey({
        ...source(),
        mtimeMs: statSync(source().videoPath).mtimeMs,
        size: statSync(source().videoPath).size,
        startSec: 0,
        durationSec: 2
      })
    );
  });

  test("reports an unreadable source as an extraction failure, not a raw ENOENT", async () => {
    // Callers branch on `AudioExtractError`; a bare ENOENT fell through to
    // their `kind: "unknown"` arm.
    await expect(
      computeVideoPlaybackCacheKey({ ...source(), videoPath: join(state.root, "gone.mp4") })
    ).rejects.toMatchObject({ name: "AudioExtractError", code: "ffmpeg_failed" });
  });
});

});
