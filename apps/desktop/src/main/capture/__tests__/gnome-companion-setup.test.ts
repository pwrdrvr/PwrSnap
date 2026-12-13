import { beforeEach, expect, test, vi } from "vitest";
import { setupGnomeCompanion } from "../gnome-companion-setup";

const mocks = vi.hoisted(() => ({
  dialog: vi.fn(),
  active: vi.fn(),
  commands: [] as string[],
  files: new Map<string, string>(),
  cleanup: vi.fn()
}));
vi.mock("electron", () => ({ dialog: { showMessageBox: mocks.dialog } }));
vi.mock("../gnome-companion", () => ({ hasGnomeCompanion: mocks.active }));
vi.mock("node:fs/promises", () => ({
  mkdtemp: async () => "temp",
  writeFile: async (name: string, code: string) => mocks.files.set(name, code),
  rm: mocks.cleanup
}));
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const run = async (path: string, args: string[]) => {
    if (path === "/usr/bin/gnome-shell") return { stdout: "GNOME Shell 50.1" };
    mocks.commands.push(args[0]!);
    if (args[0] === "enable" && !mocks.commands.includes("install")) throw new Error("missing");
    return { stdout: "" };
  };
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.commands.length = 0;
  mocks.files.clear();
});

test.each([
  { active: true, response: 0, commands: [] },
  { active: false, response: 0, commands: [] },
  { active: true, response: 1, commands: ["disable"] },
  { active: false, response: 1, commands: ["enable", "pack", "install", "enable"] }
])("only a confirmed request changes the extension ($active, $response)", async ({ active, response, commands }) => {
  mocks.active.mockResolvedValue(active);
  mocks.dialog.mockResolvedValue({ response });
  await Promise.all([setupGnomeCompanion(), setupGnomeCompanion()]);
  expect(mocks.commands).toEqual(commands);
  if (commands.includes("install")) {
    expect([...mocks.files.values()].some(v => v.includes("export default class PwrSnapExtension"))).toBe(true);
    expect([...mocks.files.values()].some(v => v.includes("pwrsnap@pwrdrvr.com"))).toBe(true);
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  } else {
    expect(mocks.files.size).toBe(0);
  }
});
