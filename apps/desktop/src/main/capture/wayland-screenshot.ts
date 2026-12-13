import { execFile } from "node:child_process";
import { PASTE_IMAGE_MAX_BYTES } from "@pwrsnap/shared";
import script from "./wayland-screenshot.gjs?raw";

// Version 2 understands the interactive hint. The backend can still
// ignore it, so the caller must confirm the result before importing.
export function hasWaylandScreenshotPicker(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/usr/bin/gjs", ["-c", script, "probe"], {
      timeout: 1000, killSignal: "SIGKILL", maxBuffer: 4096
    }, (error) => resolve(error === null));
  });
}

export function pickWaylandScreenshot(mode: "capture" | "window" = "capture"): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/gjs", ["-c", script, mode], {
      encoding: "buffer",
      timeout: 140_000,
      killSignal: "SIGKILL",
      maxBuffer: PASTE_IMAGE_MAX_BYTES
    }, (error, stdout) => {
      // Child errors can include the command and binary image data.
      if (error?.code === 10) resolve(null);
      else if (error) reject(new Error("The desktop screenshot picker could not return an image. Try Full Screen."));
      else resolve(stdout);
    });
  });
}
