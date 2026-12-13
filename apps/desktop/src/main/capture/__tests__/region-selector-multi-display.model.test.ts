import { afterEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import {
  BURST_FPS_CHOICES,
  stepChoice,
  type RecordingDevicePreference,
  type SelectorChooserState,
  type SelectorTerminalAction
} from "@pwrsnap/shared";
import type { ScreenSnapshot } from "../screen-snapshot";
import type { SelectorResult } from "../region-selector";

// Model test for a selector session spanning two displays.
//
// Promise: every frozen snapshot a session acquires — the primary
// display's and each secondary's, including one whose capture lands
// after the session ended — is either handed to exactly one consumer
// (`screenSnapshotId` + `extraSnapshots` of a committed result) or
// released by the selector, exactly once; a handed-over snapshot is
// still alive when the consumer gets it; and every request settles once.
// The oracle is a strict native registry; it knows nothing of the
// selector's surfaces, phases or pick merging.
//
// Second promise (the chooser model, below): across picks on either
// display, pointer moves, mode changes, source toggles, Escape and commit,
// (1) at most one display's selector offers the Snap / Burst / Record
// chooser, and at most one microphone and one camera are open, at every
// step — with main's messages to the two renderers delivered in any order,
// because they are separate processes; (2) the display the user commits
// from offers Record and Burst whenever its picks would allow them
// (`recordUsable` / `burstUsable`); and (3) what the user chose there is
// what they chose last, wherever they chose it.

type Action = {
  kind: "start" | "capture" | "paint" | "clock" | "report" | "commit" | "cancel" | "hide";
  target: number;
  merge: boolean;
  ids: number[];
  /** Output shape the renderer reports/commits; absent = the original
   *  windows/rectangle choice keyed on `merge`. */
  mode?: "windows" | "rectangle" | "set" | undefined;
};

const DISPLAYS = [
  { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
  { id: 2, bounds: { x: 1440, y: -100, width: 1920, height: 1080 }, scaleFactor: 1 }
];

const h = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  registry: new Set<string>(),
  released: new Set<string>(),
  pendingCaptures: [] as Array<() => void>,
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  nextSnapshot: 0,
  scheduler: null as fc.Scheduler | null,
  focused: null as number | null,
  /** Chooser grants and revokes main has sent: the hand-off's work count. */
  chooserSent: 0,
  oneDisplay: false,
  displayAdded: null as (() => void) | null
}));

type ModeSeen = { screenUrl: string; displayId: number };

/** The renderer's side of the chooser, as the chooser model plays it:
 *  what `RegionSelector` does with the mode signal, the grant and revoke,
 *  and the user's keys. */
type FakeRenderer = {
  /** `payload.chooserHeld !== false`, then grants and revokes. */
  held: boolean;
  quick: "ask" | "snap" | "record";
  burstOffered: boolean;
  choice: SelectorChooserState;
  picks: number[];
  peers: number;
};

class FakeWindow {
  readonly id = 500 + h.windows.length;
  destroyed = false;
  visible = false;
  displayId: number;
  mode: ModeSeen | null = null;
  renderer: FakeRenderer | null = null;
  /** Main → renderer chooser messages not yet delivered. Another process:
   *  the model delivers them when it chooses. */
  readonly inbox: Array<{ screenUrl: string; held: boolean; state?: SelectorChooserState }> = [];
  readonly events = new Map<string, (...args: unknown[]) => void>();
  readonly webContents = {
    id: this.id,
    focus: () => undefined,
    on: () => undefined,
    send: (channel: string, payload: Record<string, unknown> & { screenUrl?: string }) => {
      expect(this.destroyed, "a destroyed renderer cannot receive IPC").toBe(false);
      if (channel === "region-selector:mode" && payload.screenUrl !== undefined) {
        const id = payload.screenUrl.replace("pwrsnap-screen://r/", "");
        expect(h.registry.has(id), "a mode signal must name a live snapshot").toBe(true);
        this.mode = { screenUrl: payload.screenUrl, displayId: this.displayId };
        this.renderer = seedRenderer(payload);
        this.inbox.length = 0;
      } else if (channel === "region-selector:chooser") {
        h.chooserSent += 1;
        this.inbox.push(payload as FakeWindow["inbox"][number]);
      } else if (channel === "region-selector:peer-picks" && this.renderer !== null) {
        if (payload.screenUrl !== this.mode?.screenUrl) return;
        const r = this.renderer;
        if (payload.dropAll === true) r.picks = [];
        else if (Array.isArray(payload.drop)) r.picks = r.picks.filter((p) => !(payload.drop as number[]).includes(p));
        r.peers = (payload.picks as unknown[]).length;
      }
    }
  };
  constructor(options: { x: number }) {
    this.displayId = options.x >= 1440 ? 2 : 1;
    h.windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isFocused() { return h.focused === this.id; }
  on(name: string, callback: (...args: unknown[]) => void) { this.events.set(name, callback); }
  setTitle() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setSimpleFullScreen() {}
  setFullScreen() {}
  isSimpleFullScreen() { return false; }
  setBounds() {}
  setContentBounds() {}
  getBounds() { return DISPLAYS.find((d) => d.id === this.displayId)!.bounds; }
  getContentBounds() { return this.getBounds(); }
  focus() { h.focused = this.id; }
  blur() { if (h.focused === this.id) h.focused = null; }
  moveTop() {}
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  isVisible() { return this.visible; }
  setIgnoreMouseEvents() {}
  destroy() {
    this.visible = false;
    this.destroyed = true;
    if (h.focused === this.id) h.focused = null;
    this.events.get("closed")?.();
  }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
}

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/selector-multi" },
  BrowserWindow: Object.assign(function (options: { x: number }) { return new FakeWindow(options); }, {
    fromId: () => null
  }),
  screen: {
    getAllDisplays: () => h.oneDisplay ? DISPLAYS.slice(0, 1) : DISPLAYS,
    getDisplayNearestPoint: (p: { x: number }) => (p.x >= 1440 ? DISPLAYS[1] : DISPLAYS[0]),
    getDisplayMatching: (b: { x: number }) => (b.x >= 1440 ? DISPLAYS[1] : DISPLAYS[0]),
    getCursorScreenPoint: () => ({ x: 20, y: 20 }),
    screenToDipRect: (_win: unknown, rect: unknown) => rect,
    on: (name: string, listener: () => void) => { if (name === "display-added") h.displayAdded = listener; },
    removeListener: () => undefined
  },
  globalShortcut: { register: () => true, unregister: () => undefined },
  ipcMain: {
    on: (channel: string, callback: (event: unknown, payload: unknown) => void) => h.listeners.set(channel, callback),
    handle: () => undefined,
    removeHandler: () => undefined,
    removeAllListeners: (channel: string) => h.listeners.delete(channel)
  }
}));
vi.mock("../../window", () => ({ getPreloadPath: () => "/selector-multi/preload.cjs" }));
vi.mock("../../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../../tray", () => ({ hideTrayPopoverIfVisible() {} }));
vi.mock("../../float-over", () => ({ setFloatOverState() {}, ensureFloatOverTopmost() {} }));
vi.mock("../../hotkeys/hotkey-recorder-suspension-instance", () => ({
  hotkeyRecorderSuspension: { registerParticipant() {} }
}));
vi.mock("../window-list", () => ({
  selfPidSet: () => new Set<number>(),
  boundsApproxEqual: () => false,
  listWindowsSnapshot: () =>
    Promise.resolve({
      windows: [
        { windowId: 3, pid: 30, bundleId: "x", appName: "Straddler", title: "S",
          bounds: { x: 1300, y: 100, width: 400, height: 300 }, layer: 0, alpha: 1, isFrontmostInApp: true }
      ],
      frontmostPid: 30,
      frontmostBundleId: "x"
    })
}));
vi.mock("../screen-snapshot", () => ({
  // Every capture completes on the scheduler, so captures interleave with
  // commits, cancels and supersessions in generated orders.
  captureAndRegister: (displayId: number) =>
    h.scheduler!.schedule(Promise.resolve(), `capture:${displayId}`).then(() => {
      const id = `snap-${++h.nextSnapshot}`;
      h.registry.add(id);
      return {
        id, displayId, transport: "png-file",
        acquisition: { sourceBitmapBytes: 0, retainedBitmapBytes: 0, bitmapNormalizeMs: 0,
          mappingWriteBytes: 0, fullScreenPngEncodeCount: 1, fullScreenPngBytes: 1, fullScreenTempFileWriteBytes: 1 }
      } satisfies ScreenSnapshot;
    }),
  releaseSnapshot: (id: string) => {
    expect(h.registry.has(id), `release must own live storage: ${id}`).toBe(true);
    expect(h.released.has(id), `duplicate release: ${id}`).toBe(false);
    h.registry.delete(id);
    h.released.add(id);
    return Promise.resolve();
  },
  readSnapshotForRenderer() {},
  recordSnapshotCanvasUpload() {}
}));

function event(win: FakeWindow) {
  const mainFrame = { processId: 1, routingId: 2 };
  return { sender: { id: win.id, mainFrame, isDestroyed: () => win.destroyed }, senderFrame: mainFrame };
}
async function flush() { for (let i = 0; i < 30; ++i) await Promise.resolve(); }

async function exercise(scheduler: fc.Scheduler, actions: readonly Action[]): Promise<SelectorResult[]> {
  vi.useFakeTimers();
  vi.resetModules();
  Object.assign(h, { windows: [], nextSnapshot: 0, scheduler, focused: null });
  h.registry.clear(); h.released.clear(); h.listeners.clear();
  const selector = await import("../region-selector");
  const results: SelectorResult[] = [];
  let started = 0;
  const consumed = new Set<string>();
  const consume = (result: SelectorResult) => {
    if (!result.ok) return;
    const ids = [result.screenSnapshotId, ...(result.extraSnapshots ?? []).map((e) => e.screenSnapshotId)];
    for (const id of ids) {
      // Handed over alive, to exactly one consumer.
      expect(h.registry.has(id), `transferred snapshot must be live: ${id}`).toBe(true);
      expect(consumed.has(id), `transferred twice: ${id}`).toBe(false);
      consumed.add(id);
    }
    // Every extra is a different display from the home one.
    const displays = [result.displayId, ...(result.extraSnapshots ?? []).map((e) => e.displayId)];
    expect(new Set(displays).size).toBe(displays.length);
    // Every multi-pick commit here sends ids, so each extent keeps the
    // window behind it — a set names each capture's source from it.
    // Display picks (negative renderer ids) name no window.
    if (result.extents !== undefined) {
      expect(result.extentWindowIds, "window ids stay index-aligned").toHaveLength(
        result.extents.length
      );
      for (const id of result.extentWindowIds ?? []) {
        expect(id === null || id >= 0).toBe(true);
      }
    } else {
      expect(result.extentWindowIds).toBeUndefined();
    }
  };
  try {
    selector.preWarmRegionSelector();
    await flush();
    for (const action of actions) {
      const withMode = h.windows.filter((w) => w.mode !== null && !w.destroyed);
      const win = withMode.length > 0 ? withMode[action.target % withMode.length] : undefined;
      if (action.kind === "start") {
        started += 1;
        void selector.pickRegion({ keepPwrSnapChrome: true }).then((result) => {
          results.push(result);
          consume(result);
        });
        await flush();
      } else if (action.kind === "capture") {
        if (scheduler.count()) await scheduler.waitNext(1);
      } else if (action.kind === "paint" && win !== undefined) {
        h.listeners.get("region-selector:painted")?.(event(win), { screenUrl: win.mode!.screenUrl });
      } else if (action.kind === "clock") {
        await vi.advanceTimersByTimeAsync(300);
      } else if (action.kind === "report" && win !== undefined) {
        h.listeners.get("region-selector:picks")?.(event(win), {
          screenUrl: win.mode!.screenUrl,
          picks: action.ids.map((id) => ({ id, rect: { x: 10 + id, y: 10, w: 100, h: 80 } })),
          outputMode: action.mode ?? (action.merge ? "rectangle" : "windows"),
          ...(action.ids.length === 0 && action.merge ? { clearAll: true } : {}),
          ...(action.ids.length === 1 ? { unpick: [3] } : {})
        });
      } else if (action.kind === "commit" && win !== undefined) {
        const extents = action.ids.map((id) => ({ x: 10 + id, y: 10, w: 100, h: 80 }));
        h.listeners.get("region-selector:result")?.(event(win), {
          ok: true,
          screenUrl: win.mode!.screenUrl,
          displayId: win.mode!.displayId,
          // A window straddling the seam, from either side.
          rect: win.mode!.displayId === 1 ? { x: 1300, y: 100, w: 400, h: 300 } : { x: -140, y: 200, w: 400, h: 300 },
          ...(action.merge || extents.length > 1
            ? {
                extents,
                extentIds: action.ids,
                mergePeers: action.merge,
                outputMode: action.mode ?? "windows"
              }
            : {})
        });
      } else if (action.kind === "cancel" && win !== undefined) {
        h.listeners.get("region-selector:result")?.(event(win), { ok: false, screenUrl: win.mode!.screenUrl });
      } else if (action.kind === "hide") {
        selector.hideSelector();
      }
      await flush();
      // Even after a result settles, a visible selector owns the screen
      // until the caller hides it. A portal must wait for that teardown.
      if (h.windows.some((w) => w.visible)) expect(selector.tryAcquireWindowPicker()).toBeNull();
    }
    // Drain: end whatever is live, let every in-flight capture land, then
    // the consumer releases what it was handed.
    selector.hideSelector();
    await scheduler.waitIdle();
    await vi.advanceTimersByTimeAsync(1000);
    await scheduler.waitIdle();
    await flush();
    expect(results, "every request settles exactly once").toHaveLength(started);
    for (const id of consumed) {
      expect(h.registry.has(id)).toBe(true);
      h.registry.delete(id);
    }
    expect([...h.registry], "every snapshot is released or handed over").toEqual([]);
    return results;
  } finally {
    selector.disposeRegionSelector();
    vi.useRealTimers();
  }
}

const action = fc.record({
  kind: fc.constantFrom<Action["kind"]>(
    "start", "capture", "capture", "capture", "paint", "clock", "report", "report", "commit", "cancel", "hide"
  ),
  target: fc.nat(10),
  merge: fc.boolean(),
  ids: fc.uniqueArray(fc.constantFrom(-1, 3, 4, 5), { maxLength: 3 }),
  mode: fc.option(fc.constantFrom<"windows" | "rectangle" | "set">("windows", "rectangle", "set"), {
    nil: undefined
  })
});

const platform = process.platform;
afterEach(() => { Object.defineProperty(process, "platform", { value: platform, configurable: true }); });

test("a portal and a selector cannot both own capture, in either order", async () => {
  vi.resetModules();
  const selector = await import("../region-selector");
  try {
    const pending = selector.pickRegion({ keepPwrSnapChrome: true });
    expect(selector.tryAcquireWindowPicker()).toBeNull();
    selector.hideSelector();
    await pending;
    const release = selector.tryAcquireWindowPicker();
    expect(release).toBeTypeOf("function");
    try {
      expect(selector.tryAcquireWindowPicker()).toBeNull();
      for (const intent of ["snap", "video"] as const) {
        const blocked = await selector.pickRegion({ intent });
        expect(blocked).toMatchObject({ ok: false, reason: "cancelled" });
        expect(selector.isSelectorInvocationCurrent(blocked.selectorInvocationId)).toBe(false);
      }
    } finally {
      release?.();
    }
    const next = selector.tryAcquireWindowPicker();
    expect(next).toBeTypeOf("function");
    next?.();
  } finally {
    selector.disposeRegionSelector();
  }
});

test.each([
  { mode: "window", x: null, available: false },
  { mode: "window", x: -1000, available: false },
  { mode: "window", x: 100, available: true },
  { mode: "window", x: 1600, available: true },
  { mode: "auto", x: null, available: true }
] as const)("Linux $mode snapshot admission follows window coverage (x=$x)", async ({ mode, x, available }) => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.resetModules();
  const tasks = fc.schedulerFor([1]);
  Object.assign(h, { windows: [], nextSnapshot: 0, scheduler: tasks, focused: null });
  const selector = await import("../region-selector");
  const list = await import("../window-list");
  const snapshot = await list.listWindowsSnapshot();
  const windows = x === null ? [] : snapshot.windows.map(w => ({ ...w, bounds: { ...w.bounds, x } }));
  const enumeration = vi.spyOn(list, "listWindowsSnapshot").mockResolvedValue({ ...snapshot, windows });
  try {
    const pending = selector.pickRegion({ mode, keepPwrSnapChrome: true });
    await flush();
    expect(enumeration).toHaveBeenCalledTimes(1);
    expect(tasks.count()).toBe(available ? 1 : 0);
    if (!available) expect(await pending).toMatchObject({ ok: false, reason: "window_unavailable" });
    selector.hideSelector();
    await pending;
  } finally {
    enumeration.mockRestore();
    selector.disposeRegionSelector();
    await tasks.waitIdle();
    await flush();
  }
});

test("a commit on the primary of a straddling window hands over both displays' snapshots", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const step = (kind: Action["kind"], extra: Partial<Action> = {}): Action =>
    ({ kind, target: 0, merge: false, ids: [], ...extra });
  const results = await exercise(
    fc.schedulerFor([1, 2]),
    [step("start"), step("capture"), step("clock"), step("capture"), step("clock"), step("commit")]
  );
  expect(results).toHaveLength(1);
  const result = results[0]!;
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.displayId).toBe(1);
  expect(result.extraSnapshots?.map((e) => e.displayId)).toEqual([2]);
});

test("↵ on one display for picks made only on the other releases the unused snapshot", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const step = (kind: Action["kind"], extra: Partial<Action> = {}): Action =>
    ({ kind, target: 0, merge: false, ids: [], ...extra });
  const results = await exercise(fc.schedulerFor([1, 2]), [
    step("start"), step("capture"), step("clock"), step("capture"), step("clock"),
    // The second display picks a window; ↵ lands on the first.
    step("report", { target: 1, ids: [4, 5] }),
    step("commit", { target: 0, merge: true })
  ]);
  const result = results[0]!;
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  // Filed under the display the picks are on, with nothing extra; the
  // first display's snapshot was released (the drain's registry check).
  expect(result.displayId).toBe(2);
  expect(result.extraSnapshots).toBeUndefined();
  expect(result.extents).toHaveLength(2);
});

test.each(["darwin", "win32", "linux"])(
  "two-display sessions conserve every snapshot under generated orders (%s)",
  async (targetPlatform) => {
    Object.defineProperty(process, "platform", { value: targetPlatform, configurable: true });
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(action, { minLength: 1, maxLength: 30 }),
        async (scheduler, actions) => {
          await exercise(scheduler, actions);
        }
      ),
      { numRuns: 150 }
    );
  },
  60_000
);

// ---------------------------------------------------------------------------
// The chooser model.

const MIC: RecordingDevicePreference = { deviceId: "mic-a", label: "Desk Microphone" };
const CAMERA: RecordingDevicePreference = { deviceId: "cam-a", label: "Desk Camera" };

function seedRenderer(payload: Record<string, unknown>): FakeRenderer {
  const quick = (payload.quickCaptureAction as FakeRenderer["quick"] | undefined) ?? "snap";
  const devices = payload.devices as { microphone: RecordingDevicePreference | null; camera: RecordingDevicePreference | null } | undefined;
  return {
    held: payload.chooserHeld !== false,
    quick,
    burstOffered: payload.burstOffered === true,
    choice: {
      terminal: quick === "record" ? "record" : "snap",
      captureCursor: (payload.cursor as boolean | undefined) ?? true,
      sources: (payload.sources as SelectorChooserState["sources"] | undefined) ?? null,
      cameraOn: false,
      microphoneDevice: devices?.microphone ?? null,
      cameraDevice: devices?.camera ?? null,
      burst: (payload.burst as SelectorChooserState["burst"] | undefined) ?? { fps: 10, limitSeconds: 0 }
    },
    picks: [],
    peers: 0
  };
}

/** `recordOffered` in RegionSelector: the policy offers Record and this
 *  display holds the chooser. */
const offersChooser = (r: FakeRenderer): boolean => r.held && r.quick !== "snap";
/** The picks alone allow a take: one rectangle on one display. */
const picksAllowTake = (r: FakeRenderer): boolean => r.picks.length <= 1 && r.peers === 0;
const recordUsable = (r: FakeRenderer): boolean => offersChooser(r) && picksAllowTake(r);
const burstUsable = (r: FakeRenderer): boolean => recordUsable(r) && r.burstOffered;
/** What ↵ commits (`primaryAction`). */
function primaryAction(r: FakeRenderer): SelectorTerminalAction {
  if (r.choice.terminal === "record" && recordUsable(r)) return "record";
  if (r.choice.terminal === "burst" && burstUsable(r)) return "burst";
  return "snap";
}
/** The microphone monitor runs in Record mode with the mic chip on. */
const micOpen = (r: FakeRenderer): boolean =>
  primaryAction(r) === "record" && r.choice.sources?.microphone === true;
const cameraOpen = (r: FakeRenderer): boolean => primaryAction(r) === "record" && r.choice.cameraOn;

type ChooserAction =
  | { kind: "start" }
  | { kind: "move"; target: number }
  | { kind: "pick"; target: number; id: number }
  | { kind: "choose"; terminal: SelectorTerminalAction }
  | { kind: "toggle"; field: "mic" | "cursor" | "fps" | "camera" | "micDevice" | "cameraDevice" }
  | { kind: "deliver"; target: number }
  | { kind: "escape" }
  | { kind: "commit"; target: number };

async function exerciseChooser(
  scheduler: fc.Scheduler,
  actions: readonly ChooserAction[],
  policy: "ask" | "snap" = "ask"
): Promise<void> {
  vi.useFakeTimers();
  vi.resetModules();
  Object.assign(h, { windows: [], nextSnapshot: 0, scheduler, focused: null, chooserSent: 0 });
  h.registry.clear(); h.released.clear(); h.listeners.clear();
  const selector = await import("../region-selector");
  const results: SelectorResult[] = [];
  let expected: Array<{ action: SelectorTerminalAction; choice: SelectorChooserState }> = [];
  // What the user chose last, wherever they chose it; null before a show.
  let chosen: SelectorChooserState | null = null;
  let settled = 0;

  const live = (): FakeWindow[] =>
    h.windows
      .filter((w) => w.mode !== null && w.renderer !== null && w.visible && !w.destroyed)
      .sort((a, b) => a.displayId - b.displayId);
  const at = (target: number): FakeWindow | undefined => {
    const all = live();
    return all.length > 0 ? all[target % all.length] : undefined;
  };
  const check = (when: string): void => {
    const all = live().map((w) => w.renderer!);
    expect(all.filter(offersChooser).length, `one chooser (${when})`).toBeLessThanOrEqual(1);
    expect(all.filter(micOpen).length, `one microphone (${when})`).toBeLessThanOrEqual(1);
    expect(all.filter(cameraOpen).length, `one camera (${when})`).toBeLessThanOrEqual(1);
  };
  const report = (w: FakeWindow): void => {
    h.listeners.get("region-selector:picks")?.(event(w as never), {
      screenUrl: w.mode!.screenUrl,
      picks: w.renderer!.picks.map((id) => ({ id, rect: { x: 10 + Math.abs(id), y: 10, w: 100, h: 80 } })),
      outputMode: "windows"
    });
  };
  // The renderer's pointer handler: ask for the keyboard and the chooser
  // while either is elsewhere.
  const pointerOn = (w: FakeWindow): void => {
    if (!w.isFocused() || !w.renderer!.held) {
      h.listeners.get("region-selector:focus")?.(event(w as never), { screenUrl: w.mode!.screenUrl });
    }
  };
  const deliverOne = (w: FakeWindow): void => {
    const sentBefore = h.chooserSent;
    deliver(w);
    // One delivery costs at most the one grant it unblocks.
    expect(h.chooserSent - sentBefore, "messages caused by one delivery").toBeLessThanOrEqual(1);
  };
  const deliver = (w: FakeWindow): void => {
    const message = w.inbox.shift();
    const r = w.renderer;
    if (message === undefined || r === null || message.screenUrl !== w.mode?.screenUrl) return;
    if (!message.held) {
      r.held = false;
      // Media closed (micOpen/cameraOpen read `held`), then the answer.
      check("revoke applied");
      h.listeners.get("region-selector:chooser-released")?.(event(w as never), {
        screenUrl: w.mode!.screenUrl,
        state: structuredClone(r.choice)
      });
    } else {
      if (message.state !== undefined) r.choice = structuredClone(message.state);
      r.held = true;
    }
  };
  // A person moving the pointer and clicking is slower than any IPC
  // round trip: before a commit, everything in flight lands.
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 20; ++round) {
      const pending = live().filter((w) => w.inbox.length > 0);
      if (pending.length === 0) return;
      for (const w of pending) { deliverOne(w); check("settle"); }
      await flush();
    }
    throw new Error("chooser messages never settled");
  };
  /** The keyboard's renderer, when it is a live one. */
  const keyboard = (): FakeWindow | undefined => live().find((w) => w.isFocused());
  const choose = (mutate: (c: SelectorChooserState) => void): void => {
    const w = keyboard();
    if (w === undefined || !offersChooser(w.renderer!)) return;
    mutate(w.renderer!.choice);
    chosen = structuredClone(w.renderer!.choice);
  };

  try {
    selector.preWarmRegionSelector();
    await flush();
    for (const step of actions) {
      if (step.kind === "start") {
        void selector.pickRegion({
          keepPwrSnapChrome: true,
          quickCaptureAction: policy,
          burstOffered: true,
          cameraOffered: true,
          cursorDefault: true,
          sourcesDefault: { microphone: true, systemAudio: false },
          devicesDefault: { microphone: null, camera: null },
          burstDefault: { fps: 5, limitSeconds: 3 }
        }).then((result) => { results.push(result); });
        expected = [];
        // Bring every display up: captures land, paints time out.
        for (let i = 0; i < 3; ++i) {
          await flush();
          while (scheduler.count() > 0) await scheduler.waitNext(1);
          await vi.advanceTimersByTimeAsync(300);
        }
        await flush();
        chosen = live()[0]?.renderer?.choice ? structuredClone(live()[0]!.renderer!.choice) : null;
      } else if (step.kind === "move") {
        const w = at(step.target);
        if (w !== undefined) {
          // Work budget: the pointer on the display that already holds the
          // chooser (nothing in flight) costs no hand-off at all, and any
          // move costs at most one message (a revoke; the grant waits).
          const settledHolder =
            w.renderer!.held && w.isFocused() && live().every((o) => o.inbox.length === 0);
          const before = h.chooserSent;
          pointerOn(w);
          // A request can still arrive from the settled holder: the late
          // copy of one sent before its grant landed. It must cost nothing.
          if (settledHolder) {
            h.listeners.get("region-selector:focus")?.(event(w as never), { screenUrl: w.mode!.screenUrl });
          }
          expect(h.chooserSent - before, "messages for one pointer move").toBeLessThanOrEqual(settledHolder ? 0 : 1);
        }
      } else if (step.kind === "pick") {
        const w = at(step.target);
        if (w !== undefined) {
          pointerOn(w);
          const r = w.renderer!;
          r.picks = r.picks.includes(step.id) ? r.picks.filter((p) => p !== step.id) : [...r.picks, step.id];
          report(w);
        }
      } else if (step.kind === "choose") {
        const w = keyboard();
        const r = w?.renderer;
        const allowed =
          r !== undefined && r !== null &&
          (step.terminal === "record" ? recordUsable(r) : step.terminal === "burst" ? burstUsable(r) : offersChooser(r));
        if (allowed) choose((c) => { c.terminal = step.terminal; });
      } else if (step.kind === "toggle") {
        choose((c) => {
          if (step.field === "cursor") c.captureCursor = !c.captureCursor;
          else if (step.field === "fps") c.burst = { ...c.burst, fps: stepChoice(BURST_FPS_CHOICES, c.burst.fps, 1) };
          else if (step.field === "camera") c.cameraOn = !c.cameraOn;
          else if (step.field === "micDevice") c.microphoneDevice = c.microphoneDevice === null ? MIC : null;
          else if (step.field === "cameraDevice") c.cameraDevice = c.cameraDevice === null ? CAMERA : null;
          else if (c.sources !== null) c.sources = { ...c.sources, microphone: !c.sources.microphone };
        });
      } else if (step.kind === "deliver") {
        const w = at(step.target);
        if (w !== undefined) deliverOne(w);
      } else if (step.kind === "escape") {
        const w = keyboard();
        if (w !== undefined) {
          if (w.renderer!.picks.length > 0) {
            w.renderer!.picks = [];
            report(w);
          } else {
            h.listeners.get("region-selector:result")?.(event(w as never), { ok: false, screenUrl: w.mode!.screenUrl });
          }
        }
      } else if (step.kind === "commit") {
        const w = at(step.target);
        if (w !== undefined) {
          pointerOn(w);
          await flush();
          await settle();
          const r = w.renderer!;
          // (2) The display the user commits from offers Record and Burst
          // wherever its picks allow a take.
          if (policy === "ask" && picksAllowTake(r)) {
            expect(recordUsable(r), `Record offered on display ${w.displayId}`).toBe(true);
            expect(burstUsable(r), `Burst offered on display ${w.displayId}`).toBe(true);
          }
          // (3) It carries what the user chose last.
          if (offersChooser(r)) expect(r.choice).toEqual(chosen);
          const action = primaryAction(r);
          const many = r.picks.length > 1 || r.peers > 0;
          expected.push({ action, choice: structuredClone(r.choice) });
          h.listeners.get("region-selector:result")?.(event(w as never), {
            ok: true,
            screenUrl: w.mode!.screenUrl,
            displayId: w.displayId,
            rect: { x: 10, y: 10, w: 100, h: 80 },
            captureCursor: r.choice.captureCursor,
            ...(action !== "snap" ? { action } : {}),
            ...(action === "burst" ? { burst: r.choice.burst } : {}),
            ...(action === "record" && r.choice.sources !== null ? { sources: r.choice.sources } : {}),
            ...(many
              ? {
                  extents: r.picks.map((id) => ({ x: 10 + Math.abs(id), y: 10, w: 100, h: 80 })),
                  extentIds: r.picks,
                  mergePeers: r.peers > 0,
                  outputMode: "windows"
                }
              : {})
          });
          await flush();
          // The commit carries the committing display's action and burst.
          const result = results.at(-1);
          if (result?.ok === true) {
            const want = expected.at(-1)!;
            expect(result.action ?? "snap").toBe(want.action);
            if (want.action === "burst") expect(result.burst).toEqual(want.choice.burst);
          }
        }
      }
      await flush();
      // A session that ended is taken down, as the capture handler does.
      if (results.length > settled) {
        settled = results.length;
        selector.hideSelector();
        await flush();
      }
      check(step.kind);
      // A show with no chooser has nothing to hand off: no messages, and
      // every display is seeded as holding.
      if (policy === "snap") {
        for (const w of live()) {
          expect(w.inbox, "no chooser messages without a chooser").toEqual([]);
          expect(w.renderer!.held).toBe(true);
        }
      }
    }
  } finally {
    selector.hideSelector();
    selector.disposeRegionSelector();
    vi.useRealTimers();
  }
}

const chooserAction: fc.Arbitrary<ChooserAction> = fc.oneof(
  { arbitrary: fc.constant({ kind: "start" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("move" as const), target: fc.nat(3) }), weight: 4 },
  {
    arbitrary: fc.record({ kind: fc.constant("pick" as const), target: fc.nat(3), id: fc.constantFrom(-1, 3, 4, 5) }),
    weight: 3
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("choose" as const),
      terminal: fc.constantFrom<SelectorTerminalAction>("snap", "record", "burst")
    }),
    weight: 3
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("toggle" as const),
      field: fc.constantFrom("mic", "cursor", "fps", "camera", "micDevice", "cameraDevice") as fc.Arbitrary<
        "mic" | "cursor" | "fps" | "camera" | "micDevice" | "cameraDevice"
      >
    }),
    weight: 3
  },
  { arbitrary: fc.record({ kind: fc.constant("deliver" as const), target: fc.nat(3) }), weight: 4 },
  { arbitrary: fc.constant({ kind: "escape" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("commit" as const), target: fc.nat(3) }), weight: 2 }
);

test("the chooser follows the display the user commits from (the full-screen-app report)", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  // The hotkey resolves to display 1 (under the cursor); the app being
  // captured is alone on display 2. The user chooses Burst there.
  await exerciseChooser(fc.schedulerFor([1, 2]), [
    { kind: "start" },
    { kind: "move", target: 1 },
    { kind: "deliver", target: 0 },
    { kind: "deliver", target: 1 },
    { kind: "choose", terminal: "burst" },
    { kind: "toggle", field: "fps" },
    { kind: "commit", target: 1 }
  ]);
});

test.each(["darwin", "win32"])(
  "one chooser, one microphone, and the user's choices, wherever they work (%s)",
  async (targetPlatform) => {
    Object.defineProperty(process, "platform", { value: targetPlatform, configurable: true });
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(chooserAction, { minLength: 1, maxLength: 30 }).map((steps) => [
          { kind: "start" } as ChooserAction,
          ...steps
        ]),
        async (scheduler, actions) => {
          await exerciseChooser(scheduler, actions);
        }
      ),
      { numRuns: 120 }
    );
  },
  60_000
);

test("a Snap-only show hands nothing off, however the pointer moves", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(chooserAction, { minLength: 1, maxLength: 20 }),
      async (scheduler, steps) => {
        await exerciseChooser(scheduler, [{ kind: "start" }, ...steps], "snap");
      }
    ),
    { numRuns: 40 }
  );
}, 60_000);

test("hand-off work grows with display crossings, never with moves or picks", async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  // Scaling probe: n moves and picks on the holder, then n crossings. The
  // moves and picks cost no chooser messages at any n; each crossing costs
  // exactly a revoke and a grant.
  const counts: number[] = [];
  for (const n of [5, 10, 20]) {
    const steps: ChooserAction[] = [{ kind: "start" }, { kind: "move", target: 0 }];
    for (let i = 0; i < n; ++i) {
      steps.push({ kind: "move", target: 0 }, { kind: "pick", target: 0, id: i % 2 === 0 ? 3 : 4 });
    }
    for (let i = 0; i < n; ++i) {
      steps.push({ kind: "move", target: (i + 1) % 2 }, { kind: "deliver", target: i % 2 }, { kind: "deliver", target: (i + 1) % 2 });
    }
    await exerciseChooser(fc.schedulerFor([1, 2]), steps);
    counts.push(h.chooserSent);
  }
  expect(counts).toEqual([10, 20, 40]);
}, 30_000);

test.each(["acquiring", "visible"])("Wayland hotplug invalidates the single-screen snapshot while %s", async phase => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  vi.useFakeTimers();
  vi.resetModules();
  const tasks = fc.schedulerFor([1]);
  Object.assign(h, { windows: [], nextSnapshot: 0, scheduler: tasks, focused: null, oneDisplay: true, displayAdded: null });
  h.registry.clear(); h.released.clear(); h.listeners.clear();
  const selector = await import("../region-selector");
  try {
    const results: SelectorResult[] = [];
    void selector.pickRegion({ keepPwrSnapChrome: true }).then(result => results.push(result));
    await flush();
    expect(tasks.count()).toBe(1);
    if (phase === "visible") {
      await tasks.waitIdle();
      await vi.advanceTimersByTimeAsync(250);
      expect(h.windows.some(w => w.visible)).toBe(true);
    }
    h.oneDisplay = false;
    h.displayAdded!();
    await tasks.waitIdle();
    await flush();
    expect(results).toMatchObject([{ ok: false, reason: "cancelled" }]);
    selector.hideSelector(results[0]!.selectorInvocationId);
    expect(h.windows.some(w => w.visible)).toBe(false);
    expect(h.registry.size).toBe(0);
  } finally {
    h.oneDisplay = false;
    selector.disposeRegionSelector();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
