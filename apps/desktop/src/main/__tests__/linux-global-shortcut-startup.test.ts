import fc from "fast-check";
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

function launchFeatures({
  session = "wayland",
  ozone = "",
  inherited = "",
  launches = 1
}: {
  session?: string;
  ozone?: string;
  inherited?: string;
  launches?: number;
}): { features: string; writes: number } {
  let features = inherited;
  let writes = 0;
  for (let i = 0; i < launches; i++) {
    applyLinuxGlobalShortcutStartup({
      getSwitchValue: (name) => name === "ozone-platform" ? ozone : features,
      appendSwitch: (_name, value) => { features = value; writes++; }
    }, { XDG_SESSION_TYPE: session, DISPLAY: ":0" }, "linux");
  }
  return { features, writes };
}

const portal = "GlobalShortcutsPortal";
const preferred = "GlobalShortcutsPortalPreferredTrigger";

describe("Wayland shortcut startup with explicit or inherited switches", () => {
  test("uses an explicit Ozone backend ahead of the session type", () => {
    expect(launchFeatures({ ozone: "x11" })).toEqual({ features: "", writes: 0 });
    expect(launchFeatures({ ozone: "headless" })).toEqual({ features: "", writes: 0 });
    expect(launchFeatures({ ozone: "wayland", session: "x11" }).features).toBe(
      `${portal},${preferred}`
    );
  });

  test("keeps an existing parameterized feature entry", () => {
    const inherited = `${portal}:a/b,${preferred}<Trial`;
    expect(launchFeatures({ inherited, launches: 2 })).toEqual({ features: inherited, writes: 0 });
  });

  test("a second launch can inherit both portal features without adding them again", () => {
    expect(launchFeatures({ launches: 2 })).toEqual({
      features: `${portal},${preferred}`,
      writes: 1
    });
  });

  test("matches the effective-backend and inherited-feature model", () => {
    fc.assert(fc.property(
      fc.constantFrom("wayland", "x11"),
      fc.constantFrom("", "auto", "wayland", "x11", "headless"),
      fc.uniqueArray(fc.constantFrom("Unrelated", `${portal}<Trial`, preferred), { maxLength: 3 }),
      fc.integer({ min: 1, max: 32 }),
      (session, ozone, initial, launches) => {
        const isWayland = ozone === "" || ozone === "auto" ? session === "wayland" : ozone === "wayland";
        const expected: string[] = initial.slice();
        if (isWayland && !initial.includes(`${portal}<Trial`)) expected.push(portal);
        if (isWayland && !initial.includes(preferred)) expected.push(preferred);
        expect(launchFeatures({ session, ozone, inherited: initial.join(","), launches })).toEqual({
          features: expected.join(","),
          writes: Number(expected.length > initial.length)
        });
      }
    ));
  });

  test.each([16, 32, 64])("writes the switch once across %i launches that inherit the previous value", launches => {
    const result = launchFeatures({ launches });
    expect({ entries: result.features.split(",").length, writes: result.writes }).toEqual({
      entries: 2,
      writes: 1
    });
  });
});
