// Only called for human-initiated still captures, under the same exclusive
// picker lease as the portal. Never present setup above a frozen selector.
import { setTimeout as delay } from "node:timers/promises";
import { dialog } from "electron";
import type { GnomePickerStatus } from "@pwrsnap/shared";
import { getMainLogger } from "../log";
import { bus } from "../command-bus";
import { hasGnomeCompanion } from "./gnome-companion";
import { setupGnomeCompanion } from "./gnome-companion-setup";

export type SnappingRequest = "quick" | "window" | "empty-stack";
type Route = "selector" | "portal" | "cancel";
const privacy = "The extension shares window positions, app identities and pointer location with local programs running as you. It shares no images or window titles.";

// The running Shell is fixed for this desktop session. Give a transient
// failure one later Quick Capture retry. Explicit Window and Settings
// requests can still check again at any time.
let unsupported = false;
let seen = false;
let failures = 0;
let retryAfter = 0;

export function shouldOfferQuickSnapping(): boolean {
  return !seen && !unsupported && failures < 2 && Date.now() >= retryAfter;
}

// Only cache whether onboarding is needed. The selector always reads a
// fresh window list, including after the extension is toggled externally.
export async function needsSnappingSetup(prompted: boolean): Promise<boolean> {
  if (prompted || await hasGnomeCompanion()) seen = true;
  return shouldOfferQuickSnapping();
}

export function resetSnappingOfferForTests(): void {
  seen = unsupported = false;
  failures = retryAfter = 0;
}

async function prompt(windowOnly: boolean, message: string, detail: string, action?: string) {
  const alternative = action ? "Continue Without It" : "Continue Capture";
  const buttons = ["Cancel", windowOnly ? "Use System Window List" : alternative];
  if (action) buttons.push(action);
  const { response } = await dialog.showMessageBox({
    message, detail, buttons, cancelId: 0, defaultId: windowOnly ? 0 : 1, noLink: true
  });
  return response;
}

function explanation(state: GnomePickerStatus): [string, string] {
  switch (state) {
    case "enabled-next-login":
      return ["Window snapping is installed", "Sign out of your desktop and sign back in to activate it. You can still drag to select an area in Quick Capture now."];
    case "pending-login":
      return ["Window snapping is installed", "Sign out of your desktop and sign back in, then choose Quick Capture or Capture Window to enable the extension."];
    case "ready":
      return ["No selectable windows found", "Open a window on this desktop and try again, or use the system window list."];
    case "unavailable":
      return ["Window snapping is unavailable", "Check that user extensions are turned on in GNOME Extensions, then try again."];
    default:
      return ["Couldn’t set up window snapping", "Check Window snapping in Settings → Hotkeys. You can still drag to select an area in Quick Capture."];
  }
}

export async function offerWindowSnapping(
  request: SnappingRequest, alreadyPrompted: boolean
): Promise<Route> {
  const windowOnly = request !== "quick";
  // Recheck after admission in case another request finished during preflight.
  if (!windowOnly && !shouldOfferQuickSnapping()) return "selector";
  if (unsupported) return "portal";
  let state = await setupGnomeCompanion("status");
  if (state === "unsupported") unsupported = true;
  if (state === "unsupported" || state === "hidden" || state === "multiple-displays") {
    return windowOnly ? "portal" : "selector";
  }
  if (!windowOnly && (state === "pending-login" || state === "enabled-next-login" || state === "ready")) {
    // An app restart cannot finish the Shell's discovery. Retry on the
    // next login without repeating the sign-out notice on every launch.
    seen = true;
    return "selector";
  }
  if (state === "ready" && request !== "empty-stack") return "selector";
  if (!windowOnly && (state === "error" || state === "unavailable")) {
    failures++;
    retryAfter = Date.now() + 60_000;
    return "selector";
  }

  let response: number;
  let requestedInstall = false;
  if (state === "missing" || state === "disabled") {
    const install = state === "missing";
    response = await prompt(windowOnly, "Select windows with one click?",
      "PwrSnap needs a desktop extension so you can hover over a window and click to select it. " +
      "You can still drag to select an area without it." +
      (install ? " You may need to sign out and back in. Quick Capture will then offer to enable it." : "") + "\n\n" + privacy +
      "\n\nYou can change this later in Settings → Hotkeys → Window snapping.",
      install ? "Install Extension" : "Enable Extension");
    if (response === 2) {
      requestedInstall = install;
      state = await setupGnomeCompanion(install ? "install" : "enable");
      response = state === "ready" ? 2 : await prompt(windowOnly, ...explanation(state));
    }
  } else {
    response = await prompt(windowOnly, ...explanation(state));
  }

  // Installation and enablement may span logins. Finish this session's
  // offer now, but keep the next step eligible until GNOME discovers it.
  // Even an earlier skip can be superseded by an explicit Window install.
  seen = true;
  const finished = state !== "pending-login" || (alreadyPrompted && !requestedInstall);
  if (finished !== alreadyPrompted) {
    const saved = await bus.dispatch("settings:write", { recording: { windowSnappingPrompted: finished } },
      { principal: "ipc" }).catch(() => null);
    if (!saved?.ok) {
      getMainLogger("pwrsnap:gnome-picker").warn("Could not save window snapping setup progress");
    }
  }
  if (response === 1 && windowOnly) return "portal";
  if (response !== 1 && !(response === 2 && state === "ready")) return "cancel";
  // Let the compositor remove the dialog before taking a frozen snapshot.
  await delay(50);
  return "selector";
}
