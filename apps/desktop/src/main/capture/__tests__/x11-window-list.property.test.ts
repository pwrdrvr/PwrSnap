import { Script } from "node:vm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import { findWindowAt, listWindowsSnapshot } from "../window-list";

const mocks = vi.hoisted(() => ({ run: vi.fn(), displays: vi.fn() }));
vi.mock("node:util", () => ({ promisify: () => mocks.run }));
vi.mock("electron", () => ({ screen: { getAllDisplays: mocks.displays } }));
vi.mock("../../log", () => ({
  getMainLogger: () => ({ warn: vi.fn(), debug: vi.fn() })
}));

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.stubEnv("DISPLAY", ":0");
  vi.stubEnv("XDG_SESSION_TYPE", "x11");
  vi.stubEnv("WAYLAND_DISPLAY", undefined);
  mocks.displays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 2 }]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const tile = {
  windowId: 101, pid: 123, title: "Document", appName: "Editor", bundleId: null,
  bounds: { x: 5, y: 10, width: 400, height: 200 }, layer: 0, alpha: 1, isFrontmostInApp: true
};

test("one X11 snapshot supplies snap candidates without a process per window", async () => {
  mocks.run.mockResolvedValue({ stdout: JSON.stringify({ windows: [tile] }) });
  const snapshot = await listWindowsSnapshot();
  expect(snapshot.windows).toEqual([tile]);
  expect(mocks.run).toHaveBeenCalledTimes(1);
});

test("a Wayland session with DISPLAY cannot mistake XWayland for the whole desktop", async () => {
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
  expect((await listWindowsSnapshot()).windows).toEqual([]);
  expect(mocks.run).not.toHaveBeenCalled();
});

// Exercise the actual helper text passed to GJS. Simulate the window
// manager in physical coordinates and hit-test the result in Electron DIPs.
type Entry = { kind: number; hidden: boolean; otherWorkspace: boolean; pid: number };

const physical = { x: 0, y: 0, width: 1600, height: 1200 };
function desktop(entries: Entry[], monitors = [physical], activeWorkspace = true) {
  let response = "";
  const stack = entries.map(({ kind, hidden, otherWorkspace, pid }, i) => ({
    get_xid: () => i + 1,
    get_pid: () => pid,
    get_window_type: () => kind,
    is_minimized: () => hidden,
    is_shaded: () => false,
    is_in_viewport: () => true,
    is_visible_on_workspace: () => !otherWorkspace,
    get_geometry: () => [10, 20, 800, 400],
    get_class_group_name: () => "Editor",
    get_name: () => "Document"
  }));
  const gi = {
    versions: {},
    Gtk: { init: vi.fn() },
    Gdk: { Display: { get_default: () => ({
      get_n_monitors: () => monitors.length,
      get_monitor: (index: number) => ({ get_geometry: () => monitors[index] })
    }) } },
    Wnck: {
      WindowType: { NORMAL: 0, DIALOG: 3, UTILITY: 6 },
      Screen: { get_default: () => ({
        force_update: vi.fn(),
        get_active_workspace: () => activeWorkspace ? {} : null,
        get_showing_desktop: () => false,
        get_windows_stacked: () => stack.slice()
      }) }
    }
  };
  mocks.run.mockImplementationOnce(async (_file, args) => {
    new Script(args[1]).runInNewContext({
      ARGV: [args[2]], imports: { gi }, print: (text: string) => { response = text; }
    });
    return { stdout: response };
  });
}

test("the topmost visible application frame wins, including same-process windows", async () => {
  const entry = fc.record({
    kind: fc.constantFrom(0, 1, 2, 3, 5, 6),
    hidden: fc.boolean(),
    otherWorkspace: fc.boolean(),
    pid: fc.integer({ min: 0, max: 3 })
  });
  await fc.assert(fc.asyncProperty(fc.array(entry, { minLength: 1, maxLength: 32 }), async (stack) => {
    desktop(stack);
    const { windows } = await listWindowsSnapshot();
    const eligible = stack.map((item, index) => ({ ...item, id: index + 1 }))
      .filter((item) => [0, 3, 6].includes(item.kind) && !item.hidden && !item.otherWorkspace);
    expect(windows.map((w) => w.windowId)).toEqual(eligible.map((w) => w.id).reverse());
    expect(findWindowAt(windows, 5, 10)?.windowId).toBe(eligible.at(-1)?.id);
    expect(findWindowAt(windows, 406, 20)).toBeNull();
    for (const w of windows) {
      expect(w.bounds).toEqual(tile.bounds);
      expect(w.title).toBe(w.pid > 0 ? "Document" : null);
      expect(w.isFrontmostInApp).toBe(eligible.findLast((item) => item.pid === w.pid)?.id === w.windowId);
    }
  }));
});

test("frame coordinates are discarded if Electron and GDK disagree on monitor geometry", async () => {
  desktop([{ kind: 0, hidden: false, otherWorkspace: false, pid: 12 }], [{ ...physical, width: 800 }]);
  expect((await listWindowsSnapshot()).windows).toEqual([]);
});

test.each([32, 64, 128])("enumerating %i eligible windows launches just one helper", async (count) => {
  desktop(Array.from({ length: count }, (_, pid) => ({
    kind: 0, hidden: false, otherWorkspace: false, pid
  })));
  expect((await listWindowsSnapshot()).windows).toHaveLength(count);
  expect(mocks.run).toHaveBeenCalledTimes(1);
});

test("mixed scales have no single root-to-DIP transform", async () => {
  mocks.displays.mockReturnValue([
    { bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 2 },
    { bounds: { x: 800, y: 0, width: 800, height: 600 }, scaleFactor: 1 }
  ]);
  desktop([{ kind: 0, hidden: false, otherWorkspace: false, pid: 19 }], [physical, { ...physical, x: 1600 }]);
  expect((await listWindowsSnapshot()).windows).toEqual([]);
});


test("a window manager without an active desktop cannot prove visibility", async () => {
  desktop([{ kind: 0, hidden: false, otherWorkspace: false, pid: 19 }], [physical], false);
  expect((await listWindowsSnapshot()).windows).toEqual([]);
});

const layoutChanges = ["replace", "scale", "move", "disconnect", "rotate", "reorder", "unchanged"] as const;
type LayoutChange = typeof layoutChanges[number];

// The helper establishes the root-to-DIP mapping at start. Electron can
// deliver a display change while Wnck is still reading the window stack.
async function replayLayoutChange(change: LayoutChange): Promise<void> {
  const first = { id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 2 };
  const second = { ...first, id: 2, bounds: { ...first.bounds, x: 800 } };
  const layout = [first, second];
  mocks.displays.mockReturnValue(layout);
  desktop([{ kind: 0, hidden: false, otherWorkspace: false, pid: 12 }], [physical, { ...physical, x: 1600 }]);
  const pending = listWindowsSnapshot();
  switch (change) {
    case "replace": first.id = 3; break;
    case "scale": first.scaleFactor = 1; break;
    case "move": first.bounds.y = 80; break;
    case "disconnect": layout.pop(); break;
    case "rotate": first.bounds = { x: 0, y: 0, width: 600, height: 800 }; break;
    case "reorder": layout.reverse(); break;
    case "unchanged": break;
  }
  const snapshot = await pending;
  expect(snapshot.windows.map((w) => w.windowId)).toEqual(
    change === "unchanged" || change === "reorder" ? [1] : []
  );
}

test("a replacement monitor cannot inherit pending X11 snap targets", () => replayLayoutChange("replace"));

test("X11 enumeration publishes only against the same display layout", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...layoutChanges), replayLayoutChange));
});

test("source attribution stops at the first pixel outside a window", () => {
  for (const [x, y] of [[405, 10], [5, 210]] as const) {
    const adjacent = { ...tile, windowId: 102, bounds: { ...tile.bounds, x, y } };
    expect(findWindowAt([tile, adjacent], x, y)).toBe(adjacent);
  }
});
