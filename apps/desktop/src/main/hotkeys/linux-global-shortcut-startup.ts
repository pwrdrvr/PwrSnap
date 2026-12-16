import { linuxSessionType } from "../capture/linux-session";

export function applyLinuxGlobalShortcutStartup(
  commandLine: {
    appendSwitch(name: string, value: string): void;
    getSwitchValue(name: string): string;
  },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): void {
  if (linuxSessionType(env, platform) !== "wayland") return;

  // Electron 44 does not enable preferred triggers on GNOME Wayland.
  // Without the feature Chromium rejects every global shortcut there.
  const features = [
    commandLine.getSwitchValue("enable-features"),
    "GlobalShortcutsPortal",
    "GlobalShortcutsPortalPreferredTrigger"
  ];
  commandLine.appendSwitch("enable-features", features.filter(Boolean).join(","));
}
