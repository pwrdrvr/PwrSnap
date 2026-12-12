import type { WebContents } from "electron";
import { signalLibraryWindowReady } from "./agent-bridge";

// A BrowserWindow survives reload and renderer failure. Only a completed
// main document can discharge the agent's window watchdog. isLoading()
// alone stays true briefly after did-finish-load and can be false on failure.
const ready = new WeakSet<WebContents>();

export function trackLibraryDocument(contents: WebContents): void {
  contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) ready.delete(contents);
  });
  contents.on("render-process-gone", () => { ready.delete(contents); });
  contents.on("did-finish-load", () => {
    ready.add(contents);
    signalLibraryWindowReady();
  });
}

export function signalIfLibraryReady(contents: WebContents): void {
  if (ready.has(contents)) signalLibraryWindowReady();
}
