// IPC channel name constants. Bare `<domain>:<verb>` — no `pwrsnap:`
// prefix (matches PwrAgnt convention).
//
// One central `cmd` channel carries every command-bus dispatch via
// ipcRenderer.invoke('cmd', name, req); transports pick the channel name
// out of the registry. Event channels (server → client broadcasts) use
// the typed map below.

import type {
  AppUpdateStatus,
  CaptureRecord,
  FloatOverDockSide,
  RenderPreset,
  VideoPreset
} from "./protocol";
import type { ContactSheetLayout, ContactSheetSize } from "./contact-sheet";

export const IPC_CMD = "cmd" as const;

/** Renderer -> main native file drag bridge. This cannot flow through
 * ipcRenderer.invoke('cmd') alone because Electron's startDrag needs
 * the sending WebContents from the drag-start event. */
export const IPC_CAPTURE_DRAG_START = "capture:drag-start" as const;

/** Renderer -> main native file drag bridge for VIDEO exports
 *  (GIF / MP4). Same wedge as `IPC_CAPTURE_DRAG_START`: the bus path
 *  can't carry `event.sender.startDrag`, so we use a plain
 *  `ipcRenderer.send` with a payload identifying the
 *  `(captureId, format, preset)` to drag. The main listener
 *  dispatches `video:prepareDrag` on the bus then calls startDrag. */
export const IPC_VIDEO_DRAG_START = "video:drag-start" as const;

/** Renderer -> main native file drag bridge for the Project Asset Cart's
 *  Zip export. Same wedge as the capture/video bridges: the bus path can't
 *  carry `event.sender.startDrag`. The main listener dispatches
 *  `cart:prepareZipDrag` (renders the images + zips them to a temp file)
 *  then calls startDrag with the resulting `.zip`. Payload identifies the
 *  `(captureIds, preset, suggestedName?)` to zip-and-drag. */
export const IPC_CART_ZIP_DRAG_START = "cart:zip-drag-start" as const;

/** Payload for `IPC_CART_ZIP_DRAG_START`. `kind` picks what is dragged: the
 *  Zip (also when absent, the original payload), Copy all's separate PNGs
 *  (`files`), or the contact sheet (`sheet`). */
export type CartDragPayload =
  | { kind?: "zip"; captureIds: string[]; preset: RenderPreset; suggestedName?: string }
  | { kind: "files"; captureIds: string[]; preset: RenderPreset }
  | {
      kind: "sheet";
      captureIds: string[];
      size: ContactSheetSize;
      layout: ContactSheetLayout;
      suggestedName?: string;
    };

/** Renderer -> main native file drag bridge for Burst Review direct exports
 *  (contact sheet, separate PNGs, or Zip) without saving to the Library. */
export const IPC_BURST_DRAG_START = "burst:drag-start" as const;

export type BurstDragPayload =
  | {
      kind: "sheet";
      burstId: string;
      frameIndexes: number[];
      stampTime: boolean;
      pointer?: boolean;
      size: ContactSheetSize;
      layout: ContactSheetLayout;
    }
  | {
      kind: "files" | "zip";
      burstId: string;
      frameIndexes: number[];
      stampTime: boolean;
      pointer?: boolean;
      preset: RenderPreset;
    };

/** Permission guide → main: start dragging the running app bundle. No
 *  payload; main drags the path it resolved itself, and only for the guide
 *  window's own WebContents. */
export const IPC_PERMISSION_GUIDE_DRAG_START = "permissions:guide-drag-start" as const;

export const EVENT_CHANNELS = {
  /** Main → local renderers: one formatted current-session log line. */
  logEntry: "events:logs:entry",
  capturesChanged: "events:captures:changed",
  /**
   * Main → every BrowserWindow: a duplicate family's membership or
   * live/trashed counts changed — a copy was made, or a member was
   * trashed, restored or purged. Payload: `{ familyIds: string[] }`.
   * Separate from `capturesChanged` on purpose: that fires on every
   * annotation edit, and edits never change a family.
   */
  familiesChanged: "events:families:changed",
  /**
   * Main (the capture owner) → every BrowserWindow, relayed across the
   * process split: one background video duplicate's progress or end.
   * Payload: `{ job: CaptureDuplicateJob }`. Throttled while copying;
   * the terminal event is always sent.
   */
  captureDuplicateJob: "events:capture-duplicate:job",
  overlaysChanged: "events:overlays:changed",
  uploadProgress: "events:upload:progress",
  aiRunUpdated: "events:ai-run:updated",
  aiUsageUpdated: "events:ai-usage:updated",
  aiBudgetUpdated: "events:ai-budget:updated",
  /** Agent → every BrowserWindow, relayed across the process split: the
   *  enrichment repair job changed. Payload: `{ job: EnrichmentRepairJob |
   *  null }` (null once a finished job is dismissed). */
  enrichmentRepairJob: "events:enrichment-repair:job",
  /** Agent → every BrowserWindow, relayed across the process split: the
   *  caption model answered again after one or more runs could not reach
   *  it. Payload: `EnrichmentPrimaryRecovery`. A nudge, not state: a
   *  window that misses it has nothing to fetch. */
  enrichmentPrimaryRecovered: "events:enrichment-primary:recovered",
  /** Main → every BrowserWindow: run-scoped GIF/MP4 export progress.
   * Payload type: `VideoExportProgressEvent`. */
  renderProgress: "events:render:progress",
  /**
   * Main → every BrowserWindow: recording-service lifecycle update.
   * Payload type: `RecordingState`. Discriminated union over
   * `phase: "idle" | "preflight" | "countdown" | "recording" |
   *  "stopping" | "processing" | "ready" | "failed"`. Drives the
   * tray's Stop-Recording row, the selector's countdown overlay,
   * and the float-over's video-loaded transition. Renderers that
   * mount mid-flight call `recording:state` once for the snapshot,
   * then subscribe for subsequent transitions. During a take only the
   * HUD receives audio meter and burst count updates on this channel.
   */
  recordingState: "events:recording:state",
  /** Main → tray renderer: work area of the display chosen for its next placement. */
  trayWorkAreaChanged: "events:tray:work-area-changed",
  /**
   * Main → the recording-frame window only: where to draw the frame
   * inside that window, and in which platform posture. Payload type:
   * `RecordingFrameLayout`.
   *
   * The geometry lives in main (`recording-frame-geometry.ts`) because
   * only main knows the display bounds the window was clamped against;
   * the renderer is a dumb painter that positions a box at `inset` and
   * flips two data attributes.
   */
  recordingFrame: "events:recording:frame",
  /**
   * Main → the recording-controller (HUD) window only: arm that
   * window's own destructive-action confirm. Payload type:
   * `RecordingControllerArmEvent`.
   *
   * The tray's "Restart Recording…" / "Cancel Recording…" items send
   * this instead of raising a native dialog. Nothing PwrSnap paints
   * during a take may land in the recorded rect, and only the HUD
   * window is filtered out (macOS) / anchored outside the rect
   * (Windows) — see the type's doc comment for the take this ruined.
   */
  recordingControllerArm: "events:recording-controller:arm",
  settingsChanged: "events:settings:changed",
  hotkeyStatusChanged: "events:settings:hotkey-status-changed",
  /**
   * Main (the status owner) → every BrowserWindow, relayed across the
   * process split: what macOS reports about Apple's on-device model changed.
   * Payload: `AppleFmStatusChangedEvent`. `status: null` means the cached
   * answer was invalidated and nothing has asked macOS again yet.
   *
   * State, not an intent: a late subscriber reads `appleFm:status`, so the
   * channel is not latched. Nothing is sent on a timer.
   */
  appleFmStatusChanged: "events:apple-fm:status-changed",
  /**
   * Main → one BrowserWindow: that window's maximize state changed.
   * Payload type: `WindowFrameState`.
   *
   * Linux only in practice. A frameless Linux window draws its own
   * caption buttons and its own 1px edge, and both have to follow the
   * WINDOW rather than the last button press — a double-click on the
   * drag region, Super+Up, or a tiling keybind all maximize behind our
   * back. Per-window, not a broadcast: two windows can disagree about
   * being maximized.
   */
  windowFrameState: "events:window:frame-state",
  /**
   * Main → every BrowserWindow: latest auto-updater status. Drives the
   * library window's update banner. The payload shape is
   * `AppUpdateStatus` (see protocol.ts) — discriminated union over
   * `status: "idle" | "checking" | "no-update" | "available" |
   * "downloading" | "downloaded" | "install-failed" | "error" |
   * "skipped"`. Fired by apps/desktop/src/main/auto-updater.ts on
   * every electron-updater event transition and failed-install boot
   * reconciliation.
   */
  appUpdateStatus: "events:app-update:status",
  /**
   * Main → every BrowserWindow: the outcome of an update check THE USER
   * ASKED FOR. Emitted from exactly one place — the Help → Check for
   * Updates menu item (`runMenuUpdateCheck` in auto-updater.ts) — and it
   * is the only thing that distinguishes "someone is waiting for this
   * answer" from "the hour hand looked again". Settings → Updates has its
   * own Check for Updates button and deliberately does NOT emit here: that
   * surface reports its result inline, and a second card repeating the
   * answer beside it would say the same thing twice.
   *
   * `checking` is the one mid-flight value on this channel; every other
   * value is an outcome. Payload: `AppUpdateCheckResult`.
   *
   * Collapsing this into `appUpdateStatus` breaks the feature — that
   * channel moves for background checks too, and the live progress card
   * must stay silent for those.
   */
  appUpdateCheckResult: "events:app-update:check-result",
  /**
   * Main → every BrowserWindow: the exact App Server compatibility guard
   * observed an incompatible Codex CLI, or later observed a compatible CLI
   * and cleared the condition. The Library's App-level toast subscribes so
   * the warning survives navigation and transient AI surfaces closing.
   *
   * Payload: `CodexCliCompatibilityAlert | null`.
   */
  codexCompatibilityAlertChanged: "events:codex:compatibility-alert-changed",
  codexVersionAdvisoryChanged: "events:codex:version-advisory-changed",
  /**
   * Main → renderer navigation signal for the Settings window. Sent by
   * `settings:open` when the window is already focused and the caller
   * supplied a `page`. The renderer's `useActivePage` hook subscribes
   * and flips its hash through the already-validated `setActivePage`.
   *
   * This replaces the prior `webContents.executeJavaScript` approach
   * so the bus contract stays transport-agnostic — HTTP/MCP callers
   * can't `executeJavaScript`, and string-interpolating untrusted
   * `req.page` into a JS template would be an injection footgun.
   *
   * Payload type: `SettingsNavigateEvent` (below).
   */
  settingsNavigate: "events:settings:navigate",
  /**
   * Drives the float-over renderer's state machine. Lets main own the
   * lifecycle (pre-show under selector, populate-after-commit, sync
   * cancel-without-flicker) without `loadURL` reloads — the renderer
   * stays mounted across captures so stale exit-animation timers
   * can't fire from a previous mount.
   *
   * Payload type: `FloatOverEvent` (see protocol.ts).
   */
  floatOverState: "events:float-over:state",
  /** Main → the permission guide window only. Payload:
   *  `PermissionGuideState` (see protocol.ts). */
  permissionGuideState: "events:permission-guide:state",
  /**
   * Main → float-over renderer: a native/global copy shortcut fired
   * while the toast was visible. The renderer uses this to play the
   * same Low / Med / High copied flash that a pointer click would.
   *
   * Payload: `{ preset: RenderPreset }`.
   */
  floatOverCopyPulse: "events:float-over:copy-pulse",
  /**
   * Main → float-over renderer: main took the mouse back from a
   * click-through window on its own (the cursor came back over a drawn
   * part, or left the window). The renderer forgets its last
   * pass-through report so the next one is sent. No payload.
   */
  floatOverPassThroughReset: "events:float-over:pass-through-reset",
  /**
   * Main → float-over renderer: the room the work area leaves above and
   * below the dock's stack of tabs, in DIP. Sent after a dock layout or
   * a drag moves the stack. The renderer keeps the hover peek's card
   * inside it, so the window can grow around the stack without moving
   * the tabs.
   *
   * Payload: `{ above: number; below: number }`.
   */
  floatOverDockRoom: "events:float-over:dock-room",
  /**
   * Main → float-over renderer: wait `frames` display vsyncs
   * (`requestAnimationFrame`) and acknowledge `token` via
   * `ackFloatOverDockResize`. Used on macOS to shield origin-moving dock
   * shrinks behind `setOpacity(0)` until WindowServer commits the alpha
   * change and then until Chromium paints the resized viewport.
   *
   * Payload: `{ token: number; frames: number }`.
   */
  floatOverDockResizeSync: "events:float-over:dock-resize-sync",
  /**
   * Main → float-over renderer: a native/global video export shortcut
   * fired while the toast was visible. The renderer owns the live trim
   * range, so it must dispatch the export instead of main falling back to
   * the last persisted range.
   *
   * Payload type: `FloatOverVideoCopyShortcutEvent` (below).
   */
  floatOverVideoCopyShortcut: "events:float-over:video-copy-shortcut",
  /**
   * Main → renderer storage accounting progress. Full scans are
   * singleton and async; this event lets detailed storage UI update
   * from cached/partial snapshots while the command that requested the
   * scan awaits final totals.
   *
   * Payload type: `StorageSnapshotUpdate`.
   */
  storageSnapshotUpdated: "events:storage:snapshot-updated",
  /**
   * Main → every BrowserWindow: the captures-folder access-health
   * snapshot changed (a macOS TCC denial was first observed, more
   * distinct files were denied, or access recovered). Drives the
   * Library's captures-access banner. Renderers that mount after the
   * first denial read `storage:capturesAccessHealth` once for the
   * snapshot, then subscribe here.
   *
   * Payload type: `CapturesAccessHealth` (see protocol.ts).
   */
  capturesAccessChanged: "events:storage:captures-access",
  /**
   * Main → every BrowserWindow: a hot renderer CPU profile was captured
   * by the developer diagnostics monitor. Payload type:
   * `HotCpuProfileCapturedEvent` (see protocol.ts).
   */
  hotCpuProfileCaptured: "events:diagnostics:hot-cpu-profile-captured",
  /**
   * Tells the Library renderer to navigate to a specific capture and
   * open it in Focus mode. Used by `library:openInLibrary` so the
   * float-over toast's Edit button can hand off into the inline
   * editor without spawning a separate window.
   *
   * Payload: `{ captureId: string }`.
   */
  libraryOpenCapture: "events:library:open-capture",
  /**
   * Tells the Library renderer to open the AI re-run dialog, set up as
   * the payload says. Sent by `library:openEnrichmentRepair` (Settings ›
   * AI Features › Enrichment). Latched in the preload like
   * `libraryOpenCapture`: it is a one-shot intent a late subscriber
   * cannot fetch.
   *
   * Payload: `EnrichmentRepairOpenRequest`.
   */
  libraryOpenEnrichmentRepair: "events:library:open-enrichment-repair",
  /**
   * Renderer → main perf signals for the dev seeder's measurement
   * pipeline (Phase 5 of the perf plan). The renderer dispatches
   * `library:firstPaint` from a `useLayoutEffect` after the grid
   * commits its first row; the seeder times window-create →
   * firstPaint to characterize cold-load. Also carries the result
   * payload of a scroll probe (see `perfScrollProbeRequest`).
   *
   * Payload type: `PerfMarkPayload`. Discriminated union — add new
   * marks as new union members; `assertNever` on the read side
   * catches missed cases.
   */
  perfMark: "events:perf:mark",
  /**
   * Main → renderer scroll-probe trigger. The seeder sends a
   * `ScrollProbeRequest`; the Library renderer programmatically
   * scrolls its virtualizer at fixed velocity for the requested
   * duration, RAF-counts dropped frames, and posts the result back
   * via `perfMark` as a `perf:scrollProbe:result` payload.
   *
   * One-way send — gated by an awaiter on the main side that
   * resolves on the matching `perfMark` arrival.
   */
  perfScrollProbeRequest: "events:perf:scrollProbe:request",
  sizzleRenderProgress: "events:sizzle:render:progress",
  /**
   * Main → every BrowserWindow: the list of sizzle projects changed
   * (create / update / delete / toggleScene / render-completion). The
   * Library sidebar's "Sizzle Reels" section + the DetailRail Project
   * tab subscribe to this so they refresh without polling. The payload
   * is the new project list so subscribers don't have to round-trip
   * `sizzle:list`. Type: `{ projects: SizzleProject[] }`.
   */
  sizzleProjectsChanged: "events:sizzle:projects:changed",
  /**
   * Main → the Sizzle composer window: navigate to a project (e.g. the
   * user clicked a Sizzle Reel in the Library while the composer is
   * already open). For a NEWLY-created composer window the target rides
   * the URL hash (`projectId=…`) instead, so this event only needs to
   * reach an already-loaded window. Payload: `{ projectId: string }`.
   */
  sizzleNav: "events:sizzle:nav",
  /** Main → Sizzle composer: the native window close was paused while
   *  the renderer flushes pending edits. Payload: `{ requestId: number }`. */
  sizzleCloseRequested: "events:sizzle:close-requested",
  /**
   * Main → Library: keep the cell checkboxes and DetailRail in sync.
   * Toggle and remove send the affected membership. Other mutations
   * send a full cart snapshot.
   */
  cartChanged: "events:cart:changed",
  /**
   * Main → every BrowserWindow: progress for an in-flight `cart:exportZip`.
   * Correlated to the originating renderer by `jobId`. Drives the
   * determinate bar + Cancel button in the Cart panel's Zip section.
   * Type: `CartExportProgressEvent`.
   */
  cartExportProgress: "events:cart:export:progress",
  /**
   * Main → every BrowserWindow: PwrSnap just changed the OS clipboard's
   * image contents (clipboard:copy, clipboard:copyLayerFragment, or
   * any future write). Fires AFTER the write completes so subscribers
   * that re-read the clipboard (e.g. to refresh a "paste available"
   * UI state) see the new contents.
   *
   * Also fires from the matching native menu refresh path so the
   * "File > New > Paste from Clipboard" menu item enables
   * synchronously after an in-app copy without waiting for the user
   * to dismiss-and-reopen the menu.
   *
   * Does NOT fire for clipboard writes from OTHER apps — Electron
   * doesn't surface a portable system-clipboard-changed signal, and
   * polling NSPasteboard's changeCount has its own pitfalls.
   * External writes still surface to the menu through the existing
   * `menu-will-show` listener (which re-reads the clipboard on each
   * open) and through the BrowserWindow focus handler.
   *
   * Payload: empty object `{}` — the channel itself is the signal;
   * subscribers re-query whatever they need.
   */
  clipboardChanged: "events:clipboard:changed",
  /**
   * Main → focused BrowserWindow: the native Edit ▸ Undo / Edit ▸ Redo
   * menu item (or its CmdOrCtrl+Z / CmdOrCtrl+Shift+Z accelerator) was
   * invoked. The renderer's edit-menu bridge decides what to undo based
   * on focus: an editable field (INPUT / TEXTAREA / contentEditable)
   * gets a native text undo (`document.execCommand`); otherwise the
   * editor's renderer-side undo stack is driven.
   *
   * Electron's `role: "undo"` / `role: "redo"` only reach the browser's
   * native edit-undo (`webContents.undo()`), which has no connection to
   * the editor's `useUndoRedo` stack — hence this explicit bridge. See
   * docs/solutions/2026-06-13-edit-menu-undo-redo-bridge.md.
   *
   * Signal-only — the channel itself is the command; no payload.
   */
  editUndo: "events:edit:undo",
  editRedo: "events:edit:redo",
  /**
   * Main → focused Library window: File ▸ Duplicate Snap (⇧⌘D) or File ▸
   * Edit a Copy was chosen. The Library acts on its selected snap.
   * Payload: `{ mode: "duplicate" | "edit-copy"; viaAccelerator: boolean }`
   * — `viaAccelerator` lets the renderer drop an accelerator activation
   * that raced its own ⇧⌘D keydown, exactly as the edit-menu bridge does.
   */
  libraryDuplicate: "events:library:duplicate",
  /**
   * Main → the window a menu command came from: a short confirmation for
   * an action that has no surface of its own, such as Help ▸ Copy
   * Diagnostics Info. The Library shows it as a transient toast; a window
   * that renders no toast stack ignores it, and the action has already
   * happened either way. Payload: `{ message: string }`.
   */
  appNotice: "events:app:notice",
  /**
   * Main → every BrowserWindow: a Library chat thread's metadata
   * changed (created, renamed, archived, anchor moved, status flipped
   * to streaming/awaiting-approval/idle, or last-message preview
   * updated). The thread-list rail subscribes so it refreshes without
   * polling. Payload: `{ thread: LibraryChatThreadView }`.
   */
  libraryChatThreadUpdated: "events:libraryChat:thread:updated",
  /**
   * Main → renderer: a streaming assistant-message delta for an
   * in-flight turn. High-frequency — the renderer MUST coalesce these
   * via requestAnimationFrame rather than setState-per-delta (plan
   * §F10 T2). Payload: `LibraryChatStreamDeltaEvent`.
   */
  libraryChatStreamDelta: "events:libraryChat:stream:delta",
  /**
   * Main → renderer: the agent invoked a tool mid-turn. Drives the
   * live activity chips ("Drew an arrow", "Searched the library") +
   * the working indicator so the turn doesn't look frozen while the
   * agent runs tools before producing text. Payload:
   * `LibraryChatToolCallEvent`.
   */
  libraryChatToolCall: "events:libraryChat:tool:call",
  /**
   * Main → renderer: a chat message was committed to the thread (user
   * message persisted before turn/start, or an assistant message
   * finalized at turn end). The renderer appends / replaces by
   * `message.id`. Payload: `LibraryChatMessageCommittedEvent`.
   */
  libraryChatMessageCommitted: "events:libraryChat:message:committed",
  /**
   * Main → renderer: a turn was interrupted (Codex disconnected, user
   * interrupted, or app is quitting). The renderer marks the in-flight
   * assistant message `interrupted` and surfaces a Retry affordance
   * (plan §F11 G15). Payload: `LibraryChatTurnInterruptedEvent`.
   */
  libraryChatTurnInterrupted: "events:libraryChat:turn:interrupted",
  /**
   * Main → renderer: Codex requested an approval mid-turn. The renderer
   * shows a modal/card; the user's decision routes back via
   * `codex:libraryChat:approval`. Payload: `ChatApprovalRequest`.
   */
  libraryChatApprovalRequested: "events:libraryChat:approval:requested",
  /** Main → every eligible human renderer: an exact approval response was
   *  accepted by the originating controller. */
  libraryChatApprovalResolved: "events:libraryChat:approval:resolved",
  /** Main → every eligible human renderer: an exact approval request became
   *  stale because it was replaced or its owning session closed. */
  libraryChatApprovalSuperseded: "events:libraryChat:approval:superseded",
  /**
   * Main → renderer: the user just added a sensitive-data pattern in
   * Settings. The open chat panel shows a one-shot toast nudging
   * "try 'redact all <name>'" (plan §F11 G3). Payload: `{ name: string }`.
   */
  libraryChatPatternLearned: "events:libraryChat:pattern:learned",
  // ── Sizzle composer chat ──────────────────────────────────────────
  // Second surface on the shared chat substrate (Library is the first).
  // Same payload shapes as the libraryChat channels (the controller is
  // surface-parameterized), scoped to a Sizzle project rather than a
  // capture. The Sizzle composer window subscribes.
  sizzleChatThreadUpdated: "events:sizzleChat:thread:updated",
  sizzleChatStreamDelta: "events:sizzleChat:stream:delta",
  sizzleChatToolCall: "events:sizzleChat:tool:call",
  sizzleChatMessageCommitted: "events:sizzleChat:message:committed",
  sizzleChatTurnInterrupted: "events:sizzleChat:turn:interrupted",
  sizzleChatApprovalRequested: "events:sizzleChat:approval:requested",
  sizzleChatApprovalResolved: "events:sizzleChat:approval:resolved",
  sizzleChatApprovalSuperseded: "events:sizzleChat:approval:superseded"
} as const;

export type EventChannel = (typeof EVENT_CHANNELS)[keyof typeof EVENT_CHANNELS];

/**
 * Float-over state-machine event. Main → renderer broadcast.
 *   - `show-idle`   — pre-show with no capture data; renderer paints an
 *     empty placeholder. Used when the selector opens — the float-over
 *     window is established at the floating window level UNDER the
 *     selector (which is at screen-saver level), so the user never
 *     sees it before the selector hides.
 *   - `show-loaded` — capture committed; populate the toast. Main
 *     includes the CaptureRecord when it already has it so the toast
 *     can paint without a renderer→main metadata round trip.
 *   - `cancel`      — selector cancelled; hide the toast SYNCHRONOUSLY
 *     with no exit animation. Used so the user never sees the
 *     pre-shown placeholder when they Esc out of the selector. A cancel
 *     that ends a selector session (the toast was pre-shown `idle`)
 *     brings the edge dock back if snaps are waiting on it, unless
 *     `holdDock` says a recording is about to own the screen.
 *     `chromeHide` marks the hide before a snapshot: it only ever
 *     parks, whatever state it finds, because the dock coming back
 *     then would put it in the picture.
 *   - `dismiss`     — the renderer has nothing left to show (toast
 *     closed and the dock is empty). The window parks.
 *   - `tucked`      — the toast went to the screen-edge dock: snaps whose
 *     enrichment was still running when their countdown ended wait
 *     there as tabs. Also re-sent when a drag moves the dock to the
 *     other side of the screen.
 */
export type FloatOverEvent =
  | { kind: "show-idle" }
  | { kind: "show-loaded"; captureId: string; record?: CaptureRecord | undefined }
  | { kind: "cancel"; holdDock?: boolean; chromeHide?: boolean }
  | { kind: "dismiss" }
  | { kind: "tucked"; side: FloatOverDockSide };


export type FloatOverVideoCopyShortcutEvent = {
  captureId: string;
  format: "gif" | "mp4";
  preset: VideoPreset;
};

/**
 * Main → renderer scroll-probe trigger payload. The renderer drives
 * the actual scroll + frame-time measurement; main only times the
 * round-trip and writes the JSONL row.
 */
export type ScrollProbeRequest = {
  /** Total probe window in ms (e.g. 5000). */
  durationMs: number;
  /** Pixels to advance the scroll position each RAF tick. */
  pxPerFrame: number;
};

/**
 * `events:settings:changed` broadcast payload. Sent to every live
 * BrowserWindow after a successful `settings:write`, `settings:
 * replaceSecret`, or `settings:clearSecret`. Renderers replace their
 * local snapshot on receipt — both the persisted Settings shape and
 * the masked secret-status map are carried so a single subscribe
 * suffices for the whole Settings surface.
 *
 * Plaintext secret values never appear in this payload (or anywhere
 * else that crosses the IPC boundary) — only `{ configured, lastSetAt }`
 * per name.
 */
export type SettingsChangedEvent = {
  settings: import("./protocol").Settings;
  secrets: Record<
    import("./protocol").DesktopSettingsSecretName,
    import("./protocol").SecretStatus
  >;
};

/**
 * `events:settings:navigate` broadcast payload. Sent by main when
 * `settings:open` is called against an already-focused Settings
 * window and the caller supplied a `page`. The renderer flips its
 * hash through `setActivePage`, which re-validates the page id
 * against the same allowlist `useActivePage` uses for `hashchange`.
 * `sub` is present only when main already validated it against
 * `SETTINGS_PAGE_SUBS` for that page; absent means the page's hub.
 */
export type SettingsNavigateEvent = {
  page: import("./protocol").SettingsPage;
  sub?: string;
};

/**
 * `events:ai-budget:updated` broadcast payload. Sent whenever the
 * enrichment token bucket changes state, including slow mode and the
 * safety auto-disable transition.
 */
export type AiBudgetUpdatedEvent = import("./protocol").AiEnrichmentBudgetStatus;

/**
 * Renderer → main perf-mark payloads. New marks land here as new
 * union members; readers narrow with `kind` and call `assertNever`
 * on the never-arm so missed cases fail to typecheck.
 *
 * `timeOriginMs` carries the renderer's `performance.timeOrigin` so
 * main can reconcile clock skew between processes when computing
 * cold-load latency.
 */
export type PerfMarkPayload =
  | {
      kind: "library:firstPaint";
      rowsRendered: number;
      timeOriginMs: number;
    }
  | {
      kind: "perf:scrollProbe:result";
      durationMs: number;
      frames: number;
      droppedFrames: number;
      droppedPct: number;
      p95FrameMs: number;
    }
  | {
      kind: "perf:scrollProbe:error";
      reason: "no_scroll_container" | "already_running";
    };

// ---------------------------------------------------------------------
// Typed event payloads.
//
// Strictly opt-in — channels listed here get a typed payload on both
// the send side (main) and the subscribe side (renderer). Channels
// NOT listed continue to use the legacy `unknown` payload + per-call
// structural shape-check pattern.
//
// Add a row when a new channel gains a stable contract that callers
// rely on. Don't add rows speculatively — only when the type would
// catch a real divergence (e.g. multiple producers, multiple
// subscribers, schema growth over time).
// ---------------------------------------------------------------------

import type {
  AiUsageThreadSurface,
  CartExportProgressEvent,
  DraftCartSnapshot,
  SizzleProject,
  SizzleRenderProgressEvent,
  VideoExportProgressEvent
} from "./protocol";
import type {
  ChatApprovalResolvedEvent,
  ChatApprovalRequest,
  ChatApprovalSupersededEvent,
  ChatMessage,
  LibraryChatThreadView
} from "./chat-schemas";

/** `events:libraryChat:stream:delta` payload. One streamed token-chunk
 *  for an in-flight assistant message. The renderer coalesces these by
 *  `messageId` via rAF (plan §F10 T2). */
export type LibraryChatStreamDeltaEvent = {
  threadId: string;
  turnId: string;
  messageId: string;
  delta: string;
};

/** `events:libraryChat:tool:call` payload. One tool invocation in an
 *  in-flight turn — `summary` is a friendly present-tense label for the
 *  activity chip; `ok` is false when the dispatch failed. */
export type LibraryChatToolCallEvent = {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  ok: boolean;
  summary: string;
};

/** `events:libraryChat:message:committed` payload. A full message
 *  landed (user message persisted, or assistant message finalized). */
export type LibraryChatMessageCommittedEvent = {
  threadId: string;
  /** Present for an assistant message finalized from a live turn. Optional for
   *  user/history compatibility with older senders. */
  turnId?: string;
  message: ChatMessage;
};

/** `events:libraryChat:turn:interrupted` payload. */
export type LibraryChatTurnInterruptedEvent = {
  threadId: string;
  turnId: string;
  reason: "codex_disconnected" | "user_interrupted" | "app_quitting";
};

/** `events:ai-usage:updated` payload. Signal-only event emitted after
 *  usage accounting changes, so Settings can refresh the aggregate
 *  usage view without waiting for a manual Refresh click. */
export type AiUsageUpdatedEvent = {
  subjectKind: "thread";
  threadId: string;
  threadSurface: AiUsageThreadSurface;
  turnId: string;
};

export type EventPayloads = {
  [EVENT_CHANNELS.codexVersionAdvisoryChanged]: import("./protocol").DesktopCodexVersionAdvisory | null;
  [EVENT_CHANNELS.logEntry]: import("./protocol").AppLogEntry;
  [EVENT_CHANNELS.windowFrameState]: WindowFrameState;
  [EVENT_CHANNELS.trayWorkAreaChanged]: { widthDip: number; heightDip: number };
  [EVENT_CHANNELS.appUpdateStatus]: AppUpdateStatus;
  [EVENT_CHANNELS.appUpdateCheckResult]: import("./protocol").AppUpdateCheckResult;
  [EVENT_CHANNELS.codexCompatibilityAlertChanged]:
    | import("./protocol").CodexCliCompatibilityAlert
    | null;
  [EVENT_CHANNELS.aiUsageUpdated]: AiUsageUpdatedEvent;
  [EVENT_CHANNELS.capturesAccessChanged]: import("./protocol").CapturesAccessHealth;
  [EVENT_CHANNELS.sizzleProjectsChanged]: { projects: SizzleProject[] };
  [EVENT_CHANNELS.sizzleRenderProgress]: SizzleRenderProgressEvent;
  [EVENT_CHANNELS.sizzleCloseRequested]: { requestId: number };
  [EVENT_CHANNELS.cartChanged]:
    | { cart: DraftCartSnapshot }
    | { membership: { captureId: string; present: boolean; count: number; modifiedAt: string; sequence: number } };
  [EVENT_CHANNELS.cartExportProgress]: CartExportProgressEvent;
  [EVENT_CHANNELS.renderProgress]: VideoExportProgressEvent;
  [EVENT_CHANNELS.appNotice]: { message: string };
  [EVENT_CHANNELS.libraryChatThreadUpdated]: { thread: LibraryChatThreadView };
  [EVENT_CHANNELS.libraryChatStreamDelta]: LibraryChatStreamDeltaEvent;
  [EVENT_CHANNELS.libraryChatToolCall]: LibraryChatToolCallEvent;
  [EVENT_CHANNELS.libraryChatMessageCommitted]: LibraryChatMessageCommittedEvent;
  [EVENT_CHANNELS.libraryChatTurnInterrupted]: LibraryChatTurnInterruptedEvent;
  [EVENT_CHANNELS.libraryChatApprovalRequested]: ChatApprovalRequest;
  [EVENT_CHANNELS.libraryChatApprovalResolved]: ChatApprovalResolvedEvent;
  [EVENT_CHANNELS.libraryChatApprovalSuperseded]: ChatApprovalSupersededEvent;
  [EVENT_CHANNELS.libraryChatPatternLearned]: { name: string };
  // Sizzle composer chat — identical payloads to the libraryChat
  // channels (shared controller, different surface scope).
  [EVENT_CHANNELS.sizzleChatThreadUpdated]: { thread: LibraryChatThreadView };
  [EVENT_CHANNELS.sizzleChatStreamDelta]: LibraryChatStreamDeltaEvent;
  [EVENT_CHANNELS.sizzleChatToolCall]: LibraryChatToolCallEvent;
  [EVENT_CHANNELS.sizzleChatMessageCommitted]: LibraryChatMessageCommittedEvent;
  [EVENT_CHANNELS.sizzleChatTurnInterrupted]: LibraryChatTurnInterruptedEvent;
  [EVENT_CHANNELS.sizzleChatApprovalRequested]: ChatApprovalRequest;
  [EVENT_CHANNELS.sizzleChatApprovalResolved]: ChatApprovalResolvedEvent;
  [EVENT_CHANNELS.sizzleChatApprovalSuperseded]: ChatApprovalSupersededEvent;
};

/** Channel constants that carry a typed payload entry in
 *  `EventPayloads`. Useful as the parameter type for a typed
 *  broadcaster helper. */
export type TypedEventChannel = keyof EventPayloads;

/**
 * Upper bound on a multi-window selector pick.
 *
 * Shared because BOTH sides must agree: the renderer refuses the pick
 * that would exceed it, and main's payload validator rejects a payload
 * that does. Without the renderer half the only enforcement was main's,
 * and rejecting there fails the WHOLE payload — which resolves the
 * session as `cancelled`, so a user who picked one window too many
 * watched their capture vanish with no error and no log, exactly as if
 * they had pressed Escape.
 *
 * The number itself is a sanity bound, not a UX limit: real picks are
 * two or three windows, and each extent costs a composite at commit
 * time. A pick larger than this is a bug or an attack, not a user.
 */
export const MAX_SELECTOR_EXTENTS = 64;

/**
 * Renderer → main: run one painted caption-button action.
 *
 * macOS insets its traffic lights into our title bar and Windows fills the
 * `titleBarOverlay` strip it reserves, so on both the OS owns minimize /
 * maximize / close. A frameless Linux window has neither — nothing draws those
 * buttons but us, and nothing acts on them but this.
 *
 * Off the command bus for the same reason `app-menu:*` is: this is chrome
 * plumbing for a renderer-painted title bar, not a `<domain>:<verb>` command
 * with a Result envelope. `window-controls-bridge.ts` owns the main half.
 */
export const WINDOW_CONTROL_CHANNEL = "window-controls:invoke";

/** Renderer → main: read this window's maximize state once, on mount. The
 *  changes that follow arrive on `EVENT_CHANNELS.windowFrameState`. */
export const WINDOW_FRAME_STATE_CHANNEL = "window-controls:state";

/** What a painted caption button asks the main process to do. */
export type WindowControlAction = "minimize" | "toggle-maximize" | "close";

/** What the maximize button and the window hairline draw from. */
export type WindowFrameState = { maximized: boolean };

/**
 * The renderer stages that are a WINDOW rather than a popover surface — the
 * seven that `platformWindowChrome()` builds, and the only ones that paint a
 * title bar, caption buttons, or a window edge of their own.
 *
 * Shared because three places need the same answer and must not drift: the
 * renderer stamps `data-chrome="window"` from it (App.tsx), library.css keys
 * the Linux hairline off that attribute instead of re-listing stage names, and
 * the main-process window-controls bridge refuses to minimize/maximize/close
 * anything else — the tray popover, float-over toast, region selector and
 * recording surfaces must never be reachable that way.
 */
export const WINDOW_CHROME_STAGES = [
  "library",
  "settings",
  "sizzle",
  "logs",
  "document",
  "local-agent-consent",
  "burst-review"
] as const;

export type WindowChromeStage = (typeof WINDOW_CHROME_STAGES)[number];

export function isWindowChromeStage(stage: string | undefined | null): boolean {
  return (
    stage !== undefined &&
    stage !== null &&
    (WINDOW_CHROME_STAGES as readonly string[]).includes(stage)
  );
}
