// TrayMenu — the Recent section. A strip of the five newest snaps picks
// which one the section shows; the picture and its Open chip open it full
// size in the Library; Trash (two clicks) moves it to the Library's Trash.
// A pick holds only while the newest snap is the one it was made under:
// a new capture brings the section back to the newest.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { DEFAULT_HOTKEYS } from "@pwrsnap/shared";
import { TrayMenu } from "../TrayMenu";

function snap(n: number) {
  return {
    id: `snap_${n}`,
    kind: "image",
    captured_at: new Date(Date.now() - n * 60_000).toISOString(),
    width_px: 1600 + n,
    height_px: 1000,
    device_pixel_ratio: 1,
    byte_size: 800_000,
    edits_version: 0,
    source_app_name: "Cereal Box",
    video: null
  };
}

const library = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("../../../lib/useLibrary", () => ({
  useLibrary: () => ({
    loading: false,
    isLoadingMore: false,
    rows: library.rows,
    hasMore: false,
    appStats: [],
    totalLive: library.rows.length,
    error: null,
    loadMore: async () => undefined,
    refresh: async () => undefined
  }),
  useSelectedCaptureId: () => [null, () => undefined]
}));

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
    class ResizeObserver {
      observe(): void {
        return;
      }
      unobserve(): void {
        return;
      }
      disconnect(): void {
        return;
      }
    } as unknown as typeof ResizeObserver;
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let dispatch: ReturnType<typeof vi.fn>;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  delete (window as { pwrsnapApi?: unknown }).pwrsnapApi;
});

async function renderTray(): Promise<HTMLDivElement> {
  dispatch = vi.fn(async (name: string) => {
    if (name === "settings:read") {
      return { ok: true, value: { hotkeys: DEFAULT_HOTKEYS, experimental: { dpiAwareExport: false, allowRetinaExport: true } } };
    }
    if (name === "system:listDisplays") return { ok: true, value: { displays: [] } };
    if (name === "capture:presetMetrics" || name === "video:presetMetrics") {
      return { ok: true, value: { metrics: [] } };
    }
    return { ok: true, value: undefined };
  });
  window.pwrsnapApi = {
    platform: "darwin",
    dispatch,
    on: () => () => undefined,
    requestTrayResize: vi.fn(),
    startCaptureDrag: vi.fn()
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await rerender();
  return container;
}

async function rerender(): Promise<void> {
  await act(async () => {
    root?.render(createElement(TrayMenu));
  });
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

const shownSrc = (el: HTMLElement): string =>
  el.querySelector<HTMLImageElement>(".ps-tray__last-preview img")?.getAttribute("src") ?? "";
const strip = (el: HTMLElement): HTMLButtonElement[] =>
  Array.from(el.querySelectorAll<HTMLButtonElement>(".ps-tray__strip-t"));
const calls = (verb: string): unknown[] =>
  dispatch.mock.calls.filter(([name]) => name === verb).map(([, req]) => req);

test("the strip shows the five newest and picks which one the section shows", async () => {
  library.rows = [0, 1, 2, 3, 4, 5, 6].map(snap);
  const el = await renderTray();
  expect(strip(el)).toHaveLength(5);
  expect(strip(el)[0]!.getAttribute("aria-pressed")).toBe("true");
  expect(shownSrc(el)).toContain("snap_0");

  await act(async () => {
    strip(el)[2]!.click();
  });
  expect(shownSrc(el)).toContain("snap_2");
  expect(strip(el)[2]!.getAttribute("aria-pressed")).toBe("true");

  // The copy cards follow the pick.
  await act(async () => {
    el.querySelector<HTMLButtonElement>(".ps-tray__last-copy .fo__copy-btn")!.click();
  });
  expect(calls("clipboard:copy").at(-1)).toEqual({ captureId: "snap_2", preset: "low" });
});

test("a new capture brings the section back to the newest", async () => {
  library.rows = [1, 2, 3].map(snap);
  const el = await renderTray();
  await act(async () => {
    strip(el)[2]!.click();
  });
  expect(shownSrc(el)).toContain("snap_3");
  library.rows = [0, 1, 2, 3].map(snap);
  await rerender();
  expect(shownSrc(el)).toContain("snap_0");
  // The same rows again do not undo a fresh pick.
  await act(async () => {
    strip(el)[1]!.click();
  });
  await rerender();
  expect(shownSrc(el)).toContain("snap_1");
});

test("the picture and the Open chip open the shown snap full size", async () => {
  library.rows = [0, 1].map(snap);
  const el = await renderTray();
  await act(async () => {
    strip(el)[1]!.click();
  });
  await act(async () => {
    el.querySelector<HTMLImageElement>(".ps-tray__last-preview img")!.click();
  });
  await act(async () => {
    el.querySelector<HTMLButtonElement>(".ps-tray__last-edit")!.click();
  });
  expect(calls("library:openInLibrary")).toEqual([{ captureId: "snap_1" }, { captureId: "snap_1" }]);
  expect(el.querySelector(".ps-tray__last-edit")?.textContent).toBe("Open");
});

test("Trash takes two clicks and moves the shown snap to Trash", async () => {
  library.rows = [0, 1].map(snap);
  const el = await renderTray();
  const trash = el.querySelector<HTMLButtonElement>('[data-testid="tray-last-trash"]')!;
  await act(async () => {
    trash.click();
  });
  expect(calls("library:delete")).toEqual([]);
  await act(async () => {
    trash.click();
  });
  expect(calls("library:delete")).toEqual([{ id: "snap_0" }]);
  expect(calls("library:purge")).toEqual([]);
});

test("one snap: no strip", async () => {
  library.rows = [snap(0)];
  const el = await renderTray();
  expect(el.querySelector(".ps-tray__strip")).toBeNull();
});

test("video preview keeps the tray Open chip clear of bottom native video controls", async () => {
  library.rows = [
    {
      ...snap(0),
      kind: "video",
      video: {
        durationSec: 12,
        fps: 30,
        hasSystemAudio: false,
        hasMicrophoneAudio: false,
        requestedSystemAudio: false,
        requestedMicrophone: false
      }
    }
  ];
  const el = await renderTray();
  expect(el.querySelector(".ps-tray__last-preview video")).not.toBeNull();
  expect(el.querySelector(".ps-tray__last-preview .ps-tray__last-edit")).not.toBeNull();

  const cssPath = join(dirname(fileURLToPath(import.meta.url)), "../../../styles/library.css");
  const css = readFileSync(cssPath, "utf8");
  const match = css.match(/\.ps-tray__last-preview:has\(video\)\s+\.ps-tray__last-edit\s*\{([^}]*)\}/);
  expect(match).not.toBeNull();
  const block = match![1]!;
  expect(block).toMatch(/top:\s*8px/);
  expect(block).toMatch(/bottom:\s*auto/);
  expect(block).toMatch(/left:\s*8px/);
  expect(block).toMatch(/right:\s*auto/);
});
