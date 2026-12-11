import { StrictMode, act, createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type {
  CaptureRecord,
  VideoCaptureMetadata,
  VideoFillerAnalysisResult
} from "@pwrsnap/shared";
import { useVideoTrimRange } from "../../shared/useVideoTrimRange";

type DispatchFn = (name: string, req: unknown) => Promise<unknown>;

let currentDispatch: DispatchFn = async () => ({
  ok: false,
  error: { kind: "validation", code: "test_stub", message: "stubbed" }
});

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { window: { pwrsnapApi: unknown } }).window.pwrsnapApi = {
    dispatch: (name: string, req: unknown) => currentDispatch(name, req),
    on: () => () => undefined,
    startCaptureDrag: () => undefined,
    startVideoDrag: () => undefined
  };
});

const { VideoStage } = await import("../VideoStage");

const audioVideo: VideoCaptureMetadata = {
  durationSec: 12,
  containerFormat: "mp4",
  hasSystemAudio: false,
  hasMicrophoneAudio: true,
  requestedSystemAudio: false,
  requestedMicrophone: true,
  defaultRange: { start: 0, end: 12 },
  segments: [{ start: 0, end: 12 }],
  previewPath: null,
  previewStatus: "ready"
} as unknown as VideoCaptureMetadata;

const silentVideo: VideoCaptureMetadata = {
  ...audioVideo,
  hasMicrophoneAudio: false,
  requestedMicrophone: false
};

const sampleAnalysis: VideoFillerAnalysisResult = {
  captureId: "cap_audio",
  status: "ok",
  transcriptBackend: "apple-speech",
  classifierBackend: "apple-fm",
  locale: "en_US",
  words: [
    { index: 0, word: "Hello", startSec: 0.5, endSec: 0.9 },
    { index: 1, word: "um,", startSec: 2.0, endSec: 2.5 },
    { index: 2, word: "it", startSec: 2.8, endSec: 3.0 },
    { index: 3, word: "is", startSec: 3.1, endSec: 3.3 },
    { index: 4, word: "like,", startSec: 5.0, endSec: 5.6 },
    { index: 5, word: "fast.", startSec: 5.8, endSec: 6.3 }
  ],
  suggestions: [
    {
      id: "hesitation-1-1-2000-2500",
      startSec: 2.0,
      endSec: 2.5,
      wordStartIndex: 1,
      wordEndIndex: 1,
      text: "um,",
      contextBefore: "Hello",
      contextAfter: "it is like, fast.",
      category: "hesitation",
      confidence: "high",
      source: "lexical",
      reason: "Verbal hesitation"
    },
    {
      id: "filler-4-4-5000-5600",
      startSec: 5.0,
      endSec: 5.6,
      wordStartIndex: 4,
      wordEndIndex: 4,
      text: "like,",
      contextBefore: "it is",
      contextAfter: "fast.",
      category: "filler",
      confidence: "medium",
      source: "apple-fm",
      reason: "Contextual filler word"
    }
  ],
  cached: false
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  if (root !== null) {
    act(() => root!.unmount());
    root = null;
  }
  if (container !== null) {
    container.remove();
    container = null;
  }
});

type HarnessHandle = {
  undo: () => void;
  getSegments: () => ReadonlyArray<{ start: number; end: number }>;
};

async function mountWithRealTrim(
  video: VideoCaptureMetadata,
  captureId = "cap_audio",
  options: { strictMode?: boolean } = {}
): Promise<{ stage: HTMLElement; handle: HarnessHandle }> {
  const record = {
    id: captureId,
    kind: "video",
    width_px: 1280,
    height_px: 720,
    video
  } as unknown as CaptureRecord;

  let latestTrim: ReturnType<typeof useVideoTrimRange> | null = null;
  function Harness() {
    const trim = useVideoTrimRange({
      captureId,
      durationSec: video.durationSec,
      persistedRange: video.defaultRange ?? null,
      persistedSegments: video.segments ?? null,
      persist: "edit"
    });
    latestTrim = trim;
    return createElement(VideoStage, { record, video, trim, reel: false });
  }

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const tree = options.strictMode
    ? createElement(StrictMode, null, createElement(Harness))
    : createElement(Harness);
  await act(async () => {
    root!.render(tree);
  });
  const stage = container.querySelector<HTMLElement>('[data-testid="video-stage"]');
  if (stage === null) throw new Error("stage missing");
  return {
    stage,
    handle: {
      undo: () => {
        act(() => latestTrim!.undo());
      },
      getSegments: () => latestTrim!.segments
    }
  };
}

describe("VideoStage speech-to-text filler suggestions", () => {
  test("never auto-runs transcription on mount and hides fillers toggle on silent videos", async () => {
    const calls: string[] = [];
    currentDispatch = async (name) => {
      calls.push(name);
      return { ok: false, error: { kind: "validation", code: "stub", message: "stub" } };
    };

    const { stage: silentStage } = await mountWithRealTrim(silentVideo, "cap_silent");
    expect(silentStage.querySelector('[data-testid="video-transport-fillers"]')).toBeNull();
    expect(calls).not.toContain("video:fillerSuggestions");

    act(() => root!.unmount());
    root = null;
    container!.remove();
    container = null;

    const { stage: audioStage } = await mountWithRealTrim(audioVideo, "cap_audio");
    expect(audioStage.querySelector('[data-testid="video-transport-fillers"]')).not.toBeNull();
    expect(audioStage.querySelector('[data-testid="filler-suggestions-panel"]')).toBeNull();
    expect(calls).not.toContain("video:fillerSuggestions");
  });

  test("auditions proposed cuts before accepting, supports bound adjust + individual accept + ⌘Z undo + skip/restore + atomic apply-all", async () => {
    const fillerRequests: unknown[] = [];
    currentDispatch = async (name, req) => {
      if (name === "video:fillerSuggestions") {
        fillerRequests.push(req);
        return { ok: true, value: sampleAnalysis };
      }
      if (name === "video:edit") {
        return { ok: true, value: { captureId: "cap_audio" } };
      }
      return { ok: false, error: { kind: "validation", code: "stub", message: "stub" } };
    };

    const { stage, handle } = await mountWithRealTrim(audioVideo, "cap_audio");
    const videoEl = stage.querySelector("video") as HTMLVideoElement;
    let clock = 0;
    Object.defineProperty(videoEl, "currentTime", {
      configurable: true,
      get: () => clock,
      set: (v: number) => {
        clock = v;
      }
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("pause"));
    });

    let rafCb: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCb = cb;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      rafCb = null;
    });

    // Open filler suggestions panel explicitly.
    const toggleBtn = stage.querySelector<HTMLButtonElement>('[data-testid="video-transport-fillers"]')!;
    await act(async () => {
      toggleBtn.click();
    });

    expect(fillerRequests).toEqual([{ captureId: "cap_audio" }]);
    expect(stage.querySelector('[data-testid="filler-suggestions-backend"]')?.textContent).toBe(
      "On-device Speech + Apple FM"
    );
    expect(handle.getSegments()).toEqual([{ start: 0, end: 12 }]);
    expect(stage.querySelector('[data-testid="video-timeline-filler-hesitation-1-1-2000-2500"]')).not.toBeNull();

    // Preview join BEFORE accepting: seeks to pre-roll (0.5s), skips 2.0..2.5s cleanly, does not edit segments.
    const previewBtn = stage.querySelector<HTMLButtonElement>(
      '[data-testid="filler-preview-hesitation-1-1-2000-2500"]'
    )!;
    await act(async () => {
      previewBtn.click();
    });
    expect(clock).toBeCloseTo(0.5, 2);
    expect(handle.getSegments()).toEqual([{ start: 0, end: 12 }]);

    // Advance playback into the proposed filler (2.1s) -> live preview skips to 2.5s!
    clock = 2.1;
    act(() => rafCb?.(100));
    expect(clock).toBeCloseTo(2.5, 2);

    // Adjust start 50 ms earlier (2.0 -> 1.95), then accept individually.
    await act(async () => {
      stage
        .querySelector<HTMLButtonElement>('[data-testid="filler-start-minus-hesitation-1-1-2000-2500"]')!
        .click();
    });
    await act(async () => {
      stage
        .querySelector<HTMLButtonElement>('[data-testid="filler-accept-hesitation-1-1-2000-2500"]')!
        .click();
    });

    expect(handle.getSegments()).toEqual([
      { start: 0, end: 1.95 },
      { start: 2.5, end: 12 }
    ]);
    // Accepted row switches to Keep button; timeline pending marker disappears.
    expect(stage.querySelector('[data-testid="filler-keep-hesitation-1-1-2000-2500"]')).not.toBeNull();
    expect(stage.querySelector('[data-testid="video-timeline-filler-hesitation-1-1-2000-2500"]')).toBeNull();

    // ⌘Z Undo restores footage AND flips suggestion right back to pending!
    handle.undo();
    expect(handle.getSegments()).toEqual([{ start: 0, end: 12 }]);
    expect(stage.querySelector('[data-testid="filler-accept-hesitation-1-1-2000-2500"]')).not.toBeNull();

    // Skip second suggestion, then restore it, then Apply All in one atomic undoable step.
    await act(async () => {
      stage
        .querySelector<HTMLButtonElement>('[data-testid="filler-skip-filler-4-4-5000-5600"]')!
        .click();
    });
    expect(stage.querySelector('[data-testid="filler-row-filler-4-4-5000-5600"]')).toBeNull();
    await act(async () => {
      stage
        .querySelector<HTMLButtonElement>('[data-testid="filler-suggestions-toggle-dismissed"]')!
        .click();
    });
    await act(async () => {
      stage
        .querySelector<HTMLButtonElement>('[data-testid="filler-restore-filler-4-4-5000-5600"]')!
        .click();
    });

    await act(async () => {
      stage.querySelector<HTMLButtonElement>('[data-testid="filler-suggestions-apply-all"]')!.click();
    });
    expect(handle.getSegments()).toEqual([
      { start: 0, end: 1.95 },
      { start: 2.5, end: 5.0 },
      { start: 5.6, end: 12 }
    ]);

    // ONE undo reverts the entire batch!
    handle.undo();
    expect(handle.getSegments()).toEqual([{ start: 0, end: 12 }]);
  });

  test("cloud fallback requires explicit operator opt-in click before setting allowCloudTranscription", async () => {
    const requests: unknown[] = [];
    currentDispatch = async (name, req) => {
      if (name === "video:fillerSuggestions") {
        requests.push(req);
        const r = req as { allowCloudTranscription?: boolean };
        if (r.allowCloudTranscription === true) {
          return {
            ok: true,
            value: { ...sampleAnalysis, transcriptBackend: "openai-whisper", classifierBackend: "lexical-only" }
          };
        }
        return {
          ok: true,
          value: {
            captureId: "cap_audio",
            status: "unavailable",
            unavailableReason: "cloud_opt_in_available",
            message: "On-device speech requires macOS 26+.",
            transcriptBackend: null,
            classifierBackend: null,
            locale: null,
            words: [],
            suggestions: [],
            cached: false
          }
        };
      }
      return { ok: false, error: { kind: "validation", code: "stub", message: "stub" } };
    };

    const { stage } = await mountWithRealTrim(audioVideo, "cap_audio");
    await act(async () => {
      stage.querySelector<HTMLButtonElement>('[data-testid="video-transport-fillers"]')!.click();
    });

    expect(requests).toEqual([{ captureId: "cap_audio" }]);
    const optInBtn = stage.querySelector<HTMLButtonElement>(
      '[data-testid="filler-suggestions-cloud-opt-in"]'
    );
    expect(optInBtn).not.toBeNull();

    await act(async () => {
      optInBtn!.click();
    });
    expect(requests).toEqual([
      { captureId: "cap_audio" },
      { captureId: "cap_audio", force: true, allowCloudTranscription: true }
    ]);
    expect(stage.querySelector('[data-testid="filler-suggestions-backend"]')?.textContent).toBe(
      "OpenAI Whisper"
    );
  });

  test("under React.StrictMode, opening the filler panel dispatches video:fillerSuggestions exactly once", async () => {
    const requests: unknown[] = [];
    currentDispatch = async (name, req) => {
      if (name === "video:fillerSuggestions") {
        requests.push(req);
        return { ok: true, value: sampleAnalysis };
      }
      return { ok: false, error: { kind: "validation", code: "stub", message: "stub" } };
    };

    const { stage } = await mountWithRealTrim(audioVideo, "cap_audio", { strictMode: true });
    const toggleBtn = stage.querySelector<HTMLButtonElement>('[data-testid="video-transport-fillers"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    expect(requests).toEqual([{ captureId: "cap_audio" }]);
  });

  test("filler preview on an uncut looping clip disables native video.loop and stops cleanly on ended", async () => {
    const endFillerAnalysis: VideoFillerAnalysisResult = {
      ...sampleAnalysis,
      suggestions: [
        {
          id: "hesitation-end",
          startSec: 10.6,
          endSec: 11.1,
          wordStartIndex: 1,
          wordEndIndex: 1,
          text: "um,",
          contextBefore: "finally",
          contextAfter: "done.",
          category: "hesitation",
          confidence: "high",
          source: "lexical",
          reason: "Verbal hesitation"
        }
      ]
    };
    currentDispatch = async (name) => {
      if (name === "video:fillerSuggestions") {
        return { ok: true, value: endFillerAnalysis };
      }
      return { ok: false, error: { kind: "validation", code: "stub", message: "stub" } };
    };

    const { stage } = await mountWithRealTrim(audioVideo, "cap_audio");
    const videoEl = stage.querySelector("video") as HTMLVideoElement;
    // Uncut clip with default loopInRange=true starts with native loop enabled.
    expect(videoEl.loop).toBe(true);

    let clock = 0;
    Object.defineProperty(videoEl, "currentTime", {
      configurable: true,
      get: () => clock,
      set: (v: number) => {
        clock = v;
      }
    });
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("pause"));
    });

    await act(async () => {
      stage.querySelector<HTMLButtonElement>('[data-testid="video-transport-fillers"]')!.click();
    });

    const previewBtn = stage.querySelector<HTMLButtonElement>(
      '[data-testid="filler-preview-hesitation-end"]'
    )!;
    await act(async () => {
      previewBtn.click();
    });

    // Native loop MUST be off while previewing so EOF fires `ended` instead of looping to 0.
    expect(videoEl.loop).toBe(false);
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Media reaches EOF before wall-clock durationSec: must stop cleanly without wrapping or replaying.
    clock = 11.7;
    await act(async () => {
      videoEl.dispatchEvent(new Event("ended"));
    });
    expect(clock).toBe(11.7);
    expect(playSpy).toHaveBeenCalledTimes(1);
    // Once the audition ends, native loop returns to true for ordinary playback.
    expect(videoEl.loop).toBe(true);
  });

  test("filler suggestion timeline bands stay strictly below handles, splits, playhead, and chips in CSS z-index", () => {
    const css = readFileSync(
      resolve(__dirname, "../../../styles/video-timeline.css"),
      "utf8"
    );
    const zIndexOf = (selector: string): number[] => {
      const blocks = css.matchAll(/([^{}]+)\{([^{}]*)\}/g);
      const found: number[] = [];
      for (const [, rawSel, body] of blocks) {
        if (!rawSel!.includes(selector)) continue;
        const m = /\bz-index\s*:\s*(\d+)/.exec(body!);
        if (m !== null) found.push(Number(m[1]));
      }
      return found;
    };
    const fillerZ = zIndexOf(".vtl__filler-band");
    const handleZ = Math.min(...zIndexOf(".vtl__handle"));
    const splitZ = Math.min(...zIndexOf(".vtl__split"));
    const playheadZ = Math.min(...zIndexOf(".vtl__playhead"));
    const chipZ = Math.min(...zIndexOf(".vtl__piece-chip"));
    expect(fillerZ.length).toBeGreaterThan(0);
    for (const z of fillerZ) {
      expect(z).toBeLessThan(handleZ);
      expect(z).toBeLessThan(splitZ);
      expect(z).toBeLessThan(playheadZ);
      expect(z).toBeLessThan(chipZ);
    }
  });
});
