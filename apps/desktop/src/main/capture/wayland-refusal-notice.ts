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

import { dialog, nativeImage } from "electron";
import type { Result, PwrSnapError } from "@pwrsnap/shared";
import { hasWaylandScreenshotPicker } from "./wayland-screenshot";
import { previewSafeRaster } from "../image/safe-raster-decode";
import { bus } from "../command-bus";
import { getMainLogger } from "../log";
import { WAYLAND_SELECTOR_MESSAGE } from "./linux-session";

/**
 * Let the alert leave the screen before the grab. The portal may take
 * the screenshot immediately. A dialog baked into the screenshot is the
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

// Even a v2 portal can ignore the interactive hint and return every
// monitor. Ask about the actual bytes before any import or enrichment.
export async function confirmWaylandScreenshot(image: Buffer): Promise<boolean> {
  const { preview, metadata } = await previewSafeRaster(image);
  const icon = nativeImage.createFromBuffer(preview);
  if (icon.isEmpty()) throw new Error("Could not preview the system screenshot");
  const { response } = await dialog.showMessageBox({
    icon,
    message: "Save this screenshot to PwrSnap?",
    detail: `The system returned a ${metadata.widthPx} × ${metadata.heightPx} image. ` +
      "It may include your entire desktop, even if you requested a selection.",
    buttons: ["Cancel", "Save Screenshot"],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  return response === 1;
}

async function offerCapture(systemPicker?: SystemPicker): Promise<void> {
  const offerPicker = systemPicker !== undefined && await hasWaylandScreenshotPicker();
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: "PwrSnap’s selector can’t open on Wayland with more than one display",
    detail: offerPicker
      ? "Request a screenshot from your desktop and confirm it before saving. Selection options vary by desktop. " +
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
