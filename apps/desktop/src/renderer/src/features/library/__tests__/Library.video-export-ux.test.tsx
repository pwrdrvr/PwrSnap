// Integration tests for the Library export UX across preset cards, drag handles,
// Render Queue Toast, quick clips, heavy edits, cached hits, and stale-selection
// invalidation.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { CaptureRecord, VideoPresetMetric, VideoRange } from "@pwrsnap/shared";
import { EVENT_CHANNELS } from "@pwrsnap/shared";
import { VideoRenderQueueProvider } from "../../shared/VideoRenderQueueContext";
import { VideoRenderQueueToast } from "../../shared/VideoRenderQueueToast";
import { VideoExportPresetsPanel } from "../../shared/VideoExportPresetsPanel";
import { resolveVideoExportCardMeta } from "../../shared/video-export-card-mode";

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

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  dispatchMock.mockReset();
  startVideoDragMock.mockReset();
  listeners.clear();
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

function makeVideoRecord(options: {
  id: string;
  widthPx: number;
  heightPx: number;
  durationSec: number;
  segments?: VideoRange[];
  hasMic?: boolean;
}): CaptureRecord {
  const segments = options.segments ?? [{ start: 0, end: options.durationSec }];
  return {
    id: options.id,
    kind: "video",
    captured_at: "2026-12-01T12:00:00.000Z",
    legacy_src_path: `/tmp/${options.id}.mp4`,
    bundle_path: null,
    flat_png_path: null,
    bundle_modified_at: null,
    bundle_format_version: 1,
    bundle_edits_version: 0,
    width_px: options.widthPx,
    height_px: options.heightPx,
    device_pixel_ratio: 2,
    byte_size: 25_000_000,
    sha256: `sha-${options.id}`,
    edits_version: 0,
    source_app_bundle_id: "com.example.demo",
    source_app_name: "Demo",
    source_window_title: "Walkthrough",
    has_alpha: false,
    deleted_at: null,
    video: {
      durationSec: options.durationSec,
      containerFormat: "mp4",
      hasSystemAudio: false,
      hasMicrophoneAudio: options.hasMic ?? true,
      requestedSystemAudio: false,
      requestedMicrophone: options.hasMic ?? true,
      defaultRange: { start: 0, end: options.durationSec },
      segments,
      previewPath: null,
      previewStatus: "ready"
    }
  } as CaptureRecord;
}

function mountPanel(record: CaptureRecord, range?: VideoRange, segments?: VideoRange[]) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  return act(async () => {
    root!.render(
      createElement(
        VideoRenderQueueProvider,
        null,
        createElement(VideoExportPresetsPanel, {
          captureId: record.id,
          audioTracks: {
            microphone: record.video?.hasMicrophoneAudio ?? false,
            systemAudio: record.video?.hasSystemAudio ?? false
          },
          range: range ?? record.video?.defaultRange,
          segments,
          record,
          shortcutPlatform: "darwin"
        }),
        createElement(VideoRenderQueueToast)
      )
    );
  });
}

describe("Library video export UX", () => {
  test("quick clip stays immediate with File drag enabled and no Encode+copy warning", async () => {
    const quick = makeVideoRecord({ id: "cap-quick", widthPx: 1280, heightPx: 720, durationSec: 2 });
    const metrics: VideoPresetMetric[] = [
      {
        format: "mp4",
        preset: "high",
        widthPx: 1280,
        heightPx: 720,
        byteSize: 1_500_000,
        fromCache: false,
        cacheKey: "ck-quick-high",
        estimatedRenderMs: 520,
        requiresExplicitRender: false
      }
    ];
    dispatchMock.mockImplementation((name: string) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: false } }
        });
      }
      if (name === "video:presetMetrics") return Promise.resolve({ ok: true, value: { metrics } });
      if (name === "video:export") {
        return Promise.resolve({
          ok: true,
          value: {
            path: "/cache/quick-high.mp4",
            byteSize: 1_400_000,
            widthPx: 1280,
            heightPx: 720,
            durationSec: 2,
            fromCache: false,
            cacheKey: "ck-quick-high"
          }
        });
      }
      if (name === "clipboard:copyVideoFile") {
        return Promise.resolve({ ok: true, value: { path: "/cache/alias/quick-high.mp4" } });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await mountPanel(quick);

    const mp4Row = container!.querySelector('[data-testid="psl-copy-row-video-mp4"]')!;
    const highCard = mp4Row.querySelectorAll(".fo__copy-card")[2]!;
    const highBtn = highCard.querySelector("button.fo__copy-btn") as HTMLButtonElement;
    const highFile = highCard.querySelector("a.fo__copy-file") as HTMLAnchorElement;

    expect(highBtn.dataset.tip).toBe("Copy High MP4 to clipboard · ⌘6");
    expect(highFile.textContent).toBe("File");
    expect(highFile.draggable).toBe(true);

    await act(async () => {
      highBtn.click();
    });
    expect(dispatchMock).toHaveBeenCalledWith(
      "clipboard:copyVideoFile",
      expect.objectContaining({
        captureId: "cap-quick",
        format: "mp4",
        preset: "high",
        expectedCacheKey: "ck-quick-high"
      })
    );
    // Quick clip does not pop the background render queue toast.
    expect(container!.querySelector('[data-testid="video-render-queue-toast"]')).toBeNull();
  });

  test("heavy edit exposes explicit Render action, blocks drag-triggered encode, queues render, and flips to instant cached after completion", async () => {
    const spans: VideoRange[] = [
      { start: 0, end: 80 },
      { start: 90, end: 180 },
      { start: 195, end: 300 }
    ];
    const heavy = makeVideoRecord({
      id: "cap-heavy",
      widthPx: 1512,
      heightPx: 982,
      durationSec: 300,
      segments: spans
    });

    let highCached = false;
    let resolveExport!: (value: unknown) => void;

    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: false } }
        });
      }
      if (name === "video:presetMetrics") {
        const audio = req.audio as { includeMicrophone: boolean } | undefined;
        const micOn = audio?.includeMicrophone ?? true;
        const cacheKey = micOn ? "ck-heavy-high-mic1" : "ck-heavy-high-mic0";
        const isHit = highCached && micOn;
        return Promise.resolve({
          ok: true,
          value: {
            metrics: [
              {
                format: "mp4",
                preset: "high",
                widthPx: 1512,
                heightPx: 982,
                byteSize: isHit ? 14_200_000 : 18_000_000,
                fromCache: isHit,
                cacheKey,
                estimatedRenderMs: isHit ? 0 : 42_000,
                requiresExplicitRender: !isHit
              }
            ]
          }
        });
      }
      if (name === "video:export") {
        return new Promise((resolve) => {
          resolveExport = resolve;
        });
      }
      if (name === "clipboard:copyVideoFile") {
        return Promise.resolve({ ok: true, value: { path: "/cache/alias/heavy-high.mp4" } });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await mountPanel(heavy, { start: 0, end: 300 }, spans);

    const mp4Row = container!.querySelector('[data-testid="psl-copy-row-video-mp4"]')!;
    const highCard = mp4Row.querySelectorAll(".fo__copy-card")[2]!;
    const highBtn = highCard.querySelector("button.fo__copy-btn") as HTMLButtonElement;
    const highChip = highCard.querySelector("a.fo__copy-file") as HTMLAnchorElement;

    // Uncached heavy edit exposes explicit Render action and disables native drag.
    expect(highCard.getAttribute("data-export-mode")).toBe("render-first");
    expect(highBtn.dataset.tip).toBe("Render High MP4 · ⌘6");
    expect(highChip.textContent).toBe("Render");
    expect(highChip.draggable).toBe(false);

    // Dragging the unrendered chip must NOT start native drag or encode.
    act(() => {
      highChip.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    });
    expect(startVideoDragMock).not.toHaveBeenCalled();
    expect(dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export")).toHaveLength(0);

    // Clicking the card enqueues into the Render Queue Toast (no clipboard write!).
    act(() => {
      highBtn.click();
    });
    expect(dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export")).toHaveLength(1);
    expect(
      dispatchMock.mock.calls.filter(([cmd]) => cmd === "clipboard:copyVideoFile")
    ).toHaveLength(0);
    expect(container!.querySelector('[data-testid="video-render-queue-toast"]')).not.toBeNull();

    // Finish render → cache is now populated, toast becomes ready, card flips to instant cached!
    highCached = true;
    await act(async () => {
      resolveExport({
        ok: true,
        value: {
          path: "/cache/heavy-high.mp4",
          byteSize: 14_200_000,
          widthPx: 1512,
          heightPx: 982,
          durationSec: 275,
          fromCache: false,
          cacheKey: "ck-heavy-high-mic1"
        }
      });
    });

    expect(
      dispatchMock.mock.calls.filter(([cmd]) => cmd === "clipboard:copyVideoFile")
    ).toHaveLength(0);
    expect(highCard.getAttribute("data-export-mode")).toBe("cached");
    expect(highBtn.dataset.tip).toBe("Copy High MP4 to clipboard · ⌘6");
    expect(highChip.textContent).toBe("File");
    expect(highChip.draggable).toBe(true);

    // Toggling Mic OFF changes cache identity → card immediately returns to Render,
    // refusing to deliver the Mic-ON cached file!
    const micToggle = container!.querySelector(
      'button.psl__copy-audio-toggle[data-track="microphone"]'
    ) as HTMLButtonElement;
    await act(async () => {
      micToggle.click();
      // Echo settings change from main.
      const settingsListeners = listeners.get(EVENT_CHANNELS.settingsChanged);
      if (settingsListeners) {
        for (const fn of settingsListeners) {
          fn({
            settings: {
              recording: { mp4IncludeMicrophone: false, mp4IncludeSystemAudio: false }
            }
          });
        }
      }
    });

    expect(highCard.getAttribute("data-export-mode")).toBe("render-first");
    expect(highChip.textContent).toBe("Render");
    expect(highChip.draggable).toBe(false);
  });

  test("copyShortcut chord on a heavy uncached clip enqueues a background render instead of writing to the clipboard", async () => {
    const heavy = makeVideoRecord({
      id: "cap-chord-heavy",
      widthPx: 1512,
      heightPx: 982,
      durationSec: 180
    });
    dispatchMock.mockImplementation((name: string) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: false } }
        });
      }
      if (name === "video:presetMetrics") {
        return Promise.resolve({
          ok: true,
          value: {
            metrics: [
              {
                format: "mp4",
                preset: "high",
                widthPx: 1512,
                heightPx: 982,
                byteSize: 16_000_000,
                fromCache: false,
                cacheKey: "ck-chord-heavy",
                estimatedRenderMs: 25_000,
                requiresExplicitRender: true
              }
            ]
          }
        });
      }
      if (name === "video:export") {
        return Promise.resolve({
          ok: true,
          value: {
            path: "/cache/chord-heavy.mp4",
            byteSize: 15_000_000,
            widthPx: 1512,
            heightPx: 982,
            durationSec: 180,
            fromCache: false,
            cacheKey: "ck-chord-heavy"
          }
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(
          VideoRenderQueueProvider,
          null,
          createElement(VideoExportPresetsPanel, {
            captureId: heavy.id,
            audioTracks: { microphone: true, systemAudio: false },
            range: heavy.video!.defaultRange,
            record: heavy,
            shortcutPlatform: "darwin",
            copyShortcut: {
              captureId: heavy.id,
              format: "mp4",
              preset: "high",
              sequence: 1
            }
          }),
          createElement(VideoRenderQueueToast)
        )
      );
    });

    expect(dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export")).toHaveLength(1);
    expect(
      dispatchMock.mock.calls.filter(([cmd]) => cmd === "clipboard:copyVideoFile")
    ).toHaveLength(0);
    expect(container!.querySelector('[data-testid="video-render-queue-toast"]')).not.toBeNull();
  });

  test("presenter/avatar changes invalidate and re-fetch video:presetMetrics so stale cached state flips back to Render", async () => {
    const baseRecord = makeVideoRecord({
      id: "cap-presenter",
      widthPx: 1512,
      heightPx: 982,
      durationSec: 45
    });
    const withPresenterHidden: CaptureRecord = {
      ...baseRecord,
      video: {
        ...baseRecord.video!,
        camera: {
          version: 1,
          sha256: "cam-sha-1",
          width: 640,
          height: 480,
          durationSec: 45,
          offsetSec: 0,
          mimeType: "video/mp4"
        },
        avatar: {
          visible: false,
          background: "original",
          x: 0.85,
          y: 0.85,
          width: 0.2,
          shape: "circle",
          mirror: true,
          crop: { x: 0, y: 0, width: 1, height: 1 }
        }
      }
    } as CaptureRecord;
    const withPresenterVisible: CaptureRecord = {
      ...withPresenterHidden,
      video: {
        ...withPresenterHidden.video!,
        avatar: {
          ...withPresenterHidden.video!.avatar!,
          visible: true
        }
      }
    } as CaptureRecord;

    let presenterVisible = false;
    let metricsCalls = 0;
    dispatchMock.mockImplementation((name: string) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: false } }
        });
      }
      if (name === "video:presetMetrics") {
        metricsCalls += 1;
        const cached = !presenterVisible;
        return Promise.resolve({
          ok: true,
          value: {
            mp4Audio: { includeMicrophone: true, includeSystemAudio: false },
            metrics: [
              {
                format: "mp4",
                preset: "high",
                widthPx: 1512,
                heightPx: 982,
                byteSize: 8_000_000,
                fromCache: cached,
                cacheKey: cached ? "ck-pres-off" : "ck-pres-on",
                estimatedRenderMs: cached ? 0 : 12_000,
                requiresExplicitRender: !cached
              }
            ]
          }
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await mountPanel(withPresenterHidden);
    const mp4Row = container!.querySelector('[data-testid="psl-copy-row-video-mp4"]')!;
    const highCard = mp4Row.querySelectorAll(".fo__copy-card")[2]!;
    expect(highCard.getAttribute("data-export-mode")).toBe("cached");
    const callsBeforeEdit = metricsCalls;

    // Turning presenter visible must re-fetch video:presetMetrics and flip back to render-first.
    presenterVisible = true;
    await mountPanel(withPresenterVisible);
    expect(metricsCalls).toBeGreaterThan(callsBeforeEdit);
    expect(highCard.getAttribute("data-export-mode")).toBe("render-first");
  });

  test("cache invalidation on a ready toast job triggers video:presetMetrics refresh on the card", async () => {
    const heavy = makeVideoRecord({
      id: "cap-inval",
      widthPx: 1512,
      heightPx: 982,
      durationSec: 180
    });

    let cachePresent = false;
    let metricsCalls = 0;
    dispatchMock.mockImplementation((name: string) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: true, mp4IncludeSystemAudio: false } }
        });
      }
      if (name === "video:presetMetrics") {
        metricsCalls += 1;
        return Promise.resolve({
          ok: true,
          value: {
            mp4Audio: { includeMicrophone: true, includeSystemAudio: false },
            metrics: [
              {
                format: "mp4",
                preset: "high",
                widthPx: 1512,
                heightPx: 982,
                byteSize: 10_000_000,
                fromCache: cachePresent,
                cacheKey: "ck-inval",
                estimatedRenderMs: cachePresent ? 0 : 20_000,
                requiresExplicitRender: !cachePresent
              }
            ]
          }
        });
      }
      if (name === "video:export") {
        cachePresent = true;
        return Promise.resolve({
          ok: true,
          value: {
            path: "/cache/inval.mp4",
            byteSize: 10_000_000,
            widthPx: 1512,
            heightPx: 982,
            durationSec: 180,
            fromCache: false,
            cacheKey: "ck-inval"
          }
        });
      }
      if (name === "video:saveExport") {
        cachePresent = false;
        return Promise.resolve({
          ok: false,
          error: { kind: "render", code: "video_export_not_cached", message: "Cache evicted" }
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await mountPanel(heavy);
    const mp4Row = container!.querySelector('[data-testid="psl-copy-row-video-mp4"]')!;
    const highCard = mp4Row.querySelectorAll(".fo__copy-card")[2]!;
    const highBtn = highCard.querySelector("button.fo__copy-btn") as HTMLButtonElement;

    // Render completes → metrics refresh and card flips to cached.
    await act(async () => {
      highBtn.click();
    });
    expect(highCard.getAttribute("data-export-mode")).toBe("cached");
    const callsAfterComplete = metricsCalls;

    // Clicking Save on the ready toast hits video_export_not_cached → card must re-query and drop cached!
    const saveBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent === "Save"
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(metricsCalls).toBeGreaterThan(callsAfterComplete);
    expect(highCard.getAttribute("data-export-mode")).toBe("render-first");
  });

  test("resolveVideoExportCardMeta snapshots resolvedAudio from video:presetMetrics when meta.audio is omitted", () => {
    const resolved = resolveVideoExportCardMeta(
      {
        captureId: "cap-shortcut-mp4",
        captureLabel: "Walkthrough",
        sourceWidthPx: 1512,
        sourceHeightPx: 982,
        durationSec: 180,
        range: { start: 0, end: 180 },
        hasRecordedAudio: true,
        hasPresenter: false
      },
      "mp4",
      "high",
      {
        dim: "1512 × 982",
        bytes: "~16 MB",
        exact: false,
        cacheKey: "ck-shortcut-mic1",
        estimatedRenderMs: 22_000,
        requiresExplicitRender: true,
        resolvedAudio: { includeMicrophone: true, includeSystemAudio: false }
      }
    );

    expect(resolved.mode).toBe("render-first");
    expect(resolved.coords.audio).toEqual({
      includeMicrophone: true,
      includeSystemAudio: false
    });
    expect(resolved.detail).toContain("Mic");
    expect(resolved.excludedAudio).toBeNull();
  });

  test("muted MP4 preference surfaces warning in both sidebar and Render Queue Toast, with one-click Render with audio recovery", async () => {
    const narrated = makeVideoRecord({
      id: "cap-narrated-muted",
      widthPx: 1440,
      heightPx: 939,
      durationSec: 69,
      hasMic: true
    });
    let micPref = false;
    let resolveExport!: (value: unknown) => void;

    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) => {
      if (name === "settings:read") {
        return Promise.resolve({
          ok: true,
          value: { recording: { mp4IncludeMicrophone: micPref, mp4IncludeSystemAudio: true } }
        });
      }
      if (name === "settings:write") {
        const rec = (req.recording ?? {}) as { mp4IncludeMicrophone?: boolean };
        if (rec.mp4IncludeMicrophone !== undefined) micPref = rec.mp4IncludeMicrophone;
        const set = listeners.get(EVENT_CHANNELS.settingsChanged);
        if (set) {
          for (const fn of set) {
            fn({
              settings: {
                recording: { mp4IncludeMicrophone: micPref, mp4IncludeSystemAudio: true }
              }
            });
          }
        }
        return Promise.resolve({ ok: true, value: undefined });
      }
      if (name === "video:presetMetrics") {
        return Promise.resolve({
          ok: true,
          value: {
            mp4Audio: { includeMicrophone: micPref, includeSystemAudio: false },
            metrics: [
              {
                format: "mp4",
                preset: "high",
                widthPx: 1440,
                heightPx: 938,
                byteSize: 49_700_000,
                fromCache: false,
                cacheKey: micPref ? "ck-narrated-mic1" : "ck-narrated-mic0",
                estimatedRenderMs: 12_000,
                requiresExplicitRender: true
              }
            ]
          }
        });
      }
      if (name === "video:export") {
        return new Promise((resolve) => {
          resolveExport = resolve;
        });
      }
      if (name === "video:cancelExport") {
        resolveExport({
          ok: false,
          error: { kind: "render", code: "video_export_cancelled", message: "Cancelled" }
        });
        return Promise.resolve({ ok: true, value: undefined });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await mountPanel(narrated);

    // Sidebar calls out Mic OFF before the user clicks Render.
    const sidebarWarning = container!.querySelector('[data-testid="psl-copy-audio-warning"]');
    expect(sidebarWarning?.textContent).toContain("Mic audio is OFF — MP4 exports muted");

    // Starting the muted render shows the warning banner on the toast while rendering.
    const mp4Row = container!.querySelector('[data-testid="psl-copy-row-video-mp4"]')!;
    const highBtn = mp4Row.querySelectorAll("button.fo__copy-btn")[2] as HTMLButtonElement;
    act(() => {
      highBtn.click();
    });
    const toastWarning = container!.querySelector('[data-testid="render-queue-audio-warning"]');
    expect(toastWarning?.textContent).toContain("Mic audio is OFF — rendering muted");

    // Clicking "Include audio" turns Mic ON, cancels the muted render, and starts a mic-included render.
    await act(async () => {
      (toastWarning!.querySelector("button") as HTMLButtonElement).click();
    });

    expect(container!.querySelector('[data-testid="psl-copy-audio-warning"]')).toBeNull();
    expect(container!.querySelector('[data-testid="render-queue-audio-warning"]')).toBeNull();
    expect(dispatchMock).toHaveBeenCalledWith("video:cancelExport", expect.any(Object));
    const exportCalls = dispatchMock.mock.calls.filter(([cmd]) => cmd === "video:export");
    expect(exportCalls).toHaveLength(2);
    expect(exportCalls[1]![1]).toMatchObject({
      audio: { includeMicrophone: true, includeSystemAudio: false }
    });
  });
});
