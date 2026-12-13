// The user-visible half of the Wayland region-selector refusal.
//
// Kept out of linux-session.ts on purpose: that module is pure — env in,
// verdict out — and its unit tests import it with no Electron stub. This
// one talks to `dialog` and the command bus, so the impurity stays where
// it can be seen.
//
// Why the notice hangs off the refusal in the handler rather than off
// each trigger: it has to be visible from EVERY entry point, and it was
// not. `capture-trigger.ts` (global hotkeys, native tray menu) observed
// the dispatched result and explained it; the Library's Quick Capture
// button and the tray popover's tiles dispatch straight over IPC from
// the renderer and `void` the promise. So on Ubuntu the headline button
// of the app did nothing whatsoever — a log line and no UI — which is a
// worse failure than the misaligned selector the refusal replaced. One
// notice, raised where the refusal is decided, is the only shape a new
// button cannot silently opt out of.
//
// The desktop can offer its own screenshot UI even when our selector
// cannot be placed. Full Screen and the editor crop tool remain available
// on hosts with no interactive portal.

import { dialog } from "electron";
import type { Result, PwrSnapError } from "@pwrsnap/shared";
import { hasWaylandScreenshotPicker } from "./wayland-screenshot";
import { bus } from "../command-bus";
import { getMainLogger } from "../log";
import { WAYLAND_SELECTOR_MESSAGE } from "./linux-session";

/**
 * Let the alert leave the screen before the grab. On Wayland the portal
 * always interposes a permission prompt and a source picker, so in
 * practice seconds pass — but a portal configured to remember the choice
 * would not, and a dialog baked into the user's screenshot is exactly the
 * class of bug `hidePwrSnapChromeAndSettle` exists to prevent. Same 50ms
 * compositor flush it uses.
 */
const DIALOG_TEARDOWN_SETTLE_MS = 50;

type SystemPicker = () => Promise<Result<unknown, PwrSnapError>>;

let noticeOpen = false;

/**
 * Explain a refused interactive capture, and offer the capture that does
 * work here. Fire-and-forget: the caller returns its `Result` immediately
 * rather than holding the dispatch open behind a modal.
 */
export function showWaylandRefusalNotice(systemPicker?: SystemPicker): void {
  if (noticeOpen) return;
  noticeOpen = true;
  void offerCapture(systemPicker).catch(() => {
    getMainLogger("pwrsnap:capture").warn("Wayland capture notice failed");
  }).finally(() => {
    noticeOpen = false;
  });
}

async function offerCapture(systemPicker?: SystemPicker): Promise<void> {
  const offerPicker = systemPicker !== undefined && await hasWaylandScreenshotPicker();
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: "PwrSnap’s selector can’t open on Wayland with more than one display",
    detail: offerPicker
      ? "Use the system screenshot picker to choose what to capture. Available choices depend on your desktop. " +
        "You can also capture a full screen and crop it in PwrSnap."
      : WAYLAND_SELECTOR_MESSAGE,
    buttons: offerPicker
      ? ["Capture Full Screen", "Cancel", "Use System Picker"]
      : ["Capture Full Screen", "Cancel"],
    defaultId: offerPicker ? 2 : 0,
    cancelId: 1
  });
  const pick = offerPicker && response === 2 ? systemPicker : undefined;
  if (response !== 0 && !pick) return;
  await new Promise((resolve) => setTimeout(resolve, DIALOG_TEARDOWN_SETTLE_MS));
  const result = pick
    ? await pick()
    : await bus.dispatch("capture:fullScreen", {}, { principal: "ipc" });
  if (!result.ok && result.error.code !== "cancelled") {
    getMainLogger("pwrsnap:capture").warn("Wayland capture from notice failed", {
      code: result.error.code
    });
    await dialog.showMessageBox({
      type: "warning",
      message: pick ? "System screenshot failed" : "Full Screen capture failed",
      detail: result.error.message,
      buttons: ["OK"]
    });
  }
}
