import { describe, expect, test } from "vitest";
import { applyLinuxGlobalShortcutStartup } from "../hotkeys/linux-global-shortcut-startup";

describe("Wayland global shortcut startup", () => {
  test.each([
    ["linux", { XDG_SESSION_TYPE: "wayland" }, "", true],
    ["linux", { WAYLAND_DISPLAY: "wayland-0" }, "ExistingFeature<Trial,AnotherFeature", true],
    ["linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }, "ExistingFeature", false],
    ["linux", {}, "", false],
    ["darwin", { XDG_SESSION_TYPE: "wayland" }, "ExistingFeature", false],
    ["win32", { XDG_SESSION_TYPE: "wayland" }, "ExistingFeature", false]
  ] as const)("configures the effective command line for %s %j", (platform, env, existing, wayland) => {
    const switches = new Map([
      ["disable-features", "OtherFeature"]
    ]);
    if (existing !== "") switches.set("enable-features", existing);

    applyLinuxGlobalShortcutStartup({
      appendSwitch: (name, value) => { switches.set(name, value); },
      getSwitchValue: name => switches.get(name) ?? ""
    }, env, platform);

    const expected = existing === "" ? [] : existing.split(",");
    if (wayland) expected.push("GlobalShortcutsPortal", "GlobalShortcutsPortalPreferredTrigger");
    expect(switches.get("enable-features")).toBe(expected.length === 0 ? undefined : expected.join(","));
    expect(switches.get("disable-features")).toBe("OtherFeature");
  });
});
