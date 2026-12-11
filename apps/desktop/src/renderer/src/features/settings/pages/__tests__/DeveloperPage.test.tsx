import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { Settings } from "@pwrsnap/shared";
import { DeveloperPage } from "../DeveloperPage";
import type { UseSettingsValue } from "../../useSettings";
import { defaultEditorToolBag } from "@pwrsnap/shared";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const baseSettings: Settings = {
  schemaVersion: 1,
  codex: { mode: "auto", pinnedPath: "", profile: "", captionModel: "gpt-5.4-mini" },
  ai: {
    enabled: false,
    consentAcceptedAt: null,
    budgetSafetyDisabledAt: null,
    enrichmentRateLimit: null,
    autoAcceptSuggestions: false,
    chat: {
      userGuidance: "",
      sensitiveDataPatterns: [],
      defaultRedactionStyle: "blackout",
      firstLaunchBannerDismissed: false
    },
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
  experimental: { processSplit: false, dpiAwareExport: false, allowRetinaExport: true },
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
    coachmarks: { stoplightSeen: false },
    sidebar: { pinned: false, lastSelectedPanel: "toolConfig" }
  },
  library: {
    detailRail: { pinned: true, lastSelectedTab: "info" },
    gridCopyPalette: { anchor: "follow" },
    confirmBeforeTrash: true,
    gridZoom: 180, duplicateWithEdits: { image: true, video: true }, editToolbarDock: "float"
  },
  localAgents: { enabled: false, grants: [], roles: [], audit: [], retainedOAuthClients: [] }
};

const patchMock = vi.fn(async (): Promise<void> => undefined);
const dispatchCalls: { name: string; req: unknown }[] = [];
type DispatchResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { message: string } };
type DispatchImpl = (name: string, req: unknown) => Promise<DispatchResult>;

let contextValue: Pick<UseSettingsValue, "settings" | "patch">;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

vi.mock("../../SettingsContext", () => ({
  useSettingsContext: (): Pick<UseSettingsValue, "settings" | "patch"> => contextValue
}));

async function renderDeveloper(
  settings: Settings = baseSettings,
  dispatchImpl?: DispatchImpl
): Promise<void> {
  Object.defineProperty(window, "pwrsnapApi", {
    configurable: true,
    value: {
      dispatch: async (name: string, req: unknown) => {
        dispatchCalls.push({ name, req });
        if (dispatchImpl !== undefined) return dispatchImpl(name, req);
        return { ok: true, value: undefined };
      },
      on: () => () => undefined
    }
  });
  contextValue = { settings, patch: patchMock as unknown as UseSettingsValue["patch"] };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(DeveloperPage));
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(container!.querySelectorAll("button")).find(
    (el) => el.textContent?.includes(text)
  );
  if (button === undefined) throw new Error(`button not found: ${text}`);
  return button;
}

function switchIn(label: string): HTMLButtonElement {
  const row = Array.from(container!.querySelectorAll(".pss__row")).find((el) =>
    el.textContent?.includes(label)
  );
  const toggle = row?.querySelector<HTMLButtonElement>("button[role='switch']");
  if (toggle === undefined || toggle === null) throw new Error(`switch not found: ${label}`);
  return toggle;
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
  patchMock.mockClear();
  dispatchCalls.length = 0;
});

describe("DeveloperPage", () => {
  test("is Troubleshooting under Support, in PwrAgent's and PwrGit's card order", async () => {
    await renderDeveloper();
    expect(container?.querySelector(".pss__main-eyebrow")?.textContent).toBe("Support");
    expect(container?.querySelector("h1")?.textContent).toBe("Troubleshooting");
    expect(
      Array.from(container!.querySelectorAll(".pss__card-title")).map((el) => el.textContent)
    ).toEqual(["Chrome DevTools", "Logs", "CPU and heap monitoring"]);
  });

  test("developer mode patches the existing general setting", async () => {
    await renderDeveloper();
    await act(async () => {
      switchIn("Developer Mode").click();
    });
    expect(patchMock).toHaveBeenCalledWith({ general: { developerMode: true } });
  });

  test("the Logs card opens the Logs window and reveals the log file", async () => {
    await renderDeveloper();
    await act(async () => {
      buttonByText("Open Logs").click();
    });
    await act(async () => {
      buttonByText("Reveal Log File").click();
    });
    expect(dispatchCalls.map((call) => call.name)).toEqual(
      expect.arrayContaining(["logs:openWindow", "logs:revealFile"])
    );
  });

  test("a Logs failure is said beside the buttons", async () => {
    await renderDeveloper(baseSettings, async (name) =>
      name === "logs:openWindow"
        ? { ok: false, error: { message: "window refused" } }
        : { ok: true, value: undefined }
    );
    await act(async () => {
      buttonByText("Open Logs").click();
    });
    expect(container?.querySelector('[role="status"]')?.textContent).toBe(
      "Couldn't open the Logs window: window refused"
    );
  });

  test("start capture arms hot CPU profiling through settings", async () => {
    await renderDeveloper();
    await act(async () => {
      buttonByText("Start Capture (Immediate)").click();
    });
    expect(patchMock).toHaveBeenCalledWith({
      general: { hotCpuProfilingEnabled: true }
    });
  });

  test("the final rule stays on and Slow burn can be enabled independently", async () => {
    await renderDeveloper();
    const high = container!.querySelector<HTMLInputElement>('input[aria-disabled="true"]')!;
    await act(async () => high.click());
    expect(high.checked).toBe(true);
    expect(patchMock).not.toHaveBeenCalled();
    expect(container!.textContent).toContain("At least one rule stays on.");
    const slowburn = [...container!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.parentElement?.textContent === "Slow burn")!;
    await act(async () => slowburn.click());
    expect(patchMock).toHaveBeenCalledWith({ general: { hotCpuProfilingRules: expect.objectContaining({
      high: { enabled: true, mode: "sustained" },
      slowburn: { enabled: true, thresholdPercent: 15, durationMs: 4000 }
    }) } });
  });

  test("Chromium trace defaults off and writes only its toggle", async () => {
    await renderDeveloper();
    const toggle = container!.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Chromium trace"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(patchMock).toHaveBeenCalledWith({ general: { hotCpuProfilingCaptureChromiumTrace: true } });
  });

  test("diagnostics folder control dispatches the reveal command", async () => {
    await renderDeveloper();

    await act(async () => {
      buttonByText("Reveal Folder").click();
      await Promise.resolve();
    });

    expect(dispatchCalls).toContainEqual({
      name: "diagnostics:revealHotCpuRoot",
      req: {}
    });
    expect(container?.textContent).not.toContain("Clear Old Sessions");
  });

  test("shows reveal failures without changing profiler settings", async () => {
    await renderDeveloper(baseSettings, async () => {
      return { ok: false, error: { message: "finder refused" } };
    });

    await act(async () => {
      buttonByText("Reveal Folder").click();
      await Promise.resolve();
    });

    expect(patchMock).not.toHaveBeenCalled();
    expect(container?.textContent).toContain("Reveal failed: finder refused");
  });
});
