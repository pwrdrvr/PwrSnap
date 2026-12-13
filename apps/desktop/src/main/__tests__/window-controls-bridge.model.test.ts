// Model-based and scaling tests for the Linux window-controls bridge.
//
// Broken promises verified here:
// 1. Non-chrome URLs (camera.html, data:, about:blank, empty URL, popover
//    stages) must never resolve as controllable windows or receive frame-state
//    sync pushes on did-finish-load.
// 2. applyWindowControl must guard minimize with isMinimizable() and maximize
//    with isMaximizable(), while still allowing unmaximize() if a window was
//    maximized externally by the window manager.
// 3. trackWindowFrameState must be idempotent per BrowserWindow: attaching it k
//    times must still emit at most 1 IPC per event (O(1) fanout, never k×),
//    and must push current state on did-finish-load for chrome windows while
//    never sending into destroyed windows or destroyed webContents.

import { BrowserWindow } from "electron";
import fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS, WINDOW_CHROME_STAGES } from "@pwrsnap/shared";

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

const CHROME_URLS = [
  "file:///app/renderer/index.html",
  "http://localhost:5173/",
  "http://localhost:5173/index.html",
  ...WINDOW_CHROME_STAGES.map((stage) => `file:///app/renderer/index.html#stage=${stage}`),
  "file:///app/renderer/index.html#stage=document&kind=changelog",
  "file:///app/renderer/index.html#stage=burst-review&burst=abc",
  "http://localhost:5173/#stage=settings&page=about"
] as const;

const NON_CHROME_URLS = [
  "",
  "about:blank",
  "data:text/html,",
  "data:text/html;charset=utf-8,%3Cdiv%3Ehi%3C%2Fdiv%3E",
  "file:///app/renderer/camera.html",
  "http://localhost:5173/camera.html",
  "file:///app/renderer/index.html#stage=tray",
  "file:///app/renderer/index.html#stage=float-over",
  "file:///app/renderer/index.html#stage=region",
  "file:///app/renderer/index.html#stage=recording-controller",
  "file:///app/renderer/index.html#stage=recording-frame",
  "file:///app/renderer/index.html#stage=permission-guide",
  "file:///app/renderer/index.html#stage=unknown"
] as const;

const ALL_URLS = [
  ...CHROME_URLS.map((url) => ({ url, chrome: true as const })),
  ...NON_CHROME_URLS.map((url) => ({ url, chrome: false as const }))
] as const;

type SimulatedWindowSpec = {
  url: string;
  chrome: boolean;
  minimizable: boolean;
  maximizable: boolean;
  initialMaximized: boolean;
};

type RealWindowHarness = {
  window: ControllableWindow & ObservableWindow & BrowserWindow;
  webContents: Electron.WebContents;
  emitWindow: (event: "maximize" | "unmaximize") => void;
  emitDidFinishLoad: () => void;
  setDestroyed: (value: boolean) => void;
  setContentsDestroyed: (value: boolean) => void;
  setMaximizedExternal: (value: boolean) => void;
  getState: () => {
    minimized: boolean;
    maximized: boolean;
    closed: boolean;
    destroyed: boolean;
    contentsDestroyed: boolean;
  };
  sent: Array<[string, unknown]>;
};

function createWindowHarness(spec: SimulatedWindowSpec): RealWindowHarness {
  let minimized = false;
  let maximized = spec.initialMaximized;
  let closed = false;
  let destroyed = false;
  let contentsDestroyed = false;

  const windowListeners = new Map<string, Array<() => void>>();
  const wcListeners = new Map<string, Array<() => void>>();
  const sent: Array<[string, unknown]> = [];

  const emit = (map: Map<string, Array<() => void>>, event: string): void => {
    for (const fn of [...(map.get(event) ?? [])]) fn();
  };

  const webContents = {
    getURL: () => spec.url,
    isDestroyed: () => contentsDestroyed,
    send: (channel: string, payload: unknown) => {
      if (contentsDestroyed) {
        throw new Error("Object has been destroyed");
      }
      sent.push([channel, payload]);
    },
    on: (event: string, listener: () => void) => {
      const list = wcListeners.get(event) ?? [];
      list.push(listener);
      wcListeners.set(event, list);
      return webContents;
    }
  } as unknown as Electron.WebContents;

  const window = {
    isDestroyed: () => destroyed,
    isMaximized: () => maximized,
    isMinimizable: () => spec.minimizable,
    isMaximizable: () => spec.maximizable,
    minimize: () => {
      minimized = true;
    },
    maximize: () => {
      maximized = true;
    },
    unmaximize: () => {
      maximized = false;
    },
    close: () => {
      closed = true;
    },
    on: (event: string, listener: () => void) => {
      const list = windowListeners.get(event) ?? [];
      list.push(listener);
      windowListeners.set(event, list);
      return window;
    },
    webContents
  } as unknown as ControllableWindow & ObservableWindow & BrowserWindow;

  return {
    window,
    webContents,
    emitWindow: (event) => emit(windowListeners, event),
    emitDidFinishLoad: () => emit(wcListeners, "did-finish-load"),
    setDestroyed: (value) => {
      destroyed = value;
    },
    setContentsDestroyed: (value) => {
      contentsDestroyed = value;
    },
    setMaximizedExternal: (value) => {
      maximized = value;
    },
    getState: () => ({ minimized, maximized, closed, destroyed, contentsDestroyed }),
    sent
  };
}

type OracleState = {
  chrome: boolean;
  minimizable: boolean;
  maximizable: boolean;
  minimized: boolean;
  maximized: boolean;
  closed: boolean;
  destroyed: boolean;
  contentsDestroyed: boolean;
  tracked: boolean;
  expectedSends: Array<[string, { maximized: boolean }]>;
};

type ModelAction =
  | { type: "track" }
  | { type: "control"; action: unknown }
  | { type: "read-state" }
  | { type: "wm-maximize" }
  | { type: "wm-unmaximize" }
  | { type: "did-finish-load" }
  | { type: "destroy-contents" }
  | { type: "destroy-window" };

function runReplay(spec: SimulatedWindowSpec, actions: readonly ModelAction[]): void {
  const fromWebContents = vi.mocked(BrowserWindow.fromWebContents);
  const harness = createWindowHarness(spec);
  fromWebContents.mockImplementation((sender) =>
    sender === harness.webContents ? harness.window : null
  );

  const oracle: OracleState = {
    chrome: spec.chrome,
    minimizable: spec.minimizable,
    maximizable: spec.maximizable,
    minimized: false,
    maximized: spec.initialMaximized,
    closed: false,
    destroyed: false,
    contentsDestroyed: false,
    tracked: false,
    expectedSends: []
  };

  for (const step of actions) {
    switch (step.type) {
      case "track": {
        trackWindowFrameState(harness.window);
        oracle.tracked = true;
        break;
      }
      case "control": {
        const resolved = controllableWindowFor(harness.webContents);
        if (oracle.chrome) {
          expect(resolved).toBe(harness.window);
        } else {
          expect(resolved).toBeNull();
        }
        if (resolved !== null) {
          applyWindowControl(resolved, step.action);
          if (!oracle.destroyed) {
            if (step.action === "minimize" && oracle.minimizable) {
              oracle.minimized = true;
            } else if (step.action === "toggle-maximize") {
              if (oracle.maximized) oracle.maximized = false;
              else if (oracle.maximizable) oracle.maximized = true;
            } else if (step.action === "close") {
              oracle.closed = true;
            }
          }
        }
        break;
      }
      case "read-state": {
        const resolved = controllableWindowFor(harness.webContents);
        const state = resolved === null ? null : windowFrameState(resolved);
        const expected =
          !oracle.chrome || oracle.destroyed ? null : { maximized: oracle.maximized };
        expect(state).toEqual(expected);
        break;
      }
      case "wm-maximize": {
        harness.setMaximizedExternal(true);
        oracle.maximized = true;
        harness.emitWindow("maximize");
        if (oracle.tracked && !oracle.destroyed && !oracle.contentsDestroyed) {
          oracle.expectedSends.push([EVENT_CHANNELS.windowFrameState, { maximized: true }]);
        }
        break;
      }
      case "wm-unmaximize": {
        harness.setMaximizedExternal(false);
        oracle.maximized = false;
        harness.emitWindow("unmaximize");
        if (oracle.tracked && !oracle.destroyed && !oracle.contentsDestroyed) {
          oracle.expectedSends.push([EVENT_CHANNELS.windowFrameState, { maximized: false }]);
        }
        break;
      }
      case "did-finish-load": {
        harness.emitDidFinishLoad();
        if (oracle.tracked && oracle.chrome && !oracle.destroyed && !oracle.contentsDestroyed) {
          oracle.expectedSends.push([
            EVENT_CHANNELS.windowFrameState,
            { maximized: oracle.maximized }
          ]);
        }
        break;
      }
      case "destroy-contents": {
        harness.setContentsDestroyed(true);
        oracle.contentsDestroyed = true;
        break;
      }
      case "destroy-window": {
        harness.setDestroyed(true);
        oracle.destroyed = true;
        break;
      }
    }

    expect(harness.getState()).toEqual({
      minimized: oracle.minimized,
      maximized: oracle.maximized,
      closed: oracle.closed,
      destroyed: oracle.destroyed,
      contentsDestroyed: oracle.contentsDestroyed
    });
    expect(harness.sent).toEqual(oracle.expectedSends);
  }
}

describe("window-controls-bridge model and scaling invariants", () => {
  test("random control, WM, reload, duplicate-track and teardown sequences match the oracle", () => {
    const specArb = fc.record({
      target: fc.constantFrom(...ALL_URLS),
      minimizable: fc.boolean(),
      maximizable: fc.boolean(),
      initialMaximized: fc.boolean()
    });
    const actionArb: fc.Arbitrary<ModelAction> = fc.oneof(
      fc.constant<ModelAction>({ type: "track" }),
      fc.constantFrom<unknown>(
        "minimize",
        "toggle-maximize",
        "close",
        "quit",
        "",
        null,
        undefined
      ).map((action): ModelAction => ({ type: "control", action })),
      fc.constant<ModelAction>({ type: "read-state" }),
      fc.constant<ModelAction>({ type: "wm-maximize" }),
      fc.constant<ModelAction>({ type: "wm-unmaximize" }),
      fc.constant<ModelAction>({ type: "did-finish-load" }),
      fc.constant<ModelAction>({ type: "destroy-contents" }),
      fc.constant<ModelAction>({ type: "destroy-window" })
    );

    fc.assert(
      fc.property(specArb, fc.array(actionArb, { minLength: 1, maxLength: 32 }), (rawSpec, actions) => {
        runReplay(
          {
            url: rawSpec.target.url,
            chrome: rawSpec.target.chrome,
            minimizable: rawSpec.minimizable,
            maximizable: rawSpec.maximizable,
            initialMaximized: rawSpec.initialMaximized
          },
          actions
        );
      }),
      { numRuns: 150 }
    );
  });

  test("scaling: duplicate trackWindowFrameState attaches stay O(1) across k = 1, 2, 4, 8, 16", () => {
    // Before WeakSet idempotency, attaching k times multiplied every maximize,
    // unmaximize and did-finish-load IPC by k.
    const counts: number[] = [];
    for (const k of [1, 2, 4, 8, 16]) {
      const harness = createWindowHarness({
        url: "file:///app/renderer/index.html#stage=settings",
        chrome: true,
        minimizable: true,
        maximizable: true,
        initialMaximized: false
      });
      for (let i = 0; i < k; i += 1) {
        trackWindowFrameState(harness.window);
      }
      harness.setMaximizedExternal(true);
      harness.emitWindow("maximize");
      harness.emitDidFinishLoad();
      harness.setMaximizedExternal(false);
      harness.emitWindow("unmaximize");
      counts.push(harness.sent.length);
    }
    expect(counts).toEqual([3, 3, 3, 3, 3]);
  });

  test("pinned: non-app URLs without a #stage hash are never controllable", () => {
    for (const url of [
      "file:///app/renderer/camera.html",
      "http://localhost:5173/camera.html",
      "data:text/html,",
      "about:blank",
      ""
    ]) {
      runReplay(
        {
          url,
          chrome: false,
          minimizable: true,
          maximizable: true,
          initialMaximized: false
        },
        [
          { type: "track" },
          { type: "did-finish-load" },
          { type: "control", action: "close" },
          { type: "control", action: "minimize" },
          { type: "control", action: "toggle-maximize" }
        ]
      );
    }
  });

  test("pinned: non-maximizable window still unmaximizes when maximized externally", () => {
    runReplay(
      {
        url: "file:///app/renderer/index.html#stage=local-agent-consent",
        chrome: true,
        minimizable: false,
        maximizable: false,
        initialMaximized: false
      },
      [
        { type: "control", action: "minimize" },
        { type: "control", action: "toggle-maximize" },
        { type: "wm-maximize" },
        { type: "control", action: "toggle-maximize" }
      ]
    );
  });
});
