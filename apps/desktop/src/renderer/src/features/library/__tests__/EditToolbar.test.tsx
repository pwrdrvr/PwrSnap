// Behavior tests for the v2-refresh of Library's EditToolbar. Verifies
// that the chromeless inline editor (Library Focus / Reel) wires up
// useEditorToolState the same way the standalone Editor window does
// — the same seven tools, the same state hook:
//
//   • All 7 tool buttons render (pointer / arrow / rect / highlight /
//     blur / text / crop).
//   • Click a tool → hook activates that tool, parent's `onChange`
//     fires with the same id (controlled-prop contract preserved).
//   • Place an arrow → broadcast handler calls
//     `useEditorToolState.onAnnotationPlaced`, which ends ⌥-click
//     single-shot mode (and only that).
//   • The tool bag: nine slots, click arms, ⇧-click pastes onto the
//     selection, and the docked property bar follows the selection or
//     the armed tool.
//
// Test harness mirrors `useEditorToolState.test.ts` + `DetailRail.test.tsx`:
// plain React `createRoot` + `act` so we don't pull
// @testing-library/react for one suite. dispatch / subscribe /
// useSettings are vi.mock'd so the toolbar runs without IPC.

import {
  act,
  createElement,
  useState,
  type ReactElement
} from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from "vitest";
import type {
  BundleLayerNode,
  OverlayRow,
  Settings
} from "@pwrsnap/shared";
import type { LayersPanelApi } from "../../editor/Editor";

// ---- Mocks (module boundary) ---------------------------------------

const dispatchMock = vi.fn();
let subscribeHandlers: Array<(payload: unknown) => void> = [];
const subscribeMock = vi.fn(
  (_channel: string, handler: (payload: unknown) => void) => {
    subscribeHandlers.push(handler);
    return () => {
      subscribeHandlers = subscribeHandlers.filter((h) => h !== handler);
    };
  }
);

vi.mock("../../../lib/pwrsnap", () => ({
  dispatch: (...args: unknown[]) => dispatchMock(...args),
  subscribe: (...args: unknown[]) =>
    subscribeMock(
      args[0] as string,
      args[1] as (payload: unknown) => void
    )
}));

const useSettingsMock = vi.fn();
vi.mock("../../settings/useSettings", () => ({
  useSettings: () => useSettingsMock()
}));

import { EditToolbar } from "../EditToolbar";
import {
  dockZoneAt,
  primeEditToolbarDock,
  resetEditToolbarDockForTests
} from "../useEditToolbarDock";
import type { Tool } from "../../editor/editor-tools";
import { useEditorToolState } from "../../editor/useEditorToolState";
import { DRAW_MODE_TIP } from "../../editor/draw-mode-preview";
import { renderTipPreview } from "../../../lib/tip-previews";
import { EVENT_CHANNELS, defaultEditorToolBag } from "@pwrsnap/shared";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  // jsdom doesn't implement these — the ToolStylePopover uses
  // dialog.showModal + ResizeObserver indirectly. Light stubs keep the
  // module load + initial render from throwing.
  const proto = (globalThis as unknown as { HTMLDialogElement?: { prototype: HTMLDialogElement } })
    .HTMLDialogElement?.prototype;
  if (proto !== undefined) {
    if (typeof (proto as unknown as { showModal?: unknown }).showModal !== "function") {
      (proto as unknown as { showModal: () => void }).showModal = function () {
        (this as HTMLDialogElement).setAttribute("open", "");
      };
    }
  }
  if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver !== "function") {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {
        /* no-op */
      }
      unobserve(): void {
        /* no-op */
      }
      disconnect(): void {
        /* no-op */
      }
    };
  }
});

// ---- Fixtures ------------------------------------------------------

function makeSettings(): Settings {
  return {
    schemaVersion: 1,
    codex: { mode: "auto", pinnedPath: "", profile: "", captionModel: "gpt-5.4-mini" },
    ai: { enabled: false, consentAcceptedAt: null, budgetSafetyDisabledAt: null, enrichmentRateLimit: null, autoAcceptSuggestions: false, chat: { userGuidance: "", sensitiveDataPatterns: [], defaultRedactionStyle: "blackout", firstLaunchBannerDismissed: false }, defaults: { libraryChat: {}, sizzleChat: {}, enrichment: {} }, acp: { enabledAgentIds: [] } },
    hotkeys: {
      quickCapture: "CommandOrControl+Shift+C",
      region: "",
      window: "",
      fullScreen: "",
      allScreens: "",
      timed: "",
      videoCapture: "CommandOrControl+Alt+C",
      reshowFloatOver: "CommandOrControl+Alt+Shift+F",
      openLibrary: ""
    },
    general: {
    developerMode: false,
    hotCpuProfilingEnabled: false,
    hotCpuProfilingStartDelayMs: 0,
    hotCpuProfilingTriggerMode: "sustained",
    hotCpuProfilingSlowburnThresholdPercent: 15,
    hotCpuProfilingCaptureHeapSnapshot: false,
    hotCpuProfilingHeapSnapshotLimit: 2,
    launchAtLogin: false
  },
    experimental: { processSplit: true, dpiAwareExport: false, allowRetinaExport: true },
    appearance: { theme: "system" },
    updates: { channel: "latest", train: "stable", selectionSource: "inferred" },
    storage: { filenameTimestampZone: "local", capturesLocation: "documents" },
    recording: {
      quickCaptureAction: "ask",
      selectorHud: "shutter",
      includeSystemAudio: false,
      includeMicrophone: false,
      mp4IncludeMicrophone: true,
      mp4IncludeSystemAudio: true,
      videoCaptureCursor: true,
      showRegionFrame: true,
      showRecentCaptureSidebar: true,
      microphoneDevice: null,
      cameraDevice: null,
      burstFps: 10,
      burstLimitSeconds: 0,
      imageCaptureCursor: true,
      lastRoutedPermissionFingerprint: "",
      screenCapturePrompted: false
    },
    editor: {
      toolStyles: {
        arrow: {
          color: "accent",
          thickness: "auto",
          endStyle: "filled-triangle",
          stemStyle: "solid",
          doubleEnded: false,
          outline: "auto"
        },
        text: { color: "accent", fontSize: "auto", weight: "regular", outline: "auto" },
        shape: { color: "accent", thickness: "auto", filled: false, shape: "rect", skewDeg: 15, strokeStyle: "solid", outline: "auto" },
        blur: { mode: "gaussian", radius: { mode: "auto" } },
        highlight: { color: "yellow", opacity: 0.3, blend: "multiply" },
        draw: { mode: "pen", color: "accent", thickness: "auto" }
      },
      toolBag: defaultEditorToolBag(),
      coachmarks: { stoplightSeen: true },
      sidebar: { pinned: false, lastSelectedPanel: "toolConfig" }
    },
    library: { detailRail: { pinned: true, lastSelectedTab: "info" }, gridCopyPalette: { anchor: "follow" }, confirmBeforeTrash: true, gridZoom: 180, duplicateWithEdits: { image: true, video: true }, editToolbarDock: "float" },
  localAgents: { enabled: false, grants: [], roles: [], audit: [], retainedOAuthClients: [] }
  };
}

function installSettingsMock(settings: Settings | null): void {
  useSettingsMock.mockReturnValue({
    settings,
    secrets: null,
    loading: settings === null,
    error: null,
    patch: vi.fn(),
    refreshCodex: vi.fn(),
    testCodex: vi.fn(),
    replaceSecret: vi.fn(),
    clearSecret: vi.fn()
  });
}

function makeArrowRow(
  id: string,
  fromXY: { x: number; y: number },
  toXY: { x: number; y: number } = { x: 0.5, y: 0.5 }
): OverlayRow {
  return {
    id,
    capture_id: "cap-1",
    data: {
      kind: "arrow",
      from: fromXY,
      to: toXY,
      color: "auto"
    },
    schema_version: 1,
    created_at: new Date().toISOString(),
    applied_at: null,
    rejected_at: null,
    superseded_by: null,
    ai_run_id: null,
    source: "user",
    z_index: 0
  };
}

/** Wrap an OverlayRow into a vector BundleLayerNode. EditToolbar reads
 *  the layer tree (v2) via useCaptureModel and projects vector layers
 *  back to OverlayRow shape for placement detection — this is the
 *  inverse, so tests can keep authoring overlay rows. */
function rowToVectorLayer(row: OverlayRow): BundleLayerNode {
  return {
    id: row.id,
    parent_id: "ly_root",
    kind: "vector",
    shape: row.data,
    name: "Arrow",
    visible: true,
    locked: false,
    opacity: 1,
    blend_mode: "normal",
    transform: [1, 0, 0, 1, 0, 0],
    z_index: row.z_index,
    source: row.source,
    ai_run_id: row.ai_run_id,
    applied_at: row.applied_at,
    rejected_at: row.rejected_at,
    superseded_by: row.superseded_by,
    created_at: row.created_at
  };
}

/** The two structural layers every v2 capture carries — a root group
 *  and the source raster under it. Neither is a placement candidate,
 *  but a realistic `layers:list` response includes both. */
function makeBaseLayers(): BundleLayerNode[] {
  const common = {
    visible: true,
    locked: false,
    opacity: 1,
    blend_mode: "normal" as const,
    z_index: 0,
    source: "user" as const,
    ai_run_id: null,
    applied_at: null,
    rejected_at: null,
    superseded_by: null,
    created_at: "2026-05-23T12:00:00.000Z"
  };
  return [
    {
      ...common,
      id: "ly_root",
      parent_id: null,
      name: "Root",
      transform: [1, 0, 0, 1, 0, 0],
      kind: "group",
      collapsed: false
    },
    {
      ...common,
      id: "ly_raster",
      parent_id: "ly_root",
      name: "Source",
      transform: [1, 0, 0, 1, 0, 0],
      kind: "raster",
      source_ref: { kind: "embedded", sha256: "a".repeat(64) },
      natural_width_px: 800,
      natural_height_px: 600
    }
  ];
}

// ---- Render harness -------------------------------------------------

let root: Root | null = null;
let host: HTMLDivElement | null = null;

interface HarnessProps {
  initialTool?: Tool;
  captureId?: string;
  /** Hook back into the parent's setTool so a test can observe
   *  controlled-prop transitions. */
  onToolChange?: (next: Tool) => void;
  selectedLayerIds?: readonly string[];
  layersApi?: LayersPanelApi | null;
}

function Harness(props: HarnessProps): ReactElement {
  const [tool, setTool] = useState<Tool>(props.initialTool ?? "pointer");
  return createElement(EditToolbar, {
    tool,
    onChange: (next: Tool) => {
      setTool(next);
      props.onToolChange?.(next);
    },
    captureId: props.captureId ?? "cap-1",
    sourceWidth: 800,
    sourceHeight: 600,
    blurStyle: "gaussian",
    onBlurStyleChange: () => undefined,
    ...(props.selectedLayerIds !== undefined ? { selectedLayerIds: props.selectedLayerIds } : {}),
    ...(props.layersApi !== undefined ? { layersApi: props.layersApi } : {})
  });
}

function makeLayersApi(): LayersPanelApi {
  return {
    selectLayers: vi.fn(),
    clearSelection: vi.fn(),
    setLayerVisibility: vi.fn(async () => undefined),
    deleteLayer: vi.fn(async () => undefined),
    moveLayerToIndex: vi.fn(async () => undefined),
    uncrop: vi.fn(async () => undefined),
    resetRasterTransform: vi.fn(async () => undefined),
    updateLayerStyle: vi.fn(),
    applyBagSlot: vi.fn(),
    addArrowLabel: vi.fn(() => true)
  };
}

/** A hollow red rectangle, stored the way the editor writes one. */
function makeShapeRow(id: string): OverlayRow {
  return {
    ...makeArrowRow(id, { x: 0.1, y: 0.1 }),
    data: {
      kind: "shape",
      shape: "rect",
      rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
      color: "#ff5f57",
      filled: false,
      thickness: "small",
      outline: "white"
    }
  };
}

function propertyBar(): HTMLElement | null {
  return host?.querySelector<HTMLElement>('[data-testid="edit-property-bar"]') ?? null;
}

async function render(node: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  // Inject a stub `.editor-canvas` element so CropTool's canvas-rect
  // resolution finds a target. The chromeless Editor renders this in
  // production; the test harness omits the Editor entirely so we stub
  // it.
  const stubCanvas = document.createElement("div");
  stubCanvas.className = "editor-canvas";
  // jsdom's gBCR returns all zeros by default — replace with a
  // realistic non-zero rect.
  stubCanvas.getBoundingClientRect = () =>
    ({
      x: 40,
      y: 80,
      left: 40,
      top: 80,
      right: 840,
      bottom: 680,
      width: 800,
      height: 600,
      toJSON() {
        return this;
      }
    }) as DOMRect;
  document.body.appendChild(stubCanvas);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  // Drain microtasks for the initial library:byId + overlays:list
  // dispatch chain (useCaptureModel runs them sequentially before
  // resolving out of `kind: "loading"`).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findToolButton(id: Tool): HTMLButtonElement {
  // All tool buttons (blur included, post-BlurMenu-fold) carry a
  // `data-tool="<id>"` attribute. The bespoke `.ed-blur-btn`
  // selector that used to back blur is no longer needed.
  const el = host?.querySelector<HTMLButtonElement>(
    `button[data-tool="${id}"]`
  );
  if (el !== null && el !== undefined) return el;
  throw new Error(`tool button not found: ${id}`);
}

async function fireClick(
  el: HTMLElement,
  init: { altKey?: boolean } = {}
): Promise<void> {
  await act(async () => {
    el.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        altKey: init.altKey === true
      })
    );
  });
}

/** CaptureRecord stub used by both initial-load and broadcast refetch
 *  paths. Tests don't care about the record fields beyond what
 *  useCaptureModel + the renderer touch — bundle_format_version
 *  matters most (must be 2 so the model resolves the v2 layer tree). */
function makeStubRecord() {
  return {
    id: "cap-1",
    kind: "image" as const,
    captured_at: "2026-05-23T12:00:00.000Z",
    legacy_src_path: null,
    bundle_path: "/tmp/cap-1.pwrsnap",
    flat_png_path: null,
    bundle_modified_at: "2026-05-23T12:00:00.000Z",
    bundle_format_version: 2,
    bundle_edits_version: 0,
    width_px: 800,
    height_px: 600,
    device_pixel_ratio: 2,
    byte_size: 0,
    sha256: "0".repeat(64),
    source_app_bundle_id: null,
    source_app_name: null,
    edits_version: 0,
    deleted_at: null
  };
}

async function fireBroadcast(
  rows: OverlayRow[],
  baseLayers: BundleLayerNode[] = []
): Promise<void> {
  // Configure the mock so the subscribe handler's awaited library:byId
  // + layers:list refetch returns fresh data. useCaptureModel's
  // events:overlays:changed handler does ONE library:byId + ONE
  // layers:list per broadcast, so both verbs need to resolve. The
  // authored OverlayRows are wrapped as vector layers; EditToolbar
  // projects them back to OverlayRow shape for placement detection.
  const layers = [...baseLayers, ...rows.map(rowToVectorLayer)];
  dispatchMock.mockImplementation(async (name: string) => {
    if (name === "library:byId") {
      return { ok: true, value: makeStubRecord() };
    }
    if (name === "layers:list") return { ok: true, value: layers };
    return { ok: true, value: undefined };
  });
  await act(async () => {
    for (const h of subscribeHandlers) {
      h({ captureId: "cap-1" });
    }
  });
  // Drain the microtasks that the listener kicks off (the inner
  // async iife awaits dispatch + setState). One extra tick for the
  // library:byId + overlays:list chain useCaptureModel runs.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  dispatchMock.mockReset();
  // Default dispatch: library:byId returns a v2 capture; layers:list
  // returns empty; settings:write OK. EditToolbar reads through
  // useCaptureModel which dispatches library:byId before layers:list,
  // so both verbs must respond for the model to resolve out of
  // `kind: "loading"`.
  dispatchMock.mockImplementation(async (name: string) => {
    if (name === "library:byId") {
      return { ok: true, value: makeStubRecord() };
    }
    if (name === "layers:list") return { ok: true, value: [] };
    return { ok: true, value: undefined };
  });
  subscribeMock.mockClear();
  subscribeHandlers = [];
  useSettingsMock.mockReset();
  installSettingsMock(makeSettings());
  resetEditToolbarDockForTests();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  if (host !== null) {
    document.body.removeChild(host);
    host = null;
  }
  // Remove any stub canvases injected by render().
  document.querySelectorAll(".editor-canvas").forEach((el) => el.remove());
  root = null;
  vi.useRealTimers();
});

// ---- Tests ----------------------------------------------------------

describe("EditToolbar (Library Focus, v2 refresh)", () => {
  test("1. renders all 8 tool buttons (pointer/arrow/rect/draw/highlight/blur/text/crop)", async () => {
    await render(createElement(Harness));

    // Post-BlurMenu-fold: all 8 tool buttons carry the same
    // `data-tool` attribute. Earlier shape rendered blur through a
    // bespoke <BlurMenu>; we now use the unified ToolButton + caret
    // pattern for every styled tool.
    const dataTooled = host?.querySelectorAll("button[data-tool]");
    expect(dataTooled?.length).toBe(8);
    for (const id of [
      "pointer",
      "arrow",
      "shape",
      "draw",
      "highlight",
      "blur",
      "text",
      "crop"
    ] as const) {
      expect(findToolButton(id)).toBeTruthy();
    }
  });

  test("2. click arrow → activeTool = arrow, parent onChange fires with 'arrow'", async () => {
    const onToolChange = vi.fn<(t: Tool) => void>();
    await render(createElement(Harness, { onToolChange }));

    await fireClick(findToolButton("arrow"));

    // The arrow button reads is-active.
    expect(findToolButton("arrow").className).toContain("is-active");
    // Parent observed the controlled-prop change.
    expect(onToolChange).toHaveBeenCalledWith("arrow");
  });

  test("3. renders the nine bag slots; clicking slot 2 arms its tool and the property bar names it", async () => {
    const onToolChange = vi.fn<(t: Tool) => void>();
    await render(createElement(Harness, { onToolChange }));

    const slots = host?.querySelectorAll('[data-testid^="bag-slot-"]');
    expect(slots?.length).toBe(9);
    // Pointer + nothing selected: no property bar.
    expect(propertyBar()).toBeNull();

    const slot2 = host?.querySelector<HTMLButtonElement>('[data-testid="bag-slot-2"]');
    expect(slot2?.getAttribute("aria-label")).toBe("Green arrow, slot 2");
    await fireClick(slot2 as HTMLButtonElement);

    expect(onToolChange).toHaveBeenCalledWith("arrow");
    expect(slot2?.getAttribute("aria-pressed")).toBe("true");
    // The family button steps back while a slot is the thing armed.
    expect(findToolButton("arrow").className).not.toContain("is-active");
    expect(propertyBar()?.getAttribute("data-target")).toBe("tool");
    expect(propertyBar()?.textContent).toContain("Slot 2");
    // The green swatch is the one checked.
    const green = propertyBar()?.querySelector('[role="radio"][aria-label="Green"]');
    expect(green?.getAttribute("aria-checked")).toBe("true");
  });

  test("4. editing an armed slot's style offers 'Update slot N', which writes the whole bag", async () => {
    await render(createElement(Harness));
    await fireClick(host?.querySelector('[data-testid="bag-slot-1"]') as HTMLButtonElement);
    expect(host?.querySelector('[data-testid="property-bar-update-slot"]')).toBeNull();

    await fireClick(
      propertyBar()?.querySelector('[role="radio"][aria-label="Blue"]') as HTMLButtonElement
    );
    expect(propertyBar()?.textContent).toContain("Slot 1 · edited");
    const update = host?.querySelector<HTMLButtonElement>(
      '[data-testid="property-bar-update-slot"]'
    );
    expect(update?.textContent).toBe("Update slot 1");

    dispatchMock.mockClear();
    await fireClick(update as HTMLButtonElement);
    const bagWrite = dispatchMock.mock.calls.find(
      ([name, req]) =>
        name === "settings:write" &&
        (req as { editor?: { toolBag?: unknown } }).editor?.toolBag !== undefined
    );
    const slots = (bagWrite![1] as { editor: { toolBag: { slots: unknown[] } } }).editor
      .toolBag.slots;
    expect(slots).toHaveLength(9);
    expect(slots[0]).toMatchObject({ tool: "arrow", style: { color: "blue" } });
    // The rest of the bag rides along untouched.
    expect(slots[1]).toMatchObject({ tool: "arrow", style: { color: "green" } });
  });

  test("4b. one selected layer: the property bar edits THAT layer, and ⇧-click pastes a slot onto it", async () => {
    const shape = makeShapeRow("ov-box");
    dispatchMock.mockImplementation(async (name: string) => {
      if (name === "library:byId") return { ok: true, value: makeStubRecord() };
      if (name === "layers:list") {
        return { ok: true, value: [...makeBaseLayers(), rowToVectorLayer(shape)] };
      }
      return { ok: true, value: undefined };
    });
    const api = makeLayersApi();
    await render(
      createElement(Harness, {
        initialTool: "shape",
        selectedLayerIds: ["ov-box"],
        layersApi: api
      })
    );

    expect(propertyBar()?.getAttribute("data-target")).toBe("layer");
    expect(propertyBar()?.textContent).toContain("Selected · Rectangle");
    await fireClick(
      propertyBar()?.querySelector('[role="radio"][aria-label="Green"]') as HTMLButtonElement
    );
    expect(api.updateLayerStyle).toHaveBeenCalledWith("ov-box", "color", "green");

    // ⇧-click slot 4 (the yellow range) hands the slot and the
    // selection to the editor's paste — the same one ⇧4 runs. Which
    // fields a box takes from it is slotFieldsForLayer's job (pinned in
    // tool-bag.test.ts).
    await act(async () => {
      host
        ?.querySelector('[data-testid="bag-slot-4"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(api.applyBagSlot).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "arrow",
        style: expect.objectContaining({ color: "yellow", endStyle: "bar", doubleEnded: true })
      }),
      ["ov-box"]
    );
    // A paste is not an arm.
    expect(api.clearSelection).not.toHaveBeenCalled();
  });

  test("4c. clicking (not ⇧-clicking) a slot with a selection arms it and lets go of the selection", async () => {
    const api = makeLayersApi();
    await render(
      createElement(Harness, { selectedLayerIds: ["ov-gone"], layersApi: api })
    );
    await fireClick(host?.querySelector('[data-testid="bag-slot-3"]') as HTMLButtonElement);
    expect(api.clearSelection).toHaveBeenCalledTimes(1);
    expect(api.applyBagSlot).not.toHaveBeenCalled();
  });

  test("4c'. picking a drawing tool lets go of the selection; the pointer keeps it", async () => {
    const api = makeLayersApi();
    await render(createElement(Harness, { selectedLayerIds: ["ov-gone"], layersApi: api }));
    await fireClick(host?.querySelector('button[data-tool="pointer"]') as HTMLButtonElement);
    expect(api.clearSelection).not.toHaveBeenCalled();
    await fireClick(host?.querySelector('button[data-tool="draw"]') as HTMLButtonElement);
    expect(api.clearSelection).toHaveBeenCalledTimes(1);
  });

  test("4c''. the Draw button's tooltip paints the working Draw style, and follows the bar", async () => {
    await render(createElement(Harness, {}));
    const draw = host?.querySelector('button[data-tool="draw"]') as HTMLButtonElement;
    expect(draw.getAttribute("data-tip-preview")).toBe(DRAW_MODE_TIP);
    expect(draw.getAttribute("data-draw-mode")).toBe("pen");
    expect(draw.getAttribute("data-tip-detail")).toMatch(/^Pen: /);
    expect(renderTipPreview(DRAW_MODE_TIP, draw)).not.toBeNull();
    // Only Draw gets a picture.
    const arrow = host?.querySelector('button[data-tool="arrow"]') as HTMLButtonElement;
    expect(arrow.hasAttribute("data-tip-preview")).toBe(false);
    // Switch the working mode in the bar; the button's tooltip follows.
    await fireClick(draw);
    await fireClick(host?.querySelector('[data-testid="draw-mode-marker"]') as HTMLButtonElement);
    expect(draw.getAttribute("data-draw-mode")).toBe("marker");
    expect(draw.getAttribute("data-tip-detail")).toMatch(/^Marker: /);
  });

  test("4d. a selected arrow offers Add label, and the button hands that arrow to the editor", async () => {
    const arrow = makeArrowRow("ov-arrow", { x: 0.2, y: 0.3 });
    dispatchMock.mockImplementation(async (name: string) => {
      if (name === "library:byId") return { ok: true, value: makeStubRecord() };
      if (name === "layers:list") {
        return { ok: true, value: [...makeBaseLayers(), rowToVectorLayer(arrow)] };
      }
      return { ok: true, value: undefined };
    });
    const api = makeLayersApi();
    await render(
      createElement(Harness, {
        initialTool: "arrow",
        selectedLayerIds: ["ov-arrow"],
        layersApi: api
      })
    );
    const button = propertyBar()?.querySelector<HTMLButtonElement>(
      '[data-testid="property-bar-add-label"]'
    );
    expect(button?.textContent).toBe("Add label");
    await fireClick(button as HTMLButtonElement);
    expect(api.addArrowLabel).toHaveBeenCalledWith("ov-arrow");
    // Labelling is not a restyle: the arrow keeps its selection.
    expect(api.clearSelection).not.toHaveBeenCalled();
  });

  test("4e. no Add label for a selected non-arrow", async () => {
    const shape = makeShapeRow("ov-box");
    dispatchMock.mockImplementation(async (name: string) => {
      if (name === "library:byId") return { ok: true, value: makeStubRecord() };
      if (name === "layers:list") {
        return { ok: true, value: [...makeBaseLayers(), rowToVectorLayer(shape)] };
      }
      return { ok: true, value: undefined };
    });
    await render(
      createElement(Harness, {
        initialTool: "arrow",
        selectedLayerIds: ["ov-box"],
        layersApi: makeLayersApi()
      })
    );
    expect(propertyBar()?.getAttribute("data-target")).toBe("layer");
    expect(host?.querySelector('[data-testid="property-bar-add-label"]')).toBeNull();
  });

  test("7. opening a capture that already has a user arrow does NOT end ⌥ single-shot; a later placement still does", async () => {
    // Regression: the placement effect seeded its "already seen" set on
    // its FIRST run for a captureId. useCaptureModel starts in
    // `loading` (library:byId + layers:list are async IPC), so that
    // seed was the empty set, and the moment the model resolved every
    // existing user row diffed as a fresh placement — which used to pop
    // "+ Add label" on a capture nobody had touched, and would now end a
    // single-shot the user had not used yet.
    const existing: OverlayRow = {
      ...makeArrowRow("ov-existing", { x: 0.2, y: 0.3 }),
      created_at: "2026-05-23T12:00:00.000Z"
    };
    let resolveLayers: (value: unknown) => void = () => undefined;
    dispatchMock.mockImplementation((name: string) => {
      if (name === "library:byId") {
        return Promise.resolve({ ok: true, value: makeStubRecord() });
      }
      if (name === "layers:list") {
        return new Promise((resolve) => {
          resolveLayers = resolve;
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await render(createElement(Harness));
    await fireClick(findToolButton("arrow"), { altKey: true });
    // Mid-load: layers:list is in flight and the placement effect has
    // already run against the empty loading model.
    expect(dispatchMock).toHaveBeenCalledWith("layers:list", {
      captureId: "cap-1"
    });
    const resetBtn = host?.querySelector<HTMLButtonElement>(
      "button.psl__et-btn--reset"
    );
    expect(resetBtn?.disabled, "nothing loaded yet").toBe(true);

    await act(async () => {
      resolveLayers({
        ok: true,
        value: [...makeBaseLayers(), rowToVectorLayer(existing)]
      });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    // The model resolved (Reset counts the existing arrow)…
    expect(resetBtn?.disabled, "existing arrow loaded").toBe(false);
    // …and the existing arrow is the baseline, not a placement.
    expect(findToolButton("arrow").className).toContain("is-active");

    // A genuinely new arrow after load still ends the single-shot.
    const placed: OverlayRow = {
      ...makeArrowRow("ov-placed", { x: 0.6, y: 0.7 }),
      created_at: "2026-05-23T12:05:00.000Z"
    };
    await fireBroadcast([existing, placed], makeBaseLayers());

    expect(findToolButton("pointer").className).toContain("is-active");
  });

  test("8. switching (Reel) to a capture that already has a user arrow does NOT end ⌥ single-shot", async () => {
    // Stage keeps EditToolbar mounted across Reel navigation, so
    // captureId changes in place. On the render right after the
    // switch, useCaptureModel still holds the PREVIOUS capture's
    // snapshot (its reset to `loading` runs in an effect) while
    // reporting `kind: "loaded"` and the NEW `captureId` — only the
    // record id tells the stale snapshot apart. Seeding from it left
    // the next capture's existing arrow looking freshly placed.
    const existingOnB: OverlayRow = {
      ...makeArrowRow("ov-b", { x: 0.3, y: 0.3 }),
      capture_id: "cap-2"
    };
    dispatchMock.mockImplementation(async (name: string, req: unknown) => {
      if (name === "library:byId") {
        const { id } = req as { id: string };
        return { ok: true, value: { ...makeStubRecord(), id } };
      }
      if (name === "layers:list") {
        const { captureId } = req as { captureId: string };
        return {
          ok: true,
          value:
            captureId === "cap-2"
              ? [...makeBaseLayers(), rowToVectorLayer(existingOnB)]
              : makeBaseLayers()
        };
      }
      return { ok: true, value: undefined };
    });

    await render(
      createElement(Harness, { initialTool: "arrow", captureId: "cap-1" })
    );
    const resetBtn = host?.querySelector<HTMLButtonElement>(
      "button.psl__et-btn--reset"
    );
    expect(resetBtn?.disabled, "cap-1 has no annotations").toBe(true);
    await fireClick(findToolButton("arrow"), { altKey: true });

    await act(async () => {
      root!.render(
        createElement(Harness, { initialTool: "arrow", captureId: "cap-2" })
      );
    });
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    expect(resetBtn?.disabled, "cap-2's existing arrow loaded").toBe(false);
    expect(findToolButton("arrow").className).toContain("is-active");
  });

  test("9. leaving a capture and returning before the other one loads reseeds it; an arrow added meanwhile does NOT end ⌥ single-shot", async () => {
    // Reel: → then ← before cap-2's snapshot resolves. The placement
    // effect never sees a snapshot of cap-2, so without an explicit
    // reset the seed still names cap-1, and cap-1's reload is DIFFED
    // against its old snapshot instead of reseeded. An arrow drawn on
    // cap-1 in the meantime (say, in the standalone Editor window)
    // then reads as a fresh placement.
    let cap1Layers: BundleLayerNode[] = makeBaseLayers();
    dispatchMock.mockImplementation((name: string, req: unknown) => {
      if (name === "library:byId") {
        const { id } = req as { id: string };
        // cap-2 never resolves — the user is back on cap-1 first.
        if (id === "cap-2") return new Promise(() => undefined);
        return Promise.resolve({ ok: true, value: { ...makeStubRecord(), id } });
      }
      if (name === "layers:list") {
        return Promise.resolve({ ok: true, value: cap1Layers });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });

    await render(
      createElement(Harness, { initialTool: "arrow", captureId: "cap-1" })
    );
    const resetBtn = host?.querySelector<HTMLButtonElement>(
      "button.psl__et-btn--reset"
    );
    expect(resetBtn?.disabled, "cap-1 has no annotations").toBe(true);
    await fireClick(findToolButton("arrow"), { altKey: true });

    await act(async () => {
      root!.render(
        createElement(Harness, { initialTool: "arrow", captureId: "cap-2" })
      );
    });
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("library:byId", { id: "cap-2" });

    cap1Layers = [
      ...makeBaseLayers(),
      rowToVectorLayer(makeArrowRow("ov-elsewhere", { x: 0.4, y: 0.4 }))
    ];
    await act(async () => {
      root!.render(
        createElement(Harness, { initialTool: "arrow", captureId: "cap-1" })
      );
    });
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    expect(resetBtn?.disabled, "cap-1's new arrow loaded").toBe(false);
    expect(findToolButton("arrow").className).toContain("is-active");
  });

  test("Phase 3.2 lift: when parent passes `toolState`, EditToolbar reads from it instead of its own hook", async () => {
    // The Library lifts `useEditorToolState` to its level so the
    // chromeless Editor and the floating EditToolbar share ONE hook
    // instance. We mimic that here by instantiating the hook in a
    // wrapper component and threading it to EditToolbar via the new
    // `toolState` prop. Switching tools through the toolbar should
    // reflect in the parent-owned hook's `activeTool`, proving the
    // toolbar isn't shadowing into a private copy.
    const observedActiveTool: { value: Tool } = { value: "pointer" };

    function LiftedHarness(): ReactElement {
      const lifted = useEditorToolState({ captureId: "cap-1" });
      observedActiveTool.value = lifted.activeTool;
      return createElement(EditToolbar, {
        tool: lifted.activeTool,
        onChange: () => undefined,
        toolState: lifted,
        captureId: "cap-1",
        sourceWidth: 800,
        sourceHeight: 600,
        blurStyle: "gaussian",
        onBlurStyleChange: () => undefined
      });
    }

    await render(createElement(LiftedHarness));

    // Initial: pointer.
    expect(observedActiveTool.value).toBe("pointer");
    // Click arrow in the toolbar → lifted hook flips.
    await fireClick(findToolButton("arrow"));
    expect(observedActiveTool.value).toBe("arrow");
    // Click rect → lifted hook flips again.
    await fireClick(findToolButton("shape"));
    expect(observedActiveTool.value).toBe("shape");
  });

  test("6. v2 Reset on a previously off-origin-cropped capture restores raster transform to identity", async () => {
    // User-reported bug (pwrdrvr/PwrSnap#110):
    //
    //   1. Open a v2 capture (raster at identity transform).
    //   2. Drag a CENTER crop → useCaptureModel Step 0.5 translates
    //      the raster's transform by (-rect.x × oldW, -rect.y × oldH)
    //      so the new (smaller) canvas displays the chosen region.
    //   3. Click Reset.
    //
    // Pre-fix: Reset deleted user-facing layers + restored canvas
    // dims via bundle:updateCanvasDimensions, but left the raster
    // at its TRANSLATED transform. The full-dim canvas then showed
    // the raster offset from the top-left with empty space on the
    // opposite edges. The user reported "misaligned in its own
    // viewport / canvas and can't be fixed".
    //
    // Post-fix: Reset detects a non-identity raster transform and
    // delete-plus-inserts the raster with transform [1,0,0,1,0,0]
    // alongside the canvas-dim restore.
    const captureId = "cap-v2-cropped";
    const translatedRasterId = "ly_raster_translated";
    const v2Record = {
      ...makeStubRecord(),
      id: captureId,
      bundle_format_version: 2,
      // Cropped state — canvas smaller than the raster's natural dims.
      width_px: 2221,
      height_px: 1162
    };
    const v2Layers = [
      // Root group.
      {
        id: "ly_root",
        parent_id: null,
        name: "Root",
        visible: true,
        locked: false,
        opacity: 1,
        blend_mode: "normal" as const,
        transform: [1, 0, 0, 1, 0, 0] as const,
        z_index: 0,
        source: "user" as const,
        ai_run_id: null,
        applied_at: null,
        rejected_at: null,
        superseded_by: null,
        created_at: new Date().toISOString(),
        kind: "group" as const,
        collapsed: false
      },
      // Raster — TRANSLATED by a previous off-origin crop.
      // (-516.6, -167.4) matches the user's PR #110 diagnostic.
      {
        id: translatedRasterId,
        parent_id: "ly_root",
        name: "Source",
        visible: true,
        locked: false,
        opacity: 1,
        blend_mode: "normal" as const,
        transform: [1, 0, 0, 1, -516.6, -167.4] as const,
        z_index: 0,
        source: "user" as const,
        ai_run_id: null,
        applied_at: null,
        rejected_at: null,
        superseded_by: null,
        created_at: new Date().toISOString(),
        kind: "raster" as const,
        source_ref: { kind: "embedded" as const, sha256: "a".repeat(64) },
        natural_width_px: 2880,
        natural_height_px: 1920
      }
    ];

    dispatchMock.mockImplementation(async (name: string, req: unknown) => {
      if (name === "library:byId") return { ok: true, value: v2Record };
      if (name === "layers:list") return { ok: true, value: v2Layers };
      // overlays:list is gated by v1 — v2 captures should never hit it,
      // but be defensive in case useCaptureModel still probes.
      if (name === "overlays:list")
        return {
          ok: false,
          error: {
            kind: "validation" as const,
            code: "v2_capture_use_layers_ipc"
          }
        };
      if (name === "layers:delete")
        return { ok: true, value: undefined };
      if (name === "layers:upsert") {
        const r = req as { layer: unknown };
        return { ok: true, value: r.layer };
      }
      if (name === "bundle:updateCanvasDimensions") {
        return {
          ok: true,
          value: { previousWidthPx: 2221, previousHeightPx: 1162 }
        };
      }
      return { ok: true, value: undefined };
    });

    await render(createElement(Harness, { captureId }));

    // Reset is a 2-click sequence: arm + confirm. Find the button by
    // visible label (component is named ResetButton; aria label is
    // localized as plain text).
    const resetBtn = host?.querySelector<HTMLButtonElement>(
      "button.psl__et-btn--reset"
    );
    expect(resetBtn, "Reset button must be present").not.toBeNull();
    if (resetBtn === null || resetBtn === undefined) throw new Error("unreachable");
    // Reset enables when overlayCount > 0 OR isV2Cropped is true.
    // The fixture has a raster + a crop-layer-equivalent state, so
    // isV2Cropped should be true via the dim-comparison fallback
    // (width_px=2221 < natural_width_px=2880).
    expect(resetBtn.disabled, "Reset must be enabled on cropped capture").toBe(false);

    // First click arms.
    await fireClick(resetBtn);
    // Second click confirms.
    await fireClick(resetBtn);
    // Drain microtasks for the async onConfirm chain (library:byId,
    // layers:list, layers:delete, layers:upsert, bundle:updateCanvasDimensions).
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    const allCalls = dispatchMock.mock.calls;

    // Raster must be deleted-and-reinserted with identity transform.
    // Pre-fix this call was MISSING — Reset only deleted user
    // annotations + restored canvas dims; the translated raster
    // stayed translated.
    const rasterUpsert = allCalls.find((c) => {
      if (c[0] !== "layers:upsert") return false;
      const layer = (c[1] as { layer: { kind?: string } }).layer;
      return layer.kind === "raster";
    });
    expect(
      rasterUpsert,
      "Reset must reinsert the raster with identity transform when a prior off-origin crop translated it — otherwise the full-dim canvas shows the raster offset (user-reported bug)"
    ).toBeDefined();
    if (rasterUpsert !== undefined) {
      const layer = (rasterUpsert[1] as {
        layer: { kind: string; transform: readonly number[] };
      }).layer;
      expect(layer.kind).toBe("raster");
      expect(layer.transform[4]).toBe(0);
      expect(layer.transform[5]).toBe(0);
      // Scale + rotation untouched.
      expect(layer.transform[0]).toBe(1);
      expect(layer.transform[3]).toBe(1);
    }

    // Canvas dim restore still happens (independent of raster reset).
    const dimRestore = allCalls.find(
      (c) => c[0] === "bundle:updateCanvasDimensions"
    );
    expect(dimRestore?.[1]).toEqual({
      captureId,
      widthPx: 2880,
      heightPx: 1920
    });
  });

  test("5. ⌥-click arrow → single-shot; placing one arrow returns to pointer", async () => {
    const onToolChange = vi.fn<(t: Tool) => void>();
    await render(createElement(Harness, { onToolChange }));

    // ⌥-click arrow → activates with singleShot=true.
    await fireClick(findToolButton("arrow"), { altKey: true });
    expect(findToolButton("arrow").className).toContain("is-active");

    onToolChange.mockClear();
    // Place an arrow — onAnnotationPlaced sees singleShot and flips
    // back to pointer.
    const arrow = makeArrowRow("ov-1", { x: 0.5, y: 0.5 });
    await fireBroadcast([arrow]);

    // Tool returned to pointer; parent saw the transition.
    expect(onToolChange).toHaveBeenCalledWith("pointer");
    expect(findToolButton("pointer").className).toContain("is-active");
  });
});

// ---- Docking -------------------------------------------------------

function dockEl(): HTMLElement {
  const el = host?.querySelector<HTMLElement>('[data-testid="edit-dock"]');
  if (el === null || el === undefined) throw new Error("edit dock not rendered");
  return el;
}

/** The two rows of the dock, in DOM order, by what they are. */
function dockRowOrder(): string[] {
  return Array.from(dockEl().children).map((el) =>
    el.getAttribute("role") === "toolbar" ? "tools" : "props"
  );
}

function grip(): HTMLButtonElement {
  const el = host?.querySelector<HTMLButtonElement>(".psl__et-grip");
  if (el === null || el === undefined) throw new Error("grip not rendered");
  return el;
}

/** Wrap the toolbar in a stage the size of a Focus canvas, so the drop
 *  zones have edges to measure against. */
function StagedHarness(): ReactElement {
  return createElement("div", { className: "psl__stage-wrap" }, createElement(Harness));
}

function stubStageRect(): void {
  const stage = host?.querySelector<HTMLElement>(".psl__stage-wrap");
  if (stage === null || stage === undefined) throw new Error("stage not rendered");
  stage.getBoundingClientRect = () =>
    ({
      x: 100,
      y: 50,
      left: 100,
      top: 50,
      right: 1100,
      bottom: 750,
      width: 1000,
      height: 700,
      toJSON() {
        return this;
      }
    }) as DOMRect;
}

async function firePointer(
  el: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
  init: { altKey?: boolean } = {}
): Promise<void> {
  // jsdom has no PointerEvent; React reads the fields off a MouseEvent
  // carrying the pointer type name just the same.
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
    altKey: init.altKey === true
  });
  Object.defineProperty(event, "pointerId", { value: 1 });
  await act(async () => {
    el.dispatchEvent(event);
  });
}

function lastSettingsWrite(): unknown {
  const writes = dispatchMock.mock.calls.filter(([name]) => name === "settings:write");
  return writes.at(-1)?.[1];
}

describe("EditToolbar docking", () => {
  beforeAll(() => {
    // jsdom implements no pointer capture.
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto["setPointerCapture"] ??= () => undefined;
    proto["releasePointerCapture"] ??= () => undefined;
    proto["hasPointerCapture"] ??= () => false;
  });

  test("floats by default, with no reserved property row", async () => {
    await render(createElement(Harness));
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(dockEl().classList.contains("is-docked")).toBe(false);
    expect(host?.querySelector('[data-testid="edit-property-bar-empty"]')).toBeNull();
    const button = host?.querySelector('[data-testid="edit-toolbar-dock-button"]');
    expect(button?.getAttribute("aria-label")).toBe("Toolbar position: Floating");
  });

  test("docked bottom: properties above the tools, and the row is reserved with nothing selected", async () => {
    primeEditToolbarDock("bottom");
    await render(createElement(Harness));
    expect(dockEl().classList.contains("is-docked")).toBe(true);
    expect(dockEl().dataset["dock"]).toBe("bottom");
    expect(dockRowOrder()).toEqual(["props", "tools"]);
    expect(host?.querySelector('[data-testid="edit-property-bar-empty"]')).not.toBeNull();
    // A tool with style takes the row over; no second row appears.
    await fireClick(findToolButton("arrow"));
    expect(propertyBar()).not.toBeNull();
    expect(host?.querySelector('[data-testid="edit-property-bar-empty"]')).toBeNull();
    expect(dockRowOrder()).toEqual(["props", "tools"]);
  });

  test("docked top and the side columns put the tools first; the sides are vertical", async () => {
    primeEditToolbarDock("top");
    await render(createElement(Harness));
    expect(dockRowOrder()).toEqual(["tools", "props"]);
    expect(host?.querySelector('[role="toolbar"]')?.getAttribute("aria-orientation")).toBe(
      "horizontal"
    );
    await act(async () => primeEditToolbarDock("left"));
    expect(dockRowOrder()).toEqual(["tools", "props"]);
    expect(host?.querySelector('[role="toolbar"]')?.getAttribute("aria-orientation")).toBe(
      "vertical"
    );
  });

  test("the dock menu moves the toolbar and saves the choice", async () => {
    await render(createElement(Harness));
    const button = host!.querySelector<HTMLButtonElement>('[data-testid="edit-toolbar-dock-button"]')!;
    await fireClick(button);
    expect(host?.querySelector('[data-testid="edit-toolbar-dock-menu"]')).not.toBeNull();
    expect(
      host?.querySelector('[data-testid="edit-toolbar-dock-float"]')?.getAttribute("aria-checked")
    ).toBe("true");
    await fireClick(host!.querySelector<HTMLElement>('[data-testid="edit-toolbar-dock-right"]')!);
    expect(host?.querySelector('[data-testid="edit-toolbar-dock-menu"]')).toBeNull();
    expect(dockEl().dataset["dock"]).toBe("right");
    expect(lastSettingsWrite()).toEqual({ library: { editToolbarDock: "right" } });
    expect(button.getAttribute("aria-label")).toBe("Toolbar position: Docked right");
  });

  test("a settings broadcast from another window moves it", async () => {
    await render(createElement(Harness));
    const handler = subscribeMock.mock.calls
      .filter(([channel]) => channel === EVENT_CHANNELS.settingsChanged)
      .at(-1)?.[1];
    expect(handler).toBeDefined();
    await act(async () => {
      handler!({ settings: { library: { editToolbarDock: "top" } }, secrets: {} });
    });
    expect(dockEl().dataset["dock"]).toBe("top");
  });

  test("double-clicking the grip of a docked toolbar floats it again", async () => {
    primeEditToolbarDock("right");
    await render(createElement(Harness));
    await act(async () => {
      grip().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(lastSettingsWrite()).toEqual({ library: { editToolbarDock: "float" } });
  });

  test("dragging the floating toolbar to an edge lights that zone and docks there on release", async () => {
    await render(createElement(StagedHarness));
    stubStageRect();
    await firePointer(grip(), "pointerdown", 600, 700);
    await firePointer(grip(), "pointermove", 600, 500);
    // Zones show for the whole drag; none is hot mid-stage.
    expect(host?.querySelectorAll(".psl__dock-zone").length).toBe(4);
    expect(host?.querySelector(".psl__dock-zone.is-hot")).toBeNull();
    // Overshooting past the stage's right edge still aims right.
    await firePointer(grip(), "pointermove", 1130, 400);
    expect(
      host?.querySelector('[data-testid="edit-toolbar-dock-zone-right"]')?.classList.contains("is-hot")
    ).toBe(true);
    expect(dockEl().classList.contains("is-over-zone")).toBe(true);
    await firePointer(grip(), "pointerup", 1130, 400);
    expect(host?.querySelectorAll(".psl__dock-zone").length).toBe(0);
    expect(dockEl().dataset["dock"]).toBe("right");
    expect(lastSettingsWrite()).toEqual({ library: { editToolbarDock: "right" } });
  });

  test("holding ⌥ on release keeps it floating", async () => {
    await render(createElement(StagedHarness));
    stubStageRect();
    await firePointer(grip(), "pointerdown", 600, 700);
    await firePointer(grip(), "pointermove", 600, 60, { altKey: true });
    expect(host?.querySelector(".psl__dock-zone.is-hot")).toBeNull();
    await firePointer(grip(), "pointerup", 600, 60, { altKey: true });
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(lastSettingsWrite()).toBeUndefined();
  });

  test("a docked toolbar stays put until the grip is pulled past the tear-off distance", async () => {
    primeEditToolbarDock("bottom");
    await render(createElement(StagedHarness));
    stubStageRect();
    await firePointer(grip(), "pointerdown", 600, 730);
    await firePointer(grip(), "pointermove", 610, 720);
    expect(dockEl().dataset["dock"]).toBe("bottom");
    // Pulled loose: floats locally while held, without writing anything.
    await firePointer(grip(), "pointermove", 600, 400);
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(dockEl().classList.contains("is-positioned")).toBe(true);
    expect(lastSettingsWrite()).toBeUndefined();
    // Released mid-stage: it stays floating, and that is saved.
    await firePointer(grip(), "pointerup", 600, 400);
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(lastSettingsWrite()).toEqual({ library: { editToolbarDock: "float" } });
  });

  test("a press that starts in a zone does not dock there until the pointer has left it", async () => {
    // The default floating spot is inside the bottom zone (bottom: 24px).
    await render(createElement(StagedHarness));
    stubStageRect();
    await firePointer(grip(), "pointerdown", 600, 720);
    // A wobble during a click is not a drag: no zones at all.
    await firePointer(grip(), "pointermove", 601, 721);
    expect(host?.querySelectorAll(".psl__dock-zone").length).toBe(0);
    // A nudge along the bottom moves it but does not aim at the bottom.
    await firePointer(grip(), "pointermove", 400, 722);
    expect(host?.querySelectorAll(".psl__dock-zone").length).toBe(4);
    expect(host?.querySelector(".psl__dock-zone.is-hot")).toBeNull();
    await firePointer(grip(), "pointerup", 400, 722);
    expect(dockEl().dataset["dock"]).toBe("float");
    expect(lastSettingsWrite()).toBeUndefined();
    // Out of the zone and back in: now it is a drop target.
    await firePointer(grip(), "pointerdown", 400, 722);
    await firePointer(grip(), "pointermove", 400, 400);
    await firePointer(grip(), "pointermove", 400, 730);
    expect(
      host?.querySelector('[data-testid="edit-toolbar-dock-zone-bottom"]')?.classList.contains("is-hot")
    ).toBe(true);
    await firePointer(grip(), "pointerup", 400, 730);
    expect(dockEl().dataset["dock"]).toBe("bottom");
  });

  test("choosing where it already is saves nothing", async () => {
    primeEditToolbarDock("right");
    await render(createElement(Harness));
    await fireClick(host!.querySelector<HTMLElement>('[data-testid="edit-toolbar-dock-button"]')!);
    await fireClick(host!.querySelector<HTMLElement>('[data-testid="edit-toolbar-dock-right"]')!);
    expect(dockEl().dataset["dock"]).toBe("right");
    expect(lastSettingsWrite()).toBeUndefined();
  });

  test("a stale snapshot that lands while the dock is saving does not move it back", async () => {
    let finishWrite: ((value: unknown) => void) | null = null;
    dispatchMock.mockImplementation(async (name: string) => {
      if (name === "library:byId") return { ok: true, value: makeStubRecord() };
      if (name === "layers:list") return { ok: true, value: [] };
      if (name === "settings:write") {
        return new Promise((resolve) => {
          finishWrite = resolve;
        });
      }
      return { ok: true, value: undefined };
    });
    await render(createElement(Harness));
    const handler = subscribeMock.mock.calls
      .filter(([channel]) => channel === EVENT_CHANNELS.settingsChanged)
      .at(-1)?.[1];
    await fireClick(host!.querySelector<HTMLElement>('[data-testid="edit-toolbar-dock-button"]')!);
    await fireClick(host!.querySelector<HTMLElement>('[data-testid="edit-toolbar-dock-left"]')!);
    expect(dockEl().dataset["dock"]).toBe("left");
    // An earlier write's broadcast, from before this one landed.
    await act(async () => {
      handler!({ settings: { library: { editToolbarDock: "float" } }, secrets: {} });
    });
    expect(dockEl().dataset["dock"]).toBe("left");
    await act(async () => {
      finishWrite!({ ok: true, value: { library: { editToolbarDock: "left" } } });
    });
    expect(dockEl().dataset["dock"]).toBe("left");
    // Once it has landed, broadcasts move it again.
    await act(async () => {
      handler!({ settings: { library: { editToolbarDock: "top" } }, secrets: {} });
    });
    expect(dockEl().dataset["dock"]).toBe("top");
  });

  test("dockZoneAt: the pointer, within reach of an edge, nearest edge wins", () => {
    const stage = { left: 0, top: 0, right: 1000, bottom: 700 } as DOMRect;
    expect(dockZoneAt(500, 350, stage)).toBeNull();
    expect(dockZoneAt(500, 10, stage)).toBe("top");
    expect(dockZoneAt(500, 690, stage)).toBe("bottom");
    expect(dockZoneAt(10, 350, stage)).toBe("left");
    expect(dockZoneAt(1040, 350, stage)).toBe("right");
    // A corner: 20 from the top, 40 from the left.
    expect(dockZoneAt(40, 20, stage)).toBe("top");
    expect(dockZoneAt(500, 350, null)).toBeNull();
  });
});
