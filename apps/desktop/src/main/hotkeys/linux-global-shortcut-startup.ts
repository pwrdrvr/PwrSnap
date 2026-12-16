import { linuxSessionType } from "../capture/linux-session";

export function applyLinuxGlobalShortcutStartup(
  commandLine: {
    appendSwitch(name: string, value: string): void;
    getSwitchValue(name: string): string;
  },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform !== "linux") return;
  const ozone = commandLine.getSwitchValue("ozone-platform");
  const usesWayland = ozone === "" || ozone === "auto"
    ? linuxSessionType(env, platform) === "wayland"
    : ozone === "wayland";
  if (!usesWayland) return;

  // Electron 44 does not enable preferred triggers on GNOME Wayland.
  // Without the feature Chromium rejects every global shortcut there.
  const enabled = commandLine.getSwitchValue("enable-features");
  const enabledNames = new Set(enabled.split(",").map(entry => entry.trim().split(/[<:]/, 1)[0]));
  const missing = [
    "GlobalShortcutsPortal",
    "GlobalShortcutsPortalPreferredTrigger"
  ].filter(name => !enabledNames.has(name));
  if (missing.length > 0) {
    commandLine.appendSwitch("enable-features", [enabled, ...missing].filter(Boolean).join(","));
  }
}
