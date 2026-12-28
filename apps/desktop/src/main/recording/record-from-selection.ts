// The post-commit half of an interactive recording: everything between
// "the user committed a selection" and "the recorder is running".
//
// Extracted from index.ts's `runInteractiveRecord` when the Snap-vs-
// Record chooser (issue #75) gave the flow a SECOND entrance. Quick
// Capture's Record must reuse the selection the user already made —
// re-opening a picker to ask the same question again would be absurd —
// so the dedicated Video Capture hotkey and the chooser now share
// exactly this continuation and differ only in how they got a
// `SelectorResult`.
//
// The module owns selector teardown and snapshot release. Both entry
// points hand ownership over at the call and must not release the
// snapshot themselves.

import { app, dialog, type BrowserWindow } from "electron";
import { RECORDING_MEDIA_DEFAULTS } from "@pwrsnap/shared";
import type { RecordingOutput, RecordingState, RecordingSubject, Settings } from "@pwrsnap/shared";
import { bus } from "../command-bus";
import { releaseFloatOverDock, setFloatOverState } from "../float-over";
import { releaseFocusSinkKey } from "../focus-sink";
import { getMainLogger } from "../log";
import { appWindowsMatchingSnapshot } from "../capture/rect-overlap";
import {
  hideSelector,
  type SelectorResult,
} from "../capture/region-selector";
import { releaseSnapshot } from "../capture/screen-snapshot";
import {
  findWindowById,
  resolveRecordingFocusReturnPid,
  resolveSelectionSourceApp,
  selectOurWindowsToRaise,
} from "../capture/source-app";
import { activateApp, selfPidSet } from "../capture/window-list";
import {
  findMainLibraryWindow,
  reclaimDockIconIfLibraryAlive,
  scheduleDockReclaim,
} from "../window";
import { setLeadInRaisedWindows } from "./recording-controller";
import { getRecordingState } from "./recording-state";
import { attachTrustedRecordingWindowIdentity } from "./recording-service";

/** A selector result the user actually committed. */
export type CommittedSelection = Extract<SelectorResult, { ok: true }>;

/** The slice of Settings a recording handoff needs. Narrower than
 *  `Settings["recording"]` so a caller whose settings read failed can
 *  supply a fallback without inventing seven unrelated fields. */
export type RecordingDefaults = Pick<
  Settings["recording"],
  "includeSystemAudio" | "includeMicrophone" | "videoCaptureCursor"
>;

/** Used only when the settings read failed outright — which is
 *  reachable: `ensureServices()` calls `app.getPath("userData")` before
 *  `read()` is even entered.
 *
 *  This IS `defaultSettings().recording`'s source, not a copy of it —
 *  both read `RECORDING_MEDIA_DEFAULTS` from shared. The hand-written
 *  copy that used to live here claimed to "mirror defaultSettings()"
 *  and nothing made that true; the one test that named this constant
 *  asserted a mocked module against the same literal the mock
 *  installed, so flipping the real `includeMicrophone` to `true` —
 *  silently hot-miking a user whose settings file hiccuped — passed
 *  9/9. Shared is the right home because the settings service imports
 *  `@pwrdrvr/agent-transport`, which has no business in the import
 *  graph of a capture. */
export const FALLBACK_RECORDING_DEFAULTS: RecordingDefaults = RECORDING_MEDIA_DEFAULTS;

/**
 * Order the given PwrSnap windows (front-to-back z-order) to the front
 * and focus the frontmost one.
 *
 * Shared by the commit-time raise and the lead-in re-raise so the two
 * cannot drift. Skips windows destroyed since the caller collected
 * them: the commit path awaits a native helper between computing the
 * overlap and getting here, and the lead-in path runs from a timer.
 * Raising back-to-front preserves relative z-order so the frontmost
 * window (`live[0]`) stays on top and receives focus.
 */
function orderFrontAndFocus(windows: BrowserWindow[]): void {
  const live = windows.filter((win) => !win.isDestroyed());
  if (live.length === 0) return;
  for (let i = live.length - 1; i >= 0; i -= 1) {
    const win = live[i]!;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.moveTop();
  }
  live[0]!.focus();
}

/**
 * Delays, in ms after the commit-time raise, at which we re-check that
 * the recorded window still holds focus. Spread across the demotion
 * window rather than aimed at it — the same shape and the same reason
 * as `scheduleDockReclaim`'s spread, which this one rides alongside.
 *
 * Deliberately ends at 1s of a ~3s countdown. An attempt that acts runs
 * a native helper with a 1.5s timeout, and the activation happens
 * INSIDE that helper, where nothing can call it back. Stopping at 1s
 * keeps even a stalled helper's activation (≤2.5s) ahead of `starting`
 * (~3.1s) and the take going live after it. The one demotion measured
 * lands at +125ms. Covering a later one means cutting the helper
 * timeout in step — appending delays trades the bound away.
 */
const LEAD_IN_RERAISE_DELAYS_MS = [120, 300, 600, 1000] as const;

/** Phases during which re-raising our own window is still the user's
 *  intent. Deliberately excludes `recording` — see the doc below. */
const LEAD_IN_PHASES: ReadonlySet<RecordingState["phase"]> = new Set([
  "preflight",
  "countdown",
  "starting",
]);

/**
 * Bumped on every committed selection. A lead-in re-raise belongs to
 * the take that scheduled it: without this, a case-one take cancelled
 * inside the first second, followed by a quick case-two commit, would
 * let a leftover timer see `countdown` and activate PwrSnap over the
 * window the user just picked.
 */
let selectionGeneration = 0;

/**
 * Keep the recorded PwrSnap window frontmost for the WHOLE lead-in, not
 * just the instant the user committed.
 *
 * `scheduleDockReclaim` (unconditional, from `tearDown` below) already
 * catches the AppKit Accessory demotion that follows selector teardown
 * and re-asserts Regular activation policy. It brings the Dock tile
 * back and stops there — policy, activation and z-order are three
 * different things, and the reclaim restores only the first. Measured
 * on a take that recorded the Library, times relative to the
 * commit-time raise at t=0:
 *
 *   t+94ms    Dock tile already stripped; a PwrSnap window is still key
 *   t+125ms   the reclaim fires and finds nothing of ours key; it
 *             re-asserts Regular policy and the tile comes back.
 *             Activation does not.
 *   t+1.1s …  every lead-in tick reports the right overlap set and
 *   t+3.1s    `moveTop()`s it, with no visible effect
 *
 * That last line is the trap. macOS orders an INACTIVE app's window
 * only among that app's OWN windows, so the recording-controller's
 * per-tick `moveTop()` loop runs, looks healthy in the log, and cannot
 * lift the Library back above the other app. The user watches their
 * PwrSnap window dive under during the countdown and get recorded that
 * way, and the only fix available to them is to click it themselves
 * before the countdown ends.
 *
 * So: re-check across the demotion window, and re-activate only if the
 * recorded window lost focus. Scoped four ways, each load-bearing and
 * each pinned by a test:
 *
 *   • **macOS only.** The demotion is AppKit's. On Windows and Linux
 *     `activateApp` is a no-op, so all that would be left is
 *     repeatedly `focus()`ing the Library over whatever the user
 *     clicked during the countdown.
 *   • **Only the raise branch, and only its own take.** Case two — the
 *     user snapped to ANOTHER app's window — must never pull PwrSnap
 *     forward, and the recording-controller's tick cannot make that
 *     distinction: it only knows the rect overlaps one of our windows,
 *     which is true in BOTH cases (Library sitting partially behind
 *     the window the user picked). The three-case decision exists
 *     here, so the recovery does too, and each timer carries the
 *     `selectionGeneration` of the take that scheduled it.
 *   • **Lead-in phases only, checked on both sides of the helper.**
 *     Once the take is live the HUD is the only surface allowed to
 *     move, and activating PwrSnap mid-take records the user's app
 *     losing focus — see AGENTS.md "Mid-take UI". The helper can take
 *     up to its timeout, so a cancel or a take going live while it runs
 *     is caught by the second check before anything is ordered front.
 *   • **Only when none of the windows we raised holds key.** NOT
 *     `getFocusedWindow() !== null`: the focus-sink is a focusable
 *     non-activating panel and can be key while PwrSnap is INACTIVE —
 *     exactly the state this recovers from. Asking whether the recorded
 *     window itself is key answers the question we actually care about,
 *     and the common case (it still is) spawns no helper at all.
 */
function scheduleLeadInReraise(
  overlapping: BrowserWindow[],
  generation: number,
): () => void {
  if (process.platform !== "darwin") return () => undefined;
  const log = getMainLogger("pwrsnap:shortcut");
  let cancelled = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const stillWanted = (): boolean =>
    !cancelled &&
    generation === selectionGeneration &&
    LEAD_IN_PHASES.has(getRecordingState().phase);
  for (const delayMs of LEAD_IN_RERAISE_DELAYS_MS) {
    const timer = setTimeout(() => {
      if (!stillWanted()) return;
      // Re-filter rather than trusting the captured array: a window can
      // be closed or hidden during the countdown. Do NOT recompute the
      // overlap instead — see pickFocusTargetForRecording's invariant.
      const live = overlapping.filter((win) => !win.isDestroyed() && win.isVisible());
      if (live.length === 0) return;
      if (live.some((win) => win.isFocused())) return;
      log.debug("video-record re-raising after lead-in demotion", {
        delayMs,
        phase: getRecordingState().phase,
        count: live.length,
      });
      // Same order as the commit-time raise. `reclaimDockIconIfLibraryAlive`
      // starts an async `dock.show()` it does not hand back, so this is
      // "policy requested first", not "policy landed first" — identical
      // to the commit path, and by the time these timers fire the Dock
      // reclaim spread has normally already restored it.
      reclaimDockIconIfLibraryAlive();
      void activateApp(process.pid)
        .then(() => {
          if (!stillWanted()) return;
          const stillLive = live.filter((win) => !win.isDestroyed() && win.isVisible());
          if (stillLive.length === 0) return;
          orderFrontAndFocus(stillLive);
        })
        .catch((cause: unknown) => {
          log.debug("video-record lead-in re-raise activateApp failed", {
            delayMs,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        });
    }, delayMs);
    timers.push(timer);
  }
  return () => {
    cancelled = true;
    for (const timer of timers) clearTimeout(timer);
    timers.length = 0;
  };
}

function isSessionActiveForFocusReturn(sessionId: string): boolean {
  const current = getRecordingState();
  if (!("sessionId" in current) || current.sessionId !== sessionId) return false;
  return (
    current.phase === "preflight" ||
    current.phase === "countdown" ||
    current.phase === "starting" ||
    current.phase === "recording"
  );
}

/**
 * Tear the selector down and start recording what was committed.
 *
 * `recording` is the caller's already-read `settings.recording` slice —
 * both entry points read settings BEFORE opening the picker (to seed
 * the cursor toggle), so re-reading here would be a second uncached
 * disk parse for nothing.
 */
export async function startRecordingFromSelection(
  selection: CommittedSelection,
  recording: RecordingDefaults,
  /** `burst`: stills, not a video — no countdown (the point is to catch
   *  something already happening), no audio, no camera. */
  output: RecordingOutput = "video",
): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  const { screenSnapshotId, previousAppPid } = selection;
  // Retire any lead-in re-raise or in-flight commit still pending from a
  // previous take. Every await below checks `isCurrentGeneration()` before
  // touching window focus, controller lead-in state, recording:start, or
  // the float-over dock hold.
  const generation = ++selectionGeneration;
  const isCurrentGeneration = (): boolean => generation === selectionGeneration;
  let previousLeadInWindows: BrowserWindow[] = [];
  let leadInSet = false;
  let recordingStarted = false;
  let cancelLeadInReraise: (() => void) | null = null;
  // Teardown is unconditional. With two entry points — one of them
  // fire-and-forget — a throw anywhere below must not be able to strand
  // a screen-saver-level overlay on top of the user's desktop with no
  // way back. Both calls are idempotent.
  let tornDown = false;
  const tearDown = (): void => {
    if (tornDown) return;
    tornDown = true;
    hideSelector(selection.selectorInvocationId);
    void releaseSnapshot(screenSnapshotId);
    // A recording never spans displays (main drops Record from any
    // commit that does), but ownership of every snapshot transfers with
    // the selection, so release them all.
    for (const extra of selection.extraSnapshots ?? []) {
      void releaseSnapshot(extra.screenSnapshotId);
    }
    // Unconditional, matching the snap path's `tearDownSelector`. The
    // two reclaims further down are both branch-local: one needs
    // overlapping windows, the other a previous app to fall back to —
    // so a recording framed away from every PwrSnap window while
    // PwrSnap itself was frontmost (`previousAppPid === null`) reached
    // neither, and nothing re-asserted the Dock icon after AppKit's
    // async Accessory demotion. Guarded internally, so it no-ops once
    // the Dock is back and the later calls stay harmless.
    scheduleDockReclaim();
  };
  try {
    // Park the idle float-over BEFORE the selector comes down.
    //
    // `pickRegion` pre-shows an empty toast UNDERNEATH the selector so a
    // still capture's reveal is instant. A recording never populates it,
    // so without this the selector hide UNCOVERS an empty, hit-testable
    // popover at floating level — which then sits there through the
    // countdown and gets composited into the recording whenever the
    // picked region reaches the bottom-right of the display. The snap
    // path has always parked it on cancel; the record path parked it
    // nowhere.
    //
    // `holdDock`: this cancel ends the selector session, which would
    // otherwise bring the screen-edge dock back — into the countdown and
    // the first frames. The take's own end restores it (float-over.ts
    // watches the recording state); `finally` covers a take that never
    // started.
    setFloatOverState({ kind: "cancel", holdDock: true });
    // Compositor flush — the park must reach the window server before we
    // lower the selector, or there is a one-frame window where the toast
    // is visible. Same 50 ms the cancel paths use.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // CRITICAL: the selector is at screen-saver level and would
    // otherwise be in the captured pixels for the entire countdown +
    // first frames of the recording. Drop it BEFORE `recording:start`
    // (which awaits the 3s countdown before the recorder spawns) so
    // the captured pixels are the user's actual workspace, not our
    // orange selector frame. The countdown HUD lives in its own
    // floating panel at top-center; the in-area overlay (when added)
    // is also outside the selector's lifecycle.
    tearDown();
    if (!isCurrentGeneration()) return;

    // Focus / z-order policy. Only raise PwrSnap windows that were
    // ACTUALLY on-screen on the active Space in `cachedSnapshot` and
    // unoccluded in the selection:
    //
    //   • Snap to one of OUR on-screen windows → raise ONLY that window.
    //   • Free-region / whole-display selection where our on-screen
    //     window(s) sit ahead of any other app intersecting `rect` →
    //     raise ONLY those on-screen windows.
    //   • Snap to ANOTHER app's window, free-region over another app's
    //     window, empty Space, or full-screen Space of another app (e.g.
    //     Dormer) → leave our windows alone. Matching `BrowserWindow`s
    //     without proving active-Space membership via `cachedSnapshot`
    //     would pick up Library/Review windows living on Desktop 1 and
    //     force macOS to Space-switch back to Desktop 1 at capture start.
    const cachedSnapshot = selection.windowListSnapshot;
    const selectedWindow = selection.snappedWindowId === undefined
      ? null
      : findWindowById(cachedSnapshot, selection.snappedWindowId);
    const trustedWindowIdentity = selectedWindow === null
      ? null
      : { windowId: selectedWindow.windowId, pid: selectedWindow.pid };
    const ourPids = selfPidSet();
    const qualifyingOurWindows = selectOurWindowsToRaise(
      selection.rect,
      selection.snappedWindowId,
      cachedSnapshot,
      ourPids,
    );
    // `SelectorResult.rect` is GLOBAL, so this must be the global
    // entry point — its display-local sibling would add the display
    // origin a second time and match nothing off the primary display.
    // That double-add shipped here once; see the coordinate-space
    // note at the head of capture/rect-overlap.ts.
    const overlapping = appWindowsMatchingSnapshot(
      selection.rect,
      qualifyingOurWindows,
    );
    const focusReturnPid =
      overlapping.length > 0
        ? null
        : resolveRecordingFocusReturnPid(
            selection.rect,
            selection.snappedWindowId,
            cachedSnapshot,
            previousAppPid,
            ourPids,
          );
    // Debug-only — useful when triaging "Library hid / dove under"
    // reports. Turn on with `electron-log` debug; default level keeps
    // this out of the dev terminal on every video recording.
    log.debug("video-record post-commit focus policy", {
      snappedWindowId: selection.snappedWindowId ?? null,
      previousAppPid,
      focusReturnPid,
      shouldRaise: qualifyingOurWindows.length > 0,
      overlappingCount: overlapping.length,
      overlappingTitles: overlapping.map((w) => w.getTitle()),
      dockVisibleBefore: app.dock?.isVisible() ?? null,
      libraryAlive: findMainLibraryWindow() !== null,
    });
    if (overlapping.length > 0) {
      // Two-step "really bring PwrSnap forward" because Electron's
      // app.focus() + window.focus() are unreliable when the app's
      // activation policy has drifted to Accessory (NSUIElement) — a
      // previous activateApp() side-effect.
      //
      //   1. `reclaimDockIconIfLibraryAlive()` → calls
      //      `app.dock.show()` which forcibly re-asserts Regular
      //      activation policy. Without this the next focus() is a
      //      no-op while Accessory.
      //   2. `activateApp(process.pid)` → goes through the same native
      //      NSRunningApplication.activate helper we use to bring
      //      OTHER apps forward, but pointed at our own pid. This
      //      bypasses Electron entirely and uses the macOS API
      //      directly. More reliable than `app.focus({ steal: true })`
      //      which has had spotty behavior with our floating panels
      //      (focus-sink + HUD) in the window list.
      reclaimDockIconIfLibraryAlive();
      await activateApp(process.pid);
      if (!isCurrentGeneration()) return;
      orderFrontAndFocus(overlapping);
      log.debug("video-record raised our windows", {
        ownPid: process.pid,
        dockVisibleAfter: app.dock?.isVisible() ?? null,
      });
      // The raise above only holds for ~100ms — AppKit's Accessory
      // demotion lands after it and takes our activation with it, and
      // the Dock reclaim that catches the demotion does not give
      // activation back. Nothing after this point re-raises us, so the
      // rest of the countdown records whatever ended up on top.
      cancelLeadInReraise = scheduleLeadInReraise(overlapping, generation);
    } else if (focusReturnPid !== null) {
      // Return active + key focus to the active-Space target app so
      // full-screen windows (e.g. Dormer) accept scrolling/input right
      // away without requiring a click. `focusReturnPid` is verified
      // against `cachedSnapshot` (active Space only), so activating it
      // never switches Spaces. Release the focus-sink key AFTER
      // activating the target app so blurring it can never cascade to
      // our Library window, then schedule Dock reclaim for any async
      // Accessory demotion.
      await activateApp(focusReturnPid);
      if (!isCurrentGeneration()) return;
      releaseFocusSinkKey();
      scheduleDockReclaim();
      log.debug("video-record restored target app focus", {
        focusReturnPid,
        previousAppPid,
      });
    } else if (previousAppPid !== null) {
      scheduleDockReclaim();
      log.debug("video-record left previous app frontmost", { previousAppPid });
    }
    previousLeadInWindows = setLeadInRaisedWindows(overlapping) ?? [];
    leadInSet = true;
    // The selector's source chips are the authority when they were
    // shown: settings SEED them per show, the user decides for this
    // take, and nothing writes back. Falling back to the persisted
    // defaults covers the two cases where no chips were rendered — a
    // settings read that failed before the picker opened, and any
    // caller that never passed `sourcesDefault`.
    const isBurst = output === "burst";
    const capabilities = isBurst
      ? { systemAudio: false, microphone: false }
      : selection.sources ?? {
          systemAudio: recording.includeSystemAudio,
          microphone: recording.includeMicrophone,
        };
    // Source-app attribution mirrors the image-capture path
    // (capture-handlers.ts) via the shared `resolveSelectionSourceApp`
    // helper: snap-target id first, rect-center hit test as fallback,
    // null if neither resolves. This runs whether the user held ⇧ at
    // commit time or just clicked — both shapes attribute the same app
    // for the same selection. We also reuse the cached window-list
    // snapshot rather than re-running `listWindows()`, so the lookup
    // matches the list the user actually picked against (no drift if
    // a window moved/closed in the ~50ms between hideSelector + here).
    const sourceApp = resolveSelectionSourceApp(
      selection.rect,
      selection.snappedWindowId,
      cachedSnapshot,
    );
    // A snapshot windowId in the selection means the user pointed at a
    // specific window (with or without ⇧). Persist that as a `window`
    // subject so the Library row shows the source app even when the
    // user didn't opt into the full-window capture path. Region kind
    // is reserved for free-hand drags where no window was snapped.
    let subject: RecordingSubject;
    if (selection.snappedWindowId !== undefined) {
      subject = {
        kind: "window",
        windowId: selection.snappedWindowId,
        rect: selection.rect,
        displayId: selection.displayId,
        appName: sourceApp?.appName ?? null,
        appBundleId: sourceApp?.bundleId ?? null,
      };
    } else {
      subject = {
        kind: "region",
        rect: selection.rect,
        displayId: selection.displayId,
      };
    }
    const stateBeforeStart = getRecordingState();
    const result = await bus.dispatch(
      "recording:start",
      {
        subject,
        capabilities,
        // The selector's `C` toggle wins; fall back to the persisted
        // default if the renderer didn't send a value.
        captureCursor: selection.captureCursor ?? recording.videoCaptureCursor,
        countdownSeconds: isBurst ? 0 : 3,
        ...(isBurst
          ? {
              output: "burst" as const,
              // The selector's rate and limit controls, as committed.
              ...(selection.burst !== undefined ? { burst: selection.burst } : {}),
            }
          : {}),
      },
      { principal: "ipc" },
    );
    if (result.ok) {
      recordingStarted = true;
    } else {
      cancelLeadInReraise?.();
      cancelLeadInReraise = null;
      if (isCurrentGeneration()) {
        setLeadInRaisedWindows(
          result.error.code === "already_recording" ? previousLeadInWindows : []
        );
        leadInSet = false;
      }
    }
    if (result.ok && trustedWindowIdentity !== null) {
      attachTrustedRecordingWindowIdentity(result.value.sessionId, trustedWindowIdentity);
    } else if (!result.ok && isCurrentGeneration() && trustedWindowIdentity !== null) {
      const failed = getRecordingState();
      // Only a new failure from this attempt can inherit the selection.
      // Permission rejection or an already-open failure must not claim it.
      if (failed.phase === "failed" && failed.canRetry &&
          (stateBeforeStart.phase !== "failed" || stateBeforeStart.sessionId !== failed.sessionId)) {
        attachTrustedRecordingWindowIdentity(failed.sessionId, trustedWindowIdentity);
      }
    }
    if (
      result.ok &&
      isBurst &&
      focusReturnPid !== null &&
      isCurrentGeneration() &&
      isSessionActiveForFocusReturn(result.value.sessionId)
    ) {
      // Burst starts immediately (`countdownSeconds: 0`) right after
      // preflight constructs the HUD and frame panels (each calling
      // `setVisibleOnAllWorkspaces`, which triggers Electron's macOS
      // TransformProcessType transition). Re-assert target-app focus
      // once preflight has settled so scrolling/input works on frame 1,
      // but only while this exact burst session is still running.
      await activateApp(focusReturnPid);
      if (isCurrentGeneration() && isSessionActiveForFocusReturn(result.value.sessionId)) {
        releaseFocusSinkKey();
        scheduleDockReclaim();
      }
    }
    if (!result.ok && result.error.code !== "cancelled" && isCurrentGeneration()) {
      log.warn("recording:start failed", {
        code: result.error.code,
        message: result.error.message,
      });
      if (getRecordingState().phase === "failed") return;
      // Preflight rejections happen before the recorder enters its state
      // machine, so there is no failure HUD to explain them. OS notifications
      // can be disabled or suppressed even when isSupported() returns true.
      // Use an app dialog after selector teardown so the error stays visible.
      const permissionFailure = result.error.kind === "permission";
      const { response } = await dialog.showMessageBox({
        type: "error",
        title: "Recording could not start",
        message: result.error.message,
        detail: result.error.code === "microphone_not_granted"
          ? "Microphone audio is enabled for this recording. Open System Permissions to grant access, then start recording again."
          : "No new recording was started. Resolve the issue, then try again.",
        buttons: permissionFailure ? ["Open System Permissions", "Dismiss"] : ["Dismiss"],
        defaultId: 0,
        cancelId: permissionFailure ? 1 : 0,
        noLink: true,
      });
      if (permissionFailure && response === 0) {
        const opened = await bus.dispatch(
          "settings:open", { page: "system-permissions" }, { principal: "ipc" },
        );
        if (!opened.ok) {
          log.warn("could not open recording permissions", {
            code: opened.error.code, message: opened.error.message,
          });
        }
      }
    }
  } finally {
    tearDown();
    if (!recordingStarted || !isCurrentGeneration()) {
      cancelLeadInReraise?.();
      cancelLeadInReraise = null;
    }
    if (isCurrentGeneration()) {
      if (leadInSet && !recordingStarted) {
        setLeadInRaisedWindows([]);
      }
      releaseFloatOverDock();
    }
  }
}
