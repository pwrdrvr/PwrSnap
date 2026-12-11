// Unit tests for `ToolStylePopover` — the unified kind-conditional
// tool style popover (arrow / text / rect / blur / highlight) introduced
// in Phase 1 of the v2 editor refresh.
//
// Mirrors `useEditorToolState.test.ts`'s createRoot + act pattern so we
// don't pull @testing-library/react. `useSettings` and the `dispatch`
// command-bus helper are vi.mock'd at the module boundary so the
// component exercises in isolation, without preload, IPC, or a real
// Settings substrate.

import {
  act,
  createElement,
  useRef,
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
  ArrowToolStyle,
  BlurToolStyle,
  HighlightToolStyle,
  ShapeToolStyle,
  Settings,
  TextToolStyle
} from "@pwrsnap/shared";
import { MAX_HIGHLIGHT_OPACITY, defaultEditorToolBag } from "@pwrsnap/shared";

// ---- Mocks ----------------------------------------------------------

const dispatchMock = vi.fn();
vi.mock("../../../lib/pwrsnap", () => ({
  dispatch: (...args: unknown[]) => dispatchMock(...args)
}));

const useSettingsMock = vi.fn();
vi.mock("../../settings/useSettings", () => ({
  useSettings: () => useSettingsMock()
}));

import { ToolStylePopover } from "../ToolStylePopover";
import type {
  StyledToolKind,
  ToolStylePopoverStyle
} from "../ToolStylePopover";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  // jsdom does not implement HTMLDialogElement.showModal — stub it so
  // the "Custom…" → dialog flow doesn't throw. Mirrors the
  // setPointerCapture stub in CropTool.test.tsx.
  const proto = (globalThis as unknown as { HTMLDialogElement?: { prototype: HTMLDialogElement } })
    .HTMLDialogElement?.prototype;
  if (proto !== undefined) {
    if (typeof (proto as unknown as { showModal?: unknown }).showModal !== "function") {
      (proto as unknown as { showModal: () => void }).showModal = function () {
        (this as HTMLDialogElement).setAttribute("open", "");
      };
    }
    if (typeof (proto as unknown as { show?: unknown }).show !== "function") {
      (proto as unknown as { show: () => void }).show = function () {
        (this as HTMLDialogElement).setAttribute("open", "");
      };
    }
    if (typeof (proto as unknown as { close?: unknown }).close !== "function") {
      (proto as unknown as { close: () => void }).close = function () {
        (this as HTMLDialogElement).removeAttribute("open");
      };
    }
  }
});

// ---- Fixtures -------------------------------------------------------

function makeSettings(overrides?: {
  stoplightSeen?: boolean;
}): Settings {
  return {
    schemaVersion: 1,
    codex: { mode: "auto", pinnedPath: "", profile: "", captionModel: "gpt-5.4-mini" },
    ai: {
      enabled: false,
      consentAcceptedAt: null,
      budgetSafetyDisabledAt: null,
      enrichmentRateLimit: null,
      autoAcceptSuggestions: false,
      chat: { userGuidance: "", sensitiveDataPatterns: [], defaultRedactionStyle: "blackout", firstLaunchBannerDismissed: false },
      defaults: { libraryChat: {}, sizzleChat: {}, enrichment: {} },
      acp: { enabledAgentIds: [] }
    },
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
      coachmarks: { stoplightSeen: overrides?.stoplightSeen ?? false },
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

const DEFAULT_ARROW_STYLE: ArrowToolStyle = {
  color: "accent",
  thickness: "auto",
  endStyle: "filled-triangle",
  stemStyle: "solid",
  doubleEnded: false,
  outline: "auto"
};
const DEFAULT_TEXT_STYLE: TextToolStyle = {
  color: "accent",
  fontSize: "auto",
  weight: "regular",
  outline: "auto"
};
const DEFAULT_RECT_STYLE: ShapeToolStyle = {
  color: "accent",
  thickness: "auto",
  filled: false, shape: "rect", skewDeg: 15,
  strokeStyle: "solid",
  outline: "auto"
};
const DEFAULT_BLUR_STYLE: BlurToolStyle = {
  mode: "gaussian",
  radius: { mode: "auto" }
};
const DEFAULT_HIGHLIGHT_STYLE: HighlightToolStyle = {
  color: "yellow",
  opacity: 0.3,
  blend: "multiply"
};

// ---- Render harness -------------------------------------------------

interface HarnessProps {
  tool: StyledToolKind;
  style: ToolStylePopoverStyle;
  onClose?: () => void;
  onStyleFieldChange?: (field: string, value: unknown) => void;
  styleTargetKey?: string;
  /** When provided, the popover surfaces a "Custom · {label}" badge
   *  above the Font size row (pwrdrvr/PwrSnap#110). Threaded from
   *  Editor.tsx when a selected text overlay's stored `sizePx`
   *  doesn't match any of the current canvas's bucket values. */
  customTextSizeLabel?: string;
}

function Harness(props: HarnessProps): ReactElement {
  // Anchor lives inside the same React tree so the ref is populated
  // before the popover's layout effect runs. Props are passed through
  // directly so the test can re-render with a new `style` and observe
  // the popover updating (needed for the blur-radius custom flow).
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  return createElement(
    "div",
    null,
    createElement("button", {
      ref: anchorRef,
      "data-testid": "anchor",
      type: "button"
    }),
    createElement(ToolStylePopover, {
      anchorRef,
      tool: props.tool,
      style: props.style,
      onClose: props.onClose ?? (() => undefined),
      onStyleFieldChange:
        props.onStyleFieldChange ?? ((_f, _v) => undefined),
      ...(props.styleTargetKey !== undefined
        ? { styleTargetKey: props.styleTargetKey }
        : {}),
      ...(props.customTextSizeLabel !== undefined
        ? { customTextSizeLabel: props.customTextSizeLabel }
        : {})
    })
  );
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(node: ReactElement): void {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
}

beforeEach(() => {
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue({ ok: true, value: undefined });
  useSettingsMock.mockReset();
  installSettingsMock(makeSettings({ stoplightSeen: true }));
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  if (host !== null) {
    document.body.removeChild(host);
    host = null;
  }
  root = null;
  vi.useRealTimers();
});

function queryPopover(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>(
    '[data-testid="tool-style-popover"]'
  );
  if (el === null) throw new Error("popover not found");
  return el;
}

function fireClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function firePointerDown(target: EventTarget): void {
  firePointer(target, "pointerdown");
}

function firePointer(
  target: EventTarget,
  type: "pointerdown" | "pointerup" | "pointercancel"
): void {
  act(() => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true })
    );
  });
}

function fireChange(el: HTMLInputElement, value: string): void {
  act(() => {
    // jsdom doesn't fire React's change unless we set the value via
    // the descriptor + dispatch a synthetic 'input' (which React
    // routes to onChange).
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
  });
}

// ---- Tests ----------------------------------------------------------

describe("ToolStylePopover", () => {
  test("1. arrow kind: renders 4 field groups (thickness/endStyle/stemStyle/doubleEnded), no mode picker", () => {
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE
      })
    );
    const popover = queryPopover();
    expect(popover.querySelector('[data-testid="arrow-thickness"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="arrow-end-style"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="arrow-stem-style"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="arrow-double-ended"]')).not.toBeNull();
    // Blur's mode picker should NOT be present.
    expect(popover.querySelector('[data-testid="blur-mode"]')).toBeNull();
  });

  test("Border row: arrow offers all five modes and reflects the active one", () => {
    render(
      createElement(Harness, {
        tool: "arrow",
        style: { ...DEFAULT_ARROW_STYLE, outline: "auto" }
      })
    );
    const popover = queryPopover();
    const row = popover.querySelector('[data-testid="outline-row"]');
    expect(row).not.toBeNull();
    for (const mode of ["none", "auto", "white", "black", "stripe"]) {
      expect(row!.querySelector(`[data-testid="outline-${mode}"]`)).not.toBeNull();
    }
    expect(
      row!.querySelector('[data-testid="outline-auto"]')!.getAttribute("aria-checked")
    ).toBe("true");
    expect(
      row!.querySelector('[data-testid="outline-black"]')!.getAttribute("aria-checked")
    ).toBe("false");
  });

  test("Border row: text hides the stripe option", () => {
    render(
      createElement(Harness, {
        tool: "text",
        style: DEFAULT_TEXT_STYLE
      })
    );
    const row = queryPopover().querySelector('[data-testid="outline-row"]');
    expect(row).not.toBeNull();
    expect(row!.querySelector('[data-testid="outline-stripe"]')).toBeNull();
    expect(row!.querySelector('[data-testid="outline-black"]')).not.toBeNull();
  });

  test("Border row: shape emits onStyleFieldChange('outline', mode) on click", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "shape",
        style: DEFAULT_RECT_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const row = queryPopover().querySelector('[data-testid="outline-row"]');
    expect(row).not.toBeNull();
    fireClick(row!.querySelector('[data-testid="outline-black"]')!);
    expect(onChange).toHaveBeenCalledWith("outline", "black");
    fireClick(row!.querySelector('[data-testid="outline-none"]')!);
    expect(onChange).toHaveBeenCalledWith("outline", "none");
    fireClick(row!.querySelector('[data-testid="outline-stripe"]')!);
    expect(onChange).toHaveBeenCalledWith("outline", "stripe");
  });

  test("2. blur kind: no color row; 2 groups (mode, radius)", () => {
    render(
      createElement(Harness, {
        tool: "blur",
        style: DEFAULT_BLUR_STYLE
      })
    );
    const popover = queryPopover();
    expect(popover.querySelector('[data-testid="blur-mode"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="blur-radius"]')).not.toBeNull();
    // No color row.
    expect(popover.querySelector('[data-testid="color-row"]')).toBeNull();
    // Sanity: no swatch buttons either.
    expect(popover.querySelector('[data-testid="swatch-red"]')).toBeNull();
  });

  test("2a. blur mode picker is a rich 3-row picker (icon + label + hint), not a flat segmented control", () => {
    // Regression test: an earlier fold collapsed the rich BlurMenu
    // (labeled rows with icons + descriptive hints) into a plain
    // segmented control. User flagged this as a quality regression —
    // restored under fix(desktop) "restore rich blur mode picker in
    // ToolStylePopover". The shape this test pins:
    //
    //   - The Mode field group contains a `role="radiogroup"` with
    //     exactly three `role="radio"` buttons (one per BlurEffectMode).
    //   - Each row carries an aria-label matching its display label
    //     (Gaussian / Pixelate / Redact).
    //   - Each row renders its descriptive hint copy as visible text.
    //   - The selected row reflects `aria-checked="true"`; the others
    //     `aria-checked="false"`.
    //   - A click on a non-selected row fires
    //     `onStyleFieldChange("mode", <id>)`.
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "blur",
        style: DEFAULT_BLUR_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const popover = queryPopover();
    const modeGroup = popover.querySelector(
      '[data-testid="blur-mode"] [role="radiogroup"]'
    );
    expect(modeGroup, "blur mode radiogroup missing").not.toBeNull();
    const rows = modeGroup!.querySelectorAll('[role="radio"]');
    expect(rows.length).toBe(3);

    // Per-row aria-label + hint copy.
    const expected: ReadonlyArray<{
      testid: string;
      label: string;
      hint: string;
    }> = [
      { testid: "blur-mode-gaussian", label: "Gaussian", hint: "Soft Gaussian smear" },
      { testid: "blur-mode-pixelate", label: "Pixelate", hint: "Chunky mosaic blocks" },
      { testid: "blur-mode-redact", label: "Redact", hint: "Solid black for privacy" }
    ];
    for (const { testid, label, hint } of expected) {
      const row = popover.querySelector(`[data-testid="${testid}"]`);
      expect(row, `mode row missing: ${testid}`).not.toBeNull();
      expect(row!.getAttribute("aria-label")).toBe(label);
      expect(row!.getAttribute("role")).toBe("radio");
      expect(row!.textContent ?? "").toContain(label);
      expect(row!.textContent ?? "").toContain(hint);
    }

    // Default fixture has mode=gaussian → that row is checked, others not.
    const gaussianRow = popover.querySelector(
      '[data-testid="blur-mode-gaussian"]'
    );
    const pixelateRow = popover.querySelector(
      '[data-testid="blur-mode-pixelate"]'
    );
    const redactRow = popover.querySelector(
      '[data-testid="blur-mode-redact"]'
    );
    expect(gaussianRow?.getAttribute("aria-checked")).toBe("true");
    expect(pixelateRow?.getAttribute("aria-checked")).toBe("false");
    expect(redactRow?.getAttribute("aria-checked")).toBe("false");

    // Click pixelate → onStyleFieldChange("mode", "pixelate").
    fireClick(pixelateRow!);
    expect(onChange).toHaveBeenCalledWith("mode", "pixelate");
  });

  test("3. color row present for arrow/text/rect/highlight", () => {
    for (const tool of ["arrow", "text", "shape", "highlight"] as const) {
      const style: ToolStylePopoverStyle =
        tool === "arrow"
          ? DEFAULT_ARROW_STYLE
          : tool === "text"
            ? DEFAULT_TEXT_STYLE
            : tool === "shape"
              ? DEFAULT_RECT_STYLE
              : DEFAULT_HIGHLIGHT_STYLE;
      render(createElement(Harness, { tool, style }));
      const popover = queryPopover();
      const row = popover.querySelector('[data-testid="color-row"]');
      expect(row, `color row missing for tool=${tool}`).not.toBeNull();
      // 8 swatch buttons present.
      const swatches = popover.querySelectorAll('[data-testid^="swatch-"]');
      expect(swatches.length, `wrong swatch count for ${tool}`).toBe(8);
      act(() => {
        root?.unmount();
      });
      if (host !== null) {
        document.body.removeChild(host);
        host = null;
      }
      root = null;
    }
  });

  test("4. active swatch reflects current color via aria-checked", () => {
    render(
      createElement(Harness, {
        tool: "arrow",
        style: { ...DEFAULT_ARROW_STYLE, color: "red" }
      })
    );
    const red = queryPopover().querySelector('[data-testid="swatch-red"]');
    const accent = queryPopover().querySelector('[data-testid="swatch-accent"]');
    expect(red?.getAttribute("aria-checked")).toBe("true");
    expect(accent?.getAttribute("aria-checked")).toBe("false");
  });

  test("5. swatch click fires onStyleFieldChange('color', token)", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const green = queryPopover().querySelector('[data-testid="swatch-green"]');
    expect(green).not.toBeNull();
    fireClick(green!);
    expect(onChange).toHaveBeenCalledWith("color", "green");
  });

  test("6. Custom… opens dialog; picking a color fires onStyleFieldChange with hex", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const customBtn = queryPopover().querySelector('[data-testid="color-custom"]');
    expect(customBtn).not.toBeNull();
    fireClick(customBtn!);
    // Dialog should be open now (jsdom marks the `open` attribute via
    // the stubbed showModal — see beforeAll above).
    const dialog = queryPopover().querySelector(
      ".pse-color-dialog"
    ) as HTMLDialogElement | null;
    expect(dialog).not.toBeNull();
    expect(dialog!.hasAttribute("open")).toBe(true);
    // Change the color via the native input.
    const colorInput = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="color-custom-input"]'
    );
    expect(colorInput).not.toBeNull();
    fireChange(colorInput!, "#abcdef");
    expect(onChange).toHaveBeenCalledWith("color", "#abcdef");
  });

  test("7. arrow thickness preset click fires onStyleFieldChange('thickness', 'medium')", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const thicknessGroup = queryPopover().querySelector(
      '[data-testid="arrow-thickness"]'
    );
    expect(thicknessGroup).not.toBeNull();
    // The "M" button is the third option (Auto / S / M / L).
    const mediumBtn = thicknessGroup!.querySelector('[aria-label="M"]');
    expect(mediumBtn).not.toBeNull();
    fireClick(mediumBtn!);
    expect(onChange).toHaveBeenCalledWith("thickness", "medium");
  });

  test("8. arrow end style click → onStyleFieldChange('endStyle', 'open-triangle')", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const endStyleGroup = queryPopover().querySelector(
      '[data-testid="arrow-end-style"]'
    );
    const openTriangleBtn = endStyleGroup!.querySelector(
      '[aria-label="Open triangle"]'
    );
    expect(openTriangleBtn).not.toBeNull();
    fireClick(openTriangleBtn!);
    expect(onChange).toHaveBeenCalledWith("endStyle", "open-triangle");
  });

  test("8a. shape stroke style row reuses the arrow's icons and emits strokeStyle", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "shape",
        style: { ...DEFAULT_RECT_STYLE, strokeStyle: "dashed" },
        onStyleFieldChange: onChange
      })
    );
    const group = queryPopover().querySelector('[data-testid="shape-stroke-style"]');
    expect(group).not.toBeNull();
    const labels = Array.from(group!.querySelectorAll('[role="radio"]')).map((b) =>
      b.getAttribute("aria-label")
    );
    expect(labels).toEqual(["Solid", "Dashed", "Dotted"]);
    expect(group!.querySelector('[aria-label="Dashed"]')!.getAttribute("aria-checked")).toBe("true");
    fireClick(group!.querySelector('[aria-label="Dotted"]')!);
    expect(onChange).toHaveBeenCalledWith("strokeStyle", "dotted");
  });

  test("8b. a filled shape has no outline to pattern, so the stroke style row steps aside", () => {
    render(
      createElement(Harness, {
        tool: "shape",
        style: { ...DEFAULT_RECT_STYLE, filled: true }
      })
    );
    expect(queryPopover().querySelector('[data-testid="shape-stroke-style"]')).toBeNull();
  });

  test("9. arrow double-ended checkbox click → onStyleFieldChange('doubleEnded', true)", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const checkbox = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="arrow-double-ended"] input[type="checkbox"]'
    );
    expect(checkbox).not.toBeNull();
    act(() => {
      checkbox!.click();
    });
    expect(onChange).toHaveBeenCalledWith("doubleEnded", true);
  });

  test("10. blur radius custom: pick Custom… then type 16 → onStyleFieldChange('radius', {mode:'px',value:16})", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "blur",
        style: DEFAULT_BLUR_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const radiusGroup = queryPopover().querySelector(
      '[data-testid="blur-radius"]'
    );
    const customBtn = radiusGroup!.querySelector('button:nth-of-type(2)');
    expect(customBtn?.textContent).toMatch(/Custom/);
    fireClick(customBtn!);
    // Initial click fires with default value (8). Now simulate the
    // numeric input change reflecting a render where parent has
    // committed mode=px.
    expect(onChange).toHaveBeenCalledWith("radius", { mode: "px", value: 8 });

    // Re-render with the updated style so the numeric input becomes
    // available.
    act(() => {
      root!.render(
        createElement(Harness, {
          tool: "blur",
          style: { mode: "gaussian", radius: { mode: "px", value: 8 } },
          onStyleFieldChange: onChange
        })
      );
    });

    const numericInput = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="blur-radius-custom-input"]'
    );
    expect(numericInput).not.toBeNull();
    fireChange(numericInput!, "16");
    expect(onChange).toHaveBeenCalledWith("radius", { mode: "px", value: 16 });
  });

  test("11. blur radius auto: pick Auto → onStyleFieldChange('radius', {mode:'auto'})", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "blur",
        style: { mode: "gaussian", radius: { mode: "px", value: 12 } },
        onStyleFieldChange: onChange
      })
    );
    const radiusGroup = queryPopover().querySelector(
      '[data-testid="blur-radius"]'
    );
    const autoBtn = radiusGroup!.querySelector('button:nth-of-type(1)');
    expect(autoBtn?.textContent).toMatch(/Auto/);
    fireClick(autoBtn!);
    expect(onChange).toHaveBeenCalledWith("radius", { mode: "auto" });
  });

  test("12. highlight opacity slider keeps its local thumb until pointerup commits", () => {
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "highlight",
        style: DEFAULT_HIGHLIGHT_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const slider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(slider).not.toBeNull();
    firePointerDown(slider!);
    fireChange(slider!, "0.6");
    expect(slider!.value).toBe("0.6");
    expect(
      queryPopover().querySelector('[data-testid="highlight-opacity-display"]')?.textContent
    ).toBe("60%");
    expect(onChange).not.toHaveBeenCalled();
    firePointer(slider!, "pointerup");
    expect(onChange).toHaveBeenCalledWith("opacity", 0.6);
  });

  test("13. highlight opacity slider clamps stale opaque values", () => {
    render(
      createElement(Harness, {
        tool: "highlight",
        style: { ...DEFAULT_HIGHLIGHT_STYLE, opacity: 1 }
      })
    );
    const slider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(slider).not.toBeNull();
    expect(slider!.max).toBe(String(MAX_HIGHLIGHT_OPACITY));
    expect(slider!.value).toBe(String(MAX_HIGHLIGHT_OPACITY));
  });

  test("14. highlight opacity slider coalesces rapid changes and commits after a pause", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "highlight",
        style: DEFAULT_HIGHLIGHT_STYLE,
        onStyleFieldChange: onChange
      })
    );
    const slider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(slider).not.toBeNull();
    firePointerDown(slider!);
    fireChange(slider!, "0.2");
    fireChange(slider!, "0.4");
    fireChange(slider!, "1");
    expect(slider!.value).toBe(String(MAX_HIGHLIGHT_OPACITY));
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onChange).toHaveBeenCalledWith("opacity", MAX_HIGHLIGHT_OPACITY);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  test("15. highlight opacity draft resets for a new selected layer with the same opacity", () => {
    vi.useFakeTimers();
    const firstLayerChange = vi.fn();
    const secondLayerChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "highlight",
        style: DEFAULT_HIGHLIGHT_STYLE,
        styleTargetKey: "highlight-first",
        onStyleFieldChange: firstLayerChange
      })
    );
    const firstSlider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(firstSlider).not.toBeNull();
    firePointerDown(firstSlider!);
    fireChange(firstSlider!, "0.6");
    expect(firstSlider!.value).toBe("0.6");

    // Both layers persist at 30%. The selected-layer key, rather than the
    // numeric prop alone, must clear the first layer's local draft.
    act(() => {
      root!.render(
        createElement(Harness, {
          tool: "highlight",
          style: DEFAULT_HIGHLIGHT_STYLE,
          styleTargetKey: "highlight-second",
          onStyleFieldChange: secondLayerChange
        })
      );
    });
    const secondSlider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(secondSlider).not.toBeNull();
    expect(secondSlider!.value).toBe("0.3");
    expect(
      queryPopover().querySelector('[data-testid="highlight-opacity-display"]')?.textContent
    ).toBe("30%");

    // The delayed write remains owned by the first selected layer; it never
    // leaks into the second layer merely because its inspector mounted.
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(firstLayerChange).toHaveBeenCalledWith("opacity", 0.6);
    expect(secondLayerChange).not.toHaveBeenCalled();
  });

  test("16. highlight opacity slider flushes its visible draft when unmounted", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(
      createElement(Harness, {
        tool: "highlight",
        style: DEFAULT_HIGHLIGHT_STYLE,
        styleTargetKey: "highlight-closing",
        onStyleFieldChange: onChange
      })
    );
    const slider = queryPopover().querySelector<HTMLInputElement>(
      '[data-testid="highlight-opacity-input"]'
    );
    expect(slider).not.toBeNull();
    firePointerDown(slider!);
    fireChange(slider!, "0.55");
    expect(slider!.value).toBe("0.55");
    expect(onChange).not.toHaveBeenCalled();

    // Closing inside the 150 ms debounce window must persist the value that
    // was already visible, and clearing the timer must prevent a second call.
    act(() => {
      root!.render(createElement("div"));
    });
    expect(onChange).toHaveBeenCalledWith("opacity", 0.55);
    expect(onChange).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  test("15. coachmark visible on first open (stoplightSeen=false)", () => {
    installSettingsMock(makeSettings({ stoplightSeen: false }));
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE
      })
    );
    const strip = queryPopover().querySelector('[data-testid="coachmark-strip"]');
    expect(strip).not.toBeNull();
  });

  test("14. coachmark auto-dismisses at 3s and writes stoplightSeen=true", () => {
    vi.useFakeTimers();
    installSettingsMock(makeSettings({ stoplightSeen: false }));
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE
      })
    );
    expect(
      queryPopover().querySelector('[data-testid="coachmark-strip"]')
    ).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(3001);
    });
    expect(
      queryPopover().querySelector('[data-testid="coachmark-strip"]')
    ).toBeNull();
    // The dispatch should have fired with the seen=true patch.
    const writes = dispatchMock.mock.calls.filter(
      (c) => c[0] === "settings:write"
    );
    expect(writes.length).toBe(1);
    const payload = writes[0]?.[1] as {
      editor?: { coachmarks?: { stoplightSeen?: boolean } };
    };
    expect(payload.editor?.coachmarks?.stoplightSeen).toBe(true);
  });

  test("15. coachmark NOT shown when stoplightSeen=true", () => {
    installSettingsMock(makeSettings({ stoplightSeen: true }));
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE
      })
    );
    expect(
      queryPopover().querySelector('[data-testid="coachmark-strip"]')
    ).toBeNull();
  });

  test("16. click outside popover → onClose called", () => {
    const onClose = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onClose
      })
    );
    // Pointerdown on document.body, somewhere not inside the popover
    // or the anchor.
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    firePointerDown(outside);
    expect(onClose).toHaveBeenCalled();
    document.body.removeChild(outside);
  });

  test("17. Escape key → onClose called", () => {
    const onClose = vi.fn();
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE,
        onClose
      })
    );
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(onClose).toHaveBeenCalled();
  });

  test("18. arrow keys in color radiogroup move focus right then left", () => {
    render(
      createElement(Harness, {
        tool: "arrow",
        style: { ...DEFAULT_ARROW_STYLE, color: "red" }
      })
    );
    const red = queryPopover().querySelector<HTMLButtonElement>(
      '[data-testid="swatch-red"]'
    );
    const yellow = queryPopover().querySelector<HTMLButtonElement>(
      '[data-testid="swatch-yellow"]'
    );
    expect(red).not.toBeNull();
    expect(yellow).not.toBeNull();
    // Focus the active swatch (it has tabIndex=0).
    act(() => {
      red!.focus();
    });
    expect(document.activeElement).toBe(red);
    // ArrowRight should move focus to yellow.
    act(() => {
      red!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
          cancelable: true
        })
      );
    });
    expect(document.activeElement).toBe(yellow);
  });

  test("flip-up: anchor near bottom of viewport positions popover ABOVE the anchor (Phase 3.1 fix)", () => {
    // Phase 3.1 bug #1 repro: chromeless Library Focus floating bottom
    // toolbar. The anchor sits near `viewportHeight - <toolbarHeight>`.
    // Pre-fix, the popover anchored at `rect.top` and extended down
    // past the window edge — entire control rows clipped off.
    //
    // The fix: after the pass-1 layout, measure the popover wrapper
    // and recompute. When `rect.top + measuredHeight` overflows, set
    // `top` to `rect.top - measuredHeight - 8` (flip above).
    //
    // We monkey-patch `getBoundingClientRect` on both the anchor and
    // the popover wrapper to deterministically reproduce the
    // overflow geometry without depending on the test machine's
    // viewport.

    // 1) Anchor near the bottom of an 800x600 viewport (mirrors the
    //    floating bottom toolbar layout).
    const originalInnerHeight = window.innerHeight;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 600
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 800
    });
    try {
      render(
        createElement(Harness, {
          tool: "arrow",
          style: DEFAULT_ARROW_STYLE
        })
      );
      const anchor = document.querySelector<HTMLButtonElement>(
        '[data-testid="anchor"]'
      );
      const popover = queryPopover();
      const measure = popover.querySelector<HTMLElement>(".pse-popover-measure");
      expect(anchor).not.toBeNull();
      expect(measure).not.toBeNull();
      // Anchor at y=560 with height=32 → bottom ~= 592.
      anchor!.getBoundingClientRect = () =>
        ({
          x: 100,
          y: 560,
          left: 100,
          right: 140,
          top: 560,
          bottom: 592,
          width: 40,
          height: 32,
          toJSON: () => ({})
        }) as DOMRect;
      // Force the measured wrapper to report a tall popover (440px).
      measure!.getBoundingClientRect = () =>
        ({
          x: 0,
          y: 0,
          left: 0,
          right: 280,
          top: 0,
          bottom: 440,
          width: 280,
          height: 440,
          toJSON: () => ({})
        }) as DOMRect;
      // Trigger a resize so the popover recomputes against our patched
      // rects. (The mount-time pass already ran, but with the default
      // jsdom rects of {0,0,0,0}, which don't exercise the flip.)
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      const topStr = popover.style.top;
      expect(topStr).toMatch(/px$/);
      const topPx = Number.parseFloat(topStr);
      // Expected post-flip: anchor.top - height - 8 = 560 - 440 - 8 = 112.
      // If the fix is missing, top would equal rect.top (560) or a
      // clipped variant; either way, > 200 fails the assertion below.
      expect(topPx).toBeLessThan(200);
      // And the bottom edge must fit within the viewport.
      expect(topPx + 440).toBeLessThanOrEqual(600);
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight
      });
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth
      });
    }
  });

  test("19. keyboard accessibility: every interactive control is reachable + has a label", () => {
    render(
      createElement(Harness, {
        tool: "arrow",
        style: DEFAULT_ARROW_STYLE
      })
    );
    const popover = queryPopover();
    const interactive = popover.querySelectorAll<HTMLElement>(
      'button, input, [role="radio"]'
    );
    expect(interactive.length).toBeGreaterThan(0);
    for (const el of Array.from(interactive)) {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role");
      const ariaLabel = el.getAttribute("aria-label");
      const ariaLabelledBy = el.getAttribute("aria-labelledby");
      const hasText = (el.textContent ?? "").trim().length > 0;
      const isLabelledInput =
        tag === "input" &&
        (el as HTMLInputElement).type === "checkbox" &&
        el.closest("label") !== null;
      const isCheckboxLabelled =
        tag === "input" &&
        ariaLabel === null &&
        ariaLabelledBy === null &&
        (isLabelledInput || (el as HTMLInputElement).type !== "checkbox");
      const labelled =
        ariaLabel !== null ||
        ariaLabelledBy !== null ||
        hasText ||
        isCheckboxLabelled ||
        role === "radio";
      expect(
        labelled,
        `interactive control without an accessible label: ${el.outerHTML.slice(0, 120)}`
      ).toBe(true);
    }
  });

  // pwrdrvr/PwrSnap#110: when a text overlay's stored sizePx doesn't
  // match any current-canvas bucket value (post-crop typically), the
  // popover surfaces a "Custom · {N} px" indicator above the Font
  // size row so the user sees their text is "off-bucket" and can
  // re-click S/M/L to re-snap. Without this, the bucket buttons would
  // look like one was active when the rendered text actually doesn't
  // match any of them.

  test("text popover renders Custom indicator when `customTextSizeLabel` prop is set", () => {
    render(
      createElement(Harness, {
        tool: "text",
        style: DEFAULT_TEXT_STYLE,
        customTextSizeLabel: "64 px"
      })
    );
    const badge = queryPopover().querySelector(
      '[data-testid="text-custom-size-badge"]'
    );
    expect(badge, "Custom badge must render when prop is set").not.toBeNull();
    // Label text contains "Custom" and the size value.
    expect((badge?.textContent ?? "").trim()).toContain("Custom");
    expect((badge?.textContent ?? "").trim()).toContain("64 px");
  });

  test("text popover OMITS Custom indicator when prop is absent (in-bucket state)", () => {
    render(
      createElement(Harness, { tool: "text", style: DEFAULT_TEXT_STYLE })
    );
    const badge = queryPopover().querySelector(
      '[data-testid="text-custom-size-badge"]'
    );
    expect(
      badge,
      "Custom badge must NOT render when row is in-bucket — would falsely tell the user their text is custom-sized."
    ).toBeNull();
  });
});

// Keyboard containment. The popover is portalled away from the caret that
// opened it and closes on any outside pointerdown, so it traps like a modal.
// Before: focus never moved in (Tab from the caret walked the toolbar with
// the popover still open), and Escape — from anywhere, including inside the
// Custom… colour dialog — closed the WHOLE popover and let the editor's own
// window-capture Escape clear the canvas selection as well.
describe("ToolStylePopover — keyboard", () => {
  function press(key: string, shiftKey = false): KeyboardEvent {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    const e = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(e);
    });
    return e;
  }

  test("focus moves into the popover once it is positioned, and Tab wraps inside", () => {
    render(createElement(Harness, { tool: "arrow", style: DEFAULT_ARROW_STYLE }));
    const popover = queryPopover();
    expect(popover.getAttribute("aria-modal")).toBe("true");
    expect(popover.contains(document.activeElement)).toBe(true);
    // From the last control, Tab comes back to the first rather than
    // walking out to the toolbar behind.
    const stops = [...popover.querySelectorAll<HTMLElement>("button, input, select")].filter(
      (el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && el.closest("dialog") === null
    );
    act(() => stops[stops.length - 1]!.focus());
    expect(press("Tab").defaultPrevented).toBe(true);
    expect(popover.contains(document.activeElement)).toBe(true);
  });

  test("Escape closes the popover and goes no further — the editor never sees it", () => {
    const editor = vi.fn();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") editor();
    };
    window.addEventListener("keydown", onKey, true);
    try {
      const onClose = vi.fn();
      render(createElement(Harness, { tool: "arrow", style: DEFAULT_ARROW_STYLE, onClose }));
      press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(editor).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onKey, true);
    }
  });

  test("Escape inside the Custom… colour dialog closes the dialog only, and focus returns to Custom…", () => {
    const onClose = vi.fn();
    render(createElement(Harness, { tool: "arrow", style: DEFAULT_ARROW_STYLE, onClose }));
    const customBtn = queryPopover().querySelector<HTMLButtonElement>('[data-testid="color-custom"]')!;
    act(() => customBtn.focus());
    fireClick(customBtn);
    const dialog = queryPopover().querySelector<HTMLDialogElement>(".pse-color-dialog")!;
    // A real dialog fires `close` after close(); jsdom's may not.
    const realClose = dialog.close.bind(dialog);
    vi.spyOn(dialog, "close").mockImplementation(() => {
      realClose();
      dialog.dispatchEvent(new Event("close"));
    });
    const input = queryPopover().querySelector<HTMLInputElement>('[data-testid="color-custom-input"]')!;
    act(() => input.focus());
    press("Escape");
    expect(dialog.close).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(customBtn);
    // …and the next Escape closes the popover.
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
