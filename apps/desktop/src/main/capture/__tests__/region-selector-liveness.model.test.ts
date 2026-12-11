import { afterEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import type { ScreenSnapshot } from "../screen-snapshot";
import type { SelectorResult } from "../region-selector";

// Model test: a region selector can never keep the user's mouse.
//
// A selector window is full-screen, always on top and transparent; while
// it is visible and not click-through it takes every click on its
// display. The incident this pins: a two-display session whose renderers
// had stopped working (no crash, no navigation, just no React tree
// answering) kept both windows up for minutes, ignored Escape, and the
// capture hotkey was suppressed as "already active". Only killing the
// process got the mouse back.
//
// Promise, checked after every 100 ms of fake time:
//   1. LIVENESS. A window whose renderer is dead (silently, or by crash)
//      is not both visible and taking mouse events for longer than
//      LIVENESS_BOUND_MS.
//   2. USER ACTION. After the user presses Escape or the capture hotkey,
//      every window that was blocking at that moment stops blocking
//      within USER_BOUND_MS — whatever state its renderer is in — unless
//      the user started a new capture in between.
//   3. Every request settles exactly once, and after the drain no window
//      is blocking.
// The oracle is the fake windows' own visible / ignore-mouse flags and a
// renderer model that is either alive (answers everything) or dead
// (answers nothing). It knows nothing of the selector's phases.

const LIVENESS_BOUND_MS = 7_000;
const USER_BOUND_MS = 1_500;
const PING = "region-selector:liveness-ping";
const PONG = "region-selector:liveness-pong";

type Kind =
  | "start"
  | "capture"
  | "paint"
  | "clock"
  | "die"
  | "crash"
  | "escape"
  | "hotkey"
  | "commit"
  | "cancel"
  | "display"
  | "slow"
  | "unplug";

/** How the capture handler behaves once the selector settles: hide on time,
 *  hide late, or never (a wedged caller; only main's backstop can help). */
type Caller = "prompt" | "late" | "never";
type Action = { kind: Kind; target: number; ms: number; caller?: Caller };

const DISPLAYS = [
  { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
  { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
];

const h = vi.hoisted(() => ({
  /** The displays currently attached; `unplug` toggles the second. */
  attached: [] as typeof DISPLAYS,
  windows: [] as FakeWindow[],
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  shortcuts: new Map<string, () => void>(),
  screenListeners: new Map<string, (...args: unknown[]) => void>(),
  nextSnapshot: 0,
  scheduler: null as fc.Scheduler | null
}));

class FakeWindow {
  readonly id = 700 + h.windows.length;
  destroyed = false;
  visible = false;
  ignoreMouse = false;
  /** The renderer model. Dead = answers nothing, ever. */
  alive = true;
  /** A live renderer answers after this long (a busy main thread). */
  latencyMs = 0;
  displayId: number;
  /** The snapshot the renderer is drawing, once it has rendered it. */
  renderedUrl: string | null = null;
  /** First fake-time instant this window was seen dead and blocking. */
  deadBlockingSince: number | null = null;
  readonly events = new Map<string, (...args: unknown[]) => void>();
  readonly contentsEvents = new Map<string, (...args: unknown[]) => void>();
  readonly webContents = {
    id: this.id,
    focus: () => undefined,
    on: (name: string, callback: (...args: unknown[]) => void) => {
      this.contentsEvents.set(name, callback);
    },
    send: (channel: string, payload: { screenUrl?: string; key?: string; token?: string }) => {
      expect(this.destroyed, "a destroyed renderer cannot receive IPC").toBe(false);
      if (!this.alive) return;
      // A live renderer answers like IPC does: later, not inside send().
      if (channel === "region-selector:mode" && payload.screenUrl !== undefined) {
        this.renderedUrl = payload.screenUrl;
      } else if (channel === PING) {
        this.later(() => {
          if (!this.alive || this.destroyed) return;
          h.listeners.get(PONG)?.(event(this), { token: payload.token, screenUrl: this.renderedUrl });
        });
      } else if (channel === "region-selector:key" && payload.key === "Escape") {
        this.later(() => {
          if (!this.alive || this.destroyed || this.renderedUrl === null) return;
          h.listeners.get("region-selector:result")?.(event(this), {
            ok: false,
            screenUrl: this.renderedUrl
          });
        });
      }
    }
  };
  constructor(options: { x: number }) {
    this.displayId = options.x >= 1440 ? 2 : 1;
    h.windows.push(this);
  }
  later(fn: () => void): void {
    if (this.latencyMs > 0) setTimeout(fn, this.latencyMs);
    else void Promise.resolve().then(fn);
  }
  blocking(): boolean {
    return !this.destroyed && this.visible && !this.ignoreMouse;
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return !this.destroyed && this.visible; }
  isFocused() { return false; }
  on(name: string, callback: (...args: unknown[]) => void) { this.events.set(name, callback); }
  setTitle() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setSimpleFullScreen() {}
  setFullScreen() {}
  isSimpleFullScreen() { return false; }
  setBounds() {}
  setContentBounds() {}
  setIgnoreMouseEvents(ignore: boolean) { this.ignoreMouse = ignore; }
  getBounds() { return DISPLAYS.find((d) => d.id === this.displayId)!.bounds; }
  getContentBounds() { return this.getBounds(); }
  focus() {}
  blur() {}
  moveTop() {}
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() {
    if (this.destroyed) return;
    this.visible = false;
    this.destroyed = true;
    this.events.get("closed")?.();
  }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
}

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/selector-liveness" },
  BrowserWindow: Object.assign(function (options: { x: number }) { return new FakeWindow(options); }, {
    fromId: () => null
  }),
  screen: {
    getAllDisplays: () => h.attached,
    getDisplayNearestPoint: (p: { x: number }) =>
      (p.x >= 1440 ? h.attached.find((d) => d.id === 2) : undefined) ?? h.attached[0],
    getDisplayMatching: (b: { x: number }) => (b.x >= 1440 ? DISPLAYS[1] : DISPLAYS[0]),
    getCursorScreenPoint: () => ({ x: 20, y: 20 }),
    screenToDipRect: (_win: unknown, rect: unknown) => rect,
    on: (name: string, callback: (...args: unknown[]) => void) => {
      h.screenListeners.set(name, callback);
    },
    removeListener: (name: string) => h.screenListeners.delete(name)
  },
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => {
      h.shortcuts.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => h.shortcuts.delete(accelerator)
  },
  ipcMain: {
    on: (channel: string, callback: (event: unknown, payload: unknown) => void) => h.listeners.set(channel, callback),
    handle: () => undefined,
    removeHandler: () => undefined,
    removeAllListeners: (channel: string) => h.listeners.delete(channel)
  }
}));
vi.mock("../../window", () => ({ getPreloadPath: () => "/selector-liveness/preload.cjs" }));
vi.mock("../../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../../tray", () => ({ hideTrayPopoverIfVisible() {} }));
vi.mock("../../float-over", () => ({ setFloatOverState() {}, ensureFloatOverTopmost() {} }));
vi.mock("../../hotkeys/hotkey-recorder-suspension-instance", () => ({
  hotkeyRecorderSuspension: { registerParticipant() {} }
}));
vi.mock("../window-list", () => ({
  selfPidSet: () => new Set<number>(),
  boundsApproxEqual: () => false,
  listWindowsSnapshot: () => Promise.resolve({ windows: [], frontmostPid: 30, frontmostBundleId: "x" })
}));
vi.mock("../screen-snapshot", () => ({
  captureAndRegister: (displayId: number) =>
    h.scheduler!.schedule(Promise.resolve(), `capture:${displayId}`).then(
      () =>
        ({
          id: `snap-${++h.nextSnapshot}`,
          displayId,
          transport: "png-file",
          acquisition: { sourceBitmapBytes: 0, retainedBitmapBytes: 0, bitmapNormalizeMs: 0,
            mappingWriteBytes: 0, fullScreenPngEncodeCount: 1, fullScreenPngBytes: 1, fullScreenTempFileWriteBytes: 1 }
        }) satisfies ScreenSnapshot
    ),
  releaseSnapshot: () => Promise.resolve(),
  readSnapshotForRenderer() {},
  recordSnapshotCanvasUpload() {}
}));

function event(win: FakeWindow) {
  const mainFrame = { processId: 1, routingId: 2 };
  return { sender: { id: win.id, mainFrame, isDestroyed: () => win.destroyed }, senderFrame: mainFrame };
}
async function flush() { for (let i = 0; i < 30; ++i) await Promise.resolve(); }

type Obligation = { due: number; what: string };

async function exercise(scheduler: fc.Scheduler, actions: readonly Action[]): Promise<SelectorResult[]> {
  vi.useFakeTimers();
  vi.resetModules();
  Object.assign(h, { windows: [], nextSnapshot: 0, scheduler, attached: [...DISPLAYS] });
  h.listeners.clear();
  h.shortcuts.clear();
  h.screenListeners.clear();
  const selector = await import("../region-selector");
  const results: SelectorResult[] = [];
  let started = 0;
  let obligations: Obligation[] = [];
  const trace: string[] = [];
  // What happened during the latest session, so a `destroyed` result can be
  // told apart from the watchdog killing a healthy selector.
  type Session = { excused: boolean; committedPending: boolean };
  let session: Session | null = null;
  const falseKills: string[] = [];

  const check = (): void => {
    const now = Date.now();
    for (const win of h.windows) {
      // A committed selector waits for its caller to crop and hide it; its
      // renderer's job is done. That wait is bounded by main's backstop and
      // the hotkey, which rule 2 covers.
      if (win.blocking() && !win.alive && session?.committedPending !== true) {
        win.deadBlockingSince ??= now;
        expect(
          now - win.deadBlockingSince,
          `window ${win.id} (display ${win.displayId}) has a dead renderer and has taken the mouse ` +
            `for ${now - win.deadBlockingSince} ms\n${trace.join("\n")}`
        ).toBeLessThanOrEqual(LIVENESS_BOUND_MS);
      } else {
        win.deadBlockingSince = null;
      }
    }
    obligations = obligations.filter((obligation) => {
      if (now < obligation.due) return true;
      // Every window, not just those blocking at the time: a surface the
      // session reveals AFTER the user asked to leave counts too.
      for (const win of h.windows) {
        expect(
          win.blocking(),
          `window ${win.id} (display ${win.displayId}, renderer ${win.alive ? "alive" : "dead"}) ` +
            `still takes the mouse ${USER_BOUND_MS} ms after ${obligation.what}\n${trace.join("\n")}`
        ).toBe(false);
      }
      return false;
    });
  };
  const advance = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 100) {
      await vi.advanceTimersByTimeAsync(Math.min(100, left));
      await flush();
      check();
    }
  };
  const userActed = (what: string): void => {
    obligations.push({ due: Date.now() + USER_BOUND_MS, what });
  };

  try {
    selector.preWarmRegionSelector();
    await flush();
    for (const action of actions) {
      const live = h.windows.filter((w) => !w.destroyed && w.renderedUrl !== null);
      const win = live.length > 0 ? live[action.target % live.length] : undefined;
      trace.push(`${Date.now()}: ${action.kind}${win ? ` w${win.id}` : ""}${action.kind === "clock" ? ` ${action.ms}` : ""}`);
      switch (action.kind) {
        case "start": {
          started += 1;
          // A new capture supersedes what the user was waiting on.
          obligations = [];
          // A renderer that died while hidden cannot be detected until it is
          // shown, so a session that starts on one may be ended by the
          // watchdog; that is the recovery, not a false kill.
          const own: Session = {
            excused: h.windows.some((w) => !w.destroyed && (!w.alive || w.latencyMs >= 1_000)),
            committedPending: false
          };
          session = own;
          const caller = action.caller ?? "prompt";
          // The capture handler's contract: hide on commit, and on cancel
          // park the float-over, wait a frame, then hide. A late or wedged
          // caller does the same, slowly or never.
          void selector.pickRegion({ keepPwrSnapChrome: true }).then(async (result) => {
            results.push(result);
            if (!result.ok && result.reason === "destroyed" && !own.excused) {
              falseKills.push(`session ${results.length} destroyed with healthy renderers\n${trace.join("\n")}`);
            }
            if (result.ok) own.committedPending = true;
            if (caller === "never") return;
            await new Promise((resolve) => setTimeout(resolve, caller === "late" ? 5_000 : result.ok ? 0 : 50));
            if (selector.isSelectorInvocationCurrent(result.selectorInvocationId)) {
              selector.hideSelector(result.selectorInvocationId);
            }
            own.committedPending = false;
          });
          break;
        }
        case "capture":
          if (scheduler.count()) await scheduler.waitNext(1);
          break;
        case "paint":
          if (win?.alive === true) {
            h.listeners.get("region-selector:painted")?.(event(win), { screenUrl: win.renderedUrl });
          }
          break;
        case "clock":
          await advance(action.ms);
          break;
        case "die":
          if (win !== undefined) {
            win.alive = false;
            if (session) session.excused = true;
          }
          break;
        case "slow":
          // Answers slower than the Escape probe allow a kill; faster ones
          // must never cost the user their selection.
          if (win !== undefined) {
            win.latencyMs = action.ms;
            if (action.ms >= 1_000 && session) session.excused = true;
          }
          break;
        case "unplug": {
          if (session) session.excused = true;
          const second = DISPLAYS[1]!;
          h.attached = h.attached.some((d) => d.id === 2)
            ? h.attached.filter((d) => d.id !== 2)
            : [...h.attached, second];
          h.screenListeners.get(h.attached.some((d) => d.id === 2) ? "display-added" : "display-removed")?.();
          break;
        }
        case "crash":
          if (win !== undefined) {
            if (session) session.excused = true;
            win.alive = false;
            win.contentsEvents.get("render-process-gone")?.();
          }
          break;
        case "escape": {
          const escape = h.shortcuts.get("Escape");
          if (escape !== undefined) {
            if (session) session.excused = true;
            userActed("Escape");
            escape();
          }
          break;
        }
        case "hotkey":
          userActed("a capture-hotkey re-press");
          selector.cancelSelectorForUser("hotkey_repress");
          break;
        case "commit":
          if (win?.alive === true) {
            // Capturing is the user's latest choice; an earlier Escape no
            // longer describes what they want.
            obligations = [];
            h.listeners.get("region-selector:result")?.(event(win), {
              ok: true,
              screenUrl: win.renderedUrl,
              displayId: win.displayId,
              rect: { x: 10, y: 10, w: 200, h: 100 }
            });
          }
          break;
        case "cancel":
          if (win?.alive === true) {
            h.listeners.get("region-selector:result")?.(event(win), { ok: false, screenUrl: win.renderedUrl });
          }
          break;
        case "display":
          if (session) session.excused = true;
          h.screenListeners.get("display-metrics-changed")?.({}, h.attached[action.target % h.attached.length]);
          h.screenListeners.get("display-added")?.();
          break;
      }
      await flush();
      check();
    }
    // Drain: let every capture land and every bound expire.
    await scheduler.waitIdle();
    await advance(LIVENESS_BOUND_MS + 1_000);
    await scheduler.waitIdle();
    selector.hideSelector();
    await advance(1_000);
    expect(results, "every request settles exactly once").toHaveLength(started);
    expect(falseKills, "the watchdog never ends a session whose renderers answer").toEqual([]);
    expect(
      h.windows.filter((w) => w.blocking()).map((w) => w.id),
      `no window takes the mouse once every session ended\n${trace.join("\n")}`
    ).toEqual([]);
    return results;
  } finally {
    selector.disposeRegionSelector();
    vi.useRealTimers();
  }
}

const step = (kind: Kind, extra: Partial<Action> = {}): Action => ({ kind, target: 0, ms: 300, ...extra });

const platform = process.platform;
afterEach(() => { Object.defineProperty(process, "platform", { value: platform, configurable: true }); });

test.each(["darwin", "win32"])(
  "a session whose renderers never answer is taken down without any user action (%s)",
  async (targetPlatform) => {
    Object.defineProperty(process, "platform", { value: targetPlatform, configurable: true });
    // The incident: both renderers stop answering after they rendered the
    // mode, one display reveals on the paint timeout, and nobody acts.
    const results = await exercise(fc.schedulerFor([1, 2]), [
      step("start"), step("capture"), step("capture"),
      step("die", { target: 0 }), step("die", { target: 1 }),
      step("clock", { ms: 30_000 })
    ]);
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(false);
  }
);

test("Escape gets the mouse back from a renderer that cannot hear it", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("capture"), step("clock", { ms: 400 }),
    step("die", { target: 0 }), step("die", { target: 1 }),
    step("escape"), step("clock", { ms: 2_000 })
  ]);
});

test("Escape before a dead primary has revealed still ends the session", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  // The primary's renderer dies before it paints, so it waits out the
  // paint gate; the second display paints and is on screen first. Escape
  // goes to the primary — not yet on screen, and not answering.
  await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("die", { target: 0 }), step("capture"),
    step("paint", { target: 1 }), step("escape"), step("clock", { ms: 2_000 })
  ]);
});

test("an answer already in flight when Escape lands does not vouch for the renderer", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  // Shrunk from the generated search: a busy renderer answers 2.5 s late,
  // the user presses Escape, and the renderer dies right after. The answer
  // to the ping sent BEFORE the Escape must not count as hearing it.
  await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("capture"),
    step("slow", { target: 0, ms: 2_500 }), step("clock", { ms: 2_500 }),
    step("escape"), step("clock", { ms: 300 }), step("die", { target: 0 }), step("clock", { ms: 2_000 })
  ]);
});

test("a cancel lets clicks through at once, however late its caller hides it", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  // Shrunk from the generated search: the renderer handles Escape itself
  // and cancels, but the capture handler takes 5 s to hide the selector.
  await exercise(fc.schedulerFor([1, 2]), [
    step("start", { caller: "late" }), step("capture"), step("capture"), step("paint", { target: 0 }),
    step("escape"), step("clock", { ms: 2_000 })
  ]);
});

test("re-pressing the capture hotkey cancels a live selector", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const results = await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("capture"), step("clock", { ms: 400 }),
    step("hotkey"), step("clock", { ms: 500 })
  ]);
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ ok: false, reason: "cancelled" });
});

test("a healthy selector left open is not cancelled by the watchdog", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const results = await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("capture"), step("paint", { target: 0 }), step("paint", { target: 1 }),
    step("clock", { ms: 60_000 }), step("commit", { target: 0 })
  ]);
  expect(results).toHaveLength(1);
  expect(results[0]?.ok).toBe(true);
});

const weighted = (kind: Kind, weight: number) => ({ arbitrary: fc.constant(kind), weight });
const action = fc.record({
  kind: fc.oneof(
    weighted("start", 2), weighted("capture", 4), weighted("paint", 2), weighted("clock", 4),
    weighted("die", 3), weighted("crash", 1), weighted("escape", 3), weighted("hotkey", 1),
    weighted("commit", 1), weighted("cancel", 1), weighted("display", 1),
    weighted("slow", 2), weighted("unplug", 1)
  ),
  target: fc.nat(10),
  ms: fc.constantFrom(100, 300, 1_000, 2_500, 6_000),
  caller: fc.constantFrom<Caller>("prompt", "prompt", "late", "never")
});
// Every run opens a session first, so the rest of the sequence acts on one.
const openingFor = (caller: Caller): Action[] => [step("start", { caller }), step("capture"), step("capture")];

test.each(["darwin", "win32", "linux"])(
  "no generated session keeps the mouse (%s)",
  async (targetPlatform) => {
    Object.defineProperty(process, "platform", { value: targetPlatform, configurable: true });
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<Caller>("prompt", "late", "never"),
        fc.array(action, { minLength: 1, maxLength: 25 }),
        async (scheduler, caller, actions) => {
          await exercise(scheduler, [...openingFor(caller), ...actions]);
        }
      ),
      { numRuns: 120 }
    );
  },
  120_000
);
