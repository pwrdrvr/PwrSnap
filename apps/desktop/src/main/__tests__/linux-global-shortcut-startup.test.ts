import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

describe("Wayland global shortcut startup", () => {
  test("enables the GNOME shortcut portal before Electron becomes ready", () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const ready = source.indexOf("app.whenReady().then");
    expect(ready).toBeGreaterThan(0);

    // Electron 44.9.3 returns false for every registration on GNOME Wayland
    // without these flags. Match the production call before the ready boundary.
    const waylandStartup = source.slice(0, ready)
      .match(/if \(linuxSessionType\(\) === "wayland"\) \{([^}]*)\}/)?.[1];
    expect(waylandStartup).toBeDefined();
    expect(waylandStartup).toContain('app.commandLine.getSwitchValue("enable-features")');
    expect(waylandStartup).toMatch(
      /appendSwitch\(\s*"enable-features",[\s\S]*?"GlobalShortcutsPortal",\s*"GlobalShortcutsPortalPreferredTrigger"/
    );
  });
});
