import { isBurstFps, isBurstLimitSeconds, isSelectorTerminalAction, RecordingCameraSchema, RecordingMicrophoneSchema } from "@pwrsnap/shared";
// Pre-warmed per-display region-selector windows. Cold BrowserWindow
// creation is 150–400ms; the ⌘⇧P → first-paint budget is 120ms. So
// we create one window per display at boot (`show: false`), rebuild
// on display-config change, and `show()` only the window for the
// display containing the cursor when the shortcut fires. After
// capture, `hide()` rather than destroy.
//
// Per-display windows give selectors that already fit each display's
// coordinate space — no virtual-coord remap needed when the user drags.
// The renderer reports rect coordinates in window-local pixels along
// with the displayId; main converts to global virtual coords on commit.
//
// The windows themselves are frameless, transparent, alwaysOnTop at
// level 'screen-saver', hasShadow:false (window shadow would be
// captured), CSS-only — pure positioning + a 1.5px accent border. NO
// `backdrop-filter` — single biggest cause of jank over Splashtop.

import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  type Display,
  type IpcMainInvokeEvent
} from "electron";
import { join } from "node:path";
import type {
  BurstOptions,
  QuickCaptureAction,
  RecordingCapabilities,
  RecordingDeviceDefaults,
  SelectorHudStyle,
  SelectorTerminalAction
} from "@pwrsnap/shared";
import { linuxSquareCorners } from "../linux-window-corners";
import { getMainLogger } from "../log";
import { getPreloadPath } from "../window";
import { gnomeWindowList } from "./gnome-companion";
import { linuxSessionType } from "./linux-session";
import {
  boundsApproxEqual,
  listWindowsSnapshot,
  selfPidSet,
  type WindowInfo
} from "./window-list";
import {
  captureAndRegister,
  readSnapshotForRenderer,
  recordSnapshotCanvasUpload,
  releaseSnapshot,
  type ScreenSnapshot
} from "./screen-snapshot";
import { isExtentRect, MAX_SELECTOR_EXTENTS } from "./extent-mask";
import {
  chooserReleased,
  claimChooser,
  newChooserHandoff,
  parseChooserState,
  type ChooserHandoff,
  type ChooserMessage
} from "./selector-chooser";
import {
  mergeSessionPicks,
  planSessionCommit,
  sessionPickFromRenderer,
  unionRects,
  type LogicalRect,
  type SelectorOutputMode,
  type SessionPick
} from "./multi-display-selection";
import { hideTrayPopoverIfVisible } from "../tray";
import { setFloatOverState, ensureFloatOverTopmost } from "../float-over";
import { hotkeyRecorderSuspension } from "../hotkeys/hotkey-recorder-suspension-instance";
import type {
  CaptureLatencyStageToken,
  CaptureLatencyTrace
} from "./capture-latency-trace";
import {
  createSelectorLivenessMonitor,
  type SelectorLivenessLoss
} from "./selector-liveness";

const MIN_AREA_PX = 400; // 20×20 — anything smaller isn't a meaningful snap target.
const SELECTOR_WINDOW_TITLE = "PwrSnap Region Selector";

const log = getMainLogger("pwrsnap:region-selector");

const selectorWindows = new Map<number, BrowserWindow>();
const standbySelectorWindows = new Map<number, BrowserWindow>();
const selectorWindowLoads = new WeakMap<BrowserWindow, Promise<boolean>>();
const loadedSelectorWindows = new WeakSet<BrowserWindow>();
const standbyWarmScheduled = new Set<number>();
const selectorDisplaysNeedingFreshPanel = new Set<number>();
// Displays whose selector renderer stopped answering (liveness lost) or
// went away. Its window is never shown again: the next hide or the next
// capture replaces it with a freshly loaded one.
const selectorDisplaysWithDeadRenderer = new Set<number>();
// Admission happens before any asynchronous preparation. The object identity
// owns every continuation; settled sessions remain here only until their caller
// retires the overlay with the returned token.
type SelectorInvocation = {
  id: number;
  phase: "preparing" | "selecting" | "settled";
  window: BrowserWindow | null;
  displayId: number | null;
  snapshot: ScreenSnapshot | null;
  previousAppPid: number | null;
  windowListSnapshot: readonly WindowInfo[];
  releaseProtection: () => void;
  resolve: (result: SelectorResult) => void;
  /** Multi-display session state. `null` for a one-display show, which
   *  then behaves exactly as the selector always has. */
  multi: MultiDisplaySession | null;
  /** The snapshot URL the primary's renderer was told to draw, once the
   *  mode signal has gone out. What its liveness answers must name. */
  primaryScreenUrl: string | null;
};

/**
 * One selector per display, all on screen at once, so a window on any
 * monitor — or one straddling two — can be picked, and picks on several
 * monitors make one capture.
 *
 * The display under the cursor is the PRIMARY: it owns the latency
 * trace and the float-over pre-show, and starts with the keyboard and the
 * Snap / Burst / Record chooser. Every other display gets a SECONDARY
 * surface: its own frozen snapshot and window list, shown inactive. The
 * keyboard and the chooser then follow the pointer to whichever display
 * the user works on (`chooser`, and see selector-chooser.ts).
 *
 * Picks live in each renderer (that is where the hit-testing and the
 * pick set's whole interaction model are); each renderer reports its set
 * here on every change, and main sends every renderer the picks made on
 * the OTHER displays so it can draw them and fold them into ↵.
 */
type MultiDisplaySession = {
  secondaries: Map<number, SecondarySurface>;
  /** Last pick set each display's renderer reported, GLOBAL logical px. */
  picksByDisplay: Map<number, SessionPick[]>;
  /** First-seen order of pick keys across the session. */
  pickOrder: string[];
  outputMode: SelectorOutputMode;
  /** Last outputMode each renderer reported, so a renderer that merely
   *  re-reports its default cannot undo another display's `T`. */
  reportedOutputMode: Map<number, SelectorOutputMode>;
  /** The primary surface's snapshot URL, for addressing it after its
   *  snapshot has been handed to a consumer. */
  primaryScreenUrl: string | null;
  /** Which display's selector holds the chooser, and any hand-off in
   *  flight. Null when this show offers no chooser: there is nothing to
   *  hand off, and every display is seeded as holding (a Snap-only show). */
  chooser: ChooserHandoff | null;
  /** The window list, normalized to Electron DIPs, once it arrives —
   *  secondaries prepare their own candidate list from it. */
  windowList: {
    windows: WindowInfo[];
    frontmostPid: number | null;
    frontmostBundleId: string | null;
  } | null;
};

type SecondarySurface = {
  displayId: number;
  window: BrowserWindow;
  /** webContents id, captured up front: a destroyed window's
   *  webContents can no longer be read. */
  senderId: number;
  snapshot: ScreenSnapshot | null;
  screenUrl: string | null;
  visible: boolean;
  windowListPayload: SelectorWindowListPayload | null;
  paintWait: ((outcome: SnapshotPaintOutcome) => void) | null;
};
let activeInvocation: SelectorInvocation | null = null;
let nextSelectorInvocationId = 0;
let selectorLifetime = 0;
let pausedForUpdateClose = false;

// Native window selection and the fullscreen selector share the screen,
// including while a selector is preparing or waiting for its caller to hide
// it. The hotkey gate alone cannot coordinate tray, Library and video entry.
let releaseWindowPicker: (() => void) | null = null;

export function tryAcquireWindowPicker(): (() => void) | null {
  if (activeInvocation !== null || releaseWindowPicker !== null) return null;
  const release = (): void => {
    if (releaseWindowPicker === release) releaseWindowPicker = null;
  };
  releaseWindowPicker = release;
  return release;
}

function ownsSelector(invocation: SelectorInvocation): boolean {
  return activeInvocation === invocation && invocation.phase !== "settled";
}

function settleSelector(invocation: SelectorInvocation, result: SelectorOutcome): void {
  if (invocation.phase === "settled") return;
  invocation.phase = "settled";
  invocation.releaseProtection();
  if (activeInvocation === invocation) {
    selectorLiveness.clear();
    // A session that ended without a capture has nothing left to click:
    // let clicks through now rather than when the caller gets round to
    // hiding it. A commit keeps blocking until it is hidden, so the second
    // click of a double-click cannot land in the app underneath.
    if (!result.ok) releaseSelectorMouse(invocation);
    scheduleSettledSelectorBackstop(invocation, result.ok);
    activeSelectorSenderId = null;
    snapshotPaintObservation = null;
    if (pendingPaintWait !== null) {
      const waiter = pendingPaintWait;
      pendingPaintWait = null;
      waiter.settle("superseded");
    }
    uninstallSelectorGlobalShortcuts();
  }
  invocation.resolve({ ...result, selectorInvocationId: invocation.id });
}

/** Release every secondary display's frozen snapshot that has not been
 *  handed to a consumer, and end any paint wait still pending. */
function releaseSecondarySurfaces(invocation: SelectorInvocation): void {
  const multi = invocation.multi;
  if (multi === null) return;
  for (const surface of multi.secondaries.values()) {
    surface.paintWait?.("superseded");
    surface.paintWait = null;
    if (surface.snapshot !== null) {
      const stale = surface.snapshot;
      surface.snapshot = null;
      void releaseSnapshot(stale.id);
    }
  }
}

type SelectorSurface = {
  displayId: number;
  window: BrowserWindow;
  snapshot: ScreenSnapshot | null;
  secondary: SecondarySurface | null;
};

/** The selector surface (primary or secondary) a renderer message came
 *  from, or null when the sender is not part of this session. */
function surfaceForSender(
  invocation: SelectorInvocation,
  senderId: number
): SelectorSurface | null {
  const primary = invocation.window;
  if (
    primary !== null &&
    !primary.isDestroyed() &&
    invocation.displayId !== null &&
    primary.webContents.id === senderId
  ) {
    return {
      displayId: invocation.displayId,
      window: primary,
      snapshot: invocation.snapshot,
      secondary: null
    };
  }
  for (const surface of invocation.multi?.secondaries.values() ?? []) {
    if (surface.senderId === senderId && !surface.window.isDestroyed()) {
      return {
        displayId: surface.displayId,
        window: surface.window,
        snapshot: surface.snapshot,
        secondary: surface
      };
    }
  }
  return null;
}

let resultListenerAttached = false;
let displayListenersAttached = false;
/** The listeners `preWarmRegionSelector` attached, so dispose can take
 *  them off again. */
let onDisplayMetricsChanged: ((event: unknown, display: Display) => void) | null = null;
let onDisplaySetChanged: (() => void) | null = null;

/** The capture currently waiting for its snapshot to paint before the
 *  selector is shown. Resolved by the SELECTOR_PAINTED_CHANNEL ack
 *  (matching screenUrl) or by its own timeout. */
type SnapshotPaintOutcome = "loaded" | "timeout" | "superseded";
// Separate diagnostic ownership from the 250 ms reveal gate. A timeout must
// not discard the eventual bitmap acknowledgement or its byte accounting.
let snapshotPaintObservation: {
  screenUrl: string;
  senderId: number;
  startedAt: number;
  received: boolean;
  trace: CaptureLatencyTrace | undefined;
  fields: Record<string, string | number | boolean | null>;
} | null = null;

function diagnosticMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 300_000
    ? Math.round(value * 100) / 100
    : null;
}
type SnapshotPaintDetails = Readonly<{
  transport: "img" | "raw-rgba";
  decodeMs: number | null;
  mainToRendererBytes: number | null;
  canvasUploadBytes: number | null;
}>;

let pendingPaintWait: {
  screenUrl: string;
  senderId: number;
  settle: (outcome: SnapshotPaintOutcome, details?: SnapshotPaintDetails) => void;
  trace?: CaptureLatencyTrace;
} | null = null;

type PendingPresentation = {
  invocationId: string;
  generation: number;
  screenUrl: string;
  senderId: number;
  trace: CaptureLatencyTrace;
  visibleStage: CaptureLatencyStageToken;
};

let pendingPresentation: PendingPresentation | null = null;
let selectorPresentationGeneration = 0;
let activeSelectorSenderId: number | null = null;

function isTopLevelSelectorFrame(event: IpcMainInvokeEvent): boolean {
  if (event.sender.isDestroyed()) return false;
  const senderFrame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  return (
    senderFrame !== null &&
    mainFrame !== null &&
    senderFrame.processId === mainFrame.processId &&
    senderFrame.routingId === mainFrame.routingId
  );
}

function abortActiveSelector(
  senderId: number,
  reason: string,
  invocation = activeInvocation
): void {
  if (invocation === null || !ownsSelector(invocation)) return;
  const fromSecondary = [...(invocation.multi?.secondaries.values() ?? [])].some(
    (surface) => surface.senderId === senderId
  );
  if (!fromSecondary && invocation.window?.webContents.id !== senderId) return;
  log.warn("selector session aborted by its renderer", { invocationId: invocation.id, reason });
  releaseSelectorMouse(invocation);
  finishPendingPresentation("destroy", reason, senderId);
  settleSelector(invocation, { ok: false, reason: "destroyed" });
  if (invocation.snapshot !== null) {
    const stale = invocation.snapshot;
    invocation.snapshot = null;
    void releaseSnapshot(stale.id);
  }
  releaseSecondarySurfaces(invocation);
  invocation.previousAppPid = null;
}

// ---------------------------------------------------------------------------
// A selector may never keep the user's mouse.
//
// Every selector window is a full-screen, always-on-top, transparent panel
// that takes every click on its display. A session normally ends when its
// renderer sends a result, and the caller then hides the windows. If the
// renderer cannot send one — it crashed, failed to mount, wedged, or lost
// its listeners to a bad hot reload — nothing used to end it, and the only
// way out was killing the app. Main now ends it itself:
//
//   - LIVENESS: every visible surface must answer a ping with the snapshot
//     its React tree has rendered (selector-liveness.ts). One that stops
//     answering cancels the session.
//   - ESCAPE: a forwarded Escape probes every surface; a renderer that
//     cannot answer within a second cannot have heard it, and main
//     cancels in its place.
//   - HOTKEY: re-pressing a capture hotkey while a selector is up cancels
//     it (`cancelSelectorForUser`, wired from the hotkey gate).
//   - A cancel that main forces makes every window click-through at once,
//     before the caller's own hide, and a backstop retires a settled
//     session whose caller never hid it.
//   - Every hide asserts that no selector window is left visible.
// ---------------------------------------------------------------------------

/**
 * Escape reached main. Every surface of the session that has been told
 * what to draw must answer — including one still waiting out its paint
 * gate, which is not on screen yet but is about to be.
 */
function probeSessionAfterEscape(): void {
  const invocation = activeInvocation;
  if (invocation === null || invocation.phase !== "selecting") return;
  const primary = invocation.window;
  if (
    primary !== null &&
    !primary.isDestroyed() &&
    invocation.primaryScreenUrl !== null &&
    !selectorLiveness.isWatching(primary.webContents.id)
  ) {
    selectorLiveness.watch(primary.webContents.id, invocation.primaryScreenUrl);
  }
  for (const surface of invocation.multi?.secondaries.values() ?? []) {
    if (
      surface.screenUrl !== null &&
      !surface.window.isDestroyed() &&
      !selectorLiveness.isWatching(surface.senderId)
    ) {
      selectorLiveness.watch(surface.senderId, surface.screenUrl);
    }
  }
  selectorLiveness.probe();
}

/** A cancelled session's caller hides it within ~50 ms. */
const SETTLED_CANCEL_HIDE_BACKSTOP_MS = 2_000;
/** A committed session stays up while the capture is cropped and the
 *  float-over loads, which is far shorter than this. */
const SETTLED_COMMIT_HIDE_BACKSTOP_MS = 15_000;

const selectorLiveness = createSelectorLivenessMonitor({
  now: () => performance.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  sendPing: (key, payload) => {
    const win = sessionWindowForSender(key);
    if (win !== null) win.webContents.send(SELECTOR_LIVENESS_PING_CHANNEL, payload);
  },
  onLost: (loss) => onSelectorLivenessLost(loss)
});

/** Every window of a session, primary first. */
function sessionWindows(invocation: SelectorInvocation): BrowserWindow[] {
  const out: BrowserWindow[] = [];
  if (invocation.window !== null) out.push(invocation.window);
  for (const surface of invocation.multi?.secondaries.values() ?? []) out.push(surface.window);
  return out.filter((win) => !win.isDestroyed());
}

function sessionWindowForSender(senderId: number): BrowserWindow | null {
  const invocation = activeInvocation;
  if (invocation === null) return null;
  return sessionWindows(invocation).find((win) => win.webContents.id === senderId) ?? null;
}

/** Let clicks through every window of the session NOW, ahead of the
 *  caller's hide. A reveal turns mouse events back on. */
function releaseSelectorMouse(invocation: SelectorInvocation): void {
  for (const win of sessionWindows(invocation)) win.setIgnoreMouseEvents(true);
}

function onSelectorLivenessLost(loss: SelectorLivenessLoss): void {
  const invocation = activeInvocation;
  const surface = invocation === null ? null : surfaceForSender(invocation, loss.key);
  log.error("selector renderer stopped answering; cancelling the session", {
    invocationId: invocation?.id ?? null,
    displayId: surface?.displayId ?? null,
    cause: loss.cause,
    sinceLastAnswerMs: Math.round(loss.sinceLastAnswerMs),
    answeredBefore: loss.answered
  });
  if (invocation === null) return;
  if (surface !== null) selectorDisplaysWithDeadRenderer.add(surface.displayId);
  forceCancelSelector(invocation, "destroyed", `renderer_unresponsive_${loss.cause}`);
}

/**
 * End a session from main, whatever its renderer is doing: release the
 * mouse immediately, settle the caller's promise (which hides the
 * windows), and leave a backstop in case the caller never does.
 */
function forceCancelSelector(
  invocation: SelectorInvocation,
  outcome: "cancelled" | "destroyed",
  reason: string
): void {
  if (activeInvocation !== invocation) return;
  releaseSelectorMouse(invocation);
  if (invocation.phase === "settled") return;
  finishPendingPresentation(outcome === "destroyed" ? "destroy" : "cancel", reason);
  const previousAppPid = invocation.previousAppPid;
  invocation.previousAppPid = null;
  settleSelector(invocation, { ok: false, reason: outcome, previousAppPid });
}

function scheduleSettledSelectorBackstop(invocation: SelectorInvocation, committed: boolean): void {
  const lifetime = selectorLifetime;
  const settledAt = Date.now();
  setTimeout(
    () => {
      if (lifetime !== selectorLifetime || activeInvocation !== invocation) return;
      log.error("selector outlived its settled session; retiring it", {
        invocationId: invocation.id,
        committed,
        settledForMs: Date.now() - settledAt
      });
      releaseSelectorMouse(invocation);
      // A cancel's caller parks the pre-shown toast before it hides; this
      // caller never got that far.
      if (!committed) setFloatOverState({ kind: "cancel" });
      hideAllSelectors();
    },
    committed ? SETTLED_COMMIT_HIDE_BACKSTOP_MS : SETTLED_CANCEL_HIDE_BACKSTOP_MS
  );
}

/**
 * The user asked, from outside the selector, for it to go away (a capture
 * hotkey pressed again while it is up). Cancels whatever session is live;
 * with none, makes sure no selector window is left on screen.
 */
export function cancelSelectorForUser(reason: "hotkey_repress"): boolean {
  const invocation = activeInvocation;
  if (invocation === null) {
    assertSelectorWindowsRetired(`user_cancel_${reason}`);
    return false;
  }
  log.info("selector cancelled from main at the user's request", {
    reason,
    invocationId: invocation.id,
    phase: invocation.phase
  });
  forceCancelSelector(invocation, "cancelled", reason);
  return true;
}

/**
 * Defence in depth for every path that retires the selector: no selector
 * window may stay visible once no session owns it. Anything that does is
 * a bug elsewhere — log it loudly and take the window down anyway.
 */
function assertSelectorWindowsRetired(context: string): void {
  const leaked: number[] = [];
  const candidates = [...selectorWindows, ...standbySelectorWindows];
  for (const [displayId, win] of candidates) {
    if (win.isDestroyed() || !win.isVisible()) continue;
    leaked.push(displayId);
    win.setIgnoreMouseEvents(true);
    leaveMenuBarOverlayMode(win);
    win.hide();
    if (win.isVisible()) win.destroy();
  }
  if (leaked.length > 0) {
    log.error("selector window still visible after the selector was retired", {
      context,
      displayIds: leaked
    });
  }
}

function finishPendingPresentation(
  outcome: "cancel" | "destroy",
  reason: string,
  senderId?: number
): void {
  const pending = pendingPresentation;
  if (pending === null) return;
  if (senderId !== undefined && pending.senderId !== senderId) return;
  pendingPresentation = null;
  pending.trace.finish(outcome, { reason, generation: pending.generation });
}

/**
 * Resolve once the renderer acks that the snapshot for `screenUrl` has
 * painted, or after `timeoutMs` — whichever comes first. Never rejects.
 * A new wait supersedes any previous one (the older capture is moot).
 */
function waitForSnapshotPainted(
  screenUrl: string,
  senderId: number,
  timeoutMs: number,
  trace?: CaptureLatencyTrace
): Promise<void> {
  if (pendingPaintWait !== null) {
    const stale = pendingPaintWait;
    pendingPaintWait = null;
    stale.settle("superseded");
  }
  return new Promise<void>((resolve) => {
    const observation = {
      screenUrl,
      senderId,
      startedAt: performance.now(),
      received: false,
      trace,
      fields: {
        transport: activeInvocation?.snapshot?.selectorDescriptor?.transport ?? "img",
        gateOutcome: "waiting"
      } as Record<string, string | number | boolean | null>
    };
    snapshotPaintObservation = observation;
    const resourceStage = trace?.begin("frozen_source_decode_ready");
    let settled = false;
    const finish = (
      outcome: SnapshotPaintOutcome,
      details?: SnapshotPaintDetails
    ): void => {
      if (settled) return;
      settled = true;
      observation.fields.gateOutcome = outcome;
      clearTimeout(timer);
      if (pendingPaintWait?.settle === settlePaint) pendingPaintWait = null;
      if (resourceStage !== undefined) {
        const transport = details?.transport ?? observation.fields.transport;
        trace?.end(resourceStage, {
          outcome,
          renderer: transport === "raw-rgba" ? "canvas" : "img",
          signal:
            outcome === "loaded"
              ? transport === "raw-rgba"
                ? "ipc"
                : "load"
              : "none",
          canvas: transport === "raw-rgba" ? "put_image_data" : "not_used",
          ...(details !== undefined
            ? {
                decodeMs: details.decodeMs,
                mainToRendererBytes: details.mainToRendererBytes,
                canvasUploadBytes: details.canvasUploadBytes
              }
            : {})
        });
      }
      resolve();
    };
    const settlePaint = finish;
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    pendingPaintWait = {
      screenUrl,
      senderId,
      settle: settlePaint,
      ...(trace !== undefined ? { trace } : {})
    };
  });
}

/**
 * Toggle content protection (NSWindow.sharingType=.none on macOS) on a
 * set of windows so they're excluded from the screencapture snapshot
 * without being hidden. Best-effort per window — a destroyed/missing id
 * is skipped. Always cleared (`on=false`) on every snapshot exit path.
 */
function setSnapshotContentProtection(windowIds: readonly number[], on: boolean): void {
  for (const id of windowIds) {
    const win = BrowserWindow.fromId(id);
    if (win !== null && !win.isDestroyed()) {
      win.setContentProtection(on);
    }
  }
}

type SelectorPrewarmReason =
  | "startup"
  | "display-change"
  | "lazy"
  | "rebuild"
  | "standby"
  | "swap-fallback";

type SelectorPrewarmTiming = {
  reason: SelectorPrewarmReason;
  startedAt: number;
  loadedAt: number | null;
};

const selectorPrewarmTimings = new Map<number, SelectorPrewarmTiming>();

// Window list snapshot taken at the moment pickRegion fires. Snap-to-
// window in the renderer hit-tests against this same snapshot; the
// capture handler reuses it after commit to backfill source_app_*.
let lastSnapshot: WindowInfo[] = [];

type SelectorWindowListPayload = {
  windows: {
    windowId: number;
    pid: number;
    bundleId: string | null;
    appName: string | null;
    title: string | null;
    ownedByUs: boolean;
    zIndex: number;
    rect: { x: number; y: number; w: number; h: number };
    rawRect: { x: number; y: number; w: number; h: number };
  }[];
  displayBounds: { width: number; height: number };
  /** Omitted for a display the pointer is not on. */
  cursor?: { x: number; y: number };
};

export type SelectorResult = SelectorOutcome & {
  /** Main-local token: delayed caller cleanup may retire only this invocation. */
  selectorInvocationId: number;
};

type SelectorOutcome =
  | {
      ok: true;
      rect: { x: number; y: number; w: number; h: number };
      displayId: number;
      /** Registry id for the exact generation painted by the selector.
       *  The backing store is a PNG file on macOS/Linux/fallback and a
       *  retained raw buffer on the Windows fast path. Capture-handlers MUST call
       *  `releaseSnapshot(id)` from screen-snapshot.ts after
       *  cropping — ownership transfers from the selector module to
       *  the consumer when this result is produced, so
       *  `hideAllSelectors` skips the cleanup on this code path. */
      screenSnapshotId: string;
      /** The main-owned provenance used for this committed selection. A later
       * invocation may replace the shared cache before its consumer resumes. */
      windowListSnapshot: readonly WindowInfo[];
      /** Pid of the app that was frontmost when the selector opened.
       *  The capture handler activates this app via NSRunningApplication
       *  AFTER the float-over has been populated, so the toast wins
       *  the z-order race against the previous app's frontmost
       *  window. May be null if the listWindows snapshot hadn't
       *  resolved by commit time. */
      previousAppPid: number | null;
      /** Set when the user committed straight from a window snap (no
       *  drag, no resize). Used for source-app metadata even when
       *  not in full-window mode. */
      snappedWindowId?: number;
      /** True when the user held ⇧ at commit time to opt into the
       *  full-window capture path (`screencapture -l`). Without this
       *  flag main crops the screen snapshot at the rect, which
       *  captures whatever's visible — overlapping windows included,
       *  just like the user sees on screen. */
      fullWindow?: boolean;
      /** Recording-only: whether the recording should bake in the mouse
       *  cursor. Set from the selector's `C` toggle (seeded from
       *  `settings.recording.videoCaptureCursor`). Undefined for image
       *  captures, which don't consume it yet (Phase 3). */
      captureCursor?: boolean;
      /** Recording-only: the audio sources the user armed on the
       *  selector's source chips, seeded per show from
       *  `settings.recording.includeMicrophone` / `.includeSystemAudio`.
       *
       *  Undefined means "the selector did not ask" — an image commit,
       *  or a show that never rendered the chips — and the recording
       *  entry point then falls back to the persisted defaults. It does
       *  NOT mean "both off": a selector that answered the question is
       *  always explicit about both sources. */
      sources?: RecordingCapabilities;
      /** Burst-only: the rate and limit the selector's burst controls
       *  showed at commit. Undefined for anything but a burst commit, and
       *  the recording entry point then uses `BURST_OPTIONS_DEFAULT`. */
      burst?: BurstOptions;
      /** The terminal action the user chose at commit (issue #75).
       *  Present ONLY for `"record"` and `"burst"`; a snap commit omits it and every
       *  reader treats a missing value as `"snap"`, so a pre-chooser
       *  call site's payload is unchanged.
       *
       *  This is the RENDERER'S REPORT, not the decision — it says which
       *  affordance the user reached for. `resolveQuickCaptureAction`
       *  re-derives the actual action against the persisted policy, so a
       *  `"record"` main never offered cannot take effect. */
      action?: SelectorTerminalAction;
      /** Multi-window pick. One entry per picked window's EXTENT, in
       *  the same GLOBAL logical-px space as `rect` (the display offset
       *  is applied to both together, below).
       *
       *  `rect` is always the union bounding box of these extents, so
       *  every consumer that predates multi-select — validateRect,
       *  source-app resolution, cursor-layer placement, the recording
       *  entry point — keeps working untouched. Only the crop step
       *  reads `extents`. */
      extents?: { x: number; y: number; w: number; h: number }[];
      /** What to keep inside the union box. `"windows"` masks it down
       *  to `extents` (transparent elsewhere); `"rectangle"` keeps the
       *  whole box, which is what the picker has always produced;
       *  `"set"` saves one capture per extent instead of one image.
       *  Only meaningful alongside `extents`. */
      outputMode?: SelectorOutputMode;
      /** The native window id behind each extent, index-aligned with
       *  `extents`; null for a whole-display pick. Present when the
       *  renderer sent ids (every set commit, every multi-display
       *  commit). A set names each item's source window from it. */
      extentWindowIds?: (number | null)[];
      /** Multi-display selection: the OTHER displays' frozen snapshots
       *  the crop needs, because `rect` / `extents` reach onto them.
       *  Ownership transfers with `screenSnapshotId` — the consumer must
       *  release every one of these too. Absent whenever the selection
       *  lies on `displayId` alone, which keeps a one-display capture on
       *  its old single-snapshot path. */
      extraSnapshots?: { displayId: number; screenSnapshotId: string }[];
    }
  | {
      ok: false;
      reason: "cancelled" | "destroyed" | "window_unavailable";
      /** Same semantics as the OK branch — the caller activates this
       *  pid after Esc / cancel-cleanup so the user lands back where
       *  they were. Null when the listWindows snapshot hadn't
       *  resolved or for a destroyed-state result. */
      previousAppPid?: number | null;
    };

const SELECTOR_RESULT_CHANNEL = "region-selector:result";
const SELECTOR_WINDOW_LIST_CHANNEL = "region-selector:window-list";
const SELECTOR_DIAGNOSTICS_CHANNEL = "region-selector:diagnostics";
// Main → renderer: forwarded keystrokes from globalShortcut. The
// renderer's window keydown listener handles them as if the user
// had pressed the key directly — covers the case where macOS
// withholds keyboard events from a newly-shown window.
const SELECTOR_KEY_CHANNEL = "region-selector:key";
// Main → renderer: per-show mode signal. The selector windows are
// pre-warmed at boot (one per display, all loaded with mode=auto in
// the URL hash); we can't reload them on every show without
// destroying the warm-up. Instead we send the desired mode just
// before show() and the renderer flips its UI accordingly. Possible
// values: 'auto' | 'region' | 'window'.
const SELECTOR_MODE_CHANNEL = "region-selector:mode";
// Renderer → main: the renderer fires this once the frozen snapshot has
// painted through either canvas or <img>. Main waits for it
// before `win.show()` so the window never appears as an empty
// transparent overlay (which would flash the live screen / desktop
// behind it for a frame before the snapshot paints). Carries the
// screenUrl so a late ack from a previous capture can't satisfy the
// current wait.
const SELECTOR_PAINTED_CHANNEL = "region-selector:painted";
// Renderer → main request for one validated RGBA copy of the active Windows
// retained raw buffer. Accepted only from the active selector's top-level frame.
const SELECTOR_SNAPSHOT_READ_CHANNEL = "region-selector:snapshot-read";
// Main → renderer after show/focus/moveTop; renderer crosses two rAF
// boundaries then acks on SELECTOR_PRESENTED_CHANNEL. Diagnostic only:
// unlike SELECTOR_PAINTED_CHANNEL, this never gates selector lifecycle.
const SELECTOR_PRESENTATION_REQUEST_CHANNEL = "region-selector:presentation-request";
const SELECTOR_PRESENTED_CHANNEL = "region-selector:presented";
// Multi-display sessions only. Renderer → main: this display's pick set
// (window-local logical px) whenever it changes, plus requests to drop a
// pick another display owns (`unpick`) or the whole session's set
// (`clearAll`). Main → renderer: the picks made on the OTHER displays,
// localized to the receiver, and any of its own picks to drop.
const SELECTOR_PICKS_CHANNEL = "region-selector:picks";
const SELECTOR_PEER_PICKS_CHANNEL = "region-selector:peer-picks";
// Multi-display only. Renderer → main: the pointer is on this display's
// selector but its window is not key. Main gives it the keyboard, so
// ↵ / Esc / T act on the display the user is looking at — not on the
// display that happened to be under the cursor at hotkey time.
const SELECTOR_FOCUS_CHANNEL = "region-selector:focus";
// Liveness (see selector-liveness.ts). Main → renderer: a ping with a
// per-surface token, to every visible surface, every second and on Escape.
// Renderer → main: the token back, with the snapshot URL its mounted React
// tree has rendered. A surface that stops answering ends the session.
const SELECTOR_LIVENESS_PING_CHANNEL = "region-selector:liveness-ping";
const SELECTOR_LIVENESS_PONG_CHANNEL = "region-selector:liveness-pong";
// Multi-display only. Main → renderer: this display's selector now holds
// the Snap / Burst / Record chooser (with the choices the last holder
// released), or must give it up. Never the per-show mode signal: that one
// resets the renderer's picks, rect and interaction.
const SELECTOR_CHOOSER_CHANNEL = "region-selector:chooser";
// Renderer → main: the answer to a revoke, sent once the renderer has let
// its microphone and camera go, carrying the choices to hand on.
const SELECTOR_CHOOSER_RELEASED_CHANNEL = "region-selector:chooser-released";

/** How long to wait for the renderer's "snapshot painted" ack before
 *  showing the selector anyway. Decode of a full-screen PNG is well
 *  under this; the timeout only fires if the renderer is wedged, in
 *  which case we fall back to the pre-fix behavior (show immediately)
 *  — no hang, no regression. */
const SHOW_AFTER_PAINT_TIMEOUT_MS = 250;

export type SelectorMode = "auto" | "region" | "window";

/**
 * Create the pre-warmed windows — one per display. Idempotent. Call
 * once at boot; safe to call again to refresh after display changes.
 */
export function preWarmRegionSelector(reason: SelectorPrewarmReason = "startup"): void {
  if (pausedForUpdateClose) return;
  // Build one window per display we don't already have.
  //
  // Deliberately NOT skipped where `capture:interactive` refuses (Wayland
  // with more than one display). Returning early here to save the
  // renderers makes a second, invisible refusal: every OTHER `pickRegion`
  // caller — the Record path in index.ts drives it directly — finds no
  // selector windows and resolves `destroyed`, so its button does nothing
  // and says nothing. The refusal lives in one place, the one that can
  // explain itself; see wayland-refusal-notice.ts.
  const displays = screen.getAllDisplays();
  const liveIds = new Set<number>();
  for (const display of displays) {
    liveIds.add(display.id);
    const existing = selectorWindows.get(display.id);
    if (existing !== undefined && !existing.isDestroyed()) continue;
    const win = createSelectorWindow(display, reason);
    selectorWindows.set(display.id, win);
  }
  // Tear down windows for displays that have been removed.
  for (const [id, win] of selectorWindows) {
    if (!liveIds.has(id)) {
      if (!win.isDestroyed()) win.destroy();
      selectorWindows.delete(id);
      selectorDisplaysNeedingFreshPanel.delete(id);
    }
  }
  for (const [id, win] of standbySelectorWindows) {
    if (!liveIds.has(id)) {
      if (!win.isDestroyed()) win.destroy();
      standbySelectorWindows.delete(id);
      standbyWarmScheduled.delete(id);
    }
  }

  if (!resultListenerAttached) {
    // Diagnostic listener: renderer pushes its viewport dims on every
    // window-list snapshot. Compacted to one line + deduped per
    // selector-window so we don't repeat the same dims into the dev
    // terminal on every snapshot delivery.
    const lastViewportByWebContents = new Map<number, string>();
    ipcMain.on(SELECTOR_DIAGNOSTICS_CHANNEL, (event, payload: unknown) => {
      if (payload === null || typeof payload !== "object") return;
      const p = payload as {
        innerWidth?: number;
        innerHeight?: number;
        devicePixelRatio?: number;
      };
      const summary = `${p.innerWidth}×${p.innerHeight} dpr=${p.devicePixelRatio}`;
      const wcId = event.sender.id;
      if (lastViewportByWebContents.get(wcId) === summary) return;
      lastViewportByWebContents.set(wcId, summary);
      log.info(`renderer viewport wc=${wcId} ${summary}`);
    });
    ipcMain.handle(SELECTOR_SNAPSHOT_READ_CHANNEL, async (event, payload: unknown) => {
      const invocation = activeInvocation;
      const snapshotId =
        typeof payload === "object" && payload !== null && "id" in payload
          ? (payload as { id?: unknown }).id
          : null;
      // The primary reads its own snapshot; in a multi-display session
      // each secondary may read ITS snapshot and nothing else.
      const secondary =
        invocation === null
          ? undefined
          : [...(invocation.multi?.secondaries.values() ?? [])].find(
              (surface) => surface.senderId === event.sender.id
            );
      const readable =
        secondary !== undefined ? secondary.snapshot : invocation?.snapshot ?? null;
      if (
        (secondary === undefined && event.sender.id !== activeSelectorSenderId) ||
        !isTopLevelSelectorFrame(event) ||
        typeof snapshotId !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(snapshotId) ||
        invocation === null ||
        !ownsSelector(invocation) ||
        readable?.id !== snapshotId ||
        readable.selectorDescriptor === undefined
      ) {
        log.warn("selector raw snapshot read rejected", {
          senderMatches: event.sender.id === activeSelectorSenderId,
          topLevelFrame: isTopLevelSelectorFrame(event),
          snapshotMatches: invocation?.snapshot?.id === snapshotId
        });
        return { ok: false, code: "unauthorized" } as const;
      }
      const observation = snapshotPaintObservation;
      const readStartedAt = performance.now();
      const result = await readSnapshotForRenderer(snapshotId);
      if (observation !== null && observation === snapshotPaintObservation) {
        observation.fields.mainBitmapReadMs = diagnosticMs(performance.now() - readStartedAt);
        observation.fields.mainBitmapReadOutcome = result.ok ? "read" : result.code;
      }
      if (!result.ok && result.code === "read_failed") {
        abortActiveSelector(event.sender.id, "raw_snapshot_read_failed", invocation);
      }
      return result;
    });
    ipcMain.on(SELECTOR_PAINTED_CHANNEL, (event, payload: unknown) => {
      // A secondary display's paint gates only that display's reveal.
      const secondary = [...(activeInvocation?.multi?.secondaries.values() ?? [])].find(
        (surface) => surface.senderId === event.sender.id
      );
      if (secondary !== undefined) {
        if (typeof payload !== "object" || payload === null) return;
        const painted = payload as Record<string, unknown>;
        if (painted.screenUrl !== secondary.screenUrl) return;
        if (
          painted.transport === "raw-rgba" &&
          secondary.snapshot !== null &&
          Number.isSafeInteger(painted.canvasUploadBytes) &&
          (painted.canvasUploadBytes as number) >= 0
        ) {
          recordSnapshotCanvasUpload(secondary.snapshot.id, painted.canvasUploadBytes as number);
        }
        secondary.paintWait?.("loaded");
        return;
      }
      // Renderer acked that the frozen snapshot finished painting.
      // Only satisfy the current wait if the sender and URL match (a stale
      // ack from a superseded capture must not reveal the selector early).
      const observation = snapshotPaintObservation;
      if (observation === null || observation.received) return;
      if (event.sender.id !== observation.senderId || event.sender.id !== activeSelectorSenderId) return;
      if (typeof payload !== "object" || payload === null) return;
      const painted = payload as Record<string, unknown>;
      if (painted.screenUrl !== observation.screenUrl) return;
      observation.received = true;
      const late = observation.fields.gateOutcome === "timeout";
      const transport =
        painted.transport === "raw-rgba" ? "raw-rgba" : "img";
      const canvasUploadBytes = painted.canvasUploadBytes;
      if (
        transport === "raw-rgba" &&
        activeInvocation?.snapshot != null &&
        Number.isSafeInteger(canvasUploadBytes) &&
        (canvasUploadBytes as number) >= 0
      ) {
        recordSnapshotCanvasUpload(activeInvocation.snapshot.id, canvasUploadBytes as number);
      }
      const waiter = pendingPaintWait;
      pendingPaintWait = null;
      Object.assign(observation.fields, {
        transport,
        gateOutcome: late ? "timeout" : "loaded",
        late,
        paintedAfterRequestMs: diagnosticMs(performance.now() - observation.startedAt),
        readRoundTripMs: diagnosticMs(painted.readRoundTripMs),
        canvasUploadMs: diagnosticMs(painted.canvasUploadMs),
        rendererReadyMs: diagnosticMs(painted.decodeMs)
      });
      observation.trace?.mark("renderer_signal_receipt", {
        signal: "snapshot_painted",
        ...observation.fields
      });
      waiter?.settle("loaded", {
        transport,
        decodeMs:
          typeof painted.decodeMs === "number" && Number.isFinite(painted.decodeMs)
            ? painted.decodeMs
            : null,
        mainToRendererBytes:
          typeof painted.mainToRendererBytes === "number" &&
          Number.isSafeInteger(painted.mainToRendererBytes)
            ? painted.mainToRendererBytes
            : null,
        canvasUploadBytes:
          typeof canvasUploadBytes === "number" && Number.isSafeInteger(canvasUploadBytes)
            ? canvasUploadBytes
            : null
      });
    });
    ipcMain.on(SELECTOR_PRESENTED_CHANNEL, (event, payload: unknown) => {
      const pending = pendingPresentation;
      if (pending === null) return;
      const senderId =
        typeof event === "object" &&
        event !== null &&
        "sender" in event &&
        typeof (event as { sender?: { id?: unknown } }).sender?.id === "number"
          ? (event as { sender: { id: number } }).sender.id
          : null;
      const invocationId =
        typeof payload === "object" && payload !== null && "invocationId" in payload
          ? (payload as { invocationId?: unknown }).invocationId
          : null;
      const generation =
        typeof payload === "object" && payload !== null && "generation" in payload
          ? (payload as { generation?: unknown }).generation
          : null;
      const screenUrl =
        typeof payload === "object" && payload !== null && "screenUrl" in payload
          ? (payload as { screenUrl?: unknown }).screenUrl
          : null;
      if (
        senderId !== pending.senderId ||
        invocationId !== pending.invocationId ||
        generation !== pending.generation ||
        screenUrl !== pending.screenUrl
      ) {
        log.warn("capture selector presented ack rejected", {
          expectedInvocationId: pending.invocationId,
          expectedGeneration: pending.generation,
          senderMatches: senderId === pending.senderId,
          invocationMatches: invocationId === pending.invocationId,
          generationMatches: generation === pending.generation,
          screenUrlMatches: screenUrl === pending.screenUrl
        });
        return;
      }
      pendingPresentation = null;
      const timings = payload as Record<string, unknown>;
      const presentation = {
        snapshotWaitMs: diagnosticMs(timings.snapshotWaitMs),
        firstFrameWaitMs: diagnosticMs(timings.firstFrameWaitMs),
        secondFrameWaitMs: diagnosticMs(timings.secondFrameWaitMs),
        rendererTotalMs: diagnosticMs(timings.rendererTotalMs),
        firstTimerWaitMs: diagnosticMs(timings.firstTimerWaitMs),
        secondTimerWaitMs: diagnosticMs(timings.secondTimerWaitMs),
        firstTimerFired: diagnosticMs(timings.firstTimerFired),
        secondTimerFired: diagnosticMs(timings.secondTimerFired),
        hiddenAtFrames: diagnosticMs(timings.hiddenAtFrames),
        hiddenAtAck: diagnosticMs(timings.hiddenAtAck)
      };
      pending.trace.mark("renderer_signal_receipt", {
        signal: "selector_presented",
        authenticated: true
      });
      pending.trace.end(pending.visibleStage, {
        ...presentation,
        generation: pending.generation,
        frameBarrier: 2,
        authenticated: true
      });
      pending.trace.finish("presented", {
        generation: pending.generation,
        frameBarrier: 2,
        presentation,
        ...(snapshotPaintObservation?.trace === pending.trace
          ? { snapshotReadiness: { ...snapshotPaintObservation.fields } }
          : {})
      });
    });
    ipcMain.on(SELECTOR_RESULT_CHANNEL, (event, payload: unknown) => {
      // IMPORTANT: this handler does NOT hide the selector windows.
      // The caller (capture-handlers) hides via `hideSelector()` AFTER
      // it has set the float-over to LOADED, so the selector hide
      // reveals an already-painted toast — no post-hoc show race.
      const invocation = activeInvocation;
      if (invocation === null || invocation.phase !== "selecting") return;
      // The primary, or — in a multi-display session — any secondary.
      const surface = surfaceForSender(invocation, event.sender.id);
      if (
        surface === null ||
        !isTopLevelSelectorFrame(event) ||
        typeof payload !== "object" || payload === null ||
        !("screenUrl" in payload) ||
        payload.screenUrl !== `pwrsnap-screen://r/${surface.snapshot?.id}`
      ) return;
      if ("displayId" in payload && payload.displayId !== surface.displayId) return;
      const resolver = (result: SelectorOutcome): void => settleSelector(invocation, result);
      if (isSelectorPayload(payload) && payload.ok) {
        // Renderer ships rects in WINDOW-LOCAL display logical
        // coords. The selector window covers display.bounds via
        // simple-fullscreen, so window-local (0,0) maps to display
        // global (display.bounds.x, display.bounds.y). Translate
        // back here so capture-handlers + the snapshot crop see a
        // single, consistent global-coord rect.
        const display = screen.getAllDisplays().find((d) => d.id === payload.displayId);
        const offsetX = display?.bounds.x ?? 0;
        const offsetY = display?.bounds.y ?? 0;
        // Snapshot path is REQUIRED for commit. If the snapshot
        // somehow vanished between show and result (e.g. release
        // raced ahead of the result event), fall back to a
        // cancelled outcome — the capture handler can't do its
        // job without it.
        if (surface.snapshot === null) {
          const prevPid = invocation.previousAppPid;
          invocation.previousAppPid = null;
          resolver({ ok: false, reason: "cancelled", previousAppPid: prevPid });
        } else {
          // Ownership transfer: clear the module-scope reference so
          // hideAllSelectors skips the cleanup. The consumer (the
          // capture handler) calls releaseSnapshot(id) after it
          // finishes cropping.
          const snapshot = surface.snapshot;
          if (surface.secondary === null) invocation.snapshot = null;
          else surface.secondary.snapshot = null;
          // Snapshot previousAppPid into the result then null the
          // module-scope reference so a follow-up cancel doesn't
          // re-activate. The capture handler is responsible for
          // calling activateApp AFTER the float-over has been
          // populated (lifecycle reorder).
          const prevPid = invocation.previousAppPid;
          invocation.previousAppPid = null;
          const result: Extract<SelectorOutcome, { ok: true }> = {
            ok: true,
            rect: {
              x: payload.rect.x + offsetX,
              y: payload.rect.y + offsetY,
              w: payload.rect.w,
              h: payload.rect.h
            },
            displayId: payload.displayId,
            screenSnapshotId: snapshot.id,
            windowListSnapshot: invocation.windowListSnapshot,
            previousAppPid: prevPid
          };
          if (typeof payload.snappedWindowId === "number") {
            result.snappedWindowId = payload.snappedWindowId;
          }
          if (payload.fullWindow === true) {
            result.fullWindow = true;
          }
          if (typeof payload.captureCursor === "boolean") {
            result.captureCursor = payload.captureCursor;
          }
          if (payload.sources !== undefined) {
            result.sources = {
              microphone: payload.sources.microphone,
              systemAudio: payload.sources.systemAudio,
              ...(payload.sources.camera ? { camera: payload.sources.camera } : {})
            };
          }
          if (payload.action === "burst" && payload.burst !== undefined) {
            result.burst = { fps: payload.burst.fps, limitSeconds: payload.burst.limitSeconds };
          }
          if (payload.action === "record" || payload.action === "burst") {
            result.action = payload.action;
          }
          if (payload.extents !== undefined && payload.extents.length > 0) {
            // Same display → global translation the union rect above
            // gets. Keeping the two in one coordinate space is what
            // lets the crop step express each extent as an offset
            // inside the union box.
            result.extents = payload.extents.map((e) => ({
              x: e.x + offsetX,
              y: e.y + offsetY,
              w: e.w,
              h: e.h
            }));
            result.outputMode = payload.outputMode ?? "windows";
            if (payload.extentIds !== undefined) {
              // Renderer ids below zero are whole-display picks.
              result.extentWindowIds = payload.extentIds.map((id) => (id < 0 ? null : id));
            }
          }
          // A recording is one rectangular stream, and `rect` on a
          // multi-pick commit is the union BOUNDING BOX — recording it
          // would capture exactly the gaps the picker painted
          // transparent. The renderer already disables Record above one
          // pick; this is the transport-level backstop, because the two
          // facts travel in one message and only main sees both.
          //
          // Dropping the ACTION (not the extents) is the non-lying
          // degradation: the still honors every extent, so the user gets
          // a picture of exactly what they picked instead of a video of
          // something they did not.
          if (invocation.multi !== null) {
            const planned = planMultiDisplayCommit(invocation, surface, snapshot, payload, result);
            if (planned === null) {
              const prevPid = result.previousAppPid;
              void releaseSnapshot(snapshot.id);
              releaseUnclaimedSessionSnapshots(invocation);
              resolver({ ok: false, reason: "cancelled", previousAppPid: prevPid });
              return;
            }
          }
          if (
            (result.action === "record" || result.action === "burst") &&
            (result.extents?.length ?? 0) > 1
          ) {
            log.warn("selector commit asked to record a multi-window pick — snapping instead", {
              extents: result.extents?.length ?? 0
            });
            delete result.action;
          }
          resolver(result);
        }
      } else {
        const prevPid = invocation.previousAppPid;
        invocation.previousAppPid = null;
        resolver({ ok: false, reason: "cancelled", previousAppPid: prevPid });
      }
      // (intentionally no hideAllSelectors here — caller owns it)
    });
    ipcMain.on(SELECTOR_LIVENESS_PONG_CHANNEL, (event, payload: unknown) => {
      if (!isTopLevelSelectorFrame(event)) return;
      selectorLiveness.answer(event.sender.id, payload);
    });
    ipcMain.on(SELECTOR_FOCUS_CHANNEL, (event, payload: unknown) => {
      const invocation = activeInvocation;
      if (invocation === null || invocation.phase !== "selecting" || invocation.multi === null) {
        return;
      }
      const surface = surfaceForSender(invocation, event.sender.id);
      if (surface === null || !isTopLevelSelectorFrame(event)) return;
      const screenUrl =
        typeof payload === "object" && payload !== null && "screenUrl" in payload
          ? (payload as { screenUrl?: unknown }).screenUrl
          : null;
      const expectedUrl =
        surface.secondary === null
          ? invocation.multi.primaryScreenUrl
          : surface.secondary.screenUrl;
      if (screenUrl !== expectedUrl) return;
      if (surface.secondary !== null && !surface.secondary.visible) return;
      // The chooser goes where the keyboard goes: the display the user is
      // working on. A renderer asks while either one is elsewhere.
      if (invocation.multi.chooser !== null) {
        sendChooserMessages(
          invocation,
          claimChooser(invocation.multi.chooser, surface.displayId, (id) =>
            visibleSurfaces(invocation).some((s) => s.displayId === id)
          )
        );
      }
      if (surface.window.isFocused()) return;
      surface.window.focus();
      surface.window.webContents.focus();
    });
    ipcMain.on(SELECTOR_CHOOSER_RELEASED_CHANNEL, (event, payload: unknown) => {
      const invocation = activeInvocation;
      if (invocation === null || invocation.phase !== "selecting" || invocation.multi === null) {
        return;
      }
      const surface = surfaceForSender(invocation, event.sender.id);
      if (surface === null || !isTopLevelSelectorFrame(event)) return;
      if (typeof payload !== "object" || payload === null) return;
      const report = payload as { screenUrl?: unknown; state?: unknown };
      const expectedUrl =
        surface.secondary === null
          ? invocation.multi.primaryScreenUrl
          : surface.secondary.screenUrl;
      if (report.screenUrl !== expectedUrl) return;
      if (invocation.multi.chooser === null) return;
      // A malformed report still RELEASES: the renderer has let its media
      // go either way, and refusing the release would leave no display
      // holding the chooser for the rest of the session. Only the choices
      // it carried are dropped; the next holder keeps the last good ones.
      const state = parseChooserState(report.state);
      if (state === null) {
        log.warn("selector chooser release carried malformed state; handing on without it", {
          displayId: surface.displayId
        });
      }
      sendChooserMessages(
        invocation,
        chooserReleased(invocation.multi.chooser, surface.displayId, state)
      );
    });
    ipcMain.on(SELECTOR_PICKS_CHANNEL, (event, payload: unknown) => {
      const invocation = activeInvocation;
      if (invocation === null || invocation.phase !== "selecting" || invocation.multi === null) {
        return;
      }
      const surface = surfaceForSender(invocation, event.sender.id);
      if (surface === null || !isTopLevelSelectorFrame(event)) return;
      const report = parsePicksReport(payload);
      const expectedUrl =
        surface.secondary === null
          ? invocation.multi.primaryScreenUrl
          : surface.secondary.screenUrl;
      if (report === null || report.screenUrl !== expectedUrl) return;
      const display = screen.getAllDisplays().find((d) => d.id === surface.displayId);
      if (display === undefined) return;
      const drops = applyPicksReport(invocation.multi, display, report);
      sendPeerPicks(invocation, null, drops);
    });
    resultListenerAttached = true;
  }

  if (!displayListenersAttached) {
    // Resize-in-place when a display's metrics change rather than
    // destroying + recreating the selector. The destroy-and-recreate
    // approach was racy: macOS fires `display-metrics-changed` whenever
    // a window enters simple-fullscreen (the menu bar showing/hiding
    // counts as a metric change), and rebuilding the selector mid-show
    // killed the very window we were trying to put on screen. setBounds
    // is cheap, idempotent, and doesn't disturb the show/hide state.
    onDisplayMetricsChanged = (_event, display) => {
      resizeSelectorToDisplay(display);
    };
    onDisplaySetChanged = () => {
      // A Wayland show is tied to the one display present at admission.
      // Never commit its old geometry after a hotplug, or interrupt a
      // committed capture that already transferred its snapshot.
      if (activeInvocation && ownsSelector(activeInvocation) && linuxSessionType() === "wayland") {
        forceCancelSelector(activeInvocation, "cancelled", "display_set_changed");
      }
      preWarmRegionSelector("display-change");
    };
    screen.on("display-metrics-changed", onDisplayMetricsChanged);
    screen.on("display-added", onDisplaySetChanged);
    screen.on("display-removed", onDisplaySetChanged);
    displayListenersAttached = true;
  }
}

/**
 * Show the selector on the display under the cursor and resolve when
 * the user commits or cancels. If a prior selector invocation is still
 * pending, the prior promise resolves with `cancelled` and the new
 * request takes over.
 *
 * `mode` controls the selector UI:
 *   - 'auto' (default): snap-to-window is live + drag-region works
 *   - 'region': pure rect drag, snap candidates suppressed
 *   - 'window': window-picker only, drag suppressed, ⇧-not-required
 *     for full-window capture
 *
 * `keepPwrSnapChrome` (default false) — by default the selector hides
 * PwrSnap's own tray popover + float-over right before snapshotting,
 * so they don't sit on top of whatever the user is trying to capture.
 * Timed mode opts IN to leaving them: the whole point of the timer is
 * to let the user stage transient UI (including the PwrSnap tray
 * menu itself) and have it preserved in the snapshot they pick
 * against.
 */
type SelectorOptions = {
  userInitiated?: boolean;
  mode?: SelectorMode;
  keepPwrSnapChrome?: boolean;
  /** BrowserWindow ids to exclude from the frozen snapshot via
   *  content protection (NSWindow.sharingType=.none) — WITHOUT
   *  hiding them. Used when the capture was triggered from a PwrSnap
   *  window the user obviously didn't mean to capture (e.g. the
   *  Library's own Capture button): the Library stays exactly where
   *  it is on screen, but is absent from the picker's frozen
   *  background. Cleared the instant the snapshot is taken. */
  protectWindowIds?: readonly number[];
  /** Visual intent telegraphed to the renderer. `"video"` swaps
   *  the "Capture" chip for a "● Recording video" badge and
   *  changes the hint text so the user knows clicking commits a
   *  recording, not a snap. No behavioral effect on selection
   *  itself — both intents return the same rect / window payload. */
  intent?: "snap" | "video";
  /** Recording seed for the selector's cursor toggle. Forwarded to
   *  the renderer in the mode signal; the committed value rides back
   *  on the result as `captureCursor`. Pass it on the snap path too
   *  when the chooser can reach a recording, or `C` starts from the
   *  wrong default. */
  cursorDefault?: boolean;
  /** Recording seed for the selector's source chips, from
   *  `settings.recording.includeMicrophone` / `.includeSystemAudio`.
   *  Forwarded to the renderer in the mode signal; the committed
   *  value rides back on the result as `sources`.
   *
   *  Omitting it hides the chips entirely, which is the right answer
   *  for a caller that cannot reach a recording. Pass it on the snap
   *  path too whenever the chooser can reach one, for the same reason
   *  `cursorDefault` is passed there. */
  sourcesDefault?: RecordingCapabilities;
  /** The saved microphone and camera, from `settings.recording.
   *  microphoneDevice` / `.cameraDevice`. Forwarded in the mode signal so
   *  the chips open the saved device and name it before the first frame.
   *  Omitted means "no saved choice", the same as two nulls. */
  devicesDefault?: RecordingDeviceDefaults;
  cameraOffered?: boolean;
  /** Offer Burst beside Snap / Record (the backend writes stills). Only
   *  meaningful with a `quickCaptureAction` that offers Record. */
  burstOffered?: boolean;
  /** The burst rate and limit the selector's burst controls start from,
   *  from `settings.recording.burstFps` / `.burstLimitSeconds`. Omitted
   *  means `BURST_OPTIONS_DEFAULT`. */
  burstDefault?: BurstOptions;
  /** Selector-based image-capture diagnostics. Omitted by video flows. */
  latencyTrace?: CaptureLatencyTrace;
  /** Snap-vs-Record policy for this show (issue #75), from
   *  `settings.recording.quickCaptureAction`. Decides whether the
   *  selector offers a Record action and which one `↵` commits.
   *  Omitted (or `"snap"`) leaves the selector exactly as it was
   *  before the chooser existed — the renderer defaults to `"snap"`
   *  for exactly this reason. Opt-IN is the only safe direction:
   *  `capture-handlers` is the sole caller that resolves the returned
   *  `action`, so a caller which never asked for the chooser would
   *  otherwise render a Record button, bind `R`, and then quietly
   *  take a still. Ignored when `intent === "video"`. */
  quickCaptureAction?: QuickCaptureAction;
  /** How the HUD is drawn, from `settings.recording.selectorHud`.
   *  Omitted means the default (shutter). */
  hudStyle?: SelectorHudStyle;
};

export function pickRegion(opts: SelectorOptions = {}): Promise<SelectorResult> {
  if (releaseWindowPicker !== null ||
      (opts.mode === "window" && linuxSessionType() === "wayland" && activeInvocation !== null)) {
    // This request never owns the overlay, so its cancellation cannot
    // restore chrome or focus over the portal.
    return Promise.resolve({
      ok: false, reason: "cancelled", selectorInvocationId: ++nextSelectorInvocationId
    });
  }
  const requestStartedAt = Date.now();
  const previous = activeInvocation;
  opts.latencyTrace?.mark("shared_session", {
    busy: previous !== null && previous.phase !== "settled",
    action: previous !== null && previous.phase !== "settled" ? "supersede_previous" : "acquired"
  });
  if (previous !== null) {
    finishPendingPresentation("cancel", "superseded_before_visible_ack");
    hideAllSelectors();
  }
  let resolveResult!: (result: SelectorResult) => void;
  const result = new Promise<SelectorResult>((resolve) => { resolveResult = resolve; });
  const invocation: SelectorInvocation = {
    id: ++nextSelectorInvocationId,
    phase: "preparing",
    window: null,
    displayId: null,
    snapshot: null,
    previousAppPid: null,
    windowListSnapshot: [],
    releaseProtection: () => undefined,
    resolve: resolveResult,
    multi: null,
    primaryScreenUrl: null
  };
  activeInvocation = invocation;
  lastSnapshot = [];
  void prepareRegion(invocation, opts).then(
    (failure) => { if (failure !== undefined) settleSelector(invocation, failure); },
    (error: unknown) => {
      if (!ownsSelector(invocation)) return;
      log.warn("selector preparation failed", { message: error instanceof Error ? error.message : String(error) });
      settleSelector(invocation, { ok: false, reason: "destroyed" });
      hideSelector(invocation.id);
    }
  );
  return result.then((selection) => {
    log.info("capture selector selection finished", {
      displayId: invocation.displayId,
      ok: selection.ok,
      reason: selection.ok ? "completed" : selection.reason,
      durationFromUserRequestMs: Date.now() - requestStartedAt
    });
    const trace = opts.latencyTrace;
    if (trace !== undefined && !trace.isFinished()) {
      trace.finish(selection.ok || selection.reason === "destroyed" ? "destroy" : "cancel", {
        reason: selection.ok ? "selection_completed_before_visible_ack" : selection.reason
      });
      if (pendingPresentation?.trace === trace) pendingPresentation = null;
    }
    return selection;
  });
}

async function prepareRegion(
  invocation: SelectorInvocation,
  opts: SelectorOptions
): Promise<SelectorOutcome | undefined> {
  const mode: SelectorMode = opts.mode ?? "auto";
  const keepPwrSnapChrome = opts.keepPwrSnapChrome ?? false;
  const protectWindowIds = opts.protectWindowIds ?? [];
  const intent = opts.intent ?? "snap";
  const cursorDefault = opts.cursorDefault;
  const sourcesDefault = opts.sourcesDefault;
  const devicesDefault = opts.devicesDefault;
  const latencyTrace = opts.latencyTrace;
  const quickCaptureAction = opts.quickCaptureAction;
  const hudStyle = opts.hudStyle;
  const requestStartedAt = Date.now();
  const elapsedFromRequest = (): number => Date.now() - requestStartedAt;
  log.info("capture selector requested", {
    mode,
    intent,
    keepPwrSnapChrome,
    ...selectorPrewarmAgePayload()
  });
  const prewarmStage = latencyTrace?.begin("selector_prewarm_load");
  if (selectorWindows.size === 0) {
    preWarmRegionSelector("lazy");
  }
  if (selectorWindows.size === 0) {
    if (prewarmStage !== undefined) {
      latencyTrace?.end(prewarmStage, { outcome: "no_selector_windows" });
    }
    return { ok: false, reason: "destroyed" };
  }

  // Route to whichever display the cursor is on right now.
  const cursor = screen.getCursorScreenPoint();
  const targetDisplay = screen.getDisplayNearestPoint(cursor);
  latencyTrace?.mark("target_display_resolution", {
    displayId: targetDisplay.id,
    displayCount: screen.getAllDisplays().length
  });
  log.info("capture selector target display resolved", {
    displayId: targetDisplay.id,
    durationFromUserRequestMs: elapsedFromRequest(),
    ...selectorPrewarmAgePayload(targetDisplay.id)
  });
  let targetWindow = selectorWindows.get(targetDisplay.id);
  if (
    targetWindow === undefined ||
    targetWindow.isDestroyed() ||
    selectorDisplaysWithDeadRenderer.has(targetDisplay.id)
  ) {
    // Stale entry, or a renderer that already failed a session — rebuild
    // lazily and try again.
    rebuildSelectorForDisplay(targetDisplay.id);
    targetWindow = selectorWindows.get(targetDisplay.id);
  }
  if (targetWindow === undefined) {
    if (prewarmStage !== undefined) {
      latencyTrace?.end(prewarmStage, { outcome: "target_window_missing" });
    }
    return { ok: false, reason: "destroyed" };
  }
  invocation.window = targetWindow;
  invocation.displayId = targetDisplay.id;
  // Every display gets a selector for a still. A recording is one
  // rectangle on one display, so the video selector stays on the display
  // under the cursor, exactly as before.
  if (intent !== "video" && screen.getAllDisplays().length > 1) {
    invocation.multi = {
      secondaries: new Map(),
      picksByDisplay: new Map(),
      pickOrder: [],
      outputMode: "windows",
      reportedOutputMode: new Map(),
      primaryScreenUrl: null,
      // Only a show whose policy offers Record has a chooser to hand off
      // (the renderer reads an omitted policy as "snap").
      chooser:
        quickCaptureAction !== undefined && quickCaptureAction !== "snap"
          ? newChooserHandoff(targetDisplay.id)
          : null,
      windowList: null
    };
  }
  const targetReady = await waitForSelectorWindowLoad(targetDisplay.id, targetWindow);
  if (!ownsSelector(invocation)) return;
  if (prewarmStage !== undefined) {
    latencyTrace?.end(prewarmStage, {
      outcome: targetReady ? "ready" : "load_failed"
    });
  }
  if (!targetReady) {
    return { ok: false, reason: "destroyed" };
  }

  const win = targetWindow;

  // Synchronously dismiss PwrSnap capture chrome BEFORE the snapshot
  // and window-list enumeration so our own popovers/toasts neither
  // appear in the frozen background nor become snap candidates. The
  // user's normal PwrSnap windows (Library / Edit) are intentionally
  // left alone: if they're on screen, they're valid capture targets.
  //
  // Timed mode opts out via `keepPwrSnapChrome` — the user may have
  // re-opened the tray during the countdown precisely so it appears
  // in the picker. Skipping the hide also skips the 50 ms compositor
  // wait, which only mattered as a "let the hide reach the window
  // server before snapshotting" guard.
  const chromeStage = latencyTrace?.begin("pwrsnap_chrome_protection");
  if (!keepPwrSnapChrome) {
    hideTrayPopoverIfVisible();
    setFloatOverState({ kind: "cancel", chromeHide: true });
  }
  // Content-protect the windows the trigger says shouldn't appear in
  // the snapshot (e.g. the Library when the capture was started from
  // its own Capture button). sharingType=.none excludes them from the
  // screencapture output but keeps them visible on screen — no hide,
  // no flicker, no focus disturbance. Set AFTER the hide above so a
  // hide throw can't leave a window protected, and the try/finally
  // around the snapshot below lifts it on every exit path.
  // A cancellation releases its lease immediately. The old acquisition's
  // finally is then a no-op and cannot unprotect a successor's snapshot.
  let protectionReleased = false;
  invocation.releaseProtection = () => {
    if (protectionReleased) return;
    protectionReleased = true;
    setSnapshotContentProtection(protectWindowIds, false);
  };
  setSnapshotContentProtection(protectWindowIds, true);
  if (!keepPwrSnapChrome || protectWindowIds.length > 0) {
    // Compositor flush — let the hide / content-protection toggle
    // reach the window server before we snapshot, otherwise the
    // frozen background can race ahead of the state change.
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!ownsSelector(invocation)) return;
  }
  if (chromeStage !== undefined) {
    latencyTrace?.end(chromeStage, {
      chromeHidden: !keepPwrSnapChrome,
      protectedWindowCount: protectWindowIds.length
    });
  }

  const displayBounds = targetDisplay.bounds;
  const displayCursor = {
    x: cursor.x - displayBounds.x,
    y: cursor.y - displayBounds.y
  };
  const ourPids = selfPidSet();
  // Bounds of the windows we content-protected for the snapshot (e.g.
  // the Library on a button-triggered capture). sharingType=.none only
  // hides them from CAPTURE — the native window-list still ENUMERATES
  // them, so without this they'd appear as snap-to-window candidates
  // the user can't actually see in the picker. Drop them from the
  // candidate list by bounds match (see prepareWindowListPayload).
  const excludeWindowBounds = protectWindowIds
    .map((id) => BrowserWindow.fromId(id))
    .filter((w): w is BrowserWindow => w !== null && !w.isDestroyed())
    .map((w) => w.getBounds());
  let windowListPayload: SelectorWindowListPayload | null = null;
  let acceptingWindowList = true;
  let selectorVisible = false;
  const windowLayoutRequestedAt = Date.now();
  const windowEnumerationStage = latencyTrace?.begin("native_window_enumeration");
  log.info("requesting window layout info", {
    displayId: targetDisplay.id,
    durationFromUserRequestMs: elapsedFromRequest()
  });
  const deliverWindowListPayload = (payload: SelectorWindowListPayload): void => {
    if (
      !acceptingWindowList ||
      !selectorVisible ||
      !ownsSelector(invocation) ||
      win.isDestroyed()
    ) {
      return;
    }
    // Like mode, send this immutable snapshot once. Replaying the
    // opening cursor after reveal can undo a Tab or mouse selection.
    win.webContents.send(SELECTOR_WINDOW_LIST_CHANNEL, payload);
  };
  // A secondary display's candidate list: same enumeration, filtered to
  // and localized for that display. Sent only once the surface is on
  // screen and the enumeration has landed, whichever comes second.
  const deliverSecondaryWindowList = (surface: SecondarySurface): void => {
    const list = invocation.multi?.windowList ?? null;
    if (list === null || !surface.visible || !ownsSelector(invocation)) return;
    if (surface.window.isDestroyed()) return;
    const display = screen.getAllDisplays().find((d) => d.id === surface.displayId);
    if (display === undefined) return;
    if (surface.windowListPayload === null) {
      surface.windowListPayload = prepareWindowListPayload({
        rawSnapshot: list.windows,
        targetDisplay: display,
        // The pointer is on the primary, so this display has no cursor to
        // seed from; `null` leaves its crosshair where the renderer puts it.
        displayCursor: null,
        ourPids,
        excludeWindowBounds,
        selectorWindow: surface.window,
        frontmostPid: list.frontmostPid,
        frontmostBundleId: list.frontmostBundleId
      }).payload;
    }
    surface.window.webContents.send(SELECTOR_WINDOW_LIST_CHANNEL, surface.windowListPayload);
  };
  const requireWindow = process.platform === "linux" && mode === "window";
  const layoutRequest = opts.userInitiated && linuxSessionType() === "wayland"
    ? gnomeWindowList(targetDisplay.id).then(layout => layout ?? {
        windows: [], frontmostPid: null, frontmostBundleId: null, cursor: undefined
      })
    : listWindowsSnapshot();
  const enumeration = layoutRequest
    .then((snapshot) => {
      if (!acceptingWindowList || !ownsSelector(invocation)) return;
      log.info("completed fetching window layout info", {
        displayId: targetDisplay.id,
        durationMs: Date.now() - windowLayoutRequestedAt,
        durationFromUserRequestMs: elapsedFromRequest(),
        rawWindowCount: snapshot.windows.length,
        frontmostPid: snapshot.frontmostPid,
        frontmostBundleId: snapshot.frontmostBundleId
      });
      const normalizedWindows = windowSnapshotInElectronDip(
        snapshot.windows,
        process.platform,
        (rect) => screen.screenToDipRect(null, rect)
      );
      const layout = {
        rawSnapshot: normalizedWindows,
        ourPids,
        excludeWindowBounds,
        frontmostPid: snapshot.frontmostPid,
        frontmostBundleId: snapshot.frontmostBundleId
      };
      const prepared = prepareWindowListPayload({
        ...layout, targetDisplay, displayCursor: snapshot.cursor ?? displayCursor, selectorWindow: win
      });
      lastSnapshot = prepared.snapshot;
      invocation.windowListSnapshot = prepared.snapshot;
      invocation.previousAppPid = prepared.previousAppPid;
      windowListPayload = prepared.payload;
      deliverWindowListPayload(prepared.payload);
      if (invocation.multi !== null) {
        invocation.multi.windowList = {
          windows: normalizedWindows,
          frontmostPid: snapshot.frontmostPid,
          frontmostBundleId: snapshot.frontmostBundleId
        };
        for (const surface of invocation.multi.secondaries.values()) {
          deliverSecondaryWindowList(surface);
        }
      }
      if (windowEnumerationStage !== undefined) {
        latencyTrace?.end(windowEnumerationStage, {
          outcome: "completed",
          rawWindowCount: snapshot.windows.length,
          candidateCount: prepared.payload.windows.length
        });
      }
      if (!requireWindow || prepared.payload.windows.length > 0) return true;
      // A window on another display is pickable too. Apply the same
      // exclusions, area and intersection checks to the one native list.
      return invocation.multi !== null && normalizedWindows.length > 0 &&
        screen.getAllDisplays().some((display) => {
          if (display.id === targetDisplay.id) return false;
          const secondary = selectorWindows.get(display.id);
          if (!secondary || secondary.isDestroyed()) return false;
          return prepareWindowListPayload({
            ...layout, targetDisplay: display, displayCursor: null, selectorWindow: secondary
          }).payload.windows.length > 0;
        });
    })
    .catch((err) => {
      if (!ownsSelector(invocation)) return;
      if (windowEnumerationStage !== undefined) {
        latencyTrace?.end(windowEnumerationStage, { outcome: "failed" });
      }
      log.warn("window-list helper failed during selector startup", {
        displayId: targetDisplay.id,
        durationMs: Date.now() - windowLayoutRequestedAt,
        durationFromUserRequestMs: elapsedFromRequest(),
        message: err instanceof Error ? err.message : String(err)
      });
    });

  // Only explicit Linux window capture depends on enumeration. Quick
  // Capture can still draw a region, so keep its two operations parallel.
  if (requireWindow) {
    const available = await enumeration;
    if (!ownsSelector(invocation)) return;
    if (!available) return { ok: false, reason: "window_unavailable", previousAppPid: invocation.previousAppPid };
  }

  const screenSnapshotRequestedAt = Date.now();
  const screenFrameStage = latencyTrace?.begin("screen_frame_acquisition");
  log.info("requesting screen snapshot", {
    displayId: targetDisplay.id,
    durationFromUserRequestMs: elapsedFromRequest()
  });
  try {
    const screenSnapshot = await captureAndRegister(targetDisplay.id, latencyTrace, opts.userInitiated);
    if (!ownsSelector(invocation)) {
      await releaseSnapshot(screenSnapshot.id);
      return;
    }
    if (win.isDestroyed()) {
      await releaseSnapshot(screenSnapshot.id);
      if (screenFrameStage !== undefined) {
        latencyTrace?.end(screenFrameStage, {
          outcome: "selector_destroyed",
          displayId: targetDisplay.id,
          transport: screenSnapshot.transport,
          ...screenSnapshot.acquisition
        });
      }
      acceptingWindowList = false;
      latencyTrace?.finish("destroy", {
        reason: "selector_destroyed_during_screen_acquisition"
      });
      return { ok: false, reason: "destroyed" };
    }
    invocation.snapshot = screenSnapshot;
    if (screenFrameStage !== undefined) {
      latencyTrace?.end(screenFrameStage, {
        outcome: "completed",
        displayId: targetDisplay.id,
        transport: screenSnapshot.transport,
        ...screenSnapshot.acquisition
      });
    }
    log.info("completed screen snapshot", {
      displayId: targetDisplay.id,
      durationMs: Date.now() - screenSnapshotRequestedAt,
      durationFromUserRequestMs: elapsedFromRequest(),
      snapshotId: screenSnapshot.id,
      transport: screenSnapshot.transport,
      ...screenSnapshot.acquisition
    });
  } catch (err) {
    if (!ownsSelector(invocation)) return;
    if (screenFrameStage !== undefined) {
      latencyTrace?.end(screenFrameStage, {
        outcome: "failed",
        displayId: targetDisplay.id
      });
    }
    log.warn("screen snapshot failed; selector aborted", {
      displayId: targetDisplay.id,
      durationMs: Date.now() - screenSnapshotRequestedAt,
      durationFromUserRequestMs: elapsedFromRequest(),
      message: err instanceof Error ? err.message : String(err)
    });
    latencyTrace?.finish("error", { code: "screen_frame_acquisition_failed" });
    acceptingWindowList = false;
    return { ok: false, reason: "destroyed" };
  } finally {
    // Lift protection on EVERY snapshot exit path — success, throw, or
    // the early `return` in the catch (the `finally` still runs before
    // the function returns). The frozen snapshot already excludes the
    // protected windows; holding protection any longer would leave them
    // stuck uncapturable. No-op when protectWindowIds is empty.
    //
    // A multi-display session holds it until the OTHER displays have been
    // frozen too (prepareSecondaries' finally), or a protected Library on
    // the second monitor would land in that monitor's snapshot.
    if (invocation.multi === null) invocation.releaseProtection();
  }
  if (!ownsSelector(invocation)) return;

  // Except on Wayland, arm Esc + Enter via globalShortcut for the duration of the
  // selector. macOS sometimes withholds keyboard events from a
  // newly-shown window until the user clicks to "engage" it — the
  // renderer's keydown listener exists but the event never reaches
  // it. globalShortcut bypasses focus entirely; for the brief
  // duration the selector is up the user has nothing else they'd
  // want Esc / ↵ doing anyway, since the screen-saver-level overlay
  // covers everything.
  installSelectorGlobalShortcuts(win);

  invocation.phase = "selecting";
  activeSelectorSenderId = win.webContents.id;
  // Tell the renderer which mode + snapshot descriptor/URL to use, then let
  // it paint the raw canvas or decode the fallback <img> while the window is
  // STILL HIDDEN. We reveal the window only once the renderer acks
  // that paint (or a short timeout elapses) — see `reveal()` below.
  // Showing first (the old behavior) made the window appear as an
  // empty transparent overlay for a frame, flashing the live screen
  // / desktop behind the screen-saver-level selector before the
  // snapshot landed. ("compose → load image → show in one go.")
  const presentationGeneration =
    latencyTrace === undefined ? undefined : ++selectorPresentationGeneration;
  const modePayload =
    invocation.snapshot !== null
      ? {
          mode,
          screenUrl: `pwrsnap-screen://r/${invocation.snapshot.id}`,
          ...(invocation.snapshot.selectorDescriptor !== undefined
            ? { snapshot: invocation.snapshot.selectorDescriptor }
            : {}),
          intent,
          cursor: cursorDefault,
          ...(sourcesDefault !== undefined ? { sources: sourcesDefault } : {}),
          ...(devicesDefault !== undefined ? { devices: devicesDefault } : {}),
          cameraOffered: opts.cameraOffered === true,
          burstOffered: opts.burstOffered === true,
          ...(opts.burstDefault !== undefined ? { burst: opts.burstDefault } : {}),
          quickCaptureAction,
          ...(hudStyle !== undefined ? { hudStyle } : {}),
          ...(invocation.multi !== null ? { multiDisplay: true } : {}),
          ...(latencyTrace !== undefined && presentationGeneration !== undefined
            ? {
                invocationId: latencyTrace.invocation.id,
                generation: presentationGeneration
              }
            : {})
        }
      : null;
  const presentationScreenUrl = modePayload?.screenUrl;
  invocation.primaryScreenUrl = presentationScreenUrl ?? null;
  if (!win.isDestroyed() && modePayload !== null) {
    win.webContents.send(SELECTOR_MODE_CHANNEL, modePayload);
  }
  if (invocation.multi !== null) {
    invocation.multi.primaryScreenUrl = modePayload?.screenUrl ?? null;
    // Freeze and show the other displays while the primary paints. They
    // are captured AFTER the primary so the display the user is looking
    // at keeps its time-to-first-paint; the cost is that the other
    // monitors are frozen a few tens of ms later, on a screen the user
    // is not looking at.
    void prepareSecondaries(invocation, {
      primaryDisplayId: targetDisplay.id,
      cursor,
      deliverWindowList: deliverSecondaryWindowList,
      modePayload: (snapshot) => ({
        mode,
        screenUrl: `pwrsnap-screen://r/${snapshot.id}`,
        ...(snapshot.selectorDescriptor !== undefined
          ? { snapshot: snapshot.selectorDescriptor }
          : {}),
        // Every display gets the same chooser seed, but only the display
        // holding the chooser draws it: its microphone meter and camera
        // preview belong to ONE renderer at a time, or N displays would
        // open N microphone streams. It starts on the primary and follows
        // the user (`region-selector:chooser`).
        intent,
        cursor: cursorDefault,
        ...(sourcesDefault !== undefined ? { sources: sourcesDefault } : {}),
        ...(devicesDefault !== undefined ? { devices: devicesDefault } : {}),
        cameraOffered: opts.cameraOffered === true,
        burstOffered: opts.burstOffered === true,
        ...(opts.burstDefault !== undefined ? { burst: opts.burstDefault } : {}),
        quickCaptureAction,
        ...(hudStyle !== undefined ? { hudStyle } : {}),
        multiDisplay: true,
        // Omitted (held) when there is no chooser to hand off.
        ...(invocation.multi?.chooser != null ? { chooserHeld: false } : {})
      })
    }).catch((error: unknown) => {
      log.warn("secondary selector preparation failed", {
        message: error instanceof Error ? error.message : String(error)
      });
    });
  }
  const displayRequestedAt = Date.now();
  log.info("capture selector display requested", {
    displayId: targetDisplay.id,
    durationFromUserRequestMs: elapsedFromRequest()
  });
  // Reveal the window once the snapshot has painted (gated below).
  const reveal = (): void => {
    if (win.isDestroyed() || !ownsSelector(invocation)) return;
    // Pre-show the float-over UNDER the selector, then show the
    // selector — kept as ONE atomic step so the floating-level
    // float-over is never briefly visible uncovered. The selector
    // (screen-saver level) covers it until commit/cancel, and the
    // post-commit reveal stays instant (toast already painted).
    setFloatOverState({ kind: "show-idle" });
    // Order matters: setSimpleFullScreen(true) BEFORE show().
    //
    // Without this, `win.show()` paints the renderer's first frame
    // while Cocoa is still clipping content to the work-area (the
    // region below the menu bar) — even though the BrowserWindow
    // bounds cover the full display. The screen snapshot, painted
    // at body coords (0, 0), then sits 25-or-so pixels below where
    // it should, with the LIVE menu bar still visible above. ~150ms
    // later setSimpleFullScreen settles, the menu bar slides out,
    // the window's content area expands, and the snapshot suddenly
    // jumps up by the menu-bar height — visible to the user as the
    // whole screen "lurching."
    //
    // First ⌘⇧P after launch happened to look clean because no prior
    // teardown had toggled setSimpleFullScreen back to false; the
    // pre-warmed window inherited a permissive style mask. Subsequent
    // shows hit the lurch because hideAllSelectors → leaveMenuBarOverlayMode
    // had reset it.
    //
    // Doing the toggle while the window is hidden lets the style-
    // mask change settle off-screen; show() then reveals the window
    // already in its final geometry. Snapshot's menu bar pixels land
    // exactly where the user expects them, no jump.
    //
    // The renderer paints the menu bar / dock area itself via the
    // screen snapshot, so covering the real menu bar is fine — user
    // sees a 1-frame-old version of it instead of the live one.
    // Matches every native Mac capture tool (Cleanshot, Shottr,
    // SnagIt).
    enterMenuBarOverlayMode(win);
    // A forced cancel leaves a reused window click-through.
    win.setIgnoreMouseEvents(false);
    win.show();
    if (presentationScreenUrl !== undefined) {
      selectorLiveness.watch(win.webContents.id, presentationScreenUrl);
    }
    selectorDisplaysNeedingFreshPanel.add(targetDisplay.id);
    win.focus();
    // webContents.focus() in addition to BrowserWindow.focus() —
    // belt and braces. focus() makes the NSWindow key, but
    // webContents focus is what governs whether keystrokes route
    // to the renderer's document.
    win.webContents.focus();
    // Non-activating panels do not always win the final z-order
    // arbitration when another app was frontmost at hotkey time. The
    // selector still receives normal-window hover/mouse events, but
    // the Dock/menu bar can remain live above it. Re-assert ordering
    // after show/focus, matching the float-over and recording HUD
    // pattern without activating PwrSnap or changing Spaces.
    win.moveTop();
    latencyTrace?.mark("browser_window_present_calls", {
      show: true,
      showInactive: false,
      focus: true,
      webContentsFocus: true,
      moveTop: true
    });
    if (
      latencyTrace !== undefined &&
      presentationGeneration !== undefined &&
      presentationScreenUrl !== undefined
    ) {
      if (pendingPresentation !== null) {
        finishPendingPresentation("cancel", "superseded_before_visible_ack");
      }
      pendingPresentation = {
        invocationId: latencyTrace.invocation.id,
        generation: presentationGeneration,
        screenUrl: presentationScreenUrl,
        senderId: win.webContents.id,
        trace: latencyTrace,
        visibleStage: latencyTrace.begin("first_visible_paint_ack")
      };
      win.webContents.send(SELECTOR_PRESENTATION_REQUEST_CHANNEL, {
        invocationId: latencyTrace.invocation.id,
        generation: presentationGeneration,
        screenUrl: presentationScreenUrl
      });
    }
    log.info("capture selector displayed", {
      displayId: targetDisplay.id,
      durationFromDisplayRequestedMs: Date.now() - displayRequestedAt,
      durationFromUserRequestMs: elapsedFromRequest()
    });
    scheduleStandbySelectorWarm(targetDisplay, invocation);
    selectorVisible = true;
    if (windowListPayload !== null) {
      deliverWindowListPayload(windowListPayload);
    }
    // No mode re-send here: the renderer already received the mode +
    // snapshot at the pre-gate send above — that's precisely what it
    // loaded/decoded to fire the paint ack we just waited on. Showing
    // the window doesn't reset the renderer's state, so a re-send is a
    // no-op.
  };

  // Gate the reveal on the snapshot actually painting in the
  // (still-hidden) renderer, so the window never appears empty. The
  // timeout is the safety net: if the ack never comes (renderer
  // wedged), show anyway — identical to the pre-fix behavior.
  if (modePayload === null) {
    reveal();
  } else {
    void waitForSnapshotPainted(
      modePayload.screenUrl,
      win.webContents.id,
      SHOW_AFTER_PAINT_TIMEOUT_MS,
      latencyTrace
    ).then(reveal);
  }
}

type CommittedPayload = {
  extents?: { x: number; y: number; w: number; h: number }[];
  extentIds?: number[];
  mergePeers?: boolean;
};

/** Release every frozen snapshot this session still holds. */
function releaseUnclaimedSessionSnapshots(invocation: SelectorInvocation): void {
  if (invocation.snapshot !== null) {
    const stale = invocation.snapshot;
    invocation.snapshot = null;
    void releaseSnapshot(stale.id);
  }
  releaseSecondarySurfaces(invocation);
}

/**
 * Rewrite a commit from a multi-display session into the selection the
 * capture handler crops: fold in the other displays' picks when the
 * renderer asked for it, file the result under the right display, and
 * hand over exactly the snapshots the crop needs. Every snapshot the
 * session holds is either transferred on `result` or released here.
 *
 * Returns null when there is nothing left to capture.
 */
function planMultiDisplayCommit(
  invocation: SelectorInvocation,
  surface: SelectorSurface,
  committedSnapshot: ScreenSnapshot,
  payload: CommittedPayload,
  result: Extract<SelectorOutcome, { ok: true }>
): true | null {
  const multi = invocation.multi!;
  const displays = screen.getAllDisplays();
  const committing = displays.find((d) => d.id === surface.displayId);
  const snapshots = new Map<number, ScreenSnapshot>([[surface.displayId, committedSnapshot]]);
  if (invocation.snapshot !== null && invocation.displayId !== null) {
    snapshots.set(invocation.displayId, invocation.snapshot);
  }
  for (const secondary of multi.secondaries.values()) {
    if (secondary.snapshot !== null) snapshots.set(secondary.displayId, secondary.snapshot);
  }
  const mergePeers = payload.mergePeers === true;
  const localPicks =
    mergePeers && committing !== undefined
      ? (payload.extents ?? []).map((extent, i) =>
          sessionPickFromRenderer(payload.extentIds?.[i] ?? -1, extent, committing)
        )
      : [];
  const peerPicks = new Map(multi.picksByDisplay);
  peerPicks.delete(surface.displayId);
  const plan = planSessionCommit({
    committingDisplayId: surface.displayId,
    rect: result.rect,
    ...(result.extents !== undefined ? { extents: result.extents } : {}),
    ...(result.extentWindowIds !== undefined ? { extentWindowIds: result.extentWindowIds } : {}),
    ...(result.outputMode !== undefined ? { outputMode: result.outputMode } : {}),
    ...(result.snappedWindowId !== undefined ? { snappedWindowId: result.snappedWindowId } : {}),
    mergePeers,
    localPicks,
    peerPicks,
    pickOrder: multi.pickOrder,
    sessionOutputMode: multi.outputMode,
    displays: displays.map((d) => ({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor })),
    snapshotDisplayIds: new Set(snapshots.keys())
  });
  if (plan === null) return null;
  result.rect = plan.rect;
  result.displayId = plan.displayId;
  if (plan.extents !== undefined) {
    result.extents = plan.extents;
    result.outputMode = plan.outputMode ?? "windows";
    if (plan.extentWindowIds !== undefined) result.extentWindowIds = plan.extentWindowIds;
    else delete result.extentWindowIds;
  } else {
    delete result.extents;
    delete result.extentWindowIds;
    delete result.outputMode;
  }
  if (plan.snappedWindowId !== undefined) result.snappedWindowId = plan.snappedWindowId;
  else delete result.snappedWindowId;
  if (mergePeers) {
    // A merged set is always a crop of the frozen screens: the renderer
    // never offers full-window or Record against picks on another
    // display, and a stale flag must not route it to either.
    delete result.fullWindow;
    delete result.action;
  }
  const home = snapshots.get(plan.displayId) ?? committedSnapshot;
  const extras = plan.extraDisplayIds
    .map((id) => snapshots.get(id))
    .filter((snapshot): snapshot is ScreenSnapshot => snapshot !== undefined && snapshot !== home);
  result.screenSnapshotId = home.id;
  if (extras.length > 0) {
    result.extraSnapshots = extras.map((snapshot) => ({
      displayId: snapshot.displayId,
      screenSnapshotId: snapshot.id
    }));
    // A recording is one display's stream.
    delete result.action;
  }
  const transferred = new Set([home.id, ...extras.map((snapshot) => snapshot.id)]);
  if (!transferred.has(committedSnapshot.id)) void releaseSnapshot(committedSnapshot.id);
  if (invocation.snapshot !== null && transferred.has(invocation.snapshot.id)) {
    invocation.snapshot = null;
  }
  for (const secondary of multi.secondaries.values()) {
    if (secondary.snapshot !== null && transferred.has(secondary.snapshot.id)) {
      secondary.snapshot = null;
    }
  }
  releaseUnclaimedSessionSnapshots(invocation);
  log.info("multi-display selection committed", {
    committingDisplayId: surface.displayId,
    displayId: plan.displayId,
    extraDisplayIds: extras.map((snapshot) => snapshot.displayId),
    extents: result.extents?.length ?? 0,
    merged: mergePeers
  });
  return true;
}

type SecondaryPrepContext = {
  primaryDisplayId: number;
  cursor: { x: number; y: number };
  deliverWindowList: (surface: SecondarySurface) => void;
  modePayload: (snapshot: ScreenSnapshot) => Record<string, unknown>;
};

/**
 * Freeze, paint and show every display other than the primary, one at a
 * time (screencapture races itself when run concurrently).
 *
 * A secondary is shown INACTIVE: the primary keeps the keyboard (and the
 * chooser) until the pointer moves onto another display. Every step re-checks ownership, and a
 * snapshot taken for a session that has meanwhile ended is released
 * here, because nothing else will ever see it.
 */
async function prepareSecondaries(
  invocation: SelectorInvocation,
  ctx: SecondaryPrepContext
): Promise<void> {
  const multi = invocation.multi;
  if (multi === null) return;
  try {
    const distance = (d: Display): number => {
      const cx = d.bounds.x + d.bounds.width / 2;
      const cy = d.bounds.y + d.bounds.height / 2;
      return Math.hypot(cx - ctx.cursor.x, cy - ctx.cursor.y);
    };
    const others = screen
      .getAllDisplays()
      .filter((d) => d.id !== ctx.primaryDisplayId)
      .sort((a, b) => distance(a) - distance(b));
    for (const display of others) {
      if (!ownsSelector(invocation)) return;
      let win = selectorWindows.get(display.id);
      if (win === undefined || win.isDestroyed() || selectorDisplaysWithDeadRenderer.has(display.id)) {
        rebuildSelectorForDisplay(display.id);
        win = selectorWindows.get(display.id);
      }
      if (win === undefined) continue;
      const ready = await waitForSelectorWindowLoad(display.id, win);
      if (!ownsSelector(invocation)) return;
      if (!ready || win.isDestroyed()) continue;
      const surface: SecondarySurface = {
        displayId: display.id,
        window: win,
        senderId: win.webContents.id,
        snapshot: null,
        screenUrl: null,
        visible: false,
        windowListPayload: null,
        paintWait: null
      };
      multi.secondaries.set(display.id, surface);
      let snapshot: ScreenSnapshot;
      try {
        snapshot = await captureAndRegister(display.id);
      } catch (error) {
        multi.secondaries.delete(display.id);
        log.warn("secondary display snapshot failed; that display stays live", {
          displayId: display.id,
          message: error instanceof Error ? error.message : String(error)
        });
        continue;
      }
      if (!ownsSelector(invocation) || win.isDestroyed()) {
        await releaseSnapshot(snapshot.id);
        multi.secondaries.delete(display.id);
        if (!ownsSelector(invocation)) return;
        continue;
      }
      surface.snapshot = snapshot;
      surface.screenUrl = `pwrsnap-screen://r/${snapshot.id}`;
      win.webContents.send(SELECTOR_MODE_CHANNEL, ctx.modePayload(snapshot));
      // Reveal on paint WITHOUT holding up the next display's capture:
      // only the captures must run one at a time.
      void revealSecondaryWhenPainted(invocation, surface, display, ctx);
    }
  } finally {
    // Every display is frozen by now; the protected windows can go back.
    invocation.releaseProtection();
  }
}

async function revealSecondaryWhenPainted(
  invocation: SelectorInvocation,
  surface: SecondarySurface,
  display: Display,
  ctx: SecondaryPrepContext
): Promise<void> {
  const win = surface.window;
  const outcome = await new Promise<SnapshotPaintOutcome>((resolve) => {
    const timer = setTimeout(() => {
      surface.paintWait = null;
      resolve("timeout");
    }, SHOW_AFTER_PAINT_TIMEOUT_MS);
    surface.paintWait = (result) => {
      clearTimeout(timer);
      surface.paintWait = null;
      resolve(result);
    };
  });
  if (outcome === "superseded" || !ownsSelector(invocation) || win.isDestroyed()) return;
  enterMenuBarOverlayMode(win);
  win.setIgnoreMouseEvents(false);
  win.showInactive();
  win.moveTop();
  surface.visible = true;
  if (surface.screenUrl !== null) selectorLiveness.watch(surface.senderId, surface.screenUrl);
  selectorDisplaysNeedingFreshPanel.add(display.id);
  scheduleStandbySelectorWarm(display, invocation);
  log.info("secondary capture selector displayed", {
    displayId: display.id,
    paint: outcome
  });
  ctx.deliverWindowList(surface);
  sendPeerPicks(invocation, surface.displayId, null);
}

/** Deliver chooser grants and revokes to the displays they name. A
 *  display no longer on screen gets nothing; `claimChooser` already
 *  treats it as holding nothing. */
function sendChooserMessages(invocation: SelectorInvocation, messages: ChooserMessage[]): void {
  if (messages.length === 0) return;
  const surfaces = visibleSurfaces(invocation);
  for (const message of messages) {
    const surface = surfaces.find((s) => s.displayId === message.displayId);
    if (surface === undefined || surface.window.isDestroyed()) continue;
    log.info(message.held ? "selector chooser granted" : "selector chooser revoked", {
      displayId: message.displayId
    });
    surface.window.webContents.send(
      SELECTOR_CHOOSER_CHANNEL,
      message.held
        ? { screenUrl: surface.screenUrl, held: true, ...(message.state !== null ? { state: message.state } : {}) }
        : { screenUrl: surface.screenUrl, held: false }
    );
  }
}

/** Every surface of a multi-display session that a renderer message can
 *  be addressed to, keyed by display. */
function visibleSurfaces(
  invocation: SelectorInvocation
): { displayId: number; window: BrowserWindow; screenUrl: string }[] {
  const multi = invocation.multi;
  if (multi === null) return [];
  const out: { displayId: number; window: BrowserWindow; screenUrl: string }[] = [];
  if (
    invocation.window !== null &&
    !invocation.window.isDestroyed() &&
    invocation.displayId !== null &&
    multi.primaryScreenUrl !== null
  ) {
    out.push({
      displayId: invocation.displayId,
      window: invocation.window,
      screenUrl: multi.primaryScreenUrl
    });
  }
  for (const surface of multi.secondaries.values()) {
    if (!surface.visible || surface.window.isDestroyed() || surface.screenUrl === null) continue;
    out.push({ displayId: surface.displayId, window: surface.window, screenUrl: surface.screenUrl });
  }
  return out;
}

type PeerPicksPayload = {
  screenUrl: string;
  /** Picks made on OTHER displays, in the receiver's window-local
   *  logical px. `id` is the native window id, or a negative synthetic
   *  id for a whole-display pick. */
  picks: { id: number; rect: LogicalRect }[];
  /** Union box of the whole session's picks, receiver-local; null when
   *  nothing is picked anywhere. */
  union: LogicalRect | null;
  /** Session-wide pick count (each window once). */
  total: number;
  outputMode: SelectorOutputMode;
  /** The receiver's display width in logical px, so it can convert to
   *  CSS px before its window list (which also carries it) arrives. */
  displayWidth: number;
  /** Window ids the receiver must drop from its OWN pick set (another
   *  display asked to unpick a window both list). */
  drop?: number[];
  /** The receiver must drop its whole pick set. */
  dropAll?: true;
};

function sendPeerPicks(
  invocation: SelectorInvocation,
  onlyDisplayId: number | null,
  drops: ReadonlyMap<number, number[] | "all"> | null
): void {
  const multi = invocation.multi;
  if (multi === null || !ownsSelector(invocation)) return;
  const displays = screen.getAllDisplays();
  const merged = mergeSessionPicks(multi.picksByDisplay, multi.pickOrder);
  const union = unionRects(merged.map((p) => p.rect));
  for (const surface of visibleSurfaces(invocation)) {
    if (onlyDisplayId !== null && surface.displayId !== onlyDisplayId) continue;
    const display = displays.find((d) => d.id === surface.displayId);
    if (display === undefined) continue;
    const own = new Set((multi.picksByDisplay.get(surface.displayId) ?? []).map((p) => p.key));
    const localize = (r: LogicalRect): LogicalRect => ({
      x: r.x - display.bounds.x,
      y: r.y - display.bounds.y,
      w: r.w,
      h: r.h
    });
    const payload: PeerPicksPayload = {
      screenUrl: surface.screenUrl,
      picks: merged
        .filter((p) => !own.has(p.key))
        .map((p) => ({
          id:
            p.windowId ??
            // Whole-display picks: a stable negative id per display,
            // never -1 (the receiver's own display pick).
            -2 - Math.max(0, displays.findIndex((d) => `d:${d.id}` === p.key)),
          rect: localize(p.rect)
        })),
      union: union === null ? null : localize(union),
      total: merged.length,
      outputMode: multi.outputMode,
      displayWidth: display.bounds.width
    };
    const drop = drops?.get(surface.displayId);
    if (drop === "all") payload.dropAll = true;
    else if (drop !== undefined && drop.length > 0) payload.drop = drop;
    surface.window.webContents.send(SELECTOR_PEER_PICKS_CHANNEL, payload);
  }
}

type PicksReport = {
  screenUrl: string;
  picks: { id: number; rect: LogicalRect }[];
  outputMode: SelectorOutputMode;
  unpick?: number[];
  clearAll?: boolean;
};

function isSelectorOutputMode(value: unknown): value is SelectorOutputMode {
  return value === "windows" || value === "rectangle" || value === "set";
}

function parsePicksReport(value: unknown): PicksReport | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.screenUrl !== "string") return null;
  if (!isSelectorOutputMode(v.outputMode)) return null;
  if (!Array.isArray(v.picks) || v.picks.length > MAX_SELECTOR_EXTENTS) return null;
  const picks: PicksReport["picks"] = [];
  for (let i = 0; i < v.picks.length; i += 1) {
    const entry = v.picks[i] as Record<string, unknown> | undefined;
    if (entry === undefined || entry === null || typeof entry !== "object") return null;
    if (typeof entry.id !== "number" || !Number.isSafeInteger(entry.id)) return null;
    if (!isExtentRect(entry.rect)) return null;
    picks.push({ id: entry.id, rect: entry.rect });
  }
  const report: PicksReport = { screenUrl: v.screenUrl, picks, outputMode: v.outputMode };
  if (v.unpick !== undefined) {
    if (!Array.isArray(v.unpick) || v.unpick.length > MAX_SELECTOR_EXTENTS) return null;
    if (!v.unpick.every((id) => typeof id === "number" && Number.isSafeInteger(id))) return null;
    report.unpick = v.unpick as number[];
  }
  if (v.clearAll !== undefined) {
    if (typeof v.clearAll !== "boolean") return null;
    report.clearAll = v.clearAll;
  }
  return report;
}

/**
 * Fold one renderer's pick report into the session and say which OTHER
 * renderers must drop which of their own picks. Pure over the session
 * object.
 */
function applyPicksReport(
  multi: Pick<MultiDisplaySession, "picksByDisplay" | "pickOrder" | "outputMode" | "reportedOutputMode">,
  display: { id: number; bounds: { x: number; y: number } },
  report: PicksReport
): Map<number, number[] | "all"> {
  const drops = new Map<number, number[] | "all">();
  if (report.clearAll === true) {
    for (const [displayId, picks] of multi.picksByDisplay) {
      if (displayId !== display.id && picks.length > 0) drops.set(displayId, "all");
    }
    multi.picksByDisplay.clear();
  }
  for (const id of report.unpick ?? []) {
    if (id < 0) continue;
    const key = `w:${id}`;
    for (const [displayId, picks] of multi.picksByDisplay) {
      if (displayId === display.id || !picks.some((p) => p.key === key)) continue;
      multi.picksByDisplay.set(
        displayId,
        picks.filter((p) => p.key !== key)
      );
      const existing = drops.get(displayId);
      if (existing !== "all") drops.set(displayId, [...(existing ?? []), id]);
    }
  }
  multi.picksByDisplay.set(
    display.id,
    report.picks.map((p) => sessionPickFromRenderer(p.id, p.rect, display))
  );
  const live = new Set<string>();
  for (const picks of multi.picksByDisplay.values()) for (const p of picks) live.add(p.key);
  multi.pickOrder = multi.pickOrder.filter((key) => live.has(key));
  for (const p of multi.picksByDisplay.get(display.id) ?? []) {
    if (!multi.pickOrder.includes(p.key)) multi.pickOrder.push(p.key);
  }
  const previous = multi.reportedOutputMode.get(display.id);
  if (previous !== undefined && previous !== report.outputMode) {
    multi.outputMode = report.outputMode;
  }
  multi.reportedOutputMode.set(display.id, report.outputMode);
  if (live.size < 2) multi.outputMode = "windows";
  return drops;
}

/**
 * Decide which app pid (if any) the capture flow should re-activate
 * after a commit or cancel. Pure function, exported for unit testing.
 *
 * Returns `null` when one of OUR pids owns the topmost window in the
 * snapshot — i.e. the user was already inside PwrSnap (Library,
 * Settings, an edit window). Re-activating any other app in that case
 * is wrong for two reasons:
 *
 *   1. It sends the Library to the background even though the user
 *      explicitly had it foreground when they triggered the capture.
 *   2. The activate call deactivates PwrSnap as a side-effect, and
 *      with our persistent floating-level panels in the window list
 *      AppKit periodically demotes our activation policy to Accessory
 *      (NSUIElement). The Dock icon vanishes and the Library window
 *      gets orphaned — alive, but unreachable via Dock or ⌘-Tab
 *      because the app is no longer Regular.
 *
 * Returns the topmost non-PwrSnap pid otherwise — exactly the
 * historical behavior. The "first non-ours, front-to-back" walk
 * matches `listWindows`' z-order-descending output (index 0 =
 * frontmost), so we restore the app the user had ACTIVE before they
 * opened the tray popover or pressed the global hotkey.
 *
 * The snapshot must already have selector-overlay self-windows
 * filtered out (see isSelectorOverlayWindow) — those would otherwise
 * always be at the top and short-circuit the "top is ours" check.
 */
export function decidePreviousAppPid(
  snapshot: readonly WindowInfo[],
  ourPids: ReadonlySet<number>,
  frontmostPid: number | null = null
): number | null {
  if (snapshot.length === 0) return null;
  // When the OS reports the active app (`NSWorkspace.frontmostApplication`
  // on macOS, `GetForegroundWindow` on Windows), honor it ahead of global
  // layer z-order. An inactive elevated full-display window (e.g. a
  // lowered layer-1 over-notch viewer on Display 1) sorts ahead of every
  // layer-0 window in CGWindowList even while the user is actively
  // working in PwrSnap's Library or another app on Display 2.
  if (frontmostPid !== null) {
    if (ourPids.has(frontmostPid)) return null;
    if (snapshot.some((w) => w.pid === frontmostPid)) return frontmostPid;
  }
  // Topmost overall window in the filtered snapshot. If it's ours,
  // the user was inside PwrSnap and there's no "previous app" to
  // restore.
  if (ourPids.has(snapshot[0]!.pid)) return null;
  // First (and therefore topmost) non-ours window. Matches the prior
  // behavior for the common case where the user was in Claude /
  // Terminal / Slack / etc. and triggered a capture via global
  // hotkey or tray.
  const topNonOurs = snapshot.find((w) => !ourPids.has(w.pid));
  return topNonOurs?.pid ?? null;
}

type BoundsLike = { x: number; y: number; width: number; height: number };

/**
 * Normalize native-helper window bounds into Electron's screen coordinate
 * space. The Windows helper is per-monitor-DPI-aware and DWM therefore gives
 * it physical-pixel rectangles. Electron's Display bounds, cursor points,
 * BrowserWindow bounds, and selector overlays are all DIPs on Windows.
 *
 * Keeping the conversion at this boundary means every downstream consumer
 * (display filtering, renderer payloads, protected-window matching, and
 * source-app hit testing through lastSnapshot) sees one coherent DIP space.
 * macOS already emits the logical coordinates Electron uses, so it remains an
 * identity path.
 */
export function windowSnapshotInElectronDip(
  windows: readonly WindowInfo[],
  platform: NodeJS.Platform,
  screenToDipRect: (rect: BoundsLike) => BoundsLike
): WindowInfo[] {
  if (platform !== "win32") return [...windows];
  return windows.map((windowInfo) => ({
    ...windowInfo,
    bounds: screenToDipRect(windowInfo.bounds)
  }));
}

/** True when `b` matches one of the excluded windows' bounds within a
 *  small rounding tolerance — used to drop content-protected windows
 *  (e.g. the Library) from the snap-candidate list, since they're
 *  absent from the picker image but still appear in window enumeration. */
function matchesExcludedBounds(b: BoundsLike, excluded: readonly BoundsLike[]): boolean {
  return excluded.some(
    (e) =>
      Math.abs(b.x - e.x) <= 2 &&
      Math.abs(b.y - e.y) <= 2 &&
      Math.abs(b.width - e.width) <= 2 &&
      Math.abs(b.height - e.height) <= 2
  );
}

export function prepareWindowListPayload(args: {
  rawSnapshot: WindowInfo[];
  targetDisplay: Display;
  /** null for a display the pointer is not on. */
  displayCursor: { x: number; y: number } | null;
  ourPids: Set<number>;
  /** Bounds of windows excluded from the snapshot via content
   *  protection — dropped from the snap-candidate list too. */
  excludeWindowBounds: readonly BoundsLike[];
  selectorWindow: BrowserWindow;
  /** pid reported by `NSWorkspace.shared.frontmostApplication` at
   *  snapshot time. `null` on non-darwin platforms or when the
   *  envelope wasn't produced by a frontmost-aware helper build. */
  frontmostPid: number | null;
  /** bundle id companion to `frontmostPid` — included in the
   *  mismatch warning for legibility. */
  frontmostBundleId: string | null;
}): {
  snapshot: WindowInfo[];
  previousAppPid: number | null;
  payload: SelectorWindowListPayload;
} {
  const {
    rawSnapshot,
    targetDisplay,
    displayCursor,
    ourPids,
    excludeWindowBounds,
    selectorWindow,
    frontmostPid,
    frontmostBundleId
  } = args;
  const displayBounds = targetDisplay.bounds;
  // `snapshot` keeps the Library even when it's content-protected, so
  // `decidePreviousAppPid` still correctly sees "PwrSnap's own window
  // was frontmost" (→ null) for a button-triggered capture. The
  // content-protected window is dropped only from the snap-CANDIDATE
  // list below — it's absent from the picker image, so it mustn't be a
  // snap-to-window target.
  const snapshot = rawSnapshot.filter(
    (w) => !isSelectorOverlayWindow(w, displayBounds, ourPids, selectorWindow)
  );

  // Snapshot the previously-frontmost app's pid. See
  // `decidePreviousAppPid` for the full rationale — the short version
  // is: if one of OUR windows (Library, Settings, edit window) was the
  // topmost window in z-order, the user was already in PwrSnap, so we
  // skip the post-capture activateApp call. Activating any other app
  // in that case yanks the Library out from under the user AND, as a
  // side-effect of the deactivation through our floating-level panels,
  // demotes PwrSnap's activation policy to Accessory (NSUIElement),
  // which strips the Dock icon and orphans the Library. See
  // capture-handlers.ts for the matching dock-reclaim guard on the
  // OTHER branch (when previousAppPid IS set legitimately).
  const previousAppPid = decidePreviousAppPid(snapshot, ourPids, frontmostPid);

  // Candidate list: drop content-protected windows (absent from the
  // picker image, so not pickable) before the display/area filters.
  const candidates =
    excludeWindowBounds.length === 0
      ? snapshot
      : snapshot.filter(
          (w) => !(ourPids.has(w.pid) && matchesExcludedBounds(w.bounds, excludeWindowBounds))
        );

  // Step 1: keep windows that overlap the active display. Anything
  // entirely on another monitor is irrelevant to this selector.
  const onThisDisplay = candidates.filter((w) => {
    const wx2 = w.bounds.x + w.bounds.width;
    const wy2 = w.bounds.y + w.bounds.height;
    const dx2 = displayBounds.x + displayBounds.width;
    const dy2 = displayBounds.y + displayBounds.height;
    return (
      wx2 > displayBounds.x &&
      w.bounds.x < dx2 &&
      wy2 > displayBounds.y &&
      w.bounds.y < dy2
    );
  });

  // Step 2: previously a per-app frontmost collapse — kept only the
  // first window per pid, on the theory that subsequent same-pid
  // entries were panels / toolbars the user wouldn't mean by "snap
  // to that app." That heuristic was wrong for any app with multiple
  // top-level windows (terminals, browsers, Finder, IDEs). The
  // collapse hid the very window the user was hovering, and the
  // hit-test fell through to whatever was layered behind it.
  //
  // We now keep every window from the prior filter pass. The Swift
  // helper already drops menu-bar / dock / status items by layer,
  // invisible windows by alpha, and known system chrome by bundle
  // id, so what arrives here is broadly legitimate top-level
  // content. The MIN_AREA_PX gate below removes sub-pixel tracking
  // strips. Z-order hit-testing in `findWindowAt` returns whichever
  // window is visually topmost at the cursor; if a panel happens to
  // be there, snapping to it is correct (it's what the user is
  // pointing at). Tab in the selector cycles through candidates at
  // the cursor, which is more useful with all windows present.
  const meaningful = onThisDisplay;

  // No visibility / occlusion filter. Showing a window's outline
  // even when it's mostly obscured matches what every other capture
  // tool does — the user wants to capture the WINDOW, not the
  // visible-fragment of the window. The screen snapshot already
  // covers the visual; the snap highlight just tags the bounds.
  const localized = meaningful
    .map((w, idx) => ({ w, idx }))
    .filter(({ w }) => w.bounds.width * w.bounds.height >= MIN_AREA_PX)
    .map(({ w, idx }) => ({
      windowId: w.windowId,
      pid: w.pid,
      bundleId: w.bundleId,
      appName: w.appName,
      title: w.title,
      // Legacy diagnostic field retained for preload/API shape
      // stability. PwrSnap-owned user windows are now snappable.
      ownedByUs: ourPids.has(w.pid),
      // listWindows returns z-order ascending (index 0 = frontmost).
      // After our `meaningful` filter, indices change but z-order is
      // preserved, so the array index continues to work.
      zIndex: idx,
      // Rect = rawRect; we no longer split visible-bbox from raw
      // bounds. Both fields stay so the renderer doesn't need a shape
      // change, but they're identical now.
      rect: {
        x: w.bounds.x - displayBounds.x,
        y: w.bounds.y - displayBounds.y,
        w: w.bounds.width,
        h: w.bounds.height
      },
      rawRect: {
        x: w.bounds.x - displayBounds.x,
        y: w.bounds.y - displayBounds.y,
        w: w.bounds.width,
        h: w.bounds.height
      }
    }));

  // Compact summary — one line at info level. The detailed candidate
  // dump and selector geometry sit at debug level so they're available
  // for diagnosis (turn on with `electron-log` debug) without flooding
  // the dev terminal every pickRegion call.
  const b = targetDisplay.bounds;
  log.info(
    `snap candidates display=${targetDisplay.id} bounds=${b.x},${b.y} ${b.width}×${b.height}` +
      ` raw=${rawSnapshot.length} onDisplay=${onThisDisplay.length}` +
      ` meaningful=${meaningful.length} kept=${localized.length}`
  );

  // Diagnostic: warn when CGWindowList's z=0 disagrees with the
  // system's frontmost-app pid. Background: the snap picker's hit-
  // test trusts CGWindowList's "front-to-back" ordering — `findWindowAt`
  // walks the list and returns the first window containing the
  // cursor. When CGWindowList z=0 doesn't match the actual frontmost
  // app, the picker can snap to a window the user perceives as
  // "behind" the visually-on-top window (e.g. cursor over the Library
  // gets reported as snapping to Claude). This is the smoking gun for
  // that class of bug — see the "window-picker selecting wrong z-order"
  // investigation in the dock-icon fix PR for the full story.
  //
  // Skipped when frontmostPid is null (non-darwin or pre-envelope
  // helper) or the snapshot is empty.
  if (frontmostPid !== null && snapshot.length > 0) {
    const topWindow = snapshot[0]!;
    // Elevated full-display windows (layer > 0) on other displays
    // legitimately sort ahead of both other elevated windows and the
    // active layer-0 app in CGWindowList; only warn when frontmostPid
    // matches neither an elevated window nor the topmost layer-0 window.
    const topNormalWindow =
      topWindow.layer > 0 ? (snapshot.find((w) => w.layer === 0) ?? null) : null;
    const hasElevatedMatch =
      topWindow.layer > 0 && snapshot.some((w) => w.layer > 0 && w.pid === frontmostPid);
    if (
      topWindow.pid !== frontmostPid &&
      topNormalWindow?.pid !== frontmostPid &&
      !hasElevatedMatch
    ) {
      log.warn(
        `snap candidates: CGWindowList z=0 (pid=${topWindow.pid} app=${topWindow.appName ?? "?"}` +
          ` window=${topWindow.windowId}) disagrees with NSWorkspace.frontmostApplication` +
          ` (pid=${frontmostPid} bundle=${frontmostBundleId ?? "?"}) — the snap picker may` +
          ` choose a window the user perceives as behind the visually-on-top one`
      );
    }
  }

  log.debug("snap candidates detail", {
    display: {
      id: targetDisplay.id,
      bounds: targetDisplay.bounds,
      workArea: targetDisplay.workArea,
      scaleFactor: targetDisplay.scaleFactor
    },
    selectorWindow: {
      bounds: selectorWindow.getBounds(),
      contentBounds: selectorWindow.getContentBounds(),
      isSimpleFullScreen: selectorWindow.isSimpleFullScreen()
    },
    ourPids: Array.from(ourPids),
    frontmost: {
      pid: frontmostPid,
      bundleId: frontmostBundleId
    },
    candidates: localized.map((c) => ({
      z: c.zIndex,
      id: c.windowId,
      app: c.appName,
      ours: c.ownedByUs,
      rect: c.rect
    }))
  });

  return {
    snapshot,
    previousAppPid,
    payload: {
      windows: localized,
      displayBounds: {
        width: displayBounds.width,
        height: displayBounds.height
      },
      ...(displayCursor !== null ? { cursor: displayCursor } : {})
    }
  };
}

function isSelectorOverlayWindow(
  windowInfo: WindowInfo,
  displayBounds: { x: number; y: number; width: number; height: number },
  ourPids: Set<number>,
  selectorWindow: BrowserWindow
): boolean {
  if (!ourPids.has(windowInfo.pid)) return false;
  // Every PwrSnap window above layer 0 is an always-on-top chrome/overlay
  // surface (recording frame, HUD, float-over dock, tray popover, selector)
  // rather than a user document window (Library / Editor / Settings sit at
  // layer 0). Drop them here too so dev builds (com.github.Electron) can
  // never treat an elevated overlay as a snap target or previous app.
  if (windowInfo.layer > 0) return true;
  if (windowInfo.title === SELECTOR_WINDOW_TITLE) return true;
  if (windowInfo.title !== null && windowInfo.title.trim() !== "") return false;
  return (
    boundsApproxEqual(windowInfo.bounds, displayBounds) &&
    boundsApproxEqual(windowInfo.bounds, selectorWindow.getBounds())
  );
}

const SELECTOR_GLOBAL_KEYS = ["Escape", "Return"] as const;
type SelectorGlobalKey = (typeof SELECTOR_GLOBAL_KEYS)[number];

let selectorShortcutWindow: BrowserWindow | null = null;
let selectorShortcutsSuspended = false;
const ownedSelectorShortcuts = new Set<SelectorGlobalKey>();

function releaseOwnedSelectorGlobalShortcuts(): void {
  for (const accelerator of ownedSelectorShortcuts) {
    try {
      globalShortcut.unregister(accelerator);
    } catch (cause) {
      log.warn("selector global shortcut unregister threw", {
        accelerator,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
  ownedSelectorShortcuts.clear();
}

function armSelectorGlobalShortcuts(): void {
  // Wayland portal bindings persist and can require user confirmation.
  // Never register transient Escape/Return as desktop-wide shortcuts.
  if (linuxSessionType() === "wayland") return;
  if (selectorShortcutsSuspended || selectorShortcutWindow === null) return;

  for (const accelerator of SELECTOR_GLOBAL_KEYS) {
    if (ownedSelectorShortcuts.has(accelerator)) continue;
    try {
      const registered = globalShortcut.register(accelerator, () => {
        const win = shortcutTargetWindow();
        if (selectorShortcutsSuspended || win === null || win.isDestroyed()) return;
        win.webContents.send(SELECTOR_KEY_CHANNEL, {
          key: accelerator === "Escape" ? "Escape" : "Enter"
        });
        // The user is trying to leave. If a renderer cannot answer, it
        // cannot have heard the Escape either; main cancels for it.
        if (accelerator === "Escape") probeSessionAfterEscape();
      });
      if (registered) {
        ownedSelectorShortcuts.add(accelerator);
      } else {
        log.warn("selector global shortcut unavailable", { accelerator });
      }
    } catch (cause) {
      log.warn("selector global shortcut registration threw", {
        accelerator,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
}

/**
 * Which selector a forwarded Esc / ↵ belongs to. One display: the
 * selector. Several: the one the user is working in — the focused
 * secondary (they clicked it), else the one under the pointer — so ↵
 * commits what that display shows, and an Esc that steps back there
 * cannot instead cancel the whole session from another display.
 */
function shortcutTargetWindow(): BrowserWindow | null {
  const primary = selectorShortcutWindow;
  const multi = activeInvocation?.multi ?? null;
  if (multi === null || primary === null) return primary;
  const visible = [...multi.secondaries.values()].filter(
    (surface) => surface.visible && !surface.window.isDestroyed()
  );
  if (!primary.isDestroyed() && primary.isFocused()) return primary;
  const focused = visible.find((surface) => surface.window.isFocused());
  if (focused !== undefined) return focused.window;
  const under = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return visible.find((surface) => surface.displayId === under.id)?.window ?? primary;
}

function installSelectorGlobalShortcuts(win: BrowserWindow): void {
  selectorShortcutWindow = win;
  // Forward to the renderer via the same IPC the renderer's own
  // keydown handlers use, so the cancel/commit code path stays
  // single-sourced. The renderer handler reads the freshest rect
  // and snap state and emits submitRegion accordingly.
  armSelectorGlobalShortcuts();
}

function uninstallSelectorGlobalShortcuts(): void {
  selectorShortcutWindow = null;
  releaseOwnedSelectorGlobalShortcuts();
}

hotkeyRecorderSuspension.registerParticipant({
  id: "region-selector-global-shortcuts",
  suspend(): void {
    selectorShortcutsSuspended = true;
    releaseOwnedSelectorGlobalShortcuts();
  },
  restore(): void {
    selectorShortcutsSuspended = false;
    armSelectorGlobalShortcuts();
  }
});

/**
 * Latest selector enumeration for headless region attribution. Committed
 * selections carry their own windowListSnapshot across asynchronous handoffs.
 */
export function getLastWindowListSnapshot(): readonly WindowInfo[] {
  return lastSnapshot;
}

export function isSelectorInvocationCurrent(selectorInvocationId: number): boolean {
  // A settled result retains ownership until its caller retires the overlay.
  return activeInvocation?.id === selectorInvocationId;
}

/**
 * Hide every pre-warmed selector window. Called by the capture handler
 * AFTER it has populated the float-over to LOADED — the selector hide
 * reveals an already-painted toast at the floating level (no flash, no
 * post-hoc show race). Also called on cancel paths after the float-over
 * has been hidden synchronously.
 *
 * A returned invocation token scopes delayed cleanup to that selection. With
 * no token this is an explicit cancellation, including during preparation.
 */
export function hideSelector(selectorInvocationId?: number): void {
  if (selectorInvocationId !== undefined && !isSelectorInvocationCurrent(selectorInvocationId)) return;
  hideAllSelectors();
}

function hideAllSelectors(): void {
  const invocation = activeInvocation;
  if (invocation !== null) settleSelector(invocation, { ok: false, reason: "cancelled" });
  activeInvocation = null;
  selectorLiveness.clear();
  snapshotPaintObservation = null;
  // Release the globalShortcut binding before we lower the window;
  // leaving Esc / ↵ globally bound after the selector is gone would
  // hijack those keys for the rest of the app session.
  uninstallSelectorGlobalShortcuts();
  activeSelectorSenderId = null;
  if (pendingPaintWait !== null) {
    const waiter = pendingPaintWait;
    pendingPaintWait = null;
    waiter.settle("superseded");
  }
  // Release the screen snapshot UNLESS ownership has already
  // transferred to a consumer (the OK code path clears
  // the invocation snapshot before calling hideAllSelectors). On
  // cancel / destroyed paths the snapshot is still ours; clean up.
  if (invocation?.snapshot != null) {
    const stale = invocation.snapshot;
    invocation.snapshot = null;
    void releaseSnapshot(stale.id);
  }
  if (invocation !== null) releaseSecondarySurfaces(invocation);
  const rebuildAfterHide: { displayId: number; staleWindow: BrowserWindow }[] = [];
  for (const [displayId, win] of selectorWindows) {
    if (win.isDestroyed()) continue;
    finishPendingPresentation(
      "destroy",
      "selector_hidden_before_visible_ack",
      win.webContents.id
    );
    // Order: leave overlay → blur → hide.
    // On macOS a screen-saver-level always-on-top window that just
    // calls `hide()` can leave the OS still routing keyboard input
    // to it — the user ends up unable to click anywhere until the
    // focus is forcibly relinquished. setSimpleFullScreen(false)
    // also has to come before hide() or the next show() inherits
    // a partial-overlay state.
    leaveMenuBarOverlayMode(win);
    win.blur();
    win.hide();
    // macOS simple-fullscreen + non-activating NSPanel does not fully
    // reset to the fresh pre-warm state after one show/hide cycle. The
    // first selector after launch can cover menu bar + Dock correctly,
    // while the reused panel after Esc/commit can fall back under that
    // system chrome. Destroy and recreate the hidden panel so every
    // subsequent capture starts from the same state as the first one.
    // A renderer that stopped answering is replaced on every platform.
    if (
      (process.platform === "darwin" && selectorDisplaysNeedingFreshPanel.has(displayId)) ||
      selectorDisplaysWithDeadRenderer.has(displayId)
    ) {
      rebuildAfterHide.push({ displayId, staleWindow: win });
    }
  }
  for (const { displayId, staleWindow } of rebuildAfterHide) {
    swapFreshSelectorForDisplay(displayId, staleWindow);
  }
  assertSelectorWindowsRetired("hide");
  // Note: previously-frontmost app activation moved OUT of here. The
  // capture handler now calls `activateApp(previousAppPid)` AFTER it
  // has populated the float-over to LOADED, so the toast is up on
  // screen before we yield focus to the previous app. This is what
  // wins the z-order race that used to leave the toast hidden behind
  // the previous app's key window.

  // Windows: while the selector was up (topmost screen-saver level, and on
  // win32 native-fullscreen to cover the taskbar), the post-capture toast
  // could NOT be made topmost — setAlwaysOnTop(true) during show-loaded
  // silently didn't stick (isAlwaysOnTop stayed false, confirmed via the
  // diagnostic log), so the toast rendered behind the Library. show-idle
  // worked because the selector wasn't shown yet. Now that the selector is
  // hidden, re-raise the (already-loaded) toast so it actually appears.
  // ensureFloatOverTopmost polls until isAlwaysOnTop() confirms the raise
  // took — setFullScreen(false) exits asynchronously, so a single assert can
  // land mid-transition; the loop self-terminates the instant it sticks.
  if (process.platform === "win32") {
    ensureFloatOverTopmost();
  }
}

/**
 * Cover the entire display, including the macOS menu bar.
 *
 * The bug: even at `screen-saver` always-on-top level, a frameless
 * Electron window will not draw over the macOS menu bar. The dock
 * sits below the user-facing app windows in the z-order, so our
 * screen-saver-level overlay covers it; the menu bar is special-cased
 * by Cocoa and lives at NSMainMenuWindowLevel (24) but with an
 * additional system-level prohibition against ordinary app windows
 * drawing over it.
 *
 * The fix: macOS has a "simple fullscreen" mode (introduced in
 * 10.7-era APIs as the legacy fallback to native space-animation
 * fullscreen). It puts the window into a borderless, menu-bar-
 * covering overlay without animating into a separate Mission Control
 * space — exactly what every screen-capture tool (Cleanshot, Shottr,
 * SnagIt) does. Toggle it on at show, off at hide so the pre-warmed
 * window can return to its normal-bounds state for next time.
 */
function enterMenuBarOverlayMode(win: BrowserWindow): void {
  if (process.platform === "win32" || process.platform === "linux") {
    // Windows: the taskbar (Shell_TrayWnd) is itself topmost, so a plain
    // always-on-top overlay renders BELOW it — the real taskbar shows through
    // on top of the frozen screenshot (which already includes a taskbar →
    // "two taskbars"). Native fullscreen spans the whole monitor including the
    // taskbar, so the overlay covers it. (Verified working on Windows; the
    // earlier 0xC0000005 crash was an unrelated tray-right-click bug.)
    //
    // Linux is the same class of bug, and it was the whole Ubuntu report.
    // A non-fullscreen window does not own the screen under GNOME: mutter
    // MOVES a monitor-sized toplevel into the work area, below the top bar
    // and right of the dock (measured on mutter 46 with a 32px top / 67px
    // left strut: the window's pixels landed at 67,32 on both backends), and
    // chrome stacked above a window can cover it outright. Either way the
    // live top bar and dock sat next to the frozen snapshot's own copy of
    // them, which the user reported as a duplicated, offset desktop — and on
    // Ubuntu 24 the probe measured 32 foreign rows / 67 foreign columns over
    // the bare overlay against 0 / 0 in fullscreen. setFullScreen(true) owns
    // the whole output, measured pixel-exact on mutter and sway.
    //
    // Do not "verify" placement from main: on a native Wayland client (the
    // Electron 41 default on a Wayland session) getBounds(), getContentBounds()
    // and the renderer's screenX/Y all echo the request — they read 0,0 on
    // the window mutter had moved to 67,32. Only pixels tell.
    //
    // Under X11 (a GNOME Xorg session, or forced XWayland) mutter IGNORES the
    // fullscreen request from a non-resizable window, while Electron's
    // isFullScreen() still reports true. That is why createSelectorWindow
    // builds the Linux selector resizable.
    //
    // This branch used to `return` for every platform that is neither win32
    // nor darwin, which is why Linux never entered overlay mode at all.
    //
    // Note: setFullScreen(true) grows the window to the full display (taskbar
    // covered) but isFullScreen() stays false on Windows, and the
    // enter/leave-full-screen events don't reliably fire — so the post-capture
    // toast can't rely on a leave-full-screen event to re-raise itself. The
    // re-raise is driven from hideAllSelectors instead.
    //
    // Call unconditionally — do NOT guard on isFullScreen(): it's unreliable
    // here (stays false even after a successful setFullScreen(true)), so a
    // guard would either no-op when it shouldn't or, on the leave side, leave
    // the window stuck full-screen. setFullScreen(true) on an already-grown
    // window is a harmless no-op, and this stays correct if a future Electron
    // makes isFullScreen() accurate. leaveMenuBarOverlayMode mirrors this.
    win.setFullScreen(true);
    return;
  }
  if (process.platform !== "darwin") return;
  if (!win.isSimpleFullScreen()) {
    win.setSimpleFullScreen(true);
  }
  // Defensive re-anchor: setSimpleFullScreen(true) on Cocoa
  // sometimes leaves the window's content area at a size that
  // doesn't match the display's logical bounds — the renderer's
  // CSS coord space ends up scaled relative to display.bounds and
  // every rect we paint comes out 2× too large (or otherwise
  // mis-scaled). Force the content rect to display.bounds so the
  // renderer's pixel space is 1:1 with display logical points.
  // No-op when bounds already match.
  const display = screen.getDisplayMatching(win.getBounds());
  win.setContentBounds(display.bounds);
}

function leaveMenuBarOverlayMode(win: BrowserWindow): void {
  if (process.platform === "win32" || process.platform === "linux") {
    // Unconditional, NOT guarded on isFullScreen(): that getter stays false on
    // Windows even while the window is grown full-screen (see
    // enterMenuBarOverlayMode), so `if (win.isFullScreen())` would never fire
    // and the window would stay stuck at full-monitor size — the real taskbar
    // would never come back and the next capture's pre-warmed window would
    // start oversized. setFullScreen(false) on a non-fullscreen window is a
    // no-op, so calling it unconditionally is safe.
    win.setFullScreen(false);
    return;
  }
  if (process.platform !== "darwin") return;
  if (win.isSimpleFullScreen()) {
    win.setSimpleFullScreen(false);
  }
}

function createSelectorWindow(
  display: Display,
  reason: SelectorPrewarmReason = "startup"
): BrowserWindow {
  // Anchor to display.bounds. The selector enters simple-fullscreen
  // on show (covering the real menu bar) and paints its own copy of
  // the menu bar via the screen snapshot — so the user sees what
  // they expect AND we get a window-local coord space that matches
  // display logical px 1:1.
  const { bounds } = display;
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    // `type: 'panel'` — NSPanel + NSWindowStyleMaskNonactivatingPanel.
    // Same primitive used by createFloatOverWindow / createTrayWindow.
    // The selector's show()/focus() must NOT cause macOS to switch
    // Spaces. A regular NSWindow, even with the canJoinAllSpaces flag
    // (setVisibleOnAllWorkspaces below), can still trigger AppKit's
    // "find the Space this window belongs to and switch to it" path
    // when the owning app is brought frontmost via show()/focus() —
    // and that path is what Splashtop's separate Space exposes. The
    // non-activating panel skips the app-activation step entirely,
    // so AppKit never has a reason to swap Spaces on the user.
    //
    // (`focusable: true` below is still respected for NSPanel; the
    // float-over uses the same combination to receive clicks/keys
    // without activating the app.)
    //
    // macOS-only — Windows/Linux have no NSPanel; the frameless,
    // transparent, always-on-top window below covers the display, and
    // enterMenuBarOverlayMode takes it native-fullscreen there
    // (setSimpleFullScreen is the darwin-only arm).
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    title: SELECTOR_WINDOW_TITLE,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    // Resizable on Linux ONLY, because mutter refuses to fullscreen an X11
    // window that is not. A non-resizable window carries min == max size
    // hints, and mutter drops _NET_WM_STATE_FULLSCREEN for it unless those
    // equal the monitor — which they stop doing the moment mutter has
    // squeezed the bare window into the work area. Measured on mutter 46 as
    // an Xorg WM and under XWayland, with this constructor, 32px top / 67px
    // left struts, and enterMenuBarOverlayMode before show():
    //
    //   resizable: false  -> stays at 67,32 1853x1048 (isFullScreen() true!)
    //   resizable: true   -> 0,0 1920x1080, pixel-exact
    //
    // A native Wayland client goes fullscreen either way, so this only
    // matters on X11 — which is where the Wayland refusal notice sends
    // multi-display users. Nothing is lost: the window is frameless and
    // fullscreen while visible, so there is nothing to grab. Windows keeps
    // `false`; its fullscreen path is verified as is.
    resizable: process.platform === "linux",
    movable: false,
    minimizable: false,
    maximizable: false,
    // Windows and Linux both need native fullscreen (enterMenuBarOverlayMode)
    // to draw OVER shell chrome a plain always-on-top overlay cannot cover —
    // the Windows taskbar, and GNOME's top bar + dock. Both must therefore be
    // fullscreenable. macOS uses setSimpleFullScreen and keeps this false.
    fullscreenable: process.platform !== "darwin",
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: true,
    // With a selector on every display, the first click on a display
    // whose selector is not key must land as a press, not just make
    // that panel key. macOS-only option; ignored elsewhere.
    acceptFirstMouse: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // This window is intentionally hidden while it warms and between
      // captures. Keep Chromium from throttling the dedicated renderer:
      // otherwise a reused Windows selector can carry hidden-page scheduling
      // into the post-show two-rAF presentation barrier and add a background
      // scheduling bucket before the first interactive frame. The tradeoff is
      // that selector animations are not power-throttled while hidden; keep
      // recurring work off this renderer unless it is scoped to an active pick.
      backgroundThrottling: false,
      // The renderer needs the display id baked in so it can post the
      // right value back to main on commit. Pass via a query string.
      additionalArguments: [`--display-id=${display.id}`]
    }
  });
  window.setTitle(SELECTOR_WINDOW_TITLE);
  const selectorSenderId = window.webContents.id;
  if (linuxSessionType() === "wayland") {
    // Leave local key delivery to the renderer. Main still needs to
    // detect a dead renderer when the user tries to leave the selector.
    window.webContents.on("before-input-event", (_event, input) => {
      if (input.type === "keyDown" && input.key === "Escape" && !input.isAutoRepeat &&
          selectorShortcutWindow === window && !selectorShortcutsSuspended) {
        probeSessionAfterEscape();
      }
    });
  }
  window.on("closed", () => {
    finishPendingPresentation(
      "destroy",
      "selector_window_closed_before_visible_ack",
      selectorSenderId
    );
    abortActiveSelector(selectorSenderId, "selector_window_closed");
  });
  // A renderer that is gone or navigated away from the selector never
  // serves another capture: the next hide or capture replaces its window.
  const retireRenderer = (): void => {
    if (selectorWindows.get(display.id) === window) {
      selectorDisplaysWithDeadRenderer.add(display.id);
    } else if (standbySelectorWindows.get(display.id) === window) {
      destroyStandbySelectorForDisplay(display.id);
    }
  };
  window.webContents.on("render-process-gone", () => {
    retireRenderer();
    abortActiveSelector(selectorSenderId, "selector_renderer_gone");
  });
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame && loadedSelectorWindows.has(window)) {
        retireRenderer();
        abortActiveSelector(selectorSenderId, "selector_renderer_navigated");
      }
    }
  );

  // Highest-of-windows ordering — clears menu bar / other overlays.
  window.setAlwaysOnTop(true, "screen-saver");
  // visibleOnAllWorkspaces + visibleOnFullScreen — the selector must
  // appear on the user's CURRENT Space, regardless of which Space the
  // pre-warmed window was originally constructed on. Without this,
  // running PwrSnap alongside an app that holds its own Space (notably
  // Splashtop, the remote-desktop client) causes macOS to swap Spaces
  // to wherever the selector window was last associated on show —
  // the bug reported as "workspace shift on capture with Splashtop."
  // Paired with `type: 'panel'` above: the panel keeps show()/focus()
  // from activating the app, and canJoinAllSpaces (set here) keeps
  // the panel from being pinned to any single Space.
  // Spaces are macOS-only; on Windows/Linux this call is unnecessary (and
  // the visibleOnFullScreen option is a macOS concept).
  if (process.platform === "darwin") {
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  const loadStartedAt = Date.now();
  selectorPrewarmTimings.set(display.id, {
    reason,
    startedAt: loadStartedAt,
    loadedAt: null
  });
  log.info("pre-warming capture selector", {
    displayId: display.id,
    reason,
    bounds
  });

  const target = rendererTarget(display.id);
  const load =
    target.kind === "url"
      ? window.loadURL(target.url)
      : window.loadFile(target.path, { hash: target.hash });
  selectorWindowLoads.set(
    window,
    load.then(
      () => {
        log.info("region selector renderer loaded", {
          displayId: display.id,
          reason,
          durationMs: Date.now() - loadStartedAt
        });
        const timing = selectorPrewarmTimings.get(display.id);
        if (timing !== undefined && timing.startedAt === loadStartedAt) {
          timing.loadedAt = Date.now();
        }
        loadedSelectorWindows.add(window);
        return true;
      },
      (err: unknown) => {
        if (!window.isDestroyed()) {
          log.warn("region selector renderer failed to load", {
            displayId: display.id,
            message: err instanceof Error ? err.message : String(err)
          });
        }
        return false;
      }
    )
  );
  return window;
}

function scheduleStandbySelectorWarm(display: Display, invocation: SelectorInvocation): void {
  if (process.platform !== "darwin") return;
  const existing = standbySelectorWindows.get(display.id);
  if (existing !== undefined && !existing.isDestroyed()) return;
  if (standbyWarmScheduled.has(display.id)) return;
  standbyWarmScheduled.add(display.id);
  log.info("pre-warming next capture selector scheduled", {
    displayId: display.id
  });
  const lifetime = selectorLifetime;
  setTimeout(() => {
    if (lifetime !== selectorLifetime) return;
    standbyWarmScheduled.delete(display.id);
    if (activeInvocation !== invocation) return;
    warmStandbySelectorForDisplay(display);
  }, 0);
}

function warmStandbySelectorForDisplay(display: Display): void {
  if (process.platform !== "darwin") return;
  const existing = standbySelectorWindows.get(display.id);
  if (existing !== undefined) {
    if (!existing.isDestroyed()) return;
    standbySelectorWindows.delete(display.id);
  }
  const win = createSelectorWindow(display, "standby");
  standbySelectorWindows.set(display.id, win);
}

function selectorPrewarmAgePayload(displayId?: number): {
  sinceLastPrewarmStartedMs?: number;
  sinceLastPrewarmLoadedMs?: number;
  lastPrewarmReason?: SelectorPrewarmReason;
  lastPrewarmDisplayId?: number;
} {
  const now = Date.now();
  let selectedDisplayId: number | undefined = displayId;
  let selected: SelectorPrewarmTiming | undefined =
    displayId === undefined ? undefined : selectorPrewarmTimings.get(displayId);
  if (selected === undefined) {
    for (const [candidateDisplayId, timing] of selectorPrewarmTimings) {
      if (selected === undefined || timing.startedAt > selected.startedAt) {
        selectedDisplayId = candidateDisplayId;
        selected = timing;
      }
    }
  }
  if (selected === undefined) return {};
  const payload: {
    sinceLastPrewarmStartedMs: number;
    sinceLastPrewarmLoadedMs?: number;
    lastPrewarmReason: SelectorPrewarmReason;
    lastPrewarmDisplayId?: number;
  } = {
    lastPrewarmReason: selected.reason,
    sinceLastPrewarmStartedMs: now - selected.startedAt
  };
  if (selectedDisplayId !== undefined) {
    payload.lastPrewarmDisplayId = selectedDisplayId;
  }
  if (selected.loadedAt !== null) {
    payload.sinceLastPrewarmLoadedMs = now - selected.loadedAt;
  }
  return payload;
}

async function waitForSelectorWindowLoad(
  displayId: number,
  win: BrowserWindow
): Promise<boolean> {
  const load = selectorWindowLoads.get(win);
  if (load === undefined) {
    return !win.isDestroyed() && selectorWindows.get(displayId) === win;
  }
  const loaded = await load;
  return loaded && !win.isDestroyed() && selectorWindows.get(displayId) === win;
}

function rebuildSelectorForDisplay(displayId: number): void {
  selectorDisplaysWithDeadRenderer.delete(displayId);
  destroyStandbySelectorForDisplay(displayId);
  const existing = selectorWindows.get(displayId);
  if (existing !== undefined && !existing.isDestroyed()) {
    existing.destroy();
  }
  selectorWindows.delete(displayId);
  const display = screen.getAllDisplays().find((d) => d.id === displayId);
  if (display === undefined) return;
  const win = createSelectorWindow(display, "rebuild");
  selectorWindows.set(displayId, win);
}

function swapFreshSelectorForDisplay(displayId: number, staleWindow: BrowserWindow): void {
  selectorDisplaysNeedingFreshPanel.delete(displayId);
  selectorDisplaysWithDeadRenderer.delete(displayId);
  const standby = standbySelectorWindows.get(displayId);
  standbySelectorWindows.delete(displayId);
  selectorWindows.delete(displayId);
  if (!staleWindow.isDestroyed()) {
    staleWindow.destroy();
  }
  if (standby !== undefined && !standby.isDestroyed()) {
    selectorWindows.set(displayId, standby);
    return;
  }
  const display = screen.getAllDisplays().find((d) => d.id === displayId);
  if (display === undefined) return;
  const win = createSelectorWindow(display, "swap-fallback");
  selectorWindows.set(displayId, win);
}

function destroyStandbySelectorForDisplay(displayId: number): void {
  standbyWarmScheduled.delete(displayId);
  const standby = standbySelectorWindows.get(displayId);
  if (standby !== undefined && !standby.isDestroyed()) {
    standby.destroy();
  }
  standbySelectorWindows.delete(displayId);
}

/**
 * Update the selector window's bounds in place to match a display's
 * current bounds. Preferred over rebuild when the display still exists
 * — preserves the loaded renderer + the show/hide state, and dodges
 * the destroy-during-show race that hits us when simple-fullscreen
 * fires `display-metrics-changed` mid-overlay.
 */
function resizeSelectorToDisplay(display: Display): void {
  const win = selectorWindows.get(display.id);
  if (win === undefined || win.isDestroyed()) {
    // Display exists but we don't have a selector for it — fall back
    // to creating one. Cheaper than rebuild because there's no
    // window to destroy.
    rebuildSelectorForDisplay(display.id);
    return;
  }
  // Mirror the createSelectorWindow choice: anchor to display.bounds.
  const { bounds } = display;
  const current = win.getBounds();
  if (
    current.x === bounds.x &&
    current.y === bounds.y &&
    current.width === bounds.width &&
    current.height === bounds.height
  ) {
    return; // already matches — nothing to do
  }
  win.setBounds(bounds);
  const standby = standbySelectorWindows.get(display.id);
  if (standby !== undefined && !standby.isDestroyed()) {
    standby.setBounds(bounds);
  }
}

type RendererTarget = { kind: "url"; url: string } | { kind: "file"; path: string; hash: string };

function rendererTarget(displayId: number): RendererTarget {
  const hash = `stage=region&displayId=${displayId}`;
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL !== undefined) {
    return {
      kind: "url",
      url: `${process.env.ELECTRON_RENDERER_URL}#${hash}`
    };
  }
  return {
    kind: "file",
    path: join(__dirname, "../renderer/index.html"),
    hash
  };
}

function isSelectorPayload(value: unknown): value is {
  ok: true;
  rect: { x: number; y: number; w: number; h: number };
  displayId: number;
  snappedWindowId?: number;
  fullWindow?: boolean;
  captureCursor?: boolean;
  sources?: RecordingCapabilities;
  burst?: BurstOptions;
  action?: SelectorTerminalAction;
  extents?: { x: number; y: number; w: number; h: number }[];
  extentIds?: number[];
  outputMode?: SelectorOutputMode;
  mergePeers?: boolean;
} {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.ok !== true) return false;
  const rect = v.rect as Record<string, unknown> | undefined;
  if (rect === undefined) return false;
  if (
    typeof rect.x !== "number" ||
    typeof rect.y !== "number" ||
    typeof rect.w !== "number" ||
    typeof rect.h !== "number" ||
    typeof v.displayId !== "number"
  ) {
    return false;
  }
  // snappedWindowId is optional but must be a number if present.
  if (v.snappedWindowId !== undefined && typeof v.snappedWindowId !== "number") {
    return false;
  }
  if (v.fullWindow !== undefined && typeof v.fullWindow !== "boolean") {
    return false;
  }
  if (v.captureCursor !== undefined && typeof v.captureCursor !== "boolean") {
    return false;
  }
  if (v.sources !== undefined) {
    // Both booleans or nothing. A half-filled object would be read as
    // "the user answered" while silently defaulting one source to
    // `undefined`, which `recording:start` would then treat as off —
    // the exact class of quiet lie the chips exist to remove.
    const sources = v.sources as Record<string, unknown> | null;
    if (sources === null || typeof sources !== "object") return false;
    if (typeof sources.microphone !== "boolean") return false;
    if (typeof sources.systemAudio !== "boolean") return false;
    if (sources.camera !== undefined && !RecordingCameraSchema.safeParse(sources.camera).success) return false;
    if (
      sources.microphoneDevice !== undefined &&
      (sources.microphone !== true || !RecordingMicrophoneSchema.safeParse(sources.microphoneDevice).success)
    ) {
      return false;
    }
  }
  if (v.action !== undefined && !isSelectorTerminalAction(v.action)) {
    return false;
  }
  if (v.burst !== undefined) {
    // Listed choices only, both or nothing — the same rule as `sources`.
    const burst = v.burst as Record<string, unknown> | null;
    if (burst === null || typeof burst !== "object") return false;
    if (!isBurstFps(burst.fps) || !isBurstLimitSeconds(burst.limitSeconds)) return false;
  }
  if (v.extents !== undefined) {
    if (!Array.isArray(v.extents)) return false;
    if (v.extents.length > MAX_SELECTOR_EXTENTS) return false;
    // Indexed, not `every`: `every` SKIPS array holes, so a sparse
    // `extents` would validate and then hand `undefined` to the crop.
    for (let i = 0; i < v.extents.length; i += 1) {
      if (!isExtentRect(v.extents[i])) return false;
    }
  }
  if (v.outputMode !== undefined && !isSelectorOutputMode(v.outputMode)) {
    return false;
  }
  if (v.mergePeers !== undefined && typeof v.mergePeers !== "boolean") return false;
  if (v.extentIds !== undefined) {
    // One id per extent, or the merge cannot tell which local pick is
    // which window.
    if (!Array.isArray(v.extentIds) || !Array.isArray(v.extents)) return false;
    if (v.extentIds.length !== v.extents.length) return false;
    for (let i = 0; i < v.extentIds.length; i += 1) {
      const id: unknown = v.extentIds[i];
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return false;
    }
  }
  if (v.mergePeers === true && v.extents !== undefined && v.extentIds === undefined) {
    return false;
  }
  return true;
}

/**
 * Electron's macOS updater closes a snapshot of the window list before
 * app.before-quit. Closing the Library can change display metrics, and a
 * replacement selector created then would keep the window list nonempty.
 */
export function pauseRegionSelectorForUpdateClose(): () => void {
  const wasWarmed = displayListenersAttached;
  pausedForUpdateClose = true;
  disposeRegionSelector();
  const lifetime = selectorLifetime;
  return () => {
    pausedForUpdateClose = false;
    if (wasWarmed && selectorLifetime === lifetime) preWarmRegionSelector();
  };
}

export function disposeRegionSelector(): void {
  selectorLifetime += 1;
  finishPendingPresentation("destroy", "selector_disposed_before_visible_ack");
  const invocation = activeInvocation;
  if (invocation !== null) {
    settleSelector(invocation, { ok: false, reason: "destroyed" });
    if (invocation.snapshot !== null) {
      void releaseSnapshot(invocation.snapshot.id);
      invocation.snapshot = null;
    }
    releaseSecondarySurfaces(invocation);
  }
  activeInvocation = null;
  selectorLiveness.clear();
  activeSelectorSenderId = null;
  snapshotPaintObservation = null;
  uninstallSelectorGlobalShortcuts();
  // A disposed selector must stay disposed. The quit teardown disposes it,
  // and closing the Library then changes display metrics; a listener left
  // attached rebuilt a hidden selector window mid-quit, which Electron
  // waited on forever, and Electron then ignored every later quit.
  detachDisplayListeners();
  for (const win of selectorWindows.values()) {
    if (!win.isDestroyed()) win.destroy();
  }
  selectorWindows.clear();
  for (const win of standbySelectorWindows.values()) {
    if (!win.isDestroyed()) win.destroy();
  }
  standbySelectorWindows.clear();
  standbyWarmScheduled.clear();
  selectorDisplaysNeedingFreshPanel.clear();
  selectorDisplaysWithDeadRenderer.clear();
  if (resultListenerAttached) {
    ipcMain.removeAllListeners(SELECTOR_LIVENESS_PONG_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_DIAGNOSTICS_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_RESULT_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_PAINTED_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_PRESENTED_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_PICKS_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_FOCUS_CHANNEL);
    ipcMain.removeAllListeners(SELECTOR_CHOOSER_RELEASED_CHANNEL);
    ipcMain.removeHandler(SELECTOR_SNAPSHOT_READ_CHANNEL);
    resultListenerAttached = false;
  }
}

function detachDisplayListeners(): void {
  if (!displayListenersAttached) return;
  if (onDisplayMetricsChanged !== null) {
    screen.removeListener("display-metrics-changed", onDisplayMetricsChanged);
  }
  if (onDisplaySetChanged !== null) {
    screen.removeListener("display-added", onDisplaySetChanged);
    screen.removeListener("display-removed", onDisplaySetChanged);
  }
  onDisplayMetricsChanged = null;
  onDisplaySetChanged = null;
  displayListenersAttached = false;
}

export const REGION_SELECTOR_RESULT_CHANNEL = SELECTOR_RESULT_CHANNEL;
export const REGION_SELECTOR_WINDOW_LIST_CHANNEL = SELECTOR_WINDOW_LIST_CHANNEL;
export const REGION_SELECTOR_KEY_CHANNEL = SELECTOR_KEY_CHANNEL;
export const REGION_SELECTOR_MODE_CHANNEL = SELECTOR_MODE_CHANNEL;
export const REGION_SELECTOR_SNAPSHOT_READ_CHANNEL = SELECTOR_SNAPSHOT_READ_CHANNEL;
