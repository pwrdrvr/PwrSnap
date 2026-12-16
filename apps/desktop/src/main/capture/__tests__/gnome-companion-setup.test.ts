import { beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import { setupGnomeCompanion } from "../gnome-companion-setup";

const mocks = vi.hoisted(() => ({
  shellVersion: vi.fn(),
  commands: [] as string[],
  files: new Map<string, string>(),
  cleanup: vi.fn(),
  installed: false,
  missingFile: "",
  discovered: false,
  enabled: false,
  scene: true,
  failure: "",
  displays: [{ id: 3 }]
}));
vi.mock("../../log", () => ({ getMainLogger: () => ({ warn: vi.fn() }) }));
vi.mock("electron", () => ({
  screen: { getAllDisplays: () => mocks.displays }
}));
vi.mock("../gnome-companion", () => ({
  gnomeWayland: () => true,
  gnomeWindowList: async () => mocks.scene && mocks.enabled ? { windows: [] } : null
}));
vi.mock("node:fs/promises", () => ({
  lstat: async (path: string) => {
    if (!mocks.installed || (mocks.missingFile && path.endsWith(mocks.missingFile))) {
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    }
    const directory = path.endsWith("pwrsnap@pwrdrvr.com");
    return { isDirectory: () => directory, isFile: () => !directory, size: 123 };
  },
  mkdtemp: async () => "temp",
  writeFile: async (name: string, code: string) => mocks.files.set(name, code),
  rm: mocks.cleanup
}));
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const run = async (path: string, args: string[]) => {
    if (path === "/usr/bin/gdbus") return mocks.shellVersion(args);
    if (path === "/usr/bin/gjs") {
      if (args.length !== 2 || args[0] !== "-c") throw new Error("expected a read-only probe");
      return { stdout: mocks.enabled ? "enabled\n" : "disabled\n" };
    }
    const command = args[0]!;
    if (command === mocks.failure) throw new Error("failed");
    if (command === "list") {
      return { stdout: mocks.discovered && (!args.includes("--enabled") || mocks.enabled)
        ? "pwrsnap@pwrdrvr.com\n" : "other@example.org\n" };
    }
    mocks.commands.push(command);
    if (command === "enable" && !mocks.discovered) throw new Error("unknown");
    if (command === "install") {
      if (mocks.installed) throw new Error("already installed");
      mocks.installed = true;
    }
    if (command === "enable" || command === "disable") mocks.enabled = command === "enable";
    return { stdout: "" };
  };
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

function reset() {
  vi.clearAllMocks();
  mocks.shellVersion.mockResolvedValue({ stdout: "(<'50.1'>,)\n" });
  mocks.commands.length = 0;
  mocks.files.clear();
  mocks.missingFile = "";
  Object.assign(mocks, { installed: false, discovered: false, enabled: false, scene: true,
    failure: "", displays: [{ id: 3 }] });
}
beforeEach(reset);

test.each([
  ["(<'50'>,)", "missing"],
  ["(<'50.1'>,)\n", "missing"],
  ["(<'49.9'>,)", "unsupported"],
  ["(<'51'>,)", "unsupported"],
  ["(<'500'>,)", "unsupported"],
  ["GNOME Shell 50.1", "unsupported"]
] as const)("probe never changes the running Shell (%s)", async (stdout, status) => {
  mocks.shellVersion.mockResolvedValue({ stdout });
  await expect(setupGnomeCompanion("status")).resolves.toBe(status);
  expect(mocks.commands).toEqual([]);
});

const operations = ["status", "install", "login", "enable", "disable"] as const;
async function replay(steps: readonly (typeof operations)[number][]) {
  reset();
  let state = "missing";
  const writes: string[] = [];
  for (const step of steps) {
    if (step === "login") {
      mocks.discovered = mocks.installed;
      if (state === "pending-login") state = "disabled";
    } else if (step === "install" && state === "missing") {
      state = "pending-login";
      writes.push("pack", "install");
    } else if (step === "enable" && state === "disabled") {
      state = "ready";
      writes.push("enable");
    } else if (step === "disable" && state === "ready") {
      state = "disabled";
      writes.push("disable");
    }
    const action = step === "login" ? "status" : step;
    const results = await Promise.all([setupGnomeCompanion(action), setupGnomeCompanion(action)]);
    expect(mocks.commands).toEqual(writes);
    expect(results).toEqual([state, state]);
  }
}

test("install and retry before login, then enable by UUID when discovered", async () => {
  await replay(["install", "install", "enable", "login", "enable", "disable"]);
  expect([...mocks.files.values()].some(v => v.includes("export default class PwrSnapExtension"))).toBe(true);
  expect([...mocks.files.values()].some(v => v.includes("pwrsnap@pwrdrvr.com"))).toBe(true);
  expect(mocks.cleanup).toHaveBeenCalledOnce();
});

test("only explicit actions valid for the current state mutate GNOME", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...operations), { maxLength: 14 }), replay));
});

test("enable failure never reinstalls and a dead socket never reports ready", async () => {
  mocks.discovered = true;
  mocks.failure = "enable";
  expect(await setupGnomeCompanion("enable")).toBe("error");
  expect(mocks.files.size).toBe(0);
  mocks.failure = "";
  mocks.scene = false;
  expect(await setupGnomeCompanion("enable")).toBe("unavailable");
  expect(await setupGnomeCompanion("disable")).toBe("disabled");
});

test("install failure cleans up staging and keeps setup retryable", async () => {
  mocks.failure = "install";
  expect(await setupGnomeCompanion("install")).toBe("error");
  expect(mocks.cleanup).toHaveBeenCalledOnce();
  expect(await setupGnomeCompanion("status")).toBe("missing");
});

test("multiple displays explain fallback without losing the option to disable", async () => {
  mocks.discovered = true;
  mocks.enabled = true;
  mocks.displays.push({ id: 4 });
  expect(await setupGnomeCompanion("status")).toBe("multiple-displays");
  expect(await setupGnomeCompanion("disable")).toBe("disabled");
  expect(mocks.commands).toEqual(["disable"]);
});

test("an existing login preference is reported without changing it", async () => {
  mocks.installed = mocks.enabled = true;
  expect(await setupGnomeCompanion("status")).toBe("enabled-next-login");
  expect(mocks.commands).toEqual([]);
});

test("status, enable, repeated enable, disable and status observe the queued order", async () => {
  mocks.discovered = true;
  const actions = ["status", "enable", "enable", "disable", "status"] as const;
  const results = await Promise.all(actions.map(setupGnomeCompanion));
  expect(results).toEqual(["disabled", "ready", "ready", "disabled", "disabled"]);
  expect(mocks.commands).toEqual(["enable", "disable"]);
  expect(mocks.shellVersion).toHaveBeenCalledTimes(3);
});

test("a status probe cannot swallow an explicit install", async () => {
  const results = await Promise.all([setupGnomeCompanion("status"), setupGnomeCompanion("install")]);
  expect(results).toEqual(["missing", "pending-login"]);
  expect(mocks.commands).toEqual(["pack", "install"]);
});

test("concurrent mutations apply in order and duplicate requests share work", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("enable", "disable", "status"), {
    minLength: 1, maxLength: 12
  }), async actions => {
    reset();
    mocks.discovered = true;
    const expected: string[] = [];
    let enabled = false;
    const results = ["status", ...actions].map(action => {
      if (action !== "status" && enabled !== (action === "enable")) {
        expected.push(action);
        enabled = !enabled;
      }
      return enabled ? "ready" : "disabled";
    });
    const actual = await Promise.all([setupGnomeCompanion("status"), ...actions.map(setupGnomeCompanion)]);
    expect(mocks.commands).toEqual(expected);
    expect(actual).toEqual(results);
    expect(mocks.enabled).toBe(enabled);
  }));
});

test.each(["metadata.json", "extension.js"])("a partial install missing %s cannot be fixed by signing out", async file => {
  mocks.installed = true;
  mocks.missingFile = file;
  for (const action of ["status", "install", "enable"] as const) {
    expect(await setupGnomeCompanion(action)).toBe("error");
    expect(mocks.commands).toEqual([]);
  }
});
