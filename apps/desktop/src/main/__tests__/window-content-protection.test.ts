import { beforeEach, describe, expect, test, vi } from "vitest";

type WindowSpy = {
  setMinimumSize: ReturnType<typeof vi.fn>;
  setIgnoreMouseEvents: ReturnType<typeof vi.fn>;
  setAlwaysOnTop: ReturnType<typeof vi.fn>;
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>;
  setMenuBarVisibility: ReturnType<typeof vi.fn>;
  setContentProtection: ReturnType<typeof vi.fn>;
  excludedFromShownWindowsMenu: boolean;
  loadFile: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  webContents: {
    setVisualZoomLevelLimits: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  on: ReturnType<typeof vi.fn>;
};

const constructed: WindowSpy[] = [];

function makeWindowSpy(): WindowSpy {
  return {
    setMinimumSize: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setMenuBarVisibility: vi.fn(),
    setContentProtection: vi.fn(),
    excludedFromShownWindowsMenu: false,
    loadFile: vi.fn().mockResolvedValue(undefined),
    loadURL: vi.fn().mockResolvedValue(undefined),
    webContents: {
      setVisualZoomLevelLimits: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn()
    },
    on: vi.fn()
  };
}

vi.mock("electron", () => {
  class BrowserWindow {
    constructor() {
      const spy = makeWindowSpy();
      constructed.push(spy);
      // Return the spy instead of `this`. JS supports this — the
      // constructor's explicit object return supersedes the
      // default `this`. Lets us hand the production code a plain
      // object with vi.fn methods without bothering to type the
      // class to BrowserWindow's full surface.
      return spy as unknown as BrowserWindow;
    }
  }
  return {
    app: {
      getAppPath: () => "/fake/appPath",
      isPackaged: false
    },
    screen: {
      getPrimaryDisplay: () => ({
        workArea: { x: 0, y: 0, width: 1000, height: 800 }
      })
    },
    BrowserWindow
  };
});

vi.mock("../development-dock-icon", () => ({
  installDevelopmentDockIcon: vi.fn(),
  showDockWithDevelopmentIcon: vi.fn()
}));

vi.mock("../settings/startup-appearance", () => ({
  getStartupAppearanceArgs: () => [],
  getStartupBackgroundColor: () => "#000000",
  // window.ts reads STARTUP_BG_DARK for the Windows title-bar overlay color
  // (the win32 branch of platformWindowChrome runs on the Windows CI runner).
  STARTUP_BG_DARK: "#000000",
  STARTUP_BG_LIGHT: "#ffffff"
}));

vi.mock("../log", () => ({
  getMainLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  })
}));

beforeEach(() => {
  constructed.length = 0;
  vi.resetModules();
});

describe.each(["darwin", "win32", "linux"])("%s recording overlay visibility", (platform) => {
  test("only the macOS recorder owns exclusion of the HUD and frame", async () => {
    const original = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      const { createRecordingControllerWindow, createRecordingFrameWindow } = await import("../window");
      createRecordingControllerWindow();
      createRecordingFrameWindow({ x: 100, y: 100, width: 400, height: 300 });

      expect(constructed).toHaveLength(2);
      for (const spy of constructed) {
        if (platform === "darwin") {
          expect(spy.setContentProtection).not.toHaveBeenCalled();
        } else {
          expect(spy.setContentProtection).toHaveBeenCalledExactlyOnceWith(true);
          const load = spy.loadFile.mock.invocationCallOrder[0] ?? spy.loadURL.mock.invocationCallOrder[0];
          expect(spy.setContentProtection.mock.invocationCallOrder[0]).toBeLessThan(load!);
        }
      }
      expect(constructed[1]!.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    } finally {
      Object.defineProperty(process, "platform", { value: original, configurable: true });
    }
  });
});
