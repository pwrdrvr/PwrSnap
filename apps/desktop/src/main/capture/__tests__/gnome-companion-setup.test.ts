import { beforeEach, expect, test, vi } from "vitest";
import { setupGnomeCompanion } from "../gnome-companion-setup";

const mocks = vi.hoisted(() => ({
  dialog: vi.fn(),
  active: vi.fn(),
  shellVersion: vi.fn(),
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
    if (path === "/usr/bin/gdbus") return mocks.shellVersion(args);
    mocks.commands.push(args[0]!);
    if (args[0] === "enable" && !mocks.commands.includes("install")) throw new Error("missing");
    return { stdout: "" };
  };
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.shellVersion.mockResolvedValue({ stdout: "(<'50.1'>,)\n" });
  mocks.commands.length = 0;
  mocks.files.clear();
});

test.each([
  ["(<'50'>,)", true],
  ["(<'50.1'>,)\n", true],
  ["(<'49.9'>,)", false],
  ["(<'51'>,)", false],
  ["(<'500'>,)", false],
  ["GNOME Shell 50.1", false]
] as const)("only a supported running Shell can reach setup (%s)", async (stdout, supported) => {
  mocks.shellVersion.mockResolvedValue({ stdout });
  mocks.active.mockResolvedValue(false);
  mocks.dialog.mockResolvedValue({ response: 0 });
  await setupGnomeCompanion();
  expect(mocks.shellVersion).toHaveBeenCalledWith([
    "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell",
    "--method", "org.freedesktop.DBus.Properties.Get", "org.gnome.Shell", "ShellVersion"
  ]);
  expect(mocks.active).toHaveBeenCalledTimes(supported ? 1 : 0);
  expect(mocks.commands).toEqual([]);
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
