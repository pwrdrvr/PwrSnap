// Component tests for RegionSelector — the region/window capture
// selector overlay. Drives the component via React's `act` + raw
// window-dispatched DOM events (the component attaches its handlers to
// `window`), mirroring the harness in
// features/editor/__tests__/CropTool.test.tsx. The repo does not use
// @testing-library/react.
//
// jsdom applies no CSS, so visibility-by-state assertions check the
// data-* attributes the CSS keys on (body[data-interaction],
// body[data-mode]) rather than computed styles. Geometry is read from
// inline styles, which the component writes directly.

import { planExtentMask } from "../../../../../main/capture/extent-mask";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import fc from "fast-check";
import {
  BURST_FPS_CHOICES,
  BURST_LIMIT_CHOICES,
  MAX_SELECTOR_EXTENTS,
  shortDeviceLabel
} from "@pwrsnap/shared";

import type {
  SelectorChooserGrant,
  SelectorPeerPicks,
  SelectorRawSnapshotDescriptor,
  WindowSnapEntry
} from "../../../preload-types";
import { RegionSelector } from "../RegionSelector";
import { BURST_CARD_CLOSE_MS, BURST_CARD_OPEN_MS } from "../BurstModeButton";
import { __resetEscapeClaimForTests } from "../../../lib/useDismissable";
import { __resetMediaOpensForTests } from "../../shared/media-opens";
import { burstPlanTag } from "../../burst/burst-options";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

type ModePayload = {
  mode: "auto" | "region" | "window";
  screenUrl?: string;
  snapshot?: SelectorRawSnapshotDescriptor;
  intent?: "snap" | "video";
  cursor?: boolean;
  sources?: { microphone: boolean; systemAudio: boolean };
  devices?: {
    microphone: { deviceId: string; label: string } | null;
    camera: { deviceId: string; label: string } | null;
  };
  quickCaptureAction?: "ask" | "snap" | "record";
  hudStyle?: "shutter" | "clapperboard";
  burstOffered?: boolean;
  burst?: { fps: 1 | 3 | 5 | 10; limitSeconds: 0 | 3 | 5 | 10 | 30 };
  invocationId?: string;
  generation?: number;
  multiDisplay?: boolean;
  chooserHeld?: boolean;
};
type PresentationPayload = {
  invocationId: string;
  generation: number;
  screenUrl: string;
};
type SnapshotPayload = {
  windows: WindowSnapEntry[];
  displayBounds: { width: number; height: number };
  cursor?: { x: number; y: number };
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

let modeHandler: ((p: ModePayload) => void) | null = null;
let snapshotHandler: ((p: SnapshotPayload) => void) | null = null;
let keyHandler: ((p: { key: string }) => void) | null = null;
let presentationHandler: ((p: PresentationPayload) => void) | null = null;
let peerPicksHandler: ((p: SelectorPeerPicks) => void) | null = null;
let livenessPingHandler: ((p: { token: string }) => void) | null = null;
const answerSelectorLiveness = vi.fn();
const unsubscribeLivenessPing = vi.fn();
let chooserHandler: ((p: SelectorChooserGrant) => void) | null = null;
const reportSelectorChooserReleased = vi.fn();
const submitRegion = vi.fn();
const reportSelectorPicks = vi.fn();
const requestSelectorFocus = vi.fn();
const notifySelectorSnapshotPainted = vi.fn();
const notifySelectorPresented = vi.fn();
const readSelectorSnapshot = vi.fn();

function installSelectorApi(): void {
  modeHandler = null;
  snapshotHandler = null;
  keyHandler = null;
  presentationHandler = null;
  peerPicksHandler = null;
  livenessPingHandler = null;
  answerSelectorLiveness.mockReset();
  unsubscribeLivenessPing.mockReset();
  chooserHandler = null;
  reportSelectorChooserReleased.mockReset();
  submitRegion.mockReset();
  reportSelectorPicks.mockReset();
  requestSelectorFocus.mockReset();
  notifySelectorSnapshotPainted.mockReset();
  notifySelectorPresented.mockReset();
  readSelectorSnapshot.mockReset();
  readSelectorSnapshot.mockResolvedValue({ ok: false, code: "not_mapped" });
  window.pwrsnapApi = {
    platform: "test",
    versions: { chrome: "", electron: "", node: "" },
    dispatch: vi.fn(),
    on: vi.fn(() => () => undefined),
    submitRegion,
    notifySelectorSnapshotPainted,
    readSelectorSnapshot,
    notifySelectorPresented,
    onSelectorPresentationRequest: (h: (p: PresentationPayload) => void) => {
      presentationHandler = h;
      return () => undefined;
    },
    onWindowListSnapshot: (h: (p: SnapshotPayload) => void) => {
      snapshotHandler = h;
      return () => undefined;
    },
    onSelectorKey: (h: (p: { key: string }) => void) => {
      keyHandler = h;
      return () => undefined;
    },
    onSelectorLivenessPing: (h: (p: { token: string }) => void) => {
      livenessPingHandler = h;
      return unsubscribeLivenessPing;
    },
    answerSelectorLiveness,
    onSelectorMode: (h: (p: ModePayload) => void) => {
      modeHandler = h;
      return () => undefined;
    },
    reportSelectorPicks,
    requestSelectorFocus,
    onSelectorPeerPicks: (h: (p: SelectorPeerPicks) => void) => {
      peerPicksHandler = h;
      return () => undefined;
    },
    onSelectorChooser: (h: (p: SelectorChooserGrant) => void) => {
      chooserHandler = h;
      return () => undefined;
    },
    reportSelectorChooserReleased,
    requestTrayResize: vi.fn(),
    requestFloatOverResize: vi.fn(),
    startCaptureDrag: vi.fn(),
    startVideoDrag: vi.fn(),
    reportSelectorDiagnostics: vi.fn(),
    perfMark: vi.fn()
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
}

async function mount(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(RegionSelector));
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  installSelectorApi();
  // One Escape press may arrive twice; useDismissable pairs the copies by
  // time. Tests run closer together than real presses, so start clean.
  __resetEscapeClaimForTests();
  // Some tests leave a device open unsettled on purpose; a later release
  // would otherwise wait out the bound for it.
  __resetMediaOpensForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
  // Clear the body attributes the component stamps so state never
  // leaks across tests.
  for (const k of [
    "interaction",
    "snap",
    "spaceHeld",
    "fullWindow",
    "mode",
    "discarding",
    "pickCount",
    "outputMode",
    "chooserBar",
    "sourceBar",
    "quickAction",
    "peerPickCount",
    "multiDisplay",
    "chooserHeld"
  ]) {
    delete document.body.dataset[k];
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- event + query helpers (shared across unit describes) -----------

async function mouseMove(x: number, y: number): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }));
  });
}

async function emitMode(p: ModePayload): Promise<void> {
  await act(async () => {
    modeHandler?.(p);
  });
}

async function emitPresentation(p: PresentationPayload): Promise<void> {
  await act(async () => {
    presentationHandler?.(p);
  });
}

async function emitSnapshot(p: SnapshotPayload): Promise<void> {
  await act(async () => {
    snapshotHandler?.(p);
  });
}

function hLine(): HTMLElement {
  const el = container?.querySelector('[data-testid="region-crosshair-h"]');
  if (!(el instanceof HTMLElement)) throw new Error("horizontal crosshair line not found");
  return el;
}

function vLine(): HTMLElement {
  const el = container?.querySelector('[data-testid="region-crosshair-v"]');
  if (!(el instanceof HTMLElement)) throw new Error("vertical crosshair line not found");
  return el;
}

async function mouseDown(x: number, y: number, target?: Element): Promise<void> {
  await act(async () => {
    const ev = new MouseEvent("mousedown", { clientX: x, clientY: y, button: 0, bubbles: true });
    if (target !== undefined) {
      // dispatch on a specific element so event.target carries its dataset
      target.dispatchEvent(ev);
    } else {
      window.dispatchEvent(ev);
    }
  });
}

async function mouseUp(x: number, y: number): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y, button: 0, bubbles: true }));
  });
}

async function keyDown(key: string, init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    );
  });
}

/** A keydown that originates on `el` and bubbles to the window
 *  listener, the way a real key press on a focused element does.
 *  `keyDown` above dispatches straight at `window`, so `event.target`
 *  is the window and any handler that inspects the focus target sees
 *  nothing — fine for the global bindings it was written for, wrong for
 *  asserting that the HUD's buttons keep their own Enter/Space. */
async function keyDownOn(
  el: Element,
  key: string,
  init: KeyboardEventInit = {}
): Promise<void> {
  await act(async () => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    );
  });
}

async function emitKey(key: string): Promise<void> {
  await act(async () => {
    keyHandler?.({ key });
  });
}

// Real-time delay, used to let the Escape de-dupe window (~50ms)
// expire between a step-back and a deliberate second Escape. Kept just
// above ESCAPE_DEDUPE_MS so the second press is honored.
const ESC_GUARD_WAIT_MS = 70;
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** snap → pending → drawing → adjusting via a free-draw drag. */
async function drawRect(): Promise<void> {
  await mouseMove(100, 100);
  await mouseDown(100, 100);
  await mouseMove(300, 300);
  await mouseUp(300, 300);
}

/** Press ↵ and return the single payload it submitted. */
async function commitAndRead(): Promise<Record<string, never> & any> {
  await keyDown("Enter");
  expect(submitRegion).toHaveBeenCalledTimes(1);
  return submitRegion.mock.calls[0]?.[0];
}

function regionHintText(): string {
  const el = container?.querySelector(".region-hint");
  return (el?.textContent ?? "").toLowerCase();
}

function rectStyle(): { left: number; top: number; width: number; height: number } {
  const el = container?.querySelector(".region-rect");
  if (!(el instanceof HTMLElement)) throw new Error("region-rect not found");
  const num = (v: string): number => Number.parseFloat(v.replace("px", ""));
  return {
    left: num(el.style.left),
    top: num(el.style.top),
    width: num(el.style.width),
    height: num(el.style.height)
  };
}

const WIN: WindowSnapEntry = {
  windowId: 4242,
  pid: 1,
  bundleId: "com.test.app",
  appName: "Target App",
  title: null,
  ownedByUs: false,
  zIndex: 0,
  rect: { x: 200, y: 150, w: 400, h: 300 },
  rawRect: { x: 200, y: 150, w: 400, h: 300 }
};

describe("selector liveness", () => {
  async function ping(token: string): Promise<void> {
    await act(async () => {
      livenessPingHandler?.({ token });
    });
  }

  test("answers with the snapshot its tree has rendered, and nothing before one", async () => {
    await mount();
    // Mounted but never told what to draw: nothing to vouch for.
    await ping("t1");
    expect(answerSelectorLiveness).not.toHaveBeenCalled();

    await emitMode({ mode: "auto", screenUrl: "pwrsnap-screen://r/live-1" });
    await ping("t2");
    expect(answerSelectorLiveness).toHaveBeenLastCalledWith({
      token: "t2",
      screenUrl: "pwrsnap-screen://r/live-1"
    });

    // The next show's snapshot replaces it.
    await emitMode({ mode: "auto", screenUrl: "pwrsnap-screen://r/live-2" });
    await ping("t3");
    expect(answerSelectorLiveness).toHaveBeenLastCalledWith({
      token: "t3",
      screenUrl: "pwrsnap-screen://r/live-2"
    });
  });

  test("an unmounted tree stops answering", async () => {
    await mount();
    await emitMode({ mode: "auto", screenUrl: "pwrsnap-screen://r/live-3" });
    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(unsubscribeLivenessPing).toHaveBeenCalledOnce();
    answerSelectorLiveness.mockReset();
    // A ping that still reaches the stale handler is not answered either:
    // the root is out of the document.
    await ping("t4");
    expect(answerSelectorLiveness).not.toHaveBeenCalled();
  });
});

describe("diagnostic first-visible acknowledgement", () => {
  function installFrameHarness(): {
    callbacks: Map<number, FrameRequestCallback>;
    runNext: () => Promise<void>;
  } {
    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
    return {
      callbacks,
      runNext: async () => {
        const next = callbacks.entries().next().value as
          | [number, FrameRequestCallback]
          | undefined;
        if (next === undefined) throw new Error("no pending animation frame");
        callbacks.delete(next[0]);
        await act(async () => next[1](16));
      }
    };
  }

  test("requires frozen-source decode and two post-request animation frames", async () => {
    vi.useFakeTimers();
    const frames = installFrameHarness();
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await mount();
    const request = {
      invocationId: "trace-present-1",
      generation: 1,
      screenUrl: "pwrsnap-screen://r/snapshot-present-1"
    };

    await emitMode({ mode: "auto", screenUrl: request.screenUrl });
    await emitPresentation(request);
    expect(frames.callbacks.size).toBe(0);
    expect(notifySelectorPresented).not.toHaveBeenCalled();

    const image = container?.querySelector('img[src="pwrsnap-screen://r/snapshot-present-1"]');
    if (!(image instanceof HTMLImageElement)) throw new Error("snapshot image not found");
    now = 800;
    await act(async () => image.dispatchEvent(new Event("load")));

    expect(notifySelectorSnapshotPainted).toHaveBeenCalledWith(
      expect.objectContaining({ screenUrl: request.screenUrl, transport: "img" })
    );
    expect(frames.callbacks.size).toBe(1);
    now = 801;
    await act(async () => vi.advanceTimersByTime(0));
    now = 830;
    await frames.runNext();
    expect(notifySelectorPresented).not.toHaveBeenCalled();
    now = 832;
    await act(async () => vi.advanceTimersByTime(0));
    now = 850;
    await frames.runNext();
    expect(notifySelectorPresented).toHaveBeenCalledWith({
      ...request,
      snapshotWaitMs: 700,
      firstFrameWaitMs: 30,
      secondFrameWaitMs: 20,
      rendererTotalMs: 750,
      firstTimerWaitMs: 1,
      secondTimerWaitMs: 2,
      firstTimerFired: 1,
      secondTimerFired: 1,
      hiddenAtFrames: Number(document.hidden),
      hiddenAtAck: Number(document.hidden)
    });
  });

  test("cancels a stale generation before it can acknowledge a reused selector", async () => {
    const frames = installFrameHarness();
    await mount();
    const stale = {
      invocationId: "trace-stale-1",
      generation: 4,
      screenUrl: "pwrsnap-screen://r/stale"
    };
    await emitMode({ mode: "auto", screenUrl: stale.screenUrl });
    const staleImage = container?.querySelector('img[src="pwrsnap-screen://r/stale"]');
    if (!(staleImage instanceof HTMLImageElement)) throw new Error("stale image not found");
    await act(async () => staleImage.dispatchEvent(new Event("load")));
    await emitPresentation(stale);
    const staleFrame = [...frames.callbacks.values()][0];
    expect(staleFrame).toBeDefined();

    const current = {
      invocationId: "trace-current-2",
      generation: 5,
      screenUrl: "pwrsnap-screen://r/current"
    };
    await emitMode({ mode: "window", screenUrl: current.screenUrl });
    await emitPresentation(current);
    expect(frames.callbacks.size).toBe(0);
    await act(async () => staleFrame?.(16));
    expect(notifySelectorPresented).not.toHaveBeenCalled();

    const currentImage = container?.querySelector('img[src="pwrsnap-screen://r/current"]');
    if (!(currentImage instanceof HTMLImageElement)) throw new Error("current image not found");
    await act(async () => currentImage.dispatchEvent(new Event("load")));
    await frames.runNext();
    await frames.runNext();
    expect(notifySelectorPresented).toHaveBeenCalledTimes(1);
    expect(notifySelectorPresented).toHaveBeenCalledWith(expect.objectContaining(current));
  });

  test("paints a validated mapped RGBA generation to canvas without loading the PNG", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const putImageData = vi.fn(() => { now = 375; });
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ putImageData } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal(
      "ImageData",
      class {
        constructor(
          public readonly data: Uint8ClampedArray,
          public readonly width: number,
          public readonly height: number
        ) {}
      }
    );
    const snapshot: SelectorRawSnapshotDescriptor = {
      id: "mapped-snapshot-1",
      transport: "raw-rgba",
      version: 1,
      width: 1,
      height: 1,
      stride: 4,
      pixelFormat: 1,
      byteLength: 4
    };
    readSelectorSnapshot.mockImplementationOnce(async () => {
      now = 350;
      return {
        ok: true,
        header: {
          version: 1,
          width: 1,
          height: 1,
          stride: 4,
          pixelFormat: 1,
          byteLength: 4
        },
        data: new Uint8Array([255, 0, 0, 255])
      };
    });
    await mount();
    await emitMode({
      mode: "auto",
      screenUrl: "pwrsnap-screen://r/mapped-snapshot-1",
      snapshot
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(readSelectorSnapshot).toHaveBeenCalledWith(snapshot.id);
    expect(container?.querySelector('[data-testid="region-snapshot-canvas"]')).not.toBeNull();
    expect(container?.querySelector("img")).toBeNull();
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(notifySelectorSnapshotPainted).toHaveBeenCalledWith(
      expect.objectContaining({
        screenUrl: "pwrsnap-screen://r/mapped-snapshot-1",
        transport: "raw-rgba",
        mainToRendererBytes: 4,
        canvasUploadBytes: 4,
        readRoundTripMs: 250,
        canvasUploadMs: 25,
        decodeMs: 275
      })
    );
    getContext.mockRestore();
  });

  test("falls back to the same snapshot URL when the mapped payload is rejected", async () => {
    const snapshot: SelectorRawSnapshotDescriptor = {
      id: "mapped-snapshot-fallback",
      transport: "raw-rgba",
      version: 1,
      width: 2,
      height: 1,
      stride: 8,
      pixelFormat: 1,
      byteLength: 8
    };
    readSelectorSnapshot.mockResolvedValue({
      ok: true,
      header: {
        version: 1,
        width: 1,
        height: 1,
        stride: 4,
        pixelFormat: 1,
        byteLength: 4
      },
      data: new Uint8Array(4)
    });
    await mount();
    const screenUrl = "pwrsnap-screen://r/mapped-snapshot-fallback";
    await emitMode({ mode: "auto", screenUrl, snapshot });
    await act(async () => {
      await Promise.resolve();
    });

    const image = container?.querySelector(`img[src="${screenUrl}"]`);
    if (!(image instanceof HTMLImageElement)) throw new Error("fallback image not found");
    expect(container?.querySelector('[data-testid="region-snapshot-canvas"]')).toBeNull();
    await act(async () => image.dispatchEvent(new Event("load")));
    expect(notifySelectorSnapshotPainted).toHaveBeenCalledWith(
      expect.objectContaining({ screenUrl, transport: "img" })
    );
  });
});

/** snap → hover a window → click (no drag) → adjusting with a window
 *  snap. displayBounds = innerSize so the css-to-logical scale is 1. */
/** Click a window in `auto` mode. Since Quick Capture picks on click,
 *  this leaves one pick live and the interaction in `snap` — NOT the
 *  `adjusting` state a window click used to produce. */
async function pickWindowSnap(): Promise<void> {
  await emitSnapshot({
    windows: [WIN],
    displayBounds: { width: window.innerWidth, height: window.innerHeight }
  });
  const cx = WIN.rect.x + WIN.rect.w / 2;
  const cy = WIN.rect.y + WIN.rect.h / 2;
  await mouseMove(cx, cy);
  await mouseDown(cx, cy);
  await mouseUp(cx, cy);
}

test.each([1.25, 1.5, 2])("window picks recover every physical frame edge at %sx", async (scaleFactor) => {
  await mount();
  const frame = { left: 101, top: 103, width: 801, height: 501 };
  const rect = {
    x: frame.left / scaleFactor, y: frame.top / scaleFactor,
    w: frame.width / scaleFactor, h: frame.height / scaleFactor
  };
  await emitSnapshot({
    windows: [{ ...WIN, rect, rawRect: rect }],
    displayBounds: { width: window.innerWidth, height: window.innerHeight }
  });
  await mouseMove(200, 200);
  await mouseDown(200, 200);
  await mouseUp(200, 200);
  const pick = await commitAndRead();
  expect(pick.snappedWindowId).toBe(WIN.windowId);
  expect(planExtentMask({
    rect: pick.rect, extents: [pick.rect], displayOrigin: { x: 0, y: 0 },
    snapshot: { width: 1920, height: 1080 }, scaleFactor
  })?.box).toEqual(frame);
});

// The keyboard legend was a full-width line above the HUD on every show.
// It is folded behind a "?" now, and stays in the DOM so its copy is still
// one source of truth.
describe("the keyboard legend is behind a ?", () => {
  const toggle = (): HTMLButtonElement =>
    container!.querySelector<HTMLButtonElement>('[data-testid="region-hint-toggle"]')!;
  const legend = (): HTMLElement => container!.querySelector<HTMLElement>(".region-hint")!;

  test("folded by default, opened and closed by the button", async () => {
    await mount();
    expect(legend().hidden).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    // A press on the "?" is the row's, not a canvas gesture.
    expect(toggle().closest("[data-region-hud]")).not.toBeNull();
    await act(async () => toggle().click());
    expect(legend().hidden).toBe(false);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    // The button gives focus back, so the next ↵ still captures.
    expect(document.activeElement).not.toBe(toggle());
    await act(async () => toggle().click());
    expect(legend().hidden).toBe(true);
  });

  test("the ? key does the same", async () => {
    await mount();
    await keyDown("?", { shiftKey: true });
    expect(legend().hidden).toBe(false);
    await keyDown("?", { shiftKey: true });
    expect(legend().hidden).toBe(true);
    // ⌘? is not ours.
    await keyDown("?", { shiftKey: true, metaKey: true });
    expect(legend().hidden).toBe(true);
  });
});

describe("U1 — crosshair guide-lines", () => {
  test("mounts in snap mode and seeds the crosshair to viewport center", async () => {
    await mount();
    expect(document.body.dataset.interaction).toBe("snap");
    // jsdom defaults to 1024x768; seed = center.
    expect(vLine().style.left).toBe(`${window.innerWidth / 2}px`);
    expect(hLine().style.top).toBe(`${window.innerHeight / 2}px`);
  });

  test("mousemove repositions both lines to the cursor", async () => {
    await mount();
    await mouseMove(300, 200);
    expect(vLine().style.left).toBe("300px");
    expect(hLine().style.top).toBe("200px");
    // A second move tracks again.
    await mouseMove(450, 260);
    expect(vLine().style.left).toBe("450px");
    expect(hLine().style.top).toBe("260px");
  });

  test("window mode is surfaced as body[data-mode] (the CSS hide signal)", async () => {
    await mount();
    await emitMode({ mode: "window" });
    expect(document.body.dataset.mode).toBe("window");
    // auto / region keep the crosshair (attribute is not "window").
    await emitMode({ mode: "region" });
    expect(document.body.dataset.mode).toBe("region");
    await emitMode({ mode: "auto" });
    expect(document.body.dataset.mode).toBe("auto");
  });

  test("window-list snapshot cursor seeds the crosshair in snap mode", async () => {
    await mount();
    await emitSnapshot({
      windows: [],
      // displayBounds width == innerWidth → scale 1, so cursor maps 1:1.
      displayBounds: { width: window.innerWidth, height: window.innerHeight },
      cursor: { x: 120, y: 80 }
    });
    expect(vLine().style.left).toBe("120px");
    expect(hLine().style.top).toBe("80px");
  });
});

describe("U2 — multi-step Escape", () => {
  test("Esc in snap (nothing picked) exits immediately", async () => {
    await mount();
    expect(document.body.dataset.interaction).toBe("snap");
    await keyDown("Escape");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion).toHaveBeenCalledWith({ ok: false });
  });

  test("first Esc from a committed pick steps back to snap without submitting", async () => {
    await mount();
    await drawRect();
    expect(document.body.dataset.interaction).toBe("adjusting");

    await keyDown("Escape");
    expect(document.body.dataset.interaction).toBe("snap");
    expect(container?.querySelectorAll(".region-handle").length).toBe(0);
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("second Esc (after stepping back) exits", async () => {
    await mount();
    await drawRect();
    await keyDown("Escape"); // step back → snap
    expect(submitRegion).not.toHaveBeenCalled();
    await delay(ESC_GUARD_WAIT_MS); // let the de-dupe guard disarm
    await keyDown("Escape"); // now in snap → exit
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion).toHaveBeenCalledWith({ ok: false });
  });

  test("Esc during a staged interior discard clears the dim (no stuck data-discarding)", async () => {
    await mount();
    await drawRect(); // adjusting (free region)
    await mouseDown(150, 150); // stage a discard → pending, dim on
    expect(document.body.dataset.discarding).toBe("true");
    await keyDown("Escape"); // step back from pending → snap
    expect(document.body.dataset.interaction).toBe("snap");
    expect(document.body.dataset.discarding).toBe("false"); // not stuck
    expect(submitRegion).not.toHaveBeenCalled(); // step-back never submits
    await mouseUp(150, 150); // release the still-down button — no re-dim
    expect(document.body.dataset.discarding).toBe("false");
  });

  test("forwarded-IPC Escape steps back identically to the keydown path", async () => {
    await mount();
    await drawRect();
    await emitKey("Escape"); // the only-live path under macOS focus-withholding
    expect(document.body.dataset.interaction).toBe("snap");
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("a forwarded Esc right after a keydown step-back is swallowed (no cancel)", async () => {
    await mount();
    await drawRect();
    // Direct keydown steps back (renders → interaction now snap)...
    await keyDown("Escape");
    expect(document.body.dataset.interaction).toBe("snap");
    // ...and the duplicate forwarded delivery of the SAME press, arriving
    // within the de-dupe window with no mousemove between, must NOT cancel.
    await emitKey("Escape");
    expect(submitRegion).not.toHaveBeenCalled();
    expect(document.body.dataset.interaction).toBe("snap");
  });

  test("a deliberate forwarded Esc exits even when renderer timers have not run", async () => {
    await mount();
    await drawRect();
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    await emitKey("Escape");
    expect(document.body.dataset.interaction).toBe("snap");
    expect(submitRegion).not.toHaveBeenCalled();

    // IPC can run before an overdue renderer timer. Elapsed time, rather
    // than execution of that timer, must decide whether this is a new press.
    now.mockReturnValue(1080);
    await emitKey("Escape");
    expect(submitRegion).toHaveBeenCalledExactlyOnceWith({ ok: false });
    now.mockRestore();
  });

  test("hint copy: 'esc back' while adjusting, 'esc cancel' in snap", async () => {
    await mount();
    expect(regionHintText()).toContain("cancel");
    expect(regionHintText()).not.toContain("back");
    await drawRect();
    expect(regionHintText()).toContain("back");
    expect(regionHintText()).not.toContain("cancel");
  });
});

describe("U3 — interior drag discards + redraws", () => {
  test("dragging out of a picked window drops the pick and free-draws", async () => {
    await mount();
    await pickWindowSnap();
    expect(document.body.dataset.interaction).toBe("snap");
    expect(document.body.dataset.pickCount).toBe("1");

    // Interior mousedown + drag past threshold → a brand-new region.
    // This is the gesture click-to-pick must not have cost: in `auto`
    // mode almost every region drag starts on top of some window.
    await mouseDown(400, 300);
    await mouseMove(420, 320); // > DRAG_ENGAGE_PX → drawing
    await mouseMove(700, 500);
    await mouseUp(700, 500);

    expect(document.body.dataset.interaction).toBe("adjusting");
    expect(document.body.dataset.pickCount).toBe("0");
    expect(rectStyle()).toEqual({ left: 400, top: 300, width: 300, height: 200 });
    // The pick was dropped — commit carries the drawn rect alone, with
    // no window id and no extents to override it.
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.ok).toBe(true);
    expect(payload.snappedWindowId).toBeUndefined();
    expect(payload).not.toHaveProperty("extents");
    expect(payload.rect).toEqual({ x: 400, y: 300, w: 300, h: 200 });
  });

  test("interior drag on a free-drawn region replaces it", async () => {
    await mount();
    await emitSnapshot({
      windows: [WIN],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await drawRect(); // (100,100)-(300,300)
    await mouseDown(250, 200); // inside the rect and inside WIN
    await mouseMove(270, 220);
    await mouseMove(500, 400);
    await mouseUp(500, 400);
    expect(rectStyle()).toEqual({ left: 250, top: 200, width: 250, height: 200 });
    expect(document.body.dataset.pickCount).toBe("0");
  });

  test("interior click (no drag) keeps a free-drawn region — no jump to full display", async () => {
    // The window list matters: without it `pickCandidateFor` finds
    // nothing and the pick intercept never runs, so this passed against
    // a build where an interior click DESTROYED the region. WIN covers
    // (200,150)-(600,450), which contains the drawn rect.
    await mount();
    await emitSnapshot({
      windows: [WIN],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await drawRect();
    const before = rectStyle();
    expect(before).toEqual({ left: 100, top: 100, width: 200, height: 200 });
    // (250,200) is inside the drawn rect AND inside WIN — the overlap
    // is the whole point. A press at (150,150) misses WIN, so it never
    // reaches the pick intercept and proves nothing.
    await mouseDown(250, 200);
    await mouseUp(250, 200); // no drag → keep
    expect(document.body.dataset.interaction).toBe("adjusting");
    expect(document.body.dataset.pickCount).toBe("0");
    expect(rectStyle()).toEqual(before); // unchanged, NOT the window's box
  });

  test("a click on a window picks it — it does not commit or enter adjusting", async () => {
    // The regression this replaced: in `auto` mode a plain click used
    // to bind the window into `adjusting`, so there was no way to add a
    // second window without a modifier nobody discovered.
    await mount();
    await pickWindowSnap();
    expect(document.body.dataset.interaction).toBe("snap");
    expect(submitRegion).not.toHaveBeenCalled();
    expect(selectionStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });
    // A lone pick still commits as the plain single-window capture it
    // always was: rect + windowId, no extents to composite.
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.snappedWindowId).toBe(WIN.windowId);
    expect(payload.rect).toEqual({ x: 200, y: 150, w: 400, h: 300 });
    expect(payload).not.toHaveProperty("extents");
  });

  test("discard-pending dims the rect while staged; cleared on mouseup", async () => {
    await mount();
    await emitSnapshot({
      windows: [WIN],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await drawRect();
    await mouseDown(250, 200); // inside the rect and inside WIN
    expect(document.body.dataset.discarding).toBe("true");
    await mouseUp(250, 200);
    expect(document.body.dataset.discarding).toBe("false");
  });

  test("handle mousedown still resizes (not discard)", async () => {
    await mount();
    await drawRect();
    const handle = container?.querySelector(".region-handle.br");
    if (!(handle instanceof HTMLElement)) throw new Error("br handle not found");
    await mouseDown(300, 300, handle);
    expect(document.body.dataset.interaction).toBe("resizing");
    expect(document.body.dataset.discarding).not.toBe("true");
  });

  test("Space-held interior mousedown still moves", async () => {
    await mount();
    await drawRect();
    await keyDown(" "); // sets spaceHeld (adjusting only)
    await mouseDown(150, 150);
    expect(document.body.dataset.interaction).toBe("moving");
  });
});

describe("U4 — border move-band", () => {
  test("move-bands render only while adjusting", async () => {
    await mount();
    expect(container?.querySelectorAll(".region-move-band").length).toBe(0); // snap
    await drawRect();
    expect(container?.querySelectorAll(".region-move-band").length).toBe(4); // adjusting
  });

  test("dragging a border move-band translates the selection", async () => {
    await mount();
    await drawRect(); // (100,100,200,200)
    const band = container?.querySelector(".region-move-band.top");
    if (!(band instanceof HTMLElement)) throw new Error("top move-band not found");
    await mouseDown(200, 100, band);
    expect(document.body.dataset.interaction).toBe("moving");
    await mouseMove(250, 130); // +50, +30
    await mouseUp(250, 130);
    expect(document.body.dataset.interaction).toBe("adjusting");
    expect(rectStyle()).toEqual({ left: 150, top: 130, width: 200, height: 200 });
  });

  test("interior drag still redraws (band drag and interior drag don't overlap)", async () => {
    await mount();
    await drawRect();
    // Deep interior (not a band) → discard + redraw, not move.
    await mouseDown(200, 200);
    await mouseMove(220, 220);
    await mouseMove(500, 450);
    await mouseUp(500, 450);
    expect(rectStyle()).toEqual({ left: 200, top: 200, width: 300, height: 250 });
  });
});

// --- U5 — multi-window pick set ------------------------------------
//
// The picker used to hold exactly one target. These pin the pick-set
// behavior: what adds, what removes, what the commit payload carries,
// and — the part that is easy to regress — where multi-select is
// deliberately unavailable.

/** Second and third snap targets, disjoint from WIN and each other. */
const WIN_B: WindowSnapEntry = {
  windowId: 7,
  pid: 2,
  bundleId: "com.test.b",
  appName: "App B",
  title: null,
  ownedByUs: false,
  zIndex: 1,
  rect: { x: 700, y: 100, w: 200, h: 150 },
  rawRect: { x: 700, y: 100, w: 200, h: 150 }
};
const WIN_C: WindowSnapEntry = {
  windowId: 9,
  pid: 3,
  bundleId: "com.test.c",
  appName: "App C",
  title: null,
  ownedByUs: false,
  zIndex: 2,
  rect: { x: 100, y: 500, w: 150, h: 120 },
  rawRect: { x: 100, y: 500, w: 150, h: 120 }
};

/** Overlaps WIN (200,150,400x300) in x∈[400,600], y∈[250,450]. */
const WIN_OVERLAP: WindowSnapEntry = {
  windowId: 11,
  pid: 4,
  bundleId: "com.test.d",
  appName: "App D",
  title: null,
  ownedByUs: false,
  zIndex: 3,
  rect: { x: 400, y: 250, w: 300, h: 200 },
  rawRect: { x: 400, y: 250, w: 300, h: 200 }
};

const centerOf = (w: WindowSnapEntry): { x: number; y: number } => ({
  x: w.rawRect.x + w.rawRect.w / 2,
  y: w.rawRect.y + w.rawRect.h / 2
});

/** Mount + publish the three-window scene at scale 1 (displayBounds =
 *  innerSize), so CSS px and logical px are the same number. */
async function mountScene(p: ModePayload = { mode: "auto" }): Promise<void> {
  await mount();
  await emitMode(p);
  await emitSnapshot({
    // WIN_OVERLAP is last so the z-order walk finds WIN first where
    // they overlap; centerOf(WIN_OVERLAP) is outside WIN, so it still
    // hit-tests to itself.
    windows: [WIN, WIN_B, WIN_C, WIN_OVERLAP],
    displayBounds: { width: window.innerWidth, height: window.innerHeight }
  });
}

/** Move to a window then mousedown/up on it with the given modifiers. */
async function clickWindow(
  w: WindowSnapEntry,
  init: { metaKey?: boolean; ctrlKey?: boolean } = {}
): Promise<void> {
  const c = centerOf(w);
  await mouseMove(c.x, c.y);
  await act(async () => {
    window.dispatchEvent(
      new MouseEvent("mousedown", {
        clientX: c.x,
        clientY: c.y,
        button: 0,
        bubbles: true,
        ...init
      })
    );
  });
  await mouseUp(c.x, c.y);
}

/** Geometry of the union frame, or of the lone pick box when only one
 *  pick is live (the union frame is not rendered then — it would draw a
 *  dashed border under the pick box's solid one). */
function selectionStyle(): { left: number; top: number; width: number; height: number } {
  const el =
    container?.querySelector(".region-rect") ??
    container?.querySelector('[data-testid="region-pick"]');
  if (!(el instanceof HTMLElement)) throw new Error("no selection frame found");
  const num = (v: string): number => Number.parseFloat(v.replace("px", ""));
  return {
    left: num(el.style.left),
    top: num(el.style.top),
    width: num(el.style.width),
    height: num(el.style.height)
  };
}

/** Number of hole rects in the SVG mask (one per kept extent). */
function maskHoles(): number {
  return container?.querySelectorAll('#region-mask-holes rect[fill="black"]').length ?? 0;
}

function pickBoxes(): HTMLElement[] {
  return Array.from(container?.querySelectorAll('[data-testid="region-pick"]') ?? []).filter(
    (e): e is HTMLElement => e instanceof HTMLElement
  );
}

function hud(): HTMLElement | null {
  const el = container?.querySelector('[data-testid="region-hud"]');
  return el instanceof HTMLElement ? el : null;
}

/** The pick-set half of the HUD. Present only while a set is live —
 *  the chooser bar renders the same container with no chips. */
function hudChips(): HTMLElement[] {
  return Array.from(
    container?.querySelectorAll('[data-testid="region-hud-chip"]') ?? []
  ).filter((e): e is HTMLElement => e instanceof HTMLElement);
}

function hudButton(testId: string): HTMLElement {
  const el = container?.querySelector(`[data-testid="${testId}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`${testId} not found`);
  return el;
}

async function clickEl(el: Element): Promise<void> {
  await act(async () => {
    // The component's window-level mousedown must ignore this (the
    // [data-region-hud] guard); React's onClick must still fire.
    el.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
    el.dispatchEvent(new MouseEvent("click", { button: 0, bubbles: true }));
  });
}

describe("U5 — multi-window pick set", () => {
  test("plain clicks accumulate windows; the rect becomes their union", async () => {
    await mountScene();
    await clickWindow(WIN);
    expect(pickBoxes()).toHaveLength(1);
    expect(selectionStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });

    await clickWindow(WIN_B);
    expect(pickBoxes()).toHaveLength(2);
    // union of (200,150,400x300) and (700,100,200x150)
    expect(rectStyle()).toEqual({ left: 200, top: 100, width: 700, height: 350 });
    expect(document.body.dataset.pickCount).toBe("2");
    expect(rectStyle()).toEqual({ left: 200, top: 100, width: 700, height: 350 });
  });

  test("⌘ still picks — the modifier is inert, not forbidden", async () => {
    // ⌘-click was the old opt-in. It has to keep working: muscle memory
    // aside, a press that is already a pick cannot be made not-a-pick
    // by a modifier the overlay binds nothing else to.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B); // plain
    expect(pickBoxes()).toHaveLength(2);
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("clicking a picked window removes it; emptying returns to live snap", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await clickWindow(WIN_B); // toggle off
    expect(pickBoxes()).toHaveLength(1);
    expect(selectionStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });

    await clickWindow(WIN); // last one off
    expect(pickBoxes()).toHaveLength(0);
    expect(hud()).toBeNull();
    expect(document.body.dataset.pickCount).toBe("0");
    // Back to live snap under the cursor — which is still over WIN.
    expect(document.body.dataset.interaction).toBe("snap");
    expect(document.body.dataset.snap).toBe("window");
  });

  // The chips' glyphs and the device chevron are SVG, and an SVGElement is
  // not an HTMLElement. The HUD guard tested `instanceof HTMLElement`, so a
  // press on the drawn chevron fell through to the canvas and toggled the
  // window under the bar: with one pick, the HUD vanished instead of the
  // picker opening.
  test("a press on an SVG inside the HUD is the HUD's, not the window's under it", async () => {
    await mountScene();
    await clickWindow(WIN);
    expect(pickBoxes()).toHaveLength(1);
    const glyph = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    hud()!.appendChild(glyph);
    const c = centerOf(WIN);
    // Two acts: the press's state must land before the release reads it.
    await act(async () => {
      glyph.dispatchEvent(new MouseEvent("mousedown", { clientX: c.x, clientY: c.y, button: 0, bubbles: true }));
    });
    await act(async () => {
      glyph.dispatchEvent(new MouseEvent("mouseup", { clientX: c.x, clientY: c.y, button: 0, bubbles: true }));
    });
    glyph.remove();
    expect(pickBoxes()).toHaveLength(1);
    expect(hud()).not.toBeNull();
  });

  test("clicking the desktop with a set live keeps it, and settles in snap", async () => {
    await mountScene();
    await clickWindow(WIN);
    await mouseMove(980, 700); // empty desktop
    await mouseDown(980, 700);
    await mouseUp(980, 700);
    expect(pickBoxes()).toHaveLength(1);
    // Back in `snap`, not parked in `pending`: a stale `pending` keeps
    // its mousedown origin, so the next bare mousemove would measure
    // against it and promote to `drawing` with no button held.
    expect(document.body.dataset.interaction).toBe("snap");
    await mouseMove(400, 300);
    expect(document.body.dataset.interaction).toBe("snap");
    expect(pickBoxes()).toHaveLength(1);
  });

  test("a drag that starts on a window free-draws — click-to-pick did not eat it", async () => {
    // The whole reason picks resolve on mouseup: in `auto` mode most of
    // the screen is covered by windows, so deciding on mousedown means
    // either clicks cannot pick or drags cannot start from a window.
    await mountScene();
    const c = centerOf(WIN);
    await mouseMove(c.x, c.y);
    await mouseDown(c.x, c.y);
    await mouseMove(c.x + 20, c.y + 20); // past DRAG_ENGAGE_PX
    await mouseMove(900, 640);
    await mouseUp(900, 640);
    expect(pickBoxes()).toHaveLength(0);
    expect(document.body.dataset.interaction).toBe("adjusting");
    expect(rectStyle()).toEqual({
      left: c.x,
      top: c.y,
      width: 900 - c.x,
      height: 640 - c.y
    });
  });

  test("a drag from empty desktop replaces a live set with the region", async () => {
    await mountScene();
    await clickWindow(WIN);
    await mouseMove(980, 700);
    await mouseDown(980, 700);
    await mouseMove(960, 680);
    await mouseMove(700, 500);
    await mouseUp(700, 500);
    expect(pickBoxes()).toHaveLength(0);
    // The set is gone; the bar that remains is the Snap/Record chooser
    // (the drag landed in `adjusting`), which carries no chips.
    expect(hudChips()).toHaveLength(0);
    expect(rectStyle()).toEqual({ left: 700, top: 500, width: 280, height: 200 });
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload).not.toHaveProperty("extents");
    expect(payload.rect).toEqual({ x: 700, y: 500, w: 280, h: 200 });
  });

  test("an arrow key promotes a lone pick to an adjustable rect", async () => {
    // Clicking a window used to land in `adjusting`, where arrows
    // nudged. Click-to-pick lands in `snap` instead, so without the
    // promotion the arrows would be silently dead on exactly the
    // selection they used to move.
    await mountScene();
    await clickWindow(WIN);
    expect(document.body.dataset.interaction).toBe("snap");
    await keyDown("ArrowRight");
    expect(document.body.dataset.interaction).toBe("adjusting");
    expect(pickBoxes()).toHaveLength(0);
    expect(hudChips()).toHaveLength(0);
    expect(rectStyle()).toEqual({ left: 201, top: 150, width: 400, height: 300 });
    // The commit still names the window that was picked.
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.snappedWindowId).toBe(WIN.windowId);
    expect(payload).not.toHaveProperty("extents");
  });

  test("the promotion tags the picked window, not whatever the cursor left on", async () => {
    await mountScene();
    await clickWindow(WIN);
    await mouseMove(centerOf(WIN_B).x, centerOf(WIN_B).y); // hover elsewhere
    await keyDown("ArrowRight");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].snappedWindowId).toBe(WIN.windowId);
  });

  test("arrows do not nudge a union of two picks", async () => {
    // The rect is derived there; moving it would strand the extents on
    // windows the box no longer matches.
    await mountScene();
    await clickWindow(WIN);
    await clickWindow(WIN_B);
    const before = rectStyle();
    await keyDown("ArrowRight");
    expect(rectStyle()).toEqual(before);
    expect(pickBoxes()).toHaveLength(2);
    expect(document.body.dataset.interaction).toBe("snap");
  });

  describe("lone-pick grippers", () => {
    function grips(): HTMLElement | null {
      const el = container?.querySelector('[data-testid="region-pick-grips"]');
      return el instanceof HTMLElement ? el : null;
    }
    function gripStyle(): { left: number; top: number; width: number; height: number } {
      const el = grips();
      if (el === null) throw new Error("no grippers");
      const num = (v: string): number => Number.parseFloat(v.replace("px", ""));
      return {
        left: num(el.style.left),
        top: num(el.style.top),
        width: num(el.style.width),
        height: num(el.style.height)
      };
    }
    function gripper(h: string): HTMLElement {
      const el = grips()?.querySelector(`.region-handle.${h}`);
      if (!(el instanceof HTMLElement)) throw new Error(`gripper ${h} not found`);
      return el;
    }

    test("one pick gets all eight grippers on its box; hover and two picks get none", async () => {
      await mountScene();
      await mouseMove(centerOf(WIN).x, centerOf(WIN).y);
      expect(grips()).toBeNull(); // a hover is a candidate, not a selection
      await clickWindow(WIN);
      expect(gripStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });
      expect(grips()?.querySelectorAll("[data-handle]")).toHaveLength(8);
      expect(container?.querySelector(".region-hint")?.textContent).toContain("handlestrim");
      await clickWindow(WIN_B);
      expect(grips()).toBeNull(); // the box is a derived union now
    });

    test("dragging the bottom-right gripper keeps only the window's top-left", async () => {
      await mountScene();
      await clickWindow(WIN);
      await mouseDown(600, 450, gripper("br"));
      // The press itself is the promotion: no pick, a resize under way.
      expect(document.body.dataset.interaction).toBe("resizing");
      expect(pickBoxes()).toHaveLength(0);
      expect(grips()).toBeNull();
      // The whole window stays outlined, and the readout says of what.
      const ghost = container?.querySelector('[data-testid="region-trim-ghost"]');
      expect(ghost).toBeInstanceOf(HTMLElement);
      expect((ghost as HTMLElement).style.width).toBe("400px");
      await mouseMove(400, 300);
      expect(container?.querySelector(".region-dims-chip")?.textContent).toBe(
        "200 × 150of 400 × 300"
      );
      await mouseUp(400, 300);
      expect(document.body.dataset.interaction).toBe("adjusting");
      expect(container?.querySelector('[data-testid="region-trim-ghost"]')).toBeNull();
      expect(rectStyle()).toEqual({ left: 200, top: 150, width: 200, height: 150 });
      await keyDown("Enter");
      const payload = submitRegion.mock.calls[0]?.[0];
      expect(payload.rect).toEqual({ x: 200, y: 150, w: 200, h: 150 });
      // Still attributed to the window it came from, but shipped as the
      // trimmed rect: no extents to mask, no full-window route.
      expect(payload.snappedWindowId).toBe(WIN.windowId);
      expect(payload).not.toHaveProperty("extents");
      expect(payload).not.toHaveProperty("fullWindow");
    });

    test("a trim in window mode leaves the full-window route", async () => {
      // `screencapture -l` never reads the rect, so a trimmed window
      // sent that way would come back whole.
      await mountScene({ mode: "window" });
      await clickWindow(WIN);
      await mouseDown(600, 450, gripper("br"));
      await mouseMove(450, 350);
      await mouseUp(450, 350);
      await keyDown("Enter");
      const payload = submitRegion.mock.calls[0]?.[0];
      expect(payload.rect).toEqual({ x: 200, y: 150, w: 250, h: 200 });
      expect(payload).not.toHaveProperty("fullWindow");
    });

    test("over a gripper the window behind the edge is not offered as the next pick", async () => {
      await mountScene();
      await clickWindow(WIN);
      await mouseMove(650, 400); // WIN_OVERLAP, clear of WIN
      expect(container?.querySelector(".region-pick-hover")).not.toBeNull();
      // The bottom-right gripper overhangs WIN's corner by half its
      // size, and (603,447) is that overhang: outside WIN, inside
      // WIN_OVERLAP. A plain hit-test there would advertise WIN_OVERLAP.
      await act(async () => {
        gripper("br").dispatchEvent(
          new MouseEvent("mousemove", { clientX: 603, clientY: 447, bubbles: true })
        );
      });
      expect(container?.querySelector(".region-pick-hover")).toBeNull();
      expect(pickBoxes()).toHaveLength(1);
    });

    test("a window hanging off screen gets grippers on its visible edges", async () => {
      const OFF: WindowSnapEntry = {
        ...WIN,
        windowId: 21,
        rect: { x: -100, y: 150, w: 400, h: 300 },
        rawRect: { x: -100, y: 150, w: 400, h: 300 }
      };
      await mount();
      await emitMode({ mode: "auto" });
      await emitSnapshot({
        windows: [OFF],
        displayBounds: { width: window.innerWidth, height: window.innerHeight }
      });
      await clickWindow({ ...OFF, rawRect: { x: 0, y: 150, w: 300, h: 300 } });
      expect(gripStyle()).toEqual({ left: 0, top: 150, width: 300, height: 300 });
      // The left gripper sits at the screen edge, so a 50px drag moves
      // the left edge to 50 — not to -50, where the window's real
      // (unreachable) edge would put it.
      await mouseDown(0, 300, gripper("lm"));
      await mouseMove(50, 300);
      await mouseUp(50, 300);
      expect(rectStyle()).toEqual({ left: 50, top: 150, width: 250, height: 300 });
    });
  });

  test("Tab then click picks the window Tab highlighted, not the one on top", async () => {
    // Tab exists to reach a window BURIED under another, and in window
    // mode it is the only way. It moves the snap target without moving
    // the cursor, so a pick that re-hit-tests from the pointer would
    // highlight the buried window and then pick the one above it.
    await mountScene();
    // (250,200) lies inside WIN (200,150,400x300) and inside WIN_OVERLAP
    // (450,300,400x300)? No — pick a point inside both.
    const p = { x: 500, y: 350 };
    await mouseMove(p.x, p.y);
    // Frontmost at that point is WIN (z-order ascending, WIN first).
    expect(document.body.dataset.snap).toBe("window");
    await keyDown("Tab");
    await mouseDown(p.x, p.y);
    await mouseUp(p.x, p.y);
    expect(pickBoxes()).toHaveLength(1);
    await keyDown("Enter");
    // Whatever Tab landed on is what must be picked — assert the pick
    // followed the highlight rather than hard-coding a z-order.
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.snappedWindowId).toBe(WIN_OVERLAP.windowId);
  });

  test("Escape on a lone pick returns to the snap under the cursor, not the display", async () => {
    // resetToSnap() hard-sets the display rect, so Escaping a pick used
    // to leave the whole screen armed — one ↵ from a full-screen grab.
    await mountScene();
    const c = centerOf(WIN);
    await clickWindow(WIN);
    await mouseMove(c.x, c.y);
    await keyDown("Escape");
    expect(pickBoxes()).toHaveLength(0);
    expect(document.body.dataset.snap).toBe("window");
    expect(rectStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });
    // And it matches the other route out of a set: removing the chip.
    await clickWindow(WIN);
    await clickWindow(WIN);
    expect(rectStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });
  });

  test("one physical ↵ delivered twice submits once", async () => {
    // Main arms Return as a global shortcut AND the renderer hears the
    // keydown, so a single press can arrive on both paths. The second
    // delivery ran against the state the first had already reset and
    // shipped the whole display.
    await mountScene();
    await clickWindow(WIN);
    await keyDown("Enter");
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]?.[0].rect).toEqual({ x: 200, y: 150, w: 400, h: 300 });
  });

  test("window mode: a nudged pick commits the nudged rect, not the whole window", async () => {
    // `fullWindow` routes to the window's backing buffer, which never
    // reads `rect` — so taking it after an arrow nudge silently threw
    // the nudge away while the hint advertised `arrows nudge`.
    await mountScene({ mode: "window" });
    await clickWindow(WIN);
    await keyDown("ArrowRight");
    await keyDown("ArrowRight");
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.rect).toEqual({ x: 202, y: 150, w: 400, h: 300 });
    expect(payload).not.toHaveProperty("fullWindow");
    expect(payload.snappedWindowId).toBe(WIN.windowId);
  });

  test("Linux window mode never submits the desktop while waiting for a window target", async () => {
    await mount();
    (window.pwrsnapApi as { platform: string }).platform = "linux";
    await emitMode({ mode: "window" });
    const displayBounds = { width: window.innerWidth, height: window.innerHeight };
    for (const windows of [[], [WIN]]) {
      await emitSnapshot({ windows, displayBounds });
      await mouseMove(1, 1);
      await keyDown("Enter");
      expect(submitRegion).not.toHaveBeenCalled();
    }
    await clickWindow(WIN);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].snappedWindowId).toBe(WIN.windowId);
  });

  test("window mode: an un-nudged pick still takes the full-window path", async () => {
    await mountScene({ mode: "window" });
    await clickWindow(WIN);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].fullWindow).toBe(true);
  });

  test("a new show cannot hit-test the previous companion snapshot while enumeration is unavailable", async () => {
    await mountScene({ mode: "window", screenUrl: "pwrsnap-screen://r/first" });
    const { x, y } = centerOf(WIN);
    await mouseMove(x, y);
    expect(document.body.dataset.snap).toBe("window");
    await emitMode({ mode: "auto", screenUrl: "pwrsnap-screen://r/second" });
    await mouseMove(x, y);
    expect(document.body.dataset.snap).toBe("display");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].snappedWindowId).toBeUndefined();
  });

  test("a new mode signal resets the frame, not just the pick set", async () => {
    // Main can end a session with no renderer commit/cancel and re-show
    // the same pre-warmed window; on Windows/Linux the panel is never
    // destroyed. Dropping the picks was not enough — `togglePick` had
    // already written their union into `rect`, so ↵ on the next show
    // captured the abandoned session's bounding box.
    await mountScene();
    await clickWindow(WIN);
    await clickWindow(WIN_B);
    expect(rectStyle()).toEqual({ left: 200, top: 100, width: 700, height: 350 });
    await emitMode({ mode: "auto", intent: "video" });
    expect(document.body.dataset.pickCount).toBe("0");
    expect(document.body.dataset.interaction).toBe("snap");
    expect(rectStyle()).toEqual({
      left: 0,
      top: 0,
      width: window.innerWidth,
      height: window.innerHeight
    });
  });

  test("a held mousedown does not survive a mode signal as a phantom drag", async () => {
    // Release can go to a hidden window, so `pending` outlived the show
    // and one bare mousemove promoted it to `drawing` with no button.
    await mountScene();
    await mouseMove(50, 50);
    await mouseDown(50, 50);
    expect(document.body.dataset.interaction).toBe("pending");
    await emitMode({ mode: "auto" });
    expect(document.body.dataset.interaction).toBe("snap");
    await mouseMove(400, 400);
    expect(document.body.dataset.interaction).not.toBe("drawing");
  });

  test("⇧ does not latch across a commit into the next show", async () => {
    await mountScene();
    await mouseMove(centerOf(WIN).x, centerOf(WIN).y);
    await keyDown("Shift", { shiftKey: true });
    expect(document.body.dataset.fullWindow).toBe("true");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].fullWindow).toBe(true);
    expect(document.body.dataset.fullWindow).toBe("false");
  });

  test("the pick set is capped where main's validator caps it", async () => {
    // Past MAX_SELECTOR_EXTENTS main rejects the WHOLE payload, and a
    // rejected payload resolves the session as `cancelled` — so the
    // capture vanished with no error, exactly like an Escape.
    await mount();
    await emitMode({ mode: "auto" });
    const many = Array.from({ length: MAX_SELECTOR_EXTENTS + 5 }, (_, i) => ({
      ...WIN,
      windowId: 1000 + i,
      zIndex: i,
      rect: { x: i * 2, y: 0, w: 4, h: 4 },
      rawRect: { x: i * 2, y: 0, w: 4, h: 4 }
    }));
    await emitSnapshot({
      windows: many,
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    for (const w of many) await clickWindow(w);
    expect(pickBoxes()).toHaveLength(MAX_SELECTOR_EXTENTS);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].extents).toHaveLength(MAX_SELECTOR_EXTENTS);
  });

  test("the Esc affordance says 'back' while a pick set is live", async () => {
    // handleEscape checks the pick set FIRST, but togglePick parks the
    // interaction in `snap`, so reading interaction.kind alone said
    // "cancel" for a state Esc actually steps back from.
    await mountScene();
    expect(regionHintText()).toContain("cancel");
    await clickWindow(WIN);
    expect(regionHintText()).toContain("back");
    expect(regionHintText()).not.toContain("cancel");
  });

  test("the record picker does not advertise picking", async () => {
    // runInteractiveRecord opens as mode:"auto", intent:"video", where
    // multiSelectAllowed() is false and a click cannot pick.
    await mountScene({ mode: "auto", intent: "video" });
    await mouseMove(centerOf(WIN).x, centerOf(WIN).y);
    expect(regionHintText()).not.toContain("pick ");
    await clickWindow(WIN);
    expect(pickBoxes()).toHaveLength(0);
  });

  test("at a fractional scale the committed extents are the logical rects main sent", async () => {
    // Every other test runs at cssToLogical 1, where `toLogical` is the
    // identity — so the conversion could be DELETED with the whole
    // suite still green (verified: it was). Scaled-mode Retina and
    // every Windows display at 125%/150% are fractional, and there a
    // dropped conversion ships `extents` in CSS px beside a `rect` in
    // logical px; planExtentMask then finds no overlap and the capture
    // fails outright.
    //
    // displayBounds 1348 against jsdom's 1024 viewport → the renderer
    // scales the window list by 1024/1348 on the way in, and commit
    // must scale it back exactly.
    const A = { ...WIN, windowId: 501, zIndex: 0, rect: { x: 120, y: 100, w: 240, h: 180 }, rawRect: { x: 120, y: 100, w: 240, h: 180 } };
    const B = { ...WIN, windowId: 502, zIndex: 1, rect: { x: 500, y: 300, w: 300, h: 200 }, rawRect: { x: 500, y: 300, w: 300, h: 200 } };
    await mount();
    await emitMode({ mode: "auto" });
    await emitSnapshot({ windows: [A, B], displayBounds: { width: 1348, height: 900 } });
    const scale = window.innerWidth / 1348;
    const clickAt = async (w: WindowSnapEntry): Promise<void> => {
      const x = (w.rawRect.x + w.rawRect.w / 2) * scale;
      const y = (w.rawRect.y + w.rawRect.h / 2) * scale;
      await mouseMove(x, y);
      await mouseDown(x, y);
      await mouseUp(x, y);
    };
    await clickAt(A);
    await clickAt(B);
    const payload = await commitAndRead();
    expect(payload.extents).toEqual([A.rawRect, B.rawRect]);
    // And the union is the union of those, in the same space.
    expect(payload.rect).toEqual({ x: 120, y: 100, w: 680, h: 400 });
    // Which means no extent can fall outside the box the mask clips to.
    for (const e of payload.extents) {
      expect(e.x).toBeGreaterThanOrEqual(payload.rect.x);
      expect(e.x + e.w).toBeLessThanOrEqual(payload.rect.x + payload.rect.w);
      expect(e.y).toBeGreaterThanOrEqual(payload.rect.y);
      expect(e.y + e.h).toBeLessThanOrEqual(payload.rect.y + payload.rect.h);
    }
  });

  test("window mode: a hand wobble past the drag threshold still picks", async () => {
    // Window mode has no competing drag gesture, so travel must not
    // cost the pick the way it does in `auto`.
    await mountScene({ mode: "window" });
    const c = centerOf(WIN);
    await mouseMove(c.x, c.y);
    await mouseDown(c.x, c.y);
    await mouseMove(c.x + 6, c.y + 6);
    await mouseUp(c.x + 6, c.y + 6);
    expect(pickBoxes()).toHaveLength(1);
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("window mode: a plain click adds instead of committing", async () => {
    await mountScene({ mode: "window" });
    await clickWindow(WIN);
    expect(submitRegion).not.toHaveBeenCalled();
    expect(pickBoxes()).toHaveLength(1);
    await clickWindow(WIN_B);
    expect(pickBoxes()).toHaveLength(2);
  });

  test("commit sends the union rect, one extent per pick, and the mode", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]?.[0]).toEqual({
      ok: true,
      rect: { x: 200, y: 100, w: 700, h: 350 },
      displayId: 0,
      extents: [
        { x: 200, y: 150, w: 400, h: 300 },
        { x: 700, y: 100, w: 200, h: 150 }
      ],
      outputMode: "windows",
      // First pick names the capture's source app — a union's centre
      // often lands on empty desktop.
      snappedWindowId: WIN.windowId
    });
  });

  test("T flips the output mode; commit carries the flipped value", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(document.body.dataset.outputMode).toBe("windows");
    await keyDown("T");
    expect(document.body.dataset.outputMode).toBe("rectangle");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).toMatchObject({ outputMode: "rectangle" });
  });

  test("T cycles Windows → Box → Separate → Windows, in HUD order", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    const seen: (string | undefined)[] = [document.body.dataset.outputMode];
    for (let i = 0; i < 3; i += 1) {
      await keyDown("T");
      seen.push(document.body.dataset.outputMode);
    }
    expect(seen).toEqual(["windows", "rectangle", "set", "windows"]);
    // The HUD offers the same three shapes, and the active one is pressed.
    await clickEl(hudButton("region-hud-mode-set"));
    expect(document.body.dataset.outputMode).toBe("set");
    expect(hudButton("region-hud-mode-set").getAttribute("aria-pressed")).toBe("true");
    expect(hudButton("region-hud-mode-windows").getAttribute("aria-pressed")).toBe("false");
  });

  test("a Separate commit names the window behind every extent", async () => {
    // Each capture in a set takes its source app and title from its own
    // pick, so the ids must ride along even on a one-display machine.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await keyDown("T");
    await keyDown("T");
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]?.[0]).toEqual({
      ok: true,
      rect: { x: 200, y: 100, w: 700, h: 350 },
      displayId: 0,
      extents: [
        { x: 200, y: 150, w: 400, h: 300 },
        { x: 700, y: 100, w: 200, h: 150 }
      ],
      outputMode: "set",
      snappedWindowId: WIN.windowId,
      extentIds: [WIN.windowId, WIN_B.windowId]
    });
  });

  test("Separate previews each pick alone: one hole per pick, no checker", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await clickWindow(WIN_C);
    await clickEl(hudButton("region-hud-mode-set"));
    expect(maskHoles()).toBe(3);
    // Nothing between the picks is captured at all, transparent or not.
    expect(container?.querySelector(".region-mask__alpha")).toBeNull();
    expect(container?.querySelector(".region-rect--union-set")).not.toBeNull();
  });

  test("the output toggle is absent below two picks — both modes are the same pixels", async () => {
    await mountScene();
    await keyDown("T");
    expect(document.body.dataset.outputMode).toBe("windows");
    await clickWindow(WIN, { metaKey: true });
    expect(container?.querySelector('[data-testid="region-hud-mode-windows"]')).toBeNull();
    await keyDown("T");
    expect(document.body.dataset.outputMode).toBe("windows");
    // A second pick brings it back.
    await clickWindow(WIN_B);
    expect(container?.querySelector('[data-testid="region-hud-mode-windows"]')).not.toBeNull();
  });

  test("a lone pick in window mode still captures the full window, not a screen crop", async () => {
    // `window` mode has always meant the window's own backing buffer,
    // so a covered window comes out whole. Masking is a crop of the
    // frozen screen and cannot do that — one pick must keep the old
    // route. Two picks have no backing-buffer option and fall through
    // to the mask.
    await mountScene({ mode: "window" });
    await clickWindow(WIN);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).toEqual({
      ok: true,
      rect: { x: 200, y: 150, w: 400, h: 300 },
      displayId: 0,
      snappedWindowId: WIN.windowId,
      fullWindow: true
    });
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("extents");
  });

  test("two picks in window mode fall through to the mask", async () => {
    await mountScene({ mode: "window" });
    await clickWindow(WIN);
    await clickWindow(WIN_B);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).toMatchObject({
      outputMode: "windows",
      extents: [
        { x: 200, y: 150, w: 400, h: 300 },
        { x: 700, y: 100, w: 200, h: 150 }
      ]
    });
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("fullWindow");
  });

  test("the mask punches one hole per extent, or one for the box", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await clickWindow(WIN_C);
    expect(maskHoles()).toBe(3);
    expect(container?.querySelector(".region-mask__alpha")).not.toBeNull();

    await keyDown("T"); // → rectangle
    expect(maskHoles()).toBe(1); // just the union box
    // Nothing becomes transparent, so there is no checker at all.
    expect(container?.querySelector(".region-mask__alpha")).toBeNull();
  });

  test("overlapping picks each get their own hole — no even-odd cancellation", async () => {
    // A dialog over its parent is the common case, and the reason this
    // is an SVG <mask> rather than an even-odd path: with even-odd the
    // intersection of two holes winds back to \"filled\" and the preview
    // paints kept pixels as dimmed + transparency-checkered.
    await mountScene();
    await clickWindow(WIN, { metaKey: true }); // 200,150 400x300
    // Click at 650,350 — inside WIN_OVERLAP (400..700) but past WIN's
    // right edge (600), so the z-order walk lands on WIN_OVERLAP and
    // does not toggle WIN back off.
    await mouseMove(650, 350);
    await mouseDown(650, 350);
    await mouseUp(650, 350);
    expect(pickBoxes()).toHaveLength(2);
    expect(maskHoles()).toBe(2);
    const holes = Array.from(
      container?.querySelectorAll('#region-mask-holes rect[fill="black"]') ?? []
    ).map((el) => el.getAttribute("x"));
    expect(holes).toEqual(["200", "400"]);
  });

  test("a picked window's frame is clipped where a picked window in front covers it", async () => {
    // WIN (z 0, 200,150 400x300) sits in front of WIN_OVERLAP (z 3,
    // 400,250 300x200). With both picked, the overlap is already in the
    // selection through WIN, so WIN_OVERLAP's outline must not run
    // across it — only the strip past WIN's right edge keeps a frame.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await mouseMove(650, 350);
    await mouseDown(650, 350);
    await mouseUp(650, 350);
    const byId = (id: number): HTMLElement => {
      const el = pickBoxes().find((e) => e.dataset.windowId === String(id));
      if (el === undefined) throw new Error(`no pick box for ${id}`);
      return el;
    };
    const frameOf = (el: HTMLElement): HTMLElement | null => el.querySelector(".region-pick__frame");

    const front = byId(WIN.windowId);
    expect(front.dataset.occluded).toBeUndefined();
    expect(frameOf(front)?.style.clipPath).toBe("");

    const back = byId(WIN_OVERLAP.windowId);
    expect(back.dataset.occluded).toBe("partial");
    // Frame-local: x 200..300 (window x 600..700), full height.
    expect(frameOf(back)?.style.clipPath).toBe('path("M200 0h100v200h-100Z")');
    // Its top-left corner is under WIN, so the badge follows the edge
    // it still has instead of floating inside WIN.
    expect(back.querySelector<HTMLElement>(".region-pick__badge")?.style.transform).toBe(
      "translate(200px, 0px)"
    );

    // The occluded frame is geometry only — the mask still keeps the
    // whole extent, which is what the capture keeps.
    expect(maskHoles()).toBe(2);
  });

  test("the add preview is clipped under picks in front of it; unpicked windows clip nothing", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await mouseMove(650, 350); // over WIN_OVERLAP, past WIN's right edge
    const hover = container?.querySelector<HTMLElement>(".region-pick-hover");
    expect(hover?.dataset.occluded).toBe("partial");
    expect(hover?.querySelector<HTMLElement>(".region-pick__frame")?.style.clipPath).toBe(
      'path("M200 0h100v200h-100Z")'
    );

    // Picked alone, WIN_OVERLAP is not clipped by WIN: WIN is unpicked,
    // so whatever it composites over the extent is in the capture and
    // the edge across it is honest.
    await clickWindow(WIN); // drop WIN
    await mouseDown(650, 350);
    await mouseUp(650, 350);
    const boxes = pickBoxes();
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.dataset.windowId).toBe(String(WIN_OVERLAP.windowId));
    expect(boxes[0]?.dataset.occluded).toBeUndefined();
  });

  test("a window buried under a pick: its pick box drops the frame, its preview keeps it", async () => {
    // BIG (z 0) sits in front of SMALL (z 1), and SMALL is entirely
    // inside it — only Tab can reach SMALL. Once BIG is picked:
    //   - the Tab preview of SMALL shows its whole dashed outline,
    //     because a clipped one would be nothing but a floating "+";
    //   - once picked, SMALL adds nothing BIG's extent does not already
    //     hold, so its box draws no frame — only its badge.
    const BIG = { ...WIN, windowId: 601, zIndex: 0, rect: { x: 100, y: 100, w: 500, h: 400 }, rawRect: { x: 100, y: 100, w: 500, h: 400 } };
    const SMALL = { ...WIN, windowId: 602, zIndex: 1, rect: { x: 200, y: 200, w: 200, h: 150 }, rawRect: { x: 200, y: 200, w: 200, h: 150 } };
    await mount();
    await emitMode({ mode: "auto" });
    await emitSnapshot({
      windows: [BIG, SMALL],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await clickWindow(BIG);
    const p = { x: 300, y: 275 }; // inside both
    await mouseMove(p.x, p.y);
    await keyDown("Tab");
    const hover = container?.querySelector<HTMLElement>(".region-pick-hover");
    expect(hover?.dataset.windowId).toBe(String(SMALL.windowId));
    expect(hover?.dataset.occluded).toBeUndefined();
    const hoverFrame = hover?.querySelector<HTMLElement>(".region-pick__frame");
    expect(hoverFrame).not.toBeNull();
    expect(hoverFrame?.style.clipPath).toBe("");

    await mouseDown(p.x, p.y);
    await mouseUp(p.x, p.y);
    const small = pickBoxes().find((e) => e.dataset.windowId === String(SMALL.windowId));
    expect(small?.dataset.occluded).toBe("full");
    expect(small?.querySelector(".region-pick__frame")).toBeNull();
    expect(small?.querySelector(".region-pick__badge")?.textContent).toBe("2");
  });

  test("HUD: the segmented control sets the mode and a chip removes its pick", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await clickEl(hudButton("region-hud-mode-rectangle"));
    expect(document.body.dataset.outputMode).toBe("rectangle");
    await clickEl(hudButton("region-hud-mode-windows"));
    expect(document.body.dataset.outputMode).toBe("windows");

    const chips = Array.from(container?.querySelectorAll('[data-testid="region-hud-chip"]') ?? []);
    expect(chips).toHaveLength(2);
    await clickEl(chips[0]!);
    expect(pickBoxes()).toHaveLength(1);
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("HUD: the Capture button commits", async () => {
    await mountScene();
    await clickWindow(WIN);
    await clickWindow(WIN_B);
    await clickEl(hudButton("region-hud-capture"));
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]?.[0]).toMatchObject({ ok: true, outputMode: "windows" });
  });

  test("a HUD press is not a canvas gesture — it never toggles a pick", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    const before = pickBoxes().length;
    await act(async () => {
      hudButton("region-hud-mode-windows").dispatchEvent(
        new MouseEvent("mousedown", { clientX: 500, clientY: 740, button: 0, bubbles: true })
      );
    });
    expect(pickBoxes()).toHaveLength(before);
    expect(document.body.dataset.interaction).toBe("snap");
  });

  test("Esc drops the set first, then exits", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await keyDown("Escape");
    expect(pickBoxes()).toHaveLength(0);
    expect(submitRegion).not.toHaveBeenCalled();
    await delay(ESC_GUARD_WAIT_MS);
    await keyDown("Escape");
    expect(submitRegion).toHaveBeenCalledWith({ ok: false });
  });

  test("a commit clears the set — pre-warmed windows must not leak it", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await keyDown("T");
    expect(document.body.dataset.outputMode).toBe("rectangle");
    await keyDown("Enter");
    expect(pickBoxes()).toHaveLength(0);
    expect(hud()).toBeNull();
    // outputMode resets too, so the next capture defaults to windows.
    expect(document.body.dataset.outputMode).toBe("windows");
  });

  test("video intent has no multi-select — ⌘-click draws instead", async () => {
    await mount();
    await emitMode({ mode: "auto", intent: "video" });
    await emitSnapshot({
      windows: [WIN, WIN_B, WIN_C],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await clickWindow(WIN, { metaKey: true });
    expect(pickBoxes()).toHaveLength(0);
    // The video selector does carry a HUD now (recording controls), but
    // it holds no pick chips — the thing multi-select would have added.
    expect(hudChips()).toHaveLength(0);
    expect(document.body.dataset.pickCount).toBe("0");
  });

  test("region mode has no multi-select", async () => {
    await mountScene({ mode: "region" });
    await clickWindow(WIN, { metaKey: true });
    expect(pickBoxes()).toHaveLength(0);
    expect(hudChips()).toHaveLength(0);
    expect(document.body.dataset.pickCount).toBe("0");
  });

  test("hovering an un-picked window previews the next add", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    const c = centerOf(WIN_B);
    await mouseMove(c.x, c.y);
    const hover = container?.querySelector(".region-pick-hover");
    expect(hover).not.toBeNull();
    // ...and the selection is NOT stomped by the hover.
    expect(selectionStyle()).toEqual({ left: 200, top: 150, width: 400, height: 300 });
    // Hovering an already-picked window shows no add preview.
    const back = centerOf(WIN);
    await mouseMove(back.x, back.y);
    expect(container?.querySelector(".region-pick-hover")).toBeNull();
  });

  test("⇧ cannot stomp the union rect", async () => {
    // ⇧ opts a single snap into full-window capture by rewriting `rect`
    // directly. With a pick set, `rect` is the derived union and
    // `setSnapRect` refuses to overwrite it — so an unguarded write
    // here corrupted the frame with no way back, and the mask (built
    // from `rect` in rectangle mode) then disagreed with what commit
    // actually captured.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    const union = { left: 200, top: 100, width: 700, height: 350 };
    expect(rectStyle()).toEqual(union);
    await mouseMove(centerOf(WIN_B).x, centerOf(WIN_B).y);
    await keyDown("Shift");
    expect(rectStyle()).toEqual(union);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
    });
    expect(rectStyle()).toEqual(union);
  });

  test("a new mode signal drops the pick set — pre-warmed windows are reused", async () => {
    // This handler is the only per-show reset the renderer gets, and
    // main can end a session without a renderer-side commit or cancel
    // (`pickRegion` resolves an in-flight resolver with `cancelled` and
    // re-shows the same window). A surviving set would paint its HUD
    // over the next capture and ship its extents on commit.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(pickBoxes()).toHaveLength(2);
    await emitMode({ mode: "auto", intent: "video" });
    expect(pickBoxes()).toHaveLength(0);
    // Same distinction as above: the new show's HUD is the video
    // selector's own recording bar, and it carries none of the
    // abandoned session's chips.
    expect(hudChips()).toHaveLength(0);
    expect(document.body.dataset.pickCount).toBe("0");
  });

  test("a new mode signal also drops a pick armed but not yet released", async () => {
    // A pick resolves on mouseup, so a press can outlive the session it
    // was made in: main re-shows the same pre-warmed window on a new
    // mode signal while the button is still down. Releasing it must not
    // deposit a window from the abandoned session — least of all into
    // `region` mode or a video pick, where multi-select is off and the
    // user has no way to click it back off.
    await mountScene();
    const c = centerOf(WIN);
    await mouseMove(c.x, c.y);
    await mouseDown(c.x, c.y);
    await emitMode({ mode: "region" });
    await mouseUp(c.x, c.y);
    expect(pickBoxes()).toHaveLength(0);
    expect(document.body.dataset.pickCount).toBe("0");
  });

  test("a leaked pick set can never be committed where multi-select is off", async () => {
    // Belt to the reset's braces: commit re-checks the capability
    // rather than trusting that a set could only exist where it was
    // allowed. A video commit must never carry extents — the recording
    // path reads only `rect` and would silently record the union.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    // Force the leak the mode handler now prevents.
    await act(async () => {
      modeHandler?.({ mode: "auto", intent: "video" });
    });
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload).not.toHaveProperty("extents");
    expect(payload).not.toHaveProperty("outputMode");
  });

  test("on macOS a bare click picks — no modifier, no ⌃ special case", async () => {
    // The shipped-and-wrong version of this behavior required ⌘ in
    // `auto` mode, with a carve-out refusing ⌃ because ⌃+left-click is
    // the macOS secondary click. Both are gone: a bare press over a
    // window is a pick, so ⌃ neither grants nor withholds anything, and
    // the overlay has no context menu for ⌃ to have been protecting.
    await mount();
    (window.pwrsnapApi as { platform: string }).platform = "darwin";
    await emitMode({ mode: "auto" });
    await emitSnapshot({
      windows: [WIN, WIN_B, WIN_C],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await clickWindow(WIN);
    expect(pickBoxes()).toHaveLength(1);
    await clickWindow(WIN_B);
    expect(pickBoxes()).toHaveLength(2);
    expect(submitRegion).not.toHaveBeenCalled();
    // And ⌃-click — which on macOS arrives as button 0 with ctrlKey,
    // the secondary-click gesture the removed carve-out refused —
    // behaves like any other click. Without actually DISPATCHING a
    // ctrlKey event this test could not tell a restored carve-out from
    // a working one.
    await clickWindow(WIN_C, { ctrlKey: true });
    expect(pickBoxes()).toHaveLength(3);
    await clickWindow(WIN_C, { ctrlKey: true });
    expect(pickBoxes()).toHaveLength(2);
  });

  test("dropping below two picks releases the rectangle mode", async () => {
    // The toggle and the `T` binding both disappear below two picks, so
    // a retained `rectangle` would be unreachable — and would silently
    // apply to the next window the user added.
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    await keyDown("T");
    expect(document.body.dataset.outputMode).toBe("rectangle");
    await clickWindow(WIN_B); // back down to one
    expect(document.body.dataset.outputMode).toBe("windows");
  });

  test("hint copy switches to the multi-select legend", async () => {
    await mountScene();
    await clickWindow(WIN, { metaKey: true });
    expect(regionHintText()).toContain("add / remove window");
    // The output-shape key only appears once there is a gap to make
    // transparent.
    expect(regionHintText()).not.toContain("keep whole box");
    await clickWindow(WIN_B);
    expect(regionHintText()).toContain("keep whole box");
    // The legend names what the NEXT press of T switches to.
    await keyDown("T");
    expect(regionHintText()).toContain("separate images");
    await keyDown("T");
    expect(regionHintText()).toContain("one image");
  });
});

// ---------------------------------------------------------------------
// U6 — Snap-vs-Record chooser (issue #75)
// ---------------------------------------------------------------------
// The chooser is NOT a modal step. `↵` commits whichever mode is chosen:
// Snap or Record. The mode starts where the policy says, and R / S (or
// the HUD's mode control) switch it without committing. So the tests
// below are mostly about two things: which mode a keystroke leaves the
// show in, and whether the payload gained an `action` field (a snap must
// stay byte-for-byte identical to the pre-chooser wire shape).
describe("U6 — Snap-vs-Record chooser", () => {
  /** The shutter (↵); its `data-action` says what it commits. */
  function primaryButton(): HTMLElement {
    return hudButton("region-hud-capture");
  }

  /** The mode control's Record half, or null when no choice is offered. */
  function recordModeButton(): HTMLElement | null {
    const el = container?.querySelector('[data-testid="region-hud-mode-record"]');
    return el instanceof HTMLElement ? el : null;
  }

  /** The mode control's Snap half, or null when no choice is offered. */
  function snapModeButton(): HTMLElement | null {
    const el = container?.querySelector('[data-testid="region-hud-mode-snap"]');
    return el instanceof HTMLElement ? el : null;
  }

  test("ask: ↵ still snaps, and the payload is unchanged by the chooser", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    const payload = await commitAndRead();
    // The whole point of putting the chooser on the bar instead of in a
    // dialog: Quick Capture is still one keystroke, and the wire shape
    // main has always parsed is untouched.
    expect(payload).not.toHaveProperty("action");
    expect(payload).not.toHaveProperty("captureCursor");
    expect(payload.rect).toEqual({ x: 100, y: 100, w: 200, h: 200 });
  });

  test("ask: the bar offers both actions once the selection is latched", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    // Live snap — the frame is still following the cursor, so there is
    // nothing to anchor a mouse chooser to. Keys only.
    await mouseMove(400, 300);
    expect(hud()).toBeNull();
    expect(regionHintText()).toContain("record");

    await drawRect();
    expect(document.body.dataset.chooserBar).toBe("true");
    expect(primaryButton().dataset.action).toBe("snap");
    expect(primaryButton().getAttribute("aria-label")).toContain("Capture");
    expect(snapModeButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(recordModeButton()?.getAttribute("aria-pressed")).toBe("false");
  });

  test("ask: R switches to Record without committing, and ↵ records", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("r");
    // Choosing is not committing: the sources come out in Record mode,
    // and the user has to be able to look at them before the take.
    expect(submitRegion).not.toHaveBeenCalled();
    expect(primaryButton().dataset.action).toBe("record");
    expect(recordModeButton()?.getAttribute("aria-pressed")).toBe("true");
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.action).toBe("record");
    // The cursor bake rides along, exactly as it does from the
    // dedicated video selector.
    expect(payload.captureCursor).toBe(true);
    expect(payload.rect).toEqual({ x: 100, y: 100, w: 200, h: 200 });
  });

  test("ask: the mode control's Record does what R does, and the shutter commits it", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    const record = recordModeButton();
    expect(record).not.toBeNull();
    await clickEl(record as HTMLElement);
    expect(submitRegion).not.toHaveBeenCalled();
    expect(primaryButton().dataset.action).toBe("record");
    await clickEl(primaryButton());
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
  });

  test("Escape stepping back from a selection keeps the chosen mode", async () => {
    // The show goes on after a step back: the user is redrawing, not
    // leaving. Dropping to Snap here made the next ↵ take a still under
    // the `record` policy, with the rocker silently flipped.
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await drawRect();
    await keyDown("Escape");
    expect(document.body.dataset.interaction).toBe("snap");
    await drawRect();
    expect(primaryButton().dataset.action).toBe("record");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
  });

  test("leaving the selector resets the mode for the next show", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("r");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
    // Same pre-warmed window, no re-seed yet: the mode must not survive
    // the commit that hid it.
    expect(document.body.dataset.quickAction).toBe("ask");
    expect(hud()).toBeNull();
  });

  test("ask: S switches back to Snap", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("r");
    await keyDown("s");
    expect(submitRegion).not.toHaveBeenCalled();
    expect(primaryButton().dataset.action).toBe("snap");
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("action");
  });

  test("ask: R records a single-window pick without extents", async () => {
    // One pick is one rectangle — the union box IS the extent, so the
    // commit carries no `extents` and a recording is honest.
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await clickWindow(WIN);
    expect(document.body.dataset.pickCount).toBe("1");
    await keyDown("R");
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload.action).toBe("record");
    expect(payload).not.toHaveProperty("extents");
    expect(payload.snappedWindowId).toBe(WIN.windowId);
  });

  test("R needs a bare press — ⌘R / ⌃R must not switch to Record", async () => {
    // ⌘R is Reload in a dev build and ⌃R is a shell history search.
    // Neither may set up a screen recording.
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("r", { metaKey: true });
    await keyDown("r", { ctrlKey: true });
    expect(primaryButton().dataset.action).toBe("snap");
    await keyDown("r");
    expect(primaryButton().dataset.action).toBe("record");
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("C toggles the cursor bake on the chooser path", async () => {
    await mountScene({ mode: "auto", cursor: true, quickCaptureAction: "ask" });
    await drawRect();
    // "rec cursor", not "cursor": under `ask` this legend sits next to
    // "↵ capture" on an ordinary Quick Capture, and it governs ONLY a
    // recording — a still's cursor comes from `imageCaptureCursor`,
    // sampled before the selector even showed. An unqualified label
    // promised the user a toggle over the screenshot they were about
    // to take.
    // Snap mode has nothing to bake the cursor into, so C is not
    // advertised or bound until Record is chosen.
    expect(regionHintText()).not.toContain("rec cursor");
    await keyDown("r");
    expect(regionHintText()).toContain("rec cursor: on");
    expect(hudButton("region-hud-cursor").getAttribute("aria-pressed")).toBe("true");
    await keyDown("c");
    expect(regionHintText()).toContain("rec cursor: off");
    expect(hudButton("region-hud-cursor").getAttribute("aria-pressed")).toBe("false");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].captureCursor).toBe(false);
  });

  test("C does not leak the cursor field onto a snap payload", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("c");
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("captureCursor");
  });

  test('snap policy: no Record affordance and R is inert', async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "snap" });
    await drawRect();
    // No bar at all — this is exactly what the selector rendered before
    // the chooser existed.
    expect(hud()).toBeNull();
    expect(document.body.dataset.chooserBar).toBe("false");
    expect(regionHintText()).not.toContain("record");
    await keyDown("r");
    expect(submitRegion).not.toHaveBeenCalled();
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("action");
  });

  test("record policy: the show starts on Record, and ↵ records", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await drawRect();
    expect(primaryButton().dataset.action).toBe("record");
    expect(primaryButton().getAttribute("aria-label")).toContain("Record");
    expect(snapModeButton()?.getAttribute("aria-pressed")).toBe("false");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
  });

  test("record policy: the ↵ legend says record, not capture", async () => {
    // The one key the user is most likely to press. A legend still
    // reading "capture" while ↵ starts a recording is worse than no
    // legend — and in live snap it is the ONLY affordance on screen.
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await mouseMove(400, 300);
    expect(regionHintText()).toContain("record");
    expect(regionHintText()).not.toContain("capture");
    expect(regionHintText()).toContain("snap");
  });

  test("record policy: S switches to a plain snap", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await drawRect();
    await keyDown("s");
    expect(submitRegion).not.toHaveBeenCalled();
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("action");
  });

  test("S is unbound unless Record is chosen", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    await keyDown("s");
    expect(submitRegion).not.toHaveBeenCalled();
  });

  test("2+ picks: Record is disabled and R does nothing", async () => {
    // THE seam. `multiSelectAllowed()` could exclude video by reading
    // `intent` only because intent was fixed at hotkey time. The chooser
    // moves the decision after the commit, so a Record here would ship
    // the union bounding box to a recorder that never reads `extents` —
    // recording exactly the gaps the picker painted transparent.
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(document.body.dataset.pickCount).toBe("2");
    const record = recordModeButton();
    expect(record).not.toBeNull();
    expect(record?.getAttribute("aria-disabled")).toBe("true");
    await keyDown("r");
    await clickEl(record as HTMLElement);
    expect(primaryButton().dataset.action).toBe("snap");
    expect(submitRegion).not.toHaveBeenCalled();
    // The legend says why, rather than the key silently doing nothing.
    expect(regionHintText()).toContain("one rectangle only");
    // ↵ still works and still ships the mask.
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload).not.toHaveProperty("action");
    expect(payload.extents).toHaveLength(2);
  });

  test("2+ picks under the record policy: ↵ falls back to a snap", async () => {
    // The policy cannot make ↵ do something the selection does not
    // support. It must degrade to the honest action, never to a
    // recording of the gaps.
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(primaryButton().dataset.action).toBe("snap");
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    expect(payload).not.toHaveProperty("action");
    expect(payload.extents).toHaveLength(2);
  });

  test("dropping back to one pick re-enables Record", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(recordModeButton()?.getAttribute("aria-disabled")).toBe("true");
    await clickWindow(WIN_B); // remove
    expect(recordModeButton()?.getAttribute("aria-disabled")).toBe("false");
    await keyDown("r");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
  });

  test("video intent ignores the chooser entirely", async () => {
    // The dedicated Video Capture selector already knows what it is.
    // Offering "Record" next to a rect badged RECORD would be nonsense,
    // and `S` must not turn a video hotkey into a screenshot.
    await mountScene({ mode: "auto", intent: "video", quickCaptureAction: "record" });
    await drawRect();
    // The HUD here is the video selector's recording bar, not a
    // chooser: no mode control, and `data-chooser-bar` stays false
    // however the policy is set.
    expect(recordModeButton()).toBeNull();
    expect(document.body.dataset.chooserBar).toBe("false");
    await keyDown("s");
    expect(submitRegion).not.toHaveBeenCalled();
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]?.[0];
    // Byte-for-byte the pre-chooser video payload: cursor, no `action`.
    expect(payload).not.toHaveProperty("action");
    expect(payload.captureCursor).toBe(true);
  });

  test("an omitted policy leaves the selector exactly as it was", async () => {
    // `pickRegion` documents the option as opt-IN ("Omitted (or `snap`)
    // leaves the selector exactly as it was before the chooser
    // existed"), and there is no `resolveQuickCaptureAction` on any
    // path but capture-handlers — so a caller that never opted in must
    // not be able to ship `action: "record"` to a handler that will
    // quietly take a still instead.
    await mountScene({ mode: "auto" });
    await drawRect();
    expect(hud()).toBeNull();
    expect(document.body.dataset.quickAction).toBe("snap");
    await keyDown("r");
    expect(submitRegion).not.toHaveBeenCalled();
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("action");
  });

  test("the snap policy keeps the multi-select HUD it never owned", async () => {
    // `showHud` is the chooser's predicate, but the chips bar, the `T`
    // output-shape toggle and the Capture button all predate it. A
    // regression that gated them behind `chooserBar` would delete the
    // whole multi-window UI for every `snap`-policy user the moment
    // they picked a window — and, before this test, would have done it
    // with a green suite.
    await mountScene({ mode: "auto", quickCaptureAction: "snap" });
    await clickWindow(WIN, { metaKey: true });
    await clickWindow(WIN_B);
    expect(document.body.dataset.pickCount).toBe("2");
    expect(hud()).not.toBeNull();
    expect(hudChips()).toHaveLength(2);
    expect(primaryButton().dataset.action).toBe("snap");
    // ...and still no chooser: that is what the policy asked for.
    expect(recordModeButton()).toBeNull();
    expect(document.body.dataset.chooserBar).toBe("false");
  });

  test("the chooser bar survives a move drag", async () => {
    // `adjusting` is one of three latched states. Keying the bar off it
    // alone unmounted the whole thing for the duration of every drag,
    // and `data-chooser-bar` drives an 82px lift on the hint bar, so it
    // jumped down and back on each nudge.
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    expect(document.body.dataset.chooserBar).toBe("true");
    await keyDown(" ");
    await mouseDown(300, 300);
    expect(document.body.dataset.interaction).toBe("moving");
    expect(document.body.dataset.chooserBar).toBe("true");
    expect(hud()).not.toBeNull();
    await mouseUp(320, 320);
  });

  test("Enter on a focused HUD button activates it, not the primary action", async () => {
    // `adjusting` does not intercept Tab, so focus genuinely reaches
    // this bar. The window-level keydown handler used to preventDefault
    // Enter unconditionally and run `commit()` with its default
    // argument — so tabbing to Record and pressing Enter took a
    // SCREENSHOT. The button's own handler has to win.
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    const record = recordModeButton() as HTMLButtonElement;
    await act(async () => {
      record.focus();
    });
    await keyDownOn(record, "Enter");
    // The global handler stood down: no snap was committed behind the
    // button's back.
    expect(submitRegion).not.toHaveBeenCalled();
    // jsdom does not synthesize click-from-Enter, so drive the
    // activation the browser would have performed.
    await act(async () => {
      record.click();
    });
    expect(primaryButton().dataset.action).toBe("record");
    expect(submitRegion).not.toHaveBeenCalled();
    // Space is the other activation key, and `adjusting` claimed it for
    // space-to-move. It must not be swallowed here either.
    expect(document.body.dataset.spaceHeld ?? "false").toBe("false");
    await keyDownOn(record, " ");
    expect(document.body.dataset.spaceHeld ?? "false").toBe("false");
  });

  test("the policy is re-read on every show of the pre-warmed window", async () => {
    // Same window, second capture. A stale `record` policy would make
    // the next ↵ start a recording the user never asked for.
    await mountScene({ mode: "auto", quickCaptureAction: "record" });
    await drawRect();
    expect(primaryButton().dataset.action).toBe("record");
    await emitMode({ mode: "auto", quickCaptureAction: "snap" });
    await drawRect();
    expect(document.body.dataset.quickAction).toBe("snap");
    expect(hud()).toBeNull();
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0]).not.toHaveProperty("action");
  });
});

describe("selector HUD style", () => {
  test("the Shutter is the default: a round shutter, and Record mode brings the orbs", async () => {
    await mountScene({
      mode: "auto",
      quickCaptureAction: "ask",
      sources: { microphone: false, systemAudio: false }
    });
    await drawRect();
    const bar = hud()!;
    expect(bar.dataset.hudStyle).toBe("shutter");
    expect(bar.dataset.mode).toBe("snap");
    expect(hudButton("region-hud-capture").classList.contains("region-hud__shutter")).toBe(true);
    expect(bar.querySelector(".region-hud__wing")).toBeNull();
    // The "?" is inside the HUD once there is one, and only there.
    expect(container!.querySelectorAll('[data-testid="region-hint-toggle"]')).toHaveLength(1);
    expect(bar.querySelector('[data-testid="region-hint-toggle"]')).not.toBeNull();
    await keyDown("r");
    expect(bar.dataset.mode).toBe("record");
    const orbs = bar.querySelectorAll(".region-hud__wing .ps-chip--orb");
    // Cursor, microphone, system audio.
    expect(Array.from(orbs, (orb) => (orb as HTMLElement).dataset.source)).toEqual([
      "cursor",
      "microphone",
      "systemAudio"
    ]);
  });

  test("the Clapperboard draws a slate in Record mode, under a clapper stripe", async () => {
    await mountScene({
      mode: "auto",
      quickCaptureAction: "ask",
      hudStyle: "clapperboard",
      sources: { microphone: false, systemAudio: false }
    });
    await drawRect();
    const bar = hud()!;
    expect(bar.dataset.hudStyle).toBe("clapperboard");
    expect(hudButton("region-hud-capture").classList.contains("region-hud__go")).toBe(true);
    // All three words are always laid out (the button keeps the widest's
    // width); only the live one shows.
    const liveWord = (): string[] =>
      Array.from(hudButton("region-hud-capture").querySelectorAll('[data-on="true"]'), (el) => el.textContent ?? "");
    expect(liveWord()).toEqual(["Capture"]);
    expect(bar.querySelector(".region-hud__clap")).toBeNull();
    expect(bar.querySelector(".region-hud__slate")).toBeNull();
    await keyDown("r");
    expect(liveWord()).toEqual(["Record"]);
    expect(bar.querySelector(".region-hud__clap")).not.toBeNull();
    const cells = bar.querySelectorAll(".region-hud__slate .ps-chip--cell");
    expect(Array.from(cells, (cell) => (cell as HTMLElement).dataset.source)).toEqual([
      "microphone",
      "systemAudio",
      "cursor"
    ]);
    // Same keys, same commit, whichever bar draws them.
    await keyDown("c");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("record");
    expect(submitRegion.mock.calls[0]?.[0].captureCursor).toBe(false);
  });

  test("the style is re-read on every show of the pre-warmed window", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", hudStyle: "clapperboard" });
    await drawRect();
    expect(hud()!.dataset.hudStyle).toBe("clapperboard");
    await emitMode({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    expect(hud()!.dataset.hudStyle).toBe("shutter");
  });
});

describe("U7 — recording source chips", () => {
  // The chips open a real microphone through `getUserMedia`, so the
  // tests stub the two web APIs the monitor reaches for. The stub is
  // also the assertion surface for the rule that matters most here:
  // a Quick Capture must not open the device.
  const getUserMedia = vi.fn();
  const enumerateDevices = vi.fn();

  function fakeStream(): MediaStream {
    const track = {
      stop: vi.fn(),
      getSettings: () => ({ deviceId: "default" })
    };
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track]
    } as unknown as MediaStream;
  }

  class FakeAudioContext {
    createAnalyser(): unknown {
      return {
        fftSize: 0,
        connect: () => undefined,
        getFloatTimeDomainData: (b: Float32Array) => b.fill(0)
      };
    }
    createMediaStreamSource(): unknown {
      return { connect: () => undefined };
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  }

  beforeEach(() => {
    getUserMedia.mockReset();
    enumerateDevices.mockReset();
    getUserMedia.mockResolvedValue(fakeStream());
    enumerateDevices.mockResolvedValue([]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, enumerateDevices }
    });
    vi.stubGlobal("AudioContext", FakeAudioContext);
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
  });

  const BOTH_OFF = { microphone: false, systemAudio: false };

  function micChip(): HTMLElement | null {
    const el = container?.querySelector('[data-testid="region-hud-mic"]');
    return el instanceof HTMLElement ? el : null;
  }

  function sysChip(): HTMLElement | null {
    const el = container?.querySelector('[data-testid="region-hud-system-audio"]');
    return el instanceof HTMLElement ? el : null;
  }

  test("the video selector shows a HUD carrying both chips", async () => {
    // Before the chips this selector had a hint bar and nothing else,
    // so "will this recording have audio?" was answerable only in
    // Settings — which no renderer could reach either.
    await mountScene({ mode: "auto", intent: "video", sources: BOTH_OFF });
    expect(hud()).not.toBeNull();
    expect(micChip()?.dataset.state).toBe("off");
    expect(sysChip()?.dataset.state).toBe("off");
    // And the hint bar gets out of the way, the same way it does for
    // the chooser bar.
    expect(document.body.dataset.sourceBar).toBe("true");
  });

  test("the video selector's primary button says what the click does", async () => {
    // `primaryAction()` stays "snap" here — the wire carries no
    // `action` on the video path — but a button labelled "Capture" in
    // a recording selector is a lie about the very next click.
    await mountScene({ mode: "auto", intent: "video", sources: BOTH_OFF });
    expect(hudButton("region-hud-capture").getAttribute("aria-label")).toContain("Record");
  });

  test("no seed means no chips, and no claim on the wire", async () => {
    // Main omits the seed when its settings read failed. Guessing
    // "both off" there would silently strip audio from a recording the
    // user had configured; the commit stays silent instead and main
    // falls back to the persisted defaults.
    await mountScene({ mode: "auto", intent: "video" });
    expect(micChip()).toBeNull();
    expect(sysChip()).toBeNull();
    await mouseMove(400, 300);
    await drawRect();
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("sources");
  });

  test("M and A arm each source and the commit carries both", async () => {
    await mountScene({ mode: "auto", intent: "video", sources: BOTH_OFF });
    await keyDown("m");
    await keyDown("a");
    expect(micChip()?.dataset.state).not.toBe("off");
    expect(sysChip()?.dataset.state).toBe("live");
    await drawRect();
    const payload = await commitAndRead();
    expect(payload.sources).toEqual({ microphone: true, systemAudio: true });
  });

  test("the chips are the authority, not the seed", async () => {
    // Settings SEED. The chip DECIDES. A user who turns the microphone
    // off for one take gets a silent take — and their persisted default
    // is untouched, because nothing here writes back.
    await mountScene({
      mode: "auto",
      intent: "video",
      sources: { microphone: true, systemAudio: true }
    });
    await keyDown("m");
    await drawRect();
    const payload = await commitAndRead();
    expect(payload.sources).toEqual({ microphone: false, systemAudio: true });
  });

  test("⌘M must not disarm the microphone", async () => {
    // ⌘M is Minimize everywhere on macOS. A bare-key-only binding is
    // the same guard `C` carries, for the same reason.
    await mountScene({
      mode: "auto",
      intent: "video",
      sources: { microphone: true, systemAudio: false }
    });
    await keyDown("m", { metaKey: true });
    await drawRect();
    const payload = await commitAndRead();
    expect(payload.sources.microphone).toBe(true);
  });

  test("the seed is re-read on every show of the pre-warmed window", async () => {
    // Same window, second capture. A flip that survived the show would
    // decide what the NEXT recording contains.
    await mountScene({
      mode: "auto",
      intent: "video",
      sources: { microphone: true, systemAudio: false }
    });
    await keyDown("m");
    await emitMode({
      mode: "auto",
      intent: "video",
      sources: { microphone: true, systemAudio: false }
    });
    await drawRect();
    const payload = await commitAndRead();
    expect(payload.sources).toEqual({ microphone: true, systemAudio: false });
  });

  test("system audio never draws a meter", async () => {
    // macOS exposes no renderer-reachable system-audio tap, so an idle
    // meter on this chip would read as "armed but silent" for someone
    // whose system audio is working fine.
    await mountScene({
      mode: "auto",
      intent: "video",
      sources: { microphone: true, systemAudio: true }
    });
    expect(sysChip()?.querySelector(".ps-meter")).toBeNull();
  });

  describe("on a Quick Capture", () => {
    test("the chips appear only in Record mode", async () => {
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: BOTH_OFF
      });
      await mouseMove(400, 300);
      expect(micChip()).toBeNull();
      await drawRect();
      // Snap mode: nothing to configure, so nothing drawn.
      expect(micChip()).toBeNull();
      await keyDown("r");
      expect(micChip()).not.toBeNull();
      await keyDown("s");
      expect(micChip()).toBeNull();
    });

    test("Record mode raises the HUD even in live snap", async () => {
      // The sources have to be reachable before ↵, and in live snap ↵ is
      // the very next thing.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: BOTH_OFF
      });
      await mouseMove(400, 300);
      expect(hud()).toBeNull();
      await keyDown("r");
      expect(hud()).not.toBeNull();
      expect(micChip()).not.toBeNull();
    });

    test("they do not open the microphone before the user chooses Record", async () => {
      // Someone about to take a silent screenshot must not get the macOS
      // orange indicator, or a first-use TCC prompt, because a seeded
      // chip said the microphone was on.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: { microphone: true, systemAudio: false }
      });
      await drawRect();
      await act(async () => {
        await Promise.resolve();
      });
      expect(getUserMedia).not.toHaveBeenCalled();
      await keyDown("r");
      await act(async () => {
        await Promise.resolve();
      });
      expect(getUserMedia).toHaveBeenCalled();
      expect(micChip()?.dataset.state).not.toBe("off");
    });

    test("leaving Record mode closes the microphone again", async () => {
      const stop = vi.fn();
      getUserMedia.mockResolvedValue({
        getTracks: () => [{ stop, getSettings: () => ({ deviceId: "default" }) }],
        getAudioTracks: () => [{ stop, getSettings: () => ({ deviceId: "default" }) }]
      });
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: { microphone: true, systemAudio: false }
      });
      await drawRect();
      await keyDown("r");
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(getUserMedia).toHaveBeenCalled();
      await keyDown("s");
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(stop).toHaveBeenCalled();
    });

    test("a record-primary policy opens it without being touched", async () => {
      // Here ↵ itself starts a recording, so the meter has to be live
      // before the user commits — there is no later moment.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "record",
        sources: { microphone: true, systemAudio: false }
      });
      await drawRect();
      await act(async () => {
        await Promise.resolve();
      });
      expect(getUserMedia).toHaveBeenCalled();
    });

    test("a snap commit carries no sources at all", async () => {
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: { microphone: true, systemAudio: true }
      });
      await drawRect();
      const payload = await commitAndRead();
      expect(payload).not.toHaveProperty("sources");
      expect(payload).not.toHaveProperty("captureCursor");
    });

    test("R ships the chips' answer alongside the cursor bake", async () => {
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: { microphone: true, systemAudio: false }
      });
      await drawRect();
      await keyDown("r");
      await keyDown("Enter");
      const payload = submitRegion.mock.calls[0]?.[0];
      expect(payload.action).toBe("record");
      expect(payload.sources).toEqual({ microphone: true, systemAudio: false });
    });

    test("the legend advertises M / A exactly where they are bound", async () => {
      // The legend used to render these rows off the chip-OFFER terms
      // alone, which are true in live snap, while `sourceKeysBound()`
      // additionally requires the HUD. So the bar read
      // "C rec cursor: on · M mic: on · A system audio: on" with `C`
      // live and the other two dead — three keys on one line, two of
      // them doing nothing, and the legend reporting a state the user
      // could not change.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: BOTH_OFF
      });
      await mouseMove(400, 300);
      // Snap mode: no chips, so no binding — and no ad, for the cursor
      // bake either: a still has nothing to bake it into.
      expect(micChip()).toBeNull();
      expect(regionHintText()).not.toContain("mic:");
      expect(regionHintText()).not.toContain("system audio:");
      expect(regionHintText()).not.toContain("rec cursor:");

      await drawRect();
      expect(regionHintText()).not.toContain("mic:");
      await keyDown("r");
      expect(micChip()).not.toBeNull();
      expect(regionHintText()).toContain("mic:");
      expect(regionHintText()).toContain("system audio:");
      expect(regionHintText()).toContain("rec cursor:");
    });

    test("the keys the legend withholds really are dead", async () => {
      // The other half of the same contract. If this ever starts
      // passing by binding the keys instead, `M` would open the
      // microphone with no meter and no permission state anywhere on
      // screen — which is what the HUD term was added to stop.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: BOTH_OFF
      });
      await mouseMove(400, 300);
      await keyDown("m");
      await keyDown("a");
      await act(async () => {
        await Promise.resolve();
      });
      expect(getUserMedia).not.toHaveBeenCalled();
      // Latch the selection, choose Record, and the seeded answer is
      // untouched.
      await drawRect();
      await keyDown("r");
      expect(micChip()?.dataset.state).toBe("off");
      expect(sysChip()?.dataset.state).toBe("off");
    });

    test("M is unbound where no recording is reachable", async () => {
      // Policy "snap": there is no Record affordance at all, so a bare
      // `M` that silently flipped a recording default would be a key
      // the user could neither see nor explain.
      await mountScene({
        mode: "auto",
        quickCaptureAction: "snap",
        sources: BOTH_OFF
      });
      await drawRect();
      await keyDown("m");
      expect(micChip()).toBeNull();
      const payload = await commitAndRead();
      expect(payload).not.toHaveProperty("sources");
    });
  });

  // Which microphone, not just whether. Contrived devices.
  describe("the microphone picker", () => {
    const OATMEAL = { deviceId: "id-oatmeal", label: "Oatmeal Desk Mic (USB)" };
    const GRANOLA = { deviceId: "id-granola", label: "Granola Interface" };
    const MIC_ON = { microphone: true, systemAudio: false };

    function labelled(deviceId: string, label: string): MediaStream {
      const track = { stop: vi.fn(), label, getSettings: () => ({ deviceId }) };
      return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    }

    beforeEach(() => {
      enumerateDevices.mockResolvedValue([
        { kind: "audioinput", deviceId: "default", label: `Default - ${OATMEAL.label}` },
        { kind: "audioinput", ...OATMEAL },
        { kind: "audioinput", ...GRANOLA }
      ]);
      getUserMedia.mockImplementation(async (constraints: { audio: true | { deviceId: { exact: string } } }) =>
        constraints.audio === true
          ? labelled("default", `Default - ${OATMEAL.label}`)
          : constraints.audio.deviceId.exact === GRANOLA.deviceId
            ? labelled(GRANOLA.deviceId, GRANOLA.label)
            : labelled(OATMEAL.deviceId, OATMEAL.label)
      );
    });

    async function settle(): Promise<void> {
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    }

    test("the chip names the default, and the commit leaves the choice to the recorder", async () => {
      await mountScene({ mode: "auto", intent: "video", sources: MIC_ON });
      await settle();
      expect(micChip()?.querySelector(".ps-chip__dev")?.textContent).toBe(shortDeviceLabel(OATMEAL.label));
      await drawRect();
      const payload = await commitAndRead();
      expect(payload.sources).toEqual(MIC_ON);
    });

    test("the saved microphone is opened, named, and handed to the recorder", async () => {
      await mountScene({
        mode: "auto",
        intent: "video",
        sources: MIC_ON,
        devices: { microphone: GRANOLA, camera: null }
      });
      await settle();
      expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: GRANOLA.deviceId } } });
      expect(micChip()?.querySelector(".ps-chip__dev")?.textContent).toBe(shortDeviceLabel(GRANOLA.label));
      await drawRect();
      const payload = await commitAndRead();
      expect(payload.sources).toEqual({ ...MIC_ON, microphoneDevice: { label: GRANOLA.label } });
    });

    test("a pick is saved through settings and used by this take", async () => {
      await mountScene({ mode: "auto", intent: "video", sources: MIC_ON });
      await settle();
      await act(async () => {
        micChip()!.querySelector<HTMLButtonElement>(".ps-chip__devices")!.click();
      });
      const row = Array.from(container!.querySelectorAll<HTMLButtonElement>(".mic-pop__row")).find(
        (candidate) => candidate.textContent === GRANOLA.label
      )!;
      await act(async () => row.click());
      await settle();
      expect(window.pwrsnapApi!.dispatch).toHaveBeenCalledWith("settings:write", {
        recording: { microphoneDevice: GRANOLA }
      });
      expect(micChip()?.querySelector(".ps-chip__dev")?.textContent).toBe(shortDeviceLabel(GRANOLA.label));
      // Back to "System default" is saved as null, not as the default's id.
      await act(async () => {
        container!.querySelector<HTMLButtonElement>("[data-testid='region-hud-mic-default']")!.click();
      });
      await settle();
      expect(window.pwrsnapApi!.dispatch).toHaveBeenLastCalledWith("settings:write", {
        recording: { microphoneDevice: null }
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>(".mic-pop__row:nth-child(3)")!.click();
      });
      await settle();
      await keyDown("Escape");
      await drawRect();
      const payload = await commitAndRead();
      expect(payload.sources).toEqual({ ...MIC_ON, microphoneDevice: { label: GRANOLA.label } });
    });

    // Rule: ONE Escape press closes the open popover and goes no further,
    // however it arrives. In the selector it is forwarded from main's global
    // shortcut, and a focused window also gets it as a keydown, in either
    // order (ESCAPE_DEDUPE_MS exists for exactly this). Oracle: every
    // delivery of one press leaves the picker closed and the drawn rect
    // armed; the next press, past the de-dupe window, steps back as usual.
    test.each([
      { order: ["forwarded"] },
      { order: ["keydown"] },
      { order: ["keydown", "forwarded"] },
      { order: ["forwarded", "keydown"] }
    ] as const)("one Escape delivered as $order closes only the picker", async ({ order }) => {
      await mountScene({ mode: "auto", intent: "video", sources: MIC_ON });
      await settle();
      await drawRect();
      await act(async () => {
        micChip()!.querySelector<HTMLButtonElement>(".ps-chip__devices")!.click();
      });
      expect(container!.querySelector(".mic-pop")).not.toBeNull();
      for (const delivery of order) {
        if (delivery === "forwarded") await emitKey("Escape");
        else await keyDown("Escape");
      }
      expect(container!.querySelector(".mic-pop")).toBeNull();
      expect(submitRegion).not.toHaveBeenCalled();
      const payload = await commitAndRead();
      expect(payload.rect).toEqual({ x: 100, y: 100, w: 200, h: 200 });
    });

    // Shrunk from the useDismissable Escape model: with TWO popovers open,
    // one press delivered both ways closed both. Here with the real ones —
    // the mic picker (click) under the Burst card (hover), in Record mode.
    test.each([
      { order: ["keydown", "forwarded"] },
      { order: ["forwarded", "keydown"] }
    ] as const)("mic picker under the Burst card: one Escape as $order closes only the card", async ({ order }) => {
      await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true, sources: MIC_ON });
      await settle();
      await drawRect();
      await keyDown("r");
      await settle();
      await act(async () => {
        micChip()!.querySelector<HTMLButtonElement>(".ps-chip__devices")!.click();
      });
      expect(container!.querySelector(".mic-pop")).not.toBeNull();
      vi.useFakeTimers();
      await act(async () => {
        container!
          .querySelector<HTMLElement>(".region-hud__burst")!
          .dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: null }));
      });
      await act(async () => {
        vi.advanceTimersByTime(BURST_CARD_OPEN_MS);
      });
      expect(container!.querySelector('[data-testid="region-hud-burst-card"]')).not.toBeNull();
      for (const delivery of order) {
        if (delivery === "forwarded") await emitKey("Escape");
        else await keyDown("Escape");
      }
      expect(container!.querySelector('[data-testid="region-hud-burst-card"]')).toBeNull();
      expect(container!.querySelector(".mic-pop")).not.toBeNull();
      vi.useRealTimers();
      expect(submitRegion).not.toHaveBeenCalled();
    });

    test("turning the microphone on or off never writes settings", async () => {
      await mountScene({ mode: "auto", intent: "video", sources: MIC_ON, devices: { microphone: GRANOLA, camera: null } });
      await keyDown("m");
      await keyDown("m");
      await settle();
      expect(window.pwrsnapApi!.dispatch).not.toHaveBeenCalledWith("settings:write", expect.anything());
    });

    test("a microphone switched off sends no name", async () => {
      await mountScene({
        mode: "auto",
        intent: "video",
        sources: { microphone: false, systemAudio: false },
        devices: { microphone: GRANOLA, camera: null }
      });
      await drawRect();
      const payload = await commitAndRead();
      expect(payload.sources).toEqual({ microphone: false, systemAudio: false });
    });

    test("Record mode opens the saved microphone, and the take is handed it", async () => {
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: MIC_ON,
        devices: { microphone: GRANOLA, camera: null }
      });
      await mouseMove(400, 300);
      await drawRect();
      expect(getUserMedia).not.toHaveBeenCalled();
      await keyDown("r");
      await settle();
      expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: GRANOLA.deviceId } } });
      expect(micChip()?.querySelector(".ps-chip__dev")?.textContent).toBe(shortDeviceLabel(GRANOLA.label));
      await keyDown("Enter");
      await settle();
      expect(submitRegion.mock.calls[0]?.[0].sources).toEqual({
        ...MIC_ON,
        microphoneDevice: { label: GRANOLA.label }
      });
    });

    test("a saved microphone that has gone records the default the chip names", async () => {
      // Record mode opens the microphone, so by ↵ the chip names the
      // device that is actually open — the default — and the picker says
      // the saved one is not connected. That is the take's microphone.
      const MUESLI = { deviceId: "id-muesli", label: "Muesli Mic" };
      const opened = getUserMedia.getMockImplementation()!;
      getUserMedia.mockImplementation(async (constraints: { audio: true | { deviceId: { exact: string } } }) => {
        if (constraints.audio !== true && constraints.audio.deviceId.exact === MUESLI.deviceId) {
          throw Object.assign(new Error("not attached"), { name: "OverconstrainedError" });
        }
        return opened(constraints);
      });
      await mountScene({
        mode: "auto",
        quickCaptureAction: "ask",
        sources: MIC_ON,
        devices: { microphone: MUESLI, camera: null }
      });
      await drawRect();
      await keyDown("r");
      await settle();
      expect(micChip()?.querySelector(".ps-chip__dev")?.textContent).toBe(shortDeviceLabel(OATMEAL.label));
      await act(async () => {
        micChip()!.querySelector<HTMLButtonElement>(".ps-chip__devices")!.click();
      });
      expect(
        container!.querySelector('[data-testid="region-hud-mic-devices"]')!.textContent
      ).toContain("“Muesli Mic” is not connected");
      await keyDown("Escape");
      await keyDown("Enter");
      await settle();
      expect(submitRegion.mock.calls[0]?.[0].sources).toEqual(MIC_ON);
      // The fallback is for this take; the saved pick is not overwritten.
      expect(window.pwrsnapApi!.dispatch).not.toHaveBeenCalledWith("settings:write", expect.anything());
    });

    // A ↵ that lands before the microphone has opened — the `record`
    // policy's very first frame, or R and ↵ in quick succession — has only
    // the saved name to go on, so it checks the device is still attached.
    describe("the check at Record", () => {
      const MUESLI = { deviceId: "id-muesli", label: "Muesli Mic" };

      async function quickCaptureWithSaved(saved: typeof MUESLI): Promise<void> {
        // The open never answers, so the microphone stays unopened.
        getUserMedia.mockImplementation(() => new Promise(() => undefined));
        await mountScene({
          mode: "auto",
          quickCaptureAction: "record",
          sources: MIC_ON,
          devices: { microphone: saved, camera: null }
        });
        await mouseMove(400, 300);
        await drawRect();
      }

      test("a saved microphone that has gone stops the take and opens the picker", async () => {
        // The chip said "Muesli Mic". Recording something else would make
        // the chip a lie; failing the start would tell the user after the
        // fact. Neither: the take does not start, and the picker opens.
        await quickCaptureWithSaved(MUESLI);
        await keyDown("Enter");
        await settle();
        expect(submitRegion).not.toHaveBeenCalled();
        expect(container!.querySelector('[data-testid="region-hud-mic-devices"]')).not.toBeNull();
        expect(document.activeElement).toBe(
          container!.querySelector("[data-testid='region-hud-mic-default']")
        );
        expect(window.pwrsnapApi!.dispatch).not.toHaveBeenCalledWith("settings:write", expect.anything());
      });

      test("hidden device names leave the decision to the recorder", async () => {
        enumerateDevices.mockResolvedValue([
          { kind: "audioinput", deviceId: "default", label: "" },
          { kind: "audioinput", deviceId: "id-x", label: "" }
        ]);
        await quickCaptureWithSaved(MUESLI);
        await keyDown("Enter");
        await settle();
        expect(submitRegion.mock.calls[0]?.[0].sources).toEqual({
          ...MIC_ON,
          microphoneDevice: { label: MUESLI.label }
        });
      });

      test("a check that answers after the selection was dropped does nothing", async () => {
        let answer: (devices: unknown[]) => void = () => undefined;
        await quickCaptureWithSaved(GRANOLA);
        enumerateDevices.mockReset();
        enumerateDevices.mockImplementation(
          () => new Promise((resolve) => {
            answer = resolve;
          })
        );
        await keyDown("Enter");
        // A second press while the check is out does not start a second one.
        await keyDown("Enter");
        expect(enumerateDevices).toHaveBeenCalledTimes(1);
        await keyDown("Escape");
        await act(async () => answer([{ kind: "audioinput", ...GRANOLA }]));
        await settle();
        expect(submitRegion).not.toHaveBeenCalled();
      });
    });
  });
});


describe("U8 — Burst", () => {
  // Burst is the chooser's third mode: a run of stills, no sound. It rides
  // Record's rules (offered only where the chooser is, one rectangle only)
  // and adds one of its own: it is offered only where main says the
  // backend can take one. It must never open the microphone.
  const getUserMedia = vi.fn();

  beforeEach(() => {
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue({ getTracks: () => [], getAudioTracks: () => [] });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, enumerateDevices: vi.fn(async () => []) }
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
  });

  function burstModeButton(): HTMLElement | null {
    const el = container?.querySelector('[data-testid="region-hud-mode-burst"]');
    return el instanceof HTMLElement ? el : null;
  }

  test("not offered: no Burst button, B unbound, and no B in the legend", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask" });
    await drawRect();
    expect(burstModeButton()).toBeNull();
    await keyDown("b");
    expect(hudButton("region-hud-capture").dataset.action).toBe("snap");
    expect(container?.querySelector('[data-testid="region-hint-burst"]')).toBeNull();
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("action");
  });

  test("the snap-only policy offers no Burst even where the backend could", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "snap", burstOffered: true });
    await drawRect();
    expect(burstModeButton()).toBeNull();
    await keyDown("b");
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("action");
  });

  test("B chooses Burst without committing; ↵ bursts with the cursor and no sources", async () => {
    await mountScene({
      mode: "auto",
      quickCaptureAction: "ask",
      burstOffered: true,
      sources: { microphone: true, systemAudio: true }
    });
    await drawRect();
    const modes = [...(container?.querySelectorAll(".region-hud__mode-btn") ?? [])].map(
      (b) => (b as HTMLElement).dataset.testid
    );
    expect(modes).toEqual(["region-hud-mode-snap", "region-hud-mode-burst", "region-hud-mode-record"]);
    await keyDown("b");
    expect(submitRegion).not.toHaveBeenCalled();
    expect(burstModeButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(hudButton("region-hud-capture").dataset.action).toBe("burst");
    expect(hudButton("region-hud-capture").getAttribute("aria-label")).toContain("burst");
    // The cursor chip is there; sound is not.
    expect(container?.querySelector('[data-testid="region-hud-cursor"]')).not.toBeNull();
    expect(container?.querySelector('[data-testid="region-hud-mic"]')).toBeNull();
    expect(container?.querySelector('[data-testid="region-hud-system-audio"]')).toBeNull();
    await keyDown("m");
    await keyDown("c");
    const payload = await commitAndRead();
    expect(payload.action).toBe("burst");
    expect(payload.captureCursor).toBe(false);
    expect(payload).not.toHaveProperty("sources");
    expect(payload.rect).toEqual({ x: 100, y: 100, w: 200, h: 200 });
    // Burst never earned the microphone.
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  test("S goes back to Snap, R on to Record", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    await keyDown("b");
    await keyDown("s");
    expect(hudButton("region-hud-capture").dataset.action).toBe("snap");
    await keyDown("b");
    await keyDown("r");
    expect(hudButton("region-hud-capture").dataset.action).toBe("record");
    await keyDown("b");
    expect(hudButton("region-hud-capture").dataset.action).toBe("burst");
  });

  test("two picks refuse Burst, like Record: ↵ snaps the pick set", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await clickWindow(WIN);
    await clickWindow(WIN_B, { metaKey: true });
    expect(document.body.dataset.pickCount).toBe("2");
    expect(burstModeButton()?.getAttribute("aria-disabled")).toBe("true");
    await keyDown("b");
    await clickEl(burstModeButton() as HTMLElement);
    expect(hudButton("region-hud-capture").dataset.action).toBe("snap");
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("action");
  });

  // The rate and limit (design "PwrSnap Burst Rate Limit.html", D + L2).
  // Rules: they start from the per-show seed (the default when main sends
  // none); the caption under Burst names a non-default plan; resting on
  // Burst opens a card in place of its tooltip, and a forwarded Escape
  // closes only the card; F / L step in Burst mode and nowhere else; a pick
  // in the card also chooses Burst; every change is written back; the
  // commit carries exactly the plan shown, and only on a burst.
  function burstWrap(): HTMLElement {
    return container!.querySelector<HTMLElement>(".region-hud__burst")!;
  }
  function card(): HTMLElement | null {
    return container!.querySelector<HTMLElement>('[data-testid="region-hud-burst-card"]');
  }
  function planCaption(): string | undefined {
    return container!.querySelector('[data-testid="region-hud-burst-plan"]')?.textContent ?? undefined;
  }
  function pressed(prefix: string): string[] {
    return [...container!.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"][aria-pressed="true"]`)].map(
      (b) => b.dataset.testid!.slice(prefix.length)
    );
  }
  async function hover(on: boolean): Promise<void> {
    await act(async () => {
      burstWrap().dispatchEvent(
        new MouseEvent(on ? "pointerover" : "pointerout", {
          bubbles: true,
          relatedTarget: on ? null : document.body
        })
      );
    });
  }
  async function advance(ms: number): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  }

  test("starts from the seed; the caption under Burst names a plan that is not the default", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    expect(planCaption()).toBe("Burst");
    await keyDown("b");
    expect((await commitAndRead()).burst).toEqual({ fps: 10, limitSeconds: 0 });
    submitRegion.mockClear();

    await emitMode({
      mode: "auto",
      quickCaptureAction: "ask",
      burstOffered: true,
      burst: { fps: 3, limitSeconds: 5 }
    });
    await drawRect();
    expect(planCaption()).toBe("3/s·5s");
    await keyDown("b");
    expect((await commitAndRead()).burst).toEqual({ fps: 3, limitSeconds: 5 });
  });

  test("resting on Burst opens the card in place of a tooltip; Escape closes the card and nothing else", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    vi.useFakeTimers();
    // No tooltip: the card is Burst's description.
    expect(burstModeButton()?.hasAttribute("data-tip")).toBe(false);
    await hover(true);
    await advance(BURST_CARD_OPEN_MS - 1);
    expect(card()).toBeNull();
    await advance(1);
    expect(card()).not.toBeNull();
    expect(pressed("region-hud-burst-rate-")).toEqual(["10"]);
    expect(pressed("region-hud-burst-limit-")).toEqual(["0"]);
    // Escape as the selector really gets it: forwarded from main.
    await emitKey("Escape");
    expect(card()).toBeNull();
    expect(submitRegion).not.toHaveBeenCalled();
    // Leaving closes it after the grace period, not at once.
    await hover(true);
    await advance(BURST_CARD_OPEN_MS);
    await hover(false);
    await advance(BURST_CARD_CLOSE_MS - 1);
    expect(card()).not.toBeNull();
    await advance(1);
    expect(card()).toBeNull();
    vi.useRealTimers();
    // The selection survived the Escape.
    expect((await commitAndRead()).rect).toEqual({ x: 100, y: 100, w: 200, h: 200 });
  });

  test("a refused Burst keeps its tooltip and never opens the card", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await clickWindow(WIN);
    await clickWindow(WIN_B, { metaKey: true });
    vi.useFakeTimers();
    expect(burstModeButton()?.dataset.tip).toBe("Burst unavailable");
    await hover(true);
    await advance(BURST_CARD_OPEN_MS * 2);
    expect(card()).toBeNull();
    vi.useRealTimers();
  });

  test("any mix of F / L / ⇧ keys and card picks commits the plan the HUD shows", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    vi.useFakeTimers();
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          seed: fc.record({
            fps: fc.constantFrom(...BURST_FPS_CHOICES),
            limitSeconds: fc.constantFrom(...BURST_LIMIT_CHOICES)
          }),
          startInBurst: fc.boolean(),
          steps: fc.array(
            fc.oneof(
              fc.record({
                via: fc.constant("key" as const),
                field: fc.constantFrom("fps" as const, "limitSeconds" as const),
                back: fc.boolean()
              }),
              fc.record({
                via: fc.constant("card" as const),
                field: fc.constantFrom("fps" as const, "limitSeconds" as const),
                at: fc.nat({ max: 4 })
              })
            ),
            { maxLength: 10 }
          )
        }),
        async ({ seed, startInBurst, steps }) => {
          submitRegion.mockClear();
          vi.mocked(window.pwrsnapApi!.dispatch).mockClear();
          await emitMode({ mode: "auto", quickCaptureAction: "ask", burstOffered: true, burst: seed });
          await drawRect();
          if (startInBurst) await keyDown("b");
          // The oracle: a mode and an index into each list.
          let burst = startInBurst;
          let fpsAt = BURST_FPS_CHOICES.indexOf(seed.fps);
          let limitAt = BURST_LIMIT_CHOICES.indexOf(seed.limitSeconds);
          let writes = 0;
          for (const step of steps) {
            const list: readonly number[] = step.field === "fps" ? BURST_FPS_CHOICES : BURST_LIMIT_CHOICES;
            const before = step.field === "fps" ? fpsAt : limitAt;
            let after = before;
            if (step.via === "key") {
              const letter = step.field === "fps" ? "f" : "l";
              await keyDown(step.back ? letter.toUpperCase() : letter, { shiftKey: step.back });
              if (burst) after = (before + (step.back ? -1 : 1) + list.length) % list.length;
            } else {
              if (card() === null) {
                await hover(true);
                await advance(BURST_CARD_OPEN_MS);
              }
              after = step.at % list.length;
              const prefix = step.field === "fps" ? "region-hud-burst-rate-" : "region-hud-burst-limit-";
              await act(async () => {
                container!.querySelector<HTMLButtonElement>(`[data-testid="${prefix}${list[after]}"]`)!.click();
              });
              burst = true;
            }
            if (step.field === "fps") fpsAt = after;
            else limitAt = after;
            if (after !== before) writes += 1;
          }
          const fps = BURST_FPS_CHOICES[fpsAt]!;
          const limitSeconds = BURST_LIMIT_CHOICES[limitAt]!;
          expect(
            vi.mocked(window.pwrsnapApi!.dispatch).mock.calls.filter(([channel]) => channel === "settings:write")
          ).toHaveLength(writes);
          expect(planCaption()).toBe(burstPlanTag(fps, limitSeconds) ?? "Burst");
          const payload = await commitAndRead();
          if (burst) {
            expect(payload.action).toBe("burst");
            expect(payload.burst).toEqual({ fps, limitSeconds });
          } else {
            expect(payload).not.toHaveProperty("action");
            expect(payload).not.toHaveProperty("burst");
          }
        }
      ),
      { numRuns: 30 }
    );
    vi.useRealTimers();
  });

  // Scaling rule: holding F or L is ONE step. Key auto-repeat (~30/s on
  // macOS) must not turn a held key into a settings write per repeat — each
  // write is an atomic file save plus a settings broadcast to every PwrSnap
  // window, so the cost grew with how long the key was held. Work counter:
  // settings:write dispatches across one press of n repeats, n = 10, 20, 40.
  test.each([10, 20, 40])("holding F or L through %i auto-repeats steps once and writes once", async (repeats) => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    await keyDown("b");
    vi.mocked(window.pwrsnapApi!.dispatch).mockClear();
    for (const key of ["f", "l"]) {
      await keyDown(key);
      for (let i = 0; i < repeats; i += 1) await keyDown(key, { repeat: true });
    }
    const writes = vi
      .mocked(window.pwrsnapApi!.dispatch)
      .mock.calls.filter(([channel]) => channel === "settings:write");
    expect(writes).toHaveLength(2);
    expect((await commitAndRead()).burst).toEqual({ fps: 1, limitSeconds: 3 });
  });

  test("F and L are unbound outside Burst, and no rate or limit rides a Snap or Record", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    await keyDown("f");
    await keyDown("l");
    expect(window.pwrsnapApi!.dispatch).not.toHaveBeenCalledWith("settings:write", expect.anything());
    expect(await commitAndRead()).not.toHaveProperty("burst");
    submitRegion.mockClear();

    await emitMode({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    await keyDown("r");
    await keyDown("f");
    expect(window.pwrsnapApi!.dispatch).not.toHaveBeenCalledWith("settings:write", expect.anything());
    expect(await commitAndRead()).not.toHaveProperty("burst");
  });

  test("a Burst chosen in one show does not carry into the next", async () => {
    await mountScene({ mode: "auto", quickCaptureAction: "ask", burstOffered: true });
    await drawRect();
    await keyDown("b");
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]?.[0].action).toBe("burst");
    submitRegion.mockClear();
    // Next show on the same pre-warmed window, from a backend with no burst.
    await emitMode({ mode: "auto", quickCaptureAction: "ask", burstOffered: false });
    await drawRect();
    expect(burstModeButton()).toBeNull();
    const payload = await commitAndRead();
    expect(payload).not.toHaveProperty("action");
  });
});

describe("selector result invocation identity", () => {
  test("echoes the per-show frozen URL on cancel and resets it before a reused selector commits", async () => {
    await mount();
    await emitMode({ mode: "auto", screenUrl: "pwrsnap-screen://r/old" });
    await keyDown("Escape");
    expect(submitRegion).toHaveBeenLastCalledWith({ ok: false, screenUrl: "pwrsnap-screen://r/old" });
    submitRegion.mockClear();
    await emitMode({ mode: "region", screenUrl: "pwrsnap-screen://r/new" });
    await drawRect();
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true, screenUrl: "pwrsnap-screen://r/new" }));
  });
});

// --- Multi-display session -----------------------------------------
//
// With more than one display, every display shows its own selector and
// main relays each renderer's picks to the others. These pin this
// renderer's half of that contract: what it reports, what ↵ sends when
// other displays hold picks, and the whole-display pick.

const MULTI_URL = "pwrsnap-screen://r/multi-a";

async function mountMultiDisplayScene(): Promise<void> {
  await mountScene({ mode: "auto", screenUrl: MULTI_URL, multiDisplay: true });
}

async function emitPeerPicks(p: Omit<SelectorPeerPicks, "screenUrl" | "displayWidth">): Promise<void> {
  await act(async () => {
    peerPicksHandler?.({ screenUrl: MULTI_URL, displayWidth: window.innerWidth, ...p });
  });
}

function lastPicksReport(): {
  screenUrl: string;
  picks: { id: number; rect: { x: number; y: number; w: number; h: number } }[];
  unpick?: number[];
  clearAll?: boolean;
} {
  const call = reportSelectorPicks.mock.calls.at(-1);
  if (call === undefined) throw new Error("no picks report");
  return call[0];
}

const PEER_RECT = { x: window.innerWidth + 100, y: 40, w: 300, h: 200 };

describe("multi-display session", () => {
  test("a click on bare desktop picks the whole display; ↵ captures it untagged", async () => {
    await mountMultiDisplayScene();
    await mouseMove(20, 20);
    await mouseDown(20, 20);
    await mouseUp(20, 20);
    expect(document.body.dataset.pickCount).toBe("1");
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    const payload = submitRegion.mock.calls[0]![0];
    expect(payload).toMatchObject({
      ok: true,
      rect: { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }
    });
    expect(payload.snappedWindowId).toBeUndefined();
    expect(payload.fullWindow).toBeUndefined();
    expect(payload.mergePeers).toBeUndefined();
  });

  test("a one-display selector never picks the display on a desktop click", async () => {
    await mountScene({ mode: "auto", screenUrl: MULTI_URL });
    await mouseMove(20, 20);
    await mouseDown(20, 20);
    await mouseUp(20, 20);
    expect(document.body.dataset.pickCount).toBe("0");
    expect(reportSelectorPicks).not.toHaveBeenCalled();
  });

  test("reports this display's picks to main, in logical px, on every change", async () => {
    await mountMultiDisplayScene();
    await clickWindow(WIN);
    expect(lastPicksReport()).toMatchObject({
      screenUrl: MULTI_URL,
      picks: [{ id: WIN.windowId, rect: { x: 200, y: 150, w: 400, h: 300 } }]
    });
    await clickWindow(WIN);
    expect(lastPicksReport().picks).toEqual([]);
  });

  test("a fractional window reported to peers commits with identical edges", async () => {
    const rect = { x: 50.5, y: 51.5, w: 400.5, h: 250.5 };
    const target = { ...WIN, rect, rawRect: rect };
    await mount();
    await emitMode({ mode: "auto", screenUrl: MULTI_URL, multiDisplay: true });
    await emitSnapshot({
      windows: [target],
      displayBounds: { width: window.innerWidth, height: window.innerHeight }
    });
    await clickWindow(target);
    expect(lastPicksReport().picks).toEqual([{ id: WIN.windowId, rect }]);
    await emitPeerPicks({
      picks: [{ id: 99, rect: PEER_RECT }], union: PEER_RECT, total: 2, outputMode: "windows"
    });
    expect(await commitAndRead()).toMatchObject({ mergePeers: true, extents: [rect] });
  });

  test("with picks on another display, ↵ asks main to merge them with this one's", async () => {
    await mountMultiDisplayScene();
    await emitPeerPicks({
      picks: [{ id: 99, rect: PEER_RECT }],
      union: PEER_RECT,
      total: 1,
      outputMode: "windows"
    });
    expect(container?.querySelectorAll('[data-testid="region-pick-peer"]')).toHaveLength(1);
    expect(container?.querySelector('[data-testid="region-hud-peer-chip"]')).not.toBeNull();
    await clickWindow(WIN);
    await keyDown("Enter");
    expect(submitRegion).toHaveBeenCalledTimes(1);
    expect(submitRegion.mock.calls[0]![0]).toMatchObject({
      ok: true,
      mergePeers: true,
      extents: [{ x: 200, y: 150, w: 400, h: 300 }],
      extentIds: [WIN.windowId],
      outputMode: "windows",
      screenUrl: MULTI_URL
    });
  });

  test("↵ with picks only on another display still captures them", async () => {
    await mountMultiDisplayScene();
    await emitPeerPicks({
      picks: [{ id: 99, rect: PEER_RECT }],
      union: PEER_RECT,
      total: 1,
      outputMode: "windows"
    });
    await mouseMove(centerOf(WIN).x, centerOf(WIN).y);
    await keyDown("Enter");
    expect(submitRegion.mock.calls[0]![0]).toMatchObject({
      ok: true,
      mergePeers: true,
      extents: [],
      extentIds: []
    });
  });

  test("clicking a straddling window picked on the other display unpicks it there", async () => {
    await mountMultiDisplayScene();
    await emitPeerPicks({
      picks: [{ id: WIN.windowId, rect: WIN.rawRect }],
      union: WIN.rawRect,
      total: 1,
      outputMode: "windows"
    });
    await clickWindow(WIN);
    expect(lastPicksReport()).toMatchObject({ unpick: [WIN.windowId], picks: [] });
    expect(pickBoxes()).toHaveLength(0);
    expect(document.body.dataset.peerPickCount).toBe("0");
  });

  test("Esc with picks only on another display drops the session's set, not the session", async () => {
    await mountMultiDisplayScene();
    await emitPeerPicks({
      picks: [{ id: 99, rect: PEER_RECT }],
      union: PEER_RECT,
      total: 1,
      outputMode: "windows"
    });
    await keyDown("Escape");
    expect(submitRegion).not.toHaveBeenCalled();
    expect(lastPicksReport()).toMatchObject({ clearAll: true });
    expect(document.body.dataset.peerPickCount).toBe("0");
  });

  test("main asking this display to drop a pick removes it", async () => {
    await mountMultiDisplayScene();
    await clickWindow(WIN);
    await clickWindow(WIN_B);
    await emitPeerPicks({ picks: [], union: null, total: 1, outputMode: "windows", drop: [WIN.windowId] });
    expect(pickBoxes()).toHaveLength(1);
    expect(lastPicksReport().picks.map((p) => p.id)).toEqual([WIN_B.windowId]);
  });

  test("the pointer arriving on an unfocused display asks main for the keyboard", async () => {
    await mountMultiDisplayScene();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await mouseMove(40, 40);
    await mouseMove(41, 41);
    // Throttled: one request for a burst of moves.
    expect(requestSelectorFocus).toHaveBeenCalledTimes(1);
    expect(requestSelectorFocus).toHaveBeenCalledWith({ screenUrl: MULTI_URL });
    hasFocus.mockReturnValue(true);
    await delay(250);
    await mouseMove(42, 42);
    expect(requestSelectorFocus).toHaveBeenCalledTimes(1);
  });

  test("a one-display selector never asks for focus", async () => {
    await mountScene({ mode: "auto", screenUrl: MULTI_URL });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await mouseMove(40, 40);
    expect(requestSelectorFocus).not.toHaveBeenCalled();
  });

  test("a nudged whole-display pick commits as a plain rect, never a window", async () => {
    await mountMultiDisplayScene();
    await mouseMove(20, 20);
    await mouseDown(20, 20);
    await mouseUp(20, 20);
    // The arrow promotes the lone pick to an adjustable rect.
    await keyDown("ArrowDown");
    await keyDown("Enter", { shiftKey: true });
    const payload = submitRegion.mock.calls.at(-1)![0];
    expect(payload.ok).toBe(true);
    expect(payload.snappedWindowId).toBeUndefined();
    expect(payload.fullWindow).toBeUndefined();
  });

  test("Record is refused while another display holds picks", async () => {
    await mountScene({
      mode: "auto",
      screenUrl: MULTI_URL,
      multiDisplay: true,
      quickCaptureAction: "record"
    });
    await emitPeerPicks({
      picks: [{ id: 99, rect: PEER_RECT }],
      union: PEER_RECT,
      total: 1,
      outputMode: "windows"
    });
    await keyDown("Enter");
    const payload = submitRegion.mock.calls[0]![0];
    expect(payload.action).toBeUndefined();
    expect(payload.mergePeers).toBe(true);
  });
});

// The chooser follows the display the user works on. Main grants it to one
// display's selector at a time and revokes it from the last; this renderer
// must offer Snap only without it, hand on what the user chose when it
// lets go — after its microphone is closed — and pick those choices up,
// with its picks intact, when it is granted.
describe("multi-display chooser hand-off", () => {
  const getUserMedia = vi.fn();
  const trackStop = vi.fn();

  beforeEach(() => {
    getUserMedia.mockReset();
    trackStop.mockReset();
    const track = { stop: trackStop, getSettings: () => ({ deviceId: "default" }) };
    getUserMedia.mockResolvedValue({
      getTracks: () => [track],
      getAudioTracks: () => [track]
    } as unknown as MediaStream);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, enumerateDevices: vi.fn().mockResolvedValue([]) }
    });
    vi.stubGlobal(
      "AudioContext",
      class {
        createAnalyser(): unknown {
          return { fftSize: 0, connect: () => undefined, getFloatTimeDomainData: (b: Float32Array) => b.fill(0) };
        }
        createMediaStreamSource(): unknown {
          return { connect: () => undefined };
        }
        close(): Promise<void> {
          return Promise.resolve();
        }
      }
    );
    (window.pwrsnapApi!.dispatch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, value: {} });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaDevices");
  });

  const CHOOSER_SEED: ModePayload = {
    mode: "auto",
    screenUrl: MULTI_URL,
    multiDisplay: true,
    quickCaptureAction: "ask",
    burstOffered: true,
    cursor: true,
    sources: { microphone: true, systemAudio: false },
    devices: { microphone: null, camera: null },
    burst: { fps: 10, limitSeconds: 0 }
  };

  const recordButton = (): Element | null =>
    container?.querySelector('[data-testid="region-hud-mode-record"]') ?? null;
  const burstButton = (): Element | null =>
    container?.querySelector('[data-testid="region-hud-mode-burst"]') ?? null;

  async function grant(state?: Parameters<NonNullable<typeof chooserHandler>>[0] extends infer G
    ? G extends { held: true; state?: infer S } ? S : never
    : never): Promise<void> {
    await act(async () => {
      chooserHandler?.({ screenUrl: MULTI_URL, held: true, ...(state !== undefined ? { state } : {}) });
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  async function revoke(): Promise<void> {
    await act(async () => {
      chooserHandler?.({ screenUrl: MULTI_URL, held: false });
    });
  }

  test("without the chooser a display offers Snap only, binds no R or B, and asks for it", async () => {
    await mountScene({ ...CHOOSER_SEED, chooserHeld: false });
    await clickWindow(WIN);
    expect(document.body.dataset.chooserHeld).toBe("false");
    expect(recordButton()).toBeNull();
    expect(burstButton()).toBeNull();
    await keyDown("r");
    await keyDown("b");
    await keyDown("Enter");
    expect(submitRegion.mock.calls.at(-1)![0].action).toBeUndefined();
    expect(getUserMedia).not.toHaveBeenCalled();
    // Focused but not holding: the pointer still asks for the chooser.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await delay(250);
    await mouseMove(40, 40);
    expect(requestSelectorFocus).toHaveBeenLastCalledWith({ screenUrl: MULTI_URL });
  });

  test("a grant brings the user's choices and keeps this display's picks", async () => {
    await mountScene({ ...CHOOSER_SEED, chooserHeld: false });
    await clickWindow(WIN);
    expect(document.body.dataset.pickCount).toBe("1");
    await grant({
      terminal: "record",
      captureCursor: false,
      sources: { microphone: true, systemAudio: true },
      cameraOn: false,
      microphoneDevice: null,
      cameraDevice: null,
      burst: { fps: 3, limitSeconds: 10 }
    });
    expect(document.body.dataset.chooserHeld).toBe("true");
    expect(document.body.dataset.pickCount).toBe("1");
    expect(recordButton()).not.toBeNull();
    expect(getUserMedia).toHaveBeenCalled();
    await keyDown("Enter");
    const payload = submitRegion.mock.calls.at(-1)![0];
    expect(payload).toMatchObject({
      action: "record",
      captureCursor: false,
      sources: { microphone: true, systemAudio: true }
    });
    expect(payload.extents).toBeUndefined();
  });

  test("a granted Burst commits the carried rate and limit", async () => {
    await mountScene({ ...CHOOSER_SEED, chooserHeld: false });
    await clickWindow(WIN);
    await grant({
      terminal: "burst",
      captureCursor: true,
      sources: { microphone: false, systemAudio: false },
      cameraOn: false,
      microphoneDevice: null,
      cameraDevice: null,
      burst: { fps: 1, limitSeconds: 30 }
    });
    await keyDown("Enter");
    expect(submitRegion.mock.calls.at(-1)![0]).toMatchObject({
      action: "burst",
      burst: { fps: 1, limitSeconds: 30 }
    });
  });

  test("a revoke closes the microphone, then answers with the choices", async () => {
    await mountScene(CHOOSER_SEED);
    await clickWindow(WIN);
    // Burst at a stepped rate, then Record with the microphone open.
    await keyDown("b");
    await keyDown("f");
    await keyDown("r");
    await act(async () => {
      await Promise.resolve();
    });
    expect(getUserMedia).toHaveBeenCalled();
    expect(trackStop).not.toHaveBeenCalled();
    await revoke();
    expect(trackStop).toHaveBeenCalled();
    expect(reportSelectorChooserReleased).toHaveBeenCalledTimes(1);
    expect(trackStop.mock.invocationCallOrder[0]!).toBeLessThan(
      reportSelectorChooserReleased.mock.invocationCallOrder[0]!
    );
    expect(reportSelectorChooserReleased.mock.calls[0]![0]).toEqual({
      screenUrl: MULTI_URL,
      state: {
        terminal: "record",
        captureCursor: true,
        sources: { microphone: true, systemAudio: false },
        cameraOn: false,
        microphoneDevice: null,
        cameraDevice: null,
        burst: { fps: 1, limitSeconds: 0 }
      }
    });
    // Released: Snap only, picks kept.
    expect(recordButton()).toBeNull();
    expect(document.body.dataset.pickCount).toBe("1");
  });

  test("pointer moves cost the holder no requests, and a non-holder one per throttle window", async () => {
    // Scaling probe: n, 2n, 4n moves in one burst. A focused holder sends
    // nothing at any n; a display without the chooser sends one request per
    // 200 ms window however many moves land in it.
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    // One burst is one instant: the count must not depend on how fast the
    // runner dispatches the moves.
    const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
    for (const held of [true, false]) {
      const counts: number[] = [];
      for (const n of [50, 100, 200]) {
        requestSelectorFocus.mockReset();
        await mountScene({ ...CHOOSER_SEED, ...(held ? {} : { chooserHeld: false }) });
        for (let i = 0; i < n; ++i) await mouseMove(10 + (i % 300), 20);
        counts.push(requestSelectorFocus.mock.calls.length);
        await act(async () => {
          root?.unmount();
        });
        container?.remove();
      }
      expect(counts).toEqual(held ? [0, 0, 0] : [1, 1, 1]);
    }
    hasFocus.mockRestore();
    now.mockRestore();
  });

  test("a revoke for an earlier show is ignored, and a new show starts holding", async () => {
    await mountScene(CHOOSER_SEED);
    await act(async () => {
      chooserHandler?.({ screenUrl: "pwrsnap-screen://r/stale", held: false });
    });
    expect(document.body.dataset.chooserHeld).toBe("true");
    expect(reportSelectorChooserReleased).not.toHaveBeenCalled();
    await revoke();
    expect(document.body.dataset.chooserHeld).toBe("false");
    await emitMode({ ...CHOOSER_SEED, screenUrl: "pwrsnap-screen://r/next", chooserHeld: true });
    expect(document.body.dataset.chooserHeld).toBe("true");
  });
});

describe("window hit testing across layout and input delivery", () => {
  const right = { x: 600, y: 150, w: 300, h: 300 };
  const next = { ...WIN, windowId: 55, zIndex: 1, rect: right, rawRect: right };
  const behind = { ...WIN, windowId: 56, zIndex: 2 };
  const scene = () => ({
    windows: [WIN, next, behind],
    displayBounds: { width: window.innerWidth, height: window.innerHeight },
    cursor: { x: 400, y: 250 }
  });

  async function startWindow() {
    await mount();
    (window.pwrsnapApi as { platform: string }).platform = "linux";
    await emitMode({ mode: "window", screenUrl: "pwrsnap-screen://r/tiled" });
  }

  test("a pointer move before enumeration beats the older native cursor sample", async () => {
    await startWindow();
    await mouseMove(700, 250);
    await emitSnapshot(scene());
    expect((await commitAndRead()).snappedWindowId).toBe(next.windowId);
  });

  test("missing a window does not trap the Linux picker in a display-sized adjustment", async () => {
    await startWindow();
    await emitSnapshot(scene());
    await mouseMove(10, 10);
    await mouseDown(10, 10);
    await mouseUp(10, 10);
    await keyDown("Enter");
    expect(submitRegion).not.toHaveBeenCalled();
    await mouseMove(700, 250);
    expect((await commitAndRead()).snappedWindowId).toBe(next.windowId);
  });

  test.each(["hover", "click", "Tab"])("the first pixel of a tiled neighbour belongs to it on %s", async action => {
    await startWindow();
    await emitSnapshot(scene());
    await mouseMove(right.x, 250);
    if (action === "Tab") await keyDown("Tab");
    if (action === "click") {
      await mouseDown(right.x, 250);
      await mouseUp(right.x, 250);
    }
    expect((await commitAndRead()).snappedWindowId).toBe(next.windowId);
  });

  test("region-only mode never acquires a window with Tab", async () => {
    await mount();
    await emitMode({ mode: "region" });
    await emitSnapshot(scene());
    await keyDown("Tab");
    expect(document.body.dataset.snap).toBe("display");
  });

  test("an immediate commit on a reused renderer cannot submit a previous show's target", async () => {
    await startWindow();
    await emitSnapshot(scene());
    await act(async () => {
      modeHandler?.({ mode: "window", screenUrl: "pwrsnap-screen://r/new" });
      keyHandler?.({ key: "Enter" });
    });
    expect(submitRegion).not.toHaveBeenCalled();
  });
});
