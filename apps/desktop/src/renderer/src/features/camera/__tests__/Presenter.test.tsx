import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  defaultPresenterStyle,
  presenterHeight,
  presenterLook,
  type AvatarStyle,
  type CameraTrackMetadata,
  type CaptureRecord
} from "@pwrsnap/shared";
import { CAMERA_LANE_H, CameraLane, cameraStripCells, type CameraLaneModel } from "../CameraLane";
import { PresenterLayer, type PresenterEditing } from "../PresenterLayer";
import { applyPresenterAction, presenterKeyAction, usePresenter, type PresenterState } from "../usePresenter";
import { createPlayheadSource } from "../../shared/playhead";
import { PresenterToolbar } from "../PresenterToolbar";
import { EditHistory } from "../../shared/edit-history";

const bridge = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../../lib/pwrsnap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/pwrsnap")>()),
  dispatch: bridge.dispatch
}));
import { ScenePresenterField } from "../ScenePresenterField";
import { StageLayer } from "../../sizzle/StageLayer";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const camera: CameraTrackMetadata = {
  version: 1,
  durationSec: 10,
  width: 1280,
  height: 720,
  offsetSec: 1,
  sha256: "a".repeat(64),
  mimeType: "video/mp4"
};
const geometry = { cameraAspect: 16 / 9, canvasAspect: 16 / 10 };
const capture = {
  id: "presenter000001",
  kind: "video",
  width_px: 1600,
  height_px: 1000,
  video: { camera, avatar: null }
} as unknown as CaptureRecord;

// The stage frame is exactly the recording's 16:10, so the picture fills it.
const FRAME = { width: 800, height: 500 };

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(FRAME.width);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(FRAME.height);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ x: 0, y: 0, left: 0, top: 0, right: FRAME.width, bottom: FRAME.height, width: FRAME.width, height: FRAME.height, toJSON: () => ({}) }) as DOMRect
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    }
  );
  Element.prototype.setPointerCapture = () => undefined;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  if (root !== null) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(node: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

function pointer(el: Element, type: string, clientX: number, clientY: number): void {
  act(() => {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
  });
}

function editing(overrides: Partial<PresenterEditing> = {}): PresenterEditing {
  return {
    selected: false,
    onSelect: vi.fn(),
    onChange: vi.fn(),
    onAction: vi.fn(),
    ...overrides
  };
}

describe("PresenterLayer", () => {
  const style = defaultPresenterStyle(geometry);

  test("places the presenter where the export will, in the picture's coordinates", () => {
    const el = mount(createElement(PresenterLayer, { capture, style }));
    const obj = el.querySelector<HTMLElement>("[data-testid=presenter-object]")!;
    expect(parseFloat(obj.style.left)).toBeCloseTo(style.x * FRAME.width, 1);
    expect(parseFloat(obj.style.width)).toBeCloseTo(style.width * FRAME.width, 1);
    expect(parseFloat(obj.style.height)).toBeCloseTo(presenterHeight(style, geometry) * FRAME.height, 1);
    // Flush on the bottom edge, as a cut-out should be.
    expect(parseFloat(obj.style.top) + parseFloat(obj.style.height)).toBeCloseTo(FRAME.height, 1);
    // Read-only: nothing to grab.
    expect(obj.classList.contains("is-editable")).toBe(false);
  });

  test("a hidden presenter draws nothing", () => {
    const el = mount(createElement(PresenterLayer, { capture, style: { ...style, visible: false } }));
    expect(el.querySelector("[data-testid=presenter-object]")).toBeNull();
  });

  test("pressing it selects it; a toolbar appears only while selected", () => {
    const onSelect = vi.fn();
    const el = mount(createElement(PresenterLayer, { capture, style, editing: editing({ onSelect }) }));
    expect(el.querySelector("[data-testid=presenter-toolbar]")).toBeNull();
    const obj = el.querySelector("[data-testid=presenter-object]")!;
    pointer(obj, "pointerdown", 700, 450);
    pointer(obj, "pointerup", 700, 450);
    expect(onSelect).toHaveBeenCalledWith(true);
    act(() => root!.render(createElement(PresenterLayer, { capture, style, editing: editing({ selected: true }) })));
    expect(el.querySelector("[data-testid=presenter-toolbar]")).not.toBeNull();
    expect(el.querySelector(".pres-sel__tag")?.textContent).toBe("Presenter");
  });

  test("a click that does not move does not save", () => {
    const onChange = vi.fn();
    const el = mount(createElement(PresenterLayer, { capture, style, editing: editing({ onChange }) }));
    const obj = el.querySelector("[data-testid=presenter-object]")!;
    pointer(obj, "pointerdown", 700, 450);
    pointer(obj, "pointermove", 701, 450);
    pointer(obj, "pointerup", 701, 450);
    expect(onChange).not.toHaveBeenCalled();
  });

  test("a drag snaps to the left margin and saves once, on release", () => {
    const onChange = vi.fn();
    const el = mount(createElement(PresenterLayer, { capture, style, editing: editing({ onChange, selected: true }) }));
    const obj = el.querySelector("[data-testid=presenter-object]")!;
    const startX = style.x * FRAME.width + 10;
    pointer(obj, "pointerdown", startX, 450);
    // Within the snap threshold of the left margin (0.025 of the width).
    pointer(obj, "pointermove", startX - (style.x - 0.03) * FRAME.width, 450);
    expect(onChange).not.toHaveBeenCalled();
    expect(el.querySelector(".pres-guide--v")).not.toBeNull();
    expect(el.querySelector("[data-testid=presenter-toolbar]")).toBeNull();
    pointer(obj, "pointerup", 0, 450);
    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0]![0] as AvatarStyle;
    expect(saved.x).toBeCloseTo(0.025, 3);
    expect(saved.y + presenterHeight(saved, geometry)).toBeCloseTo(1, 3);
  });

  test("a corner drag resizes about the opposite corner", () => {
    const onChange = vi.fn();
    const el = mount(createElement(PresenterLayer, { capture, style, editing: editing({ onChange, selected: true }) }));
    const nw = el.querySelector(".pres-sel__h.is-nw")!;
    const obj = el.querySelector("[data-testid=presenter-object]")!;
    pointer(nw, "pointerdown", style.x * FRAME.width, style.y * FRAME.height);
    pointer(obj, "pointermove", (style.x - 0.1) * FRAME.width, style.y * FRAME.height);
    pointer(obj, "pointerup", (style.x - 0.1) * FRAME.width, style.y * FRAME.height);
    const saved = onChange.mock.calls[0]![0] as AvatarStyle;
    expect(saved.width).toBeCloseTo(style.width + 0.1, 2);
    expect(saved.x + saved.width).toBeCloseTo(style.x + style.width, 3);
    expect(saved.y + presenterHeight(saved, geometry)).toBeCloseTo(1, 3);
  });

  test("toolbar buttons report actions", () => {
    const onAction = vi.fn();
    const el = mount(createElement(PresenterLayer, { capture, style, editing: editing({ onAction, selected: true }) }));
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-look-circle]")!.click());
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-sync-later]")!.click());
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-mirror]")!.click());
    expect(onAction.mock.calls.map((c) => c[0])).toEqual([
      { type: "look", look: "circle" },
      { type: "sync", frames: 1 },
      { type: "mirror" }
    ]);
    expect(el.querySelector("[data-testid=presenter-look-cut]")?.getAttribute("aria-checked")).toBe("true");
    expect(el.querySelector("[data-testid=presenter-sync-value]")?.textContent).toBe("±0.00 s");
  });
});

describe("presenter actions and keys", () => {
  const style = defaultPresenterStyle(geometry);

  test("H toggles visibility whether or not the presenter is selected", () => {
    const key = (k: string, extra: Partial<{ altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({
      key: k,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      ...extra
    });
    expect(presenterKeyAction(key("h"), false)).toEqual({ type: "toggleVisible" });
    expect(presenterKeyAction(key("h", { metaKey: true }), false)).toBeNull();
    // Sync and Escape belong to the selection; unselected they fall through
    // to the transport (⌥ arrows) and the Library (Escape).
    expect(presenterKeyAction(key("ArrowRight", { altKey: true }), false)).toBeNull();
    expect(presenterKeyAction(key("ArrowRight", { altKey: true }), true)).toEqual({ type: "sync", frames: 1 });
    expect(presenterKeyAction(key("ArrowLeft", { altKey: true, shiftKey: true }), true)).toEqual({ type: "sync", frames: -10 });
    expect(presenterKeyAction(key("Escape"), true)).toBe("deselect");
    expect(presenterKeyAction(key("ArrowRight"), true)).toBeNull();
  });

  test("reset keeps visibility; inherit is not a style change", () => {
    const moved = { ...style, x: 0.1, mirror: true, visible: false };
    const reset = applyPresenterAction(moved, { type: "reset" }, geometry)!;
    expect(reset.x).toBeCloseTo(style.x, 3);
    expect(reset.mirror).toBe(false);
    expect(reset.visible).toBe(false);
    expect(applyPresenterAction(style, { type: "inherit" }, geometry)).toBeNull();
  });
});

describe("cameraStripCells", () => {
  test("keeps each thumbnail at the camera's aspect, not stretched to the span", () => {
    for (const spanWidth of [180, 640, 1300]) {
      const cells = cameraStripCells(spanWidth, camera);
      const cellAspect = spanWidth / cells / (CAMERA_LANE_H - 8);
      expect(cellAspect / (camera.width / camera.height)).toBeGreaterThan(0.8);
      expect(cellAspect / (camera.width / camera.height)).toBeLessThan(1.25);
    }
  });
});

describe("CameraLane", () => {
  const style = defaultPresenterStyle(geometry);
  const lane = (overrides: Partial<CameraLaneModel> = {}): CameraLaneModel => ({
    track: camera,
    style,
    selected: false,
    captureId: "fixture",
    missing: false,
    onSelect: vi.fn(),
    onSyncChange: vi.fn(),
    ...overrides
  });

  test("the span sits where the camera ran", () => {
    const el = mount(createElement(CameraLane, { lane: lane(), durationSec: 20, width: 800 }));
    const span = el.querySelector<HTMLElement>("[data-testid=video-timeline-camera-span]")!;
    expect(span.style.left).toBe("5%");
    expect(span.style.right).toBe("45%");
    expect(el.textContent).toContain("Camera");
  });

  test("dragging it selects the presenter and saves a whole-frame sync offset on release", () => {
    const model = lane();
    const el = mount(createElement(CameraLane, { lane: model, durationSec: 20, width: 800 }));
    const span = el.querySelector("[data-testid=video-timeline-camera-span]")!;
    pointer(span, "pointerdown", 300, 10);
    expect(model.onSelect).toHaveBeenCalled();
    pointer(span, "pointermove", 320, 10);
    expect(el.querySelector(".vtl__camera-ghost")).not.toBeNull();
    expect(el.querySelector(".vtl__camera-tip")?.textContent).toBe("+0.50 s");
    pointer(span, "pointerup", 320, 10);
    expect(model.onSyncChange).toHaveBeenCalledWith(0.5);
  });

  test("says when the file is missing, timing is estimated, or the presenter is hidden", () => {
    const el = mount(createElement(CameraLane, { lane: lane({ missing: true }), durationSec: 20, width: 800 }));
    expect(el.querySelector("[data-testid=video-timeline-camera-span]")).toBeNull();
    expect(el.textContent).toContain("Camera file missing");
    act(() => root!.render(createElement(CameraLane, { lane: lane({ track: { ...camera, timing: "estimated" } }), durationSec: 20, width: 800 })));
    expect(el.textContent).toContain("timing estimated");
    act(() => root!.render(createElement(CameraLane, { lane: lane({ style: { ...style, visible: false } }), durationSec: 20, width: 800 })));
    expect(el.textContent).toContain("Camera · hidden");
  });

  test("keeps unclamped viewport-relative geometry and moves visibly during sync drag when zoomed", () => {
    const model = lane({ track: { ...camera, offsetSec: 0, durationSec: 20 } });
    // Zoomed into [5, 10] (5 s visible out of 20 s): span runs -100% to +300% (right: -200%).
    const el = mount(
      createElement(CameraLane, {
        lane: model,
        durationSec: 20,
        width: 800,
        viewStartSec: 5,
        viewEndSec: 10
      })
    );
    const span = el.querySelector<HTMLElement>("[data-testid=video-timeline-camera-span]")!;
    expect(span.style.left).toBe("-100%");
    expect(span.style.right).toBe("-200%");

    // Drag right by 80 px (= +0.5 s at 160 px/s): span shifts right while ghost stays anchored.
    pointer(span, "pointerdown", 300, 10);
    pointer(span, "pointermove", 380, 10);
    expect(span.style.left).toBe("-90%");
    expect(span.style.right).toBe("-210%");
    const ghost = el.querySelector<HTMLElement>(".vtl__camera-ghost")!;
    expect(ghost.style.left).toBe("-100%");
    expect(ghost.style.right).toBe("-200%");
    const tip = el.querySelector<HTMLElement>(".vtl__camera-tip")!;
    expect(tip.style.left).toBe("50%");
    pointer(span, "pointerup", 380, 10);
    expect(model.onSyncChange).toHaveBeenCalledWith(0.5);
  });
});

describe("ScenePresenterField", () => {
  test("inherits the recording's presenter until edited, then can go back", () => {
    const onChange = vi.fn();
    const el = mount(
      createElement(ScenePresenterField, { capture, sceneAvatar: undefined, canvas: { width: 1920, height: 1080 }, onChange })
    );
    expect(el.querySelector(".pres-badge")?.textContent).toBe("Recording’s");
    expect(el.querySelector("[data-testid=scene-presenter-inherit]")).toBeNull();
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="Circle"]')!.click());
    const own = onChange.mock.calls[0]![0] as AvatarStyle;
    expect(presenterLook(own)).toBe("circle");
    act(() =>
      root!.render(
        createElement(ScenePresenterField, { capture, sceneAvatar: own, canvas: { width: 1920, height: 1080 }, onChange })
      )
    );
    expect(el.querySelector(".pres-badge")?.textContent).toBe("This scene");
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=scene-presenter-inherit]")!.click());
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});

describe("a presenter per piece", () => {
  // Two kept pieces: 0–4 s and 4–10 s (a split at 4).
  const segments = [
    { start: 0, end: 4 },
    { start: 4, end: 10 }
  ];
  const own = { ...defaultPresenterStyle(geometry), x: 0.05 };
  const withSpans = (spans: unknown[]) =>
    ({ ...capture, video: { ...capture.video, durationSec: 10, avatarSpans: spans } }) as unknown as CaptureRecord;

  function harness(record: CaptureRecord, at: number, history?: EditHistory) {
    const playhead = createPlayheadSource(at);
    const timeline = {
      segments,
      durationSec: 10,
      subscribe: playhead.subscribe,
      now: playhead.get,
      ...(history ? { history } : {})
    };
    const state: { current: PresenterState | null } = { current: null };
    function Probe({ r }: { r: CaptureRecord }): null {
      state.current = usePresenter(r, timeline);
      return null;
    }
    mount(createElement(Probe, { r: record }));
    return { state, playhead };
  }
  const sent = () => bridge.dispatch.mock.calls.at(-1)?.[1] as { avatar?: AvatarStyle; spans?: Array<{ start: number; end: number; avatar: AvatarStyle }> };

  beforeEach(() => {
    bridge.dispatch.mockReset();
    bridge.dispatch.mockResolvedValue({ ok: true, value: { saved: true } });
  });

  test("an edit lands on the piece under the playhead, not the recording", async () => {
    const { state } = harness(withSpans([]), 6);
    expect(state.current!.editing.tag).toBe("Presenter · this piece");
    await act(async () => {
      state.current!.act({ type: "place", anchor: { h: "left", v: "top" } });
    });
    const req = sent();
    expect(req.avatar).toBeUndefined();
    expect(req.spans).toHaveLength(1);
    expect([req.spans![0]!.start, req.spans![0]!.end]).toEqual([4, 10]);
    expect(req.spans![0]!.avatar.x).toBeLessThan(0.1);
  });

  test("the presenter changes as the playhead crosses into a piece with its own", async () => {
    const { state, playhead } = harness(withSpans([{ start: 4, end: 10, avatar: own }]), 1);
    expect(state.current!.style.x).toBeGreaterThan(0.5);
    expect(state.current!.editing.inheritable).toBe(false);
    act(() => playhead.set(5));
    expect(state.current!.style.x).toBe(0.05);
    expect(state.current!.editing.inheritable).toBe(true);
    // "Use the recording's presenter here" gives the piece back.
    await act(async () => {
      state.current!.act({ type: "inherit" });
    });
    expect(sent().spans).toEqual([]);
  });

  test("All changes the recording's presenter and every piece's", () => {
    const { state } = harness(withSpans([{ start: 4, end: 10, avatar: own }]), 1);
    act(() => state.current!.editing.scope!.onChange("all"));
    expect(state.current!.editing.tag).toBe("Presenter · all pieces");
    act(() => state.current!.act({ type: "mirror" }));
    const req = sent();
    expect(req.avatar?.mirror).toBe(true);
    expect(req.spans![0]!.avatar.mirror).toBe(true);
    // Each keeps its own place.
    expect(req.spans![0]!.avatar.x).toBe(0.05);
  });

  test("a drag in All moves only what was dragged", () => {
    const { state } = harness(withSpans([{ start: 4, end: 10, avatar: own }]), 1);
    act(() => state.current!.editing.scope!.onChange("all"));
    const shown = state.current!.style;
    act(() => state.current!.editing.onChange({ ...shown, width: 0.3 }));
    const req = sent();
    expect(req.avatar?.width).toBe(0.3);
    expect(req.spans![0]!.avatar).toMatchObject({ width: 0.3, x: 0.05 });
  });

  test("⌘Z puts a piece's presenter back, and ⇧⌘Z brings the change again", async () => {
    const history = new EditHistory();
    const { state } = harness(withSpans([]), 6, history);
    expect(history.canUndo()).toBe(false);
    await act(async () => {
      state.current!.act({ type: "mirror" });
    });
    expect(sent().spans![0]!.avatar.mirror).toBe(true);
    expect(history.canUndo()).toBe(true);

    await act(async () => {
      history.undo();
    });
    // The whole presenter goes back: no piece of its own any more.
    expect(sent().spans).toEqual([]);
    expect(sent().avatar?.mirror).toBe(false);
    expect(history.canRedo()).toBe(true);

    await act(async () => {
      history.redo();
    });
    expect(sent().spans).toHaveLength(1);
    expect(sent().spans![0]!.avatar.mirror).toBe(true);
    expect(history.canRedo()).toBe(false);
  });

  test("a refused save leaves nothing to undo", async () => {
    const history = new EditHistory();
    const { state } = harness(withSpans([]), 6, history);
    bridge.dispatch.mockResolvedValueOnce({ ok: false, error: { kind: "validation", code: "x", message: "Refused" } });
    act(() => state.current!.act({ type: "mirror" }));
    expect(history.canUndo()).toBe(true);
    await act(async () => {});
    expect(state.current!.error).toBe("Refused");
    expect(state.current!.style.mirror).toBe(false);
    expect(history.canUndo()).toBe(false);
  });

  test("a refused undo keeps its step, so ⌘Z can try it again", async () => {
    const history = new EditHistory();
    const { state } = harness(withSpans([]), 6, history);
    act(() => state.current!.act({ type: "mirror" }));
    await act(async () => {});
    bridge.dispatch.mockRejectedValueOnce(new Error("Gone"));
    act(() => history.undo());
    expect(history.canRedo()).toBe(true);
    await act(async () => {});
    expect(state.current!.error).toBe("Gone");
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
    act(() => history.undo());
    await act(async () => {});
    expect(sent().spans).toEqual([]);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
  });

  test("one piece and no spans: no scope, edits change the recording's presenter", () => {
    const playhead = createPlayheadSource(1);
    const state: { current: PresenterState | null } = { current: null };
    function Probe(): null {
      state.current = usePresenter(withSpans([]), {
        segments: [{ start: 0, end: 10 }],
        durationSec: 10,
        subscribe: playhead.subscribe,
        now: playhead.get
      });
      return null;
    }
    mount(createElement(Probe));
    expect(state.current!.editing.scope).toBeUndefined();
    act(() => state.current!.act({ type: "mirror" }));
    expect(sent().avatar?.mirror).toBe(true);
    expect(sent().spans).toBeUndefined();
  });
});

describe("toolbar scope and edge", () => {
  test("shows This piece / All once there are pieces, and Edge for a cut-out only", () => {
    const onAction = vi.fn();
    const onScope = vi.fn();
    const style = defaultPresenterStyle(geometry);
    const el = mount(
      createElement(PresenterToolbar, {
        style,
        geometry,
        menuSide: "down",
        onAction,
        scope: { value: "piece", onChange: onScope }
      })
    );
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-scope-all]")!.click());
    expect(onScope).toHaveBeenCalledWith("all");
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-edge]")!.click());
    const range = el.querySelector<HTMLInputElement>("[data-testid=presenter-edge-range]")!;
    expect(document.activeElement).toBe(range);
    expect(range.value).toBe("50");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(range, "90");
      range.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ type: "edge", edge: 0.9 });

    act(() => root!.render(createElement(PresenterToolbar, { style: { ...style, background: "original" }, geometry, menuSide: "down", onAction })));
    expect(el.querySelector("[data-testid=presenter-edge]")).toBeNull();
    expect(el.querySelector("[data-testid=presenter-scope]")).toBeNull();
  });
});

describe("the presenter on the reel stage", () => {
  function stage(over: { avatar?: AvatarStyle; selected?: boolean; onChange?: (a: AvatarStyle | null) => void; onSelect?: (s: boolean) => void; editable?: boolean }) {
    return createElement(StageLayer, {
      role: "outgoing",
      captureId: capture.id,
      capture,
      avatar: over.avatar,
      kenBurns: null,
      kenBurnsDurationSec: 1,
      kenBurnsElapsedSec: 0,
      blend: null,
      playing: false,
      dataBeat: "b1",
      testId: "stage",
      presenterEdit:
        over.editable === false
          ? undefined
          : {
              selected: over.selected ?? false,
              onSelect: over.onSelect ?? (() => undefined),
              onChange: over.onChange ?? (() => undefined)
            }
    });
  }

  test("pressing it selects it; an edit writes the scene's own presenter", () => {
    const onSelect = vi.fn();
    const onChange = vi.fn();
    const el = mount(stage({ onSelect, onChange }));
    const obj = el.querySelector("[data-testid=presenter-object]")!;
    pointer(obj, "pointerdown", 700, 450);
    pointer(obj, "pointerup", 700, 450);
    expect(onSelect).toHaveBeenCalledWith(true);

    act(() => root!.render(stage({ selected: true, onChange })));
    expect(el.querySelector(".pres-sel__tag")?.textContent).toBe("Presenter · this scene");
    act(() => el.querySelector<HTMLButtonElement>("[data-testid=presenter-mirror]")!.click());
    const written = onChange.mock.calls.at(-1)?.[0] as AvatarStyle;
    expect(written.mirror).toBe(!defaultPresenterStyle({ cameraAspect: 16 / 9, canvasAspect: 16 / 9 }).mirror);
  });

  test("a scene with its own presenter can give it back to the recording", () => {
    const onChange = vi.fn();
    const own = { ...defaultPresenterStyle({ cameraAspect: 16 / 9, canvasAspect: 16 / 9 }), x: 0.05 };
    const el = mount(stage({ avatar: own, selected: true, onChange }));
    const more = el.querySelector<HTMLButtonElement>("[data-testid=presenter-more]")!;
    act(() => more.click());
    const back = [...el.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) =>
      item.textContent?.includes("Use the recording’s presenter in this scene")
    );
    expect(back).toBeDefined();
    act(() => back!.click());
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  test("while playing (no edit handle) it is only shown", () => {
    const el = mount(stage({ editable: false }));
    const obj = el.querySelector("[data-testid=presenter-object]");
    if (obj !== null) pointer(obj, "pointerdown", 700, 450);
    expect(el.querySelector("[data-testid=presenter-toolbar]")).toBeNull();
  });
});
