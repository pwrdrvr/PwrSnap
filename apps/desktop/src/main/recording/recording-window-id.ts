import type { BrowserWindow } from "electron";

// BrowserWindow.id is Electron-local. On macOS the middle component of
// getMediaSourceId() is the CGWindowID, even before the renderer loads.
export function recordingWindowId(window: BrowserWindow): number {
  const match = /^window:(\d+):\d+$/.exec(window.getMediaSourceId());
  const id = Number(match?.[1]);
  if (!Number.isInteger(id) || id <= 0 || id > 0xffff_ffff) {
    throw new Error("Recording overlay has no valid macOS window ID");
  }
  return id;
}
