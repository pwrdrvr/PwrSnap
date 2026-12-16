import { Script } from "node:vm";
import { expect, test, vi } from "vitest";
import fc from "fast-check";
import extension from "../../../../gnome-shell/extension.js?raw";
import { decodeGnomeScene, sameGnomeTarget } from "../gnome-companion";
import { gnomeWindowCrop } from "../linux-screen-grab";

vi.mock("electron", () => ({ screen: {} }));
vi.mock("../../log", () => ({ getMainLogger: () => ({}) }));

// Exercise the actual Shell snapshot against a synthetic workspace. Mutter
// orders actors bottom-first, whereas the picker hit-tests front-first.
const snapshot = new Script(extension.slice(extension.indexOf("function rect("),
  extension.indexOf("export default class")) + "\nsnapshot()");
const display = { id: 1, bounds: { x: -200, y: 0, width: 1440, height: 900 }, scaleFactor: 1 };
const monitor = { x: 100, y: 50, width: 1440, height: 900 };
function collect(flags: boolean[], blocked = false) {
  let reads = 0;
  const actors = flags.map((minimized, i) => ({
    minimized, get_window_type: () => 1, showing_on_its_workspace: () => true,
    is_override_redirect: () => false, get_id: () => i + 1,
    get_stable_sequence: () => i, get_pid: () => 7, get_wm_class: () => "Fixture",
    get_frame_rect: () => {
      reads++;
      return { x: 101 + i, y: 53, width: 301, height: 229 };
    },
    get_buffer_rect: () => ({ x: 79 + i, y: 31, width: 345, height: 273 })
  }));
  const sort = vi.fn((windows: unknown[]) => windows);
  const raw = snapshot.runInNewContext({
    global: {
      get_pointer: () => [122, 102],
      display: { get_monitor_geometry: () => monitor, get_n_monitors: () => 1,
        sort_windows_by_stacking: sort },
      workspace_manager: { get_active_workspace: () => ({ list_windows: () => actors }) }
    },
    Main: { sessionMode: { isLocked: blocked }, overview: { visible: false } },
    Meta: { WindowType: { NORMAL: 1 } },
    Shell: { WindowTracker: { get_default: () => ({ get_window_app: () => null }) } }
  });
  return { raw, reads, sorts: sort.mock.calls.length };
}

test("selector order, logical translation and insets follow the visible workspace", () => {
  fc.assert(fc.property(fc.array(fc.boolean(), { maxLength: 32 }), flags => {
    const { raw, reads } = collect(flags);
    const decoded = decodeGnomeScene(raw, display)!;
    const ids = flags.flatMap((minimized, i) => minimized ? [] : [i + 1]).reverse();
    expect(decoded.windows.map(w => w.windowId)).toEqual(ids);
    expect(decoded.cursor).toEqual({ x: 22, y: 52 });
    expect(reads).toBe(ids.length);
    decoded.windows.forEach((w, i) => {
      expect(w.bounds.x).toBe(display.bounds.x + ids[i]!);
      expect(w.bounds.y).toBe(3);
      expect(w.isFrontmostInApp).toBe(i === 0);
      expect(w.title).toBeNull();
    });
  }));
});

test("an unmapped 0×0 Wayland surface never drops other snap targets", () => {
  const { raw } = collect([false, false]);
  const other = raw.windows[1];
  const empty = { x: 0, y: 0, width: 0, height: 0 };
  const unmapped = { ...raw.windows[0], bounds: empty, buffer: empty };
  for (const bad of [{ ...other, bounds: empty }, { ...other, buffer: empty }]) {
    expect(decodeGnomeScene({ ...raw, windows: [bad] }, display)).toBeNull();
  }
  for (const windows of [[other, unmapped], [unmapped, other]]) {
    expect(decodeGnomeScene({ ...raw, windows }, display)).toEqual(
      decodeGnomeScene({ ...raw, windows: [other] }, display)
    );
  }
});

test.each([128, 256, 512])("one stacking operation and one frame read per window at %i windows", n => {
  const { reads, sorts } = collect(Array(n).fill(false));
  expect({ reads, sorts }).toEqual({ reads: n, sorts: 1 });
});

test("never accept ambiguous or incomplete layout information", () => {
  const { raw } = collect([false]);
  for (const candidate of [
    collect([false], true).raw, { ...raw, version: 2 },
    { ...raw, windows: [...raw.windows, ...raw.windows] },
    { ...raw, windows: [raw.windows[0], {}] },
    { ...raw, monitor: { ...monitor, width: 1439 } }
  ]) expect(decodeGnomeScene(candidate, display)).toBeNull();
  expect(collect(Array(1025).fill(false)).reads).toBe(0);
});

test.each([[1, 1], [1.25, 2], [2, 2]])("Mutter window frames on a %sx display use %sx buffers", (scaleFactor, scale) => {
  const target = decodeGnomeScene(collect([false]).raw, display)!.windows[0]!;
  expect(gnomeWindowCrop(target, { ...display, scaleFactor })).toMatchObject({
    width: 301 * scale, height: 229 * scale, left: 22 * scale, top: 22 * scale,
    canvasWidth: 1440 * scale, canvasHeight: 900 * scale, scale
  });
  expect(gnomeWindowCrop({ ...target, pid: 0 }, display)).toBeNull();
  expect(gnomeWindowCrop({ ...target, bounds: { ...target.bounds, width: 1500 } }, display)).toBeNull();
  expect(sameGnomeTarget(target, target)).toBe(true);
  for (const replacement of [
    undefined, { ...target, pid: 99 }, { ...target, windowId: 2 },
    { ...target, gnome: { ...target.gnome!, sequence: 123 } },
    { ...target, bounds: { ...target.bounds, width: 302 } }
  ]) expect(sameGnomeTarget(target, replacement)).toBe(false);
});
