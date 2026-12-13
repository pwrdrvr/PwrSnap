import { afterEach, expect, test, vi } from "vitest";

// Run the actual no-window diagnostic entry point. Its summary must count
// the same set it reported, including when capture and overlays are off.
const probe = vi.hoisted(() => ({
  ready: vi.fn(),
  exit: vi.fn(),
  displays: vi.fn(),
  write: vi.fn()
}));
vi.mock("node:fs/promises", () => ({ writeFile: probe.write, mkdtemp: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: () => "fixture" }));
vi.mock("electron", () => ({
  app: {
    commandLine: { getSwitchValue: () => "wayland" },
    whenReady: () => ({ then: probe.ready }),
    exit: probe.exit, setName: vi.fn(), setPath: vi.fn(), on: vi.fn()
  },
  screen: {
    getAllDisplays: probe.displays,
    getPrimaryDisplay: () => probe.displays()[0],
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => probe.displays()[0]
  }
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

test.each([1, 2, 4])("the probe reports %i displays and exits", async (count) => {
  probe.displays.mockReturnValue(Array.from({ length: count }, (_, id) => ({
    id, bounds: { x: id * 800, y: 0, width: 800, height: 600 }, scaleFactor: 1
  })));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const args = process.argv;
  try {
    process.argv = [...args, "--no-overlay", "--no-capture"];
    const entry = "../../../../scripts/linux-capture-probe.mjs";
    await import(entry);
    await probe.ready.mock.calls[0]![0]();
    expect(probe.write.mock.calls[0]![1]).toMatch(new RegExp(`displays\\s+${count}\\b`));
    expect(probe.exit).toHaveBeenCalledWith(0);
  } finally {
    process.argv = args;
  }
});
