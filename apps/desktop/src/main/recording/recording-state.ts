// Recording lifecycle broadcaster. Owns the single source of truth for
// "is PwrSnap currently recording, and what phase is it in" and pushes
// every transition over EVENT_CHANNELS.recordingState to every live
// BrowserWindow.
//
// One active session per process. The recording service rejects
// concurrent starts; the tray and float-over both observe phase changes
// without polling.

import { BrowserWindow } from "electron";
import { EVENT_CHANNELS, type RecordingState } from "@pwrsnap/shared";
import { getMainLogger } from "../log";

const log = getMainLogger("pwrsnap:recording-state");

let state: RecordingState = { phase: "idle" };

type Subscriber = (next: RecordingState) => void;
export type RecordingProgress = "audio-telemetry" | "burst-progress";
const mainSubscribers = new Set<Subscriber>();
const progressSubscribers = new Set<Subscriber>();

/** Main-only fan-out for modules (recording-controller HUD, tray
 *  Recording row) that need to react to phase changes without
 *  spinning up a renderer subscriber. Only the HUD needs intra-take
 *  progress, which it forwards to its own renderer. */
export function subscribeToRecordingState(handler: Subscriber, onProgress?: Subscriber): () => void {
  mainSubscribers.add(handler);
  if (onProgress) progressSubscribers.add(onProgress);
  // Emit the current state on subscribe so late subscribers don't
  // miss an already-in-flight session.
  handler(state);
  return () => {
    mainSubscribers.delete(handler);
    if (onProgress) progressSubscribers.delete(onProgress);
  };
}

/** Snapshot read. Renderers that mount mid-flight (Library window
 *  opened after the recording started) call `recording:state` once
 *  to get this before the next broadcast. */
export function getRecordingState(): RecordingState {
  return state;
}

/** Source-of-truth setter + broadcaster. Always pair these — never
 *  mutate `state` directly from outside this module. */
export function setRecordingState(next: RecordingState, update?: RecordingProgress): void {
  const progress = update !== undefined && state.phase === "recording" &&
    next.phase === "recording" && next.sessionId === state.sessionId;
  state = next;
  if (!progress) {
    log.info("recording state", { phase: next.phase });
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      win.webContents.send(EVENT_CHANNELS.recordingState, next);
    }
  }
  for (const subscriber of progress ? progressSubscribers : mainSubscribers) {
    try {
      subscriber(next);
    } catch (cause) {
      log.warn("recording-state subscriber threw", {
        phase: next.phase,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
}

/** Convenience predicate — true when a session is mid-flight (any
 *  non-idle, non-terminal phase). Used by `recording:start` to reject
 *  overlapping starts and by the app-quit hook to decide whether to
 *  cancel before exit. */
export function isRecordingActive(): boolean {
  switch (state.phase) {
    case "preflight":
    case "countdown":
    case "starting":
    case "recording":
    case "stopping":
    case "processing":
      return true;
    case "idle":
    case "ready":
    case "failed":
      return false;
  }
}
