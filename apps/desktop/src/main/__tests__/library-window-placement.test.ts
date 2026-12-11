// The rule: on macOS a new Library window opens on the display under the
// pointer, inside its work area. Without a position AppKit chose the main
// display; with a full-screen app there, PwrSnap became the active app on
// a display whose menu bar was hidden, and its status item vanished from
// the display the user was on until the window was dragged across.

import fc from "fast-check";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

type Rect = { x: number; y: number; width: number; height: number };
type Display = { id: number; bounds: Rect; workArea: Rect };

const electronMock = vi.hoisted(() => ({
  constructedOptions: [] as Array<Record<string, unknown>>,
  displays: [] as Display[],
  cursor: { x: 0, y: 0 }
}));

/** Any method a window, its webContents or session is asked for. */
function stub(): unknown {
  const fn = vi.fn(() => proxy);
  const proxy: unknown = new Proxy(fn, {
    get: (target, prop) => {
      if (prop === "then") return undefined;
      if (prop === "id") return 1;
      if (prop === "isDestroyed") return () => false;
      const cache = target as unknown as Record<PropertyKey, unknown>;
      if (!(prop in cache)) cache[prop] = stub();
      return cache[prop];
    }
  });
  return proxy;
}

function contains(rect: Rect, point: { x: number; y: number }): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

vi.mock("electron", () => {
  class BrowserWindow {
    static fromId = vi.fn(() => null);
    static getFocusedWindow = vi.fn(() => null);
    static getAllWindows = vi.fn(() => []);
    constructor(options: Record<string, unknown>) {
      electronMock.constructedOptions.push(options);
      return stub() as BrowserWindow;
    }
  }
  const nearest = (point: { x: number; y: number }): Display =>
    electronMock.displays.find((display) => contains(display.bounds, point)) ?? electronMock.displays[0]!;
  return {
    app: stub(),
    ipcMain: stub(),
    nativeTheme: stub(),
    session: stub(),
    shell: stub(),
    Menu: stub(),
    screen: {
      getCursorScreenPoint: () => electronMock.cursor,
      getDisplayNearestPoint: nearest,
      getPrimaryDisplay: () => electronMock.displays[0]!,
      getDisplayMatching: (rect: Rect) => nearest({ x: rect.x, y: rect.y }),
      getAllDisplays: () => electronMock.displays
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
  STARTUP_BG_DARK: "#000000",
  STARTUP_BG_LIGHT: "#ffffff"
}));

vi.mock("../log", () => ({
  getMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
  vi.resetModules();
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.stubEnv("PWRSNAP_E2E", "");
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
});

// Two to three displays side by side, each with a menu-bar inset, at
// least the Library's minimum size; the pointer on any of them.
const layoutArb = fc
  .array(
    fc.record({
      width: fc.integer({ min: 1280, max: 3840 }),
      height: fc.integer({ min: 800, max: 2160 }),
      top: fc.integer({ min: -400, max: 400 })
    }),
    { minLength: 2, maxLength: 3 }
  )
  .chain((sizes) =>
    fc.record({
      sizes: fc.constant(sizes),
      on: fc.nat(sizes.length - 1),
      fx: fc.double({ min: 0, max: 0.999, noNaN: true }),
      fy: fc.double({ min: 0, max: 0.999, noNaN: true })
    })
  );

test("a new Library window opens inside the work area of the display under the pointer", async () => {
  await fc.assert(
    fc.asyncProperty(layoutArb, async ({ sizes, on, fx, fy }) => {
      let x = 0;
      electronMock.displays = sizes.map((size, index) => {
        const bounds = { x, y: size.top, width: size.width, height: size.height };
        x += size.width;
        return { id: index + 1, bounds, workArea: { ...bounds, y: bounds.y + 25, height: bounds.height - 25 } };
      });
      const target = electronMock.displays[on]!;
      electronMock.cursor = {
        x: Math.floor(target.bounds.x + fx * target.bounds.width),
        y: Math.floor(target.bounds.y + fy * target.bounds.height)
      };
      electronMock.constructedOptions.length = 0;
      vi.resetModules();

      const { createMainWindow } = await import("../window");
      createMainWindow();

      const options = electronMock.constructedOptions[0] as Partial<Rect>;
      expect(options.x, "the window has a position").toBeTypeOf("number");
      const wa = target.workArea;
      expect(options.x!).toBeGreaterThanOrEqual(wa.x);
      expect(options.y!).toBeGreaterThanOrEqual(wa.y);
      expect(options.x! + options.width!).toBeLessThanOrEqual(wa.x + wa.width);
      expect(options.y! + options.height!).toBeLessThanOrEqual(wa.y + wa.height);
    }),
    { numRuns: 25 }
  );
}, 60_000);
