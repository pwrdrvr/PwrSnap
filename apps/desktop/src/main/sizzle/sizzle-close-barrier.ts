import type { App, BrowserWindow } from "electron";
import { EVENT_CHANNELS } from "@pwrsnap/shared";
import { retryQuitAfterDispatch } from "../quit-retry";
import { notifyWindowCloseCancelled } from "../window-close-cancellation";

type CloseBarrierState = {
  window: BrowserWindow;
  nextRequestId: number;
  pendingRequestId: number | null;
  requestSent: boolean;
  rendererReady: boolean;
  allowNextClose: boolean;
  updateClose?: (closed: boolean) => void;
};

type QuitApp = Pick<App, "on" | "quit">;

const barriers = new Map<number, CloseBarrierState>();
let quitApp: QuitApp | null = null;
let deferredQuit: CloseBarrierState | null = null;
let quitAttempt = 0;
let updatePending = false;
let quitDuringUpdate = false;
const quitCancelledListeners = new Set<() => void>();

function resumeDeferredQuit(): void {
  deferredQuit = null;
  const app = quitApp;
  const attempt = quitAttempt;
  retryQuitAfterDispatch(() => {
    if (attempt === quitAttempt) app?.quit();
  });
}

/** Observe an explicit cancellation of app quit, rather than a pending save. */
export function onSizzleQuitCancelled(listener: () => void): () => void {
  quitCancelledListeners.add(listener);
  return () => { quitCancelledListeners.delete(listener); };
}

function sendPendingRequest(state: CloseBarrierState): void {
  if (
    state.pendingRequestId === null ||
    state.requestSent ||
    !state.rendererReady ||
    state.window.webContents.isDestroyed()
  ) {
    return;
  }
  try {
    state.window.webContents.send(EVENT_CHANNELS.sizzleCloseRequested, {
      requestId: state.pendingRequestId
    });
    state.requestSent = true;
  } catch {
    // A reload can invalidate webContents between the readiness check and
    // send. Keep the request queued; the next ready handshake retransmits it.
    state.rendererReady = false;
    state.requestSent = false;
  }
}

function requestClose(state: CloseBarrierState): void {
  if (state.pendingRequestId === null) {
    state.pendingRequestId = state.nextRequestId;
    state.nextRequestId += 1;
    state.requestSent = false;
  }
  sendPendingRequest(state);
}

/**
 * Install before transient-window teardown. A first app.quit() is deferred
 * while Sizzle saves; the successful close response retries app.quit(), so
 * Electron performs its normal before-quit/window-close/will-quit sequence.
 */
export function installSizzleQuitBarrier(app: QuitApp): void {
  quitApp = app;
  app.on("before-quit", (event) => {
    if (updatePending) {
      event.preventDefault();
      quitDuringUpdate = true;
      return;
    }
    const state = [...barriers.values()].find(
      (candidate) =>
        !candidate.window.isDestroyed() && !candidate.allowNextClose
    );
    if (state === undefined) return;

    event.preventDefault();
    deferredQuit = state;
    requestClose(state);
  });
}

export function isSizzleQuitDeferred(): boolean {
  return deferredQuit !== null || updatePending;
}

export function isSizzleClosedForUpdate(): boolean {
  return updatePending;
}

/** A Linux package replaces the running installation before Electron quits.
 * Close editors through their normal save handshake first, and prevent new
 * editors or a concurrent quit until the transaction settles. */
export async function prepareSizzleForUpdate(): Promise<() => void> {
  if (isSizzleQuitDeferred()) throw new Error("A quit is already in progress.");
  updatePending = true;
  const release = (): void => {
    updatePending = false;
    if (quitDuringUpdate) {
      quitDuringUpdate = false;
      for (const listener of quitCancelledListeners) listener();
    }
  };
  try {
    for (const state of barriers.values()) {
      if (state.window.isDestroyed()) continue;
      const closed = await new Promise<boolean>((resolve) => {
        state.updateClose = resolve;
        requestClose(state);
      });
      if (!closed) throw new Error("Update installation canceled because quitting was canceled.");
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Pause a native Sizzle-window close until the renderer has either persisted
 * every local edit or received an explicit discard confirmation from the user.
 */
export function wireSizzleCloseBarrier(window: BrowserWindow): void {
  const state: CloseBarrierState = {
    window,
    nextRequestId: 1,
    pendingRequestId: null,
    requestSent: false,
    rendererReady: false,
    allowNextClose: false
  };
  barriers.set(window.id, state);

  window.webContents.on("did-start-loading", () => {
    state.rendererReady = false;
    state.requestSent = false;
  });

  window.on("close", (event) => {
    if (state.allowNextClose) {
      state.allowNextClose = false;
      return;
    }
    if (window.webContents.isDestroyed()) return;

    event.preventDefault();
    requestClose(state);
  });

  window.on("closed", () => {
    if (barriers.get(window.id) === state) barriers.delete(window.id);
    state.updateClose?.(true);
    // destroy() bypasses close and can win while a save acknowledgement is
    // pending. Its window can no longer answer, so release only its barrier.
    if (deferredQuit === state) resumeDeferredQuit();
  });
}

/** Mark the renderer listener live, then deliver any close queued before mount. */
export function markSizzleCloseRendererReady(windowId: number): boolean {
  const state = barriers.get(windowId);
  if (state === undefined || state.window.isDestroyed()) return false;
  state.rendererReady = true;
  sendPendingRequest(state);
  return true;
}

/** Resolve the matching close request. Stale renderer responses are ignored. */
export function completeSizzleCloseRequest(
  windowId: number,
  requestId: number,
  action: "close" | "cancel"
): boolean {
  const state = barriers.get(windowId);
  if (
    state === undefined ||
    state.window.isDestroyed() ||
    state.pendingRequestId !== requestId
  ) {
    return false;
  }

  state.pendingRequestId = null;
  state.requestSent = false;
  if (action === "cancel") {
    state.updateClose?.(false);
    delete state.updateClose;
    const cancelledQuit = deferredQuit !== null;
    deferredQuit = null;
    // Also revoke a successful save's retry queued before this cancellation.
    quitAttempt += 1;
    if (cancelledQuit) {
      for (const listener of quitCancelledListeners) listener();
    }
    notifyWindowCloseCancelled();
    return true;
  }

  state.allowNextClose = true;
  if (deferredQuit !== null && quitApp !== null) {
    resumeDeferredQuit();
  } else {
    state.window.close();
  }
  return true;
}
