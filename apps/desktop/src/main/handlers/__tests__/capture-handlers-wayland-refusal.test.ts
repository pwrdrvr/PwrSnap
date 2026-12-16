// `capture:interactive` must refuse a Wayland session BEFORE it touches the
// screen.
//
// The refusal is NARROW, and keeping it narrow is most of what this file is
// for. It covers Wayland with more than one display and nothing else.
//
// It started as every Wayland session, as a stopgap for a misalignment we
// could not explain. The explanation was our own: `enterMenuBarOverlayMode`
// returned early on Linux, so the overlay never went fullscreen and GNOME's
// top bar and dock stayed painted over a window that was otherwise sitting
// at exactly the display origin, 1:1, over a pixel-exact grab. Refusing the
// whole platform for that deleted a working feature. What survives is the
// one thing fullscreen does not fix: `getCursorScreenPoint()` reads 0,0
// wherever the mouse is, and `pickRegion` routes off it to choose a display.
//
// Three things are pinned here, and all three shipped broken once:
//
//  - SCOPE. One display on Wayland reaches the selector; two do not.
//  - ORDERING. The refusal sits ahead of `guardScreenCapture` so a capture we
//    have already decided to refuse never raises the portal's permission
//    prompt, and ahead of `pickRegion` so no selector window is ever shown.
//  - VISIBILITY. A refusal the user cannot see is a dead button. The notice
//    hangs off the refusal itself rather than off `capture-trigger.ts`,
//    because the Library's Quick Capture button and the tray popover's tiles
//    dispatch straight over IPC and never look at the result — which is how
//    the first version of this refusal turned the app's headline button into
//    a no-op on Ubuntu with nothing but a log line to show for it.
//
// MAINTENANCE: the mock wall below mirrors capture-handlers-record-handoff's
// — capture-handlers.ts imports a lot at module load, and vi.mock only
// matches what is imported, so a missing mock fails silently by resolving
// the real module.

import fc from "fast-check";
import { validateSettingsWrite } from "../settings-validators";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createCaptureInvocation, type QuickCaptureAction } from "@pwrsnap/shared";

const mocks = vi.hoisted(() => ({
  pickRegion: vi.fn(),
  selectorBusy: false,
  companion: vi.fn(),
  layout: vi.fn(),
  gnome: false,
  setup: vi.fn(),
  pickWaylandScreenshot: vi.fn(),
  warning: vi.fn(),
  confirmWaylandScreenshot: vi.fn(),
  ingest: vi.fn(),
  persist: vi.fn(),
  float: vi.fn(),
  release: vi.fn(),
  captureRegion: vi.fn(),
  startRecordingFromSelection: vi.fn(),
  readDesktopSettings: vi.fn(),
  getRecordingState: vi.fn(),
  isRecordingActive: vi.fn(),
  showWaylandRefusalNotice: vi.fn(),
  getAllDisplays: vi.fn()
}));

function settingsWith(quickCaptureAction: QuickCaptureAction) {
  return {
    recording: {
      quickCaptureAction,
      includeSystemAudio: true,
      includeMicrophone: false,
      videoCaptureCursor: false,
      imageCaptureCursor: false,
      lastRoutedPermissionFingerprint: "",
      screenCapturePrompted: true
    }
  };
}

vi.mock("electron", () => ({
  dialog: { showMessageBox: mocks.warning },
  clipboard: {
    readImage: () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      toPNG: () => Buffer.alloc(0)
    }),
    availableFormats: () => [] as string[],
    readBookmark: () => ({ title: "", url: "" }),
    readBuffer: () => Buffer.alloc(0),
    readText: () => "",
    writeText: () => undefined
  },
  screen: { getAllDisplays: mocks.getAllDisplays },
  BrowserWindow: { getAllWindows: () => [] }
}));

vi.mock("../../log", () => ({
  getMainLogger: () => ({
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined
  })
}));

vi.mock("../../capture/region-selector", async (importOriginal) => {
  const selector = await importOriginal<typeof import("../../capture/region-selector")>();
  return {
    tryAcquireWindowPicker: () => mocks.selectorBusy ? null : selector.tryAcquireWindowPicker(),
    pickRegion: mocks.pickRegion,
    getLastWindowListSnapshot: () => [],
    isSelectorInvocationCurrent: () => true,
    hideSelector: () => undefined
  };
});

vi.mock("../../capture/screencapture", () => ({
  captureRegion: mocks.captureRegion,
  captureScreen: async () => ({ ok: false, reason: "validation", message: "stub" }),
  captureWindow: async () => ({ ok: false, reason: "validation", message: "stub" })
}));

vi.mock("../../capture/screen-permission-gate", () => ({
  guardScreenCapture: async () => null
}));

vi.mock("../../capture/gnome-companion", () => ({
  hasGnomeCompanion: mocks.companion, gnomeWindowList: mocks.layout, gnomeWayland: () => mocks.gnome
}));
vi.mock("../../capture/gnome-companion-setup", () => ({ setupGnomeCompanion: mocks.setup }));
vi.mock("../../capture/wayland-screenshot", () => ({
  pickWaylandScreenshot: mocks.pickWaylandScreenshot
}));
vi.mock("../../clipboard-image-buffer", () => ({ ingestImageBufferToTempPng: mocks.ingest }));
vi.mock("../../capture/persist-still-capture", () => ({ persistStillCapture: mocks.persist }));

vi.mock("../../capture/wayland-refusal-notice", () => ({
  confirmWaylandScreenshot: mocks.confirmWaylandScreenshot,
  showWaylandRefusalNotice: mocks.showWaylandRefusalNotice
}));

vi.mock("../../recording/record-from-selection", () => ({
  startRecordingFromSelection: mocks.startRecordingFromSelection,
  FALLBACK_RECORDING_DEFAULTS: {
    includeSystemAudio: false,
    includeMicrophone: false,
    videoCaptureCursor: true
  }
}));

vi.mock("../../recording/recording-state", () => ({
  getRecordingState: mocks.getRecordingState,
  isRecordingActive: mocks.isRecordingActive
}));

vi.mock("../settings-handlers", () => ({
  readDesktopSettings: mocks.readDesktopSettings,
  getActiveExportStrategy: async () => "legacy"
}));

vi.mock("../../capture/capture-storage-gate", () => {
  class CapturesLocationFallbackError extends Error {
    readonly pwrSnapError = {
      kind: "capture" as const,
      code: "stub",
      message: "stub"
    };
  }
  return {
    CapturesLocationFallbackError,
    ensureCapturesDirReady: async () => null,
    runWithCapturesDirFallback: async (op: (dir: string) => Promise<unknown>) =>
      await op("/test/captures")
  };
});

vi.mock("../../capture/screen-snapshot", () => ({
  releaseSnapshot: async () => undefined
}));

vi.mock("../../capture/window-list", () => ({
  activateApp: async () => undefined,
  findWindowAt: () => null,
  resolveWindowListHelperPath: () => null
}));

vi.mock("../../events", () => ({ broadcastCapturesChanged: () => undefined }));
vi.mock("../../float-over", () => ({
  releaseFloatOverDock: mocks.release,
  setFloatOverState: mocks.float
}));
vi.mock("../../tray", () => ({
  hideTrayPopoverIfVisible: () => undefined,
  setTrayCountdown: () => undefined
}));
vi.mock("../../window", () => ({
  findMainLibraryWindow: () => null,
  reclaimDockIconIfLibraryAlive: () => undefined,
  scheduleDockReclaim: () => undefined
}));
vi.mock("../codex-handlers", () => ({
  maybeEnqueueCaptureEnrichment: () => undefined
}));
vi.mock("../../persistence/captures-repo", () => ({
  getCaptureById: () => null,
  insertCapture: () => ({})
}));
vi.mock("../../persistence/source-store", () => ({
  ensureEffectiveSrcPath: async () => ""
}));
vi.mock("../../persistence/bundle-store", () => ({
  persistCaptureFromTempV2: async () => ({})
}));
vi.mock("../../persistence/enrichment-repo", () => ({
  getCaptureEnrichment: () => null
}));
vi.mock("../../render/coordinator", () => ({
  renderViaCoordinator: async () => ({ cachePath: "", byteSize: 0, fromCache: false })
}));
vi.mock("../../render/file-alias", () => ({ prepareRenderedFileAlias: async () => "" }));

const { resetSnappingOfferForTests } = await import("../../capture/window-snapping-offer");
const { bus } = await import("../../command-bus");
const { registerCaptureHandlers } = await import("../capture-handlers");

registerCaptureHandlers();

const originalPlatform = process.platform;
const originalSessionType = process.env.XDG_SESSION_TYPE;
const originalWaylandDisplay = process.env.WAYLAND_DISPLAY;
const originalDisplay = process.env.DISPLAY;

function setSession(
  platform: NodeJS.Platform,
  env: { XDG_SESSION_TYPE?: string; WAYLAND_DISPLAY?: string; DISPLAY?: string }
): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  for (const key of ["XDG_SESSION_TYPE", "WAYLAND_DISPLAY", "DISPLAY"] as const) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function interactive(
  mode: "auto" | "region" | "window" | "timed" = "auto",
  principal: "ipc" | "rpc" = "ipc"
) {
  return await bus.dispatch(
    "capture:interactive",
    {
      mode,
      invocation: createCaptureInvocation({
        id: "wayland-refusal-test",
        origin: "global_hotkey.quick_capture",
        monotonicNow: () => 0
      })
    },
    { principal }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.companion.mockResolvedValue(false);
  mocks.layout.mockResolvedValue(null);
  mocks.getRecordingState.mockReturnValue({ phase: "idle" });
  mocks.isRecordingActive.mockReturnValue(false);
  mocks.readDesktopSettings.mockResolvedValue(settingsWith("snap"));
  // Two displays by default — the configuration the refusal exists for.
  mocks.getAllDisplays.mockReturnValue([{ id: 1 }, { id: 2 }]);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  setSession(originalPlatform, {
    ...(originalSessionType !== undefined ? { XDG_SESSION_TYPE: originalSessionType } : {}),
    ...(originalWaylandDisplay !== undefined ? { WAYLAND_DISPLAY: originalWaylandDisplay } : {}),
    ...(originalDisplay !== undefined ? { DISPLAY: originalDisplay } : {})
  });
});

describe("capture:interactive on a Wayland session", () => {
  test("a single-display Wayland session reaches the selector", async () => {
    // The regression guard for the blanket refusal. Everything it was
    // justified by has been measured working on Ubuntu 24 except the
    // pointer, and the pointer only decides WHICH display to open on.
    setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
    mocks.getAllDisplays.mockReturnValue([{ id: 1 }]);
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    const result = await interactive();

    expect(mocks.pickRegion).toHaveBeenCalledTimes(1);
    expect(mocks.showWaylandRefusalNotice).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("cancelled");
  });

  test.each(["ipc", "rpc"] as const)("only a local trigger can request direct capture (%s)", async (principal) => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
    mocks.getAllDisplays.mockReturnValue([{ id: 1 }]);
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    await interactive("auto", principal);
    expect(mocks.pickRegion).toHaveBeenCalledWith(expect.objectContaining({
      userInitiated: principal === "ipc"
    }));
  });

  test("refuses a multi-display Wayland session without showing a selector", async () => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
    const result = await interactive();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("capture");
      expect(result.error.code).toBe("wayland_selector_unsupported");
      // The message is what the user reads in the notice dialog, so it has
      // to name a way forward, not just a refusal.
      expect(result.error.message).toContain("Full Screen");
      expect(result.error.message).toContain("X11");
    }
    expect(mocks.pickRegion).not.toHaveBeenCalled();
  });

  test("refuses modes that require the PwrSnap selector on multi-display Wayland", async () => {
    for (const mode of ["auto", "region", "timed"] as const) {
      setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
      const result = await interactive(mode);
      expect(result.ok, `mode ${mode}`).toBe(false);
      if (!result.ok) expect(result.error.code, `mode ${mode}`).toBe("wayland_selector_unsupported");
    }
    // Timed mode must not have spent its countdown before refusing.
    expect(mocks.pickRegion).not.toHaveBeenCalled();
  });

  test("the user is told — a silent refusal is a dead button", async () => {
    // The regression this pins: the Library's Quick Capture button dispatches
    // over IPC and voids the promise, so when the explanation lived on the
    // trigger helper instead of on the refusal, pressing it did nothing at
    // all. Whatever else changes here, something must reach the screen.
    setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
    await interactive();
    expect(mocks.showWaylandRefusalNotice).toHaveBeenCalledTimes(1);
  });

  test("a programmatic caller gets the Result and no dialog", async () => {
    // An agent over RPC (or MCP, which the bus stops even earlier for want
    // of a local-agent context) has nobody in front of it to dismiss a
    // modal, and a dialog nobody answers would hold the notice's
    // re-entrancy guard shut for every later human trigger.
    setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
    const result = await interactive("auto", "rpc");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("wayland_selector_unsupported");
    expect(mocks.showWaylandRefusalNotice).not.toHaveBeenCalled();
  });

  test("an X11 session is left alone — it reaches the selector", async () => {
    setSession("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" });
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    const result = await interactive();

    expect(mocks.pickRegion).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("cancelled");
  });

  test("an unrecognisable Linux environment keeps region capture", async () => {
    // Failing open is deliberate: a detection miss on X11 would delete a
    // working feature, while a miss on Wayland still fails legibly at the
    // grab-geometry check instead of painting a misaligned selector.
    setSession("linux", {});
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    await interactive();
    expect(mocks.pickRegion).toHaveBeenCalledTimes(1);
  });

  test("a stray WAYLAND_DISPLAY does not disable region capture off Linux", async () => {
    setSession("darwin", { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" });
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    await interactive();
    expect(mocks.pickRegion).toHaveBeenCalledTimes(1);
  });
});

test("the system picker saves exactly the accepted selections and releases the dock after every outcome", async () => {
  setSession("linux", { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
  const bytes = Buffer.from("selected region");
  mocks.pickWaylandScreenshot
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("desktop unavailable"))
    .mockResolvedValueOnce(Buffer.from("unrequested whole desktop"))
    .mockResolvedValueOnce(bytes);
  mocks.confirmWaylandScreenshot.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  mocks.ingest.mockResolvedValue({ tempPath: "/tmp/owned.png", devicePixelRatio: 1 });
  mocks.persist.mockResolvedValue({ ok: true, value: { id: "picked" } });
  for (const outcome of ["cancelled", "system_picker_failed", "cancelled", "success"]) {
    await interactive();
    const choose = mocks.showWaylandRefusalNotice.mock.calls.at(-1)![0];
    expect(mocks.pickWaylandScreenshot).toHaveBeenCalledTimes(mocks.release.mock.calls.length);
    const result = await choose();
    if (outcome === "success") {
      expect(result).toMatchObject({ ok: true, value: { id: "picked" } });
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: outcome } });
      expect(mocks.ingest).not.toHaveBeenCalled();
      expect(mocks.persist).not.toHaveBeenCalled();
    }
  }
  expect(mocks.release).toHaveBeenCalledTimes(4);
  expect(mocks.confirmWaylandScreenshot.mock.calls).toEqual([
    [Buffer.from("unrequested whole desktop")], [bytes]
  ]);
  expect(mocks.ingest).toHaveBeenCalledExactlyOnceWith(bytes, expect.any(Function));
  expect(mocks.persist).toHaveBeenCalledExactlyOnceWith("/tmp/owned.png", null, { devicePixelRatio: 1 });
  expect(mocks.float).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "show-loaded", captureId: "picked" }));
  expect(mocks.pickRegion).not.toHaveBeenCalled();
});

test.each(["ipc", "rpc"] as const)("X11 window enumeration failure explains the limitation to %s", async (principal) => {
  setSession("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" });
  mocks.pickRegion.mockResolvedValueOnce({ ok: false, reason: "window_unavailable" });
  const result = await interactive("window", principal);
  expect(result).toMatchObject({ ok: false, error: { code: "window_unavailable", message: expect.stringMatching(/Wnck/i) } });
  expect(mocks.warning).toHaveBeenCalledTimes(principal === "ipc" ? 1 : 0);
  expect(mocks.persist).not.toHaveBeenCalled();
});

describe("single-display GNOME window snapping", () => {
  let persisted: Record<string, unknown>;
  beforeEach(() => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland" });
    resetSnappingOfferForTests();
    mocks.gnome = true;
    mocks.getAllDisplays.mockReturnValue([{ id: 1 }]);
    mocks.setup.mockResolvedValue("missing");
    mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
    mocks.pickWaylandScreenshot.mockResolvedValue(null);
    mocks.warning.mockResolvedValue({ response: 0 });
    persisted = {};
    mocks.readDesktopSettings.mockImplementation(async () => ({
      recording: { ...settingsWith("snap").recording, ...persisted }
    }));
    bus.register("settings:write", async patch => {
      const checked = validateSettingsWrite(patch);
      if (!checked.ok) return { ok: false, error: checked.error };
      persisted = { ...persisted, ...checked.value.recording };
      return { ok: true, value: await mocks.readDesktopSettings() };
    });
  });
  afterEach(() => {
    mocks.gnome = false;
    bus.unregister("settings:write");
  });

  async function quick() {
    const result = interactive();
    await vi.runAllTimersAsync();
    await result;
  }

  async function replayLogin(acceptInstall: boolean, restarts: boolean[]) {
    resetSnappingOfferForTests();
    persisted = {};
    mocks.setup.mockClear().mockResolvedValueOnce("missing").mockResolvedValue("pending-login");
    mocks.warning.mockClear().mockResolvedValueOnce({ response: acceptInstall ? 2 : 0 })
      .mockResolvedValue({ response: 0 });
    await quick();
    const shown = mocks.warning.mock.calls.length;
    let discovered = false;
    for (const login of restarts) {
      // Restarting PwrSnap keeps the same Shell. Signing in discovers the
      // local install but does not grant permission to enable it.
      resetSnappingOfferForTests();
      discovered ||= login && acceptInstall;
      mocks.setup.mockResolvedValue(!acceptInstall ? "missing" : discovered ? "disabled" : "pending-login");
      await quick();
      expect(mocks.warning.mock.calls.length - shown).toBe(discovered ? 1 : 0);
      if (discovered) expect(mocks.warning.mock.calls.at(-1)![0].buttons).toContain("Enable Extension");
      expect(mocks.setup.mock.calls.filter(([action]) => action !== "status"))
        .toEqual(acceptInstall ? [["install"]] : []);
    }
  }

  test("install → new login → Quick Capture offers enable once, without silently enabling", async () => {
    vi.useFakeTimers();
    try {
      await replayLogin(true, [true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("only a completed login resumes setup, and a declined offer stays dismissed", async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        replayLogin), { numRuns: 100 });
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([true, false])("only an explicit install supersedes an earlier skip (install = %s)", async install => {
    persisted = { windowSnappingPrompted: true };
    mocks.setup.mockResolvedValueOnce(install ? "missing" : "pending-login").mockResolvedValue("pending-login");
    mocks.warning.mockResolvedValueOnce({ response: install ? 2 : 0 });
    await interactive("window");
    resetSnappingOfferForTests();
    mocks.setup.mockResolvedValue("disabled");
    mocks.warning.mockClear();
    await interactive();
    expect(mocks.warning).toHaveBeenCalledTimes(install ? 1 : 0);
  });

  test.each(["error", "unavailable"])("a Window probe returning %s preserves post-login setup", async state => {
    for (const response of [0, 1]) {
      resetSnappingOfferForTests();
      persisted = {};
      mocks.setup.mockResolvedValueOnce("missing").mockResolvedValueOnce("pending-login")
        .mockResolvedValueOnce(state).mockResolvedValue("disabled");
      mocks.warning.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 0 })
        .mockResolvedValueOnce({ response });
      await interactive();
      await interactive("window");
      resetSnappingOfferForTests();
      mocks.warning.mockClear();
      await interactive();
      expect(mocks.warning).toHaveBeenCalledOnce();
      expect(mocks.warning.mock.calls[0]![0].buttons).toContain("Enable Extension");
    }
  });

  test("a stale socket cannot suppress the first Enable offer", async () => {
    mocks.companion.mockResolvedValue(true);
    mocks.setup.mockResolvedValue("disabled");
    await interactive();
    await interactive();
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.warning.mock.calls[0]![0].buttons).toContain("Enable Extension");
    expect(mocks.setup.mock.calls).toEqual([["status"]]);
  });

  test.each([8, 16, 32])("an active companion needs only one setup check across %i captures", async count => {
    mocks.companion.mockResolvedValue(true);
    mocks.layout.mockResolvedValue({ windows: [] });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < count; i++) await quick();
      expect(mocks.pickRegion).toHaveBeenCalledTimes(count);
      expect(mocks.setup).not.toHaveBeenCalled();
      expect([mocks.layout.mock.calls.length, mocks.readDesktopSettings.mock.calls.length])
        .toEqual([1, count + 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(["cancelled", "window_unavailable"])("recovery resumes once even if the retry returns %s", async reason => {
    mocks.companion.mockResolvedValue(true);
    mocks.pickRegion.mockResolvedValueOnce({ ok: false, reason: "window_unavailable" })
      .mockResolvedValue({ ok: false, reason });
    mocks.setup.mockResolvedValueOnce("disabled").mockResolvedValue("ready");
    mocks.warning.mockResolvedValue({ response: 2 });
    await interactive("window");
    expect(mocks.pickRegion.mock.calls.map(([args]) => args.mode)).toEqual(["window", "window"]);
    expect(mocks.setup.mock.calls).toEqual([["status"], ["enable"]]);
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
  });

  test("a failed settings Result cannot repeat an offer or block explicit setup", async () => {
    bus.unregister("settings:write");
    bus.register("settings:write", async () => ({
      ok: false, error: { kind: "settings", code: "read_only", message: "read only" }
    }));
    mocks.warning.mockResolvedValue({ response: 1 });
    await interactive();
    await interactive();
    expect(mocks.pickRegion).toHaveBeenCalledTimes(2);
    expect(mocks.warning).toHaveBeenCalledOnce();
    mocks.warning.mockResolvedValue({ response: 0 });
    await interactive("window");
    expect(mocks.warning).toHaveBeenCalledTimes(2);
  });

  test.each(["unsupported", "error", "unavailable"])("bounds %s checks across capture bursts", async state => {
    mocks.setup.mockResolvedValue(state);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const counts = [];
      for (let i = 1; i <= 16; i++) {
        await interactive();
        if ([4, 8, 16].includes(i)) counts.push(mocks.setup.mock.calls.length);
      }
      expect(mocks.pickRegion).toHaveBeenCalledTimes(16);
      expect(counts).toEqual([1, 1, 1]);
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(Date.now() + 120_000);
        await interactive();
      }
      expect(mocks.setup).toHaveBeenCalledTimes(state === "unsupported" ? 1 : 2);
      expect(mocks.warning).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("skip once keeps Quick Capture usable without ever opening a list", async () => {
    mocks.warning.mockResolvedValue({ response: 1 });
    await interactive();
    await interactive();
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.warning.mock.calls[0]![0].detail).toMatch(/hover/i);
    expect(mocks.setup.mock.calls).toEqual([["status"]]);
    expect(mocks.pickRegion).toHaveBeenCalledTimes(2);
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
  });

  test.each(["auto", "window"] as const)("install from %s explains the pending login", async mode => {
    mocks.setup.mockResolvedValueOnce("missing").mockResolvedValue("pending-login");
    mocks.warning.mockResolvedValueOnce({ response: 2 }).mockResolvedValue({ response: 0 });
    await interactive(mode);
    expect(mocks.setup.mock.calls).toEqual([["status"], ["install"]]);
    expect(mocks.warning.mock.calls[1]![0].detail).toMatch(/sign out/i);
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
  });

  test.each(["missing", "pending-login", "enabled-next-login", "disabled", "unavailable", "error", "ready"])(
    "%s never opens the system list without a separate choice", async state => {
      mocks.setup.mockResolvedValue(state);
      mocks.companion.mockResolvedValue(state === "ready");
      mocks.pickRegion.mockResolvedValue({ ok: false, reason: "window_unavailable" });
      await interactive("window");
      expect(mocks.warning).toHaveBeenCalledOnce();
      expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
      mocks.warning.mockResolvedValue({ response: 1 });
      await interactive("window");
      expect(mocks.pickWaylandScreenshot).toHaveBeenCalledExactlyOnceWith("window");
    });

  test("a first Window decision also dismisses the Quick Capture offer", async () => {
    mocks.warning.mockResolvedValue({ response: 0 });
    await interactive("window");
    await interactive();
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.pickRegion).toHaveBeenCalledOnce();
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
  });

  test("an explicit enable continues directly into window selection", async () => {
    mocks.warning.mockResolvedValue({ response: 2 });
    mocks.setup.mockResolvedValueOnce("disabled").mockResolvedValue("ready");
    await interactive("window");
    expect(mocks.setup.mock.calls).toEqual([["status"], ["enable"]]);
    expect(mocks.pickRegion).toHaveBeenCalledWith(expect.objectContaining({ mode: "window" }));
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
  });

  test("other entry points never initiate setup", async () => {
    await interactive("auto", "rpc");
    await interactive("region");
    mocks.companion.mockResolvedValue(true);
    mocks.layout.mockResolvedValue({ windows: [] });
    await interactive();
    await interactive("window");
    expect(mocks.setup).not.toHaveBeenCalled();
    expect(mocks.warning).not.toHaveBeenCalled();
  });

  async function replayDelayedProbe(overlaps: ("auto" | "window")[]) {
    resetSnappingOfferForTests();
    persisted = {};
    vi.clearAllMocks();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<null>(resolve => { release = () => resolve(null); });
    mocks.layout.mockImplementationOnce(() => { entered(); return pending; });
    const first = interactive();
    await started;
    // The first Quick Capture is waiting for a stale socket. A second
    // entry point can finish before that socket responds.
    try {
      await Promise.all(overlaps.map(mode => interactive(mode)));
    } finally {
      release();
      await first;
    }
    // Cancelling the only offer must leave no selector behind.
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.pickRegion).not.toHaveBeenCalled();
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
    expect(mocks.layout).toHaveBeenCalledOnce();
    expect(mocks.readDesktopSettings).toHaveBeenCalledTimes(2); // preflight and saved decision
  }

  test("a slow first Quick Capture cannot reopen selection after a concurrent cancellation", async () => {
    await replayDelayedProbe(["auto"]);
  });

  test("one setup owner across overlapping tray and Library requests", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom("auto" as const, "window" as const), { minLength: 1, maxLength: 8 }),
      replayDelayedProbe
    ));
  });

  test.each([8, 16, 32])("one cold preflight for %i simultaneous Quick Captures", async count => {
    await Promise.all(Array.from({ length: count }, () => interactive()));
    expect([mocks.layout.mock.calls.length, mocks.readDesktopSettings.mock.calls.length,
      mocks.setup.mock.calls.length, mocks.warning.mock.calls.length, mocks.pickRegion.mock.calls.length])
      .toEqual([1, 2, 1, 1, 0]);
  });

  test("concurrent Quick Capture and Window requests have only one prompt owner", async () => {
    await Promise.all([interactive(), interactive("window")]);
    expect(mocks.warning).toHaveBeenCalledOnce();
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
    expect(mocks.pickRegion).not.toHaveBeenCalled();
  });
});

describe("Wayland window picker", () => {
  test.each([
    { displays: 1, active: true, reason: "cancelled", portal: false },
    { displays: 1, active: true, reason: "window_unavailable", portal: true },
    { displays: 1, active: false, reason: "cancelled", portal: true },
    { displays: 2, active: true, reason: "cancelled", portal: true }
  ])("companion routing follows display and picker availability %o", async ({ displays, active, reason, portal }) => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland" });
    mocks.getAllDisplays.mockReturnValue(Array.from({length: displays}, (_, id) => ({ id })));
    mocks.companion.mockResolvedValue(active);
    mocks.pickRegion.mockResolvedValue({ ok: false, reason });
    mocks.pickWaylandScreenshot.mockResolvedValue(null);
    await interactive("window");
    expect(mocks.pickRegion).toHaveBeenCalledTimes(active && displays === 1 ? 1 : 0);
    expect(mocks.pickWaylandScreenshot).toHaveBeenCalledTimes(portal ? 1 : 0);
    expect(mocks.warning).not.toHaveBeenCalled();
  });

  test("the portal cannot open over another entry point's selector", async () => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland" });
    mocks.getAllDisplays.mockReturnValue([{ id: 1 }]);
    mocks.selectorBusy = true;
    try {
      const result = await interactive("window");
      expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(mocks.warning).not.toHaveBeenCalled();
    } finally {
      mocks.selectorBusy = false;
    }
  });

  test.each([1, 2])("only a verified window reaches the library on %i displays", async (count) => {
    setSession("linux", { WAYLAND_DISPLAY: "wayland-0" });
    mocks.getAllDisplays.mockReturnValue(Array.from({ length: count }, (_, id) => ({ id })));
    const frame = Buffer.from("selected window");
    mocks.pickWaylandScreenshot.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("not a window")).mockResolvedValueOnce(frame);
    mocks.ingest.mockResolvedValue({ tempPath: "/tmp/window.png", devicePixelRatio: 1 });
    mocks.persist.mockResolvedValue({ ok: true, value: { id: "window" } });
    for (const outcome of ["cancelled", "system_picker_failed", "success"]) {
      const result = await interactive("window");
      if (outcome === "success") {
        expect(result).toMatchObject({ ok: true, value: { kind: "snap", record: { id: "window" } } });
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: outcome } });
        expect(mocks.persist).not.toHaveBeenCalled();
        expect(mocks.warning).toHaveBeenCalledTimes(outcome === "cancelled" ? 0 : 1);
      }
    }
    expect(mocks.pickWaylandScreenshot.mock.calls).toEqual([["window"], ["window"], ["window"]]);
    expect(mocks.ingest).toHaveBeenCalledExactlyOnceWith(frame, expect.any(Function));
    expect(mocks.persist).toHaveBeenCalledExactlyOnceWith("/tmp/window.png", null, { devicePixelRatio: 1 });
    expect(mocks.release).toHaveBeenCalledTimes(3);
    expect(mocks.float).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "show-loaded", captureId: "window" }));
    expect(mocks.confirmWaylandScreenshot).not.toHaveBeenCalled();
    expect(mocks.showWaylandRefusalNotice).not.toHaveBeenCalled();
    expect(mocks.pickRegion).not.toHaveBeenCalled();
  });

  test("repeat clicks cannot queue a second prompt and RPC cannot open one", async () => {
    setSession("linux", { XDG_SESSION_TYPE: "wayland" });
    expect((await interactive("window", "rpc")).ok).toBe(false);
    expect(mocks.pickWaylandScreenshot).not.toHaveBeenCalled();
    mocks.pickWaylandScreenshot.mockResolvedValueOnce(null);
    const results = await Promise.all([interactive("window"), interactive("window")]);
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(mocks.pickWaylandScreenshot).toHaveBeenCalledExactlyOnceWith("window");
    expect(mocks.warning).not.toHaveBeenCalled();
  });
});

test.each(["window", "capture"])("a %s portal request excludes the other portal until cancellation", async first => {
  setSession("linux", { XDG_SESSION_TYPE: "wayland" });
  await interactive();
  const screenshot = mocks.showWaylandRefusalNotice.mock.calls.at(-1)![0];
  const windowPick = () => interactive("window");
  let cancel!: () => void;
  let opened!: () => void;
  const pending = new Promise<null>(resolve => { cancel = () => resolve(null); });
  const started = new Promise<void>(resolve => { opened = resolve; });
  mocks.pickWaylandScreenshot.mockImplementationOnce(() => {
    opened();
    return pending;
  }).mockResolvedValue(null);
  const owner = first === "window" ? windowPick() : screenshot();
  await started;
  const overlap = first === "window" ? screenshot() : windowPick();
  cancel();
  await Promise.all([owner, overlap]);
  expect(mocks.pickWaylandScreenshot).toHaveBeenCalledExactlyOnceWith(first);
  await windowPick();
  expect(mocks.pickWaylandScreenshot).toHaveBeenCalledTimes(2);
});

test.each(["auto", "window"] as const)("a display added during %s preflight changes the Wayland route", async mode => {
  setSession("linux", { XDG_SESSION_TYPE: "wayland" });
  mocks.getAllDisplays.mockReturnValue([{ id: 1 }]);
  mocks.companion.mockResolvedValue(true);
  mocks.readDesktopSettings.mockImplementationOnce(async () => {
    mocks.getAllDisplays.mockReturnValue([{ id: 1 }, { id: 2 }]);
    return settingsWith("snap");
  });
  mocks.pickWaylandScreenshot.mockResolvedValue(null);
  mocks.pickRegion.mockResolvedValue({ ok: false, reason: "cancelled" });
  await interactive(mode);
  expect(mocks.pickRegion).not.toHaveBeenCalled();
  expect(mocks.showWaylandRefusalNotice).toHaveBeenCalledTimes(mode === "auto" ? 1 : 0);
  expect(mocks.pickWaylandScreenshot).toHaveBeenCalledTimes(mode === "window" ? 1 : 0);
});
