// Command-bus handlers for the `capture:*` namespace. The interactive
// path drives the region-selector + screencapture pipeline; the
// headless path is a deterministic command for agents.
//
// Flow on capture:interactive:
//   1. pickRegion() — shows the pre-warmed selector window, awaits
//      user mouse + keyboard input, returns rect + displayId or
//      cancellation.
//   2. captureRegion() — shells out to /usr/sbin/screencapture, writes
//      a temp PNG.
//   3. persistCaptureFromTempV2() — packs a v2 `.pwrsnap` bundle into
//      the captures root, then INSERTs the row + its layer tree.
//   4. webContents.send 'events:captures:changed' — library + float-over
//      refetch.
//
// Phase 1.5 wires the float-over to actually fire after a successful
// capture. Phase 1.6 adds clipboard at this seam.

import { mkdtemp, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dialog, screen } from "electron";
import { nanoid } from "nanoid";
import sharp, { type OverlayOptions } from "sharp";
import {
  ok,
  err,
  isCaptureInvocation,
  PASTE_IMAGE_MAX_BYTES
} from "@pwrsnap/shared";
import type {
  CapturePresetMetric,
  CaptureRecord,
  ExportStrategy,
  InteractiveCaptureOutcome,
  PwrSnapError,
  Rect,
  RenderPreset,
  Result
} from "@pwrsnap/shared";
import { bus, type CommandContext, type CommandHandler } from "../command-bus";
import {
  pickRegion,
  tryAcquireWindowPicker,
  getLastWindowListSnapshot,
  hideSelector,
  type SelectorResult
} from "../capture/region-selector";
import { finishSelectorCancellation } from "../capture/selector-cancellation";
import {
  linuxSessionType,
  regionSelectorUnsupported,
  WAYLAND_SELECTOR_ERROR_CODE,
  WAYLAND_SELECTOR_MESSAGE
} from "../capture/linux-session";
import { grabGnomeWindow } from "../capture/linux-screen-grab";
import { needsSnappingSetup, offerWindowSnapping, shouldOfferQuickSnapping, type SnappingRequest } from "../capture/window-snapping-offer";
import { gnomeWayland, gnomeWindowList, hasGnomeCompanion, sameGnomeTarget } from "../capture/gnome-companion";
import { pickWaylandScreenshot } from "../capture/wayland-screenshot";
import { confirmWaylandScreenshot, showWaylandRefusalNotice } from "../capture/wayland-refusal-notice";
import {
  captureRegion,
  captureScreen,
  captureWindow,
  type CaptureRegionResult
} from "../capture/screencapture";
import { displayScaleFactorForId } from "../capture/display-density";
import { planExtentMask } from "../capture/extent-mask";
import {
  displayRect,
  intersectRects,
  planMultiDisplayComposite,
  rectContainsPoint,
  type CompositeSource
} from "../capture/multi-display-selection";
import { captureSetPicks, planCaptureSet, type CaptureSetItem } from "../capture/capture-set";
import { guardScreenCapture } from "../capture/screen-permission-gate";
import { resolveQuickCaptureAction } from "../capture/quick-capture-action";
import {
  FALLBACK_RECORDING_DEFAULTS,
  startRecordingFromSelection
} from "../recording/record-from-selection";
import { getRecordingState, isRecordingActive } from "../recording/recording-state";
import {
  CapturesLocationFallbackError,
  ensureCapturesDirReady
} from "../capture/capture-storage-gate";
import {
  acquireSnapshotRaster,
  releaseSnapshot,
  type SnapshotRasterLease
} from "../capture/screen-snapshot";
import { listWindows, type WindowInfo } from "../capture/window-list";
import {
  findWindowById,
  indexWindowSnapshot,
  resolveSelectedWindowTitle,
  resolveSelectionSourceApp,
  resolveSourceAppByRect
} from "../capture/source-app";
import {
  ingestImageBufferToTempPng,
  writeFirstDecodableClipboardBufferToPng,
  type RawClipboardDecodeFailure
} from "../clipboard-image-buffer";
import {
  isSupportedClipboardImagePath,
  readWindowsClipboardImageFile,
  type WindowsClipboardImageErrorCode,
  type WindowsClipboardImageReadResult
} from "../clipboard/windows-file-clipboard-reader";
import {
  CaptureDuplicateError,
  captureEditSummary,
  startCaptureDuplicate
} from "../capture/capture-duplicate";
import { cancelDuplicateJob, listDuplicateJobs } from "../capture/duplicate-jobs";
import { broadcastCapturesChanged } from "../events";
import { releaseFloatOverDock, setFloatOverState } from "../float-over";
import { hideTrayPopoverIfVisible, setTrayCountdown } from "../tray";
import { findMainLibraryWindow, scheduleDockReclaim } from "../window";
import { getCaptureById } from "../persistence/captures-repo";
import { persistStillCapture } from "../capture/persist-still-capture";
import { ingestSyntheticCapture } from "../capture/synthetic-ingest";
import {
  resolveCursorLayerForRect,
  type CursorLayerPlacement,
  type CursorSample
} from "../capture/cursor-sample";
import { startCursorSampleIfEnabled } from "../capture/cursor-capture-settings";
import { recordingBackendCapabilities } from "../recording/recording-capabilities";
import { getMainLogger } from "../log";
import { renderViaCoordinator } from "../render/coordinator";
import { prepareRenderedFileAlias } from "../render/file-alias";
import { publishRenderedFile } from "../render/publish-rendered-file";
import { buildPresetExportDisplayName } from "../render/export-filename";
import { resolveImagePresetFile, targetWidthForImagePreset } from "../render/image-presets";
import { getActiveExportStrategy, readDesktopSettings } from "./settings-handlers";
import { getCaptureEnrichment } from "../persistence/enrichment-repo";
import {
  readSafePastedFile,
  UnsafePastedFileError
} from "../security/assertSafePastedFile";
import { validateSafeRgbaRasterDimensions } from "../image/safe-raster-decode";
import { CaptureLatencyTrace } from "../capture/capture-latency-trace";
import { readClipboard, type ClipboardSnapshot } from "../clipboard/system-clipboard";

const log = getMainLogger("pwrsnap:capture-handlers");

const DRAG_ICON_WIDTH = 128;
const COPY_PRESETS = ["low", "med", "high"] as const;
const CLIPBOARD_SOURCE = {
  bundleId: "com.pwrsnap.clipboard",
  appName: "Clipboard"
} as const;
// Electron 44 lists macOS's `public.file-url` as `text/uri-list` and rejects
// a read by the UTI (see clipboard/system-clipboard.ts), so that is the name
// Finder's file URL is found under. Only on macOS: on Windows the same type is
// Chromium's rendering of Explorer's CF_HDROP, which this path deliberately
// leaves to the native helper.
const CLIPBOARD_FILE_URL_FORMATS = [
  ...(process.platform === "darwin" ? ["text/uri-list"] : []),
  "public.url",
  "NSURLPboardType"
] as const;
type CaptureSource = Pick<WindowInfo, "bundleId" | "appName"> | null;

/**
 * The Library window id when THIS capture was triggered from inside the
 * Library window (its Capture button), else empty. Used to content-
 * protect the Library out of the snapshot — the user clicking a control
 * on the Library can't have meant to capture the Library itself. A
 * global-hotkey trigger has no `sourceWindowId`, so this returns empty
 * and the Library stays in the picker as a valid capture target.
 *
 * Exported so the video-record path (`capture:videoInteractive` in
 * index.ts) applies the identical Library-protection rule — the snap
 * and video paths must treat a Library-triggered capture the same way.
 */
export function librarySourceWindowIds(ctx: CommandContext): number[] {
  if (ctx.sourceWindowId === undefined) return [];
  const library = findMainLibraryWindow();
  if (library === null || library.isDestroyed()) return [];
  return library.id === ctx.sourceWindowId ? [library.id] : [];
}

/**
 * Save As is capture-owned for its render/copy work, but Library-owned in
 * split mode because a native sheet must be created by the process that owns
 * the calling BrowserWindow. `sourceWindowId` crosses the bridge unchanged,
 * so resolving it here makes the sheet modal to the exact Library window
 * rather than a detached application dialog.
 */
export function registerCaptureSaveAsHandler(): void {
  bus.register("capture:saveAs", async (req, ctx) => {
    const record = getCaptureById(req.captureId);
    if (record === null || record.deleted_at !== null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }
    // Image-only, deliberately. The Low/Med/High preset model doesn't
    // apply to video (see `capture:presetMetrics`), and video already
    // owns a richer export surface via `video:export`.
    if (record.kind === "video") {
      return err({
        kind: "validation",
        code: "unsupported_kind",
        message: "capture:saveAs is image-only; use video:export for recordings"
      });
    }

    try {
      const strategy = await getActiveExportStrategy();
      const displayName = buildPresetExportDisplayName({
        record,
        enrichment: getCaptureEnrichment(record.id),
        preset: req.preset,
        ext: "png"
      });
      const { BrowserWindow, dialog } = await import("electron");
      const sourceWindow =
        ctx.sourceWindowId === undefined ? null : BrowserWindow.fromId(ctx.sourceWindowId);
      // In combined mode, and for non-Library callers, retain the existing
      // fallbacks. In split mode a Library-originated request arrives in the
      // Library process, so `sourceWindow` is the true sheet parent.
      const win = sourceWindow ?? findMainLibraryWindow() ?? BrowserWindow.getFocusedWindow() ?? null;
      const saveOpts = {
        defaultPath: displayName,
        filters: [{ name: "PNG Image", extensions: ["png"] }]
      };
      // Render while the user chooses a destination. Observe rejection at
      // creation: cancel/sheet failure may return before the render settles.
      // Renders are shared cache work and continue after a cancelled sheet.
      const presetFile = renderPresetFile(record, req.preset, strategy).then(
        (value) => ({ ok: true as const, value }),
        (cause: unknown) => ({ ok: false as const, cause })
      );
      const dialogResult =
        win !== null
          ? await dialog.showSaveDialog(win, saveOpts)
          : await dialog.showSaveDialog(saveOpts);
      if (
        dialogResult.canceled ||
        dialogResult.filePath === undefined ||
        dialogResult.filePath.length === 0
      ) {
        return ok({ path: null });
      }
      const rendered = await presetFile;
      if (!rendered.ok) throw rendered.cause;
      await publishRenderedFile(rendered.value.path, dialogResult.filePath);
      return ok({ path: dialogResult.filePath });
    } catch (cause) {
      log.error("save as failed", {
        captureId: req.captureId,
        preset: req.preset,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return err({
        kind: "render",
        code: "save_as_failed",
        message: cause instanceof Error ? cause.message : String(cause),
        cause
      });
    }
  });
}

export function registerCaptureHandlers(options?: { includeSaveAs?: boolean }): void {
  bus.register("capture:region", async (req) => {
    // Headless/agent path — still trigger the OS prompt on a first-ever
    // attempt (it registers PwrSnap so captures can ever work), but don't
    // pop our Settings window at a programmatic caller on the denied path.
    const blocked = await guardScreenCapture({ routeToSettings: false });
    if (blocked) return blocked;
    const storageBlocked = await ensureCapturesDirReady();
    if (storageBlocked) return storageBlocked;
    const captureResult = await captureRegion(req.rect, req.displayId);
    if (!captureResult.ok) {
      return err({
        kind: "capture",
        code: captureResult.reason,
        message: captureResult.message
      });
    }
    // Headless capture: best-effort source-app lookup against the
    // most recent window-list snapshot. Agents calling this directly
    // may not have a snapshot yet; that's fine — fields stay null.
    const sourceApp = resolveSourceAppByRect(req.rect, getLastWindowListSnapshot());
    return persistAndBroadcast(captureResult.tempPath, sourceApp, {
      devicePixelRatio: displayScaleFactorForId(screen.getAllDisplays(), req.displayId)
    });
  });

  bus.register("capture:interactive", async (req, ctx) => {
    const mode = req.mode ?? "auto";
    if (!isCaptureInvocation(req.invocation)) {
      return err({
        kind: "validation",
        code: "capture_invocation_required",
        message: "capture:interactive requires a valid invocation trace"
      });
    }
    // Only GNOME with the optional companion on a single display can
    // supply a complete stack in the selector's coordinate space.
    if (mode === "window" && linuxSessionType() === "wayland") {
      if (ctx.principal !== "ipc") {
        return err({ kind: "capture", code: "window_picker_requires_user",
          message: "Wayland window capture requires a local user selection." });
      }
      if (screen.getAllDisplays().length !== 1) return captureWaylandWindow();
      if (!(await hasGnomeCompanion())) {
        if (!gnomeWayland()) return captureWaylandWindow();
        const routed = await routeWindowSnapping("window");
        if (routed) return routed;
      }
    }
    const trace = new CaptureLatencyTrace(req.invocation, mode);
    trace.mark("dispatch_receive", { principal: ctx.principal });
    // Refuse the one Linux configuration the selector genuinely cannot
    // serve — Wayland with more than one display, where the pointer reads
    // 0,0 wherever the mouse is and we therefore cannot tell which display
    // to open on. Ahead of guardScreenCapture so a capture we are going to
    // refuse never raises the portal's permission prompt. See
    // linux-session.ts for why this is no longer every Wayland session.
    const unsupportedLayout = async (): Promise<Result<InteractiveCaptureOutcome, PwrSnapError>> => {
      trace.finish("error", { code: WAYLAND_SELECTOR_ERROR_CODE });
      // A monitor may have been connected during the companion probe.
      // Window capture can still use the single-window portal.
      if (mode === "window" && ctx.principal === "ipc") return captureWaylandWindow();
      log.warn("interactive capture refused: Wayland session with multiple displays", {
        mode,
        principal: ctx.principal
      });
      // Tell the user, and only the user. `ipc` is every human entry point
      // — the Library button, the tray tiles, the global hotkeys, the
      // native tray menu. An agent over `mcp`/`rpc` gets the Result and no
      // dialog: nobody is sitting in front of it to dismiss one.
      if (ctx.principal === "ipc") {
        showWaylandRefusalNotice(() => withSystemPicker(() => grabPortalImage("capture")));
      }
      return err({
        kind: "capture",
        code: WAYLAND_SELECTOR_ERROR_CODE,
        message: WAYLAND_SELECTOR_MESSAGE
      });
    };
    if (regionSelectorUnsupported(screen.getAllDisplays().length)) return unsupportedLayout();
    try {
      const permissionStage = trace.begin("permission_preflight");
    // Gate BEFORE pickRegion: the selector freezes a screen snapshot on
    // show(), which is all-black on a Mac without Screen Recording. On a
    // first-ever attempt the gate fires the macOS prompt instead; on a
    // subsequent denied attempt it routes to System Settings. Either way
    // we never paint an empty selector at the user.
    const blocked = await guardScreenCapture();
    const permissionErrorCode = blocked !== null && !blocked.ok ? blocked.error.code : null;
    trace.end(permissionStage, {
      outcome: permissionErrorCode ?? "granted"
    });
    if (blocked !== null) {
      trace.finish("error", { code: permissionErrorCode ?? "permission_blocked" });
      return blocked;
    }
    const storageStage = trace.begin("storage_readiness");
    // Pre-warm the captures-folder (Documents) TCC grant before the
    // selector goes up — otherwise the "Allow Documents" dialog pops
    // under the screen-saver-level selector at persist time.
    const storageBlocked = await ensureCapturesDirReady();
    const storageErrorCode =
      storageBlocked !== null && !storageBlocked.ok ? storageBlocked.error.code : null;
    trace.end(storageStage, {
      outcome: storageErrorCode ?? "ready"
    });
    if (storageBlocked !== null) {
      trace.finish("error", { code: storageErrorCode ?? "storage_not_ready" });
      return storageBlocked;
    }
    log.info("capture:interactive handler received", {
      mode,
      principal: ctx.principal,
      invocationId: req.invocation.id
    });

    if (mode === "auto" && ctx.principal === "ipc" && gnomeWayland() &&
        shouldOfferQuickSnapping() && !isRecordingActive() && screen.getAllDisplays().length === 1) {
      const routed = await routeWindowSnapping("quick");
      if (routed) {
        trace.finish("cancel", { reason: "window_snapping_setup" });
        return routed;
      }
    }

    // Timed mode = "delay 5 s, then open the normal auto picker."
    // During the countdown the user is free to stage anything that
    // would otherwise close the moment a selector window stole key
    // focus — a dropdown, a tooltip, the PwrSnap tray menu itself.
    // We don't touch the screen, we don't substitute any other
    // capture path; we just wait, then fall through to the same
    // `pickRegion({ mode: "auto" })` call Quick Capture uses. The
    // selector takes its frozen-screen snapshot at show() time, so
    // whatever is on screen at t=0 (dropdowns and all) is what the
    // user picks against — region / window / ⇧-full-window all work
    // exactly as they do in Quick Capture.
    if (mode === "timed") {
      const timedStage = trace.begin("timed_countdown");
      const delay = await runTimedDelay();
      trace.end(timedStage, {
        outcome: delay.ok ? "completed" : delay.error.code
      });
      if (!delay.ok) {
        trace.finish("error", { code: delay.error.code });
        return delay;
      }
    }
    const selectorMode = mode === "timed" ? "auto" : mode;

    // Cursor sample (cursor-capture Phase 3): kicked off HERE — after
    // the timed countdown (so the sample matches where the user parked
    // the cursor, not where it was at trigger) and BEFORE pickRegion.
    // NOTHING here is awaited on the hotkey→selector path: the process-owned
    // settings snapshot and helper spawn chain off a promise that runs while
    // nothing else is happening.
    let cursorSamplePromise: Promise<CursorSample | null> | null =
      startCursorSampleIfEnabled(trace);

    // The sample must land BEFORE the selector swaps the OS cursor for
    // its synthetic crosshair — NSCursor.currentSystem reads the LIVE
    // cursor at read time, and the pre-warmed selector can show in
    // ~10ms while a cold helper spawn takes 50-200ms. Wait a bounded
    // beat for the sample; if it hasn't resolved in time, DROP it (a
    // later resolution would have photographed our own crosshair).
    // Warm spawns land well inside the budget; a cold first-capture
    // miss just means no cursor layer that one time.
    if (cursorSamplePromise !== null) {
      const cursorBudgetStage = trace.begin("cursor_sampling_budget");
      const settled = await Promise.race([
        cursorSamplePromise.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), CURSOR_SAMPLE_PRE_SELECTOR_BUDGET_MS)
        )
      ]);
      trace.end(cursorBudgetStage, {
        budgetMs: CURSOR_SAMPLE_PRE_SELECTOR_BUDGET_MS,
        outcome: settled ? "settled" : "missed"
      });
      if (!settled) {
        log.info("cursor sample missed the pre-selector budget — dropped (tainted)");
        cursorSamplePromise = null;
      }
    }

    // Timed mode leaves PwrSnap chrome alone — the user may have
    // re-opened the tray menu during the 5 s precisely to capture
    // it. Every other mode keeps the default behavior of hiding our
    // own popovers/toasts before snapshotting.
    const keepPwrSnapChrome = mode === "timed";

    // Note (2026-05-04): the prior "hide the library, restore at end"
    // dance is gone. The tray popover is now a non-activating
    // NSPanel (`type: 'panel'` in createTrayWindow), so its show
    // doesn't activate PwrSnap and its hide doesn't cascade focus
    // to the Library. The Library can stay exactly where the user
    // left it through the entire capture flow — visible, minimized,
    // hidden, on another Space — and Cocoa won't touch it.

    // Trigger-source exclusion: when the capture was started from the
    // Library's OWN Capture button (ctx.sourceWindowId is the Library
    // window), the user demonstrably can't have meant to capture the
    // Library itself — they were clicking a control on it. Content-
    // protect the Library for the snapshot so it's absent from the
    // picker while staying exactly where it is on screen. A global-
    // hotkey trigger carries no sourceWindowId, so the Library is left
    // in the picker — there the user may well want to capture it.
    const protectWindowIds = librarySourceWindowIds(ctx);

    log.info("capture:interactive calling pickRegion", {
      mode,
      selectorMode,
      keepPwrSnapChrome,
      protectWindowCount: protectWindowIds.length,
      invocationId: req.invocation.id
    });
    // Chooser policy + cursor seed for the selector. Read HERE rather than
    // hoisted ahead of the gates: `readDesktopSettings` is served from the
    // process-owned settings snapshot, so it neither touches the disk nor
    // re-parses, and there is nothing left to overlap. Degrades to the
    // defaults on a read failure — a settings hiccup must not cost the
    // user a capture.
    const settings = await readDesktopSettings().then(
      (value) => value,
      () => null
    );
    // Fail CLOSED. A read failure must not re-arm an action the user
    // turned off: under `ask` a stray `R` starts a screen recording,
    // and this same branch omits `cursorDefault`, so it would bake in a
    // cursor they had disabled too. `snap` is what the selector did
    // before the chooser existed — the user loses the Record shortcut
    // for one capture, which is recoverable; the other direction
    // records their screen when they had asked it not to.
    const quickCaptureAction = settings?.recording.quickCaptureAction ?? "snap";
    const recordingSources = recordingBackendCapabilities().sources;
    const burstOffered = recordingBackendCapabilities().outputs.burst;
    // Permissions, storage and the timed countdown can all outlive the
    // initial monitor layout. Recheck at admission, before any overlay.
    if (linuxSessionType() === "wayland" && regionSelectorUnsupported(screen.getAllDisplays().length)) {
      return unsupportedLayout();
    }
    const select = () => pickRegion({
      userInitiated: ctx.principal === "ipc",
      mode: selectorMode,
      keepPwrSnapChrome,
      protectWindowIds,
      latencyTrace: trace,
      cameraOffered: recordingSources.webcam,
      burstOffered,
      // The burst controls start where the user last left them.
      ...(settings !== null
        ? {
            burstDefault: {
              fps: settings.recording.burstFps,
              limitSeconds: settings.recording.burstLimitSeconds
            }
          }
        : {}),
      quickCaptureAction,
      ...(settings !== null ? { hudStyle: settings.recording.selectorHud } : {}),
      // Seed the selector's `C` toggle from the persisted default. Only
      // consumed if the user chooses Record, but it has to be in the
      // mode signal BEFORE the selector shows — there is no second
      // chance to send it once the chooser is on screen.
      ...(settings !== null ? { cursorDefault: settings.recording.videoCaptureCursor } : {}),
      // The saved devices. A read failure omits them, which the chips
      // read as "no choice": the default microphone, the first camera.
      ...(settings !== null
        ? {
            devicesDefault: {
              microphone: settings.recording.microphoneDevice,
              camera: settings.recording.cameraDevice
            }
          }
        : {}),
      // Same timing constraint as `cursorDefault`, and the same
      // fail-closed reasoning: a settings read failure omits the seed,
      // which hides the chips rather than guessing. The recording entry
      // point then falls back to the persisted defaults exactly as it
      // did before the chips existed.
      // Also gated on the backend capability table: a source this platform
      // cannot record must not be offered, because arming it makes
      // `recording:start` reject the whole take rather than record silent
      // video (see `guardRecordingAttempt`).
      ...(settings !== null && (recordingSources.microphone || recordingSources.systemAudio)
        ? {
            sourcesDefault: {
              microphone: recordingSources.microphone && settings.recording.includeMicrophone,
              systemAudio: recordingSources.systemAudio && settings.recording.includeSystemAudio
            }
          }
        : {})
    });
    let attempt = await select();
    // Enumeration can fail before the overlay appears. Retire that attempt
    // before showing setup, then resume this capture at most once. A second
    // empty stack goes through ordinary cleanup, never another prompt.
    if (!attempt.ok && attempt.reason === "window_unavailable" &&
        ctx.principal === "ipc" && gnomeWayland()) {
      if (!(await finishSelectorCancellation(attempt))) {
        trace.finish("cancel", { reason: attempt.reason });
        return err({ kind: "capture", code: "cancelled", message: "Window selection superseded." });
      }
      const routed = await routeWindowSnapping("empty-stack");
      if (routed) {
        trace.finish("cancel", { reason: attempt.reason });
        return routed;
      }
      if (regionSelectorUnsupported(screen.getAllDisplays().length)) return unsupportedLayout();
      attempt = await select();
    }
    const selection = attempt;
    log.info("capture:interactive pickRegion returned", {
      mode,
      selectorMode,
      ok: selection.ok,
      reason: selection.ok ? "completed" : selection.reason,
      invocationId: req.invocation.id
    });

    // CANCEL path. The selector window is still up at this point —
    // pickRegion no longer hides itself; the caller owns hideSelector.
    // The float-over was pre-shown UNDER the selector during
    // pickRegion; cancel-hide it FIRST, then drop the selector. The
    // user never sees the empty toast because the selector covered
    // it the whole time, and the selector hide reveals the desktop
    // (not the float-over).
    if (!selection.ok) {
      trace.finish(selection.reason === "destroyed" ? "destroy" : "cancel", {
        reason: selection.reason
      });
      const retired = await finishSelectorCancellation(selection);
      if (selection.reason === "window_unavailable") {
        // The extension may have stopped between the probe and the
        // request. Only start the portal if we still own this failure.
        if (linuxSessionType() === "wayland") {
          if (retired && ctx.principal === "ipc" && !gnomeWayland()) return captureWaylandWindow();
          return err({ kind: "capture", code: "cancelled", message: "Window selection cancelled." });
        }
        const message = "No selectable windows were found. X11 window capture requires GJS, GTK 3 and Wnck 3 bindings and matching display scales. Use Quick Capture to select an area instead.";
        if (retired && ctx.principal === "ipc") {
          await dialog.showMessageBox({
            type: "warning", message: "Couldn’t capture a window", detail: message, buttons: ["OK"]
          });
        }
        return err({ kind: "capture", code: selection.reason, message });
      }
      return err({
        kind: "capture",
        code: selection.reason,
        message: `region selector: ${selection.reason}`
      });
    }

    // COMMIT path. The user has selected AND committed — the selector has
    // done its job. We tear it down COMPLETELY before attempting the file
    // save, so a first-capture macOS Documents TCC prompt (triggered by
    // the persist write) can never appear UNDER the screen-saver-level
    // (1000) selector. Once the selector is gone the only PwrSnap window
    // left is the float-over at floating level (3), which sits BELOW a
    // system consent dialog — so the prompt is reachable.
    //
    // RECORD handoff (issue #75). Ahead of everything below, because
    // nothing below applies: no crop, no persist, no float-over swap,
    // and — critically — no snapshot ownership. The continuation takes
    // the selector and the snapshot from here, so this must land BEFORE
    // the try/finally that would otherwise tear both down underneath it.
    //
    // `resolveQuickCaptureAction` re-derives the action from the policy
    // this show was actually opened under; the renderer's `action` is a
    // report, not the decision.
    // Can the recorder actually take this? `recording:start` refuses
    // both of these, and the continuation's error path deliberately
    // stays silent while a failure awaits Retry or Dismiss (that check
    // was written for a caller which had already bailed — see the guard
    // at the top of `runInteractiveRecord`). Reaching it from here would
    // spend the user's selection on nothing at all: no still, no
    // recording, no notification. So decide BEFORE the handoff, and
    // fall through to the still pipeline rather than refusing — the
    // user pressed a capture hotkey and framed a region, and a picture
    // of what they picked is what ⌘⇧C has always given them.
    const recorderBusy =
      getRecordingState().phase === "failed" ? "awaiting_retry_or_dismiss" : null;
    const recorderUnavailable =
      recorderBusy ?? (isRecordingActive() ? "already_recording" : null);
    const resolvedAction = resolveQuickCaptureAction(quickCaptureAction, selection.action, burstOffered);
    // A burst is a recorder take too (stills instead of a video), so it
    // shares the recorder's availability check and the same handoff.
    const wantsRecord = resolvedAction === "record" || resolvedAction === "burst";
    if (wantsRecord && recorderUnavailable !== null) {
      log.warn("capture:interactive falling back to a still — recorder unavailable", {
        mode,
        quickCaptureAction,
        reason: recorderUnavailable,
        phase: getRecordingState().phase
      });
    }
    if (wantsRecord && recorderUnavailable === null) {
      log.info("capture:interactive committing to a recording", {
        mode,
        quickCaptureAction,
        reported: selection.action ?? "snap"
      });
      // Fire-and-forget, exactly like `capture:videoInteractive`: the
      // countdown and the recorder surface on `events:recording:*`, so
      // holding this dispatch open across a 3-second countdown the user
      // can still cancel buys the caller nothing. A rejection is logged
      // here so it never becomes an unhandled rejection.
      void startRecordingFromSelection(
        selection,
        settings?.recording ?? FALLBACK_RECORDING_DEFAULTS,
        resolvedAction === "burst" ? "burst" : "video"
      ).catch((cause) => {
        log.warn("interactive record handoff failed", {
          message: cause instanceof Error ? cause.message : String(cause)
        });
      });
      return ok({ kind: "recording" });
    }

    // We own the screen snapshot now and MUST release it; the try/finally
    // is a safety net (both teardown + release are idempotent).
    const { screenSnapshotId } = selection;
    // A selection reaching onto other displays also owns their frozen
    // snapshots (see `extraSnapshots`); every release below covers them.
    const extraSnapshots = selection.extraSnapshots ?? [];
    const releaseSelectionSnapshots = (): void => {
      void releaseSnapshot(screenSnapshotId);
      for (const extra of extraSnapshots) void releaseSnapshot(extra.screenSnapshotId);
    };
    let teardownDone = false;
    const tearDownSelector = async (): Promise<void> => {
      if (teardownDone) return;
      teardownDone = true;
      // Selector down — but NO activateApp(previousAppPid). The selector
      // is a non-activating NSPanel, so the previously-frontmost app was
      // never deactivated; it stays frontmost as the selector hides, and
      // the float-over (also a non-activating panel at floating level 3)
      // sits above it through the idle→loaded swap without stealing
      // focus. Re-activating it was the main trigger for AppKit demoting
      // PwrSnap to Accessory (Dock flash + Library hide/reshow). Reclaim
      // across a spread of delays to catch the async demotion — guarded,
      // so it no-ops once the Dock is back. (Full rationale on the
      // cancel branch above.)
      hideSelector(selection.selectorInvocationId);
      scheduleDockReclaim();
    };
    try {
      // A SET ("Separate" in the HUD): one ordinary capture per pick
      // instead of one union image. Its own path end to end, so every
      // Windows / Box / single-pick commit below stays byte-identical.
      if (selection.outputMode === "set" && (selection.extents?.length ?? 0) > 1) {
        return await captureSelectionAsSet({
          selection,
          snapshotIdByDisplay: new Map([
            [selection.displayId, screenSnapshotId],
            ...extraSnapshots.map((extra) => [extra.displayId, extra.screenSnapshotId] as const)
          ]),
          cursorSamplePromise,
          releaseSnapshots: releaseSelectionSnapshots,
          tearDownSelector
        });
      }
      // Two capture paths:
      //   • Full-window mode (user held ⇧ at commit time, or `mode`
      //     was 'window') → desktopCapturer / `screencapture -l
      //     <id>`. Asks WindowServer for the window's full backing
      //     buffer — clean rounded corners, no occlusion artifacts,
      //     no drop shadow. Captures content even where other
      //     windows are in front. NOTE: this re-shoots the live
      //     screen rather than using the snapshot, because the
      //     snapshot only contains visible pixels.
      //   • Default (mode='auto' rect or 'region') → CROP the
      //     screen snapshot. The snapshot was taken at show() in
      //     PHYSICAL pixels; the rect is in logical px relative to
      //     display.bounds. Multiply rect by scaleFactor and use
      //     sharp.extract for the crop. Apps starting / popups /
      //     redraws after the user committed don't bleed into the
      //     capture — by definition, the snapshot is frozen-in-
      //     time.
      const snapshot = selection.windowListSnapshot;
      // Third path, for a multi-window pick in WINDOWS output mode:
      // crop the union box out of the same frozen snapshot, but keep
      // only the pixels inside the picked extents. `rect` is the union
      // box either way, so RECTANGLE mode (and every single-target
      // pick) falls through to the plain crop unchanged.
      const pickedExtents = selection.extents;
      const maskToExtents =
        pickedExtents !== undefined &&
        pickedExtents.length > 0 &&
        selection.outputMode !== "rectangle";
      // `fullWindow` routes to the window's own backing buffer, which
      // ignores `rect` and knows nothing about extents — so honoring it
      // alongside a mask would silently capture ONE window and drop
      // every other pick. The renderer never sends both today (its
      // full-window branch is the single-pick one, and that branch
      // sends no extents), but the two fields are one edit apart and
      // the validator accepts them together. The mask wins: it is the
      // selection the user built and can see.
      if (selection.fullWindow === true && maskToExtents) {
        log.warn("selector sent fullWindow with extents; masking wins", {
          extentCount: pickedExtents.length,
          snappedWindowId: selection.snappedWindowId
        });
      }
      // Title attribution needs a live, exact-id check. Start the native
      // enumeration alongside pixel capture so its ~30-50ms cost does not
      // lengthen the normal path. A free region has no source-window title
      // and therefore performs no extra lookup.
      const fullWindowCapture =
        selection.fullWindow === true &&
        selection.snappedWindowId !== undefined &&
        !maskToExtents;
      // On X11 the full-window path reads live pixels by a reusable XID.
      // Check ownership after obtaining the frame, not before it.
      const waylandWindow = fullWindowCapture && linuxSessionType() === "wayland";
      const checkLiveOwner = fullWindowCapture && process.platform === "linux" && !waylandWindow;
      const liveWindowsPromise =
        selection.snappedWindowId === undefined || checkLiveOwner || waylandWindow ? null : listWindows();
      // Fourth path: the selection reaches onto other displays (a window
      // straddling two monitors, picks on several, whole displays). Same
      // crop and mask, drawn from every display's frozen snapshot.
      const crossDisplay = !fullWindowCapture && extraSnapshots.length > 0;
      let captureResult: CropResult = fullWindowCapture
        ? waylandWindow
          ? await captureSelectedGnomeWindow(selection, ctx.principal === "ipc")
          : await captureWindow(selection.snappedWindowId!)
        : crossDisplay
          ? await cropAcrossDisplaySnapshots(
              [
                { displayId: selection.displayId, screenSnapshotId },
                ...extraSnapshots
              ],
              selection.rect,
              maskToExtents ? pickedExtents : undefined
            )
          : maskToExtents
            ? await cropScreenSnapshotExtents(
                screenSnapshotId,
                selection.rect,
                pickedExtents,
                selection.displayId
              )
            : await cropScreenSnapshot(
                screenSnapshotId,
                selection.rect,
                selection.displayId
              );
      // Snapshot pixels are now in `captureResult.tempPath` — release the
      // frozen snapshot immediately (idempotent; finally re-calls as a
      // safety net).
      releaseSelectionSnapshots();
      // Source-app resolution is the same on both capture branches —
      // the choice of pixel-fetch path (full-window vs. cropped
      // snapshot) doesn't change WHO owned the window. Single shared
      // helper keeps the snap-id-first / rect-fallback / null tiering
      // identical to the video-recording entry point.
      const sourceApp = resolveSelectionSourceApp(
        selection.rect,
        selection.snappedWindowId,
        snapshot
      );

      const liveWindows = !captureResult.ok
        ? null
        : checkLiveOwner ? await listWindows() : await liveWindowsPromise;
      if (checkLiveOwner && captureResult.ok && liveWindows !== null) {
        const id = selection.snappedWindowId!;
        const current = findWindowById(liveWindows, id);
        // A rect-center fallback cannot establish the owner of this id.
        if (sourceApp?.windowId === id && current && sourceApp.pid !== current.pid) {
          await unlinkTempPaths([captureResult.tempPath]);
          captureResult = {
            ok: false, reason: "validation",
            message: "The selected window changed owners. Select the window again."
          };
        }
      }
      if (!captureResult.ok) {
        // Crop/window grab failed before we even tried to save. Mirror the
        // cancel choreography: park the pre-shown idle toast, flush, then
        // drop the selector — so the empty placeholder never flashes.
        setFloatOverState({ kind: "cancel" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await tearDownSelector();
        if (waylandWindow && ctx.principal === "ipc") {
          await dialog.showMessageBox({
            type: "warning", message: "Couldn’t capture the selected window",
            detail: captureResult.message, buttons: ["OK"]
          });
        }
        return err({
          kind: "capture",
          code: captureResult.reason,
          message: captureResult.message
        });
      }

      const sourceWindowTitle =
        liveWindows === null
          ? null
          : resolveSelectedWindowTitle(selection.snappedWindowId, snapshot, liveWindows);

      // We have the pixels. Tear the selector down NOW — BEFORE the save —
      // so the file write (and any Documents TCC prompt it triggers) runs
      // on a clean screen, never under the picker.
      await tearDownSelector();

      // Resolve the cursor layer (if sampling ran): place the sprite
      // relative to the captured rect in canvas pixels. Skipped for
      // full-window captures — the window's backing buffer has its own
      // coordinate space and may be occluded, so a screen-space cursor
      // position is meaningless there (computing via the window frame
      // is a possible follow-up for the frontmost-window case).
      let cursorLayer: CursorLayerPlacement | undefined;
      const compositeScale =
        captureResult.ok && "scaleFactor" in captureResult ? captureResult.scaleFactor : null;
      if (cursorSamplePromise !== null && crossDisplay && compositeScale !== null) {
        // The cross-display canvas starts at the union box's own origin
        // (no clamp to one display) at the composite's scale — the same
        // mapping `capture:allScreens` stitched places the cursor with.
        const cursorPoint = await cursorSamplePromise;
        const cursorInKeptPixels =
          !maskToExtents ||
          cursorPoint === null ||
          pickedExtents.some((e) =>
            rectContainsPoint(e, { x: cursorPoint.posX, y: cursorPoint.posY })
          );
        if (cursorInKeptPixels) {
          cursorLayer = await resolveCursorLayerForRect(
            cursorSamplePromise,
            selection.rect,
            compositeScale
          );
        }
      } else if (
        cursorSamplePromise !== null &&
        !(selection.fullWindow === true && selection.snappedWindowId !== undefined)
      ) {
        const display = screen.getAllDisplays().find((d) => d.id === selection.displayId);
        if (display !== undefined) {
          // selection.rect is GLOBAL logical px (cropScreenSnapshot
          // subtracts display.bounds to localize) — the same top-left
          // global point space CGEvent reports the cursor in. CLAMP the
          // rect to display.bounds exactly like cropScreenSnapshot
          // clamps its crop window (Math.max(0, local)): a snapped
          // window overhanging the display edge is cropped at the edge,
          // so the CANVAS origin is the clamped origin — placing
          // against the raw rect would offset the sprite by the
          // overhang.
          const clamped = intersectRects(selection.rect, displayRect(display));
          // In WINDOWS output mode the gaps between picked windows are
          // written as alpha-0, so a pointer resting on the desktop
          // between two windows would be composited into empty
          // transparency — an arrow floating in a hole. Only place the
          // cursor when it actually falls inside a kept extent.
          const cursorPoint = await cursorSamplePromise;
          const cursorInKeptPixels =
            !maskToExtents ||
            cursorPoint === null ||
            pickedExtents.some((e) =>
              rectContainsPoint(e, { x: cursorPoint.posX, y: cursorPoint.posY })
            );
          if (cursorInKeptPixels && clamped !== null) {
            cursorLayer = await resolveCursorLayerForRect(
              cursorSamplePromise,
              clamped,
              display.scaleFactor
            );
          }
        }
      }
      const persisted = await persistAndBroadcast(captureResult.tempPath, sourceApp, {
        devicePixelRatio:
          compositeScale ??
          displayScaleFactorForId(screen.getAllDisplays(), selection.displayId),
        cursorLayer,
        sourceWindowTitle
      });
      if (persisted.ok) {
        // Selector is already gone; this swaps the idle float-over to the
        // loaded preview in place (the window stays at floating level).
        setFloatOverState({
          kind: "show-loaded",
          captureId: persisted.value.id,
          record: persisted.value
        });
      } else {
        // Save failed (e.g. the user denied Documents access at the
        // prompt). Park the idle toast rather than leaving it empty.
        setFloatOverState({ kind: "cancel" });
      }
      // Wrapped rather than returned bare: the verb has two endings now
      // and the caller has to be able to tell them apart.
      return persisted.ok
        ? ok<InteractiveCaptureOutcome>({ kind: "snap", record: persisted.value })
        : persisted;
      } finally {
        // Safety net for an unexpected throw before the explicit teardown.
        releaseSelectionSnapshots();
        await tearDownSelector();
      }
    } catch (cause) {
      trace.finish("error", { code: "handler_threw" });
      throw cause;
    }
  });

  bus.register("capture:pasteFromClipboard", async () => {
    let clipboardPng: Awaited<ReturnType<typeof writeClipboardImageToTempPng>>;
    try {
      // The decode path can throw before it returns its Result-shaped union:
      // clipboard format reads, sharp metadata, and temp creation/writes all
      // sit below this call. Keep that entire boundary inside the sanitizer.
      clipboardPng = await writeClipboardImageToTempPng();
    } catch {
      log.error("clipboard paste decode failed", { code: "decode_failed" });
      return err({
        kind: "clipboard",
        code: "paste_failed",
        message: "Unable to paste the clipboard image"
      });
    }
    if (!clipboardPng.ok) {
      return err({
        kind: "clipboard",
        code: clipboardPng.code,
        message: clipboardPng.message,
        cause: clipboardPng.cause
      });
    }

    try {
      const persisted = await persistAndBroadcast(clipboardPng.tempPath, CLIPBOARD_SOURCE, {
        devicePixelRatio: clipboardPng.devicePixelRatio
      });
      if (!persisted.ok) {
        if (persisted.error.code === "captures_fallback_failed") {
          // This domain error is deliberately path-free and tells the user
          // why PwrSnap refused to split their library across two roots.
          return persisted;
        }
        // persistAndBroadcast's general capture Result can retain the raw fs
        // cause for internal callers. The clipboard boundary must not forward
        // it because it can name the private source or temporary path.
        log.error("clipboard paste failed", { code: persisted.error.code });
        return err({
          kind: "clipboard",
          code: "paste_failed",
          message: "Unable to paste the clipboard image"
        });
      }
      log.info("clipboard image pasted into library", {
        captureId: persisted.value.id,
        widthPx: persisted.value.width_px,
        heightPx: persisted.value.height_px,
        devicePixelRatio: clipboardPng.devicePixelRatio
      });
      return persisted;
    } catch {
      // Clipboard decoders and persistence errors can embed absolute temp or
      // source paths. Keep both the log and Result on a stable, path-free
      // code/message contract.
      log.error("clipboard paste failed", { code: "paste_failed" });
      return err({
        kind: "clipboard",
        code: "paste_failed",
        message: "Unable to paste the clipboard image"
      });
    }
  });

  // Note (Full Screen / All Screens): unlike `capture:interactive` we
  // do NOT call `activateApp(previousAppPid)` + `reclaimDockIconIfLibraryAlive`
  // here. Those exist to recover from the activation cascade the
  // region-selector window triggers (it takes key focus on show,
  // AppKit demotes our activation policy on hide). The no-selector
  // path never steals focus — the tray popover is a non-activating
  // panel — so there's nothing to recover. If a future change makes
  // this path activate PwrSnap (e.g. a confirmation HUD), re-introduce
  // both calls here in lockstep with capture-handlers.ts:254-262.
  bus.register("capture:fullScreen", oneScreenGrabAtATime(releasingFloatOverDock<"capture:fullScreen">(async (req, ctx) => {
    const blocked = await guardScreenCapture();
    if (blocked) return blocked;
    const storageBlocked = await ensureCapturesDirReady();
    if (storageBlocked) return storageBlocked;
    const displayId = resolveFullScreenDisplayId(req.displayId);
    const display = screen.getAllDisplays().find((d) => d.id === displayId);
    if (display === undefined) {
      return err({
        kind: "validation",
        code: "unknown_display",
        message: `unknown display id: ${displayId}`
      });
    }
    // No selector on this path — no crosshair race. The sample runs
    // concurrently with chrome-hide + screencapture (~100ms+), so it's
    // normally settled by persist time.
    const cursorSamplePromise = startCursorSampleIfEnabled();
    await hidePwrSnapChromeAndSettle();
    // `report`, not `enforce`: a full-screen grab maps no rect through the
    // display, and on a portal session the portal's picker — which the
    // Wayland refusal notice sends users to — chose the source. See
    // `GrabDisplayMatch` in screencapture.ts.
    const captureResult = await captureScreen(displayId, undefined, {
      displayMatch: "report",
      userInitiated: ctx.principal === "ipc"
    });
    if (!captureResult.ok) {
      return err({
        kind: "capture",
        code: captureResult.reason,
        message: captureResult.message
      });
    }
    const persisted = await persistAndBroadcast(captureResult.tempPath, null, {
      devicePixelRatio: display.scaleFactor,
      cursorLayer: await resolveCursorLayerForRect(
        cursorSamplePromise,
        {
          x: display.bounds.x,
          y: display.bounds.y,
          w: display.bounds.width,
          h: display.bounds.height
        },
        display.scaleFactor
      )
    });
    if (persisted.ok) {
      setFloatOverState({
        kind: "show-loaded",
        captureId: persisted.value.id,
        record: persisted.value
      });
    }
    return persisted;
  })));

  bus.register("capture:allScreens", oneScreenGrabAtATime(releasingFloatOverDock<"capture:allScreens">(async (req, ctx) => {
    const blocked = await guardScreenCapture();
    if (blocked) return blocked;
    const storageBlocked = await ensureCapturesDirReady();
    if (storageBlocked) return storageBlocked;
    // Bus-boundary validation. The type system catches in-process
    // callers, but `req` arrives over IPC where unchecked JSON could
    // pass `{}` or `{mode: "bogus"}` and silently fall through to
    // stitched. Reject unknown modes explicitly.
    if (req.mode !== "split" && req.mode !== "stitched") {
      return err({
        kind: "validation",
        code: "invalid_mode",
        message: `capture:allScreens mode must be "split" or "stitched", got: ${String(req.mode)}`
      });
    }
    const displays = screen.getAllDisplays();
    if (displays.length === 0) {
      return err({
        kind: "validation",
        code: "no_displays",
        message: "no displays connected"
      });
    }
    await hidePwrSnapChromeAndSettle();
    // One sample serves both modes — the cursor sits on exactly one
    // display; the per-region hotspot check places it there and skips
    // everywhere else. No selector on this path, so no crosshair race.
    const cursorSamplePromise = startCursorSampleIfEnabled();

    const grabOptions = { userInitiated: ctx.principal === "ipc", allScreens: { displays } };
    if (req.mode === "split") {
      // One capture record per display, saved as a capture SET (a Library
      // group) when there is more than one display — the same shape the
      // selector's "Separate" output and Burst Review save, so the N
      // images read as one shot of the desk, not N unrelated snaps.
      // Members are ordered left to right (then top to bottom) by display
      // position, so `set_index` follows the physical layout rather than
      // the OS's display enumeration order.
      //
      // We serialize the screencapture
      // invocations — `/usr/sbin/screencapture` doesn't like concurrent
      // calls (they race on the cursor-hide global), and 3 displays at
      // ~70ms each is still under 250ms total.
      //
      // Failure semantics: if any display's capture or persist fails
      // partway through, we roll back the records already inserted
      // so the user isn't left with orphan rows alongside an error.
      // Rollback goes through `library:delete` (soft-delete + move to
      // trash + broadcast) — if they want to recover, they're in
      // trash for 30 days.
      const records: CaptureRecord[] = [];
      const rollback = async (cause: string): Promise<void> => {
        if (records.length === 0) return;
        log.warn("capture:allScreens split: rolling back partial captures", {
          cause,
          rolledBack: records.length
        });
        for (const r of records) {
          await bus.dispatch("library:delete", { id: r.id }, { principal: "ipc" });
        }
      };
      const ordered = [...displays].sort(
        (a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y || a.id - b.id
      );
      const setId = ordered.length >= 2 ? nanoid(16) : null;
      for (const [setIndex, d] of ordered.entries()) {
        const captureResult = await captureScreen(d.id, undefined, grabOptions);
        if (!captureResult.ok) {
          await rollback(captureResult.reason);
          return err({
            kind: "capture",
            code: captureResult.reason,
            message: captureResult.message
          });
        }
        const persisted = await persistAndBroadcast(captureResult.tempPath, null, {
          devicePixelRatio: d.scaleFactor,
          cursorLayer: await resolveCursorLayerForRect(
            cursorSamplePromise,
            { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height },
            d.scaleFactor
          ),
          ...(setId === null ? {} : { set: { setId, setIndex } })
        });
        if (!persisted.ok) {
          await rollback(persisted.error.code);
          return persisted;
        }
        records.push(persisted.value);
      }
      // One toast, on the set's first member (the leftmost display), as
      // the selector's Separate opens on pick #1 — N toasts for N
      // displays would flash through too fast to see, and the rest are a
      // click away in the toast's recent rail and the Library group.
      const first = records[0];
      if (first !== undefined) {
        setFloatOverState({
          kind: "show-loaded",
          captureId: first.id,
          record: first
        });
      }
      return ok({ records });
    }

    // Stitched: shoot every display, then composite onto the virtual-
    // desktop union rect as one PNG. Single capture record in the
    // library, visually identical to "one screenshot of the whole
    // workspace".
    const parts: Array<{ tempPath: string; display: Electron.Display }> = [];
    for (const d of displays) {
      const captureResult = await captureScreen(d.id, undefined, grabOptions);
      if (!captureResult.ok) {
        // Clean up any per-display PNGs already on disk before
        // bailing — the stitched path owns the temps from
        // `captureScreen` (see screencapture.ts header), and a mid-
        // loop failure would otherwise leak them until next boot's
        // `sweepStaleTempFiles()`.
        await unlinkTempPaths(parts.map((p) => p.tempPath));
        return err({
          kind: "capture",
          code: captureResult.reason,
          message: captureResult.message
        });
      }
      parts.push({ tempPath: captureResult.tempPath, display: d });
    }
    let stitched;
    try {
      stitched = await stitchDisplays(parts);
    } finally {
      // The per-display PNGs are consumed by sharp inside
      // `stitchDisplays` — delete them whether the composite
      // succeeded or threw, since either way we're done with them.
      await unlinkTempPaths(parts.map((p) => p.tempPath));
    }
    // Stitched canvas = the displays' union rect rendered at the max
    // scale factor (stitchDisplays scales every display to maxScale and
    // offsets by bounds − union origin) — the same mapping places the
    // cursor.
    const unionX = Math.min(...displays.map((d) => d.bounds.x));
    const unionY = Math.min(...displays.map((d) => d.bounds.y));
    const unionRight = Math.max(...displays.map((d) => d.bounds.x + d.bounds.width));
    const unionBottom = Math.max(...displays.map((d) => d.bounds.y + d.bounds.height));
    const persisted = await persistAndBroadcast(stitched.tempPath, null, {
      devicePixelRatio: stitched.scaleFactor,
      cursorLayer: await resolveCursorLayerForRect(
        cursorSamplePromise,
        { x: unionX, y: unionY, w: unionRight - unionX, h: unionBottom - unionY },
        stitched.scaleFactor
      )
    });
    if (!persisted.ok) return persisted;
    setFloatOverState({
      kind: "show-loaded",
      captureId: persisted.value.id,
      record: persisted.value
    });
    return ok({ records: [persisted.value] });
  })));

  bus.register("capture:window", async () => {
    return err({
      kind: "validation",
      code: "not_implemented",
      message: "capture:window lands in Phase 1.5+"
    });
  });

  bus.register("capture:duplicate", async (req) => {
    if (typeof req?.captureId !== "string" || typeof req.withEdits !== "boolean") {
      return err({
        kind: "validation",
        code: "invalid_duplicate_request",
        message: "capture:duplicate requires { captureId: string, withEdits: boolean }"
      });
    }
    try {
      // A background video copy commits after this answers, so the
      // broadcast rides the commit, not the return.
      return ok(
        await startCaptureDuplicate(req.captureId, {
          withEdits: req.withEdits,
          onCommitted: (record) => {
            broadcastCapturesChanged(
              record.duplicated_from === null || record.duplicated_from === undefined
                ? [record.id]
                : [record.id, record.duplicated_from]
            );
          }
        })
      );
    } catch (cause) {
      if (cause instanceof CaptureDuplicateError) {
        return err({ kind: "validation", code: cause.code, message: cause.message });
      }
      const fallbackError =
        cause instanceof CapturesLocationFallbackError ? cause.pwrSnapError : null;
      if (fallbackError !== null) return err(fallbackError);
      log.error("capture duplicate failed", {
        captureId: req.captureId,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return err({
        kind: "persistence",
        code: "duplicate_failed",
        message: "PwrSnap could not duplicate that snap.",
        cause
      });
    }
  });

  bus.register("capture:duplicateJobs", async () => ok({ jobs: listDuplicateJobs() }));

  bus.register("capture:cancelDuplicate", async (req) => {
    if (typeof req?.jobId !== "string" || req.jobId.length === 0 || req.jobId.length > 64) {
      return err({
        kind: "validation",
        code: "invalid_duplicate_job",
        message: "capture:cancelDuplicate requires { jobId: string }"
      });
    }
    return ok({ cancelled: cancelDuplicateJob(req.jobId) });
  });

  bus.register("capture:editSummary", async (req) => {
    const record = typeof req?.captureId === "string" ? getCaptureById(req.captureId) : null;
    if (record === null) {
      return err({ kind: "validation", code: "not_found", message: "capture not found" });
    }
    return ok(captureEditSummary(record));
  });

  bus.register("capture:reveal", async (req) => {
    const record = getCaptureById(req.captureId);
    if (record === null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }
    const { shell } = await import("electron");
    // Priority order:
    //   1. flat_png_path — the user-shareable paired PNG, written
    //      alongside the bundle pre-PR-#90. Post-PR-#90 this is null
    //      for all new captures (paired PNG was dropped).
    //   2. bundle_path — the .pwrsnap bundle itself. Finder doesn't
    //      know how to open .pwrsnap files but it WILL select the
    //      bundle in its containing folder, which is what "reveal"
    //      means. This is the post-PR-#90 path for new captures.
    //   3. legacy_src_path — pre-bundle-migration captures only.
    const revealPath =
      record.flat_png_path ?? record.bundle_path ?? record.legacy_src_path;
    if (revealPath === null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture ${req.captureId} has no on-disk path to reveal`
      });
    }
    shell.showItemInFolder(revealPath);
    return ok(undefined);
  });

  if (options?.includeSaveAs ?? true) registerCaptureSaveAsHandler();

  bus.register("capture:prepareDrag", async (req) => {
    const record = getCaptureById(req.captureId);
    if (record === null || record.deleted_at !== null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }

    try {
      const strategy = await getActiveExportStrategy();
      const presetFile = await renderPresetFile(record, req.preset, strategy);
      const icon = await renderViaCoordinator({
        captureId: record.id,
        width: Math.min(DRAG_ICON_WIDTH, record.width_px),
        format: "png"
      });
      const displayName = buildPresetExportDisplayName({
        record,
        enrichment: getCaptureEnrichment(record.id),
        preset: req.preset,
        ext: "png"
      });
      const dragPath = await prepareRenderedFileAlias(presetFile.path, displayName);
      return ok({ path: dragPath, iconPath: icon.cachePath });
    } catch (cause) {
      log.error("prepare drag failed", {
        captureId: req.captureId,
        preset: req.preset,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return err({
        kind: "render",
        code: "prepare_drag_failed",
        message: cause instanceof Error ? cause.message : String(cause),
        cause
      });
    }
  });

  bus.register("capture:presetMetrics", async (req) => {
    const record = getCaptureById(req.captureId);
    if (record === null || record.deleted_at !== null) {
      return err({
        kind: "validation",
        code: "not_found",
        message: `capture not found: ${req.captureId}`
      });
    }

    // Video captures don't go through the sharp-based image render
    // pipeline — the Low / Med / High preset model is image-only.
    // Return an empty metrics array so the renderer hooks
    // (`usePresetRenderMetrics`) resolve to a no-op for video rather
    // than logging "Input file contains unsupported image format"
    // every time the float-over loads a clip.
    if (record.kind === "video") {
      return ok({ metrics: [] });
    }

    try {
      const strategy = await getActiveExportStrategy();
      const rendered = await Promise.all(
        COPY_PRESETS.map((preset) => renderPresetFile(record, preset, strategy))
      );
      return ok({
        metrics: rendered.map(({ path: _path, ...metric }) => metric)
      });
    } catch (cause) {
      log.error("preset metrics failed", {
        captureId: req.captureId,
        message: cause instanceof Error ? cause.message : String(cause)
      });
      return err({
        kind: "render",
        code: "preset_metrics_failed",
        message: cause instanceof Error ? cause.message : String(cause),
        cause
      });
    }
  });

  // Synthetic ingest path — DEV only. The dev seeder dispatches this
  // to populate large datasets through the live command-bus chain so
  // DB page packing, index maintenance, and broadcast cost reflect
  // production behavior. Production builds: this branch tree-shakes
  // out (electron-vite statically replaces `import.meta.env.DEV`).
  // Every row becomes a real v2 bundle; see synthetic-ingest.ts.
  if (import.meta.env.DEV) {
    bus.register("capture:ingest", async (req) => {
      try {
        const record = await ingestSyntheticCapture(req);
        broadcastCapturesChanged([record.id]);
        return ok({ record, isNew: true });
      } catch (cause) {
        return err({
          kind: "capture",
          code: "ingest_failed",
          message: cause instanceof Error ? cause.message : String(cause),
          cause
        });
      }
    });
  }
}

async function writeClipboardImageToTempPng(): Promise<
  | { ok: true; tempPath: string; devicePixelRatio: number }
  | {
      ok: false;
      code:
        | "no_image"
        | "unsupported_image"
        | "clipboard_file_unavailable"
        | WindowsClipboardImageErrorCode;
      message: string;
      cause?: unknown;
    }
> {
  const decodeFailures: RawClipboardDecodeFailure[] = [];
  const snapshot = await readClipboard();

  // Prefer the raw image flavors on the pasteboard. A PNG flavor is stored
  // verbatim — no re-encode inflation (the source 612 KB PNG stays 612 KB,
  // not the ~707 KB a round-trip through Chromium's encoder produces) and
  // the `pHYs` density survives so we can recover the Retina scale. TIFF /
  // JPEG are encoded to PNG, but we still read their resolution for the
  // DPR. Only when no raw flavor decodes do we fall back to the decoded
  // bitmap (`readImage().toPNG()`), which inflates and drops DPI.
  const decodedBuffer = await writeFirstDecodableClipboardBufferToPng({
    formats: snapshot.formats,
    readBuffer: (format) => snapshot.readBuffer(format),
    makeTempPath: makeClipboardTempPngPath
  });
  if (decodedBuffer.ok) {
    return decodedBuffer;
  }
  decodeFailures.push(...decodedBuffer.failures);

  // Explorer CF_HDROP and Finder/file:// URLs are candidate-discovery
  // mechanisms only. Both cross the same verified-file boundary, which opens
  // once, bounds the read, and returns a stable byte snapshot. Never reopen a
  // validated pathname here: doing so would restore a TOCTOU window.
  const fileResult = await clipboardImageFilePath(snapshot);
  let fileReadFailure: Exclude<WindowsClipboardImageReadResult, { ok: true }> | null = null;
  if (!fileResult.ok) {
    if (fileResult.error.terminal) {
      return {
        ok: false,
        code: fileResult.error.code,
        message: fileResult.error.message,
        ...(fileResult.error.cause !== undefined ? { cause: fileResult.error.cause } : {})
      };
    }
    fileReadFailure = fileResult;
  } else if (fileResult.path !== null) {
    let fileBytes: Buffer;
    try {
      fileBytes = await readSafePastedFile(fileResult.path, {
        maxBytes: PASTE_IMAGE_MAX_BYTES
      });
    } catch (cause) {
      const refusal =
        cause instanceof UnsafePastedFileError
          ? { code: cause.code, message: cause.sanitizedMessage }
          : {
              code: "read_failed",
              message: "The clipboard image file is unavailable."
            };
      log.warn("clipboard image file unavailable", { code: refusal.code });
      return {
        ok: false,
        code: "clipboard_file_unavailable",
        message: refusal.message
      };
    }

    try {
      const ingested = await ingestImageBufferToTempPng(fileBytes, makeClipboardTempPngPath);
      return { ok: true, ...ingested };
    } catch {
      // The clipboard file's absolute path is private. Do not retain the
      // decoder's error object: mocks and platform decoders can include
      // their source label in the message. A stable label/code gives the
      // renderer enough context without smuggling the path through `cause`.
      log.warn("clipboard image file decode failed", { code: "decode_failed" });
      decodeFailures.push({
        source: "clipboard file",
        cause: { code: "decode_failed" }
      });
    }
  }

  // Last resort: the decoded bitmap. This re-encodes via Chromium and
  // can't recover the source DPI, so the scale defaults to 1×.
  const image = await snapshot.readImage();
  if (!image.isEmpty()) {
    const size = image.getSize();
    validateSafeRgbaRasterDimensions(size.width, size.height);
    const pngBytes = image.toPNG();
    if (pngBytes.byteLength > PASTE_IMAGE_MAX_BYTES) {
      throw new Error("clipboard image exceeds encoded size cap");
    }
    const ingested = await ingestImageBufferToTempPng(
      pngBytes,
      makeClipboardTempPngPath
    );
    return { ok: true, ...ingested };
  }

  if (decodeFailures.length > 0) {
    return unsupportedClipboardImage(decodeFailures);
  }
  if (fileReadFailure !== null) {
    return {
      ok: false,
      code: fileReadFailure.error.code,
      message: fileReadFailure.error.message,
      ...(fileReadFailure.error.cause !== undefined
        ? { cause: fileReadFailure.error.cause }
        : {})
    };
  }
  return {
    ok: false,
    code: "no_image",
    message: "The clipboard does not currently contain an image or image file."
  };
}

function unsupportedClipboardImage(failures: RawClipboardDecodeFailure[]): {
  ok: false;
  code: "unsupported_image";
  message: string;
  cause: unknown;
} {
  const sanitizedFailures = failures.map((failure) => ({
    source: failure.source,
    cause: { code: "decode_failed" }
  }));
  return {
    ok: false,
    code: "unsupported_image",
    message: `Could not decode clipboard image formats: ${sanitizedFailures
      .map((failure) => failure.source)
      .join(", ")}`,
    cause: sanitizedFailures
  };
}

async function makeClipboardTempPngPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-clipboard-"));
  return join(dir, `${Date.now()}.png`);
}

async function clipboardImageFileUrlPath(snapshot: ClipboardSnapshot): Promise<string | null> {
  const candidates: string[] = [];
  try {
    const bookmark = await snapshot.readBookmark();
    if (bookmark !== null && bookmark.url.length > 0) candidates.push(bookmark.url);
  } catch {
    // Fall through to plain text / raw pasteboard formats.
  }

  for (const format of CLIPBOARD_FILE_URL_FORMATS) {
    try {
      const value = (await snapshot.readBuffer(format)).toString("utf8");
      if (value.length > 0) candidates.push(value);
    } catch {
      // A flavor that vanished between the listing and the read.
    }
  }

  const text = await snapshot.readText();
  if (text.length > 0) candidates.push(text);

  for (const candidate of candidates) {
    const path = fileUrlCandidateToPath(candidate);
    if (path !== null) return path;
  }
  return null;
}

/**
 * Resolve one clipboard image-file candidate without asking Electron to
 * interpret CF_HDROP. Native discovery returns a pathname only; verified,
 * bounded reading remains exclusively owned by readSafePastedFile above.
 */
async function clipboardImageFilePath(
  snapshot: ClipboardSnapshot
): Promise<WindowsClipboardImageReadResult> {
  const windowsResult = await readWindowsClipboardImageFile();
  if (windowsResult.ok && windowsResult.path !== null) return windowsResult;
  if (!windowsResult.ok && windowsResult.error.terminal) return windowsResult;

  const fileUrlPath = await clipboardImageFileUrlPath(snapshot);
  if (fileUrlPath !== null && isSupportedClipboardImagePath(fileUrlPath)) {
    return { ok: true, path: fileUrlPath };
  }
  return windowsResult;
}

function fileUrlCandidateToPath(candidate: string): string | null {
  const first = candidate
    .replaceAll("\0", "")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (first === undefined || !first.toLowerCase().startsWith("file://")) return null;
  try {
    return fileURLToPath(first);
  } catch {
    return null;
  }
}

async function snapshotRasterDimensions(
  source: SnapshotRasterLease["source"]
): Promise<{ width: number; height: number }> {
  if (source.kind === "rgba8") return { width: source.width, height: source.height };
  const metadata = await sharp(source.filePath).metadata();
  return { width: metadata.width ?? 0, height: metadata.height ?? 0 };
}

function sharpForSnapshotRaster(source: SnapshotRasterLease["source"]) {
  return source.kind === "rgba8"
    ? sharp(source.data, {
        raw: { width: source.width, height: source.height, channels: 4 }
      })
    : sharp(source.filePath);
}

/** How many set items are cropped at once. Each crop of a PNG-backed
 *  snapshot decodes the whole display, and a set may hold up to
 *  MAX_SELECTOR_EXTENTS picks, so this bounds peak memory while still
 *  overlapping the work. */
const CAPTURE_SET_CROP_CONCURRENCY = 3;

/**
 * Save a multi-pick selection as a SET: one capture per pick, in pick
 * order. Geometry is `planCaptureSet` (capture/capture-set.ts); this is
 * the I/O.
 *
 * Every item is cropped (a few at a time, from the frozen snapshots)
 * before anything is saved, so a crop failure saves nothing — the
 * Library never gets half a set. Pick #1 is then saved first and the
 * float-over opens on it before the rest are written (copy → paste does
 * not wait on them); the rest land in the toast's recent-snaps rail as
 * they persist. A later item that fails to save is logged and skipped:
 * the items before it are real captures and stay.
 */
async function captureSelectionAsSet(args: {
  selection: Extract<SelectorResult, { ok: true }>;
  /** Every frozen snapshot this selection owns, by display. */
  snapshotIdByDisplay: ReadonlyMap<number, string>;
  cursorSamplePromise: Promise<CursorSample | null> | null;
  releaseSnapshots: () => void;
  tearDownSelector: () => Promise<void>;
}): Promise<Result<InteractiveCaptureOutcome, PwrSnapError>> {
  const { selection, snapshotIdByDisplay, cursorSamplePromise } = args;
  const displays = screen.getAllDisplays();
  // Settled before the selector showed (or dropped), so this is no wait.
  const cursorPoint = cursorSamplePromise === null ? null : await cursorSamplePromise;
  const items = planCaptureSet({
    picks: captureSetPicks(selection.extents ?? [], selection.extentWindowIds),
    displays: displays.map((d) => ({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor })),
    snapshotDisplayIds: new Set(snapshotIdByDisplay.keys()),
    preferDisplayId: selection.displayId,
    cursor: cursorPoint === null ? null : { x: cursorPoint.posX, y: cursorPoint.posY }
  });
  const liveWindowsPromise = items.some((item) => item.windowId !== null) ? listWindows() : null;

  type Cropped = { item: CaptureSetItem; tempPath: string; scaleFactor: number };
  type CropOutcome =
    | { ok: true; cropped: Cropped }
    | { ok: false; reason: string; message: string };
  const cropItem = async (item: CaptureSetItem): Promise<CropOutcome> => {
    const homeSnapshotId = snapshotIdByDisplay.get(item.displayId)!;
    if (item.extraDisplayIds.length === 0) {
      // On one display: the exact crop a lone pick of this rect takes,
      // recorded at the density a lone pick records.
      const result = await cropScreenSnapshot(homeSnapshotId, item.rect, item.displayId);
      if (!result.ok) return result;
      const scaleFactor = displayScaleFactorForId(displays, item.displayId);
      return { ok: true, cropped: { item, tempPath: result.tempPath, scaleFactor } };
    }
    // A window straddling a seam: its own rect is the box.
    const result = await cropAcrossDisplaySnapshots(
      [item.displayId, ...item.extraDisplayIds].map((displayId) => ({
        displayId,
        screenSnapshotId: snapshotIdByDisplay.get(displayId)!
      })),
      item.rect,
      undefined
    );
    if (!result.ok) return result;
    return {
      ok: true,
      cropped: { item, tempPath: result.tempPath, scaleFactor: result.scaleFactor }
    };
  };
  // Bounded fan-out over frozen snapshots; results keep pick order.
  const outcomes: CropOutcome[] = new Array(items.length);
  let nextItem = 0;
  await Promise.all(
    Array.from({ length: Math.min(CAPTURE_SET_CROP_CONCURRENCY, items.length) }, async () => {
      while (nextItem < items.length) {
        const index = nextItem;
        nextItem += 1;
        outcomes[index] = await cropItem(items[index]!);
      }
    })
  );
  args.releaseSnapshots();

  const cropped = outcomes.flatMap((o) => (o.ok ? [o.cropped] : []));
  const discard = async (rest: readonly Cropped[]): Promise<void> => {
    for (const c of rest) await unlink(c.tempPath).catch(() => undefined);
  };
  const failure: { reason: string; message: string } | null =
    items.length === 0
      ? { reason: "validation", message: "no pick overlaps a captured display" }
      : (outcomes.find((o): o is Extract<CropOutcome, { ok: false }> => !o.ok) ?? null);
  if (failure !== null) {
    log.warn("capture set crop failed — nothing saved", {
      items: items.length,
      cropped: cropped.length,
      reason: failure.reason
    });
    await discard(cropped);
    setFloatOverState({ kind: "cancel" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await args.tearDownSelector();
    return err({ kind: "capture", code: failure.reason, message: failure.message });
  }

  // Pixels are in hand: drop the selector before any file write.
  await args.tearDownSelector();
  const selectedWindows = indexWindowSnapshot(selection.windowListSnapshot);
  const liveWindows = liveWindowsPromise === null ? null : indexWindowSnapshot(await liveWindowsPromise);
  const setId = cropped.length >= 2 ? nanoid(16) : null;
  const records: CaptureRecord[] = [];
  for (let i = 0; i < cropped.length; i += 1) {
    const { item, tempPath, scaleFactor } = cropped[i]!;
    let cursorLayer: CursorLayerPlacement | undefined;
    if (item.cursor) {
      // A one-display crop starts at the rect clamped to its display; a
      // cross-display canvas starts at the rect's own origin.
      const display = displays.find((d) => d.id === item.displayId);
      const origin =
        item.extraDisplayIds.length === 0 && display !== undefined
          ? intersectRects(item.rect, displayRect(display))
          : item.rect;
      if (origin !== null) {
        cursorLayer = await resolveCursorLayerForRect(cursorSamplePromise, origin, scaleFactor);
      }
    }
    const snappedWindowId = item.windowId ?? undefined;
    const persisted = await persistAndBroadcast(
      tempPath,
      resolveSelectionSourceApp(item.rect, snappedWindowId, selectedWindows),
      {
        devicePixelRatio: scaleFactor,
        cursorLayer,
        sourceWindowTitle:
          liveWindows === null || snappedWindowId === undefined
            ? null
            : resolveSelectedWindowTitle(snappedWindowId, selectedWindows, liveWindows),
        ...(setId === null ? {} : { set: { setId, setIndex: i } })
      }
    );
    if (!persisted.ok) {
      if (records.length === 0) {
        // Pick #1 did not save (e.g. Documents access denied): the rest
        // would meet the same wall. Park the idle toast and report it.
        await discard(cropped.slice(i + 1));
        setFloatOverState({ kind: "cancel" });
        return persisted;
      }
      log.warn("capture set item failed to save — skipped", {
        pickIndex: item.pickIndex,
        code: persisted.error.code
      });
      continue;
    }
    records.push(persisted.value);
    if (records.length === 1) {
      setFloatOverState({
        kind: "show-loaded",
        captureId: persisted.value.id,
        record: persisted.value
      });
    }
  }
  log.info("capture set saved", { picks: items.length, saved: records.length });
  return ok<InteractiveCaptureOutcome>({ kind: "snap", record: records[0]!, set: records });
}

/**
 * Crop the frozen-screen snapshot at `rect`. The snapshot is in
 * PHYSICAL pixels (logical * display.scaleFactor); `rect` is in
 * display logical pixels in global coords. We translate to snapshot-
 * local coords (subtract display.bounds.x/y), scale into physical,
 * clamp to the snapshot's actual dimensions (sharp's extract is
 * intolerant of off-by-one bleed past the edge), then write out.
 *
 * Returns the same {ok, tempPath, displayId} | error envelope shape
 * as captureRegion so the caller path stays identical.
 */
type CropResult =
  | { ok: true; tempPath: string; displayId: number; scaleFactor?: number }
  | Extract<CaptureRegionResult, { ok: false }>;

/**
 * Crop a selection that reaches across several displays' frozen
 * snapshots, as one image: the union box at the sharpest contributing
 * scale factor, each display's piece resized to it, transparent where no
 * display is, and — given `extents` — transparent outside the picks.
 *
 * Geometry lives in `planMultiDisplayComposite`
 * (capture/multi-display-selection.ts); this is the I/O around it.
 */
async function cropAcrossDisplaySnapshots(
  parts: readonly { displayId: number; screenSnapshotId: string }[],
  rect: Rect,
  extents: readonly Rect[] | undefined
): Promise<
  | { ok: true; tempPath: string; displayId: number; scaleFactor: number }
  | { ok: false; reason: "validation" | "error"; message: string }
> {
  if (rect.w <= 0 || rect.h <= 0) {
    return { ok: false, reason: "validation", message: "rect.w and rect.h must be positive" };
  }
  const displays = screen.getAllDisplays();
  const leases: SnapshotRasterLease[] = [];
  try {
    // Every requested display must still be there with its snapshot: a
    // part that vanished would leave a transparent hole where the user
    // saw pixels, so fail the way the one-display crop does instead.
    const acquired = await Promise.all(
      parts.map(async (part) => {
        const display = displays.find((d) => d.id === part.displayId);
        const lease =
          display === undefined ? null : await acquireSnapshotRaster(part.screenSnapshotId, "crop");
        if (lease !== null) leases.push(lease);
        return { display, lease };
      })
    );
    const sources: Array<CompositeSource & { lease: SnapshotRasterLease }> = [];
    for (const { display, lease } of acquired) {
      if (display === undefined || lease === null) {
        return { ok: false, reason: "error", message: "screen snapshot is no longer available" };
      }
      sources.push({
        displayId: display.id,
        bounds: display.bounds,
        scaleFactor: display.scaleFactor,
        snapshot: await snapshotRasterDimensions(lease.source),
        lease
      });
    }
    const homeDisplayId = parts[0]?.displayId ?? 0;
    const plan = planMultiDisplayComposite({
      rect,
      ...(extents !== undefined ? { extents } : {}),
      sources
    });
    if (plan === null) {
      return {
        ok: false,
        reason: "validation",
        message: "selection does not overlap any captured display"
      };
    }
    // Independent decodes; run them together on the commit path.
    const composites: OverlayOptions[] = await Promise.all(
      plan.layers.map(async (layer) => {
        const source = sources.find((candidate) => candidate.displayId === layer.displayId)!;
        const piece = await sharpForSnapshotRaster(source.lease.source)
          .extract(layer.extract)
          .resize(layer.resize.width, layer.resize.height, { fit: "fill" })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        return {
          input: piece.data,
          raw: { width: piece.info.width, height: piece.info.height, channels: 4 as const },
          left: layer.left,
          top: layer.top
        };
      })
    );
    if (plan.mask !== null) {
      // Same union-shaped alpha mask the one-display extent crop uses.
      const mask = Buffer.alloc(plan.width * plan.height * 4, 0);
      for (const box of plan.mask) {
        for (let row = 0; row < box.height; row += 1) {
          const start = ((box.top + row) * plan.width + box.left) * 4;
          mask.fill(255, start, start + box.width * 4);
        }
      }
      composites.push({
        input: mask,
        raw: { width: plan.width, height: plan.height, channels: 4 },
        blend: "dest-in"
      });
    }
    const dir = await mkdtemp(join(tmpdir(), "pwrsnap-crop-"));
    const tempPath = join(dir, `${Date.now()}.png`);
    await sharp({
      create: {
        width: plan.width,
        height: plan.height,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      }
    })
      .composite(composites)
      .png({ palette: false })
      .toFile(tempPath);
    return { ok: true, tempPath, displayId: homeDisplayId, scaleFactor: plan.scale };
  } catch (cause) {
    log.warn("cross-display snapshot crop failed", {
      message: cause instanceof Error ? cause.message : String(cause),
      rect,
      displays: parts.map((part) => part.displayId)
    });
    return {
      ok: false,
      reason: "error",
      message: cause instanceof Error ? cause.message : String(cause)
    };
  } finally {
    for (const lease of leases) await lease.release();
  }
}

async function cropScreenSnapshot(
  snapshotId: string,
  rect: Rect,
  displayId: number
): Promise<
  | { ok: true; tempPath: string; displayId: number }
  | { ok: false; reason: "validation" | "error"; message: string }
> {
  const display = screen.getAllDisplays().find((d) => d.id === displayId);
  if (display === undefined) {
    return { ok: false, reason: "validation", message: `unknown display id: ${displayId}` };
  }
  if (rect.w <= 0 || rect.h <= 0) {
    return { ok: false, reason: "validation", message: "rect.w and rect.h must be positive" };
  }
  const scaleError = degenerateScaleMessage(display.scaleFactor);
  if (scaleError !== null) {
    return { ok: false, reason: "validation", message: scaleError };
  }

  let lease: SnapshotRasterLease | null = null;
  try {
    lease = await acquireSnapshotRaster(snapshotId, "crop");
    if (lease === null) {
      return { ok: false, reason: "error", message: "screen snapshot is no longer available" };
    }
    const { width: snapshotWidth, height: snapshotHeight } = await snapshotRasterDimensions(
      lease.source
    );
    // Geometry via `planExtentMask` with the rect as its own single
    // extent, so the plain crop and the masked crop share ONE rounding
    // rule and ONE clamping rule. They used to have two, and the copy
    // living here was the un-fixed one: it derived the far edge as
    // `round(left) + round(w)` (a fractional-scale seam), clamped the
    // origin to `width - 1` while the far edge clamped to `width` (a
    // 1-px sliver for a box wholly off-screen, instead of an error),
    // and had no zero-scale guard. Because the HUD's Windows/Rectangle
    // toggle routes between the two functions, the same pick could
    // produce two different images depending on which was selected.
    const plan = planExtentMask({
      rect,
      extents: [rect],
      displayOrigin: { x: display.bounds.x, y: display.bounds.y },
      scaleFactor: display.scaleFactor,
      snapshot: { width: snapshotWidth, height: snapshotHeight }
    });
    if (plan === null) {
      return {
        ok: false,
        reason: "validation",
        message: "rect does not overlap the captured display"
      };
    }
    const dir = await mkdtemp(join(tmpdir(), "pwrsnap-crop-"));
    const tempPath = join(dir, `${Date.now()}.png`);
    const pipeline = sharpForSnapshotRaster(lease.source);
    await pipeline.extract(plan.box).png().toFile(tempPath);
    return { ok: true, tempPath, displayId };
  } catch (cause) {
    log.warn("snapshot crop failed", {
      message: cause instanceof Error ? cause.message : String(cause),
      rect,
      displayId
    });
    return {
      ok: false,
      reason: "error",
      message: cause instanceof Error ? cause.message : String(cause)
    };
  } finally {
    await lease?.release();
  }
}

/**
 * A display can report a zero / non-finite `scaleFactor` during a
 * hot-plug or metrics-changed race. `planExtentMask` rejects it, but
 * every one of its null returns collapses to a single caller message,
 * so the failure surfaced as "no extent overlapped the captured
 * region" — pointing triage at the user's pick instead of at display
 * metrics. Returns null when the factor is usable.
 */
function degenerateScaleMessage(scaleFactor: number): string | null {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    return `display reported an unusable scale factor: ${String(scaleFactor)}`;
  }
  return null;
}

/**
 * Multi-window crop: the union box of `extents`, with everything
 * OUTSIDE those extents transparent.
 *
 * This is a mask over the frozen screen, not a per-window capture. Each
 * extent is a plain rectangle on the snapshot, so whatever was
 * composited on top of a picked window at freeze time comes along —
 * exactly what the picker showed under its dim mask. Fetching a
 * window's own backing buffer (so it can be captured through an
 * occluder) is a different feature and deliberately not this one.
 *
 * The geometry lives in `planExtentMask` (capture/extent-mask.ts) so it
 * can be tested without sharp; this function is the I/O around it.
 * Returns the same envelope as `cropScreenSnapshot` so the caller path
 * stays identical.
 */
async function cropScreenSnapshotExtents(
  snapshotId: string,
  rect: Rect,
  extents: readonly Rect[],
  displayId: number
): Promise<
  | { ok: true; tempPath: string; displayId: number }
  | { ok: false; reason: "validation" | "error"; message: string }
> {
  const display = screen.getAllDisplays().find((d) => d.id === displayId);
  if (display === undefined) {
    return { ok: false, reason: "validation", message: `unknown display id: ${displayId}` };
  }
  // Same rect precondition the single-rect crop enforces. Without it a
  // degenerate union box falls through to the extent check below and
  // gets reported as a bad PICK, sending triage at the wrong thing.
  if (rect.w <= 0 || rect.h <= 0) {
    return { ok: false, reason: "validation", message: "rect.w and rect.h must be positive" };
  }
  const scaleError = degenerateScaleMessage(display.scaleFactor);
  if (scaleError !== null) {
    return { ok: false, reason: "validation", message: scaleError };
  }

  let lease: SnapshotRasterLease | null = null;
  try {
    lease = await acquireSnapshotRaster(snapshotId, "crop");
    if (lease === null) {
      return { ok: false, reason: "error", message: "screen snapshot is no longer available" };
    }
    // Dimensions come from the PNG header, NOT from decoding the frame.
    // The first version decoded the whole display into a raw RGBA
    // Buffer (~59 MB at 5120×2880, ~81 MB at 6K) and then extracted
    // every layer out of it into its OWN buffer, holding all of them
    // until `composite` ran. That is O(N) full-size buffers in the main
    // process, on the latency path the user watches, and
    // MAX_SELECTOR_EXTENTS caps the COUNT of extents, not their area —
    // so a handful of maximized picks reached hundreds of MB and the
    // 64-extent ceiling reached multiple GB.
    const { width: snapshotWidth, height: snapshotHeight } = await snapshotRasterDimensions(
      lease.source
    );
    const plan = planExtentMask({
      rect,
      extents,
      displayOrigin: { x: display.bounds.x, y: display.bounds.y },
      scaleFactor: display.scaleFactor,
      snapshot: { width: snapshotWidth, height: snapshotHeight }
    });
    if (plan === null) {
      return {
        ok: false,
        reason: "validation",
        message: "no extent overlapped the captured region"
      };
    }

    // One alpha mask for the whole canvas instead of one buffer per
    // extent: opaque inside the kept rectangles, transparent between
    // them. `dest-in` keeps the base wherever the mask is opaque, which
    // is union-shaped — overlapping picks reinforce rather than cancel,
    // the same reason the picker's preview uses an SVG <mask> and not
    // an even-odd path. Cost is now box-sized and flat in N.
    const { width: boxW, height: boxH } = plan.box;
    const mask = Buffer.alloc(boxW * boxH * 4, 0);
    for (const layer of plan.layers) {
      const runBytes = layer.extract.width * 4;
      for (let row = 0; row < layer.extract.height; row += 1) {
        const start = ((layer.top + row) * boxW + layer.left) * 4;
        // Every channel is 0xff inside a kept rectangle, so one byte
        // fill per row covers RGB and alpha together.
        mask.fill(255, start, start + runBytes);
      }
    }

    const dir = await mkdtemp(join(tmpdir(), "pwrsnap-crop-"));
    const tempPath = join(dir, `${Date.now()}.png`);
    const pipeline = sharpForSnapshotRaster(lease.source);
    await pipeline
      .extract(plan.box)
      .ensureAlpha()
      .composite([
        {
          input: mask,
          raw: { width: boxW, height: boxH, channels: 4 },
          blend: "dest-in"
        }
      ])
      // palette:false forces 32-bit truecolor+alpha. An 8-bit colormap
      // would quantize the kept pixels AND is the same trap compose-tree
      // documents for exports.
      .png({ palette: false })
      .toFile(tempPath);
    return { ok: true, tempPath, displayId };
  } catch (cause) {
    log.warn("snapshot extent crop failed", {
      message: cause instanceof Error ? cause.message : String(cause),
      rect,
      extentCount: extents.length,
      displayId
    });
    return {
      ok: false,
      reason: "error",
      message: cause instanceof Error ? cause.message : String(cause)
    };
  } finally {
    await lease?.release();
  }
}

async function renderPresetFile(
  record: CaptureRecord,
  preset: RenderPreset,
  strategy: ExportStrategy
): Promise<CapturePresetMetric & { path: string }> {
  const targetWidth = targetWidthForImagePreset(preset, record, strategy);
  const scale = Math.min(1, targetWidth / Math.max(1, record.width_px));
  const result = await resolveImagePresetFile(record, preset, strategy);

  return {
    preset,
    path: result.path,
    widthPx: Math.round(record.width_px * scale),
    heightPx: Math.round(record.height_px * scale),
    byteSize: result.byteSize,
    fromCache: result.fromCache
  };
}

/** Total countdown length, in seconds. Matches the "Timed (5s)" label
 *  in the tray + hotkeys page. */
const TIMED_CAPTURE_SECONDS = 5;

/** Module-level guard against overlapping timed captures. Clicking the
 *  tray button a second time while a countdown is running returns an
 *  error instead of stacking a parallel timer. */
let timedDelayInFlight = false;

/**
 * Hold for `TIMED_CAPTURE_SECONDS` while ticking the countdown next to
 * the menubar tray icon. Returns `ok(undefined)` once the timer
 * elapses; the caller (`capture:interactive` for `mode === "timed"`)
 * then drops straight into the normal `pickRegion` path so the user
 * gets the same auto picker as Quick Capture — only against a screen
 * that may now have menus / dropdowns / the PwrSnap tray open.
 *
 * No window is shown for the countdown; `tray.setTitle` writes text
 * next to the menubar icon, which doesn't take key focus and so can't
 * collapse the very UI the user is trying to capture.
 */
async function runTimedDelay(): Promise<Result<void, PwrSnapError>> {
  if (timedDelayInFlight) {
    return err({
      kind: "capture",
      code: "timed_in_progress",
      message: "A timed capture is already counting down."
    });
  }
  timedDelayInFlight = true;
  // Dismiss the tray popover immediately on click — mirrors how
  // clicking Region / Window / Quick Capture in the tray naturally
  // dismisses it (the selector that opens steals focus and the tray
  // blur-dismisses). For timed mode no selector is coming for 5 s,
  // so we dismiss explicitly. The user is free to re-open the tray
  // (or any other transient UI) during the countdown — that's the
  // entire point of the timer. `keepPwrSnapChrome` on the eventual
  // pickRegion call preserves whatever they opened.
  hideTrayPopoverIfVisible();
  try {
    for (let remaining = TIMED_CAPTURE_SECONDS; remaining > 0; remaining--) {
      setTrayCountdown(String(remaining));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return ok(undefined);
  } finally {
    setTrayCountdown(null);
    timedDelayInFlight = false;
  }
}

/** Pre-selector wait budget for the cursor sample (interactive path).
 *  Warm helper spawns land in ~30-80ms; the budget only bites on a
 *  cold first spawn, where we prefer "no cursor layer once" over
 *  delaying the selector further or sampling our own crosshair. */
const CURSOR_SAMPLE_PRE_SELECTOR_BUDGET_MS = 350;

async function persistAndBroadcast(
  tempPath: string,
  sourceApp: CaptureSource,
  options: {
    devicePixelRatio?: number | undefined;
    cursorLayer?: CursorLayerPlacement | undefined;
    sourceWindowTitle?: string | null | undefined;
    set?: { setId: string; setIndex: number } | undefined;
  } = {}
): Promise<Result<CaptureRecord, PwrSnapError>> {
  return persistStillCapture(tempPath, sourceApp, options);
}

/**
 * Resolve which display to capture for Full Screen. Omitting `displayId`
 * (or passing `undefined`) means "the display the cursor is on right
 * now" — the renderer doesn't enumerate displays. Any id that resolves
 * to a real display is used as-is; anything else (stale id from a
 * hotplugged setup, or the legacy 0-sentinel from older callers) falls
 * back to the cursor's display so the capture still succeeds.
 *
 * `Display.id === 0` is treated as the legacy sentinel rather than a
 * real id — Electron's documented values are positive integers
 * (`screen.getPrimaryDisplay().id`), and accepting 0 as a real id would
 * also accidentally accept a stale numeric default.
 */
function resolveFullScreenDisplayId(displayId: number | undefined): number {
  const all = screen.getAllDisplays();
  if (
    displayId !== undefined &&
    displayId !== 0 &&
    all.some((d) => d.id === displayId)
  ) {
    return displayId;
  }
  const cursorPoint = screen.getCursorScreenPoint();
  return screen.getDisplayNearestPoint(cursorPoint).id;
}

/**
 * Best-effort unlink of caller-owned screencapture temp files. Used by
 * the stitched All-Screens path which owns N per-display PNGs that
 * sharp consumes during composite — leaving them behind would leak
 * one tmpdir per invocation until the boot-time `sweepStaleTempFiles()`
 * reaps them. Errors are swallowed: a missing file is the success
 * case for cleanup; other errors are out of our control here and the
 * stale-temp sweep is the backstop.
 */
async function unlinkTempPaths(paths: readonly string[]): Promise<void> {
  await Promise.allSettled(paths.map((p) => unlink(p)));
}

/**
 * Drop the tray popover and park the float-over before a no-selector
 * capture (Full Screen / All Screens). Both PwrSnap surfaces would
 * otherwise be in the captured framebuffer. A 50ms compositor flush
 * matches the timing the cancel branch of `capture:interactive` uses
 * for the float-over → selector handoff (line 169) — long enough for
 * the WindowServer to finish the hide, short enough that the user
 * doesn't perceive lag between click and shutter.
 */
type ScreenGrabCommand = "capture:fullScreen" | "capture:allScreens";

/**
 * One no-selector screen grab (Full Screen, All Screens) at a time, in
 * the order they were asked for. Each grab hides PwrSnap's chrome, shoots,
 * saves, then opens its toast. Two overlapping grabs (a hotkey pressed
 * twice, or a hotkey and a tray click) interleaved those steps: the first
 * run's toast opened while the second was still shooting, so the toast
 * landed in the second run's capture. Queued, the second grab starts after
 * the first has finished and hides that toast before it shoots. A failed
 * or throwing grab never blocks the queue.
 */
let screenGrabQueue: Promise<unknown> = Promise.resolve();
function oneScreenGrabAtATime<C extends ScreenGrabCommand>(
  handler: CommandHandler<C>
): CommandHandler<C> {
  return (req, ctx) => enqueueScreenGrab(() => handler(req, ctx));
}

function enqueueScreenGrab<T>(grab: () => Promise<T>): Promise<T> {
  const run = screenGrabQueue.then(grab);
  screenGrabQueue = run.catch(() => undefined);
  return run;
}

async function captureSelectedGnomeWindow(
  selection: Extract<SelectorResult, { ok: true }>, local: boolean
): Promise<CropResult> {
  const failure = {
    ok: false, reason: "validation",
    message: "The window changed or GNOME couldn’t return its frame. Try Quick Capture and drag over the area."
  } as const;
  if (!local || selection.snappedWindowId === undefined) return failure;
  const target = findWindowById(selection.windowListSnapshot, selection.snappedWindowId);
  if (!target?.gnome) return failure;
  try {
    const frame = await grabGnomeWindow(target, selection.displayId);
    if (!frame) return failure;
    const live = await gnomeWindowList(selection.displayId);
    if (!sameGnomeTarget(target, live?.windows.find(w => w.windowId === target.windowId))) return failure;
    const { tempPath } = await ingestImageBufferToTempPng(frame.png, async () => {
      const dir = await mkdtemp(join(tmpdir(), "pwrsnap-screen-"));
      return join(dir, "window.png");
    });
    return { ok: true, tempPath, displayId: selection.displayId, scaleFactor: frame.scaleFactor };
  } catch {
    return failure;
  }
}

// Reserve before joining the grab queue. A second command during a
// portal prompt must not open another prompt after the first is dismissed.
async function withSystemPicker<T>(
  pick: () => Promise<Result<T, PwrSnapError>>
): Promise<Result<T, PwrSnapError>> {
  const release = tryAcquireWindowPicker();
  if (release === null) {
    return err({ kind: "capture", code: "cancelled", message: "A capture picker is already open" });
  }
  try {
    return await pick();
  } finally {
    release();
  }
}

// A null result continues into PwrSnap's own selector. Release the lease
// before selector admission and never overlap another interactive picker.
async function routeWindowSnapping(
  request: SnappingRequest
): Promise<Result<InteractiveCaptureOutcome, PwrSnapError> | null> {
  const route = await withSystemPicker(async () => {
    // Reserve before asynchronous preflight. Otherwise a delayed socket
    // reply can open a selector after a newer request was cancelled.
    const settings = await readDesktopSettings().catch(() => null);
    const alreadyPrompted = settings?.recording.windowSnappingPrompted === true;
    if (request === "quick") {
      const displays = screen.getAllDisplays();
      if (!settings || displays.length !== 1 || !(await needsSnappingSetup(alreadyPrompted, displays[0]!.id))) {
        return ok("selector" as const);
      }
    }
    return ok(await offerWindowSnapping(request, alreadyPrompted));
  });
  if (!route.ok) return route;
  if (route.value === "portal") return captureWaylandWindow();
  if (route.value === "cancel") return err({ kind: "capture", code: "cancelled", message: "Capture cancelled." });
  return null;
}

function captureWaylandWindow(): Promise<Result<InteractiveCaptureOutcome, PwrSnapError>> {
  return withSystemPicker<InteractiveCaptureOutcome>(async () => {
    const result = await grabPortalImage("window");
    if (result.ok) return ok({ kind: "snap", record: result.value });
    // Both the native menu and hotkeys dispatch without an error surface.
    if (result.error.code !== "cancelled") {
      await dialog.showMessageBox({
        type: "warning", message: "Couldn’t capture a window",
        detail: result.error.message, buttons: ["OK"]
      });
    }
    return result;
  });
}

// A separate choice made in the native notice or Window action. The
// portal owns the selection, so no global pointer or display is inferred.
function grabPortalImage(
  mode: "capture" | "window"
): Promise<Result<CaptureRecord, PwrSnapError>> {
  return enqueueScreenGrab(async () => {
    try {
      const blocked = await guardScreenCapture() ?? await ensureCapturesDirReady();
      if (blocked) return blocked;
      await hidePwrSnapChromeAndSettle();
      const image = await pickWaylandScreenshot(mode);
      // Screenshot's interactive flag is a hint. ScreenCast verifies
      // exactly one WINDOW stream before the helper reads a frame.
      if (image === null || (mode === "capture" && !(await confirmWaylandScreenshot(image)))) {
        return err({ kind: "capture", code: "cancelled", message: "Screenshot cancelled" });
      }
      const { tempPath, devicePixelRatio } = await ingestImageBufferToTempPng(image, async () => {
        const dir = await mkdtemp(join(tmpdir(), "pwrsnap-screen-"));
        return join(dir, "selection.png");
      });
      const result = await persistAndBroadcast(tempPath, null, { devicePixelRatio });
      if (result.ok) {
        setFloatOverState({ kind: "show-loaded", captureId: result.value.id, record: result.value });
      }
      return result;
    } catch {
      return err({
        kind: "capture", code: "system_picker_failed",
        message: mode === "window"
          ? "Window Capture needs a Wayland portal with window sharing, GJS and GStreamer with PipeWire and PNG support. Try Quick Capture instead."
          : "PwrSnap couldn’t import the system screenshot. Try Capture Full Screen."
      });
    } finally {
      releaseFloatOverDock();
    }
  });
}

/**
 * `capture:fullScreen` / `capture:allScreens` hide PwrSnap's chrome — the
 * float-over's screen-edge dock included — with no selector session
 * around them. A capture that lands opens its toast, which ends the
 * hide; one that fails opens nothing, so the dock is brought back here
 * or it stays down until the next capture. A no-op whenever anything
 * else owns the float-over by then.
 */
function releasingFloatOverDock<C extends ScreenGrabCommand>(
  handler: CommandHandler<C>
): CommandHandler<C> {
  return async (req, ctx) => {
    try {
      return await handler(req, ctx);
    } finally {
      releaseFloatOverDock();
    }
  };
}

async function hidePwrSnapChromeAndSettle(): Promise<void> {
  setFloatOverState({ kind: "cancel", chromeHide: true });
  hideTrayPopoverIfVisible();
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/**
 * Composite N display PNGs onto the virtual-desktop union rect. Each
 * display's PNG arrives at PHYSICAL pixels (logical × scaleFactor),
 * but the union rect is in LOGICAL coords because that's the
 * coordinate space displays sit in. We resize each display's PNG to
 * `display.{w,h} × maxScale` (so a mixed 1×/2× setup ends up at
 * uniform 2× DPI in the output) and composite at the offset within
 * the union rect, also in `× maxScale` pixels. Non-contiguous
 * layouts (gaps between displays) get the transparent canvas
 * underneath — matches what macOS itself produces for `Cmd+Shift+3`
 * across non-contiguous displays.
 */
async function stitchDisplays(
  parts: Array<{ tempPath: string; display: Electron.Display }>
): Promise<{ tempPath: string; scaleFactor: number }> {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxScale = 1;
  for (const { display } of parts) {
    minX = Math.min(minX, display.bounds.x);
    minY = Math.min(minY, display.bounds.y);
    maxX = Math.max(maxX, display.bounds.x + display.bounds.width);
    maxY = Math.max(maxY, display.bounds.y + display.bounds.height);
    maxScale = Math.max(maxScale, display.scaleFactor);
  }
  const unionW = Math.round((maxX - minX) * maxScale);
  const unionH = Math.round((maxY - minY) * maxScale);

  const composites: Array<{ input: Buffer; left: number; top: number }> = [];
  for (const { tempPath, display } of parts) {
    const targetW = Math.round(display.bounds.width * maxScale);
    const targetH = Math.round(display.bounds.height * maxScale);
    const buf = await sharp(tempPath).resize(targetW, targetH).png().toBuffer();
    composites.push({
      input: buf,
      left: Math.round((display.bounds.x - minX) * maxScale),
      top: Math.round((display.bounds.y - minY) * maxScale)
    });
  }

  const dir = await mkdtemp(join(tmpdir(), "pwrsnap-stitch-"));
  const tempPath = join(dir, `${Date.now()}.png`);
  await sharp({
    create: {
      width: unionW,
      height: unionH,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .composite(composites)
    .png()
    .toFile(tempPath);

  return { tempPath, scaleFactor: maxScale };
}
