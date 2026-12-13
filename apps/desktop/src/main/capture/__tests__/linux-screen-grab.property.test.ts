import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import { captureScreen, captureWindow } from "../screencapture";

const mocks = vi.hoisted(() => ({
  info: vi.fn(),
  getSources: vi.fn(),
  getAllDisplays: vi.fn(),
  writeFile: vi.fn(),
  execFile: vi.fn()
}));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("node:fs/promises", () => ({
  mkdtemp: async () => "/tmp/grab",
  writeFile: mocks.writeFile
}));
vi.mock("electron", () => ({
  desktopCapturer: { getSources: mocks.getSources },
  screen: { getAllDisplays: mocks.getAllDisplays },
  nativeImage: {}
}));
vi.mock("../../log", () => ({ getMainLogger: () => ({ info: mocks.info, warn: vi.fn() }) }));
vi.mock("sharp", () => ({ default: vi.fn() }));
vi.mock("../permissions", () => ({ classifyCaptureError: () => "error" }));

const platform = process.platform;
const display = { id: 8, bounds: { x: 0, y: 0, width: 1, height: 1 }, scaleFactor: 1 };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64"
);
const portal = Buffer.from("portal selection");
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  mocks.getAllDisplays.mockReturnValue([display]);
  mocks.getSources.mockResolvedValue([{
    display_id: "",
    thumbnail: { isEmpty: () => false, getSize: () => display.bounds, toPNG: () => portal }
  }]);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test("one user grab on GNOME needs one compositor frame and no portal picker", async () => {
  mocks.execFile.mockImplementation((_file, _args, _options, done) => done(null, png));
  const result = await captureScreen(8, undefined, { userInitiated: true });
  expect(result.ok).toBe(true);
  expect(mocks.getSources).not.toHaveBeenCalled();
  expect(mocks.execFile).toHaveBeenCalledTimes(1);
  expect(mocks.writeFile).toHaveBeenCalledWith(expect.any(String), png);
});

test("each request gets fresh pixels or exactly one fallback, independent of earlier failures", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({
      session: fc.constantFrom("gnome", "x11", "other", "multi"),
      local: fc.boolean(),
      outcome: fc.constantFrom("success", "timeout", "truncated", "wrong-size", "missing")
    }), { minLength: 1, maxLength: 16 }),
    async (requests) => {
      vi.clearAllMocks();
      let nativeCalls = 0;
      let pickerCalls = 0;
      for (const { session, local, outcome } of requests) {
        vi.stubEnv("XDG_CURRENT_DESKTOP", session === "other" ? "KDE" : "ubuntu:GNOME");
        vi.stubEnv("XDG_SESSION_TYPE", session === "x11" ? "x11" : "wayland");
        vi.stubEnv("DISPLAY", ":0");
        mocks.getAllDisplays.mockReturnValue(session === "multi" ? [display, { ...display, id: 9 }] : [display]);
        mocks.execFile.mockImplementation((_file, _args, _options, done) => {
          if (outcome === "timeout" || outcome === "missing") {
            done(new Error(outcome), png);
          } else if (outcome === "wrong-size") {
            const wrong = Buffer.from(png);
            wrong.writeUInt32BE(2, 16);
            wrong.writeUInt32BE(2, 20);
            done(null, wrong);
          } else {
            done(null, outcome === "truncated" ? png.subarray(0, -1) : png);
          }
        });
        const result = await captureScreen(8, undefined, { userInitiated: local, displayMatch: "report" });
        const eligible = local && session === "gnome";
        if (eligible) nativeCalls++;
        const useNative = eligible && outcome === "success";
        if (!useNative) pickerCalls++;
        expect(result.ok).toBe(true);
        expect(mocks.execFile).toHaveBeenCalledTimes(nativeCalls);
        expect(mocks.getSources).toHaveBeenCalledTimes(pickerCalls);
        expect(mocks.writeFile).toHaveBeenLastCalledWith(expect.any(String), useNative ? png : portal);
      }
      expect(mocks.writeFile).toHaveBeenCalledTimes(requests.length);
    }
  ));
});

test("a hotplug during the grab cannot publish a stale frame", async () => {
  mocks.execFile.mockImplementation((_file, _args, _options, done) => {
    mocks.getAllDisplays.mockReturnValue([{ ...display, id: 9 }]);
    done(null, png);
  });
  expect(await captureScreen(8, undefined, { userInitiated: true })).toMatchObject({ ok: false });
  expect(mocks.getSources).not.toHaveBeenCalled();
  expect(mocks.writeFile).not.toHaveBeenCalled();
});

test("All Screens targets distinct same-shaped displays without a picker per tile", async () => {
  const left = { ...display, id: 9, bounds: { ...display.bounds, x: -1 } };
  mocks.getAllDisplays.mockReturnValue([display, left]);
  mocks.execFile.mockImplementation((_file, _args, _options, done) => done(null, png));
  const options = { userInitiated: true, allScreens: { displays: mocks.getAllDisplays() } };
  for (const target of [left, display]) {
    expect(await captureScreen(target.id, undefined, options))
      .toMatchObject({ ok: true, displayId: target.id });
  }
  expect(mocks.getSources).not.toHaveBeenCalled();
  expect(mocks.execFile).toHaveBeenCalledTimes(2);
  expect(mocks.execFile.mock.calls[0]![1]).not.toEqual(mocks.execFile.mock.calls[1]![1]);
});

test.each([true, false])("All Screens sticks with its first backend (Mutter available: %s)", async (nativeFirst) => {
  const left = { ...display, id: 9, bounds: { ...display.bounds, x: -1 } };
  const displays = [left, display];
  mocks.getAllDisplays.mockReturnValue(displays);
  let calls = 0;
  mocks.execFile.mockImplementation((_file, _args, _options, done) => {
    const available = calls++ === 0 ? nativeFirst : !nativeFirst;
    done(available ? null : new Error("timeout"), png);
  });
  const options = { userInitiated: true, allScreens: { displays: mocks.getAllDisplays() } };
  expect((await captureScreen(left.id, undefined, options)).ok).toBe(true);
  expect((await captureScreen(display.id, undefined, options)).ok).toBe(!nativeFirst);
  expect(mocks.getSources).toHaveBeenCalledTimes(nativeFirst ? 0 : 2);
  expect(mocks.execFile).toHaveBeenCalledTimes(nativeFirst ? 2 : 1);
  expect(mocks.writeFile.mock.calls.map(([, bytes]) => bytes)).toEqual(nativeFirst ? [png] : [portal, portal]);
});

test.each(["missing", "empty", "error", "available"])("X11 window capture keeps titles private and uses only Electron (%s)", async (state) => {
  vi.stubEnv("XDG_SESSION_TYPE", "x11");
  vi.stubEnv("DISPLAY", ":0");
  mocks.execFile.mockImplementation((_file, _args, _options, done) => done(new Error("ENOENT")));
  const source = {
    id: "window:101:0", name: "Private document",
    thumbnail: { isEmpty: () => state === "empty", getSize: () => display.bounds, toPNG: () => state === "empty" ? Buffer.alloc(0) : png }
  };
  if (state === "error") mocks.getSources.mockRejectedValueOnce(new Error("unavailable"));
  else mocks.getSources.mockResolvedValueOnce([state === "missing" ? { ...source, id: "window:102:0" } : source]);
  const result = await captureWindow(101);
  expect(result.ok).toBe(state === "available");
  expect(mocks.writeFile).toHaveBeenCalledTimes(state === "available" ? 1 : 0);
  expect(mocks.execFile).not.toHaveBeenCalled();
  expect(JSON.stringify(mocks.info.mock.calls)).not.toContain(source.name);
});
