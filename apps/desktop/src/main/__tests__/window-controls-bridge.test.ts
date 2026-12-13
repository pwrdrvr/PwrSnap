// The Linux caption buttons are the only way to minimize, maximize or close a
// frameless Linux window from inside the app, so the two things that can go
// wrong silently are worth pinning: an action arriving over IPC that is not
// one of ours, and a glyph that stops following the window.

import { BrowserWindow } from "electron";
import { describe, expect, test, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: { handle: vi.fn() }
}));

import {
  applyWindowControl,
  controllableWindowFor,
  trackWindowFrameState,
  windowFrameState,
  type ControllableWindow,
  type ObservableWindow
} from "../window-controls-bridge";

function controllable(overrides: Partial<ControllableWindow> = {}): {
  window: ControllableWindow;
  calls: string[];
} {
  const calls: string[] = [];
  const window: ControllableWindow = {
    isDestroyed: () => false,
    isMaximized: () => false,
    isMinimizable: () => true,
    isMaximizable: () => true,
    minimize: () => void calls.push("minimize"),
    maximize: () => void calls.push("maximize"),
    unmaximize: () => void calls.push("unmaximize"),
    close: () => void calls.push("close"),
    ...overrides
  } as ControllableWindow;
  return { window, calls };
}

describe("applyWindowControl", () => {
  test("runs the three actions the buttons send", () => {
    const min = controllable();
    applyWindowControl(min.window, "minimize");
    expect(min.calls).toEqual(["minimize"]);

    const close = controllable();
    applyWindowControl(close.window, "close");
    expect(close.calls).toEqual(["close"]);
  });

  test("toggle-maximize reads the window, not the last click", () => {
    const restored = controllable({ isMaximized: () => false });
    applyWindowControl(restored.window, "toggle-maximize");
    expect(restored.calls).toEqual(["maximize"]);

    const maximized = controllable({ isMaximized: () => true });
    applyWindowControl(maximized.window, "toggle-maximize");
    expect(maximized.calls).toEqual(["unmaximize"]);
  });

  test("an unrecognized action does nothing at all", () => {
    // This arrives over IPC. `close()` must not be reachable by falling
    // through a switch, so the default arm is a return, not the last case.
    for (const action of [undefined, null, "quit", "CLOSE", 0, {}, ["close"]]) {
      const { window, calls } = controllable();
      applyWindowControl(window, action);
      expect(calls, JSON.stringify(action)).toEqual([]);
    }
  });

  test("a destroyed window is never touched", () => {
    const { window, calls } = controllable({ isDestroyed: () => true });
    applyWindowControl(window, "close");
    expect(calls).toEqual([]);
  });

  test("guards minimize with isMinimizable() and maximize with isMaximizable()", () => {
    const nonMin = controllable({ isMinimizable: () => false });
    applyWindowControl(nonMin.window, "minimize");
    expect(nonMin.calls).toEqual([]);

    const nonMax = controllable({ isMaximizable: () => false, isMaximized: () => false });
    applyWindowControl(nonMax.window, "toggle-maximize");
    expect(nonMax.calls).toEqual([]);

    // Externally maximized non-maximizable windows can still unmaximize.
    const externallyMaxed = controllable({ isMaximizable: () => false, isMaximized: () => true });
    applyWindowControl(externallyMaxed.window, "toggle-maximize");
    expect(externallyMaxed.calls).toEqual(["unmaximize"]);
  });
});

describe("windowFrameState", () => {
  test("reports the window's own maximize state", () => {
    expect(windowFrameState({ isDestroyed: () => false, isMaximized: () => true })).toEqual({
      maximized: true
    });
  });

  test("answers null for a destroyed window rather than guessing", () => {
    expect(windowFrameState({ isDestroyed: () => true, isMaximized: () => true })).toBeNull();
  });
});

describe("trackWindowFrameState", () => {
  function observable(
    maximized: () => boolean,
    destroyed = (): boolean => false,
    contentsDestroyed = (): boolean => false,
    url = "file:///app/index.html#stage=settings"
  ) {
    const handlers = new Map<string, Array<() => void>>();
    const wcHandlers = new Map<string, Array<() => void>>();
    const sent: Array<[string, unknown]> = [];
    const emit = (map: Map<string, Array<() => void>>, event: string): void => {
      for (const fn of map.get(event) ?? []) fn();
    };
    const window = {
      on: (event: string, handler: () => void) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return window;
      },
      isDestroyed: destroyed,
      isMaximized: maximized,
      webContents: {
        isDestroyed: contentsDestroyed,
        getURL: () => url,
        on: (event: string, handler: () => void) => {
          const list = wcHandlers.get(event) ?? [];
          list.push(handler);
          wcHandlers.set(event, list);
          return window.webContents;
        },
        send: (channel: string, payload: unknown) => void sent.push([channel, payload])
      }
    } as unknown as ObservableWindow;
    return {
      window,
      handlers,
      wcHandlers,
      emitWindow: (event: string) => emit(handlers, event),
      emitWebContents: (event: string) => emit(wcHandlers, event),
      sent
    };
  }

  test("pushes on the window's own maximize and unmaximize", () => {
    // The WM maximizes windows without going through our buttons — a
    // double-click on the drag region, Super+Up, a tiling keybind — so these
    // two events are the only honest account of what the glyph should draw.
    let maximized = false;
    const { window, handlers, emitWindow, sent } = observable(() => maximized);
    trackWindowFrameState(window);
    expect([...handlers.keys()].sort()).toEqual(["maximize", "unmaximize"]);

    maximized = true;
    emitWindow("maximize");
    maximized = false;
    emitWindow("unmaximize");

    expect(sent.map(([, payload]) => payload)).toEqual([{ maximized: true }, { maximized: false }]);
    // Per-window, never a broadcast: two windows can disagree about this.
    expect(new Set(sent.map(([channel]) => channel))).toEqual(
      new Set(["events:window:frame-state"])
    );
  });

  test("is idempotent per BrowserWindow so duplicate attach cannot multiply IPC sends", () => {
    let maximized = false;
    const { window, emitWindow, emitWebContents, sent } = observable(() => maximized);
    trackWindowFrameState(window);
    trackWindowFrameState(window);
    trackWindowFrameState(window);

    maximized = true;
    emitWindow("maximize");
    emitWebContents("did-finish-load");
    expect(sent).toEqual([
      ["events:window:frame-state", { maximized: true }],
      ["events:window:frame-state", { maximized: true }]
    ]);
  });

  test("re-syncs chrome windows on did-finish-load but stays quiet for non-chrome documents", () => {
    const chrome = observable(() => true, () => false, () => false, "file:///app/index.html#stage=logs");
    trackWindowFrameState(chrome.window);
    chrome.emitWebContents("did-finish-load");
    expect(chrome.sent).toEqual([["events:window:frame-state", { maximized: true }]]);

    const bakePool = observable(() => false, () => false, () => false, "data:text/html,%3Cdiv%3E%3C%2Fdiv%3E");
    trackWindowFrameState(bakePool.window);
    bakePool.emitWebContents("did-finish-load");
    expect(bakePool.sent).toEqual([]);
  });

  test("does not send into a destroyed window", () => {
    const { window, emitWindow, emitWebContents, sent } = observable(() => true, () => true);
    trackWindowFrameState(window);
    emitWindow("maximize");
    emitWebContents("did-finish-load");
    expect(sent).toEqual([]);
  });

  test("does not send into a live window whose webContents is gone", () => {
    // A reloading or crashed renderer destroys its webContents while the
    // BrowserWindow lives on, and `send` on a destroyed webContents throws —
    // from inside an Electron event handler, where there is no caller to catch
    // it. `isDestroyed()` on the window alone does not see that.
    const { window, emitWindow, emitWebContents, sent } = observable(
      () => true,
      () => false,
      () => true
    );
    trackWindowFrameState(window);
    emitWindow("maximize");
    emitWebContents("did-finish-load");
    expect(sent).toEqual([]);
  });
});

describe("controllableWindowFor", () => {
  // Every renderer in the process can reach these channels; only the six that
  // paint a title bar may act on their window. The popovers must not be
  // closeable this way — destroying the recording HUD mid-take is the class of
  // intrusion AGENTS.md forbids, and it would take one bug in one renderer.
  const fromWebContents = vi.mocked(BrowserWindow.fromWebContents);

  function sender(url: string): Electron.WebContents {
    return { getURL: () => url } as unknown as Electron.WebContents;
  }

  function windowFor(url: string): BrowserWindow | null {
    const window = {} as BrowserWindow;
    fromWebContents.mockReturnValue(window);
    const resolved = controllableWindowFor(sender(url));
    return resolved === null ? null : (expect(resolved).toBe(window), resolved);
  }

  test.each([
    ["file:///app/index.html", "library (no hash at all)"],
    ["http://localhost:5173/", "library (dev server root)"],
    ["file:///app/index.html#stage=library", "library"],
    ["file:///app/index.html#stage=settings", "settings"],
    ["file:///app/index.html#stage=sizzle", "sizzle"],
    ["file:///app/index.html#stage=logs", "logs"],
    ["file:///app/index.html#stage=document", "document"],
    ["file:///app/index.html#stage=local-agent-consent", "consent"],
    ["file:///app/index.html#stage=burst-review&burst=1", "burst review"]
  ])("%s resolves — %s paints caption buttons", (url) => {
    expect(windowFor(url)).not.toBeNull();
  });

  test.each([
    ["", "empty URL"],
    ["about:blank", "blank document"],
    ["data:text/html,", "focus-sink / tray-menu-anchor"],
    ["file:///app/camera.html", "camera worker"],
    ["http://localhost:5173/camera.html", "dev camera worker"],
    ["file:///app/index.html#stage=tray", "tray popover"],
    ["file:///app/index.html#stage=float-over", "float-over toast"],
    ["file:///app/index.html#stage=region", "region selector"],
    ["file:///app/index.html#stage=recording-controller", "recording HUD"],
    ["file:///app/index.html#stage=recording-frame", "recording frame"],
    ["file:///app/index.html#stage=permission-guide", "permission guide"],
    ["file:///app/index.html#stage=not-a-stage", "an unknown stage"]
  ])("%s is refused — %s paints none", (url) => {
    expect(windowFor(url)).toBeNull();
  });

  test("a webContents with no window of its own is refused", () => {
    // A destroyed window, or a webview: nothing to act on.
    fromWebContents.mockReturnValue(null);
    expect(controllableWindowFor(sender("file:///app/index.html"))).toBeNull();
  });
});
