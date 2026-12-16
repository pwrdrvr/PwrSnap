import {
  acceleratorToDisplayKeys,
  type HotkeyRegistrationStatusSnapshot,
  type HotkeySettingKey,
  type Settings,
  type ShortcutPlatform
} from "@pwrsnap/shared";

/** The hotkey each capture-toolbar button advertises in its tooltip.
 *  Region and Window have no tray button (Quick Capture covers both),
 *  and the All Screens hotkey captures stitched, so its chord belongs to
 *  the stitched button; the split button has none. */
export const TRAY_MODE_HOTKEY: Readonly<
  Record<"full" | "allStitched" | "timed", HotkeySettingKey>
> = {
  full: "fullScreen",
  allStitched: "allScreens",
  timed: "timed"
};

/**
 * A tray hint describes runtime ownership, not just persisted intent. Fail
 * closed while status is loading, after a boot conflict, while recording has
 * suspended registration, or when an older status snapshot names a different
 * accelerator.
 */
export function activeTrayHotkeyKeys(
  hotkeys: Settings["hotkeys"],
  status: HotkeyRegistrationStatusSnapshot | null,
  key: HotkeySettingKey,
  platform: ShortcutPlatform
): string[] {
  const accelerator = hotkeys[key];
  const registration = status?.[key];
  if (
    accelerator.length === 0 ||
    registration?.state !== "active" ||
    registration.accelerator !== accelerator
  ) {
    return [];
  }
  return registration.portalTrigger === undefined
    ? acceleratorToDisplayKeys(accelerator, platform)
    : registration.portalTrigger === null ? [] : [registration.portalTrigger];
}
