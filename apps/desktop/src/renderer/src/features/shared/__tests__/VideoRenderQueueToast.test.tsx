import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS } from "@pwrsnap/shared";
import {
  VideoRenderQueueProvider,
  useVideoRenderQueue,
  type VideoRenderQueueApi
} from "../VideoRenderQueueContext";
import { VideoRenderQueueToast } from "../VideoRenderQueueToast";

const dispatchMock = vi.fn();
const startVideoDragMock = vi.fn();
const listeners = new Map<string, Set<(payload: unknown) => void>>();

vi.mock("../../../lib/pwrsnap", () => ({
  dispatch: (...args: unknown[]) => dispatchMock(...args),
  startVideoDrag: (...args: unknown[]) => startVideoDragMock(...args),
  subscribe: (channel: string, handler: (payload: unknown) => void) => {
    let set = listeners.get(channel);
    if (set === undefined) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }
}));

function emitRenderProgress(payload: unknown): void {
  const set = listeners.get(EVENT_CHANNELS.renderProgress);
  if (set === undefined) return;
  for (const handler of set) handler(payload);
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let queueApi: VideoRenderQueueApi | null = null;

function Harness(): null {
  queueApi = useVideoRenderQueue();
  return null;
}

function mountToast(): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(
        VideoRenderQueueProvider,
        null,
        createElement(Harness),
        createElement(VideoRenderQueueToast)
      )
    );
  });
  return container;
}

beforeEach(() => {
  dispatchMock.mockReset();
  startVideoDragMock.mockReset();
  listeners.clear();
  queueApi = null;
  (window as unknown as { pwrsnapApi?: { platform?: string } }).pwrsnapApi = {
    platform: "darwin"
  };
});

afterEach(() => {
  if (root !== null) {
    act(() => root!.unmount());
    root = null;
  }
  if (container !== null) {
    container.remove();
    container = null;
  }
});

describe("VideoRenderQueueToast", () => {
  test("reflects queued, rendering, ready, cancelled, and failed states across compact and expanded views", async () => {
    const exports = new Map<string, Deferred<unknown>>();
    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "video:export") {
        const d = deferred<unknown>();
        exports.set(String(req.runId), d);
        return d.promise;
      }
      if (name === "video:cancelExport") {
        const runId = String(req.runId);
        const d = exports.get(runId);
        d?.resolve({
          ok: false,
          error: { kind: "render", code: "video_export_cancelled", message: "Cancelled" }
        });
        return Promise.resolve({ ok: true, value: undefined });
      }
      if (name === "video:saveExport") {
        return Promise.resolve({ ok: true, value: { path: "/Users/demo/Desktop/out.mp4" } });
      }
      if (name === "video:revealExport") {
        return Promise.resolve({ ok: true, value: { path: "/cache/alias/demo-high.mp4" } });
      }
      if (name === "clipboard:copyVideoFile") {
        return Promise.resolve({ ok: true, value: { path: "/cache/alias/demo-high.mp4" } });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    const el = mountToast();
    expect(el.querySelector('[data-testid="video-render-queue-toast"]')).toBeNull();

    // Enqueue 4 distinct heavy jobs so we can exercise every state in one queue.
    let jobReady = "";
    let jobCancel = "";
    let jobFail = "";
    act(() => {
      jobReady = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-1",
          format: "mp4",
          preset: "high",
          range: { start: 0, end: 300 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        },
        cacheKey: "ck-ready",
        captureLabel: "Walkthrough",
        detail: "1512 × 982 · 5:00 · 100 cuts · Mic"
      });
      jobCancel = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-1",
          format: "mp4",
          preset: "med",
          range: { start: 0, end: 300 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        },
        cacheKey: "ck-cancel",
        captureLabel: "Walkthrough",
        detail: "1080 × 702 · 5:00 · 100 cuts · Mic"
      });
      jobFail = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-1",
          format: "gif",
          preset: "high",
          range: { start: 0, end: 15 }
        },
        cacheKey: "ck-fail",
        captureLabel: "Walkthrough",
        detail: "720 × 468 · 15s"
      });
      queueApi!.enqueueRender({
        coords: {
          captureId: "cap-1",
          format: "mp4",
          preset: "low",
          range: { start: 0, end: 300 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        },
        cacheKey: "ck-queued",
        captureLabel: "Walkthrough",
        detail: "720 × 468 · 5:00 · 100 cuts · Mic"
      });
    });

    const compactToast = el.querySelector('[data-testid="video-render-queue-toast"]');
    expect(compactToast?.getAttribute("data-state")).toBe("compact");
    expect(compactToast?.textContent).toContain("4 renders queued");

    // Push determinate rendering progress for jobReady.
    const readyRunId = queueApi!.state.jobs.find((j) => j.id === jobReady)!.runId;
    act(() => {
      emitRenderProgress({
        runId: readyRunId,
        captureId: "cap-1",
        format: "mp4",
        preset: "high",
        phase: "encoding",
        ratio: 0.42
      });
    });
    expect(el.textContent).toContain("42%");
    expect(el.textContent).toContain("Rendering · 3 queued");

    // Expand from the toast and confirm all states appear.
    act(() => {
      (el.querySelector('[data-testid="render-queue-toggle"]') as HTMLButtonElement).click();
    });
    expect(
      el.querySelector('[data-testid="video-render-queue-toast"]')?.getAttribute("data-state")
    ).toBe("expanded");

    // Cancel jobCancel via its Cancel button.
    const cancelRow = el.querySelector(`[data-job-id="${jobCancel}"]`)!;
    const cancelBtn = Array.from(cancelRow.querySelectorAll("button")).find(
      (b) => b.textContent === "Cancel"
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(dispatchMock).toHaveBeenCalledWith(
      "video:cancelExport",
      expect.objectContaining({ runId: expect.any(String) })
    );
    expect(el.querySelector(`[data-job-id="${jobCancel}"]`)?.getAttribute("data-testid")).toBe(
      "render-queue-job-cancelled"
    );

    // Fail jobFail.
    const failRunId = queueApi!.state.jobs.find((j) => j.id === jobFail)!.runId;
    await act(async () => {
      exports.get(failRunId)!.resolve({
        ok: false,
        error: { kind: "render", code: "video_export_failed", message: "Encoder stalled" }
      });
    });
    expect(el.querySelector(`[data-job-id="${jobFail}"]`)?.getAttribute("data-testid")).toBe(
      "render-queue-job-failed"
    );
    expect(el.textContent).toContain("Encoder stalled");

    // Complete jobReady — must NOT write to clipboard automatically!
    await act(async () => {
      exports.get(readyRunId)!.resolve({
        ok: true,
        value: {
          path: "/cache/demo-high.mp4",
          byteSize: 12_500_000,
          widthPx: 1512,
          heightPx: 982,
          durationSec: 300,
          fromCache: false,
          cacheKey: "ck-ready"
        }
      });
    });
    expect(
      dispatchMock.mock.calls.filter(([cmd]) => cmd === "clipboard:copyVideoFile")
    ).toHaveLength(0);
    expect(el.querySelector(`[data-job-id="${jobReady}"]`)?.getAttribute("data-testid")).toBe(
      "render-queue-job-ready"
    );

    // Exercise Save, Reveal, Copy, and Native Drag on the ready job.
    const readyRow = el.querySelector(`[data-job-id="${jobReady}"]`)!;
    const findBtn = (label: string) =>
      Array.from(readyRow.querySelectorAll("button")).find((b) => b.textContent === label)!;

    await act(async () => {
      findBtn("Copy").click();
    });
    expect(dispatchMock).toHaveBeenCalledWith(
      "clipboard:copyVideoFile",
      expect.objectContaining({
        captureId: "cap-1",
        format: "mp4",
        preset: "high",
        cacheOnly: true,
        expectedCacheKey: "ck-ready"
      })
    );

    await act(async () => {
      findBtn("Save").click();
    });
    expect(dispatchMock).toHaveBeenCalledWith(
      "video:saveExport",
      expect.objectContaining({
        captureId: "cap-1",
        format: "mp4",
        preset: "high",
        cacheOnly: true,
        expectedCacheKey: "ck-ready"
      })
    );

    await act(async () => {
      findBtn("Reveal").click();
    });
    expect(dispatchMock).toHaveBeenCalledWith(
      "video:revealExport",
      expect.objectContaining({
        captureId: "cap-1",
        format: "mp4",
        preset: "high",
        cacheOnly: true,
        expectedCacheKey: "ck-ready"
      })
    );

    const dragHandle = readyRow.querySelector("a.render-queue-toast__drag") as HTMLAnchorElement;
    expect(dragHandle.draggable).toBe(true);
    act(() => {
      dragHandle.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    });
    expect(startVideoDragMock).toHaveBeenCalledWith(
      "cap-1",
      "mp4",
      "high",
      { start: 0, end: 300 },
      undefined,
      { includeMicrophone: true, includeSystemAudio: false },
      { cacheOnly: true, expectedCacheKey: "ck-ready" }
    );

    // Retry the cancelled job → mints a fresh runId and re-queues.
    const oldCancelRunId = queueApi!.state.jobs.find((j) => j.id === jobCancel)!.runId;
    const retryBtn = Array.from(
      el.querySelector(`[data-job-id="${jobCancel}"]`)!.querySelectorAll("button")
    ).find((b) => b.textContent === "Retry")!;
    act(() => {
      retryBtn.click();
    });
    const retriedJob = queueApi!.state.jobs.find((j) => j.id === jobCancel)!;
    expect(retriedJob.status).toBe("queued");
    expect(retriedJob.runId).not.toBe(oldCancelRunId);

    // Collapse back to compact state.
    act(() => {
      (el.querySelector('[data-testid="render-queue-toggle"]') as HTMLButtonElement).click();
    });
    expect(
      el.querySelector('[data-testid="video-render-queue-toast"]')?.getAttribute("data-state")
    ).toBe("compact");
  });

  test("stale cache error on a ready job invalidates ready state and offers Retry instead of silently encoding", async () => {
    dispatchMock.mockImplementation((name: string) => {
      if (name === "video:export") {
        return Promise.resolve({
          ok: true,
          value: {
            path: "/cache/demo-high.mp4",
            byteSize: 5_000_000,
            widthPx: 1512,
            heightPx: 982,
            durationSec: 120,
            fromCache: false,
            cacheKey: "ck-old"
          }
        });
      }
      if (name === "video:saveExport") {
        return Promise.resolve({
          ok: false,
          error: {
            kind: "render",
            code: "video_export_stale",
            message: "The video edit, preset, or audio changed since this render."
          }
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    const el = mountToast();
    await act(async () => {
      queueApi!.enqueueRender({
        coords: { captureId: "cap-1", format: "mp4", preset: "high", range: { start: 0, end: 120 } },
        cacheKey: "ck-old",
        captureLabel: "Demo",
        detail: "1512 × 982 · 2:00"
      });
    });

    const saveBtn = Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Save")!;
    await act(async () => {
      saveBtn.click();
    });

    expect(el.textContent).toContain("Render failed");
    expect(el.textContent).toContain("Retry");
  });

  test("rapid double enqueue and double retry before commit only launch a single video:export each", async () => {
    const exports = new Map<string, Deferred<unknown>>();
    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "video:export") {
        const d = deferred<unknown>();
        exports.set(String(req.runId), d);
        return d.promise;
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    mountToast();

    let firstId = "";
    let secondId = "";
    act(() => {
      firstId = queueApi!.enqueueRender({
        coords: { captureId: "cap-dup", format: "mp4", preset: "high", range: { start: 0, end: 120 } },
        cacheKey: "ck-dup",
        captureLabel: "Demo",
        detail: "1512 × 982 · 2:00"
      });
      secondId = queueApi!.enqueueRender({
        coords: { captureId: "cap-dup", format: "mp4", preset: "high", range: { start: 0, end: 120 } },
        cacheKey: "ck-dup",
        captureLabel: "Demo",
        detail: "1512 × 982 · 2:00"
      });
    });

    expect(secondId).toBe(firstId);
    expect(dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export")).toHaveLength(1);

    // Fail the single run, then call retryJob twice in the same tick before commit.
    const firstRunId = queueApi!.state.jobs[0]!.runId;
    await act(async () => {
      exports.get(firstRunId)!.resolve({
        ok: false,
        error: { kind: "render", code: "video_export_failed", message: "boom" }
      });
    });

    act(() => {
      queueApi!.retryJob(firstId);
      queueApi!.retryJob(firstId);
    });

    // Only one retry export should have been launched (2 total across initial + retry).
    expect(dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export")).toHaveLength(2);
  });

  test("a slow ready-file Save dialog settling after retry cannot clobber the active retry", async () => {
    let exportCount = 0;
    const secondExport = deferred<unknown>();
    const slowSave = deferred<unknown>();

    dispatchMock.mockImplementation((name: string) => {
      if (name === "video:export") {
        exportCount += 1;
        if (exportCount === 1) {
          return Promise.resolve({
            ok: true,
            value: {
              path: "/cache/demo.mp4",
              byteSize: 5_000_000,
              widthPx: 1512,
              heightPx: 982,
              durationSec: 120,
              fromCache: false,
              cacheKey: "ck-save-race"
            }
          });
        }
        return secondExport.promise;
      }
      if (name === "video:saveExport") {
        return slowSave.promise;
      }
      if (name === "video:revealExport") {
        return Promise.resolve({
          ok: false,
          error: { kind: "render", code: "video_export_not_cached", message: "Cache evicted" }
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    mountToast();

    let jobId = "";
    await act(async () => {
      jobId = queueApi!.enqueueRender({
        coords: { captureId: "cap-race", format: "mp4", preset: "high", range: { start: 0, end: 120 } },
        cacheKey: "ck-save-race",
        captureLabel: "Demo",
        detail: "1512 × 982 · 2:00"
      });
    });

    // Start Save (awaits slow native dialog), then Reveal invalidates and user clicks Retry.
    let savePromise!: Promise<void>;
    await act(async () => {
      savePromise = queueApi!.saveJob(jobId);
      await queueApi!.revealJob(jobId);
    });
    expect(queueApi!.state.jobs[0]?.status).toBe("failed");

    act(() => {
      queueApi!.retryJob(jobId);
    });
    const retryRunId = queueApi!.state.jobs[0]!.runId;
    expect(queueApi!.state.jobs[0]?.status).toBe("queued");

    // Late failure from the superseded Save dialog must NOT overwrite the active retry!
    await act(async () => {
      slowSave.resolve({
        ok: false,
        error: { kind: "render", code: "video_export_stale", message: "Old save stale" }
      });
      await savePromise;
    });
    expect(queueApi!.state.jobs[0]?.status).toBe("queued");
    expect(queueApi!.state.jobs[0]?.runId).toBe(retryRunId);
    expect(queueApi!.state.jobs[0]?.error).toBeNull();
  });

  test("warns on active and ready muted MP4 jobs without blocking actions, and Include audio / Render with audio re-enables and re-renders", async () => {
    const exports = new Map<string, Deferred<unknown>>();
    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "video:export") {
        const d = deferred<unknown>();
        exports.set(String(req.runId), d);
        return d.promise;
      }
      if (name === "video:cancelExport") {
        const d = exports.get(String(req.runId));
        d?.resolve({
          ok: false,
          error: { kind: "render", code: "video_export_cancelled", message: "Cancelled" }
        });
        return Promise.resolve({ ok: true, value: undefined });
      }
      return Promise.resolve({ ok: true, value: { path: "/Users/demo/out.mp4" } });
    });

    const el = mountToast();
    const mutedWarning = {
      excludedMicrophone: true,
      excludedSystemAudio: false,
      allAudioExcluded: true,
      tracksLabel: "Mic audio"
    } as const;

    let mutedJobId = "";
    act(() => {
      mutedJobId = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-muted",
          format: "mp4",
          preset: "high",
          range: { start: 0, end: 69 },
          audio: { includeMicrophone: false, includeSystemAudio: false }
        },
        cacheKey: "ck-muted",
        presenterRevision: "pres-v1",
        captureLabel: "Pull request review",
        detail: "1440 × 938 · 1:06 · 7 cuts · Muted",
        excludedAudio: mutedWarning
      });
    });

    // Active compact toast displays unmistakable warning banner.
    const activeWarning = el.querySelector('[data-testid="render-queue-audio-warning"]');
    expect(activeWarning).not.toBeNull();
    expect(activeWarning?.textContent).toContain("Mic audio is OFF — rendering muted");
    expect(activeWarning?.textContent).toContain("Include audio");

    // Finish render → Ready compact toast keeps warning banner right above ready actions.
    const firstRunId = queueApi!.state.jobs.find((j) => j.id === mutedJobId)!.runId;
    await act(async () => {
      exports.get(firstRunId)!.resolve({
        ok: true,
        value: {
          path: "/cache/muted.mp4",
          byteSize: 49_700_000,
          widthPx: 1440,
          heightPx: 938,
          durationSec: 66,
          fromCache: false,
          cacheKey: "ck-muted"
        }
      });
    });

    const readyWarning = el.querySelector('[data-testid="render-queue-audio-warning"]');
    expect(readyWarning).not.toBeNull();
    expect(readyWarning?.textContent).toContain("Mic audio was OFF — rendered muted");
    expect(readyWarning?.textContent).toContain("Render with audio");
    // Non-blocking: Save/Copy/Reveal/Drag are still immediately usable.
    expect(Array.from(el.querySelectorAll("button")).some((b) => b.textContent === "Save")).toBe(
      true
    );

    // Expanded view also displays the warning banner on the muted item.
    act(() => {
      (el.querySelector('[data-testid="render-queue-toggle"]') as HTMLButtonElement).click();
    });
    expect(
      el.querySelector(`[data-job-id="${mutedJobId}"] [data-testid="render-queue-audio-warning"]`)
    ).not.toBeNull();

    // Clicking "Render with audio" writes settings:write and launches a fresh render with mic ON.
    const renderWithAudioBtn = el.querySelector(
      `[data-job-id="${mutedJobId}"] .render-queue-toast__audio-warning-btn`
    ) as HTMLButtonElement;
    act(() => {
      renderWithAudioBtn.click();
    });

    expect(dispatchMock).toHaveBeenCalledWith("settings:write", {
      recording: { mp4IncludeMicrophone: true }
    });
    const exportCalls = dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export");
    expect(exportCalls).toHaveLength(2);
    expect(exportCalls[1]![1]).toMatchObject({
      captureId: "cap-muted",
      format: "mp4",
      preset: "high",
      audio: { includeMicrophone: true, includeSystemAudio: false }
    });
    const audioJob = queueApi!.state.jobs.find((j) => j.id !== mutedJobId)!;
    expect(audioJob.excludedAudio).toBeNull();
    expect(audioJob.detail).toContain("Mic");
    expect(audioJob.detail).not.toContain("Muted");
    expect(audioJob.presenterRevision).toBe("pres-v1");
  });

  test("Render with audio promotes an existing ready or restarted with-audio job ahead of the muted job in compact view", async () => {
    const exports = new Map<string, Deferred<unknown>>();
    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "video:export") {
        const d = deferred<unknown>();
        exports.set(String(req.runId), d);
        return d.promise;
      }
      return Promise.resolve({ ok: true, value: { path: "/Users/demo/out.mp4" } });
    });

    const el = mountToast();
    const mutedWarning = {
      excludedMicrophone: true,
      excludedSystemAudio: false,
      allAudioExcluded: true,
      tracksLabel: "Mic audio"
    } as const;

    // 1. User first renders with Mic ON → completes ready.
    let audioJobId = "";
    act(() => {
      audioJobId = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-promote",
          format: "mp4",
          preset: "high",
          range: { start: 0, end: 69 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        },
        cacheKey: "ck-audio",
        captureLabel: "Demo",
        detail: "1440 × 938 · 1:06 · Mic",
        excludedAudio: null
      });
    });
    const audioRun1 = queueApi!.state.jobs.find((j) => j.id === audioJobId)!.runId;
    await act(async () => {
      exports.get(audioRun1)!.resolve({
        ok: true,
        value: {
          path: "/cache/audio.mp4",
          byteSize: 50_000_000,
          widthPx: 1440,
          heightPx: 938,
          durationSec: 66,
          fromCache: false,
          cacheKey: "ck-audio"
        }
      });
    });

    // 2. Later user renders muted → sits at index 0 ahead of audioJobId, showing muted warning.
    let mutedJobId = "";
    act(() => {
      mutedJobId = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-promote",
          format: "mp4",
          preset: "high",
          range: { start: 0, end: 69 },
          audio: { includeMicrophone: false, includeSystemAudio: false }
        },
        cacheKey: "ck-muted",
        captureLabel: "Demo",
        detail: "1440 × 938 · 1:06 · Muted",
        excludedAudio: mutedWarning
      });
    });
    const mutedRun = queueApi!.state.jobs.find((j) => j.id === mutedJobId)!.runId;
    await act(async () => {
      exports.get(mutedRun)!.resolve({
        ok: true,
        value: {
          path: "/cache/muted.mp4",
          byteSize: 49_000_000,
          widthPx: 1440,
          heightPx: 938,
          durationSec: 66,
          fromCache: false,
          cacheKey: "ck-muted"
        }
      });
    });

    expect(el.querySelector('[data-testid="render-queue-audio-warning"]')).not.toBeNull();
    expect(queueApi!.state.jobs[0]!.id).toBe(mutedJobId);

    // 3. Clicking "Render with audio" on the compact toast must promote the existing ready
    // with-audio job to index 0 so compact toast switches off the muted job immediately!
    act(() => {
      (el.querySelector(".render-queue-toast__audio-warning-btn") as HTMLButtonElement).click();
    });
    expect(queueApi!.state.jobs[0]!.id).toBe(audioJobId);
    expect(el.querySelector('[data-testid="render-queue-audio-warning"]')).toBeNull();
    expect(el.textContent).toContain("Mic");
    expect(el.textContent).not.toContain("Muted");

    // 4. Case 2: If a matching with-audio job was previously FAILED at index > 0 and gets
    // restarted via "Render with audio", it moves to index 0 and stays focused when ready.
    let failedAudioId = "";
    act(() => {
      failedAudioId = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-promote-2",
          format: "mp4",
          preset: "med",
          range: { start: 0, end: 69 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        },
        cacheKey: "ck-audio-2",
        captureLabel: "Demo 2",
        detail: "1080 × 702 · 1:06 · Mic",
        excludedAudio: null
      });
    });
    const failedRun1 = queueApi!.state.jobs.find((j) => j.id === failedAudioId)!.runId;
    await act(async () => {
      exports.get(failedRun1)!.resolve({
        ok: false,
        error: { kind: "render", code: "video_export_failed", message: "boom" }
      });
    });

    let mutedJob2Id = "";
    act(() => {
      mutedJob2Id = queueApi!.enqueueRender({
        coords: {
          captureId: "cap-promote-2",
          format: "mp4",
          preset: "med",
          range: { start: 0, end: 69 },
          audio: { includeMicrophone: false, includeSystemAudio: false }
        },
        cacheKey: "ck-muted-2",
        captureLabel: "Demo 2",
        detail: "1080 × 702 · 1:06 · Muted",
        excludedAudio: mutedWarning
      });
    });
    const mutedRun2 = queueApi!.state.jobs.find((j) => j.id === mutedJob2Id)!.runId;
    await act(async () => {
      exports.get(mutedRun2)!.resolve({
        ok: true,
        value: {
          path: "/cache/muted-2.mp4",
          byteSize: 20_000_000,
          widthPx: 1080,
          heightPx: 702,
          durationSec: 66,
          fromCache: false,
          cacheKey: "ck-muted-2"
        }
      });
    });

    // Restart failedAudioId via includeAudioAndRender on mutedJob2Id → promoted to index 0.
    act(() => {
      queueApi!.includeAudioAndRender(mutedJob2Id);
    });
    expect(queueApi!.state.jobs[0]!.id).toBe(failedAudioId);
    const restartedRun = queueApi!.state.jobs[0]!.runId;
    await act(async () => {
      exports.get(restartedRun)!.resolve({
        ok: true,
        value: {
          path: "/cache/audio-2.mp4",
          byteSize: 21_000_000,
          widthPx: 1080,
          heightPx: 702,
          durationSec: 66,
          fromCache: false,
          cacheKey: "ck-audio-2"
        }
      });
    });
    // Compact toast stays on the ready with-audio job (not reverting to mutedJob2Id)!
    expect(queueApi!.state.jobs[0]!.id).toBe(failedAudioId);
    expect(el.querySelector('[data-testid="render-queue-audio-warning"]')).toBeNull();
  });
});
